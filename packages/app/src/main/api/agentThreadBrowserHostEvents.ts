/**
 * B6b-2b-2 page URL/navigation events: Network.requestWillBeSent + committed navigation
 * events, main frame only (including OOPIF sub-session filtering).
 */
import type { HostPagesNotify } from './agentThreadBrowserHostPages'

export const HOST_EVENT_MAX_URL = 2_097_152

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export type HostPageEventSession = {
  readonly mainFrameId: string | undefined
  onEvent(
    method: string,
    listener: (params: Record<string, unknown>, sessionId?: string) => void
  ): () => void
}

export type HostPageEventDeps = Readonly<{
  pageId: string
  session: HostPageEventSession
  notify: HostPagesNotify
}>

export function subscribeHostPageEvents(deps: HostPageEventDeps): () => void {
  const emitPageUrl = (url: string): void => {
    if (url.length > HOST_EVENT_MAX_URL) {
      deps.notify('page.url', { pageId: deps.pageId, url: null, oversized: true })
    } else {
      deps.notify('page.url', { pageId: deps.pageId, url })
    }
  }
  const emitNavigationStarted = (url: string): void => {
    if (url.length > HOST_EVENT_MAX_URL) {
      deps.notify('navigation.started', {
        pageId: deps.pageId,
        url: null,
        oversized: true
      })
    } else {
      deps.notify('navigation.started', { pageId: deps.pageId, url })
    }
  }
  const emitCommit = (url: string): void => {
    emitPageUrl(url)
    emitNavigationStarted(url)
  }
  const onRequestWillBeSent = (params: Record<string, unknown>, sessionId?: string): void => {
    if (sessionId !== undefined) return
    try {
      const mainFrameId = deps.session.mainFrameId
      if (mainFrameId === undefined) return
      const requestId = params.requestId
      const loaderId = params.loaderId
      const type = params.type
      const frameId = params.frameId
      const request = params.request
      if (typeof requestId !== 'string' || typeof loaderId !== 'string') return
      if (requestId !== loaderId || type !== 'Document') return
      if (typeof frameId !== 'string' || frameId !== mainFrameId) return
      if (!isRecord(request) || typeof request.url !== 'string') return
      const url = request.url
      if (url.startsWith('data:')) return
      emitNavigationStarted(url)
    } catch {
      /* listener errors must not break CdpSession dispatch */
    }
  }
  const onFrameNavigated = (params: Record<string, unknown>, sessionId?: string): void => {
    if (sessionId !== undefined) return
    try {
      const mainFrameId = deps.session.mainFrameId
      if (mainFrameId === undefined) return
      const frame = params.frame
      if (!isRecord(frame) || frame.id !== mainFrameId || typeof frame.url !== 'string') return
      let url = frame.url
      if (Object.prototype.hasOwnProperty.call(frame, 'urlFragment')) {
        if (typeof frame.urlFragment !== 'string') return
        url += frame.urlFragment
      }
      emitCommit(url)
    } catch {
      /* ignore malformed/notification errors */
    }
  }
  const onNavigatedWithinDocument = (params: Record<string, unknown>, sessionId?: string): void => {
    if (sessionId !== undefined) return
    try {
      const mainFrameId = deps.session.mainFrameId
      if (mainFrameId === undefined) return
      if (params.frameId !== mainFrameId || typeof params.url !== 'string') return
      emitCommit(params.url)
    } catch {
      /* ignore malformed/notification errors */
    }
  }
  const unsubs = [
    deps.session.onEvent('Network.requestWillBeSent', onRequestWillBeSent),
    deps.session.onEvent('Page.frameNavigated', onFrameNavigated),
    deps.session.onEvent('Page.navigatedWithinDocument', onNavigatedWithinDocument)
  ]
  let closed = false
  return () => {
    if (closed) return
    closed = true
    for (const unsub of unsubs) {
      try {
        unsub()
      } catch {
        /* ignore */
      }
    }
  }
}
