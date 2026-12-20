import { describe, expect, it } from 'vitest'
import {
  BrowserCdpSession,
  type CdpMessage,
  type CdpTransport
} from './agentThreadBrowserCdpSession'
import {
  HOST_EVENT_MAX_URL,
  subscribeHostPageEvents,
  type HostPageEventDeps
} from './agentThreadBrowserHostEvents'
import { createHostPageRegistry, type HostPageHandle } from './agentThreadBrowserHostPages'
import { parseRpcEvent, type BrowserRpcEvent } from './agentThreadBrowserRpc'

class FakeTransport implements CdpTransport {
  listener?: (message: CdpMessage) => void
  commands: string[] = []
  async send(method: string): Promise<unknown> {
    this.commands.push(method)
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'main', loaderId: 'L1', url: 'about:blank' },
          childFrames: []
        }
      }
    }
    return {}
  }
  subscribe(listener: (message: CdpMessage) => void): () => void {
    this.listener = listener
    return () => {
      this.listener = undefined
    }
  }
  emit(method: string, params: unknown, sessionId?: string): void {
    if (this.listener === undefined) return
    const record = isRecord(params) ? params : undefined
    this.listener({
      method,
      ...(record === undefined ? {} : { params: record }),
      ...(sessionId === undefined ? {} : { sessionId })
    })
  }
}

const makeSession = async () => {
  const transport = new FakeTransport()
  const session = new BrowserCdpSession({ transport })
  await session.start()
  return { transport, session }
}

