import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.mock('electron', () => ({ app: {}, nativeImage: {} }))
import {
  BROWSER_CHILD_FLAG,
  BROWSER_CHILD_PIPE_PREFIX,
  startBrowserChildRuntime,
  type BrowserChildApp,
  type BrowserChildPipe
} from './agentThreadBrowserChild'
import {
  BROWSER_PIPE_PING_METHOD,
  BROWSER_PIPE_PING_RESULT,
  BrowserPipeClient
} from './agentThreadBrowserPipeClient'
import {
  encodePipeFrame,
  encodePipeMessageFrames,
  PipeChunkReassembler,
  PipeFrameDecoder,
  type PipeLogicalMessage
} from './agentThreadBrowserPipeCodec'
import { BrowserCdpPage } from './agentThreadBrowserCdpPage'
import {
  BrowserCdpSession,
  type CdpMessage,
  type CdpTransport
} from './agentThreadBrowserCdpSession'
import type { OpenedHostPage } from './agentThreadBrowserHostCdp'

const makeFakeNativeImage = () => ({
  isEmpty: () => false,
  getSize: () => ({ width: 1, height: 1 }),
  resize: () => makeFakeNativeImage(),
  toPNG: () => new Uint8Array(),
  toJPEG: () => new Uint8Array()
})

const NONCE = 'a'.repeat(64)
const PIPE = String.raw`\\.\pipe\magicpot-browser-` + 'b'.repeat(32)
const tempDirs: string[] = []
const sockets: FakePipe[] = []

class FakePipe extends EventEmitter {
  writableLength = 0
  write = vi.fn((_chunk: Buffer): boolean => true)
  destroy = vi.fn()
  asPipe(): BrowserChildPipe {
    return this as unknown as BrowserChildPipe
  }
}

const makeProfile = (): string => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'browser-child-unit-')))
  tempDirs.push(dir)
  return dir
}

const makeApp = (ready = false) => ({
  isReady: vi.fn(() => ready),
  setPath: vi.fn(),
  commandLine: { appendSwitch: vi.fn() },
  disableHardwareAcceleration: vi.fn(),
  exit: vi.fn()
})

const makeHostApp = () => ({
  appendSwitch: vi.fn(),
  onWebContentsCreated: vi.fn(),
  onWindowAllClosed: vi.fn(),
  getAppMetrics: () => [],
  whenReady: () => new Promise<void>(() => {})
})

const makeHostSession = () => ({
  getCookies: async () => [],
  setProxy: async () => undefined,
  setPermissionRequestHandler: () => undefined,
  setPermissionCheckHandler: () => undefined,
  setDevicePermissionHandler: () => undefined,
  onSelectHidDevice: () => undefined,
  onSelectSerialPort: () => undefined,
  onSelectUsbDevice: () => undefined,
  onWillDownload: () => undefined
})

const setup = (
  env: Partial<NodeJS.ProcessEnv> = {},
  argv: readonly string[] = [BROWSER_CHILD_FLAG]
) => {
  const profile = makeProfile()
  const fullEnv: NodeJS.ProcessEnv = {
    MAGICPOT_BROWSER_CHILD_PIPE: PIPE,
    MAGICPOT_BROWSER_CHILD_NONCE: NONCE,
    MAGICPOT_BROWSER_CHILD_PROFILE: profile,
    ...env
  }
  const socket = new FakePipe()
  sockets.push(socket)
  const app = makeApp()
  const connect = vi.fn(() => socket.asPipe())
  const deps = {
    app: app as unknown as BrowserChildApp,
    connect,
    env: fullEnv,
    argv,
    hostApp: makeHostApp(),
    fromPartition: () => makeHostSession()
  }
  return { profile, socket, app, connect, deps }
}

