/**
 * A reference host as a program: the frame protocol of packages/magicpot-host on stdin/stdout,
 * answered by any `{ call(method, params, onPart) }` the suite hands in (for the stores, the old
 * TypeScript classes in stores/referenceHost.ts). With `--program reference` the differential
 * fuzzer runs this program instead of the Rust program; it must give zero mismatches, which
 * proves the fuzzer itself. The two roots of the tree come from the environment
 * (MAGICPOT_REFERENCE_FILE / MAGICPOT_REFERENCE_DATA), and MAGICPOT_REFERENCE_FAULT names a
 * deliberate defect the fuzzer has to catch (see FAULTS).
 */
import { RustHostMethodError, RUST_HOST_FRAME_BYTES } from '../../app/src/main/rustHost/types'

export const FAULTS = [
  'no-delete',
  'reverse-order',
  'short-byte',
  'wrong-code',
  'drop-part'
] as const
export type Fault = (typeof FAULTS)[number]

/** What a suite's reference answers: the shape of the client the stores use. */
export type HostHandler = {
  call(
    method: string,
    params: Readonly<Record<string, unknown>>,
    onPart?: (value: unknown) => void
  ): Promise<unknown>
}

const MAX_BYTES = RUST_HOST_FRAME_BYTES

function write(value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(body.length, 0)
  process.stdout.write(Buffer.concat([header, body]))
}

/**
 * One defect in the answers, each of which the fuzzer must report as a difference. `no-delete`
 * answers every deleting method as done without doing it; the others alter texts, orders, codes
 * or parts of what the handler answers.
 */
export function withFault(host: HostHandler, fault: Fault | undefined): HostHandler {
  if (!fault) return host
  const shorten = (text: unknown): unknown =>
    typeof text === 'string' && text.length > 0 ? text.slice(0, -1) : text
  const corrupt = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return value
    const copy = { ...(value as Record<string, unknown>) }
    if (fault === 'short-byte') {
      for (const key of ['text', 'cfg', 'workflow', 'manifest']) {
        if (key in copy) copy[key] = shorten(copy[key])
      }
      if (copy.kind === 'app') {
        copy.cfg = shorten(copy.cfg)
        copy.workflow = shorten(copy.workflow)
      }
      if (typeof copy.categories === 'string') copy.categories = shorten(copy.categories)
    }
    // The detail of a thrown method error is the io detail itself; a part carries its error inside.
    if (fault === 'wrong-code' && copy.kind === 'io') copy.code = 'EPERM'
    if (copy.error && typeof copy.error === 'object') {
      const error = { ...(copy.error as Record<string, unknown>) }
      if (error.kind === 'io' && fault === 'wrong-code') error.code = 'EPERM'
      copy.error = error
    }
    return copy
  }
  return new Proxy(host, {
    get(target, property, receiver) {
      if (property !== 'call') return Reflect.get(target, property, receiver)
      return async (
        method: string,
        params: Readonly<Record<string, unknown>>,
        onPart?: (value: unknown) => void
      ) => {
        if (fault === 'no-delete' && /\.(delete|deleteFile)$/.test(method)) return {}
        const buffered: unknown[] = []
        const collecting = fault === 'reverse-order' || fault === 'drop-part'
        let first = true
        const part = (value: unknown): void => {
          const fixed = corrupt(value)
          if (fault === 'drop-part' && first && (fixed as { kind?: string })?.kind === 'app') {
            first = false
            return
          }
          first = false
          if (collecting) buffered.push(fixed)
          else onPart?.(fixed)
        }
        try {
          const done = await target.call(method, params, part)
          if (collecting) {
            const ordered = fault === 'reverse-order' ? buffered.reverse() : buffered
            for (const item of ordered) onPart?.(item)
          }
          return corrupt(done)
        } catch (error) {
          if (error instanceof RustHostMethodError)
            throw new RustHostMethodError(corrupt(error.detail) as never)
          throw error
        }
      }
    }
  })
}

/** Reads frames until stdin ends; `methods` is what the hello says the program has. */
export async function serve(handler: HostHandler, methods: readonly string[]): Promise<void> {
  const host = withFault(handler, process.env.MAGICPOT_REFERENCE_FAULT as Fault | undefined)
  write({ t: 'hello', protocol: 'magicpot-host/v1', version: 'reference', methods })
  let pending = Buffer.alloc(0)
  let wake: (() => void) | undefined
  const wait = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wake = resolve
    })
  process.stdin.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk])
    wake?.()
  })
  process.stdin.on('end', () => {
    wake?.()
  })
  for (;;) {
    if (pending.length < 4) {
      if (process.stdin.readableEnded) process.exit(0)
      await wait()
      continue
    }
    const length = pending.readUInt32LE(0)
    if (length < 1 || length > MAX_BYTES) process.exit(2)
    if (pending.length < 4 + length) {
      if (process.stdin.readableEnded) process.exit(2)
      await wait()
      continue
    }
    const body = pending.subarray(4, 4 + length)
    pending = pending.subarray(4 + length)
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(body.toString('utf8')) as Record<string, unknown>
    } catch {
      process.exit(2)
    }
    if (frame.t === 'ping') {
      write({ t: 'pong', id: frame.id })
      continue
    }
    if (frame.t !== 'req' || typeof frame.id !== 'number' || typeof frame.method !== 'string') {
      process.exit(2)
    }
    const id = frame.id
    try {
      const value = await host.call(
        frame.method,
        (frame.params ?? {}) as Record<string, unknown>,
        (part) => write({ t: 'part', id, value: part })
      )
      write({ t: 'done', id, value })
    } catch (error) {
      if (error instanceof RustHostMethodError) write({ t: 'error', id, error: error.detail })
      else {
        write({
          t: 'error',
          id,
          error: { kind: 'message', message: String((error as Error)?.message ?? error) }
        })
      }
    }
  }
}
