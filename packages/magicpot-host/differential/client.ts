/**
 * The program under test behind the frame protocol of packages/magicpot-host: 4 bytes little
 * endian length, then UTF-8 JSON. A request whose process ends before it answers is lost
 * (rejected after the process really closed, like the application's bridge); the next request
 * starts a new process. `kill()` ends the process at once for the --kill mode; with
 * `loseAnswers` decides per answer whether the process is killed once the answer has arrived,
 * the answer being reported as lost all the same (the --lose-answers mode: the work was done, the
 * application never heard).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import {
  RUST_HOST_FRAME_BYTES,
  RUST_HOST_PROTOCOL,
  RustHostLostError,
  RustHostMethodError,
  RustHostUnavailableError,
  type RustHostClient,
  type RustHostErrorDetail
} from '../../app/src/main/rustHost/types'

export type ProgramOptions = Readonly<{
  program: string
  args?: readonly string[]
  /** The environment of a process started for the tree under `root`. */
  envFor?: (root: string) => Record<string, string>
}>

type Pending = {
  onPart?: (value: unknown) => void
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  settled: boolean
}

export class ProtocolViolation extends Error {}

export const encodeFrame = (value: unknown): Buffer => {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(body.length, 0)
  return Buffer.concat([header, body])
}

/** One running program with the requests waiting for it. */
class Process {
  readonly hello: Promise<void>
  readonly exited: Promise<void>
  private confirmHello!: () => void
  private failHello!: (error: Error) => void
  private confirmExit!: () => void
  private pendingBytes = Buffer.alloc(0)
  private readonly waiting = new Map<number, Pending>()
  closed = false
  stderr = ''

  constructor(
    readonly child: ChildProcess,
    private readonly onGone: () => void
  ) {
    this.hello = new Promise<void>((resolve, reject) => {
      this.confirmHello = resolve
      this.failHello = reject
    })
    this.exited = new Promise<void>((resolve) => {
      this.confirmExit = resolve
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-64 * 1024)
    })
    child.on('error', (error) => this.failHello(error))
    child.stdin?.on('error', () => undefined)
    child.stdout?.on('data', (chunk: Buffer) => this.receive(chunk))
    child.stdout?.on('error', () => undefined)
    child.on('close', (code, signal) => this.gone(code, signal))
    const timer = setTimeout(() => {
      this.failHello(new Error('no hello within 60 s'))
      child.kill()
    }, 60_000)
    // The timer follows the hello either way; a hello that never comes is reported to the caller
    // waiting for it, not as an unhandled rejection.
    this.hello.finally(() => clearTimeout(timer)).catch(() => undefined)
  }

  private receive(chunk: Buffer): void {
    this.pendingBytes = Buffer.concat([this.pendingBytes, chunk])
    while (!this.closed) {
      if (this.pendingBytes.length < 4) return
      const length = this.pendingBytes.readUInt32LE(0)
      if (length < 1 || length > RUST_HOST_FRAME_BYTES) {
        this.violate(`frame of ${length} bytes`)
        return
      }
      if (this.pendingBytes.length < 4 + length) return
      const body = this.pendingBytes.subarray(4, 4 + length)
      this.pendingBytes = this.pendingBytes.subarray(4 + length)
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(body.toString('utf8')) as Record<string, unknown>
      } catch {
        this.violate('frame is not JSON')
        return
      }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
        this.violate('frame is not an object')
        return
      }
      this.deliver(frame)
    }
  }

  private deliver(frame: Record<string, unknown>): void {
    const type = frame.t
    if (type === 'hello') {
      if (frame.protocol !== RUST_HOST_PROTOCOL) this.violate(`protocol ${String(frame.protocol)}`)
      else this.confirmHello()
      return
    }
    if (type === 'pong') return
    if (type !== 'part' && type !== 'done' && type !== 'error') {
      this.violate(`frame type ${String(type)}`)
      return
    }
    const id = frame.id
    const pending = typeof id === 'number' ? this.waiting.get(id) : undefined
    if (!pending) {
      this.violate(`answer for unknown request ${String(id)}`)
      return
    }
    if (type === 'part') {
      if (pending.settled) {
        this.violate('part after the answer')
        return
      }
      pending.onPart?.(frame.value)
      return
    }
    if (pending.settled) {
      this.violate('second answer for one request')
      return
    }
    pending.settled = true
    this.waiting.delete(id as number)
    if (type === 'done') pending.resolve(frame.value)
    else pending.reject(new RustHostMethodError(frame.error as RustHostErrorDetail))
  }

  private violate(reason: string): void {
    this.child.kill()
    this.failHello(new Error(reason))
    this.abandon(new ProtocolViolation(reason))
  }

  private gone(code: number | null, signal: string | null): void {
    if (this.closed) return
    this.closed = true
    this.failHello(new Error(`program ended before its hello (code ${code}, signal ${signal})`))
    this.abandon(new RustHostLostError())
    this.confirmExit()
    this.onGone()
  }

  private abandon(error: Error): void {
    for (const [id, pending] of this.waiting) {
      pending.settled = true
      pending.reject(error)
      this.waiting.delete(id)
    }
  }

  send(id: number, frame: Buffer, onPart?: (value: unknown) => void): Promise<unknown> {
    const answer = new Promise<unknown>((resolve, reject) => {
      this.waiting.set(id, { onPart, resolve, reject, settled: false })
    })
    this.child.stdin?.write(frame)
    return answer
  }

  /** Lets the program end on EOF; kills it when it does not leave in time. */
  async shutdown(): Promise<void> {
    if (this.closed) return
    this.child.stdin?.end()
    const timer = setTimeout(() => this.child.kill(), 7_000)
    await this.exited
    clearTimeout(timer)
  }
}

