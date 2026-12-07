import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const defaultRoot = path.resolve(path.dirname(scriptPath), '..')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const documentsDir = 'packages/app/src/main/agentLocalFiles/documents'
// What the last build read, for `--if-changed`. Lives in the gitignored .cache, not in the
// packaged out/ folder, so the shipped manifest stays exactly as before.
export const documentWorkerBuildStatePath = '.cache/document-worker/build-state.json'
const buildStateVersion = 1
export const documentWorkerAssetPaths = [
  'out/document-worker/index.cjs',
  'out/document-worker/THIRD-PARTY-NOTICES.txt',
  'node_modules/pdfjs-dist/legacy/build/pdf.mjs',
  'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs',
  'node_modules/pdfjs-dist/LICENSE'
]

const resolvePackageJson = (require, name) => {
  try {
    return require.resolve(`${name}/package.json`)
  } catch (error) {
    if (name !== 'xmlchars' || error?.code !== 'MODULE_NOT_FOUND') throw error
    const saxesPackageJson = require.resolve('saxes/package.json')
    return createRequire(saxesPackageJson).resolve('xmlchars/package.json')
  }
}

const readOrNull = (file) => {
  try {
    return fs.readFileSync(file)
  } catch {
    return null
  }
}

const createManifest = (repoRoot, versions) => ({
  protocol: 'magicpot-document-worker-assets/v2',
  pdfjsVersion: versions['pdfjs-dist'],
  saxesVersion: versions.saxes,
  bundledVersions: { saxes: versions.saxes, xmlchars: versions.xmlchars, zod: versions.zod },
  files: documentWorkerAssetPaths.map((relative) => ({
    path: relative,
    sha256: hash(fs.readFileSync(path.join(repoRoot, relative)))
  })),
  sourceFiles: fs
    .readdirSync(path.join(repoRoot, documentsDir))
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .sort()
    .map((name) => {
      const relative = `${documentsDir}/${name}`
      return { path: relative, sha256: hash(fs.readFileSync(path.join(repoRoot, relative))) }
    })
})

const serializeManifest = (manifest) => JSON.stringify(manifest, null, 2) + '\n'

/** Repo-relative (or node_modules/...) path of a Rollup module id; null for virtual modules. */
function inputKey(repoRoot, id) {
  if (id.startsWith('\0')) return null
  const source = id.split('?')[0]
  if (!path.isAbsolute(source)) return undefined
  const relative = path.relative(repoRoot, source).split(path.sep).join('/')
  const outside = relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)
  if (!outside) return relative
  // node_modules may be a junction to another checkout; key it by its package path.
  const normalized = source.replaceAll('\\', '/')
  return normalized.includes('/node_modules/')
    ? 'node_modules/' + normalized.split('/node_modules/').at(-1)
    : undefined
}

/** Everything besides the bundled sources that can change the bundle. */
function buildEnvironmentHash(repoRoot, inputs) {
  const digest = createHash('sha256')
  const add = (label, bytes) =>
    digest
      .update(`${label}\0`)
      .update(bytes ?? '<missing>')
      .update('\0')
  add('script', readOrNull(scriptPath))
  // Installed vite, rollup, esbuild and bundled dependency versions.
  add(
    'lock',
    readOrNull(path.join(repoRoot, 'node_modules/.package-lock.json')) ??
      readOrNull(path.join(repoRoot, 'package-lock.json'))
  )
  add('node', process.versions.node.split('.')[0])
  // Vite's TypeScript transform reads the nearest tsconfig.json of each source.
  const tsconfigs = new Set()
  for (const { path: input } of inputs) {
    if (input.startsWith('node_modules/')) continue
    for (let dir = path.dirname(path.join(repoRoot, input)); ; dir = path.dirname(dir)) {
      tsconfigs.add(path.join(dir, 'tsconfig.json'))
      if (path.dirname(dir) === dir) break
    }
  }
  for (const file of [...tsconfigs].sort()) add('tsconfig', readOrNull(file))
  return digest.digest('hex')
}

/** True when a rebuild would write exactly the files that are already on disk. */
function isDocumentWorkerUpToDate(repoRoot, versions, notices) {
  let state
  try {
    state = JSON.parse(fs.readFileSync(path.join(repoRoot, documentWorkerBuildStatePath), 'utf8'))
  } catch {
    return false
  }
  if (state?.version !== buildStateVersion || !Array.isArray(state.inputs) || !state.inputs.length)
    return false
  for (const input of state.inputs) {
    let source
    try {
      source = fs.readFileSync(path.join(repoRoot, input.path), 'utf8')
    } catch {
      return false
    }
    if (hash(source) !== input.sha256) return false
  }
  if (buildEnvironmentHash(repoRoot, state.inputs) !== state.environment) return false
  const output = path.join(repoRoot, 'out/document-worker')
  const index = readOrNull(path.join(output, 'index.cjs'))
  if (!index || hash(index) !== state.indexSha256) return false
  const writtenNotices = readOrNull(path.join(output, 'THIRD-PARTY-NOTICES.txt'))
  if (!writtenNotices || !writtenNotices.equals(Buffer.from(notices))) return false
  const manifest = readOrNull(path.join(output, 'manifest.json'))
  try {
    return manifest?.toString('utf8') === serializeManifest(createManifest(repoRoot, versions))
  } catch {
    return false
  }
}

