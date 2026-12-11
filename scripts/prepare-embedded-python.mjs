import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  embeddedRuntimeExtras,
  embeddedTorchRequirements,
  installEmbeddedRequirements
} from './install-embedded-requirements.mjs'
import {
  createEmbeddedRequirementsInput,
  validateEmbeddedAugmentationPackages
} from './embedded-requirements-compatibility.mjs'
import {
  assertEmbeddedPythonReusePolicy,
  assertReusablePythonPaths,
  assertReusedEmbeddedModuleFiles,
  assertReusedEmbeddedModulePaths,
  prepareEmbeddedPythonBase,
  reuseEmbeddedPythonRequested
} from './embedded-python-reuse.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')
const stagingRoot = path.join(repoRoot, '.staging', 'embedded')
const comfyDir = path.join(stagingRoot, 'ComfyUI')
const pythonDir = path.join(stagingRoot, 'python_embeded')
const cacheRoot = path.join(repoRoot, '.cache', 'embedded-python')
const currentPhasePath = path.join(stagingRoot, 'embedded-python-current-phase.txt')
const lastSuccessfulPhasePath = path.join(stagingRoot, 'embedded-python-last-successful-phase.txt')

const pythonVersion = process.env.EMBEDDED_PYTHON_VERSION || '3.13.11'
const pythonArch = process.env.EMBEDDED_PYTHON_ARCH || 'amd64'
const pythonZipName = `python-${pythonVersion}-embed-${pythonArch}.zip`
const pythonZipUrl =
  process.env.EMBEDDED_PYTHON_ZIP_URL ||
  `https://www.python.org/ftp/python/${pythonVersion}/${pythonZipName}`
const getPipUrl = process.env.EMBEDDED_GET_PIP_URL || 'https://bootstrap.pypa.io/get-pip.py'
const torchIndexUrl =
  process.env.EMBEDDED_TORCH_INDEX_URL || 'https://download.pytorch.org/whl/cu130'
const llamaCppIndexUrl =
  process.env.EMBEDDED_LLAMA_CPP_INDEX_URL || 'https://abetlen.github.io/llama-cpp-python/whl/cpu'
const llamaCppPythonVersion = process.env.EMBEDDED_LLAMA_CPP_PYTHON_VERSION || '0.3.19'
const llamaCppWheelName = `llama_cpp_python-${llamaCppPythonVersion}-cp313-cp313-win_amd64.whl`
const llamaCppWheelUrl =
  process.env.EMBEDDED_LLAMA_CPP_WHEEL_URL ||
  `https://github.com/abetlen/llama-cpp-python/releases/download/v${llamaCppPythonVersion}/${llamaCppWheelName}`
const llamaCppWheelSha256 =
  process.env.EMBEDDED_LLAMA_CPP_WHEEL_SHA256 ||
  'a7ff33fd7f76f4d747f13e032c66747c3c8b05b4ea185609c6b133032ec7249a'
const transformersVersion = process.env.EMBEDDED_TRANSFORMERS_VERSION || '4.57.6'
const huggingfaceHubVersion = process.env.EMBEDDED_HUGGINGFACE_HUB_VERSION || '0.36.2'
const decoratorVersion = process.env.EMBEDDED_DECORATOR_VERSION || '4.4.2'

const skipTorch = process.env.EMBEDDED_SKIP_TORCH === '1'
const skipSmoke = process.env.EMBEDDED_SKIP_SMOKE === '1'
const strictSmoke = process.env.EMBEDDED_STRICT_SMOKE !== '0'
const dryRun = process.env.EMBEDDED_DRY_RUN === '1'
// EMBEDDED_PRUNE_REPORT_ONLY=1 prints what the pruning phase would delete (bytes, files and
// samples per rule) and deletes nothing, so it is safe to run against a live staging runtime.
const pruneReportOnly = process.env.EMBEDDED_PRUNE_REPORT_ONLY === '1'
const pruneReportSampleCount = Number.parseInt(process.env.EMBEDDED_PRUNE_REPORT_SAMPLES ?? '', 10)
const pruneReportSamples = Number.isNaN(pruneReportSampleCount) ? 5 : pruneReportSampleCount
const reusePython = reuseEmbeddedPythonRequested(process.env.EMBEDDED_REUSE_PYTHON)
const requirementsMode = process.env.EMBEDDED_REQUIREMENTS_MODE || 'prefer-fixed'
const pruneRuntime = process.env.EMBEDDED_PRUNE_RUNTIME !== '0'
const keepOnnxRuntimeGpu = process.env.EMBEDDED_KEEP_ONNXRUNTIME_GPU === '1'
const keepTorchMultiGpuSolver = process.env.EMBEDDED_KEEP_TORCH_MULTI_GPU_SOLVER === '1'
const keepTorchNvrtcAlt = process.env.EMBEDDED_KEEP_TORCH_NVRTC_ALT === '1'
const keepUvInstaller = process.env.EMBEDDED_KEEP_UV_INSTALLER === '1'