afterEach(() => {
  for (const socket of sockets.splice(0)) {
    if (socket.listenerCount('end') > 0) socket.emit('end')
  }
  vi.useRealTimers()
  vi.clearAllMocks()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('isolated browser child early runtime (B4a skeleton)', () => {
  it('sets profile/security switches, connects, sends only the hello frame, and exits on pipe loss', () => {
    const h = setup()
    startBrowserChildRuntime(h.deps)
    expect(h.app.setPath).toHaveBeenCalledWith('userData', h.profile)
    expect(h.app.setPath).toHaveBeenCalledWith('sessionData', path.join(h.profile, 'sessionData'))
    expect(h.app.setPath).toHaveBeenCalledWith('logs', path.join(h.profile, 'logs'))
    expect(h.app.setPath).toHaveBeenCalledWith('crashDumps', path.join(h.profile, 'crashDumps'))
    expect(h.app.commandLine.appendSwitch).toHaveBeenCalledWith(
      'host-resolver-rules',
      'MAP * ~NOTFOUND'
    )
    for (const name of [
      'disable-background-networking',
      'disable-component-update',
      'disable-domain-reliability',
      'no-pings'
    ]) {
      expect(h.app.commandLine.appendSwitch).toHaveBeenCalledWith(name)
    }
    expect(h.app.disableHardwareAcceleration).toHaveBeenCalledOnce()
    expect(h.connect).toHaveBeenCalledWith(PIPE)
    expect(h.socket.write).not.toHaveBeenCalled()
    h.socket.emit('connect')
    expect(h.socket.write).toHaveBeenCalledOnce()
    const written = h.socket.write.mock.calls[0][0] as Buffer
    const frames = new PipeFrameDecoder().push(written)
    expect(frames).toHaveLength(1)
    expect(frames[0].header).toEqual({ t: 'hello', nonce: NONCE })
    expect(frames[0].body.length).toBe(0)
    expect(h.app.exit).not.toHaveBeenCalled()
    h.socket.emit('end')
    expect(h.socket.destroy).toHaveBeenCalledOnce()
    expect(h.app.exit).toHaveBeenCalledWith(0)
    h.socket.emit('close')
    expect(h.app.exit).toHaveBeenCalledOnce()
  })

  it('registers ping and answers it with the fixed result', async () => {
    const h = setup()
    startBrowserChildRuntime(h.deps)
    h.socket.emit('connect')
    h.socket.write.mockClear()
    const request = encodePipeFrame({ t: 'req', id: 7, method: BROWSER_PIPE_PING_METHOD })
    h.socket.emit('data', request)
    for (let index = 0; index < 12; index += 1) await Promise.resolve()
    expect(h.socket.write).toHaveBeenCalledOnce()
    const responseBuffer = h.socket.write.mock.calls[0][0] as Buffer
    const frames = new PipeFrameDecoder().push(responseBuffer)
    expect(frames).toHaveLength(1)
    expect(frames[0].header).toEqual({
      t: 'res',
      id: 7,
      ok: true,
      result: BROWSER_PIPE_PING_RESULT
    })
    expect(frames[0].body.length).toBe(0)
  })

  it('fails closed on invalid launch contract before touching profile or pipe', () => {
    const cases: Array<{ env?: Partial<NodeJS.ProcessEnv>; argv?: readonly string[] }> = [
      { argv: [] },
      { env: { MAGICPOT_BROWSER_CHILD_PIPE: '' } },
      {
        env: { MAGICPOT_BROWSER_CHILD_PIPE: String.raw`\\.\pipe\magicpot-html-` + 'b'.repeat(32) }
      },
      { env: { MAGICPOT_BROWSER_CHILD_PIPE: PIPE.slice(0, -1) } },
      { env: { MAGICPOT_BROWSER_CHILD_PIPE: BROWSER_CHILD_PIPE_PREFIX + 'B'.repeat(32) } },
      { env: { MAGICPOT_BROWSER_CHILD_NONCE: '' } },
      { env: { MAGICPOT_BROWSER_CHILD_NONCE: 'a'.repeat(63) } },
      { env: { MAGICPOT_BROWSER_CHILD_NONCE: 'A'.repeat(64) } },
      { env: { MAGICPOT_BROWSER_CHILD_PROFILE: '' } },
      { env: { MAGICPOT_BROWSER_CHILD_PROFILE: 'relative-profile' } },
      {
        env: {
          MAGICPOT_BROWSER_CHILD_PROFILE: path.join(tmpdir(), 'no-such-browser-child-profile-xyz')
        }
      }
    ]
    for (const entry of cases) {
      const h = setup(entry.env ?? {}, entry.argv ?? [BROWSER_CHILD_FLAG])
      expect(() => startBrowserChildRuntime(h.deps)).toThrow()
      expect(h.app.setPath).not.toHaveBeenCalled()
      expect(h.app.exit).not.toHaveBeenCalled()
      expect(h.connect).not.toHaveBeenCalled()
    }
    const ready = setup()
    ready.app.isReady.mockReturnValue(true)
    expect(() => startBrowserChildRuntime(ready.deps)).toThrow(
      'Browser child requires its early dedicated entry.'
    )
    const notDirectory = makeProfile()
    const file = path.join(notDirectory, 'profile-file')
    writeFileSync(file, 'x')
    const badProfile = setup({ MAGICPOT_BROWSER_CHILD_PROFILE: file })
    expect(() => startBrowserChildRuntime(badProfile.deps)).toThrow(
      'Browser child profile is not a canonical owned directory.'
    )
  })

  it.each(['end', 'close', 'error'] as const)(
    'exits on pipe %s with the matching exit code',
    (event) => {
      const h = setup()
      startBrowserChildRuntime(h.deps)
      h.socket.emit(event)
      expect(h.socket.destroy).toHaveBeenCalledOnce()
      expect(h.app.exit).toHaveBeenCalledWith(event === 'error' ? 1 : 0)
    }
  )

  it('times out when the pipe never connects and ignores a late connect', () => {
    vi.useFakeTimers()
    const h = setup()
    startBrowserChildRuntime(h.deps)
    vi.advanceTimersByTime(14999)
    expect(h.app.exit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(h.app.exit).toHaveBeenCalledWith(1)
    expect(h.socket.destroy).toHaveBeenCalledOnce()
    h.socket.emit('connect')
    expect(h.socket.write).not.toHaveBeenCalled()
  })

  it('exits 1 when writing the hello frame fails', async () => {
    const h = setup()
    h.socket.write.mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    startBrowserChildRuntime(h.deps)
    h.socket.emit('connect')
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
    expect(h.socket.destroy).toHaveBeenCalledOnce()
    expect(h.app.exit).toHaveBeenCalledWith(1)
  })

  it('rejects a second concurrent start without side effects on the new pipe', () => {
    const first = setup()
    startBrowserChildRuntime(first.deps)
    const second = setup()
    expect(() => startBrowserChildRuntime(second.deps)).toThrow(
      'Browser child runtime already started.'
    )
    expect(second.connect).not.toHaveBeenCalled()
    expect(second.app.exit).not.toHaveBeenCalled()
    first.socket.emit('end')
    expect(first.app.exit).toHaveBeenCalledWith(0)
    // Once the first runtime exited, a fresh start is allowed again.
    const third = setup()
    expect(() => startBrowserChildRuntime(third.deps)).not.toThrow()
    third.socket.emit('end')
    expect(third.app.exit).toHaveBeenCalledWith(0)
  })

  it('does not import CDP or aria/snapshot modules and constructs BrowserWindow only in the host window factory', async () => {
    const fs = await import('node:fs')
    const url = await import('node:url')
    const here = path.dirname(url.fileURLToPath(import.meta.url))
    const source = fs.readFileSync(path.join(here, 'agentThreadBrowserChild.ts'), 'utf8')
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(codeOnly.match(/new BrowserWindow\(/g)?.length).toBe(1)
    expect(
      /agentThreadBrowserCdp|agentThreadBrowserAria|agentThreadBrowserSnapshot/.test(codeOnly)
    ).toBe(false)
  })
  it.each(['uncaughtException', 'unhandledRejection'] as const)(
    'B6b-2 R1: %s silently exits with code 1',
    (eventName) => {
      const h = setup()
      const listeners = new Map<string, Array<() => void>>()
      const fakeProcess = {
        on: (event: 'uncaughtException' | 'unhandledRejection', listener: () => void): void => {
          const list = listeners.get(event) ?? []
          list.push(listener)
          listeners.set(event, list)
        }
      }
      startBrowserChildRuntime({ ...h.deps, processLike: fakeProcess })
      for (const listener of listeners.get(eventName) ?? []) listener()
      expect(h.app.exit).toHaveBeenCalledWith(1)
    }
  )
  it('B6b-2 R1 quit: replies first, no immediate close, fallback exits 0 after 5000ms', async () => {
    vi.useFakeTimers()
    const h = setup()
    startBrowserChildRuntime(h.deps)
    h.socket.emit('connect')
    h.socket.write.mockClear()
    const request = encodePipeFrame({ t: 'req', id: 9, method: 'browser.quit', params: {} })
    h.socket.emit('data', request)
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    expect(h.socket.write).toHaveBeenCalledOnce()
    const frames = new PipeFrameDecoder().push(h.socket.write.mock.calls[0][0] as Buffer)
    expect(frames).toHaveLength(1)
    expect(frames[0].header).toEqual({
      t: 'res',
      id: 9,
      ok: true,
      result: { ok: true, value: null }
    })
    expect(h.app.exit).not.toHaveBeenCalled()
    expect(h.socket.destroy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(4999)
    expect(h.app.exit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(h.app.exit).toHaveBeenCalledWith(0)
    expect(h.socket.destroy).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  it('B6b-2 R1 quit: pipe close before fallback clears timer and exits 0 once', async () => {
    vi.useFakeTimers()
    const h = setup()
    startBrowserChildRuntime(h.deps)
    h.socket.emit('connect')
    h.socket.write.mockClear()
    h.socket.emit('data', encodePipeFrame({ t: 'req', id: 10, method: 'browser.quit', params: {} }))
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
    expect(h.socket.write).toHaveBeenCalledOnce()
    expect(h.app.exit).not.toHaveBeenCalled()
    h.socket.emit('end')
    expect(h.app.exit).toHaveBeenCalledWith(0)
    vi.advanceTimersByTime(5000)
    expect(h.app.exit).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })
  class ControllableTransport implements CdpTransport {
    listener?: (message: CdpMessage) => void
    onNavigate?: () => void
    async send(method: string): Promise<unknown> {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', loaderId: 'L1', url: 'about:blank' } } }
      }
      if (method === 'Page.navigate' && this.onNavigate !== undefined) {
        this.onNavigate()
        return { errorText: 'net::ERR_FAILED' }
      }
      return {}
    }
    subscribe(listener: (message: CdpMessage) => void): () => void {
      this.listener = listener
      return () => {
        this.listener = undefined
      }
    }
    emit(method: string, params: Record<string, unknown>): void {
      const listener = this.listener
      if (listener !== undefined) listener({ method, params })
    }
  }

  const makeMessageCollector = () => {
    const decoder = new PipeFrameDecoder()
    const reassembler = new PipeChunkReassembler({
      maxMessageBytes: 32 * 1024 * 1024,
      maxGroups: 64
    })
    const messages: PipeLogicalMessage[] = []
    return {
      messages,
      feed(chunk: Buffer): void {
        for (const frame of decoder.push(chunk)) {
          if (frame.header.t !== 'chunk') {
            messages.push(frame)
            continue
          }
          const accepted = reassembler.accept(frame.header, frame.body, 32 * 1024 * 1024)
          if (accepted.status === 'complete') messages.push(accepted.message)
        }
      }
    }
  }

  const startEventChild = async () => {
    const transport = new ControllableTransport()
    const opened = makeOpenedHostPage()
    const cdpSession = new BrowserCdpSession({ transport })
    await cdpSession.start()
    const eventOpened: OpenedHostPage = {
      ...opened,
      cdpSession,
      page: new BrowserCdpPage(cdpSession)
    }
    const h = setup()
    startBrowserChildRuntime({
      ...h.deps,
      hostApp: { ...makeHostApp(), whenReady: async () => undefined },
      openPage: async () => eventOpened
    })
    h.socket.emit('connect')
    await flushMicrotasks()
    h.socket.emit(
      'data',
      encodePipeFrame({
        t: 'req',
        id: 1,
        method: 'browser.configure',
        params: { proxyPort: 4321, viewport: { width: 800, height: 600 } }
      })
    )
    await flushMicrotasks()
    h.socket.emit(
      'data',
      encodePipeFrame({ t: 'req', id: 2, method: 'browser.newPage', params: { timeout: 2 } })
    )
    await flushMicrotasks()
    await flushMicrotasks()
    return { h, transport }
  }

  const makeOpenedHostPage = (): OpenedHostPage => {
    const transport = { send: async () => ({}), subscribe: () => () => undefined }
    const cdpSession = new BrowserCdpSession({ transport })
    const page = new BrowserCdpPage(cdpSession)
    const webContents = {
      id: 102,
      debugger: {
        attach: () => undefined,
        detach: () => undefined,
        sendCommand: async () => ({}),
        onMessage: () => () => undefined,
        onDetach: () => () => undefined
      },
      loadURL: async () => undefined,
      getURL: () => 'about:blank',
      getOSProcessId: () => 1,
      onDomReady: () => () => undefined,
      onDidFinishLoad: () => () => undefined,
      onDidFailLoad: () => () => undefined,
      onRenderProcessGone: () => () => undefined,
      onDestroyed: () => () => undefined,
      capturePage: async () => makeFakeNativeImage(),
      isDestroyed: () => false,
      close: () => undefined,
      on: () => undefined,
      removeListener: () => undefined
    }
    return {
      window: { isVisible: () => false, isFocused: () => false, destroy: () => undefined },
      webContents,
      cdpSession,
      page
    }
  }

  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
  }

  const startNotifyingChild = (): ReturnType<typeof setup> => {
    const h = setup()
    startBrowserChildRuntime({
      ...h.deps,
      hostApp: { ...makeHostApp(), whenReady: async () => undefined },
      openPage: async () => makeOpenedHostPage()
    })
    return h
  }

  const failNotifyWrites = (h: ReturnType<typeof setup>): void => {
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      const frames = new PipeFrameDecoder().push(chunk)
      if (frames.some((frame) => frame.header.t === 'ntf')) throw new Error('notify write failed')
      return true
    })
  }

  it('B6b-2b-1d: notify rejection outside quit exits once with code 1 and closes pipe', async () => {
    const h = startNotifyingChild()
    h.socket.emit('connect')
    await flushMicrotasks()
    h.socket.emit(
      'data',
      encodePipeFrame({
        t: 'req',
        id: 1,
        method: 'browser.configure',
        params: { proxyPort: 4321, viewport: { width: 800, height: 600 } }
      })
    )
    await flushMicrotasks()
    const notifySpy = vi
      .spyOn(BrowserPipeClient.prototype, 'notify')
      .mockRejectedValue(new Error('notify failed'))
    h.socket.emit(
      'data',
      encodePipeFrame({ t: 'req', id: 2, method: 'browser.newPage', params: { timeout: 2 } })
    )
    await flushMicrotasks()
    await flushMicrotasks()
    notifySpy.mockRestore()
    expect(h.app.exit).toHaveBeenCalledTimes(1)
    expect(h.app.exit).toHaveBeenCalledWith(1)
    expect(h.socket.destroy).toHaveBeenCalled()
  })

  it('B6b-2b-1d: notify rejection after onQuitRequested is ignored', async () => {
    const h = startNotifyingChild()
    h.socket.emit('connect')
    await flushMicrotasks()
    h.socket.emit('data', encodePipeFrame({ t: 'req', id: 1, method: 'browser.quit', params: {} }))
    await flushMicrotasks()
    h.socket.emit(
      'data',
      encodePipeFrame({
        t: 'req',
        id: 2,
        method: 'browser.configure',
        params: { proxyPort: 4321, viewport: { width: 800, height: 600 } }
      })
    )
    await flushMicrotasks()
    const notifySpy = vi
      .spyOn(BrowserPipeClient.prototype, 'notify')
      .mockRejectedValue(new Error('notify failed'))
    h.socket.emit(
      'data',
      encodePipeFrame({ t: 'req', id: 3, method: 'browser.newPage', params: { timeout: 2 } })
    )
    await flushMicrotasks()
    await flushMicrotasks()
    notifySpy.mockRestore()
    expect(h.app.exit).not.toHaveBeenCalled()
  })
  it('B6b-3o-0: reply waits behind all queued notifications while socket is blocked', async () => {
    const { h, transport } = await startEventChild()
    const collector = makeMessageCollector()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return false
    })
    for (let i = 0; i < 3; i += 1) {
      transport.emit('Page.frameNavigated', { frame: { id: 'main', url: `https://a.test/${i}` } })
    }
    h.socket.emit(
      'data',
      encodePipeFrame({ t: 'req', id: 50, method: BROWSER_PIPE_PING_METHOD, params: {} })
    )
    await flushMicrotasks()
    expect(collector.messages.findIndex((m) => m.header.t === 'res' && m.header.id === 50)).toBe(-1)
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return true
    })
    for (let i = 0; i < 40; i += 1) {
      h.socket.emit('drain')
      await flushMicrotasks()
    }
    const replyIndex = collector.messages.findIndex(
      (m) => m.header.t === 'res' && m.header.id === 50
    )
    const notificationIndexes = collector.messages
      .map((m, index) => ({ m, index }))
      .filter(({ m }) => m.header.t === 'ntf')
      .map(({ index }) => index)
    expect(replyIndex).toBeGreaterThanOrEqual(0)
    expect(notificationIndexes).toHaveLength(6)
    for (const index of notificationIndexes) expect(index).toBeLessThan(replyIndex)
  })

  it('B6b-3o-0: burst of 20 roughly 2MiB notifications drains in order without exiting', async () => {
    const { h, transport } = await startEventChild()
    const collector = makeMessageCollector()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return false
    })
    const urls: string[] = []
    for (let i = 0; i < 10; i += 1) {
      const url = `https://a.test/?${'a'.repeat(2_000_000)}${i}`
      urls.push(url)
      transport.emit('Page.frameNavigated', { frame: { id: 'main', url } })
    }
    expect(h.app.exit).not.toHaveBeenCalled()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return true
    })
    for (let i = 0; i < 400; i += 1) {
      h.socket.emit('drain')
      await flushMicrotasks()
      const count = collector.messages.filter(
        (m) => m.header.t === 'ntf' && m.header.event === 'page.url'
      ).length
      if (count === 10) break
    }
    const pageUrls = collector.messages.filter(
      (m) => m.header.t === 'ntf' && m.header.event === 'page.url'
    )
    expect(pageUrls).toHaveLength(10)
    expect(
      pageUrls.map((m) => {
        const params = m.header.params
        if (typeof params !== 'object' || params === null || !('url' in params)) return undefined
        return params.url
      })
    ).toEqual(urls)
    expect(h.app.exit).not.toHaveBeenCalled()
  })

  it('B6b-3o-0: reply does not wait for notifications enqueued after its target sequence', async () => {
    const { h, transport } = await startEventChild()
    const collector = makeMessageCollector()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return true
    })
    let resolveOpened: () => void = () => {}
    const openedGate = new Promise<void>((resolve) => {
      resolveOpened = resolve
    })
    let pageUrlPromise: Promise<void> | undefined
    let pageUrlSettled = false
    const notifySpy = vi
      .spyOn(BrowserPipeClient.prototype, 'notify')
      .mockImplementation((event) => {
        if (event === 'page.opened') return openedGate
        const pending = new Promise<void>(() => {})
        if (event === 'page.url') {
          pageUrlPromise = pending
          void pending.then(
            () => {
              pageUrlSettled = true
            },
            () => {
              pageUrlSettled = true
            }
          )
        }
        return pending
      })
    try {
      h.socket.emit(
        'data',
        encodePipeFrame({ t: 'req', id: 60, method: 'browser.newPage', params: { timeout: 2 } })
      )
      await flushMicrotasks()
      transport.emit('Page.frameNavigated', {
        frame: { id: 'main', url: 'https://a.test/after-return' }
      })
      resolveOpened()
      await flushMicrotasks()
      await flushMicrotasks()
      expect(notifySpy.mock.calls.some((call) => call[0] === 'page.url')).toBe(true)
      expect(pageUrlPromise).toBeDefined()
      await Promise.resolve()
      expect(pageUrlSettled).toBe(false)
      const replyIndex = collector.messages.findIndex(
        (m) => m.header.t === 'res' && m.header.id === 60
      )
      expect(replyIndex).toBeGreaterThanOrEqual(0)
      const notificationIndexes = collector.messages
        .map((m, index) => ({ m, index }))
        .filter(({ m }) => m.header.t === 'ntf')
        .map(({ index }) => index)
      // All notifications in this test are mocked in notify(), so none reach the socket.
      expect(notificationIndexes).toEqual([])
    } finally {
      notifySpy.mockRestore()
    }
  })

  it('B6b-3o-0: notification queue count cap quits at 4097th queued notification', async () => {
    const { h, transport } = await startEventChild()
    h.socket.write.mockImplementation((): boolean => false)
    for (let i = 0; i < 2048; i += 1) {
      transport.emit('Page.frameNavigated', {
        frame: { id: 'main', url: `https://a.test/${i}` }
      })
    }
    expect(h.app.exit).not.toHaveBeenCalled()
    transport.emit('Page.frameNavigated', {
      frame: { id: 'main', url: 'https://a.test/overflow' }
    })
    expect(h.app.exit).toHaveBeenCalledWith(1)
  })

  it('B6b-3o-0: notification queue byte cap quits when estimated JSON reaches 64MiB', async () => {
    const { h, transport } = await startEventChild()
    h.socket.write.mockImplementation((): boolean => false)
    const url = `https://a.test/?${'a'.repeat(2_000_000)}`
    const perNotificationBytes = Buffer.byteLength(JSON.stringify({ pageId: 'p-1', url }))
    const capBytes = 64 * 1024 * 1024
    const maxNavigations = Math.floor((capBytes - 1) / (2 * perNotificationBytes))
    expect(maxNavigations).toBeGreaterThan(0)
    for (let i = 0; i < maxNavigations; i += 1) {
      transport.emit('Page.frameNavigated', { frame: { id: 'main', url } })
    }
    expect(h.app.exit).not.toHaveBeenCalled()
    transport.emit('Page.frameNavigated', { frame: { id: 'main', url } })
    expect(h.app.exit).toHaveBeenCalledWith(1)
  })
  it('B6b-3o-0: notify rejection outside quit exits with code 1', async () => {
    const { h, transport } = await startEventChild()
    const spy = vi.spyOn(BrowserPipeClient.prototype, 'notify').mockImplementation((event) => {
      if (event === 'page.url') return Promise.reject(new Error('notify failed'))
      return Promise.resolve()
    })
    try {
      transport.emit('Page.frameNavigated', {
        frame: { id: 'main', url: 'https://a.test/reject' }
      })
      await flushMicrotasks()
      await flushMicrotasks()
      expect(h.app.exit).toHaveBeenCalledTimes(1)
      expect(h.app.exit).toHaveBeenCalledWith(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('B6b-3o-0: notify rejection during quit does not exit with code 1', async () => {
    const { h, transport } = await startEventChild()
    h.socket.emit('data', encodePipeFrame({ t: 'req', id: 71, method: 'browser.quit', params: {} }))
    await flushMicrotasks()
    const spy = vi.spyOn(BrowserPipeClient.prototype, 'notify').mockImplementation((event) => {
      if (event === 'page.url') return Promise.reject(new Error('notify failed'))
      return Promise.resolve()
    })
    try {
      transport.emit('Page.frameNavigated', {
        frame: { id: 'main', url: 'https://a.test/reject-quit' }
      })
      await flushMicrotasks()
      await flushMicrotasks()
      expect(h.app.exit.mock.calls.some((call) => call[0] === 1)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('B6b-3o-0: error result reply is written after its notification while blocked', async () => {
    const { h, transport } = await startEventChild()
    const collector = makeMessageCollector()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return false
    })
    transport.onNavigate = () => {
      transport.emit('Page.frameNavigated', {
        frame: { id: 'main', url: 'https://a.test/error-page' }
      })
    }
    h.socket.emit(
      'data',
      encodePipeFrame({
        t: 'req',
        id: 70,
        method: 'page.goto',
        params: { pageId: 'p-1', url: 'https://a.test/', timeout: 2 }
      })
    )
    await flushMicrotasks()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return true
    })
    for (let i = 0; i < 40; i += 1) {
      h.socket.emit('drain')
      await flushMicrotasks()
      if (collector.messages.findIndex((m) => m.header.t === 'res' && m.header.id === 70) >= 0)
        break
    }
    const replyIndex = collector.messages.findIndex(
      (m) => m.header.t === 'res' && m.header.id === 70
    )
    expect(replyIndex).toBeGreaterThanOrEqual(0)
    const notificationIndexes = collector.messages
      .map((m, index) => ({ m, index }))
      .filter(({ m }) => m.header.t === 'ntf')
      .map(({ index }) => index)
    expect(notificationIndexes.length).toBeGreaterThan(0)
    for (const index of notificationIndexes) expect(index).toBeLessThan(replyIndex)
    const reply = collector.messages[replyIndex]
    if (reply === undefined) throw new Error('missing reply')
    const result = reply.header.result
    if (typeof result !== 'object' || result === null || !('ok' in result)) {
      throw new Error('missing result envelope')
    }
    expect(result.ok).toBe(false)
  })
  it('B6b-3o-0: client maxMessageBytes is 32MiB so a 9MiB page.content request reaches Host', async () => {
    const { h } = await startEventChild()
    const collector = makeMessageCollector()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return true
    })
    const encoded = encodePipeMessageFrames(
      {
        t: 'req',
        id: 80,
        method: 'page.content',
        params: { pageId: 'p-1', pad: 'a'.repeat(9_000_000) }
      },
      undefined,
      { groupId: 1, routeId: 80, method: 'page.content', maxMessageBytes: 32 * 1024 * 1024 }
    )
    for (const frame of encoded.frames) h.socket.emit('data', frame)
    for (let i = 0; i < 100; i += 1) {
      await flushMicrotasks()
      if (collector.messages.findIndex((m) => m.header.t === 'res' && m.header.id === 80) >= 0)
        break
    }
    const reply = collector.messages.find((m) => m.header.t === 'res' && m.header.id === 80)
    expect(reply).toBeDefined()
    if (reply === undefined) throw new Error('missing reply')
    expect(reply.header.ok).toBe(true)
    const result = reply.header.result
    if (typeof result !== 'object' || result === null || !('ok' in result)) {
      throw new Error('missing result envelope')
    }
    expect(result.ok).toBe(false)
    expect(h.app.exit).not.toHaveBeenCalled()
  })

  it('B6b-3o-0: client methodLimits enforces page.close 256KiB with message-too-large and no exit', async () => {
    const { h } = await startEventChild()
    const collector = makeMessageCollector()
    h.socket.write.mockImplementation((chunk: Buffer): boolean => {
      collector.feed(chunk)
      return true
    })
    const encoded = encodePipeMessageFrames(
      {
        t: 'req',
        id: 81,
        method: 'page.close',
        params: { pageId: 'p-1', pad: 'a'.repeat(300 * 1024) }
      },
      undefined,
      { groupId: 2, routeId: 81, method: 'page.close', maxMessageBytes: 32 * 1024 * 1024 }
    )
    for (const frame of encoded.frames) h.socket.emit('data', frame)
    await flushMicrotasks()
    await flushMicrotasks()
    const reply = collector.messages.find((m) => m.header.t === 'res' && m.header.id === 81)
    expect(reply).toBeDefined()
    if (reply === undefined) throw new Error('missing reply')
    expect(reply.header.ok).toBe(false)
    const error = reply.header.error
    if (typeof error !== 'object' || error === null || !('code' in error)) {
      throw new Error('missing pipe error')
    }
    expect(error.code).toBe('message-too-large')
    expect(h.app.exit).not.toHaveBeenCalled()
  })
})

