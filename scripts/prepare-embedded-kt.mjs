import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')

// python-build-standalone CPython 3.13.12, Windows x86_64, install-only archive.
const pythonVersion = process.env.KT_PYTHON_VERSION || '3.13.12'
const pythonTag = process.env.KT_PYTHON_TAG || '20260203'
const pythonArch = process.env.KT_PYTHON_ARCH || 'x86_64-pc-windows-msvc'
const pythonArchiveName = `cpython-${pythonVersion}+${pythonTag}-${pythonArch}-install_only.tar.gz`
const pythonArchiveUrl =
  process.env.KT_PYTHON_URL ||
  `https://github.com/astral-sh/python-build-standalone/releases/download/${pythonTag}/${pythonArchiveName}`
const pythonSha256 =
  process.env.KT_PYTHON_SHA256 || 'b32c687869cf13d6d2f0c6a19fcbaa9868603d9b1c79117e2184e94a3adfc5c7'

const ktSourceDir = path.join(repoRoot, 'vendor', 'kohakuterrarium')
const requirementsLockPath = path.join(scriptDir, 'kt-python', 'requirements.lock')
// The license texts of the new panel that ship with the app (scripts/build-kt-panel-licenses.mjs).
const ktPanelNoticesPath = path.join(
  repoRoot,
  'packages/runtime-assets/resources/licenses/THIRD_PARTY_KT_PANEL.txt'
)

const defaultCacheRoot = path.join(repoRoot, '.cache', 'kt-python')
const defaultOutRoot = path.join(repoRoot, '.staging', 'embedded')

const KT_PYTHON_CACHE_OVERRIDE = 'KT_PYTHON_CACHE'
const KT_OUT_OVERRIDE = 'KT_OUT'

// sha256 of every staged file; files whose path matches an excluded pattern are skipped, so two
// runs over the same source produce the same manifest.
const excludedPathPatterns = [/__pycache__$/i, /\.pyc$/i, /\.pyo$/i]

function runLog(message) {
  console.log(`[prepare-embedded-kt] ${message}`)
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

function removeTree(dirPath) {
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true })
  }
}

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function walkFiles(root, onFile) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name)
    if (entry.isDirectory()) walkFiles(entryPath, onFile)
    else if (entry.isFile()) onFile(entryPath)
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

async function downloadFile(url, destination) {
  const protocol = new URL(url).protocol
  if (protocol === 'file:') {
    fs.copyFileSync(fileURLToPath(url), destination)
    return
  }
  if (protocol !== 'https:') {
    throw new Error(`Unsupported download protocol: ${url}`)
  }
  await downloadHttps(url, destination, 0)
}

function downloadHttps(url, destination, redirectCount) {
  if (redirectCount > 5) {
    return Promise.reject(new Error(`Too many redirects while downloading ${url}`))
  }
  return new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume()
        const redirectedUrl = new URL(response.headers.location, url).toString()
        downloadHttps(redirectedUrl, destination, redirectCount + 1).then(resolve, reject)
        return
      }
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error(`Download failed (${response.statusCode}): ${url}`))
        return
      }
      const tempPath = `${destination}.tmp`
      const file = fs.createWriteStream(tempPath)
      response.pipe(file)
      file.on('finish', () => {
        file.close(() => {
          fs.renameSync(tempPath, destination)
          resolve()
        })
      })
      file.on('error', reject)
    })
    request.on('error', reject)
  })
}

async function ensureVerifiedDownload({ url, destination, sha256, label }) {
  if (fs.existsSync(destination)) {
    const existing = sha256File(destination)
    if (existing === sha256.toLowerCase()) {
      runLog(`Reusing cached ${label}: ${destination}`)
      return destination
    }
    runLog(`Cached ${label} has the wrong sha256; redownloading: ${destination}`)
    fs.rmSync(destination, { force: true })
  }
  ensureDir(path.dirname(destination))
  runLog(`Downloading ${label}: ${url}`)
  await downloadFile(url, destination)
  const actual = sha256File(destination)
  if (actual !== sha256.toLowerCase()) {
    fs.rmSync(destination, { force: true })
    throw new Error(`${label} sha256 mismatch: expected ${sha256}, got ${actual}`)
  }
  return destination
}

