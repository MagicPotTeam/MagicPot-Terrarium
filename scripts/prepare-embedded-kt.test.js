import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isKtStageCacheArtifact,
  prepareEmbeddedKt,
  resolveKtPythonLayout
} from './prepare-embedded-kt.mjs'

vi.unmock('node:fs')

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')

const tempRoots = []

function createTempRoot(label) {
  const trashRoot = path.join(process.cwd(), '.magicpot-trash')
  fs.mkdirSync(trashRoot, { recursive: true })
  const root = fs.mkdtempSync(path.join(trashRoot, `prepare-embedded-kt-${label}-`))
  tempRoots.push(root)
  return root
}

function writeFile(root, relativePath, content = 'x') {
  const filePath = path.join(root, ...relativePath.split('/'))
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content)
  return filePath
}

function collectRelativePaths(root) {
  const collected = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(entryPath)
      else {
        collected.push(path.relative(root, entryPath).split(path.sep).join('/'))
      }
    }
  }
  walk(root)
  return collected.sort()
}

function snapshotTree(root) {
  return collectRelativePaths(root).map((relative) => {
    const content = fs.readFileSync(path.join(root, ...relative.split('/')))
    return `${relative}:${content.length}:${createHash('sha1').update(content).digest('hex')}`
  })
}

// A stand-in python-build-standalone archive: a tar.gz holding python.exe and site-packages with
// one dist-info, so download-verify-extract-install runs end to end against a file:// URL.
function createPythonArchiveFixture(dirPath) {
  const pythonRoot = path.join(dirPath, 'python-root')
  writeFile(
    pythonRoot,
    'Lib/site-packages/demo-1.0.dist-info/METADATA',
    'Name: demo\nVersion: 1.0\nLicense-Expression: MIT\n'
  )
  writeFile(pythonRoot, 'Lib/site-packages/demo-1.0.dist-info/LICENSE.txt', 'demo license\n')
  // Classifier-only metadata plus a licenses/ subdirectory, like many PyPI wheels ship.
  writeFile(
    pythonRoot,
    'Lib/site-packages/plain-0.9.dist-info/METADATA',
    'Name: plain\nVersion: 0.9\nClassifier: License :: OSI Approved :: BSD License\n'
  )
  writeFile(pythonRoot, 'Lib/site-packages/plain-0.9.dist-info/licenses/COPYING', 'copying\n')
  writeFile(pythonRoot, 'python.exe', 'fake-python')
  const archivePath = path.join(dirPath, 'python.tar.gz')
  execFileSync('tar', ['-czf', 'python.tar.gz', 'python-root'], { cwd: dirPath })
  return { archivePath, pythonRoot }
}

