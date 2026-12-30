// Capture step: runs the six test files unchanged under the recording configuration and merges
// the per-worker record files into .work/records.json. Usage: node tools/capture.mjs [--keep]
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const tools = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(tools, '../../../..')
const work = path.join(tools, '.work')
const recordDir = path.join(work, 'records')

fs.rmSync(recordDir, { recursive: true, force: true })
fs.mkdirSync(recordDir, { recursive: true })

const env = {
  ...process.env,
  MAGICPOT_CORPUS_RECORD_DIR: recordDir,
  NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=6144 --experimental-sqlite',
  NO_COLOR: '1'
}
const output = execFileSync(
  process.execPath,
  [
    'node_modules/vitest/vitest.mjs',
    'run',
    '--config',
    path.relative(root, path.join(tools, 'capture/vitest.capture.config.mjs')),
    '--maxWorkers=2'
  ],
  { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
)
const summary = output.split('\n').filter((line) => /Test Files|Tests |Duration/.test(line))
process.stdout.write(`${summary.join('\n')}\n`)
if (
  !/Test Files\s+\d+ passed \(\d+\)/.test(output) ||
  /\d+ failed/.test(output.split('Test Files')[1] ?? '')
)
  throw new Error('capture run did not pass; records are not trustworthy')

const records = []
for (const name of fs
  .readdirSync(recordDir)
  .filter((name) => name.endsWith('.jsonl'))
  .sort()) {
  for (const line of fs.readFileSync(path.join(recordDir, name), 'utf8').split('\n')) {
    if (line.trim()) records.push(JSON.parse(line))
  }
}
fs.writeFileSync(path.join(work, 'records.json'), `${JSON.stringify(records)}\n`)
if (!process.argv.includes('--keep')) fs.rmSync(recordDir, { recursive: true, force: true })
process.stdout.write(
  `${records.length} records -> ${path.relative(root, path.join(work, 'records.json'))}\n`
)