function assertInsideRepo(targetPath) {
  const resolved = path.resolve(targetPath)
  const rootWithSep = repoRoot.endsWith(path.sep) ? repoRoot : `${repoRoot}${path.sep}`
  if (resolved !== repoRoot && !resolved.startsWith(rootWithSep)) {
    throw new Error(`Refusing to touch path outside repo: ${resolved}`)
  }
  return resolved
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

function removeDir(dirPath) {
  const resolved = assertInsideRepo(dirPath)
  if (fs.existsSync(resolved)) {
    fs.rmSync(resolved, { recursive: true, force: true })
  }
}

function assertInsideRuntimeRoots(targetPath, roots) {
  const resolved = path.resolve(targetPath)
  const inside = roots.some((root) => {
    const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`
    return resolved === root || resolved.startsWith(rootWithSep)
  })
  if (!inside) {
    throw new Error(`Refusing to touch path outside the embedded runtime: ${resolved}`)
  }
  return resolved
}

function run(command, args, options = {}) {
  console.log(`[prepare-embedded-python] ${command} ${args.join(' ')}`)
  execFileSync(command, args, {
    cwd: options.cwd || repoRoot,
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONNOUSERSITE: '1',
      ...options.env
    },
    stdio: 'inherit'
  })
}

function runCapture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoRoot,
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONNOUSERSITE: '1',
      ...options.env
    },
    encoding: 'utf8'
  })
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  return result
}

function downloadFile(url, destination, redirectCount = 0) {
  if (redirectCount > 5) {
    return Promise.reject(new Error(`Too many redirects while downloading ${url}`))
  }

  ensureDir(path.dirname(destination))
  return new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume()
        const redirectedUrl = new URL(response.headers.location, url).toString()
        downloadFile(redirectedUrl, destination, redirectCount + 1).then(resolve, reject)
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

async function ensureDownloaded(url, destination) {
  if (fs.existsSync(destination) && process.env.EMBEDDED_FORCE_DOWNLOAD !== '1') {
    console.log(`[prepare-embedded-python] Reusing ${destination}`)
    return
  }
  console.log(`[prepare-embedded-python] Downloading ${url}`)
  await downloadFile(url, destination)
}

function extractPython(zipPath) {
  removeDir(pythonDir)
  ensureDir(pythonDir)

  try {
    run('tar', ['-xf', zipPath, '-C', pythonDir])
  } catch (error) {
    if (process.platform !== 'win32') throw error
    run('powershell', [
      '-NoProfile',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replaceAll("'", "''")}' -DestinationPath '${pythonDir.replaceAll("'", "''")}' -Force`
    ])
  }
}

function configureEmbeddedPythonPath() {
  const [major, minor] = pythonVersion.split('.')
  const pthFile = path.join(pythonDir, `python${major}${minor}._pth`)
  if (!fs.existsSync(pthFile)) {
    throw new Error(`Missing Python path file: ${pthFile}`)
  }

  const lines = fs.readFileSync(pthFile, 'utf8').split(/\r?\n/)
  const normalized = lines
    .map((line) => (line.trim() === '#import site' ? 'import site' : line))
    .filter((line) => line.trim() !== '../ComfyUI')

  normalized.unshift('../ComfyUI')
  if (!normalized.some((line) => line.trim() === 'import site')) {
    normalized.push('import site')
  }

  fs.writeFileSync(pthFile, `${normalized.join('\n')}\n`)
}

function pythonExe() {
  const exe = path.join(pythonDir, process.platform === 'win32' ? 'python.exe' : 'python')
  if (!fs.existsSync(exe)) {
    throw new Error(`Missing staged Python executable: ${exe}`)
  }
  return exe
}

function pip(args) {
  run(pythonExe(), [
    '-s',
    '-m',
    'pip',
    '--disable-pip-version-check',
    '--retries',
    '5',
    '--timeout',
    '120',
    ...args
  ])
}

function extraIndexArgs() {
  return ['--extra-index-url', torchIndexUrl, '--extra-index-url', llamaCppIndexUrl]
}

function writeConstraints() {
  const constraintsPath = path.join(stagingRoot, 'constraints.txt')
  fs.writeFileSync(
    constraintsPath,
    [
      `llama-cpp-python==${llamaCppPythonVersion}`,
      `transformers==${transformersVersion}`,
      `huggingface-hub==${huggingfaceHubVersion}`,
      `decorator==${decoratorVersion}`,
      'numpy<2.5',
      ...embeddedTorchRequirements,
      ''
    ].join('\n')
  )
  return constraintsPath
}

