import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildRustHost, getRustHostBuildPaths } from './build-magicpot-host.mjs'

// Cargo is never invoked: the spawn seam reports a missing tool, a failing build or a build
// that drops a synthetic program into the Cargo release directory.
const workspaces = []
function workspace() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-host-build-'))
  workspaces.push(repoRoot)
  const manifest = path.join(repoRoot, 'packages', 'magicpot-host', 'Cargo.toml')
  fs.mkdirSync(path.dirname(manifest), { recursive: true })
  fs.writeFileSync(manifest, '[package]\nname = "magicpot-host"\n')
  return repoRoot
}
test.afterEach(() => {
  for (const root of workspaces.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function run(repoRoot, { platform = 'win32', spawn, env = {} } = {}) {
  const lines = { log: [], error: [] }
  const calls = []
  const spawnStub =
    spawn ??
    ((command, args, options) => {
      calls.push({ command, args, options })
      const releaseDir = path.join(options.env.CARGO_TARGET_DIR, 'release')
      fs.mkdirSync(releaseDir, { recursive: true })
      fs.writeFileSync(
        path.join(releaseDir, path.basename(getRustHostBuildPaths({ repoRoot, platform }).output)),
        'synthetic program'
      )
      return { status: 0 }
    })
  const code = buildRustHost({
    repoRoot,
    platform,
    env,
    spawn: spawnStub,
    log: (line) => lines.log.push(line),
    error: (line) => lines.error.push(line)
  })
  return { code, lines, calls, paths: getRustHostBuildPaths({ repoRoot, platform }) }
}

const missingCargo = (code) => () => ({
  status: null,
  error: Object.assign(new Error('spawnSync cargo ENOENT'), { code })
})

test('builds on Windows into the fixed cache target directory and publishes beside a SHA-256 manifest', () => {
  const repoRoot = workspace()
  const { code, lines, calls, paths } = run(repoRoot, { env: { OWNED_VALUE: 'kept' } })
  assert.equal(code, 0, lines.error.join('\n'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'cargo')
  assert.deepEqual(calls[0].args, [
    'build',
    '--release',
    '--locked',
    '--manifest-path',
    paths.manifestPath
  ])
  assert.equal(calls[0].options.shell, false)
  assert.equal(calls[0].options.cwd, repoRoot)
  assert.equal(calls[0].options.env.CARGO_TARGET_DIR, paths.cargoTargetDir)
  assert.equal(calls[0].options.env.OWNED_VALUE, 'kept')
  assert.equal(paths.cargoTargetDir, path.join(repoRoot, '.cache', 'cargo-target', 'magicpot-host'))
  assert.equal(
    paths.output,
    path.join(
      repoRoot,
      'packages',
      'runtime-assets',
      'resources',
      'bin',
      'magicpot-host',
      'magicpot-host.exe'
    )
  )
  assert.equal(fs.readFileSync(paths.output, 'utf8'), 'synthetic program')
  const digest = createHash('sha256').update('synthetic program').digest('hex')
  assert.equal(fs.readFileSync(`${paths.output}.sha256`, 'ascii'), `${digest}\n`)
  assert.deepEqual(lines.log, [
    `Copied magicpot-host.exe (${digest}) to ${path.join('packages', 'runtime-assets', 'resources', 'bin', 'magicpot-host')}`
  ])
})

test('skips with exit 0 on any other host without running cargo or publishing anything', () => {
  for (const platform of ['linux', 'darwin']) {
    const { code, lines, calls, paths } = run(workspace(), {
      platform,
      spawn: missingCargo('ENOENT')
    })
    assert.equal(code, 0)
    assert.equal(calls.length, 0)
    assert.match(
      lines.log[0],
      /Skipping magicpot-host build on non-Windows host.*TypeScript implementation/
    )
    assert.deepEqual(lines.error, [])
    assert.equal(fs.existsSync(paths.outputDir), false)
    assert.equal(path.basename(paths.output), 'magicpot-host')
  }
})

test('fails on Windows when cargo is missing and publishes nothing', () => {
  const { code, lines, paths } = run(workspace(), { spawn: missingCargo('ENOENT') })
  assert.equal(code, 1)
  assert.deepEqual(lines.log, [])
  assert.match(lines.error[0], /Failed to run cargo/)
  assert.equal(fs.existsSync(paths.outputDir), false)
})

test('a cargo failure is propagated without publishing', () => {
  const { code, paths } = run(workspace(), { spawn: () => ({ status: 101 }) })
  assert.equal(code, 101)
  assert.equal(fs.existsSync(paths.outputDir), false)
})

test('fails when cargo reported success but the program is missing', () => {
  const { code, lines, paths } = run(workspace(), { spawn: () => ({ status: 0 }) })
  assert.equal(code, 1)
  assert.match(lines.error[0], /not a regular file/)
  assert.equal(fs.existsSync(paths.outputDir), false)
})

test('honors the CARGO variable like the other native builds', () => {
  const { code, calls } = run(workspace(), { env: { CARGO: 'owned-cargo' } })
  assert.equal(code, 0)
  assert.equal(calls[0].command, 'owned-cargo')
  assert.equal(calls[0].args.includes('--offline'), false)
})

test('the opt-in reproducible preflight fails closed off Windows instead of skipping', () => {
  const { code, lines } = run(workspace(), {
    platform: 'linux',
    env: { MAGICPOT_REPRODUCIBLE_NATIVE: '1' }
  })
  assert.equal(code, 1)
  assert.match(lines.error[0], /Native build preflight failed.*only the native Windows MSVC host/)
})

// Read or run while the program is compiled, or meant for other systems: nothing of them is in it.
const BUILD_ONLY = new Set([
  'libc',
  'magicpot-host',
  'proc-macro2',
  'quote',
  'syn',
  'unicode-ident',
  'version_check'
])
test('the third-party notices name every crate that is compiled into the program', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const lock = fs.readFileSync(path.join(root, 'packages/magicpot-host/Cargo.lock'), 'utf8')
  const crates = [...lock.matchAll(/^name = "([^"]+)"\r?\nversion = "([^"]+)"/gm)]
  assert.ok(crates.length > BUILD_ONLY.size)
  const notices = fs.readFileSync(
    path.join(root, 'packages/runtime-assets/resources/licenses/THIRD_PARTY_MAGICPOT_HOST.txt'),
    'utf8'
  )
  const named = new Set(notices.split(/\r?\n/))
  const missing = crates
    .filter(([, name]) => !BUILD_ONLY.has(name))
    .map(([, name, version]) => `${name} ${version}`)
    .filter((crate) => !named.has(crate))
  assert.deepEqual(missing, [])
})
