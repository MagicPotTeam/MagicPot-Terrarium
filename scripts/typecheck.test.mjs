import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import test from 'node:test'
import { runTypecheck, shouldRunInParallel, tscArgs } from './typecheck.mjs'

const scripts = {
  'typecheck:node': 'tsc --noEmit -p node.json --incremental',
  'typecheck:web': 'tsc --noEmit -p web.json --incremental'
}

// Fake tsc: each project exits with the given code (null = killed by a signal) after printing.
function fakeSpawn(outcomes, calls) {
  return (file, args, options) => {
    const project = args.includes('node.json') ? 'node' : 'web'
    calls.push({ project, file, args, options })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    setImmediate(() => {
      const outcome = outcomes[project]
      if (outcome === 'spawn-error') {
        child.emit('error', new Error('spawn EACCES'))
        return
      }
      child.stdout.emit('data', Buffer.from(`${project}.ts(1,1): error TS1: ${project}\n`))
      child.emit('close', outcome)
    })
    return child
  }
}

async function run(outcomes, parallel) {
  const calls = []
  const out = []
  const code = await runTypecheck({
    scripts,
    spawn: fakeSpawn(outcomes, calls),
    tscPath: 'tsc.js',
    cwd: 'repo',
    parallel,
    pretty: false,
    write: (text) => out.push(text),
    writeError: (text) => out.push(text)
  })
  return { code, calls, output: out.join('') }
}

test('package.json typecheck scripts stay incremental and parse as plain tsc arguments', () => {
  const { scripts: real } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)))
  assert.equal(real.typecheck, 'node scripts/typecheck.mjs')
  for (const [name, project] of [
    ['typecheck:node', 'node'],
    ['typecheck:web', 'web']
  ]) {
    const args = tscArgs(real[name])
    assert.ok(args.includes('--noEmit'))
    assert.ok(args.includes(`config/tsconfig/tsconfig.${project}.json`))
    assert.ok(args.includes('--incremental'))
    assert.equal(args[args.indexOf('--tsBuildInfoFile') + 1], `.cache/tsc/${project}.tsbuildinfo`)
  }
  assert.throws(() => tscArgs('npm run x && tsc'))
})

test('parallel runs both projects, prints each block whole, and fails if either fails', async () => {
  const passing = await run({ node: 0, web: 0 }, true)
  assert.equal(passing.code, 0)
  assert.deepEqual(passing.calls.map((call) => call.project).sort(), ['node', 'web'])
  for (const call of passing.calls) {
    assert.equal(call.file, process.execPath)
    assert.equal(call.args[0], 'tsc.js')
    assert.equal(call.options.shell, false)
    assert.equal(call.options.cwd, 'repo')
  }
  assert.match(
    passing.output,
    /== typecheck:node \([\d.]+ s, exit 0\)\nnode\.ts\(1,1\): error TS1: node\n/
  )
  assert.match(
    passing.output,
    /== typecheck:web \([\d.]+ s, exit 0\)\nweb\.ts\(1,1\): error TS1: web\n/
  )

  for (const [outcomes, expected] of [
    [{ node: 2, web: 0 }, 2],
    [{ node: 0, web: 1 }, 1],
    [{ node: 0, web: null }, 1],
    [{ node: 'spawn-error', web: 0 }, 1]
  ]) {
    const result = await run(outcomes, true)
    assert.equal(result.code, expected, JSON.stringify(outcomes))
    assert.equal(result.calls.length, 2)
  }
})

test('serial runs node then web with inherited output and stops at the first failure', async () => {
  const passing = await run({ node: 0, web: 0 }, false)
  assert.equal(passing.code, 0)
  assert.deepEqual(
    passing.calls.map((call) => call.project),
    ['node', 'web']
  )
  assert.equal(passing.calls[0].options.stdio, 'inherit')
  assert.ok(!passing.calls[0].args.includes('--pretty'))

  const failing = await run({ node: 2, web: 0 }, false)
  assert.equal(failing.code, 2)
  assert.deepEqual(
    failing.calls.map((call) => call.project),
    ['node']
  )
  assert.equal((await run({ node: 0, web: null }, false)).code, 1)
})

test('parallel only on big machines outside CI, with overrides', () => {
  const big = { cpus: 16, totalMemory: 32 * 2 ** 30 }
  assert.equal(shouldRunInParallel({ env: {}, ...big }), true)
  assert.equal(shouldRunInParallel({ env: { CI: 'true' }, ...big }), false)
  assert.equal(shouldRunInParallel({ env: { MAGICPOT_TYPECHECK_SERIAL: '1' }, ...big }), false)
  assert.equal(shouldRunInParallel({ env: {}, cpus: 2, totalMemory: 32 * 2 ** 30 }), false)
  assert.equal(shouldRunInParallel({ env: {}, cpus: 16, totalMemory: 15.6 * 2 ** 30 }), false)
  assert.equal(
    shouldRunInParallel({ env: { CI: 'true', MAGICPOT_TYPECHECK_PARALLEL: '1' }, ...big }),
    true
  )
})