function bootstrapPip(getPipPath) {
  run(pythonExe(), ['-s', getPipPath])
  pip(['install', '--upgrade', 'pip', 'setuptools', 'wheel'])
}

function installTorchStack() {
  if (skipTorch) {
    console.log('[prepare-embedded-python] Skipping torch install because EMBEDDED_SKIP_TORCH=1')
    return
  }
  pip([
    'install',
    '--upgrade',
    '--prefer-binary',
    ...embeddedTorchRequirements,
    '--index-url',
    torchIndexUrl
  ])
}

function walkFiles(root, onFile) {
  if (!fs.existsSync(root)) return
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name)
    if (entry.isDirectory()) {
      walkFiles(entryPath, onFile)
    } else if (entry.isFile()) {
      onFile(entryPath)
    }
  }
}

function walkDirs(root, onDir) {
  if (!fs.existsSync(root)) return
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const entryPath = path.join(root, entry.name)
    onDir(entryPath, entry.name)
    walkDirs(entryPath, onDir)
  }
}

function getCustomNodeRequirementFiles() {
  const requirementFiles = []
  walkFiles(path.join(comfyDir, 'custom_nodes'), (filePath) => {
    if (/^requirements.*\.txt$/i.test(path.basename(filePath))) {
      requirementFiles.push(filePath)
    }
  })
  requirementFiles.sort((a, b) => a.localeCompare(b))

  if (requirementsMode === 'all') {
    return requirementFiles
  }

  const byDir = new Map()
  for (const filePath of requirementFiles) {
    const dir = path.dirname(filePath)
    const current = byDir.get(dir) || []
    current.push(filePath)
    byDir.set(dir, current)
  }

  const selected = []
  for (const files of byDir.values()) {
    const fixed = files.find(
      (filePath) => path.basename(filePath).toLowerCase() === 'requirements_fixed.txt'
    )
    const regular = files.find(
      (filePath) => path.basename(filePath).toLowerCase() === 'requirements.txt'
    )
    selected.push(fixed || regular || files[0])
  }

  return selected.sort((a, b) => a.localeCompare(b))
}

function installRequirements(constraintsPath) {
  const comfyRequirements = path.join(comfyDir, 'requirements.txt')
  if (!fs.existsSync(comfyRequirements)) {
    throw new Error(`Missing ComfyUI requirements: ${comfyRequirements}`)
  }

  const customRequirementFiles = getCustomNodeRequirementFiles()
  const manifestPath = path.join(stagingRoot, 'custom-node-requirements.json')
  fs.writeFileSync(
    manifestPath,
    `${JSON.stringify(
      customRequirementFiles.map((filePath) => path.relative(stagingRoot, filePath)),
      null,
      2
    )}\n`
  )

  const compatibilityRoot = path.join(stagingRoot, 'runtime-requirements')
  const runtimeRequirementFiles = customRequirementFiles.map((file) => {
    const relative = path.relative(path.join(comfyDir, 'custom_nodes'), file)
    const output = createEmbeddedRequirementsInput(file, relative, compatibilityRoot)
    if (output === file) return file
    console.log(
      `[prepare-embedded-python] Using audited dependency compatibility input for ${relative}; vendor file unchanged`
    )
    return output
  })
  const requirementFiles = [comfyRequirements, ...runtimeRequirementFiles]
  for (const requirementsFile of requirementFiles) {
    console.log(
      `[prepare-embedded-python] Resolving ${path.relative(stagingRoot, requirementsFile)}`
    )
  }
  installEmbeddedRequirements({
    requirementFiles,
    constraintsPath,
    indexArgs: extraIndexArgs(),
    extraRequirements: embeddedRuntimeExtras,
    pip
  })
}

function verifyAugmentationPackages() {
  const inventory = runCapture(pythonExe(), [
    '-s',
    '-c',
    [
      'import importlib.metadata as metadata, json',
      'names = {"albumentations", "albumentationsx", "albucore"}',
      'print(json.dumps([{ "name": d.metadata["Name"], "version": d.version } for d in metadata.distributions() if d.metadata.get("Name", "").lower() in names]))'
    ].join('\n')
  ])
  if (inventory.status !== 0) {
    throw new Error('Unable to inspect embedded augmentation package metadata')
  }
  const packages = JSON.parse(inventory.stdout)
  fs.writeFileSync(
    path.join(stagingRoot, 'augmentation-packages.json'),
    `${JSON.stringify(packages, null, 2)}\n`
  )
  validateEmbeddedAugmentationPackages(packages)
}