describe('B6b-3m adaptElectronWebContents will-prevent-unload', () => {
  it('adapter registers the literal will-prevent-unload event', async () => {
    const fs = await import('node:fs')
    const url = await import('node:url')
    const here = path.dirname(url.fileURLToPath(import.meta.url))
    const source = fs.readFileSync(path.join(here, 'agentThreadBrowserChild.ts'), 'utf8')
    expect(source).toContain("onWillPreventUnload: (listener) => real.on('will-prevent-unload'")
    expect(source).toContain('loadURL: (url, options) => wc.loadURL(url, options)')
    expect(source).toContain('id: real.id')
    expect(source).toContain("real.on('show', () => listener())")
    expect(source).toContain("real.on('focus', () => listener())")
    expect(source).toContain("real.on('enter-full-screen', () => listener())")
    expect(source).toContain("real.on('enter-html-full-screen', () => listener())")
    const createIndex = source.indexOf('const createElectronHostWindow')
    const windowIndex = source.indexOf('new BrowserWindow(', createIndex)
    const guardIndex = source.indexOf(
      'installHostWindowGuards(adaptElectronGuardWindow(',
      createIndex
    )
    expect(createIndex).toBeGreaterThanOrEqual(0)
    expect(windowIndex).toBeGreaterThan(createIndex)
    expect(guardIndex).toBeGreaterThan(windowIndex)
  })
})

describe.runIf(process.platform === 'win32')('browser child on a mapped network drive', () => {
  // Windows reports the real path of C:\a as \\nas\Desktop\a.
  // An entry of `moved` stands for a link that leads that one path somewhere else.
  const actualNative = realpathSync.native
  const mapDrive = (moved: Record<string, string> = {}) =>
    vi
      .spyOn(realpathSync, 'native')
      .mockImplementation((file) =>
        (moved[String(file)] ?? String(actualNative(file))).replace(
          /^[a-z]:\\/i,
          '\\\\nas\\Desktop\\'
        )
      )
  afterEach(() => vi.restoreAllMocks())

  it('starts with an ordinary profile', () => {
    const h = setup()
    mapDrive()
    startBrowserChildRuntime(h.deps)
    expect(h.app.setPath).toHaveBeenCalledWith('userData', h.profile)
  })

  it('still refuses a profile whose real path leads elsewhere', () => {
    const h = setup()
    mapDrive({ [h.profile]: makeProfile() })
    expect(() => startBrowserChildRuntime(h.deps)).toThrow('not a canonical owned directory')
    expect(h.app.setPath).not.toHaveBeenCalled()
  })
})
