/**
 * B6b-2b-1 child-page registry: serialized browser.newPage, page registration and
 * page.opened/page.closed lifecycle. Child-bundle only.
 */
import {
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError
} from './agentThreadBrowserErrors'
import type { OpenedHostPage } from './agentThreadBrowserHostCdp'
import { subscribeHostPageEvents } from './agentThreadBrowserHostEvents'
import type { BrowserRpcEvent, BrowserRpcParams } from './agentThreadBrowserRpc'

export type HostPagesNotify = <E extends BrowserRpcEvent['event']>(
  event: E,
  params: Extract<BrowserRpcEvent, { event: E }>['params']
) => void

export type HostPageHandle = {
  window: { destroy(): void }
  webContents: {
    onDestroyed(listener: () => void): () => void
    debugger: { onDetach(listener: (reason: string) => void): () => void }
  }
  cdpSession: {
    readonly mainFrameId: string | undefined
    onEvent(
      method: string,
      listener: (params: Record<string, unknown>, sessionId?: string) => void
    ): () => void
    markPageClosed(): void
    dispose(): void
  }
}

export type HostPageOpener = (options: {
  viewport: { width: number; height: number }
  signal: AbortSignal
  timeoutMs: number
}) => Promise<OpenedHostPage>

export type HostPagesDeps<P extends HostPageHandle> = Readonly<{
  notify: HostPagesNotify
  openPage: (options: {
    viewport: { width: number; height: number }
    signal: AbortSignal
    timeoutMs: number
  }) => Promise<P>
  onRegistered?: (record: HostPageRecord<P>) => (() => void) | void
}>

export type HostPageRecord<P extends HostPageHandle> = Readonly<{
  pageId: string
  opened: P
}>

export type HostPageRegistry<P extends HostPageHandle> = {
  open(
    params: BrowserRpcParams['browser.newPage'],
    context: { signal: AbortSignal },
    viewport: { width: number; height: number },
    options?: { openerId?: string }
  ): Promise<{ pageId: string; url: 'about:blank' }>
  get(pageId: string): HostPageRecord<P> | undefined
  shutdown(): Promise<HostPageRecord<P>[]>
  whenClosed(pageId: string): Promise<void>
}

const cancelledError = (): DriverError => new DriverError('the call was cancelled')
const timeoutError = (): DriverTimeoutError => new DriverTimeoutError('timed out')