async function ensureVerifiedLlamaCppWheel() {
  const wheelPath = path.join(cacheRoot, llamaCppWheelName)
  await ensureDownloaded(llamaCppWheelUrl, wheelPath)
  const actualSha256 = crypto.createHash('sha256').update(fs.readFileSync(wheelPath)).digest('hex')
  if (actualSha256 !== llamaCppWheelSha256.toLowerCase()) {
    fs.rmSync(wheelPath, { force: true })
    throw new Error(
      `llama-cpp-python wheel SHA256 mismatch: expected ${llamaCppWheelSha256}, got ${actualSha256}`
    )
  }
  return wheelPath
}

function installVerifiedLlamaCppWheel(wheelPath) {
  pip(['install', '--upgrade', '--force-reinstall', '--no-deps', wheelPath])
}

function removePythonCaches() {
  function removePycacheDirs(root) {
    if (!fs.existsSync(root)) return
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const entryPath = path.join(root, entry.name)
      if (!entry.isDirectory()) continue
      if (entry.name === '__pycache__') {
        fs.rmSync(entryPath, { recursive: true, force: true })
      } else {
        removePycacheDirs(entryPath)
      }
    }
  }

  for (const root of [pythonDir, comfyDir]) {
    walkFiles(root, (filePath) => {
      if (filePath.endsWith('.pyc')) {
        fs.rmSync(filePath, { force: true })
      }
    })
    removePycacheDirs(root)
  }
}

function directorySizeBytes(dirPath, isCounted = null) {
  let bytes = 0
  walkFiles(dirPath, (filePath) => {
    if (isCounted && isCounted(filePath)) return
    bytes += fs.statSync(filePath).size
  })
  return bytes
}

const prunableFileExtensions = new Set([
  '.pyc',
  '.pyo',
  '.lib',
  '.pdb',
  '.exp',
  '.h',
  '.hpp',
  '.c',
  '.cpp',
  '.cu',
  '.map',
  '.chm'
])

// Directory names that hold test suites across the runtime. `testing` is deliberately absent:
// those directories are importable runtime modules that shipped packages import
// (numpy.testing, absl.testing, streamlit.testing, sympy.testing, matplotlib.testing, ...).
const prunableDirectoryNames = new Set([
  'benchmark',
  'benchmarks',
  'example',
  'examples',
  'test',
  'tests'
])

// Test-data directory names restricted to Python's Lib/site-packages so custom_nodes keep any
// bundled templates, fixtures or runtime assets stored under those names.
const sitePackagesTestDataDirectoryNames = new Set(['testdata', 'test_data'])

// Test-named directories that are runtime modules; paths are relative to site-packages.
const keptTestDirectoryPaths = ['torch/testing']

const documentationExtensions = new Set(['.md', '.rst', '.txt'])
// Documentation file names worth removing; everything else (tokenizer vocabularies, character
// dictionaries, corpus data, requirements.txt, ...) is kept.
const documentationFileStemPattern =
  /^(?:readme|changelog|history|changes|news|contributing|code[_-]of[_-]conduct|install|building)(?:[._-]|$)/i
// .txt files are overwhelmingly runtime data (easyocr character dictionaries, timm synsets,
// tokenizer vocabularies, licence texts), so only the plain documentation names are removed.
const documentationTextFileStemPattern = /^(?:readme|changelog|history|changes|news)(?:[._-]|$)/i
// Licence obligations: these files must ship with the runtime.
const protectedDocumentationStemPattern =
  /^(?:licen[cs]e|copying|notice|patents?|authors?|contributors?|third[-_ ]?party|unlicense)/i
// Package data directories: .md/.rst/.txt files in them are read by the packages themselves
// (sklearn/datasets/descr/*.rst and huggingface_hub/templates/*.md for example).
const runtimeDataDirectoryNames = new Set([
  'descr',
  'templates',
  'licenses',
  'licence',
  'license',
  'static'
])
// comfyui_embedded_docs/docs is served by ComfyUI itself (app/frontend_management.py -> /docs).
const runtimeServedDocumentationPackages = new Set(['comfyui_embedded_docs'])
// Documentation files read at run time by the package that ships them
// (sklearn/datasets/_base.py calls load_descr("README.txt") for the sample images).
const keptDocumentationPaths = new Set(['sklearn/datasets/images/README.txt'])
// Packages that are installed from source can read their readme while building.
const packagingMetadataFileNames = ['setup.py', 'setup.cfg', 'pyproject.toml']

const toPosix = (value) => value.split(path.sep).join('/')

function isUnderKeptDirectory(normalized, keptPaths) {
  return keptPaths.some(
    (keptPath) => normalized === keptPath || normalized.startsWith(`${keptPath}/`)
  )
}

