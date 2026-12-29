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
      'fs.writeFileSync(path.join(pythonDir, "beside-pip.json"), JSON.stringify(fs.readdirSync(pythonDir)))',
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
      // The license texts of the made-up extension of these tests. A test that brings its own
      // has written them already, so they are not written over.
      ...('ktPanelNoticesPath' in overrides
        ? {}
        : {
            ktPanelNoticesPath: writeNotices(
              workspace,
              '适用于 KohakuTerrarium VS Code 扩展 9.9.9。'
            )
          }),
      ...overrides
    })
  }

  function writeNotices(workspace, content) {
    writeFile(workspace.root, 'notices.txt', `KohakuTerrarium 面板：第三方许可原文\n${content}\n`)
    return path.join(workspace.root, 'notices.txt')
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

  // An extension as its build leaves it, beside what must stay behind.
  const builtExtension = {
    'dist/extension.cjs': 'extension',
    'dist/bridge.js': 'bridge',
    'dist/page/index.html': '<html></html>',
    'dist/page/assets/app-abc.js': 'app',
    'media/kohaku-icon.png': 'icon',
    'l10n/bundle.l10n.zh-cn.json': '{}',
    'package.json': '{"version":"9.9.9"}',
    LICENSE: 'EXTENSION LICENSE'
  }
  const leftBehind = {
    'dist/extension.cjs.map': 'map',
    'dist/page/ext-shared/testing/sdk-mock.js': 'mock',
    'dist/node_modules/x/index.js': 'x',
    'dist/web.log': 'log',
    'media/store/shot.png': 'shot',
    'node_modules/ws/index.js': 'ws',
    'src/extension.cjs': 'source',
    'test/page.test.mjs': 'test',
    'scripts/build.cjs': 'build',
    'README.md': 'readme',
    'package-lock.json': '{}'
  }
  const putExtension = (workspace, files) => {
    for (const [file, content] of Object.entries(files))
      writeFile(workspace.ktSourceDir, `extensions/vscode/${file}`, content)
  }
  const staged = (result) =>
    collectRelativePaths(result.ktDir)
      .filter((file) => file.startsWith('extensions/'))
      .map((file) => file.slice('extensions/vscode/'.length))
      .sort()
  const logged = () => console.log.mock.calls.flat().join('\n')

  it('stages the built extension, and nothing else of its folder, into the manifest', async () => {
    const workspace = createWorkspace()
    putExtension(workspace, { ...builtExtension, ...leftBehind })
    const result = await runPrepare(workspace)

    expect(staged(result)).toEqual(Object.keys(builtExtension).sort())
    const manifest = fs.readFileSync(result.manifestPath, 'utf8')
    for (const file of Object.keys(builtExtension))
      expect(manifest).toContain(`kohakuterrarium/extensions/vscode/${file}:`)
    expect(manifest).not.toContain('extensions/vscode/src/')
  })

  it('packs as before from a source without a built panel, says so, and keeps no old one', async () => {
    const workspace = createWorkspace()
    putExtension(workspace, builtExtension)
    await runPrepare(workspace)
    fs.rmSync(path.join(workspace.ktSourceDir, 'extensions', 'vscode', 'dist'), { recursive: true })

    vi.spyOn(console, 'log')
    const result = await runPrepare(workspace)
    expect(staged(result)).toEqual([])
    expect(fs.existsSync(path.join(result.ktDir, 'extensions'))).toBe(false)
    expect(logged()).toContain('不含新面板，应用会用旧面板')
    expect(fs.readFileSync(result.manifestPath, 'utf8')).not.toContain('extensions/')
    vi.restoreAllMocks()
  })

  it.each(['dist/extension.cjs', 'dist/bridge.js', 'dist/page/index.html', 'package.json'])(
    'stops before anything is fetched when half a panel is built: no %s',
    async (file) => {
      const workspace = createWorkspace()
      putExtension(workspace, builtExtension)
      fs.rmSync(path.join(workspace.ktSourceDir, 'extensions', 'vscode', file))
      await expect(runPrepare(workspace)).rejects.toThrow(
        file === 'package.json' ? 'KT extension package.json' : `missing: ${file}`
      )
      expect(fs.existsSync(workspace.outRoot)).toBe(false)
    }
  )

  it.each([
    ['the texts are of another version', {}, '适用于 KohakuTerrarium VS Code 扩展 9.9.8。'],
    ['the texts say no version', {}, '适用于一个面板。'],
    ['the panel says no version', { 'package.json': '{}' }, undefined],
    ['its package.json cannot be read', { 'package.json': '{' }, undefined],
    [
      'its version is no text',
      { 'package.json': '{"version":9}' },
      '适用于 KohakuTerrarium VS Code 扩展 9。'
    ]
  ])('stops before anything is fetched when %s', async (_name, files, notices) => {
    const workspace = createWorkspace()
    putExtension(workspace, { ...builtExtension, ...files })
    const overrides = notices ? { ktPanelNoticesPath: writeNotices(workspace, notices) } : {}
    await expect(runPrepare(workspace, overrides)).rejects.toThrow(
      'scripts/build-kt-panel-licenses.mjs'
    )
    expect(fs.existsSync(workspace.outRoot)).toBe(false)
  })

  it('holds the panel against the license texts the app ships, unless told otherwise', async () => {
    const shipped = path.join(
      repoRoot,
      'packages/runtime-assets/resources/licenses/THIRD_PARTY_KT_PANEL.txt'
    )
    const [, version] = /扩展 ([\d.]+)。/.exec(fs.readFileSync(shipped, 'utf8'))
    const workspace = createWorkspace()
    putExtension(workspace, builtExtension)
    await expect(runPrepare(workspace, { ktPanelNoticesPath: undefined })).rejects.toThrow(
      `面板版本 9.9.9，许可原文版本 ${version}（${shipped}）`
    )
    putExtension(workspace, { 'package.json': JSON.stringify({ version }) })
    const result = await runPrepare(workspace, { ktPanelNoticesPath: undefined })
    expect(staged(result)).toContain('dist/extension.cjs')
  })

  it('asks for no license texts when there is no new panel', async () => {
    const workspace = createWorkspace()
    const result = await runPrepare(workspace, {
      ktPanelNoticesPath: path.join(workspace.root, 'none.txt')
    })
    expect(staged(result)).toEqual([])
  })

  it('marks the Python so that the libraries of extensions go into the data folder', async () => {
    const workspace = createWorkspace()
    const result = await runPrepare(workspace)
    const read = (name) => fs.readFileSync(path.join(result.pythonDir, name), 'utf8')

    expect(JSON.parse(read('installed-by.json'))).toEqual({
      manager: 'winget',
      package: 'MagicPot'
    })
    expect(read('pip.ini')).toBe('[install]\nignore-installed = true\n')
    const manifest = fs.readFileSync(result.manifestPath, 'utf8').split('\n')
    for (const name of ['installed-by.json', 'pip.ini'])
      expect(manifest.some((line) => line.startsWith(`kt_python/${name}:`))).toBe(true)
    // The stub notes what stands beside it when pip is run: its own pip.ini is not there yet.
    expect(JSON.parse(read('beside-pip.json'))).not.toContain('pip.ini')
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

  it.each(['pure', 'embedded'])(
    '%s mode packages no KT program, runtime, or license inventory',
    (mode) => {
      const config = loadBuilderConfig(mode)
      // The config did load: it has its file list.
      expect(config.files).toContain('out')
      const everything = JSON.stringify(config)
      expect(everything).not.toContain('kohakuterrarium')
      expect(everything).not.toContain('kt_python')
      expect(everything).not.toContain('THIRD_PARTY_KT')
    }
  )

  it('prepares KT for its own release package only', () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))

    expect(scripts['prepare:embedded']).toContain('prepare:embedded-python')
    expect(scripts['prepare:embedded']).not.toContain('prepare-embedded-kt')
    expect(scripts['package:kt:win']).toBe('node scripts/build-kt-package.mjs')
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
