// The old implementation, in this process: runDocumentWorker with a fake port, exactly as the
// corpus builder does. One frame in, either one frame out (then ACK, then exit 0) or exit 2.
import { EventEmitter } from 'node:events'
import {
  runDocumentWorker,
  type DocumentWorkerPort
} from '../../../../app/src/main/agentLocalFiles/documents/documentWorkerRuntime'
import type { OldResult } from './types'

export type OldAnswer =
  | { kind: 'response'; bytes: Buffer; durationMs: number; exitCode: number | null }
  | { kind: 'exit'; code: number; durationMs: number }
  | { kind: 'timeout'; durationMs: number }

const TIMEOUT_MS = 8000
const EXIT_GRACE_MS = 2000

export function oldAnswer(frame: Buffer): Promise<OldAnswer> {
  return new Promise((resolve) => {
    const started = Date.now()
    const port = new EventEmitter() as EventEmitter & DocumentWorkerPort
    let settled = false
    let response: Buffer | null = null
    let exitCode: number | null = null
    let exitTimer: NodeJS.Timeout | undefined
    const finish = (result: OldAnswer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(exitTimer)
      resolve(result)
    }
    const timer = setTimeout(
      () => finish({ kind: 'timeout', durationMs: Date.now() - started }),
      TIMEOUT_MS
    )
    const onExit = (code: number): void => {
      exitCode = code
      if (response === null) {
        finish({ kind: 'exit', code, durationMs: Date.now() - started })
        return
      }
      finish({
        kind: 'response',
        bytes: response,
        durationMs: Date.now() - started,
        exitCode: code
      })
    }
    port.postMessage = (message) => {
      if (response !== null) return
      response = Buffer.from(message, 'utf8')
      // The worker now waits for the receipt; answer it and wait for its exit 0.
      setImmediate(() => {
        if (settled) return
        port.emit('message', { data: 'ACK' })
        exitTimer = setTimeout(
          () =>
            finish({
              kind: 'response',
              bytes: response as Buffer,
              durationMs: Date.now() - started,
              exitCode: null
            }),
          EXIT_GRACE_MS
        )
      })
    }
    runDocumentWorker(port, onExit, async () => {
      throw new Error('the pdf runtime is not part of the differential run')
    })
    port.emit('message', { data: frame.toString('utf8') })
  })
}