function extractTarGz(archivePath, destinationDir) {
  removeTree(destinationDir)
  ensureDir(destinationDir)
  // Node's zlib cannot decompress tar.gz directly. On Windows use the bundled bsdtar
  // (%SystemRoot%\System32\tar.exe, present since Windows 10): a tar earlier in PATH may be
  // GNU tar, which eats backslashes and treats a leading "C:" as host:path. bsdtar handles
  // drive-letter paths directly, so paths are still passed with forward slashes for it.
  const windowsTar = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\tar.exe`
  const tarCommand = process.platform === 'win32' ? windowsTar : 'tar'
  execFileSync(
    tarCommand,
    ['-xzf', archivePath.split(path.sep).join('/'), '-C', destinationDir.split(path.sep).join('/')],
    { stdio: 'inherit' }
  )
}

// The build machine may carry a desktop KohakuTerrarium installation whose global environment
// variables point PYTHONPATH at the user's runtime; a staged kt_python must never see them.
function ktPythonEnv() {
  const env = {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1'
  }
  delete env.PYTHONPATH
  delete env.PYTHONHOME
  return env
}

function flattenSingleChild(dirPath) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  if (entries.length !== 1 || !entries[0].isDirectory()) return
  const childDir = path.join(dirPath, entries[0].name)
  for (const entry of fs.readdirSync(childDir)) {
    fs.renameSync(path.join(childDir, entry), path.join(dirPath, entry))
  }
  fs.rmSync(childDir, { recursive: true, force: true })
}

function pythonExecutable(pythonDir) {
  const exe = path.join(pythonDir, process.platform === 'win32' ? 'python.exe' : 'bin/python3')
  if (!fs.existsSync(exe)) {
    throw new Error(`Missing KT Python executable: ${exe}`)
  }
  return exe
}

function pipInstallRequirements(pythonDir, requirementsPath, options = {}) {
  runLog(`Installing KT dependencies from ${path.relative(repoRoot, requirementsPath)}`)
  execFileSync(
    options.pythonCommand ?? pythonExecutable(pythonDir),
    [
      ...(options.pythonCommandArgs ?? []),
      '-m',
      'pip',
      '--disable-pip-version-check',
      '--retries',
      '5',
      '--timeout',
      '120',
      'install',
      '--no-compile',
      '--no-deps',
      '--only-binary',
      ':all:',
      '--require-hashes',
      '-r',
      requirementsPath
    ],
    {
      cwd: repoRoot,
      env: ktPythonEnv(),
      stdio: 'inherit'
    }
  )
}

function copyTree({ sourceDir, destinationDir, label, shouldCopy = () => true }) {
  removeTree(destinationDir)
  ensureDir(path.dirname(destinationDir))
  let files = 0
  let bytes = 0
  walkFiles(sourceDir, (sourcePath) => {
    if (!shouldCopy(sourcePath)) return
    const relative = path.relative(sourceDir, sourcePath)
    const destination = path.join(destinationDir, relative)
    ensureDir(path.dirname(destination))
    fs.copyFileSync(sourcePath, destination)
    files += 1
    bytes += fs.statSync(sourcePath).size
  })
  if (files === 0) {
    throw new Error(`Nothing to stage for ${label}: ${sourceDir}`)
  }
  runLog(`Staged ${label}: ${files} files, ${(bytes / 1024 / 1024).toFixed(1)} MiB`)
  return { files, bytes }
}

function isCacheArtifact(relativePath) {
  return excludedPathPatterns.some((pattern) => pattern.test(relativePath))
}

// What KohakuTerrarium and pip read beside the packed Python. With them the libraries of KT's
// extensions go into KT's data folder, and pip never removes one of KT's own to make room.
// packages/terrarium-core/src/ktOwnLibraries.ts looks for exactly these.
function writeOwnLibraryMarks(pythonDir) {
  const mark = { manager: 'winget', package: 'MagicPot' }
  fs.writeFileSync(path.join(pythonDir, 'installed-by.json'), `${JSON.stringify(mark)}\n`)
  fs.writeFileSync(path.join(pythonDir, 'pip.ini'), '[install]\nignore-installed = true\n')
}

function writeManifest(outRoot, pythonDir, ktDir) {
  const entries = []
  for (const [root, label] of [
    [pythonDir, 'kt_python'],
    [ktDir, 'kohakuterrarium']
  ]) {
    walkFiles(root, (filePath) => {
      const relative = toPosix(path.relative(root, filePath))
      if (isCacheArtifact(relative)) return
      entries.push(`${label}/${relative}:${sha256File(filePath)}`)
    })
  }
  entries.sort()
  const manifestPath = path.join(outRoot, 'kt-manifest.txt')
  fs.writeFileSync(manifestPath, `${entries.join('\n')}\n`)
  runLog(`Manifest: ${manifestPath} (${entries.length} entries)`)
  return { manifestPath, count: entries.length }
}

function collectThirdPartyLicenses(pythonDir, destinationPath) {
  const siteDir = path.join(pythonDir, 'Lib', 'site-packages')
  if (!fs.existsSync(siteDir)) {
    throw new Error(`Missing site-packages directory: ${siteDir}`)
  }
  const rows = []
  for (const entry of fs.readdirSync(siteDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/\.dist-info$/i.test(entry.name)) continue
    const distInfoDir = path.join(siteDir, entry.name)
    const metadata = fs.readFileSync(path.join(distInfoDir, 'METADATA'), 'utf8')
    const name = /^Name: (.+)$/m.exec(metadata)?.[1]?.trim() ?? entry.name
    const version = /^Version: (.+)$/m.exec(metadata)?.[1]?.trim() ?? ''
    const licenseExpression = /^License-Expression: (.+)$/m.exec(metadata)?.[1]?.trim()
    const licenseText = /^License: (.+)$/m.exec(metadata)?.[1]?.trim()
    // Older packages state their license only as classifiers, one per line.
    const licenseClassifiers = metadata
      .split('\n')
      .map((line) => /^Classifier: License :: (.+)$/.exec(line)?.[1]?.trim())
      .filter((classifier) => classifier !== undefined)
    const license = licenseExpression || licenseText || licenseClassifiers.join(' / ')
    // Some distributions keep their license texts in a "licenses" subdirectory rather than flat
    // dist-info files; list those entries too, not just the top-level file names.
    const licenseEntries = fs
      .readdirSync(distInfoDir, { withFileTypes: true })
      .filter((entry) => /^(licen[cs]e|copying|notice)/i.test(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name))
    const licenseFiles = licenseEntries.flatMap((entry) =>
      entry.isDirectory()
        ? fs
            .readdirSync(path.join(distInfoDir, entry.name))
            .map((nested) => `${entry.name}/${nested}`)
        : [entry.name]
    )
    rows.push({ name, version, license, licenseFiles })
  }
  rows.sort((a, b) => a.name.localeCompare(b.name))
  const lines = [
    'Third-party packages shipped inside kt_python (from scripts/kt-python/requirements.lock).',
    '',
    ...rows.flatMap((row) => [
      `${row.name} ${row.version}`,
      `  license: ${row.license || 'unknown'}`,
      ...row.licenseFiles.map((fileName) => `  ${fileName}`)
    ])
  ]
  ensureDir(path.dirname(destinationPath))
  fs.writeFileSync(destinationPath, `${lines.join('\n')}\n`)
  runLog(`Third-party license inventory: ${destinationPath} (${rows.length} packages)`)
  return { destinationPath, count: rows.length }
}

function requiredFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing ${label}: ${filePath}`)
  }
  return filePath
}

