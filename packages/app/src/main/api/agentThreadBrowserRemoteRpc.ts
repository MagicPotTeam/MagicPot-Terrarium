/**
 * B6b-3 segment 1: MAIN-side RPC call layer over the browser child PipeServer.
 * Pure transport/validation wrapper; no Electron or child imports.
 */
import { DriverDisconnectedError, type DriverError } from './agentThreadBrowserErrors'
import {
  backstopTimeoutMs,
  BROWSER_RPC_MAX_MESSAGE_BYTES,
  BROWSER_RPC_METHOD_LIMITS,
  isReservedMethod,
  mapPipeError,
  parseRpcEvent,
  parseRpcResult,
  RpcProtocolError,
  type BrowserRpcEvent,
  type BrowserRpcMethod,
  type BrowserRpcParams,
  type BrowserRpcResult
} from './agentThreadBrowserRpc'
import { PipeRpcError } from './agentThreadBrowserPipeCodec'
import {
  BROWSER_PIPE_MAX_NOTIFICATION_QUEUE_BYTES,
  BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT,
  type BrowserPipeNotification,
  type BrowserPipeRequestOptions,
  type BrowserPipeResponse,
  type BrowserPipeServerOptions,
  type BrowserPipeServerState
} from './agentThreadBrowserPipeServer'

export type RemoteRpcServer = Readonly<{
  request(
    method: string,
    params?: unknown,
    options?: BrowserPipeRequestOptions
  ): Promise<BrowserPipeResponse>
  onNotification(listener: (notification: BrowserPipeNotification) => void): () => void
  onTerminated(listener: (failure: PipeRpcError) => void): () => void
  close(): void
  readonly state: BrowserPipeServerState
}>

export type RemoteRpcDeadCause = 'disconnected' | 'protocol' | 'overflow'

export type RemoteRpcLogger = Readonly<{
  debug(message: string, ...rest: unknown[]): void
  warning(message: string, ...rest: unknown[]): void
}>

export type RemoteRpcHooks = Readonly<{
  onEvent(event: BrowserRpcEvent): void
  onDead(cause: RemoteRpcDeadCause): void
  logger: RemoteRpcLogger
}>

export type RemoteRpcCallOptions = Readonly<{
  timeoutS?: number
  signal?: AbortSignal
  body?: Uint8Array
}>

export type RemoteRpcCallResult<M extends BrowserRpcMethod> = Readonly<{
  value: BrowserRpcResult[M]
  body: Buffer
}>

export type RemoteRpc = Readonly<{
  call<M extends BrowserRpcMethod>(
    method: M,
    params: BrowserRpcParams[M],
    options?: RemoteRpcCallOptions
  ): Promise<RemoteRpcCallResult<M>>
  beginClosing(): void
  failProtocol(): DriverDisconnectedError
}>

const REMOTE_MAX_OUTBOUND_QUEUE_BYTES = 2 * BROWSER_RPC_MAX_MESSAGE_BYTES + 16 * 1024 * 1024
const REMOTE_MAX_NOTIFICATION_BYTES = 8 * 1024 * 1024
const REMOTE_MAX_NOTIFICATION_QUEUE = 4096
const REMOTE_MAX_RESERVED_IN_FLIGHT = 8

/** Fixed MAIN-side PipeServer limits from the B6b-3 design (§3). */
export const remotePipeServerOptions = (
  pipeName: string,
  nonce: string,
  handshakeTimeoutMs: number
): BrowserPipeServerOptions => ({
  pipeName,
  nonce,
  handshakeTimeoutMs,
  maxMessageBytes: BROWSER_RPC_MAX_MESSAGE_BYTES,
  maxOutboundQueueBytes: REMOTE_MAX_OUTBOUND_QUEUE_BYTES,
  maxNotificationBytes: REMOTE_MAX_NOTIFICATION_BYTES,
  maxNotificationQueue: REMOTE_MAX_NOTIFICATION_QUEUE,
  maxNotificationQueueBytes: BROWSER_PIPE_MAX_NOTIFICATION_QUEUE_BYTES,
  methodLimits: BROWSER_RPC_METHOD_LIMITS,
  maxReservedInFlight: REMOTE_MAX_RESERVED_IN_FLIGHT
})