/**
 * Classifies one file of the embedded runtime. `sitePackagesRelativePath` is the path relative
 * to `python_embeded/Lib/site-packages`, or null when the file is outside site-packages.
 * Returns the pruning rule name, or null when the file must be kept.
 */
export function embeddedRuntimeFilePruneRule({ fileName, sitePackagesRelativePath = null }) {
  const extension = path.extname(fileName).toLowerCase()
  if (prunableFileExtensions.has(extension)) {
    return 'extension'
  }
  if (!sitePackagesRelativePath) return null
  // Type stubs (.pyi) are never pruned: lazy_loader packages such as scikit-image and librosa
  // read their __init__.pyi at import time (lazy.attach_stub), so a missing stub breaks the
  // import and every ComfyUI node that depends on it.
  if (!documentationExtensions.has(extension)) return null

  const normalized = toPosix(sitePackagesRelativePath)
  const directories = normalized.toLowerCase().split('/').slice(0, -1)
  const stem = path.basename(fileName, path.extname(fileName))
  if (directories.some((name) => runtimeDataDirectoryNames.has(name))) return null
  if (directories.some((name) => runtimeServedDocumentationPackages.has(name))) return null
  if (keptDocumentationPaths.has(normalized)) return null
  if (protectedDocumentationStemPattern.test(stem)) return null
  const stemPattern =
    extension === '.txt' ? documentationTextFileStemPattern : documentationFileStemPattern
  return stemPattern.test(stem) ? 'documentation' : null
}

/**
 * Classifies one directory of the embedded runtime. `sitePackagesRelativePath` is the path
 * relative to `python_embeded/Lib/site-packages`, or null when the directory is outside it.
 */
export function embeddedRuntimeDirectoryPruneRule({
  directoryName,
  sitePackagesRelativePath = null
}) {
  const isEverywhereTestDir = prunableDirectoryNames.has(directoryName)
  const isSitePackagesTestDataDir =
    sitePackagesRelativePath !== null && sitePackagesTestDataDirectoryNames.has(directoryName)
  if (!isEverywhereTestDir && !isSitePackagesTestDataDir) return null
  if (sitePackagesRelativePath === null) return 'test-directory'
  const normalized = toPosix(sitePackagesRelativePath)
  if (isUnderKeptDirectory(normalized, keptTestDirectoryPaths)) return null
  return 'test-directory'
}

function createPruneStats() {
  return { bytes: 0, directories: 0, files: 0, rules: new Map() }
}