// The script runs pip through the staged python; tests point pythonCommand at this stub, which
// records the call and materializes the prepared site-packages inside the staged runtime.
function writePythonStub(root, sitePackagesSource, outRoot) {
  const stubDir = path.join(root, 'bin')
  fs.mkdirSync(stubDir, { recursive: true })
  const source = JSON.stringify(sitePackagesSource)
  const staged = JSON.stringify(path.join(outRoot, 'kt_python'))
  const scriptPath = path.join(stubDir, 'python-stub.mjs')
  fs.writeFileSync(
    scriptPath,
    [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      `const sitePackagesSource = ${source}`,
      `const pythonDir = ${staged}`,
      'fs.cpSync(sitePackagesSource, path.join(pythonDir, "Lib", "site-packages"), { recursive: true })',
      'fs.writeFileSync(path.join(pythonDir, "pip-args.json"), JSON.stringify(process.argv.slice(2)))',
      'fs.writeFileSync(path.join(pythonDir, "python.exe"), "stub-python")'
    ].join('\n')
  )
  return { scriptPath }
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('resolveKtPythonLayout', () => {
  it('defaults to the .staging embedded root and the .cache cache', () => {
    const layout = resolveKtPythonLayout({})
    expect(layout.outRoot).toBe(path.join(repoRoot, '.staging', 'embedded'))
    expect(layout.cacheRoot).toBe(path.join(repoRoot, '.cache', 'kt-python'))
    expect(layout.pythonDir).toBe(path.join(layout.outRoot, 'kt_python'))
    expect(layout.ktDir).toBe(path.join(layout.outRoot, 'kohakuterrarium'))
  })

  it('honors the KT_OUT and KT_PYTHON_CACHE overrides', () => {
    const root = createTempRoot('layout')
    process.env.KT_OUT = path.join(root, 'out')
    process.env.KT_PYTHON_CACHE = path.join(root, 'cache')
    try {
      const layout = resolveKtPythonLayout({})
      expect(layout.outRoot).toBe(path.join(root, 'out'))
      expect(layout.cacheRoot).toBe(path.join(root, 'cache'))
    } finally {
      delete process.env.KT_OUT
      delete process.env.KT_PYTHON_CACHE
    }
  })
})

describe('isKtStageCacheArtifact', () => {
  it('excludes __pycache__, .pyc and .pyo anywhere in the tree', () => {
    expect(isKtStageCacheArtifact('pkg/__pycache__')).toBe(true)
    expect(isKtStageCacheArtifact('pkg/sub/__pycache__')).toBe(true)
    expect(isKtStageCacheArtifact('pkg/module.pyc')).toBe(true)
    expect(isKtStageCacheArtifact('pkg/module.pyo')).toBe(true)
    expect(isKtStageCacheArtifact('pkg/module.py')).toBe(false)
    expect(isKtStageCacheArtifact('pkg/pycache.txt')).toBe(false)
  })
})

const ktSourceFixture = {
  'src/kohakuterrarium/serving/desktop/server.py': 'server',
  'src/kohakuterrarium/__init__.py': '',
  'src/kohakuterrarium/pkg/__pycache__/module.pyc': 'compiled',
  'src/kohakuterrarium/pkg/module.py': 'module',
  LICENSE: 'KT LICENSE'
}

function createWorkspace() {
  const root = createTempRoot('workspace')
  const ktSourceDir = path.join(root, 'vendor', 'kohakuterrarium')
  for (const [relativePath, content] of Object.entries(ktSourceFixture)) {
    writeFile(ktSourceDir, relativePath, content)
  }
  return {
    root,
    ktSourceDir,
    outRoot: path.join(root, 'out'),
    cacheRoot: path.join(root, 'cache')
  }
}
// These tests unpack and copy real files, which can take longer than the default five-second limit
// on a busy machine.
// prepareEmbeddedKt stages the Windows runtime only and refuses to run elsewhere; the Windows
// packaging workflows run this file through test:embedded-staging.
const windowsOnly = describe.skipIf(process.platform !== 'win32')

windowsOnly('prepareEmbeddedKt', { timeout: 60_000 }, () => {
  function runPrepare(workspace, overrides = {}) {
    const fixture = createPythonArchiveFixture(workspace.root)
    const { scriptPath } = writePythonStub(
      workspace.root,
      path.join(fixture.pythonRoot, 'Lib', 'site-packages'),
      workspace.outRoot
    )
    const archiveSha256 = createHash('sha256')
      .update(fs.readFileSync(fixture.archivePath))
      .digest('hex')
    return prepareEmbeddedKt({
      ktSourceDir: workspace.ktSourceDir,
      requirementsLockPath: path.join(repoRoot, 'scripts', 'kt-python', 'requirements.lock'),
      pythonUrl: `file://${fixture.archivePath.replaceAll('\\', '/')}`,
      pythonSha256: archiveSha256,
      outRoot: workspace.outRoot,
      cacheRoot: workspace.cacheRoot,
      pythonCommand: process.execPath,
      pythonCommandArgs: [scriptPath],
      ...overrides
    })
  }

  it('stages the runtime, the KT source without caches, the manifest and the licenses', async () => {
    const workspace = createWorkspace()
    const result = await runPrepare(workspace)

    expect(collectRelativePaths(result.pythonDir)).toContain(
      'Lib/site-packages/demo-1.0.dist-info/METADATA'
    )
    expect(fs.existsSync(path.join(result.pythonDir, 'pip-args.json'))).toBe(true)
    expect(
      JSON.parse(fs.readFileSync(path.join(result.pythonDir, 'pip-args.json'), 'utf8'))
    ).toEqual([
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
      path.join(repoRoot, 'scripts', 'kt-python', 'requirements.lock')
    ])

    const ktFiles = collectRelativePaths(result.ktDir)
    expect(ktFiles).toContain('LICENSE')
    expect(ktFiles).toContain('src/kohakuterrarium/serving/desktop/server.py')
    expect(ktFiles).toContain('src/kohakuterrarium/pkg/module.py')
    expect(ktFiles.filter((file) => file.includes('__pycache__') || file.endsWith('.pyc'))).toEqual(
      []
    )

    const manifest = fs.readFileSync(result.manifestPath, 'utf8').split('\n').filter(Boolean)
    expect(manifest.some((line) => line.startsWith('kt_python/pip-args.json:'))).toBe(true)
    expect(manifest.some((line) => line.startsWith('kohakuterrarium/LICENSE:'))).toBe(true)
    expect(
      manifest.some((line) =>
        line.startsWith('kohakuterrarium/src/kohakuterrarium/pkg/__pycache__/')
      )
    ).toBe(false)

    const inventory = fs.readFileSync(result.licenseInventoryPath, 'utf8')
    expect(inventory).toContain('demo 1.0')
    expect(inventory).toContain('MIT')
    expect(inventory).toContain('plain 0.9')
    expect(inventory).toContain('BSD License')
    expect(inventory).toContain('licenses/COPYING')
    expect(inventory).toContain('LICENSE.txt')
  })

  it('produces the identical tree when run twice over the same inputs', async () => {
    const workspace = createWorkspace()
    await runPrepare(workspace)
    const first = {
      python: snapshotTree(path.join(workspace.outRoot, 'kt_python')),
      kt: snapshotTree(path.join(workspace.outRoot, 'kohakuterrarium')),
      manifest: fs.readFileSync(path.join(workspace.outRoot, 'kt-manifest.txt'), 'utf8')
    }
    const second = await runPrepare(workspace)
    expect(snapshotTree(second.pythonDir)).toEqual(first.python)
    expect(snapshotTree(second.ktDir)).toEqual(first.kt)
    expect(fs.readFileSync(second.manifestPath, 'utf8')).toBe(first.manifest)
  })

  it('reuses the cached archive when its sha256 matches, without downloading again', async () => {
    const workspace = createWorkspace()
    const fixture = createPythonArchiveFixture(workspace.root)
    const { scriptPath } = writePythonStub(
      workspace.root,
      path.join(fixture.pythonRoot, 'Lib', 'site-packages'),
      workspace.outRoot
    )
    const archiveSha256 = createHash('sha256')
      .update(fs.readFileSync(fixture.archivePath))
      .digest('hex')
    const options = {
      ktSourceDir: workspace.ktSourceDir,
      requirementsLockPath: path.join(repoRoot, 'scripts', 'kt-python', 'requirements.lock'),
      pythonUrl: `file://${fixture.archivePath.replaceAll('\\', '/')}`,
      pythonSha256: archiveSha256,
      outRoot: workspace.outRoot,
      cacheRoot: workspace.cacheRoot,
      pythonCommand: process.execPath,
      pythonCommandArgs: [scriptPath]
    }
    await prepareEmbeddedKt(options)
    const archivesDir = path.join(workspace.cacheRoot, 'archives')
    const cachedPath = path.join(archivesDir, fs.readdirSync(archivesDir)[0])
    expect(cachedPath).toBeDefined()
    const cachedBytes = fs.readFileSync(cachedPath)
    await new Promise((resolve) => setTimeout(resolve, 10))
    // A missing source proves the second run served the archive from the cache.
    fs.rmSync(fixture.archivePath)
    await prepareEmbeddedKt(options)
    expect(fs.readFileSync(cachedPath).equals(cachedBytes)).toBe(true)
  })

  it('stops and removes the archive when the sha256 does not match', async () => {
    const workspace = createWorkspace()
    await expect(runPrepare(workspace, { pythonSha256: '0'.repeat(64) })).rejects.toThrow(
      /sha256 mismatch/
    )
    const archives = fs.existsSync(path.join(workspace.cacheRoot, 'archives'))
      ? fs.readdirSync(path.join(workspace.cacheRoot, 'archives'))
      : []
    expect(archives).toEqual([])
    expect(fs.existsSync(path.join(workspace.outRoot, 'kt_python'))).toBe(false)
  })

  it('stops when the KT source tree is missing its server entrypoint', async () => {
    const workspace = createWorkspace()
    fs.rmSync(path.join(workspace.ktSourceDir, 'src', 'kohakuterrarium', 'serving'), {
      recursive: true
    })
    await expect(runPrepare(workspace)).rejects.toThrow(/Missing KT desktop server entrypoint/)
  })
})

describe('electron-builder packaging of the KT runtime', () => {
  // The config is CommonJS and reads PACKAGE_MODE at require time; reload it per mode with a
  // fresh resolver so the require cache cannot leak one mode's answer into the other.
  function loadBuilderConfig(packageMode) {
    const savedMode = process.env.PACKAGE_MODE
    const configPath = path.join(repoRoot, 'config', 'electron', 'electron-builder.config.js')
    process.env.PACKAGE_MODE = packageMode
    try {
      // The require cache is shared across createRequire calls from the same parent; evict the
      // cached config so each mode is evaluated with its own PACKAGE_MODE.
      const requireFromTest = createRequire(import.meta.url)
      delete requireFromTest.cache[requireFromTest.resolve(configPath)]
      return requireFromTest(configPath)
    } finally {
      if (savedMode === undefined) delete process.env.PACKAGE_MODE
      else process.env.PACKAGE_MODE = savedMode
    }
  }

  function winExtraFiles(config) {
    return config.win.extraFiles
  }

  it('pure mode packages no KT program, runtime, or license inventory', () => {
    const pureConfig = loadBuilderConfig('pure')
    const entries = winExtraFiles(pureConfig)
    const sources = JSON.stringify(entries)
    expect(sources).not.toContain('kohakuterrarium')
    expect(sources).not.toContain('kt_python')
    expect(sources).not.toContain('THIRD_PARTY_KT')
  })

  it('embedded mode packages the KT source, runtime, and license inventory', () => {
    const embeddedConfig = loadBuilderConfig('embedded')
    const entries = winExtraFiles(embeddedConfig)
    expect(entries).toContainEqual({
      from: '.staging/embedded/kohakuterrarium',
      to: 'kohakuterrarium',
      filter: ['**/*', '!**/__pycache__/*', '!**/*.pyc']
    })
    expect(entries).toContainEqual({
      from: '.staging/embedded/kt_python',
      to: 'kt_python',
      filter: ['**/*', '!**/__pycache__/*', '!**/*.pyc']
    })
    expect(entries).toContainEqual({
      from: '.staging/embedded/THIRD_PARTY_KT',
      to: 'packages/runtime-assets/resources/licenses/THIRD_PARTY_KT'
    })
  })
})

windowsOnly('extractTarGz tar selection', { timeout: 60_000 }, () => {
  it('extracts with the Windows system tar even when another tar comes first in PATH', async () => {
    const workspace = createWorkspace()
    const fixture = createPythonArchiveFixture(workspace.root)
    const outRoot = path.join(workspace.root, 'out')
    const { scriptPath } = writePythonStub(
      workspace.root,
      path.join(fixture.pythonRoot, 'Lib', 'site-packages'),
      outRoot
    )
    // A tar that always fails, placed earlier in PATH than the system one.
    const fakeBinDir = path.join(workspace.root, 'fake-bin')
    fs.mkdirSync(fakeBinDir, { recursive: true })
    fs.writeFileSync(path.join(fakeBinDir, 'tar.cmd'), '@echo off\r\nexit 42\r\n')
    fs.writeFileSync(path.join(fakeBinDir, 'tar.exe'), 'stub')
    const savedPath = process.env.PATH
    process.env.PATH = `${fakeBinDir}${path.delimiter}${savedPath}`
    try {
      const result = await prepareEmbeddedKt({
        ktSourceDir: workspace.ktSourceDir,
        requirementsLockPath: path.join(repoRoot, 'scripts', 'kt-python', 'requirements.lock'),
        pythonUrl: `file://${fixture.archivePath.replaceAll('\\', '/')}`,
        pythonSha256: createHash('sha256')
          .update(fs.readFileSync(fixture.archivePath))
          .digest('hex'),
        outRoot,
        cacheRoot: path.join(workspace.root, 'cache'),
        pythonCommand: process.execPath,
        pythonCommandArgs: [scriptPath]
      })
      // Extraction used the system tar, not the exit-42 stub.
      expect(fs.existsSync(path.join(result.pythonDir, 'python.exe'))).toBe(true)
    } finally {
      process.env.PATH = savedPath
    }
  })
})
