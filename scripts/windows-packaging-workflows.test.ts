import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'

const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs')
const root = process.cwd()
const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts as Record<
  string,
  string
>

type Workflow = { jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }> }
const cases = [
  {
    file: 'call-embedded-candidate.yml',
    job: 'validate-windows-embedded',
    step: 'Build embedded candidate',
    mode: 'embedded'
  },
  {
    file: 'call-release.yml',
    job: 'release-windows',
    step: 'Build embedded package',
    mode: 'embedded'
  },
  { file: 'call-release.yml', job: 'release-windows', step: 'Build pure package', mode: 'pure' }
]

const runOf = (file: string, job: string, step: string): string => {
  const workflow: Workflow = parse(readFileSync(path.join(root, '.github/workflows', file), 'utf8'))
  const run = workflow.jobs[job].steps.find((item) => item.name === step)?.run
  if (!run) throw new Error(`Missing step: ${file} / ${step}`)
  return run
}

// KohakuTerrarium is a release asset of its own; the embedded application carries none of it.
describe('the KohakuTerrarium release package', () => {
  it.each(cases.filter(({ mode }) => mode === 'embedded'))(
    '$file / $step builds it and refuses KohakuTerrarium inside the application',
    ({ file, job, step }) => {
      const command = runOf(file, job, step)
      expect(command.match(/npm run package:kt:win/g)).toHaveLength(1)
      const refusal = command.indexOf('Embedded package must not carry KohakuTerrarium')
      expect(refusal).toBeGreaterThan(command.indexOf('npm run package:win -- --publish never'))
      expect(command).toMatch(
        /if \(\$packagedKtEntries\.Count -gt 0\) \{\s+throw "Embedded package must not carry/
      )
      for (const entry of [
        "'kohakuterrarium',",
        "'kt_python',",
        "'packages\\runtime-assets\\resources\\licenses\\THIRD_PARTY_KT'",
        'licenses\\LICENSE.KohakuTerrarium'
      ]) {
        expect(command, entry).toContain(entry)
      }
    }
  )

  it('is released with the setup and the application archive, three assets in all', () => {
    const prepare = runOf('call-release.yml', 'release-windows', 'Prepare release assets')
    expect(prepare).toContain("Get-ChildItem -LiteralPath 'dist/kt' -File")
    expect(prepare).toContain('-kohakuterrarium\\.7z$')
    expect(prepare).toMatch(/if \(\$ktPackages\.Count -ne 1\) \{\s+throw /)
    expect(prepare).toContain(
      '$releaseFiles = @($embeddedArchives[0], $pureSetups[0], $ktPackages[0])'
    )
    const repair = runOf('call-release.yml', 'release-windows', 'Upload assets to existing release')
    expect(repair).toContain('"magicpot-$version-$env:RELEASE_TIMESTAMP-kohakuterrarium.7z"')
    expect(repair).toContain('$assets.Count -ne 3')
    expect(repair).toMatch(/foreach \(\$asset in \$assets\) \{\s+gh release upload /)
    expect(repair).toContain('Measure-Object).Count -ne 3))')
  })
})

// Public Actions used to call electron-builder directly, skipping package:win's
// bridge child build. A green app build did not imply a complete packaged app.
describe('Windows release packaging entrypoints', () => {
  it.each(cases)(
    '$file / $step uses the complete package entrypoint without publishing early',
    ({ file, job, step, mode }) => {
      const workflow = parse(
        readFileSync(path.join(root, '.github/workflows', file), 'utf8')
      ) as Workflow
      const command = workflow.jobs[job].steps.find((item) => item.name === step)?.run
      expect(command).toBeTypeOf('string')
      if (!command) throw new Error(`Missing packaging step: ${file} / ${step}`)
      const packageCommand = 'npm run package:win -- --publish never'
      const packageIndex = command.indexOf(packageCommand)
      expect(packageIndex).toBeGreaterThan(-1)
      expect(command.match(/npm run package:win/g)).toHaveLength(1)
      expect(command).not.toMatch(/\bnpx\s+electron-builder\b/)
      for (const prerequisite of [
        `npm run build:${mode}`,
        'npm run build:image-worker',
        `$env:PACKAGE_MODE = '${mode}'`,
        'Remove-Item Env:GH_TOKEN',
        'Remove-Item Env:GITHUB_TOKEN',
        ...(mode === 'embedded' ? ['npm run prepare:embedded'] : [])
      ]) {
        const index = command.indexOf(prerequisite)
        expect(index, prerequisite).toBeGreaterThan(-1)
        expect(index, prerequisite).toBeLessThan(packageIndex)
      }
    }
  )

  it('builds all package-only workers before invoking electron-builder and propagates failures', () => {
    const stages = scripts['package:win'].split(' && ')
    expect(stages).toEqual([
      'npm run build:magicpot-command-job',
      'npm run build:magicpot-document-text',
      'npm run build:magicpot-host',
      'npm run build:bridge-child',
      'npm run build:document-worker',
      'electron-builder --config config/electron/electron-builder.config.js --win --x64'
    ])
    expect(scripts['build:bridge-child']).toBe('node scripts/build-bridge-child.mjs')
  })

  // The SQLite preview worker was retired, but out/ is not cleaned between
  // builds, so a stale out/sqlite-preview-worker would otherwise ship.
  it.each(['pure', 'embedded'])(
    'never packages a stale retired SQLite preview worker (%s)',
    async (mode) => {
      vi.stubEnv('PACKAGE_MODE', mode)
      vi.resetModules()
      try {
        const loaded = (await import('../config/electron/electron-builder.config.js')) as {
          default?: { files: string[] }
          files?: string[]
        }
        const files = (loaded.default || loaded).files as string[]
        expect(files).toContain('out')
        expect(files).toContain('!out/sqlite-preview-worker/**')
        expect(files.indexOf('!out/sqlite-preview-worker/**')).toBeGreaterThan(files.indexOf('out'))
      } finally {
        vi.unstubAllEnvs()
      }
    }
  )

  it('keeps local Pure and Embedded release commands on that same packaging path', () => {
    for (const mode of ['pure', 'embedded']) {
      expect(scripts[`release:${mode}:win`]).toContain(
        `cross-env PACKAGE_MODE=${mode} npm run package:win`
      )
    }
  })
})
