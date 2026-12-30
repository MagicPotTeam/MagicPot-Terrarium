import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  buildDocumentText,
  getDocumentTextBuildPaths,
  publishDocumentTextHelper
} from './build-magicpot-document-text.mjs'

// Cargo is never invoked: the spawn seam reports a missing tool, a failing build or a build
// that drops a synthetic program into the Cargo release directory.
const workspaces = []
function workspace() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-document-text-build-'))
  workspaces.push(repoRoot)
  const manifest = path.join(repoRoot, 'packages', 'magicpot-document-text', 'Cargo.toml')
  fs.mkdirSync(path.dirname(manifest), { recursive: true })
  fs.writeFileSync(manifest, '[package]\nname = "magicpot-document-text"\n')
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
        path.join(
          releaseDir,
          path.basename(getDocumentTextBuildPaths({ repoRoot, platform }).output)
        ),
        'synthetic program'
      )
      return { status: 0 }
    })
  const code = buildDocumentText({
    repoRoot,
    platform,
    env,
    spawn: spawnStub,
    log: (line) => lines.log.push(line),
    error: (line) => lines.error.push(line)
  })
  return { code, lines, calls, paths: getDocumentTextBuildPaths({ repoRoot, platform }) }
}

const missingCargo = (code) => () => ({
  status: null,
  error: Object.assign(new Error('spawnSync cargo ENOENT'), { code })
})

test('builds into the fixed cache target directory and publishes beside a SHA-256 manifest', () => {
  // The real temporary folder follows the host; the other hosts' names are checked separately.
  const repoRoot = workspace()
  const platform = process.platform
  const { code, lines, calls, paths } = run(repoRoot, { platform, env: { OWNED_VALUE: 'kept' } })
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
  assert.equal(
    calls[0].options.env.OWNED_VALUE,
    'kept',
    'the rest of the environment is passed through'
  )
  assert.equal(
    paths.cargoTargetDir,
    path.join(repoRoot, '.cache', 'cargo-target', 'magicpot-document-text')
  )
  assert.equal(
    paths.outputDir,
    path.join(repoRoot, 'packages', 'runtime-assets', 'resources', 'bin', 'magicpot-document-text')
  )
  assert.equal(fs.readFileSync(paths.output, 'utf8'), 'synthetic program')
  const digest = createHash('sha256').update('synthetic program').digest('hex')
  assert.equal(fs.readFileSync(`${paths.output}.sha256`, 'ascii'), `${digest}\n`)
  assert.equal(lines.log.length, 1)
  assert.ok(lines.log[0].includes(digest))
  for (const other of ['win32', 'linux', 'darwin']) {
    assert.equal(
      path.basename(getDocumentTextBuildPaths({ repoRoot, platform: other }).output),
      other === 'win32' ? 'magicpot-document-text.exe' : 'magicpot-document-text'
    )
  }
})

test('fails on Windows when cargo is missing and publishes nothing', () => {
  const { code, lines, paths } = run(workspace(), { spawn: missingCargo('ENOENT') })
  assert.equal(code, 1)
  assert.deepEqual(lines.log, [])
  assert.match(lines.error[0], /Failed to run cargo/)
  assert.equal(fs.existsSync(paths.outputDir), false)
})

test('skips with exit 0 when cargo is missing on another host', () => {
  for (const platform of ['linux', 'darwin']) {
    const { code, lines, paths } = run(workspace(), { platform, spawn: missingCargo('ENOENT') })
    assert.equal(code, 0)
    assert.match(lines.log[0], /Skipping the document text helper.*TypeScript implementation/)
    assert.deepEqual(lines.error, [])
    assert.equal(fs.existsSync(paths.outputDir), false)
  }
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

test('publishDocumentTextHelper replaces an older program and manifest together', () => {
  const repoRoot = workspace()
  const paths = getDocumentTextBuildPaths({ repoRoot })
  const source = path.join(repoRoot, 'built-program')
  fs.writeFileSync(source, 'first')
  const first = publishDocumentTextHelper(source, paths)
  fs.writeFileSync(source, 'second program')
  const second = publishDocumentTextHelper(source, paths)
  assert.notEqual(first, second)
  assert.equal(fs.readFileSync(paths.output, 'utf8'), 'second program')
  assert.equal(fs.readFileSync(paths.manifest, 'ascii'), `${second}\n`)
  assert.throws(
    () => publishDocumentTextHelper(path.join(repoRoot, 'missing'), paths),
    /not a regular file/
  )
})