export function pruneEmbeddedRuntime(options = {}) {
  if (!(options.enabled ?? pruneRuntime)) {
    console.log(
      '[prepare-embedded-python] Skipping runtime pruning because EMBEDDED_PRUNE_RUNTIME=0'
    )
    return null
  }

  const runtimePythonDir = path.resolve(options.pythonDir ?? pythonDir)
  const runtimeComfyDir = path.resolve(options.comfyDir ?? comfyDir)
  const reportOnly = options.reportOnly ?? false
  const sampleLimit = options.sampleLimit ?? 0
  const log = options.log ?? ((message) => console.log(message))
  const roots = [runtimePythonDir, runtimeComfyDir]
  const sitePackages = path.join(runtimePythonDir, 'Lib', 'site-packages')
  const stats = createPruneStats()
  const samples = new Map()
  const prunedDirectories = new Set()
  // reportOnly keeps the tree intact, so remember what is already counted to avoid
  // counting a file once as a file and again as part of a directory.
  const countedPaths = reportOnly ? new Set() : null
  const skipCountedPath = reportOnly
    ? (filePath) => countedPaths.has(filePath) || isInsidePrunedDirectory(filePath)
    : null
  const packagingMetadataDirs = new Map()

  function sitePackagesRelative(targetPath) {
    const relative = toPosix(path.relative(sitePackages, targetPath))
    return relative === '' || relative.startsWith('..') ? null : relative
  }

  function describePath(targetPath) {
    for (const [root, label] of [
      [runtimePythonDir, 'python_embeded'],
      [runtimeComfyDir, 'ComfyUI']
    ]) {
      const relative = toPosix(path.relative(root, targetPath))
      if (relative !== '' && !relative.startsWith('..')) return `${label}/${relative}`
    }
    return targetPath
  }

  function isInsidePrunedDirectory(targetPath) {
    let current = path.resolve(targetPath)
    while (true) {
      if (prunedDirectories.has(current)) return true
      const parent = path.dirname(current)
      if (parent === current) return false
      current = parent
    }
  }

  function hasPackagingMetadata(dirPath) {
    if (!packagingMetadataDirs.has(dirPath)) {
      packagingMetadataDirs.set(
        dirPath,
        packagingMetadataFileNames.some((fileName) => fs.existsSync(path.join(dirPath, fileName)))
      )
    }
    return packagingMetadataDirs.get(dirPath)
  }

  function removeRuntimePath(targetPath, rule) {
    if (!fs.existsSync(targetPath)) return

    const resolved = assertInsideRuntimeRoots(targetPath, roots)
    if (isInsidePrunedDirectory(resolved)) return
    const fileStats = fs.statSync(resolved)
    const isDirectory = fileStats.isDirectory()
    const bytes = isDirectory ? directorySizeBytes(resolved, skipCountedPath) : fileStats.size

    if (!reportOnly) {
      fs.rmSync(resolved, { recursive: isDirectory, force: true })
    } else {
      countedPaths.add(resolved)
    }
    if (isDirectory) prunedDirectories.add(resolved)

    stats.bytes += bytes
    if (isDirectory) {
      stats.directories += 1
    } else {
      stats.files += 1
    }

    const ruleStats = stats.rules.get(rule) ?? { bytes: 0, directories: 0, files: 0 }
    ruleStats.bytes += bytes
    if (isDirectory) {
      ruleStats.directories += 1
    } else {
      ruleStats.files += 1
    }
    stats.rules.set(rule, ruleStats)

    const ruleSamples = samples.get(rule) ?? []
    if (ruleSamples.length < sampleLimit) ruleSamples.push(describePath(resolved))
    samples.set(rule, ruleSamples)
  }

  for (const root of roots) {
    walkFiles(root, (filePath) => {
      if (isInsidePrunedDirectory(filePath)) return
      const rule = embeddedRuntimeFilePruneRule({
        fileName: path.basename(filePath),
        sitePackagesRelativePath: sitePackagesRelative(filePath)
      })
      if (!rule) return
      if (rule === 'documentation' && hasPackagingMetadata(path.dirname(filePath))) return
      removeRuntimePath(filePath, rule)
    })
  }

  walkDirs(runtimePythonDir, (dirPath, dirName) => {
    if (dirName === '__pycache__' || dirName === '.pytest_cache') {
      removeRuntimePath(dirPath, 'cache-directory')
    }
  })

  walkDirs(runtimePythonDir, (dirPath, dirName) => {
    if (dirName === 'include' || dirName === 'Include') {
      removeRuntimePath(dirPath, 'include-directory')
    }
  })

  for (const root of roots) {
    walkDirs(root, (dirPath, dirName) => {
      const rule = embeddedRuntimeDirectoryPruneRule({
        directoryName: dirName,
        sitePackagesRelativePath: sitePackagesRelative(dirPath)
      })
      if (rule) removeRuntimePath(dirPath, rule)
    })
  }

  if (fs.existsSync(sitePackages)) {
    for (const entry of fs.readdirSync(sitePackages, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('comfyui_workflow_templates_media_')) {
        continue
      }

      removeRuntimePath(path.join(sitePackages, entry.name, 'templates'), 'redundant-path')
    }

    const bitsAndBytesDir = path.join(sitePackages, 'bitsandbytes')
    if (fs.existsSync(bitsAndBytesDir)) {
      for (const entry of fs.readdirSync(bitsAndBytesDir, { withFileTypes: true })) {
        if (entry.isFile() && /^libbitsandbytes_cuda.*\.dll$/i.test(entry.name)) {
          removeRuntimePath(path.join(bitsAndBytesDir, entry.name), 'redundant-path')
        }
      }
    }

    if (!keepOnnxRuntimeGpu) {
      const onnxRuntimeCapiDir = path.join(sitePackages, 'onnxruntime', 'capi')
      for (const fileName of [
        'onnxruntime_providers_cuda.dll',
        'onnxruntime_providers_tensorrt.dll'
      ]) {
        removeRuntimePath(path.join(onnxRuntimeCapiDir, fileName), 'redundant-path')
      }
    }

    removeRuntimePath(path.join(sitePackages, 'torch', 'bin', 'protoc.exe'), 'redundant-path')
    removeRuntimePath(path.join(sitePackages, 'torch', 'lib', 'nvperf_host.dll'), 'redundant-path')
    if (!keepTorchMultiGpuSolver) {
      removeRuntimePath(
        path.join(sitePackages, 'torch', 'lib', 'cusolverMg64_12.dll'),
        'redundant-path'
      )
    }
    if (!keepTorchNvrtcAlt) {
      removeRuntimePath(
        path.join(sitePackages, 'torch', 'lib', 'nvrtc64_130_0.alt.dll'),
        'redundant-path'
      )
    }

    if (!keepUvInstaller) {
      for (const fileName of ['uv.exe', 'uvw.exe', 'uvx.exe']) {
        removeRuntimePath(path.join(runtimePythonDir, 'Scripts', fileName), 'uv-installer')
      }

      removeRuntimePath(path.join(sitePackages, 'uv'), 'uv-installer')
      for (const entry of fs.readdirSync(sitePackages, { withFileTypes: true })) {
        if (entry.isDirectory() && /^uv-.+\.dist-info$/i.test(entry.name)) {
          removeRuntimePath(path.join(sitePackages, entry.name), 'uv-installer')
        }
      }
    }

    for (const redundantPath of [
      path.join(runtimePythonDir, 'share', 'jupyter'),
      path.join(sitePackages, 'pydeck', 'nbextension'),
      path.join(sitePackages, 'comfyui_frontend_package', 'static', 'assets', 'video-BvOHf4P9.mp4'),
      path.join(sitePackages, 'selenium', 'webdriver', 'common', 'linux'),
      path.join(sitePackages, 'selenium', 'webdriver', 'common', 'macos'),
      path.join(sitePackages, 'skimage', 'data'),
      path.join(sitePackages, 'streamlit', 'static')
    ]) {
      removeRuntimePath(redundantPath, 'redundant-path')
    }
  }

  const removedMiB = (stats.bytes / 1024 / 1024).toFixed(1)
  log(
    `[prepare-embedded-python] ${reportOnly ? 'Would prune' : 'Pruned'} ${removedMiB} MiB from embedded runtime (${stats.files} files, ${stats.directories} directories)`
  )
  if (reportOnly) {
    const ruleEntries = [...stats.rules.entries()].sort((a, b) => b[1].bytes - a[1].bytes)
    for (const [rule, ruleStats] of ruleEntries) {
      log(
        `[prepare-embedded-python]   ${rule}: ${(ruleStats.bytes / 1024 / 1024).toFixed(2)} MiB (${ruleStats.files} files, ${ruleStats.directories} directories)`
      )
      for (const sample of samples.get(rule) ?? []) {
        log(`[prepare-embedded-python]     ${sample}`)
      }
    }
  }
  return stats
}

