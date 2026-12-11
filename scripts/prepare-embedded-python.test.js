import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  embeddedRuntimeDirectoryPruneRule,
  embeddedRuntimeFilePruneRule,
  pruneEmbeddedRuntime
} from './prepare-embedded-python.mjs'

vi.unmock('node:fs')

const tempRoots = []

function createSyntheticRuntime() {
  const trashRoot = path.join(process.cwd(), '.magicpot-trash')
  fs.mkdirSync(trashRoot, { recursive: true })
  const root = fs.mkdtempSync(path.join(trashRoot, 'embedded-python-prune-test-'))
  tempRoots.push(root)
  const pythonDir = path.join(root, 'python_embeded')
  const comfyDir = path.join(root, 'ComfyUI')
  fs.mkdirSync(pythonDir, { recursive: true })
  fs.mkdirSync(comfyDir, { recursive: true })
  return { root, pythonDir, comfyDir, sitePackages: path.join(pythonDir, 'Lib', 'site-packages') }
}

function writeFile(root, relativePath, content = 'x') {
  const filePath = path.join(root, relativePath)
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
      else collected.push(path.relative(root, entryPath).split(path.sep).join('/'))
    }
  }
  walk(root)
  return collected.sort()
}

// Path, size and content hash of every file, so a report-only run cannot rewrite anything either.
function snapshotTree(root) {
  const collected = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(entryPath)
      else {
        const relative = path.relative(root, entryPath).split(path.sep).join('/')
        const content = fs.readFileSync(entryPath)
        collected.push(
          `${relative}:${content.length}:${createHash('sha1').update(content).digest('hex')}`
        )
      }
    }
  }
  walk(root)
  return collected.sort()
}

