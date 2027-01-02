import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')
const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')

export const documentWorkerRuntimeAssets = [
  'out/document-worker/index.cjs',
  'out/document-worker/THIRD-PARTY-NOTICES.txt',
  'node_modules/pdfjs-dist/legacy/build/pdf.mjs',
  'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs',
  'node_modules/pdfjs-dist/LICENSE'
]

export const bridgeChildRuntimeAssets = ['out/bridge-child/index.cjs']

export const requiredRuntimeFiles = [
  ...documentWorkerRuntimeAssets,
  'out/document-worker/manifest.json',
  ...bridgeChildRuntimeAssets,
  'out/bridge-child/manifest.json',
  'node_modules/pdfjs-dist/package.json',
  'node_modules/@modelcontextprotocol/sdk/package.json',
  'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/index.js',
  'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/stdio.js',
  'node_modules/@modelcontextprotocol/sdk/dist/cjs/client/streamableHttp.js',
  'node_modules/@modelcontextprotocol/sdk/dist/cjs/server/mcp.js',
  'node_modules/@modelcontextprotocol/sdk/dist/cjs/server/sse.js',
  'node_modules/@modelcontextprotocol/sdk/dist/cjs/server/stdio.js',
  'node_modules/@modelcontextprotocol/sdk/dist/cjs/server/streamableHttp.js',
  'node_modules/@hono/node-server/package.json',
  'node_modules/@hono/node-server/dist/index.mjs',
  'node_modules/hono/package.json',
  'node_modules/hono/dist/cjs/index.js',
  'node_modules/ajv-formats/package.json',
  'node_modules/content-type/package.json',
  'node_modules/cors/package.json',
  'node_modules/cross-spawn/package.json',
  'node_modules/eventsource/package.json',
  'node_modules/eventsource-parser/package.json',
  'node_modules/express/package.json',
  'node_modules/express-rate-limit/package.json',
  'node_modules/jose/package.json',
  'node_modules/json-schema-typed/package.json',
  'node_modules/pkce-challenge/package.json',
  'node_modules/raw-body/package.json',
  'node_modules/zod/package.json',
  'node_modules/zod-to-json-schema/package.json'
]

// Renderer packages are already bundled in out/renderer. Leave room for runtime
// dependency updates without allowing the former 600+ package duplicate tree back in.
export const maxPackagedProductionDependencies = 300

export function verifyPackagedDependencyBudget(asarPath) {
  const packageCount = asar
    .listPackage(asarPath)
    .filter((file) =>
      /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(file.replaceAll('\\', '/'))
    ).length
  if (packageCount > maxPackagedProductionDependencies) {
    throw new Error(
      `Packaged production dependency budget exceeded: ${packageCount} > ${maxPackagedProductionDependencies}. Keep renderer-only dependencies in devDependencies.`
    )
  }
  return packageCount
}

const runtimeRootPackages = ['@modelcontextprotocol/sdk']
const supportedElectronPlatformNames = new Set(['win32', 'darwin', 'linux'])

function assertSupportedElectronPlatformName(electronPlatformName) {
  if (electronPlatformName === undefined) {
    throw new Error('electronPlatformName is required (expected win32, darwin, or linux)')
  }
  if (!supportedElectronPlatformNames.has(electronPlatformName)) {
    throw new Error(
      `Unsupported electronPlatformName "${String(electronPlatformName)}" (expected win32, darwin, or linux)`
    )
  }
}

function verifyPackagedHelperWithManifest(packagedRoot, directory, fileName, label) {
  const helper = path.join(packagedRoot, 'bin', directory, fileName)
  const manifest = `${helper}.sha256`
  if (!fs.existsSync(helper) || !fs.statSync(helper).isFile()) {
    throw new Error(`Packaged ${label} was not found: ${helper}`)
  }
  if (!fs.existsSync(manifest) || !fs.statSync(manifest).isFile()) {
    throw new Error(`Packaged ${label} manifest was not found: ${manifest}`)
  }
  const expected = fs.readFileSync(manifest, 'ascii').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(`Packaged ${label} manifest is invalid: ${manifest}`)
  }
  const actual = createHash('sha256').update(fs.readFileSync(helper)).digest('hex')
  if (actual !== expected) {
    throw new Error(`Packaged ${label} SHA-256 mismatch: ${helper}`)
  }
}

