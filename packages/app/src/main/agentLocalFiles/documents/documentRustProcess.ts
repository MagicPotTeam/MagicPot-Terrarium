import { spawn } from 'node:child_process'
import path from 'node:path'
import {
  createDocumentProcessSupervisor,
  DOCUMENT_PROCESS_RECEIPT_ACK,
  type DocumentProcessOutcome,
  type DocumentProcessSupervisor,
  type DocumentProcessTransportEvents
} from './documentProcessSupervisor'
import type { DocumentTextRequest } from './documentSchema'
import {
  DOCUMENT_RESULT_FRAME_BYTES,
  parseDocumentTextResultFrame,
  serializeDocumentTextRequest
} from './documentWorkerWire'
import { documentUtilityEnvironment } from './documentUtilityProcess'
import {
  isPackagedElectronApp,
  resolveWindowsCommandJobHelper
} from '../../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'

/** Fixed helper name, as scripts/build-magicpot-document-text.mjs publishes it. */
export const DOCUMENT_TEXT_HELPER_NAME =
  process.platform === 'win32' ? 'magicpot-document-text.exe' : 'magicpot-document-text'
const HELPER_DIRECTORY = 'magicpot-document-text'

/** One finished helper attempt: whether the helper process came up, and what the supervisor settled on. */
export type DocumentRustAttempt = Readonly<{
  started: boolean
  outcome: DocumentProcessOutcome
}>