function runPhase(name, action) {
  fs.writeFileSync(currentPhasePath, `${name}\n`)
  console.log(`[prepare-embedded-python] Starting phase: ${name}`)
  const result = action()
  fs.writeFileSync(lastSuccessfulPhasePath, `${name}\n`)
  return result
}

function smokeTest() {
  if (skipSmoke) {
    console.log('[prepare-embedded-python] Skipping smoke test because EMBEDDED_SKIP_SMOKE=1')
    return
  }

  const mainPy = path.join(comfyDir, 'main.py')
  const result = runCapture(pythonExe(), ['-s', mainPy, '--quick-test-for-ci', '--cpu'], {
    cwd: stagingRoot,
    env: { TIPO_NO_AUTO_INSTALL: '1' }
  })
  const output = `${result.stdout || ''}\n${result.stderr || ''}`
  fs.writeFileSync(path.join(stagingRoot, 'comfy-quick-test.log'), output)

  if (result.status !== 0) {
    throw new Error(`ComfyUI quick test failed with exit code ${result.status}`)
  }

  if (strictSmoke) {
    const failurePatterns = [/\(IMPORT FAILED\)/i, /^Cannot import .+custom nodes:/im]
    const matched = failurePatterns.find((pattern) => pattern.test(output))
    if (matched) {
      throw new Error(`ComfyUI quick test output matched failure pattern: ${matched}`)
    }
  }
}