export function verifyPackagedWindowsCommandJobHelper(packagedRoot) {
  verifyPackagedHelperWithManifest(
    packagedRoot,
    'magicpot-command-job',
    'magicpot-command-job.exe',
    'Windows Job Object helper'
  )
}

/** The document text helper (packages/magicpot-document-text) ships with every Windows package. */
export function verifyPackagedDocumentTextHelper(packagedRoot) {
  verifyPackagedHelperWithManifest(
    packagedRoot,
    'magicpot-document-text',
    'magicpot-document-text.exe',
    'document text helper'
  )
}

/** The resident Rust process (packages/magicpot-host) ships with every Windows package. */
export function verifyPackagedRustHostHelper(packagedRoot) {
  verifyPackagedHelperWithManifest(packagedRoot, 'magicpot-host', 'magicpot-host.exe', 'Rust host')
}

function toArchivePath(relativePath) {
  return relativePath.split('/').join(path.sep)
}

function archiveFileExists(asarPath, relativePath) {
  try {
    asar.extractFile(asarPath, toArchivePath(relativePath))
    return true
  } catch {
    return false
  }
}

function readArchivePackageJson(asarPath, packageRoot) {
  const packageJsonPath = path.posix.join(packageRoot, 'package.json')
  const contents = asar.extractFile(asarPath, toArchivePath(packageJsonPath))
  return JSON.parse(contents.toString('utf8'))
}

