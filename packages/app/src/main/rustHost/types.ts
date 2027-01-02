/**
 * The contract between the services that can use the resident Rust process (packages/magicpot-host)
 * and the bridge to it. No IPC method exposes any of this; the renderer never talks to the process.
 */

export const RUST_HOST_PROTOCOL = 'magicpot-host/v1'
/** Largest JSON body of one frame in either direction. */
export const RUST_HOST_FRAME_BYTES = 64 * 1024 * 1024

export type RustHostEngine = 'ts' | 'shadow' | 'rust'
/** One switch each; also the keys of the `rust_host_config` configuration field. */
export type RustHostServiceName = 'target_scheme' | 'custom_skill' | 'qapp' | 'figplugin'

export type RustHostIoErrorDetail = Readonly<{
  kind: 'io'
  /** Node's name of the error, such as ENOENT. */
  code: string
  syscall: string
  path: string
  dest?: string
}>

export type RustHostThrownErrorDetail = Readonly<{
  kind: 'thrown'
  message: string
  /** The class the caller tells it by, such as SafeZipError; a plain Error when not given. */
  name?: string
  code?: string
  errno?: number
}>

export type RustHostErrorDetail =
  | RustHostIoErrorDetail
  | Readonly<{ kind: 'message'; message: string }>
  /** Like `message`, for an error that has more to it than its text. */
  | RustHostThrownErrorDetail
  /** Nothing on disk was touched; the TypeScript implementation has to do it. */
  | Readonly<{ kind: 'unsupported'; message: string }>
  | Readonly<{ kind: 'too-large' }>
  | Readonly<{ kind: 'bad-request'; message: string }>

export type RustHostUnavailableReason =
  /** The program is missing or does not match its manifest. */
  | 'not-found'
  | 'not-started'
  /**
   * The process was started but had not said hello within RUST_HOST_START_WAIT_MS: the request
   * was not sent and nothing was done. The process goes on starting; not a fault of the host.
   */
  | 'starting'
  /** Too many faults in a row: not used for the rest of this run. */
  | 'disabled'
  | 'closing'
  | 'request-too-large'

/** The request never left this process, so nothing can have happened on disk. */
export class RustHostUnavailableError extends Error {
  constructor(readonly reason: RustHostUnavailableReason) {
    super(`The Rust host is not available: ${reason}`)
    this.name = 'RustHostUnavailableError'
  }
}

/**
 * The request was sent and the process ended without an answer: the work may be undone, half done
 * or done. Thrown only after the process is really gone, so nothing is still writing.
 */
export class RustHostLostError extends Error {
  constructor() {
    super('The Rust host ended before it answered.')
    this.name = 'RustHostLostError'
  }
}

/** The process answered with an error. */
export class RustHostMethodError extends Error {
  constructor(readonly detail: RustHostErrorDetail) {
    super(`The Rust host answered with an error: ${detail.kind}`)
    this.name = 'RustHostMethodError'
  }
}

export interface RustHostClient {
  /**
   * Resolves with the value of the `done` frame, after every part was handed to `onPart` in order.
   * Rejects with one of the three errors above, and with nothing else.
   */
  call(
    method: string,
    params: Readonly<Record<string, unknown>>,
    onPart?: (value: unknown) => void
  ): Promise<unknown>
}

export type RustHostServiceCall<T> = Readonly<{
  service: RustHostServiceName
  /** For the log only, such as `list`. */
  method: string
  /** Whether `shadow` may run both: only for calls that do not change anything of the user's. */
  readOnly: boolean
  /** The whole call done by the TypeScript implementation. */
  legacy: () => Promise<T>
  rust: (client: RustHostClient) => Promise<T>
  /** What to do when the process was lost after a request was sent; `legacy` when not given. */
  afterLoss?: () => Promise<T>
  /**
   * Keys of the result whose value is the clock at the time of the call, such as a duration: under
   * `shadow` the two runs are bound to differ there, so what stands under them is not compared.
   */
  clockKeys?: readonly string[]
}>