export class FrameClient {
  private current: Process | undefined
  private sequence = 0
  /** Every request frame sent, in order; a rolling hash of these proves a run is reproducible. */
  readonly sentFrames: Buffer[] = []
  /** What the program answered, in order: 'done' or the error kind. */
  readonly answers: Array<{ method: string; outcome: string; note?: string }> = []
  /** Set before a call to have the process killed this many ms after the frame was written. */
  killAfterSend: number | undefined
  /** Decides per answered request whether it ends its process and is reported as lost. */
  loseAnswers: () => boolean = () => false
  /** A request no answer comes for ends the program, so a run cannot hang. */
  readonly requestTimeoutMs = Number(process.env.MAGICPOT_DIFFERENTIAL_REQUEST_TIMEOUT_MS) || 60_000
  private kills = 0
  readonly endCodes: Array<number | null> = []
  private root = ''

  constructor(readonly options: ProgramOptions) {}

  /** The client the stores use; the program is started for the tree under `root`. */
  client(root: string): RustHostClient {
    this.root = root
    return { call: (method, params, onPart) => this.call(method, params, onPart) }
  }

  kill(): void {
    this.kills += 1
    this.current?.child.kill()
  }

  get killsRequested(): number {
    return this.kills
  }

  private async process(): Promise<Process> {
    if (this.current && !this.current.closed) return this.current
    const { program, args = [], envFor } = this.options
    const child = spawn(program, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      env: envFor ? envFor(this.root) : process.env
    })
    const started = new Process(child, () => {
      if (this.current === started) this.endCodes.push(child.exitCode)
    })
    this.current = started
    try {
      await started.hello
    } catch (error) {
      if (error instanceof ProtocolViolation) throw new RustHostLostError()
      throw new RustHostUnavailableError('not-started')
    }
    return started
  }

  async call(
    method: string,
    params: Readonly<Record<string, unknown>>,
    onPart?: (value: unknown) => void
  ): Promise<unknown> {
    const running = await this.process()
    this.sequence += 1
    const id = this.sequence
    const frame = encodeFrame({ t: 'req', id, method, params })
    this.sentFrames.push(frame)
    if (frame.length > RUST_HOST_FRAME_BYTES) {
      throw new RustHostUnavailableError('request-too-large')
    }
    const answer = running.send(id, frame, onPart)
    const timer = setTimeout(() => {
      process.stderr.write(`no answer to ${method} within ${this.requestTimeoutMs} ms; killed
`)
      this.kill()
    }, this.requestTimeoutMs)
    let outcome: string
    let result: () => unknown
    try {
      const value = await answer
      outcome = 'done'
      result = () => value
    } catch (error) {
      if (error instanceof ProtocolViolation) {
        this.answers.push({ method, outcome: 'lost' })
        throw new RustHostLostError()
      }
      if (error instanceof RustHostMethodError) {
        const detail = error.detail as { kind: string; message?: string }
        outcome = `error:${detail.kind}`
        result = () => {
          throw error
        }
      } else {
        this.answers.push({
          method,
          outcome:
            error instanceof RustHostUnavailableError
              ? `unavailable:${error.reason}`
              : error instanceof RustHostLostError
                ? 'lost'
                : 'failed'
        })
        throw error
      }
    } finally {
      clearTimeout(timer)
    }
    if (method !== 'ping' && this.loseAnswers()) {
      // The answer is in; the application is not to know. The process is ended and its closing
      // awaited, as the bridge does, so the recovery does not write alongside it.
      this.kills += 1
      running.child.kill()
      await running.exited
      this.answers.push({ method, outcome: `lost-answer:${outcome}` })
      throw new RustHostLostError()
    }
    this.answers.push({ method, outcome })
    return result()
  }

  /** Ends the program, if any, and waits for it. */
  async finish(): Promise<void> {
    const running = this.current
    if (!running) return
    await running.shutdown()
    this.current = undefined
  }

  lastStderr(): string {
    return this.current?.stderr ?? ''
  }
}