const isServerDead = (server: RemoteRpcServer): boolean =>
  server.state === 'dead' || server.state === 'closed'

export const createRemoteRpc = (server: RemoteRpcServer, hooks: RemoteRpcHooks): RemoteRpc => {
  let dead = false
  let closing = false
  const { logger } = hooks

  const log = (message: string, error: unknown): void => {
    try {
      logger.warning(message, error)
    } catch {
      /* logger failures must not affect transport state */
    }
  }

  const markDead = (cause: RemoteRpcDeadCause): void => {
    if (dead) return
    dead = true
    try {
      server.close()
    } catch (error) {
      log('browser pipe close failed', error)
    }
    if (closing) return
    try {
      hooks.onDead(cause)
    } catch (error) {
      log('browser onDead handler failed', error)
    }
  }

  const failClosed = (cause: RemoteRpcDeadCause): void => {
    markDead(cause)
  }

  const handleNotification = (notification: BrowserPipeNotification): void => {
    if (dead) return
    if (notification.event === BROWSER_PIPE_NOTIFICATION_OVERFLOW_EVENT) {
      failClosed('overflow')
      return
    }
    if (notification.body !== null && notification.body.length > 0) {
      failClosed('protocol')
      return
    }
    let event: BrowserRpcEvent
    try {
      event = parseRpcEvent(notification.event, notification.params)
    } catch (error) {
      log('browser RPC event rejected', error)
      failClosed('protocol')
      return
    }
    try {
      hooks.onEvent(event)
    } catch (error) {
      log('browser RPC event handler failed', error)
    }
  }

  server.onNotification(handleNotification)
  server.onTerminated((failure) => {
    if (dead) return
    if (closing) {
      dead = true
      return
    }
    log('browser pipe terminated', failure)
    failClosed('disconnected')
  })

  const call = async <M extends BrowserRpcMethod>(
    method: M,
    params: BrowserRpcParams[M],
    options: RemoteRpcCallOptions = {}
  ): Promise<RemoteRpcCallResult<M>> => {
    if (dead || isServerDead(server)) {
      throw new DriverDisconnectedError('the browser closed unexpectedly')
    }
    const signal = options.signal
    const aborted = signal !== undefined && signal.aborted
    const requestParams = aborted ? { ...params, aborted: true } : params
    const timeoutMs = backstopTimeoutMs(method, options.timeoutS)
    const requestOptions: BrowserPipeRequestOptions = {
      timeoutMs,
      reserved: isReservedMethod(method),
      ...(signal !== undefined && !aborted ? { signal } : {}),
      ...(options.body === undefined ? {} : { body: options.body })
    }

    let response: BrowserPipeResponse
    try {
      response = await server.request(method, requestParams, requestOptions)
    } catch (error) {
      if (!(error instanceof PipeRpcError)) throw error
      let mapped: DriverError
      try {
        mapped = mapPipeError(error.code)
      } catch (mappingError) {
        log('browser pipe error mapping failed', mappingError)
        failClosed('protocol')
        throw new DriverDisconnectedError('the browser closed unexpectedly')
      }
      if (
        mapped instanceof DriverDisconnectedError ||
        error.code === 'request-timeout' ||
        error.code === 'cancel-timeout'
      ) {
        const cause: RemoteRpcDeadCause =
          error.code === 'protocol-error' || error.code === 'frame-too-large'
            ? 'protocol'
            : 'disconnected'
        failClosed(cause)
      }
      throw mapped
    }

    let parsed: { ok: true; value: BrowserRpcResult[M] } | { ok: false; error: DriverError }
    try {
      parsed = parseRpcResult(method, response.result, response.body.length)
    } catch (error) {
      if (error instanceof RpcProtocolError) {
        log('browser RPC result rejected', error)
        failClosed('protocol')
        throw new DriverDisconnectedError('the browser closed unexpectedly')
      }
      throw error
    }
    if (!parsed.ok) throw parsed.error
    return { value: parsed.value, body: response.body }
  }

  const failProtocol = (): DriverDisconnectedError => {
    if (!dead && !isServerDead(server)) {
      failClosed('protocol')
    } else {
      dead = true
    }
    return new DriverDisconnectedError('the browser closed unexpectedly')
  }

  return {
    call,
    beginClosing: () => {
      closing = true
    },
    failProtocol
  }
}