function verifyKtSourceTree(sourceDir) {
  requiredFile(
    path.join(sourceDir, 'src', 'kohakuterrarium', 'serving', 'desktop', 'server.py'),
    'KT desktop server entrypoint'
  )
  requiredFile(path.join(sourceDir, 'LICENSE'), 'KT license file')
}

// The new panel is the page of KohakuTerrarium's VS Code extension, as the KT source holds it.
// Nothing of it is built or downloaded here, and no version of it is named.
const ktExtensionRequired = ['dist/extension.cjs', 'dist/bridge.js', 'dist/page/index.html']
const ktExtensionParts =
  /^(?:dist|media|l10n)\/|^package\.json$|^(?:licen[sc]e|notice|copying|third[-_]?party)[^/]*$/i
// What the extension's own .vscodeignore leaves out of those parts.
const ktExtensionLeftOut =
  /(?:^|\/)(?:node_modules|\.tmp[^/]*)(?:\/|$)|^media\/store\/|^dist\/page\/ext-shared\/testing\/|\.(?:map|log|tmp)$/i

/** The license texts that ship with the app must be those of the panel that is packed. */
function verifyKtPanelNotices(extensionDir, noticesPath) {
  const read = (take) => {
    try {
      return take()
    } catch {
      return undefined
    }
  }
  const panel = read(
    () => JSON.parse(fs.readFileSync(path.join(extensionDir, 'package.json'), 'utf8')).version
  )
  const texts = read(
    () =>
      /适用于 KohakuTerrarium VS Code 扩展 ([^\s。]+)。/.exec(
        fs.readFileSync(noticesPath, 'utf8')
      )[1]
  )
  if (typeof panel === 'string' && panel === texts) return
  throw new Error(
    `新面板和随应用带的许可原文对不上：面板版本 ${panel ?? '读不出'}，许可原文版本 ${texts ?? '读不出'}（${noticesPath}）。` +
      '请先重跑 scripts/build-kt-panel-licenses.mjs <KT 源码> <KT 源码>/extensions/vscode，再打包。'
  )
}