const documentationPath = (sitePackagesRelativePath) => ({
  fileName: path.posix.basename(sitePackagesRelativePath),
  sitePackagesRelativePath
})

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('embeddedRuntimeFilePruneRule', () => {
  it('keeps type stubs everywhere and prunes compiled build artifacts anywhere in the runtime', () => {
    expect(
      embeddedRuntimeFilePruneRule({
        fileName: 'app.pyi',
        sitePackagesRelativePath: 'demo/app.pyi'
      })
    ).toBeNull()
    // lazy_loader reads this stub at import time; without it `import skimage` fails.
    expect(
      embeddedRuntimeFilePruneRule({
        fileName: '__init__.pyi',
        sitePackagesRelativePath: 'skimage/__init__.pyi'
      })
    ).toBeNull()
    expect(embeddedRuntimeFilePruneRule({ fileName: 'app.pyi' })).toBeNull()
    expect(
      embeddedRuntimeFilePruneRule({ fileName: 'node.pyi', sitePackagesRelativePath: null })
    ).toBeNull()
    expect(embeddedRuntimeFilePruneRule({ fileName: 'module.pyc' })).toBe('extension')
    expect(embeddedRuntimeFilePruneRule({ fileName: 'module.pdb' })).toBe('extension')
    expect(embeddedRuntimeFilePruneRule({ fileName: 'native.h' })).toBe('extension')
    expect(embeddedRuntimeFilePruneRule({ fileName: 'kernel.cu' })).toBe('extension')
    expect(embeddedRuntimeFilePruneRule({ fileName: 'demo.py' })).toBeNull()
    expect(embeddedRuntimeFilePruneRule({ fileName: 'tokenizer.model' })).toBeNull()
  })

  it('prunes documentation file names inside site-packages', () => {
    expect(embeddedRuntimeFilePruneRule(documentationPath('faiss/contrib/e_means/README.md'))).toBe(
      'documentation'
    )
    expect(embeddedRuntimeFilePruneRule(documentationPath('numpy/ma/README.rst'))).toBe(
      'documentation'
    )
    expect(embeddedRuntimeFilePruneRule(documentationPath('adodbapi/readme.txt'))).toBe(
      'documentation'
    )
    expect(embeddedRuntimeFilePruneRule(documentationPath('pip/_vendor/CHANGELOG.md'))).toBe(
      'documentation'
    )
    expect(embeddedRuntimeFilePruneRule(documentationPath('demo/CONTRIBUTING.md'))).toBe(
      'documentation'
    )
  })

  it('never prunes documentation outside site-packages', () => {
    expect(embeddedRuntimeFilePruneRule({ fileName: 'README.md' })).toBeNull()
    expect(
      embeddedRuntimeFilePruneRule({
        fileName: 'README.md',
        sitePackagesRelativePath: null
      })
    ).toBeNull()
  })

  it('keeps licence, notice and packaging metadata files', () => {
    for (const fileName of [
      'LICENSE.md',
      'LICENSE.txt',
      'license.rst',
      'COPYING.txt',
      'NOTICE.txt',
      'ThirdPartyNotices.txt',
      'AUTHORS.txt',
      'requirements.txt',
      'requirements_dev.txt',
      'entry_points.txt',
      'top_level.txt'
    ]) {
      expect(embeddedRuntimeFilePruneRule(documentationPath(`demo/${fileName}`))).toBeNull()
    }
  })

  it('keeps documentation that lives in package data directories', () => {
    expect(
      embeddedRuntimeFilePruneRule(documentationPath('sklearn/datasets/descr/README.rst'))
    ).toBeNull()
    expect(
      embeddedRuntimeFilePruneRule(documentationPath('huggingface_hub/templates/README.md'))
    ).toBeNull()
    expect(embeddedRuntimeFilePruneRule(documentationPath('demo/licenses/README.md'))).toBeNull()
  })

  it('keeps documentation served by ComfyUI and documentation read at run time', () => {
    expect(
      embeddedRuntimeFilePruneRule(documentationPath('comfyui_embedded_docs/docs/README.md'))
    ).toBeNull()
    expect(
      embeddedRuntimeFilePruneRule(documentationPath('sklearn/datasets/images/README.txt'))
    ).toBeNull()
  })

  it('keeps runtime data files that happen to use a documentation extension', () => {
    expect(embeddedRuntimeFilePruneRule(documentationPath('easyocr/character/te.txt'))).toBeNull()
    expect(
      embeddedRuntimeFilePruneRule(documentationPath('clip_interrogator/data/flavors.txt'))
    ).toBeNull()
    expect(
      embeddedRuntimeFilePruneRule(documentationPath('latex2mathml/unimathsymbols.txt'))
    ).toBeNull()
    expect(embeddedRuntimeFilePruneRule(documentationPath('demo/data/notes.md'))).toBeNull()
    // .txt files only count as documentation for the plain documentation names.
    expect(embeddedRuntimeFilePruneRule(documentationPath('demo/install.txt'))).toBeNull()
    expect(embeddedRuntimeFilePruneRule(documentationPath('demo/CHANGELOG.txt'))).toBe(
      'documentation'
    )
    expect(
      embeddedRuntimeFilePruneRule(documentationPath('comfy/sd1_tokenizer/vocab.txt'))
    ).toBeNull()
    // A plain readme inside a data directory is still documentation.
    expect(embeddedRuntimeFilePruneRule(documentationPath('timm/data/_info/README.txt'))).toBe(
      'documentation'
    )
  })
})

describe('embeddedRuntimeDirectoryPruneRule', () => {
  it('prunes test suites and test data directories', () => {
    for (const directoryName of [
      'test',
      'tests',
      'testdata',
      'test_data',
      'example',
      'benchmark'
    ]) {
      expect(
        embeddedRuntimeDirectoryPruneRule({
          directoryName,
          sitePackagesRelativePath: `demo/${directoryName}`
        })
      ).toBe('test-directory')
    }
  })

  it('keeps `testing` directories because they are runtime modules', () => {
    for (const relativePath of ['numpy/testing', 'absl/testing', 'streamlit/testing', 'testing']) {
      expect(
        embeddedRuntimeDirectoryPruneRule({
          directoryName: 'testing',
          sitePackagesRelativePath: relativePath
        })
      ).toBeNull()
    }
  })

  it('keeps torch/testing, which is imported by torch itself', () => {
    expect(
      embeddedRuntimeDirectoryPruneRule({
        directoryName: 'testing',
        sitePackagesRelativePath: 'torch/testing'
      })
    ).toBeNull()
    // Everything below torch/testing is kept as well, as before this change.
    expect(
      embeddedRuntimeDirectoryPruneRule({
        directoryName: 'test',
        sitePackagesRelativePath: 'torch/testing/test'
      })
    ).toBeNull()
    expect(
      embeddedRuntimeDirectoryPruneRule({
        directoryName: 'test',
        sitePackagesRelativePath: 'torch/test'
      })
    ).toBe('test-directory')
    expect(
      embeddedRuntimeDirectoryPruneRule({
        directoryName: 'testdata',
        sitePackagesRelativePath: 'torch/testing/testdata'
      })
    ).toBeNull()
    expect(
      embeddedRuntimeDirectoryPruneRule({ directoryName: 'tests', sitePackagesRelativePath: null })
    ).toBe('test-directory')
    expect(
      embeddedRuntimeDirectoryPruneRule({
        directoryName: 'testdata',
        sitePackagesRelativePath: null
      })
    ).toBeNull()
    expect(
      embeddedRuntimeDirectoryPruneRule({
        directoryName: 'test_data',
        sitePackagesRelativePath: null
      })
    ).toBeNull()
  })
})

