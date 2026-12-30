// Runs every corpus request frame through the built program, timing each one (diagnostic).
//   node tools/corpus-timing.mjs <binary>
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'

const binary = process.argv[2]
const root = new URL('../corpus/cases/', import.meta.url)
const ids = readdirSync(root)
  .filter((name) => name.endsWith('.request.frame'))
  .map((name) => name.slice(0, -'.request.frame'.length))
const runOnce = (requestLine) =>
  new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let receiptSent = false
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
      if (!receiptSent && stdout.includes('\n')) {
        child.stdin.write('ACK\n')
        receiptSent = true
      }
    })
    child.on('close', (status) => resolve({ status, stdout, ms: Date.now() - started }))
    child.stdin.write(requestLine + '\n')
  })
const times = []
for (const id of ids) {
  const request = readFileSync(new URL(`${id}.request.frame`, root)).toString('utf8')
  const run = await runOnce(request)
  times.push([run.ms, id, run.status, run.stdout.length])
}
times.sort((a, b) => b[0] - a[0])
console.log('total ms', times.reduce((sum, [ms]) => sum + ms, 0))
for (const row of times.slice(0, 12)) console.log(row.join(' | '))