/** True when the source holds the built panel, false when it holds none; half of one stops. */
function verifyKtExtension(sourceDir, noticesPath) {
  const extensionDir = path.join(sourceDir, 'extensions', 'vscode')
  const missing = ktExtensionRequired.filter(
    (file) => !fs.statSync(path.join(extensionDir, file), { throwIfNoEntry: false })?.isFile()
  )
  if (missing.length === ktExtensionRequired.length) return false
  if (missing.length > 0) {
    throw new Error(
      `Only part of the new panel is built in ${extensionDir}; missing: ${missing.join(', ')}`
    )
  }
  requiredFile(path.join(extensionDir, 'package.json'), 'KT extension package.json')
  verifyKtPanelNotices(extensionDir, noticesPath)
  return true
}

export function stageKtExtension(sourceDir, ktDir, noticesPath = ktPanelNoticesPath) {
  const present = verifyKtExtension(sourceDir, noticesPath)
  // What an earlier run staged must not stay.
  removeTree(path.join(ktDir, 'extensions'))
  if (!present) {
    runLog('不含新面板，应用会用旧面板 (the KT source has no built extensions/vscode)')
    return false
  }
  const extensionDir = path.join(sourceDir, 'extensions', 'vscode')
  copyTree({
    sourceDir: extensionDir,
    destinationDir: path.join(ktDir, 'extensions', 'vscode'),
    label: 'KT VS Code extension (the new panel)',
    shouldCopy: (sourcePath) => {
      const relative = toPosix(path.relative(extensionDir, sourcePath))
      return ktExtensionParts.test(relative) && !ktExtensionLeftOut.test(relative)
    }
  })
  return true
}

export function resolveKtPythonLayout(options = {}) {
  const outRoot = path.resolve(options.outRoot ?? process.env[KT_OUT_OVERRIDE] ?? defaultOutRoot)
  const cacheRoot = path.resolve(
    options.cacheRoot ?? process.env[KT_PYTHON_CACHE_OVERRIDE] ?? defaultCacheRoot
  )
  return {
    outRoot,
    cacheRoot,
    pythonDir: path.join(outRoot, 'kt_python'),
    ktDir: path.join(outRoot, 'kohakuterrarium'),
    manifestPath: path.join(outRoot, 'kt-manifest.txt'),
    licenseInventoryPath: path.join(outRoot, 'THIRD_PARTY_KT')
  }
}

