import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isEntryPoint, isMainModulePath } from './prepare-embedded-python.mjs'

// Real filesystem and real child processes: the default node setup mocks node:fs with memfs.
vi.unmock('node:fs')

const tempRoots = []
const scriptPath = fileURLToPath(new URL('./prepare-embedded-python.mjs', import.meta.url))
// The script imports these three sibling modules, so a self-contained copy needs them too.
const siblingModules = [
  'embedded-python-reuse.mjs',
  'embedded-requirements-compatibility.mjs',
  'install-embedded-requirements.mjs'
]

function createTempRoot() {
  const trashRoot = path.join(process.cwd(), '.magicpot-trash')
  fs.mkdirSync(trashRoot, { recursive: true })
  const root = fs.mkdtempSync(path.join(trashRoot, 'embedded-python-entry-test-'))
  tempRoots.push(root)
  return root
}

function createDirectoryLink(target, linkPath) {
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

describe('prepare-embedded-python entry point', () => {
  it('accepts a second spelling of the entry path through a directory link', () => {
    const root = createTempRoot()
    const realDir = path.join(root, 'scripts')
    fs.mkdirSync(realDir)
    const realScript = path.join(realDir, 'prepare-embedded-python.mjs')
    fs.copyFileSync(scriptPath, realScript)
    const linkDir = path.join(root, 'linked-scripts')
    createDirectoryLink(realDir, linkDir)
    const linkedScript = path.join(linkDir, 'prepare-embedded-python.mjs')
    expect(fs.realpathSync(linkedScript)).toBe(fs.realpathSync(realScript))
    expect(linkedScript).not.toBe(realScript)

    expect(
      isMainModulePath({
        argv: [process.execPath, linkedScript],
        moduleUrl: pathToFileURL(realScript).href,
        platform: process.platform
      })
    ).toBe(true)
    expect(
      isMainModulePath({
        argv: [process.execPath, linkedScript],
        moduleUrl: pathToFileURL(path.join(root, 'other-script.mjs')).href,
        platform: process.platform
      })
    ).toBe(false)
    expect(
      isMainModulePath({
        argv: [process.execPath],
        moduleUrl: pathToFileURL(realScript).href,
        platform: process.platform
      })
    ).toBe(false)
  })

  it('compares unresolvable paths case-insensitively on win32', () => {
    const root = createTempRoot()
    const missingScript = path.join(root, 'not-created-yet.mjs')
    const spelling = path.join(root, 'Not-Created-Yet.MJS')
    expect(
      isMainModulePath({
        argv: [process.execPath, spelling],
        moduleUrl: pathToFileURL(missingScript).href,
        platform: 'win32'
      })
    ).toBe(true)
    expect(
      isMainModulePath({
        argv: [process.execPath, spelling],
        moduleUrl: pathToFileURL(missingScript).href,
        platform: 'linux'
      })
    ).toBe(false)
  })

  it('evaluates isEntryPoint via import.meta.main when present and falls back to path resolution across platforms', () => {
    const root = createTempRoot()
    const realDir = path.join(root, 'scripts')
    fs.mkdirSync(realDir)
    const realScript = path.join(realDir, 'prepare-embedded-python.mjs')
    fs.copyFileSync(scriptPath, realScript)
    const linkDir = path.join(root, 'linked-scripts')
    createDirectoryLink(realDir, linkDir)
    const linkedScript = path.join(linkDir, 'prepare-embedded-python.mjs')
    const moduleUrl = pathToFileURL(realScript).href

    expect(
      isEntryPoint({
        argv: [process.execPath, linkedScript],
        moduleUrl,
        platform: process.platform,
        importMetaMain: true
      })
    ).toBe(true)
    expect(
      isEntryPoint({
        argv: [process.execPath, linkedScript],
        moduleUrl,
        platform: process.platform,
        importMetaMain: false
      })
    ).toBe(false)
    expect(
      isEntryPoint({
        argv: [process.execPath, linkedScript],
        moduleUrl,
        platform: process.platform,
        importMetaMain: undefined
      })
    ).toBe(true)
    expect(
      isEntryPoint({
        argv: [process.execPath, path.join(root, 'other-script.mjs')],
        moduleUrl,
        platform: process.platform,
        importMetaMain: undefined
      })
    ).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')(
    'runs main() when the script is invoked through a junction',
    () => {
      const root = createTempRoot()
      const repoRoot = path.join(root, 'repo')
      const scriptsDir = path.join(repoRoot, 'scripts')
      fs.mkdirSync(scriptsDir, { recursive: true })
      fs.copyFileSync(scriptPath, path.join(scriptsDir, 'prepare-embedded-python.mjs'))
      for (const moduleName of siblingModules) {
        fs.copyFileSync(
          path.join(path.dirname(scriptPath), moduleName),
          path.join(scriptsDir, moduleName)
        )
      }
      const sitePackages = path.join(
        repoRoot,
        '.staging',
        'embedded',
        'python_embeded',
        'Lib',
        'site-packages'
      )
      fs.mkdirSync(path.join(sitePackages, 'demo'), { recursive: true })
      fs.writeFileSync(path.join(sitePackages, 'demo', 'README.md'), '# demo\n')
      const comfyDir = path.join(repoRoot, '.staging', 'embedded', 'ComfyUI')
      fs.mkdirSync(comfyDir, { recursive: true })
      fs.writeFileSync(path.join(comfyDir, 'requirements.txt'), 'requests\n')

      const linkRoot = path.join(root, 'repo-link')
      createDirectoryLink(repoRoot, linkRoot)
      const linkedScript = path.join(linkRoot, 'scripts', 'prepare-embedded-python.mjs')
      const realScript = path.join(scriptsDir, 'prepare-embedded-python.mjs')
      // The path the script is started with differs from the module URL Node resolves.
      expect(pathToFileURL(linkedScript).href).not.toBe(pathToFileURL(realScript).href)

      const result = spawnSync(process.execPath, [linkedScript], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          EMBEDDED_PRUNE_REPORT_ONLY: '1',
          EMBEDDED_PRUNE_REPORT_SAMPLES: '1',
          EMBEDDED_PRUNE_RUNTIME: '1'
        }
      })
      expect(result.stderr).toBe('')
      expect(result.status).toBe(0)
      expect(result.stdout).toContain(
        '[prepare-embedded-python] Would prune 0.0 MiB from embedded runtime (1 files, 0 directories)'
      )
      expect(result.stdout).toContain('python_embeded/Lib/site-packages/demo/README.md')
      expect(fs.existsSync(path.join(sitePackages, 'demo', 'README.md'))).toBe(true)
    },
    60_000
  )
})