export type DocumentRustChild = {
  kill(): boolean
  stdin: NodeJS.WritableStream
  stdout: NodeJS.ReadableStream | null
  on(event: 'spawn', listener: () => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown
  removeListener(event: 'spawn', listener: () => void): unknown
  removeListener(event: 'error', listener: (error: Error) => void): unknown
  removeListener(
    event: 'close',
    listener: (code: number | null, signal: string | null) => void
  ): unknown
}

export type DocumentRustSpawnOptions = Readonly<{
  env: Record<string, string>
  stdio: ['pipe', 'pipe', 'ignore']
  windowsHide: true
  cwd: string
  shell: false
}>

export type DocumentRustSpawn = (
  program: string,
  args: readonly string[],
  options: DocumentRustSpawnOptions
) => DocumentRustChild

/** Trusted main-owned test dependencies only. No IPC method exposes these options. */
export type DocumentRustOptions = {
  /** Fixed candidates of the verified helper; the default never depends on an environment variable. */
  candidates?: () => readonly string[]
  isPackaged?: () => boolean
  spawn?: DocumentRustSpawn
  /** Observes each settled attempt. Carries lifecycle facts and the outcome, never document data. */
  report?: (attempt: DocumentRustAttempt) => void
}

/**
 * The installed helper next to the executable, and in a development checkout the one built into
 * the repository. A packaged app never looks in its start directory (see windowsJobObjectConfinement).
 */
export function documentTextHelperCandidates(packaged: boolean): string[] {
  return [
    path.join(path.dirname(process.execPath), 'bin', HELPER_DIRECTORY, DOCUMENT_TEXT_HELPER_NAME),
    ...(packaged
      ? []
      : [
          path.join(
            process.cwd(),
            'packages',
            'runtime-assets',
            'resources',
            'bin',
            HELPER_DIRECTORY,
            DOCUMENT_TEXT_HELPER_NAME
          )
        ])
  ]
}

const defaultSpawn: DocumentRustSpawn = (program, args, options) =>
  spawn(program, args, options) as unknown as DocumentRustChild

/**
 * The Rust helper behind the unchanged process supervisor. Only the carrier differs from the
 * utility process: the request frame and the ACK go to stdin with one line feed each, and the
 * first line of stdout is the result frame. The result passes the same codec, so a frame that is
 * not byte for byte canonical is EXECUTION_FAILED, exactly as today. The Promise settles only
 * after the helper really exited.
 */
export function createDocumentRustExtractor(options: DocumentRustOptions = {}) {
  const spawnProcess = options.spawn ?? defaultSpawn
  const packaged = options.isPackaged ?? isPackagedElectronApp
  const candidates = options.candidates ?? (() => documentTextHelperCandidates(packaged()))
  let disposed = false
  let active: { supervisor: DocumentProcessSupervisor } | null = null

  const extract = async (
    request: DocumentTextRequest,
    signal: AbortSignal
  ): Promise<DocumentProcessOutcome> => {
    if (disposed) return { ok: false, code: 'EXECUTION_FAILED' }
    if (active) return { ok: false, code: 'LIMIT' }
    let events: DocumentProcessTransportEvents | undefined
    let child: DocumentRustChild | undefined
    let started = false
    let exited = false
    let killRequested = false
    let frameDelivered = false
    let pending = ''
    let confirmExit!: () => void
    const nativeExit = new Promise<void>((resolve) => {
      confirmExit = resolve
    })
    // Frames sent before the native spawn event are flushed exactly once when it occurs.
    const queue: string[] = []
    const identity = {
      kill: (): boolean => {
        killRequested = true
        return child?.kill() ?? false
      }
    }
    const write = (frame: string): void => {
      if (!child || exited || killRequested || !child.stdin.writable)
        throw new Error('Document transport unavailable')
      // Both the request and the receipt are one line each; a CR is never added.
      child.stdin.write(`${frame}\n`)
    }
    const onSpawn = (): void => {
      started = true
      if (killRequested) {
        // A cancel before native spawn may have returned false. Retry only the kill,
        // never mint an exit and never send a request after cancellation.
        void identity.kill()
        return
      }
      for (const frame of queue.splice(0)) {
        try {
          write(frame)
        } catch {
          events?.error(identity, undefined)
        }
      }
    }
    const onData = (chunk: string): void => {
      // Anything after the first frame is a second frame to the supervisor, which rejects it.
      if (frameDelivered) {
        events?.data(identity, chunk)
        return
      }
      const newline = chunk.indexOf('\n')
      if (newline === -1) {
        pending += chunk
        // A helper that never ends its line is cut off at the wire budget instead of buffered.
        if (pending.length > DOCUMENT_RESULT_FRAME_BYTES) {
          frameDelivered = true
          events?.data(identity, pending)
          pending = ''
        }
        return
      }
      const frame = pending + chunk.slice(0, newline)
      pending = ''
      frameDelivered = true
      events?.data(identity, frame)
      if (newline + 1 < chunk.length) events?.data(identity, chunk.slice(newline + 1))
    }
    const onError = (): void => {
      events?.error(identity, undefined)
      // No native spawn was confirmed: no process exists that could exit later.
      if (!started) onExit(null, null)
    }
    const onExit = (code: number | null, signal: string | null): void => {
      if (exited) return
      exited = true
      events?.exit(identity, code, signal)
      confirmExit()
    }
    const supervisor = createDocumentProcessSupervisor({
      transport: {
        subscribe: (listener) => {
          events = listener
          return () => {
            events = undefined
          }
        },
        send: (frame) => {
          if (!child || exited || killRequested) throw new Error('Document transport unavailable')
          if (!started) queue.push(frame)
          else write(frame)
        }
      },
      codec: {
        serialize: serializeDocumentTextRequest,
        decode: (frame, job, format) => {
          const parsed = parseDocumentTextResultFrame(frame, job, format)
          if (!parsed.ok) throw new Error('Document result unavailable')
          return parsed.result
        }
      },
      start: ({ signal: localSignal }) => {
        if (localSignal.aborted) throw new Error('Document text helper unavailable')
        // Verified before every start: a regular file at a fixed place with a matching SHA-256 manifest.
        const program = resolveWindowsCommandJobHelper(candidates())
        if (!program || localSignal.aborted) throw new Error('Document text helper unavailable')
        child = spawnProcess(program, [], {
          env: documentUtilityEnvironment(),
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
          cwd: path.dirname(program),
          shell: false
        })
        child.on('spawn', onSpawn)
        child.on('error', onError)
        // 'close' follows 'exit' once stdout is drained, so a frame is never lost behind the exit.
        child.on('close', onExit)
        // A helper that exits before reading a write breaks the pipe; the exit decides the outcome.
        child.stdin.on('error', () => {})
        const stdout = child.stdout
        if (!stdout) {
          void identity.kill()
          throw new Error('Document transport unavailable')
        }
        stdout.setEncoding('utf8')
        stdout.on('data', onData)
        // Return identity synchronously so supervisor owns pre-spawn cancellation.
        return identity
      }
    })
    active = { supervisor }
    try {
      const outcome = await supervisor.run(request, signal)
      if (child && !exited) await nativeExit
      try {
        options.report?.({ started, outcome })
      } catch {
        // An observer cannot change the outcome of an extraction.
      }
      return outcome
    } finally {
      if (child && exited) {
        child.removeListener('spawn', onSpawn)
        child.removeListener('error', onError)
        child.removeListener('close', onExit)
      }
      supervisor.dispose()
      active = null
    }
  }
  return {
    extract,
    dispose: (): void => {
      disposed = true
      active?.supervisor.dispose()
    }
  }
}