describe('pruneEmbeddedRuntime', () => {
  function buildRuntime() {
    const runtime = createSyntheticRuntime()
    writeFile(runtime.sitePackages, 'demo/__init__.py', 'value = 1\n')
    writeFile(runtime.sitePackages, 'demo/app.pyi', 'value: int\n')
    writeFile(runtime.sitePackages, 'demo/README.md', 'demo docs\n')
    writeFile(runtime.sitePackages, 'demo/LICENSE.md', 'licence\n')
    writeFile(runtime.sitePackages, 'demo/requirements.txt', 'numpy\n')
    writeFile(runtime.sitePackages, 'demo/__pycache__/demo.cpython-313.pyc', 'pyc\n')
    writeFile(runtime.sitePackages, 'demo/tests/test_demo.py', 'def test_demo():\n    pass\n')
    writeFile(runtime.sitePackages, 'demo/testing/__init__.py', 'def helper():\n    pass\n')
    writeFile(runtime.sitePackages, 'demo/testdata/fixture.bin', 'fixture\n')
    writeFile(runtime.sitePackages, 'demo/descr/README.rst', 'dataset description\n')
    writeFile(runtime.sitePackages, 'demo-1.2.3.dist-info/METADATA', 'Name: demo\n')
    writeFile(runtime.sitePackages, 'demo-1.2.3.dist-info/RECORD', 'demo/__init__.py,,\n')
    writeFile(runtime.sitePackages, 'demo-1.2.3.dist-info/entry_points.txt', '[console]\n')
    writeFile(runtime.sitePackages, 'demo-1.2.3.dist-info/top_level.txt', 'demo\n')
    // The uv installer is removed by an explicit path rule that runs after the test-directory
    // pass, so its nested test suite must not be counted twice in report mode.
    writeFile(runtime.sitePackages, 'uv/__init__.py', 'value = 1\n')
    writeFile(runtime.sitePackages, 'uv/tests/test_uv.py', 'def test_uv():\n    pass\n')
    writeFile(runtime.sitePackages, 'sourcepkg/setup.py', 'from setuptools import setup\n')
    writeFile(runtime.sitePackages, 'sourcepkg/README.md', 'read while building\n')
    writeFile(runtime.sitePackages, 'comfyui_embedded_docs/docs/README.md', 'served at /docs\n')
    writeFile(runtime.pythonDir, 'Include/python313/pyconfig.h', '#define X\n')
    writeFile(runtime.pythonDir, 'Scripts/uv.exe', 'uv\n')
    writeFile(runtime.comfyDir, 'custom_nodes/node/README.md', 'node docs\n')
    writeFile(runtime.comfyDir, 'custom_nodes/node/node.pyi', 'def run() -> None: ...\n')
    writeFile(runtime.comfyDir, 'custom_nodes/node/node.py', 'def run():\n    pass\n')
    writeFile(
      runtime.comfyDir,
      'custom_nodes/node/test/test_node.py',
      'def test_node():\n    pass\n'
    )
    writeFile(runtime.comfyDir, 'custom_nodes/node/testdata/input.json', '{}\n')
    return runtime
  }

  it('removes only the zero-risk classes and keeps everything else importable', () => {
    const runtime = buildRuntime()
    const messages = []

    const stats = pruneEmbeddedRuntime({
      pythonDir: runtime.pythonDir,
      comfyDir: runtime.comfyDir,
      log: (message) => messages.push(message)
    })

    expect(collectRelativePaths(runtime.root)).toEqual([
      'ComfyUI/custom_nodes/node/README.md',
      'ComfyUI/custom_nodes/node/node.py',
      'ComfyUI/custom_nodes/node/node.pyi',
      'ComfyUI/custom_nodes/node/testdata/input.json',
      'python_embeded/Lib/site-packages/comfyui_embedded_docs/docs/README.md',
      'python_embeded/Lib/site-packages/demo-1.2.3.dist-info/METADATA',
      'python_embeded/Lib/site-packages/demo-1.2.3.dist-info/RECORD',
      'python_embeded/Lib/site-packages/demo-1.2.3.dist-info/entry_points.txt',
      'python_embeded/Lib/site-packages/demo-1.2.3.dist-info/top_level.txt',
      'python_embeded/Lib/site-packages/demo/LICENSE.md',
      'python_embeded/Lib/site-packages/demo/__init__.py',
      'python_embeded/Lib/site-packages/demo/app.pyi',
      'python_embeded/Lib/site-packages/demo/descr/README.rst',
      'python_embeded/Lib/site-packages/demo/requirements.txt',
      'python_embeded/Lib/site-packages/demo/testing/__init__.py',
      'python_embeded/Lib/site-packages/sourcepkg/README.md',
      'python_embeded/Lib/site-packages/sourcepkg/setup.py'
    ])
    expect(stats.rules.has('python-stub')).toBe(false)
    expect(stats.rules.get('extension')).toMatchObject({ files: 2 })
    expect(stats.rules.get('documentation')).toMatchObject({ files: 1, directories: 0 })
    expect(stats.rules.get('cache-directory')).toMatchObject({ files: 0, directories: 1 })
    expect(stats.rules.get('include-directory')).toMatchObject({ directories: 1 })
    expect(stats.rules.get('test-directory')).toMatchObject({ directories: 4 })
    expect(stats.rules.get('uv-installer')).toMatchObject({ files: 1 })
    expect(messages.at(-1)).toMatch(
      /^\[prepare-embedded-python\] Pruned \d+\.\d MiB from embedded runtime \(\d+ files, \d+ directories\)$/
    )
  })

  it('reports what it would remove without touching the runtime', () => {
    const runtime = buildRuntime()
    const before = snapshotTree(runtime.root)
    const messages = []

    const report = pruneEmbeddedRuntime({
      pythonDir: runtime.pythonDir,
      comfyDir: runtime.comfyDir,
      reportOnly: true,
      sampleLimit: 40,
      log: (message) => messages.push(message)
    })

    expect(snapshotTree(runtime.root)).toEqual(before)
    expect(report.rules.has('python-stub')).toBe(false)
    expect(report.rules.get('test-directory')).toMatchObject({ directories: 4 })
    // A .pyc counted as a file must not be counted again as part of its __pycache__ directory.
    expect(report.rules.get('cache-directory')).toMatchObject({ bytes: 0, directories: 1 })
    expect(report.rules.get('extension')).toMatchObject({
      files: 2,
      bytes: 'pyc\n'.length + '#define X\n'.length
    })
    expect(report.bytes).toBe(
      [...report.rules.values()].reduce((total, ruleStats) => total + ruleStats.bytes, 0)
    )
    const prunedStats = pruneEmbeddedRuntime({
      pythonDir: runtime.pythonDir,
      comfyDir: runtime.comfyDir,
      log: () => {}
    })
    expect(report.bytes).toBe(prunedStats.bytes)
    expect(messages.some((message) => message.includes('Would prune'))).toBe(true)
    expect(messages.some((message) => message.includes('python-stub'))).toBe(false)
    expect(
      messages.filter((message) => message.includes('python_embeded/')).length
    ).toBeGreaterThan(0)
    expect(messages.filter((message) => message.includes('ComfyUI/')).length).toBeGreaterThan(0)
  })

  it('does nothing when pruning is disabled', () => {
    const runtime = buildRuntime()
    const before = collectRelativePaths(runtime.root)

    expect(
      pruneEmbeddedRuntime({
        pythonDir: runtime.pythonDir,
        comfyDir: runtime.comfyDir,
        enabled: false,
        log: () => {}
      })
    ).toBeNull()
    expect(collectRelativePaths(runtime.root)).toEqual(before)
  })
})