function resolveArchivePackageRoot(asarPath, fromPackageRoot, dependencyName) {
  let current = fromPackageRoot
  while (true) {
    const candidate = path.posix.join(current, 'node_modules', dependencyName, 'package.json')
    if (archiveFileExists(asarPath, candidate)) {
      return path.posix.dirname(candidate)
    }

    const parent = path.posix.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

export function findMissingRuntimeDependencyClosure(asarPath) {
  const missing = []
  const visited = new Set()
  const queue = runtimeRootPackages.map((packageName) => ({
    packageName,
    packageRoot: path.posix.join('node_modules', packageName)
  }))

  while (queue.length > 0) {
    const current = queue.shift()
    if (visited.has(current.packageRoot)) {
      continue
    }
    visited.add(current.packageRoot)

    let packageJson
    try {
      packageJson = readArchivePackageJson(asarPath, current.packageRoot)
    } catch {
      missing.push(`${current.packageName}: invalid or missing package.json`)
      continue
    }

    const requiredDependencies = new Set(Object.keys(packageJson.dependencies || {}))
    for (const dependencyName of Object.keys(packageJson.peerDependencies || {})) {
      if (!packageJson.peerDependenciesMeta?.[dependencyName]?.optional) {
        requiredDependencies.add(dependencyName)
      }
    }
    for (const dependencyName of Object.keys(packageJson.optionalDependencies || {})) {
      requiredDependencies.delete(dependencyName)
      const optionalRoot = resolveArchivePackageRoot(asarPath, current.packageRoot, dependencyName)
      if (optionalRoot) {
        queue.push({ packageName: dependencyName, packageRoot: optionalRoot })
      }
    }

    for (const dependencyName of requiredDependencies) {
      const dependencyRoot = resolveArchivePackageRoot(
        asarPath,
        current.packageRoot,
        dependencyName
      )
      if (!dependencyRoot) {
        missing.push(`${packageJson.name || current.packageName} -> ${dependencyName}`)
        continue
      }
      queue.push({ packageName: dependencyName, packageRoot: dependencyRoot })
    }
  }

  return { missing, packageCount: visited.size }
}

export function verifyPackagedDocumentWorker(asarPath) {
  const read = (relative) => asar.extractFile(asarPath, toArchivePath(relative))
  let manifest
  try {
    manifest = JSON.parse(read('out/document-worker/manifest.json').toString('utf8'))
  } catch {
    throw new Error('Packaged document worker manifest unavailable')
  }
  if (
    manifest?.protocol !== 'magicpot-document-worker-assets/v2' ||
    manifest.pdfjsVersion !== '6.3.289' ||
    manifest.saxesVersion !== '6.0.0' ||
    !Array.isArray(manifest.files) ||
    manifest.files.length !== documentWorkerRuntimeAssets.length
  )
    throw new Error('Packaged document worker manifest invalid')
  for (const [index, relative] of documentWorkerRuntimeAssets.entries()) {
    const expected = manifest.files[index]
    if (expected?.path !== relative || !/^[a-f0-9]{64}$/.test(expected.sha256))
      throw new Error('Packaged document worker manifest invalid')
    let bytes
    try {
      bytes = read(relative)
    } catch {
      throw new Error('Packaged document worker asset missing')
    }
    if (createHash('sha256').update(bytes).digest('hex') !== expected.sha256)
      throw new Error('Packaged document worker asset SHA-256 mismatch')
  }
  // Package scripts/keywords/bugs are intentionally rewritten by electron-builder.
  // Only its module resolution contract is stable; executable assets stay hashed.
  let pdf
  try {
    pdf = JSON.parse(read('node_modules/pdfjs-dist/package.json').toString('utf8'))
  } catch {
    throw new Error('Packaged document worker PDF metadata unavailable')
  }
  if (
    pdf?.name !== 'pdfjs-dist' ||
    pdf.version !== '6.3.289' ||
    pdf.main !== 'build/pdf.mjs' ||
    Object.hasOwn(pdf, 'exports')
  )
    throw new Error('Packaged document worker PDF resolution mismatch')
}

export function verifyPackagedBridgeChild(asarPath) {
  const read = (relative) => asar.extractFile(asarPath, toArchivePath(relative))
  let manifest
  try {
    manifest = JSON.parse(read('out/bridge-child/manifest.json').toString('utf8'))
  } catch {
    throw new Error('Packaged Bridge child manifest unavailable')
  }
  if (
    manifest?.protocol !== 'magicpot-figplugin-bridge-child-assets/v1' ||
    !Array.isArray(manifest.files) ||
    manifest.files.length !== bridgeChildRuntimeAssets.length
  )
    throw new Error('Packaged Bridge child manifest invalid')
  for (const [index, relative] of bridgeChildRuntimeAssets.entries()) {
    const expected = manifest.files[index]
    if (
      expected?.path !== relative ||
      typeof expected.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expected.sha256)
    )
      throw new Error('Packaged Bridge child manifest invalid')
    let bytes
    try {
      bytes = read(relative)
    } catch {
      throw new Error('Packaged Bridge child asset missing')
    }
    if (createHash('sha256').update(bytes).digest('hex') !== expected.sha256)
      throw new Error('Packaged Bridge child asset SHA-256 mismatch')
  }
}

export function verifyPackagedRuntimeDependencies(appOutDir, packager, electronPlatformName) {
  assertSupportedElectronPlatformName(electronPlatformName)
  const resourcesDir = packager?.getResourcesDir
    ? packager.getResourcesDir(appOutDir)
    : path.join(appOutDir, 'resources')
  if (electronPlatformName === 'win32') {
    verifyPackagedWindowsCommandJobHelper(path.dirname(resourcesDir))
    verifyPackagedDocumentTextHelper(path.dirname(resourcesDir))
    verifyPackagedRustHostHelper(path.dirname(resourcesDir))
  }
  const asarPath = path.join(resourcesDir, 'app.asar')
  if (!fs.existsSync(asarPath)) {
    throw new Error(`Packaged app.asar was not found: ${asarPath}`)
  }

  const missingFiles = requiredRuntimeFiles.filter(
    (relativePath) => !archiveFileExists(asarPath, relativePath)
  )
  const closure = findMissingRuntimeDependencyClosure(asarPath)

  if (missingFiles.length > 0 || closure.missing.length > 0) {
    throw new Error(
      [
        'Packaged app is missing required runtime dependencies:',
        ...missingFiles.map((item) => `- ${item}`),
        ...closure.missing.map((item) => `- ${item}`)
      ].join('\n')
    )
  }

  verifyPackagedDocumentWorker(asarPath)
  verifyPackagedBridgeChild(asarPath)
  const packageCount = verifyPackagedDependencyBudget(asarPath)
  console.log(
    `[verify-packaged-runtime-dependencies] Verified ${requiredRuntimeFiles.length} files and ${closure.packageCount} runtime closure packages (${packageCount} total production dependencies) in ${asarPath}`
  )
}

function main(argv = process.argv.slice(2)) {
  const appOutDir = argv[0]
    ? path.resolve(argv[0])
    : path.join(repoRoot, 'dist', process.env.PACKAGE_MODE || 'pure', 'win-unpacked')
  verifyPackagedRuntimeDependencies(appOutDir, undefined, 'win32')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
