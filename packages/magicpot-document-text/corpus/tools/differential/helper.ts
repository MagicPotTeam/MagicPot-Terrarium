// The stand-in for the tested program: the old implementation speaking the package's line protocol
// on stdin/stdout. Without --fault it must agree with the in-process old side on every input. With
// --fault it does exactly one thing wrong, so the fuzzer can be shown to catch it.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import type { Readable } from 'node:stream'
import {
  runDocumentWorker,
  type DocumentWorkerPort
} from '../../../../app/src/main/agentLocalFiles/documents/documentWorkerRuntime'

export const FAULTS = ['text', 'code', 'order', 'exit', 'tail', 'hang', 'stdout', 'cancel'] as const
export type Fault = (typeof FAULTS)[number]

type Answer = { ok: boolean; code?: string; segments?: Array<{ text: string }> }

/** Resolves with the next line (without '\n') or null when the input ends. */
function lineReader(stream: Readable): () => Promise<Buffer | null> {
  let buffer = Buffer.alloc(0)
  let ended = false
  const lines: Buffer[] = []
  let waiter: ((line: Buffer | null) => void) | null = null
  const take = (): Buffer | null => {
    if (lines.length) return lines.shift() as Buffer
    if (ended) return buffer.length ? Buffer.from(buffer) : null
    return null
  }
  const drain = (): void => {
    for (;;) {
      const newline = buffer.indexOf(0x0a)
      if (newline < 0) break
      lines.push(Buffer.from(buffer.subarray(0, newline)))
      buffer = Buffer.from(buffer.subarray(newline + 1))
    }
    if (waiter) {
      const line = take()
      if (line !== null || ended) {
        if (line) buffer = Buffer.alloc(0)
        const resolve = waiter
        waiter = null
        resolve(line)
      }
    }
  }
  stream.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    drain()
  })
  stream.on('end', () => {
    ended = true
    drain()
  })
  return () => {
    const line = take()
    if (line !== null) return Promise.resolve(line)
    if (ended) return Promise.resolve(null)
    return new Promise((resolve) => {
      waiter = resolve
    })
  }
}

function applyFault(fault: Fault, frame: string): string {
  const parsed = JSON.parse(frame) as Answer & Record<string, unknown>
  if (
    fault === 'text' &&
    parsed.ok &&
    parsed.segments?.length &&
    parsed.segments[0].text.length > 0
  ) {
    parsed.segments[0].text = parsed.segments[0].text.slice(0, -1)
    return JSON.stringify(parsed)
  }
  if (fault === 'code' && !parsed.ok && parsed.code === 'UNSUPPORTED') {
    parsed.code = 'INVALID'
    return JSON.stringify(parsed)
  }
  if (fault === 'order' && parsed.ok && 'truncated' in parsed && 'warnings' in parsed) {
    const rebuilt: Record<string, unknown> = {}
    for (const key of Object.keys(parsed)) {
      if (key === 'truncated') {
        rebuilt.warnings = parsed.warnings
        rebuilt.truncated = parsed.truncated
      } else if (key !== 'warnings') {
        rebuilt[key] = parsed[key]
      }
    }
    return JSON.stringify(rebuilt)
  }
  if (fault === 'cancel' && typeof parsed.jobId === 'string' && typeof parsed.format === 'string') {
    // Every answer becomes a machine-dependent refusal.
    return JSON.stringify({
      protocol: parsed.protocol,
      jobId: parsed.jobId,
      ok: false,
      format: parsed.format,
      code: 'CANCELLED'
    })
  }
  return frame
}

/** Ends the process; the `stdout` fault writes bytes without a newline before exit code 2. */
function exitWith(code: number, fault: Fault | undefined, answered: boolean): never {
  if (fault === 'stdout' && code === 2 && !answered) fs.writeSync(1, Buffer.alloc(23, 0x78))
  process.exit(code)
}

export async function helperMain(argv: string[]): Promise<number> {
  const faultIndex = argv.indexOf('--fault')
  const fault = faultIndex >= 0 ? (argv[faultIndex + 1] as Fault) : undefined
  if (fault && !FAULTS.includes(fault)) {
    process.stderr.write(`unknown fault ${fault}; one of ${FAULTS.join(', ')}\n`)
    process.exit(64)
  }
  const read = lineReader(process.stdin)
  const frame = await read()
  if (frame === null) exitWith(2, fault, false)
  const digest = createHash('sha256').update(frame).digest()
  // "one in ten" / "one in fifty" decided from the frame, so each process decides the same way.
  // stdin is still open here, so the process has to be ended explicitly.
  if (fault === 'exit' && digest[0] % 10 === 0) process.exit(2)
  if (fault === 'hang' && digest[0] % 50 === 0) {
    return new Promise<number>(() => {
      setInterval(() => {}, 1000)
    })
  }
  return new Promise<number>(() => {
    const port = new EventEmitter() as EventEmitter & DocumentWorkerPort
    let answered = false
    port.on('message', (event: { data: unknown }) => {
      // Registered before the worker's own listener, so the tail fault wins the race to exit.
      if (fault === 'tail' && answered && event.data === 'ACK') process.exit(3)
    })
    port.postMessage = (message) => {
      if (answered) return
      answered = true
      process.stdout.write(`${fault ? applyFault(fault, message) : message}\n`)
      // The receipt line from stdin goes to the worker unchanged; end of input without one is fatal.
      void read().then((receipt) => {
        if (receipt === null) process.exit(2)
        else port.emit('message', { data: receipt.toString('utf8') })
      })
    }
    runDocumentWorker(
      port,
      (code) => exitWith(code, fault, answered),
      async () => {
        throw new Error('the pdf runtime is not part of the differential run')
      }
    )
    port.emit('message', { data: frame.toString('utf8') })
    // Ends through process.exit (worker exit or tail fault); stdin may still be open, so this
    // promise never settles on its own.
    return new Promise<number>(() => {})
  })
}