export function isKtStageCacheArtifact(relativePath) {
  return isCacheArtifact(relativePath)
}

export async function prepareEmbeddedKt(options = {}) {
  if (process.platform !== 'win32') {
    throw new Error('prepare-embedded-kt currently stages the Windows KT runtime only')
  }
  const sourceDir = options.ktSourceDir ?? ktSourceDir
  const requirements = options.requirementsLockPath ?? requirementsLockPath
  verifyKtSourceTree(sourceDir)
  const noticesPath = options.ktPanelNoticesPath ?? ktPanelNoticesPath
  // Before anything is downloaded or installed.
  verifyKtExtension(sourceDir, noticesPath)
  requiredFile(requirements, 'KT requirements lock')

  const layout = resolveKtPythonLayout(options)
  const cacheDir = path.join(layout.cacheRoot, 'archives')
  ensureDir(cacheDir)

  const archivePath = await ensureVerifiedDownload({
    url: options.pythonUrl ?? pythonArchiveUrl,
    sha256: options.pythonSha256 ?? pythonSha256,
    destination: path.join(cacheDir, pythonArchiveName),
    label: 'KT Python'
  })

  runLog(`Extracting ${path.basename(archivePath)}`)
  extractTarGz(archivePath, layout.pythonDir)
  // The install-only archive unpacks one directory holding the interpreter; flatten it into the
  // staged root so kt_python\\python.exe sits where findKtInstallation expects it.
  flattenSingleChild(layout.pythonDir)
  pipInstallRequirements(layout.pythonDir, requirements, {
    pythonCommand: options.pythonCommand,
    pythonCommandArgs: options.pythonCommandArgs
  })

  copyTree({
    sourceDir: path.join(sourceDir, 'src'),
    destinationDir: path.join(layout.ktDir, 'src'),
    label: 'kohakuterrarium source',
    shouldCopy: (sourcePath) => !isCacheArtifact(toPosix(path.relative(sourceDir, sourcePath)))
  })
  fs.copyFileSync(path.join(sourceDir, 'LICENSE'), path.join(layout.ktDir, 'LICENSE'))
  stageKtExtension(sourceDir, layout.ktDir, noticesPath)
  // Only now: the install above must not read this pip.ini.
  writeOwnLibraryMarks(layout.pythonDir)

  const manifest = writeManifest(layout.outRoot, layout.pythonDir, layout.ktDir)
  const licenses = collectThirdPartyLicenses(layout.pythonDir, layout.licenseInventoryPath)

  runLog(`Wrote ${layout.pythonDir} and ${layout.ktDir}`)
  return {
    ...layout,
    pythonFileCount: manifest.count,
    licensePackageCount: licenses.count
  }
}

// Run when this file is the entry module. import.meta.main (Node >= 22.18) compares the real
// entry module, so junctions and alternate spellings of the path still work.
const isEntryModule =
  typeof import.meta.main === 'boolean'
    ? import.meta.main
    : (() => {
        const entry = process.argv[1]
        if (!entry) return false
        const normalize = (filePath) =>
          process.platform === 'win32' ? filePath.toLowerCase() : filePath
        try {
          return (
            normalize(fs.realpathSync(entry)) ===
            normalize(fs.realpathSync(fileURLToPath(import.meta.url)))
          )
        } catch {
          return normalize(path.resolve(entry)) === normalize(fileURLToPath(import.meta.url))
        }
      })()

if (isEntryModule) {
  prepareEmbeddedKt()
    .then((result) => {
      console.log(JSON.stringify({ pythonDir: result.pythonDir, ktDir: result.ktDir }, null, 2))
    })
    .catch((error) => {
      console.error(error)
      process.exit(1)
    })
}