/** Records the source text the build transformed, so the state matches the bundle exactly. */
const recordBuildInputs = (repoRoot, inputs) => ({
  name: 'magicpot-document-worker-inputs',
  enforce: 'pre',
  transform: {
    order: 'pre',
    handler(code, id) {
      const key = inputKey(repoRoot, id)
      if (key === null) return null
      const digest = key === undefined ? undefined : hash(code)
      inputs.set(key, inputs.has(key) && inputs.get(key) !== digest ? undefined : digest)
      return null
    }
  }
})

function writeBuildState(repoRoot, buildResult, inputs) {
  const modules = new Set()
  for (const output of [buildResult].flat())
    for (const chunk of output?.output ?? [])
      if (chunk.type === 'chunk') for (const id of Object.keys(chunk.modules)) modules.add(id)
  const bundled = new Map()
  for (const id of modules) {
    const key = inputKey(repoRoot, id)
    if (key === null) continue
    // Unknown, outside the workspace or read twice with different text: always rebuild.
    if (!key || !inputs.get(key)) return
    bundled.set(key, inputs.get(key))
  }
  if (!bundled.size) return
  const sorted = [...bundled]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([input, sha256]) => ({ path: input, sha256 }))
  const statePath = path.join(repoRoot, documentWorkerBuildStatePath)
  fs.mkdirSync(path.dirname(statePath), { recursive: true })
  const state = {
    version: buildStateVersion,
    environment: buildEnvironmentHash(repoRoot, sorted),
    indexSha256: hash(fs.readFileSync(path.join(repoRoot, 'out/document-worker/index.cjs'))),
    inputs: sorted
  }
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n')
}

/**
 * Independent fixed input. Never adds a second electron-vite main input or clears out/main.
 * `ifChanged` (dev only) returns the existing manifest when a rebuild would change nothing.
 */
export async function buildDocumentWorker({ repoRoot = defaultRoot, ifChanged = false } = {}) {
  const require = createRequire(path.join(repoRoot, 'package.json'))
  const versions = {}
  let notices = 'MagicPot document text worker third-party notices\n\n'
  for (const [name, expected] of [
    ['pdfjs-dist', '6.3.289'],
    ['saxes', '6.0.0'],
    ['xmlchars', '2.2.0'],
    ['zod', null]
  ]) {
    const jsonPath = resolvePackageJson(require, name)
    const pkg = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    if (expected && pkg.version !== expected)
      throw new Error('Document dependency version mismatch')
    if (
      name === 'pdfjs-dist' &&
      (pkg.name !== name || pkg.main !== 'build/pdf.mjs' || Object.hasOwn(pkg, 'exports'))
    )
      throw new Error('Document dependency resolution mismatch')
    versions[name] = pkg.version
    const root = path.dirname(jsonPath)
    const licenseName = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'].find((file) =>
      fs.existsSync(path.join(root, file))
    )
    // saxes 6's npm tarball omits its upstream LICENSE. Preserve the exact tagged
    // license offline; no network fetch or install script is allowed at build time.
    const licensePath = licenseName
      ? path.join(root, licenseName)
      : name === 'saxes'
        ? path.join(repoRoot, 'scripts/licenses/saxes-6.0.0-LICENSE.txt')
        : null
    if (!licensePath) throw new Error('Document dependency license missing')
    notices += `=== ${name} ${pkg.version} (${pkg.license}) ===\n${fs.readFileSync(licensePath, 'utf8')}\n\n`
    if (name === 'saxes')
      notices += 'Source: https://raw.githubusercontent.com/lddubeau/saxes/v6.0.0/LICENSE\n\n'
  }
  const output = path.join(repoRoot, 'out/document-worker')
  if (ifChanged && isDocumentWorkerUpToDate(repoRoot, versions, notices)) {
    console.log('Document worker is up to date; skipped the rebuild')
    return JSON.parse(fs.readFileSync(path.join(output, 'manifest.json'), 'utf8'))
  }
  fs.rmSync(path.join(repoRoot, documentWorkerBuildStatePath), { force: true })
  fs.mkdirSync(output, { recursive: true })
  // Imported here so the up-to-date check above does not pay for loading Vite.
  const { build } = await import('vite')
  const inputs = new Map()
  const buildResult = await build({
    root: repoRoot,
    configFile: false,
    logLevel: 'warn',
    plugins: [recordBuildInputs(repoRoot, inputs)],
    build: {
      target: 'node24',
      outDir: output,
      emptyOutDir: false,
      minify: false,
      sourcemap: false,
      lib: {
        entry: path.join(
          repoRoot,
          'packages/app/src/main/agentLocalFiles/documents/documentWorkerEntry.ts'
        ),
        formats: ['cjs'],
        fileName: () => 'index.cjs'
      },
      rollupOptions: {
        external: (id) => id.startsWith('node:') || id.startsWith('pdfjs-dist/'),
        output: { inlineDynamicImports: true, dynamicImportInCjs: true }
      }
    }
  })
  fs.writeFileSync(path.join(output, 'THIRD-PARTY-NOTICES.txt'), notices)
  const manifest = createManifest(repoRoot, versions)
  fs.writeFileSync(path.join(output, 'manifest.json'), serializeManifest(manifest))
  try {
    writeBuildState(repoRoot, buildResult, inputs)
  } catch {
    // Only the next --if-changed skip is lost.
    fs.rmSync(path.join(repoRoot, documentWorkerBuildStatePath), { force: true })
  }
  console.log(JSON.stringify({ output, versions, files: manifest.files }, null, 2))
  return manifest
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildDocumentWorker({ ifChanged: process.argv.slice(2).includes('--if-changed') }).catch(() => {
    console.error('Document worker build failed')
    process.exitCode = 1
  })
}
