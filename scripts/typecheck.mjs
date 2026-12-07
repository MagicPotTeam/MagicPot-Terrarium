import { spawn as nodeSpawn } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// `npm run typecheck`: runs the typecheck:node and typecheck:web scripts (incremental tsc, build
// info in .cache/tsc) without npm in between. tsc is single-threaded, so on a big enough machine
// both projects run at once and the wall time is the slower one instead of the sum. CI, small
// machines and MAGICPOT_TYPECHECK_SERIAL=1 run them one after the other and stop at the first
// failure, like the old `npm run typecheck:node && npm run typecheck:web`.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const TYPECHECK_SCRIPTS = ['typecheck:node', 'typecheck:web']

/** The tsc arguments of a package.json script such as `tsc --noEmit -p ...`. */
export function tscArgs(script) {
  const parts = script.trim().split(/\s+/)
  if (parts[0] !== 'tsc' || parts.some((part) => /["'&|;<>$`]/.test(part)))
    throw new Error(`Unsupported typecheck script: ${script}`)
  return parts.slice(1)
}

export function shouldRunInParallel({
  env = process.env,
  cpus = os.availableParallelism(),
  totalMemory = os.totalmem()
} = {}) {
  if (env.MAGICPOT_TYPECHECK_SERIAL === '1') return false
  if (env.MAGICPOT_TYPECHECK_PARALLEL === '1') return true
  // Two cold tsc runs peak at about 6.4 GB of heap together.
  return !env.CI && cpus >= 4 && totalMemory >= 16 * 2 ** 30
}

function runOne({ name, args, spawn, tscPath, cwd, parallel, pretty }) {
  return new Promise((resolve) => {
    const started = Date.now()
    const chunks = []
    let child
    try {
      child = spawn(
        process.execPath,
        [tscPath, ...args, ...(parallel && pretty ? ['--pretty'] : [])],
        { cwd, shell: false, stdio: parallel ? ['ignore', 'pipe', 'pipe'] : 'inherit' }
      )
    } catch (error) {
      resolve({ name, code: null, error, output: '', seconds: 0 })
      return
    }
    child.stdout?.on('data', (chunk) => chunks.push(chunk))
    child.stderr?.on('data', (chunk) => chunks.push(chunk))
    let settled = false
    const settle = (code, error) => {
      if (settled) return
      settled = true
      resolve({
        name,
        code,
        error,
        output: Buffer.concat(chunks).toString('utf8'),
        seconds: (Date.now() - started) / 1000
      })
    }
    child.on('error', (error) => settle(null, error))
    child.on('close', (code) => settle(code, null))
  })
}

/** Exit code for the whole run: tsc's code, or 1 for a spawn error or a signal (code null). */
export async function runTypecheck({
  scripts,
  spawn = nodeSpawn,
  tscPath,
  cwd = repoRoot,
  parallel = shouldRunInParallel(),
  pretty = Boolean(process.stdout.isTTY),
  write = (text) => process.stdout.write(text),
  writeError = (text) => process.stderr.write(text)
}) {
  const projects = TYPECHECK_SCRIPTS.map((name) => ({ name, args: tscArgs(scripts[name]) }))
  const options = { spawn, tscPath, cwd, parallel, pretty }
  const results = []
  if (parallel) {
    // Each project's output is printed as one block when it finishes, unprefixed, so editors
    // and CI problem matchers still read tsc's file(line,col) lines.
    await Promise.all(
      projects.map(async (project) => {
        const result = await runOne({ ...project, ...options })
        write(`== ${result.name} (${result.seconds.toFixed(1)} s, exit ${result.code})\n`)
        if (result.output)
          write(result.output.endsWith('\n') ? result.output : `${result.output}\n`)
        if (result.error) writeError(`${result.error.message ?? result.error}\n`)
        results.push(result)
      })
    )
  } else {
    for (const project of projects) {
      const result = await runOne({ ...project, ...options })
      if (result.error) writeError(`${result.error.message ?? result.error}\n`)
      results.push(result)
      if (result.code !== 0) break
    }
  }
  const failed = results.find((result) => result.code !== 0)
  return failed ? failed.code || 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const tscPath = createRequire(import.meta.url).resolve('typescript/bin/tsc')
  process.exitCode = await runTypecheck({ scripts, tscPath })
}