const makeNotifier = () => {
  const events: BrowserRpcEvent[] = []
  const notify: HostPageEventDeps['notify'] = (event, params) => {
    events.push(parseRpcEvent(event, params))
  }
  return { events, notify }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const docRequest = (url: string, hop = 'L2'): Record<string, unknown> => ({
  requestId: hop,
  loaderId: hop,
  type: 'Document',
  frameId: 'main',
  request: { url }
})

const makeHandle = (session: BrowserCdpSession) => {
  let destroyed: (() => void) | undefined
  let detached: ((reason: string) => void) | undefined
  let destroyedCount = 0
  const handle: HostPageHandle & {
    fireDestroyed(): void
    fireDetach(): void
  } = {
    window: {
      destroy: () => {
        destroyedCount += 1
      }
    },
    webContents: {
      onDestroyed: (listener) => {
        destroyed = listener
        return () => {
          destroyed = undefined
        }
      },
      debugger: {
        onDetach: (listener) => {
          detached = listener
          return () => {
            detached = undefined
          }
        }
      }
    },
    cdpSession: session,
    fireDestroyed: () => destroyed?.(),
    fireDetach: () => detached?.('target closed')
  }
  return { handle, state: { destroyedCount: () => destroyedCount } }
}

describe('B6b-2b-2 HostEvents', () => {
  it.each([
    ['main document request', [docRequest('https://a.test/')], ['https://a.test/']],
    [
      'redirect 3 hops',
      [
        docRequest('https://a.test/1'),
        { ...docRequest('https://a.test/2', 'L2'), redirectResponse: { url: 'https://a.test/1' } },
        { ...docRequest('https://a.test/3', 'L2'), redirectResponse: { url: 'https://a.test/2' } }
      ],
      ['https://a.test/1', 'https://a.test/2', 'https://a.test/3']
    ],
    [
      'data url skipped',
      [docRequest('data:text/html,hi'), docRequest('https://ok.test/')],
      ['https://ok.test/']
    ],
    [
      'non-Document skipped',
      [{ ...docRequest('https://x.test/'), type: 'Script' }, docRequest('https://ok.test/')],
      ['https://ok.test/']
    ],
    [
      'requestId != loaderId skipped',
      [{ ...docRequest('https://x.test/'), requestId: 'other' }, docRequest('https://ok.test/')],
      ['https://ok.test/']
    ],
    [
      'child frame skipped',
      [{ ...docRequest('https://x.test/'), frameId: 'child' }, docRequest('https://ok.test/')],
      ['https://ok.test/']
    ],
    ['OOPIF sub-session skipped', [docRequest('https://x.test/')], []]
  ] as const)('requestWillBeSent %s', async (name, payloads, expectedUrls) => {
    const { session, transport } = await makeSession()
    const { events, notify } = makeNotifier()
    const unsub = subscribeHostPageEvents({ pageId: 'p-1', session, notify })
    for (const p of payloads) {
      const sessionId = name === 'OOPIF sub-session skipped' ? 'SUB' : undefined
      transport.emit('Network.requestWillBeSent', p, sessionId)
    }
    const navs = events.filter((e) => e.event === 'navigation.started')
    expect(navs.map((e) => (e.event === 'navigation.started' ? e.params.url : null))).toEqual(
      expectedUrls
    )
    expect(events.every((e) => e.event === 'navigation.started')).toBe(true)
    unsub()
  })

  it('frameNavigated joins urlFragment and emits page.url before navigation.started', async () => {
    const { session, transport } = await makeSession()
    const { events, notify } = makeNotifier()
    subscribeHostPageEvents({ pageId: 'p-1', session, notify })
    transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://x.test/base', urlFragment: '#frag' }
    })
    expect(events).toEqual([
      { event: 'page.url', params: { pageId: 'p-1', url: 'https://x.test/base#frag' } },
      {
        event: 'navigation.started',
        params: { pageId: 'p-1', url: 'https://x.test/base#frag' }
      }
    ])
  })

  it('navigatedWithinDocument main frame emits page.url then navigation.started; child frame skipped', async () => {
    const { session, transport } = await makeSession()
    const { events, notify } = makeNotifier()
    subscribeHostPageEvents({ pageId: 'p-1', session, notify })
    transport.emit('Page.navigatedWithinDocument', {
      frameId: 'child',
      url: 'https://x.test/#child'
    })
    transport.emit('Page.navigatedWithinDocument', { frameId: 'main', url: 'https://x.test/#hash' })
    expect(events).toEqual([
      { event: 'page.url', params: { pageId: 'p-1', url: 'https://x.test/#hash' } },
      {
        event: 'navigation.started',
        params: { pageId: 'p-1', url: 'https://x.test/#hash' }
      }
    ])
  })

  it.each([
    ['frameNavigated', { frame: { id: 'child', url: 'https://x.test/' } }],
    ['frameNavigated', { frame: null }],
    ['frameNavigated', { frame: { id: 'main', url: 1 } }],
    ['navigatedWithinDocument', { frameId: 'main', url: 1 }],
    [
      'Network.requestWillBeSent',
      { requestId: 'L2', loaderId: 'L2', type: 'Document', frameId: 'main', request: null }
    ],
    [
      'Network.requestWillBeSent',
      { requestId: 2, loaderId: 'L2', type: 'Document', frameId: 'main', request: { url: 'u' } }
    ]
  ] as const)('malformed %s shape is ignored without throwing', async (method, params) => {
    const { session, transport } = await makeSession()
    const { events, notify } = makeNotifier()
    subscribeHostPageEvents({ pageId: 'p-1', session, notify })
    expect(() => transport.emit(method, params)).not.toThrow()
    expect(events).toEqual([])
  })

  it('oversized url emits null + oversized for page.url and navigation.started', async () => {
    const { session, transport } = await makeSession()
    const { events, notify } = makeNotifier()
    subscribeHostPageEvents({ pageId: 'p-1', session, notify })
    const huge = 'https://x.test/' + 'a'.repeat(HOST_EVENT_MAX_URL)
    transport.emit('Page.frameNavigated', { frame: { id: 'main', url: huge } })
    expect(events).toEqual([
      {
        event: 'page.url',
        params: { pageId: 'p-1', url: null, oversized: true }
      },
      {
        event: 'navigation.started',
        params: { pageId: 'p-1', url: null, oversized: true }
      }
    ])
  })

  it('unsubscribe stops events; page.closed and releaseOpened stop HostPages events', async () => {
    const { session, transport } = await makeSession()
    const { events, notify } = makeNotifier()
    const unsub = subscribeHostPageEvents({ pageId: 'p-1', session, notify })
    unsub()
    transport.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://x.test/' } })
    expect(events).toEqual([])

    const log: string[] = []
    const h = makeHandle(session)
    const registry = createHostPageRegistry({
      notify: (event, params) => {
        log.push(event)
        if (event !== 'page.opened') parseRpcEvent(event, params)
      },
      openPage: async () => h.handle
    })
    await registry.open(
      { timeout: 5 },
      { signal: new AbortController().signal },
      { width: 1, height: 1 }
    )
    expect(log).toEqual(['page.opened'])
    transport.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://x.test/after' } })
    expect(log).toEqual(['page.opened', 'page.url', 'navigation.started'])
    h.handle.fireDestroyed()
    expect(log.at(-1)).toBe('page.closed')
    const countAfterClose = log.length
    transport.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://x.test/closed' } })
    expect(log.length).toBe(countAfterClose)

    const h2 = makeHandle(session)
    const errors: string[] = []
    const registry2 = createHostPageRegistry({
      notify: (event, params) => {
        if (event === 'page.opened') throw new Error('opened notify failed')
        errors.push(event)
        parseRpcEvent(event, params)
      },
      openPage: async () => h2.handle
    })
    await expect(
      registry2.open(
        { timeout: 5 },
        { signal: new AbortController().signal },
        { width: 1, height: 1 }
      )
    ).rejects.toThrow('opened notify failed')
    transport.emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://x.test/released' } })
    expect(errors).toEqual([])
    expect(h2.state.destroyedCount()).toBe(1)
  })
})