function verifyExistingPython() {
  assertEmbeddedPythonReusePolicy({ skipTorch, skipSmoke, strictSmoke, pruneRuntime })
  assertReusablePythonPaths(pythonDir, pythonVersion, repoRoot)
  assertReusedEmbeddedModuleFiles({ pythonDir, torchRequirements: embeddedTorchRequirements })
  const result = runCapture(pythonExe(), [
    '-s',
    '-c',
    [
      'import sys, json, struct, platform, pip, torch, torchvision, torchaudio',
      'modules = {"torch": torch, "torchvision": torchvision, "torchaudio": torchaudio}',
      'print(json.dumps({"executable": sys.executable, "version": platform.python_version(), "implementation": platform.python_implementation(), "bits": struct.calcsize("P") * 8, "pip": pip.__file__, "cuda": torch.version.cuda, "cpuTensorSum": torch.tensor([1, 2]).sum().item(), "packages": {name: {"version": module.__version__, "file": module.__file__} for name, module in modules.items()}}))'
    ].join('\n')
  ])
  if (result.status !== 0) throw new Error('Existing embedded Python import probe failed')
  assertReusedEmbeddedModulePaths(JSON.parse(result.stdout), {
    pythonDir,
    pythonVersion,
    torchRequirements: embeddedTorchRequirements
  })
  console.log(
    '[prepare-embedded-python] Verified existing staged Python; all installs and checks will rerun'
  )
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error(
      'prepare-embedded-python currently builds the Windows python_embeded package only'
    )
  }
  if (!fs.existsSync(comfyDir)) {
    throw new Error(
      `Missing staged ComfyUI. Run npm run prepare:embedded-staging first: ${comfyDir}`
    )
  }

  if (pruneReportOnly) {
    if (!fs.existsSync(pythonDir)) {
      throw new Error(`Missing staged Python runtime: ${pythonDir}`)
    }
    pruneEmbeddedRuntime({ reportOnly: true, sampleLimit: pruneReportSamples })
    return
  }

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          pythonVersion,
          pythonZipUrl,
          getPipUrl,
          torchIndexUrl,
          llamaCppIndexUrl,
          llamaCppWheelUrl,
          llamaCppWheelSha256,
          constraints: [
            `llama-cpp-python==${llamaCppPythonVersion}`,
            `transformers==${transformersVersion}`,
            `huggingface-hub==${huggingfaceHubVersion}`,
            `decorator==${decoratorVersion}`
          ],
          requirementsMode,
          pruneRuntime,
          keepOnnxRuntimeGpu,
          keepTorchMultiGpuSolver,
          keepTorchNvrtcAlt,
          keepUvInstaller,
          comfyRequirements: path.relative(stagingRoot, path.join(comfyDir, 'requirements.txt')),
          customNodeRequirements: getCustomNodeRequirementFiles().map((filePath) =>
            path.relative(stagingRoot, filePath)
          )
        },
        null,
        2
      )
    )
    return
  }

  ensureDir(cacheRoot)
  const pythonZipPath = path.join(cacheRoot, pythonZipName)
  const getPipPath = path.join(cacheRoot, 'get-pip.py')

  if (!reusePython) {
    await ensureDownloaded(pythonZipUrl, pythonZipPath)
    await ensureDownloaded(getPipUrl, getPipPath)
  }
  const llamaCppWheelPath = await ensureVerifiedLlamaCppWheel()

  prepareEmbeddedPythonBase({
    reuse: reusePython,
    verify: () => runPhase('verify-existing-python', verifyExistingPython),
    extract: () => runPhase('extract-python', () => extractPython(pythonZipPath)),
    configure: () => runPhase('configure-python-path', configureEmbeddedPythonPath),
    bootstrap: () => runPhase('bootstrap-pip', () => bootstrapPip(getPipPath))
  })
  const constraintsPath = runPhase('write-constraints', writeConstraints)
  runPhase('install-torch', installTorchStack)
  runPhase('install-requirements', () => installRequirements(constraintsPath))
  runPhase('install-verified-llama-cpp', () => installVerifiedLlamaCppWheel(llamaCppWheelPath))
  runPhase('verify-final-dependencies', () => pip(['check']))
  runPhase('verify-augmentation-packages', verifyAugmentationPackages)
  runPhase('prune-runtime', pruneEmbeddedRuntime)
  runPhase('remove-python-caches-before-smoke', removePythonCaches)
  runPhase('comfy-quick-test', smokeTest)
  runPhase('remove-python-caches-after-smoke', removePythonCaches)

  console.log(`[prepare-embedded-python] Wrote ${pythonDir}`)
}

// Node resolves the real path of the main module for import.meta.url but leaves process.argv[1]
// as typed, so comparing import.meta.url with pathToFileURL(argv[1]) is false when the script is
// started through a junction, a symlink or another spelling of the same path - and the script
// would then exit 0 having done nothing. import.meta.main (Node >= 24.2.0, backported to
// 22.18.0; .node-version pins 24.18.0) compares the real entry module, so prefer it and fall back
// to this comparison only on runtimes that do not provide it.
export function isMainModulePath({ argv, moduleUrl, platform }) {
  const entry = argv[1]
  if (!entry) return false
  const normalize = (filePath) => (platform === 'win32' ? filePath.toLowerCase() : filePath)
  try {
    return (
      normalize(fs.realpathSync(entry)) === normalize(fs.realpathSync(fileURLToPath(moduleUrl)))
    )
  } catch {
    // Never turn an unresolvable path into a silent no-op: fall back to the plain spelling.
    return normalize(path.resolve(entry)) === normalize(fileURLToPath(moduleUrl))
  }
}

export function isEntryPoint(options = {}) {
  const { argv = process.argv, moduleUrl = import.meta.url, platform = process.platform } = options
  const importMetaMain = 'importMetaMain' in options ? options.importMetaMain : import.meta.main
  if (typeof importMetaMain === 'boolean') return importMetaMain
  return isMainModulePath({ argv, moduleUrl, platform })
}

if (isEntryPoint()) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