export function createHostPageRegistry<P extends HostPageHandle>(
  deps: HostPagesDeps<P>
): HostPageRegistry<P> {
  const pages = new Map<string, HostPageRecord<P>>()
  let nextPageNumber = 0
  let tail: Promise<void> = Promise.resolve()
  let closed = false
  let shutdownPromise: Promise<HostPageRecord<P>[]> | null = null
  const pendingOpens = new Set<{ disconnect(): void; finished: Promise<void> }>()
  const closedWaiters = new Map<string, Array<() => void>>()
  const resolveClosedWaiters = (pageId: string): void => {
    const waiters = closedWaiters.get(pageId)
    if (waiters === undefined) return
    closedWaiters.delete(pageId)
    for (const waiter of waiters) waiter()
  }

  const open = (
    params: BrowserRpcParams['browser.newPage'],
    context: { signal: AbortSignal },
    viewport: { width: number; height: number },
    options?: { openerId?: string }
  ): Promise<{ pageId: string; url: 'about:blank' }> => {
    const openerId = options?.openerId
    if (closed)
      return Promise.reject(new DriverDisconnectedError('the browser closed unexpectedly'))
    if (params.aborted === true) return Promise.reject(cancelledError())
    if (params.timeout <= 0) return Promise.reject(timeoutError())
    return new Promise((resolve, reject) => {
      let settled = false
      let started = false
      let cause: 'timeout' | 'cancelled' | 'disconnected' | null = null
      const controller = new AbortController()
      let finishEntry: () => void = () => {}
      const finished = new Promise<void>((resolve) => {
        finishEntry = resolve
      })
      let timer: ReturnType<typeof setTimeout> | null = null
      let onContextAbort: (() => void) | null = null
      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (onContextAbort !== null) {
          context.signal.removeEventListener('abort', onContextAbort)
          onContextAbort = null
        }
      }
      const rejectOnce = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const resolveOnce = (value: { pageId: string; url: 'about:blank' }): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }
      const causeError = (): DriverError | DriverTimeoutError =>
        cause === 'timeout'
          ? timeoutError()
          : cause === 'disconnected'
            ? new DriverDisconnectedError('the browser closed unexpectedly')
            : cancelledError()
      const markCause = (value: 'timeout' | 'cancelled' | 'disconnected'): void => {
        if (cause === null) cause = value
        controller.abort()
        if (!started && !settled) rejectOnce(causeError())
      }
      const releaseOpened = (opened: P): void => {
        try {
          opened.cdpSession.dispose()
        } catch {
          /* ignore */
        }
        try {
          opened.window.destroy()
        } catch {
          /* ignore */
        }
      }
      timer = setTimeout(() => markCause('timeout'), params.timeout * 1000)
      onContextAbort = () => markCause('cancelled')
      context.signal.addEventListener('abort', onContextAbort, { once: true })
      if (context.signal.aborted) markCause('cancelled')

      const runInner = async (): Promise<void> => {
        if (settled) return
        started = true
        if (cause !== null) {
          rejectOnce(causeError())
          return
        }
        let opened: P
        try {
          opened = await deps.openPage({
            viewport,
            signal: controller.signal,
            timeoutMs: params.timeout * 1000
          })
        } catch (error) {
          if (cause !== null) rejectOnce(causeError())
          else rejectOnce(error)
          return
        }
        if (cause !== null || controller.signal.aborted) {
          releaseOpened(opened)
          rejectOnce(cause === null ? cancelledError() : causeError())
          return
        }
        const pageId = `p-${++nextPageNumber}`
        const unsubs: Array<() => void> = []
        let cleaned = false
        let closing = false
        const record: HostPageRecord<P> = { pageId, opened }
        const cleanupPage = (): void => {
          if (cleaned) return
          cleaned = true
          closing = true
          pages.delete(pageId)
          resolveClosedWaiters(pageId)
          for (const unsub of unsubs.splice(0)) {
            try {
              unsub()
            } catch {
              /* ignore */
            }
          }
        }
        const onDestroyed = (): void => {
          if (cleaned) return
          cleanupPage()
          try {
            opened.cdpSession.markPageClosed()
          } catch {
            /* ignore */
          }
          try {
            opened.cdpSession.dispose()
          } catch {
            /* ignore */
          }
          try {
            deps.notify('page.closed', { pageId })
          } catch {
            /* notify failure is handled by the Child wrapper */
          }
          resolveClosedWaiters(pageId)
        }
        try {
          unsubs.push(opened.webContents.onDestroyed(onDestroyed))
          unsubs.push(
            subscribeHostPageEvents({
              pageId,
              session: opened.cdpSession,
              notify: deps.notify
            })
          )
          // render-process-gone is handled by CdpPage's crash path; no page-level action here.
          unsubs.push(
            opened.webContents.debugger.onDetach(() => {
              if (cleaned || closing || !pages.has(pageId)) return
              closing = true
              try {
                opened.window.destroy()
              } catch {
                /* destroyed handles cleanup */
              }
            })
          )
          if (deps.onRegistered !== undefined) {
            const unsubscribe = deps.onRegistered(record)
            if (typeof unsubscribe === 'function') unsubs.push(unsubscribe)
          }
        } catch (error) {
          cleanupPage()
          releaseOpened(opened)
          rejectOnce(error)
          return
        }
        pages.set(pageId, record)
        try {
          deps.notify(
            'page.opened',
            openerId === undefined
              ? { pageId, url: 'about:blank' }
              : { pageId, openerId, url: 'about:blank' }
          )
        } catch (error) {
          cleanupPage()
          releaseOpened(opened)
          rejectOnce(error)
          return
        }
        resolveOnce({ pageId, url: 'about:blank' })
      }

      const entry = {
        disconnect: () => markCause('disconnected'),
        finished
      }
      pendingOpens.add(entry)
      const run = async (): Promise<void> => {
        try {
          await runInner()
        } finally {
          pendingOpens.delete(entry)
          finishEntry()
        }
      }
      const task = tail.then(run, run)
      tail = task.then(
        () => undefined,
        () => undefined
      )
    })
  }

  const shutdown = (): Promise<HostPageRecord<P>[]> => {
    if (shutdownPromise !== null) return shutdownPromise
    closed = true
    const entries = [...pendingOpens]
    for (const entry of entries) entry.disconnect()
    shutdownPromise = Promise.all(entries.map((entry) => entry.finished)).then(() => [
      ...pages.values()
    ])
    return shutdownPromise
  }

  const whenClosed = (pageId: string): Promise<void> => {
    if (!pages.has(pageId)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const waiters = closedWaiters.get(pageId) ?? []
      waiters.push(resolve)
      closedWaiters.set(pageId, waiters)
    })
  }

  return {
    open,
    get: (pageId) => pages.get(pageId),
    shutdown,
    whenClosed
  }
}
