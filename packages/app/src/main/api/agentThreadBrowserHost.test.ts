import { Buffer } from 'node:buffer'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DriverError, DriverTimeoutError } from './agentThreadBrowserErrors'
import type { DialogDriver } from './agentThreadBrowserProtocol'
import type { BrowserRpcEvent } from './agentThreadBrowserRpc'
import { BrowserCdpPage } from './agentThreadBrowserCdpPage'
import { BrowserCdpSession } from './agentThreadBrowserCdpSession'
import type { OpenedHostPage } from './agentThreadBrowserHostCdp'
import {
  BROWSER_HOST_PARTITION,
  BROWSER_HOST_WEBRTC_POLICY,
  createBrowserHost,
  type BrowserHostApp,
  type BrowserHostDownloadItem,
  type BrowserHostEvent,
  type BrowserHostProxyConfig,
  type BrowserHostSession,
  type BrowserHostWebContents
} from './agentThreadBrowserHost'
import type { PipeHandlerContext, PipeHandlerResult } from './agentThreadBrowserPipeClient'
import { BROWSER_RPC_METHOD_LIMITS, parseRpcResult } from './agentThreadBrowserRpc'
import type { HostNativeImage, HostNativeImageFactory } from './agentThreadBrowserHostPorts'
import { BROWSER_PIPE_PING_METHOD, BROWSER_PIPE_PING_RESULT } from './agentThreadBrowserPipeClient'

const makeFakeNativeImage = () => ({
  isEmpty: () => false,
  getSize: () => ({ width: 1, height: 1 }),
  resize: () => makeFakeNativeImage(),
  toPNG: () => new Uint8Array(),
  toJPEG: () => new Uint8Array()
})

const listenerEvent = (): BrowserHostEvent & { prevented: boolean } => {
  const event = {
    prevented: false,
    preventDefault() {
      event.prevented = true
    }
  }
  return event
}

class FakeApp implements BrowserHostApp {
  switches: Array<{ name: string; value?: string }> = []
  windowAllClosedListener?: () => void
  webContentsListener?: (wc: BrowserHostWebContents) => void
  readyResolve: () => void = () => {}
  appendSwitch(name: string, value?: string): void {
    if (value === undefined) this.switches.push({ name })
    else this.switches.push({ name, value })
  }
  onWebContentsCreated(listener: (wc: BrowserHostWebContents) => void): void {
    this.webContentsListener = listener
  }
  onWindowAllClosed(listener: () => void): void {
    this.windowAllClosedListener = listener
  }
  whenReady(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.readyResolve = resolve
    })
  }
  metrics: Array<{ pid: number; type: string }> = []
  metricsThrow = false
  getAppMetrics(): readonly { pid: number; type: string }[] {
    if (this.metricsThrow) throw new Error('metrics failed')
    return this.metrics
  }
  emitWebContents(wc: BrowserHostWebContents): void {
    if (this.webContentsListener !== undefined) this.webContentsListener(wc)
  }
  emitWindowAllClosed(): void {
    if (this.windowAllClosedListener !== undefined) this.windowAllClosedListener()
  }
}

class FakeSession implements BrowserHostSession {
  proxyCalls: BrowserHostProxyConfig[] = []
  proxyImpl: (config: BrowserHostProxyConfig) => Promise<void> = async () => {}
  permissionRequest?: (wc: unknown, permission: string, cb: (granted: boolean) => void) => void
  permissionCheck?: (wc: unknown, permission: string, origin: string, details: unknown) => boolean
  devicePermission?: (details: unknown) => boolean
  displayMediaCalls = 0
  loginRegistered = false
  hidListener?: (
    event: BrowserHostEvent,
    details: unknown,
    callback: (deviceId?: string) => void
  ) => void
  serialListener?: (
    event: BrowserHostEvent,
    portList: unknown,
    webContents: unknown,
    callback: (portId: string) => void
  ) => void
  usbListener?: (
    event: BrowserHostEvent,
    details: unknown,
    callback: (deviceId?: string) => void
  ) => void
  cookiesImpl: () => Promise<unknown> = () => Promise.resolve([])
  getCookies(): Promise<unknown> {
    return this.cookiesImpl()
  }
  willDownloadListener?: (
    event: BrowserHostEvent,
    item: BrowserHostDownloadItem,
    webContents: { id: number }
  ) => void
  onWillDownload(
    listener: (
      event: BrowserHostEvent,
      item: BrowserHostDownloadItem,
      webContents: { id: number }
    ) => void
  ): void {
    this.willDownloadListener = listener
  }
  setProxy(config: BrowserHostProxyConfig): Promise<void> {
    this.proxyCalls.push(config)
    return this.proxyImpl(config)
  }
  setPermissionRequestHandler(
    handler: (wc: unknown, permission: string, callback: (granted: boolean) => void) => void
  ): void {
    this.permissionRequest = handler
  }
  setPermissionCheckHandler(
    handler: (wc: unknown, permission: string, origin: string, details: unknown) => boolean
  ): void {
    this.permissionCheck = handler
  }
  setDevicePermissionHandler(handler: (details: unknown) => boolean): void {
    this.devicePermission = handler
  }
  setDisplayMediaRequestHandler(
    handler: (request: unknown, callback: (streams: Record<string, unknown>) => void) => void
  ): void {
    void handler
    this.displayMediaCalls += 1
  }
  onSelectHidDevice(
    listener: (
      event: BrowserHostEvent,
      details: unknown,
      callback: (deviceId?: string) => void
    ) => void
  ): void {
    this.hidListener = listener
  }
  onSelectSerialPort(
    listener: (
      event: BrowserHostEvent,
      portList: unknown,
      webContents: unknown,
      callback: (portId: string) => void
    ) => void
  ): void {
    this.serialListener = listener
  }
  onSelectUsbDevice(
    listener: (
      event: BrowserHostEvent,
      details: unknown,
      callback: (deviceId?: string) => void
    ) => void
  ): void {
    this.usbListener = listener
  }
}

class FakeWebContents implements BrowserHostWebContents {
  readonly id: number
  policies: string[] = []
  constructor(id = 1) {
    this.id = id
  }
  openHandler?: (details: unknown) => { action: 'deny' }
  willAttachListener?: (event: BrowserHostEvent) => void
  willPreventUnloadListener?: (event: BrowserHostEvent) => void
  bluetoothListener?: (
    event: BrowserHostEvent,
    devices: readonly unknown[],
    callback: (deviceId: string) => void
  ) => void
  setWebRTCIPHandlingPolicy(policy: string): void {
    this.policies.push(policy)
  }
  setWindowOpenHandler(handler: (details: unknown) => { action: 'deny' }): void {
    this.openHandler = handler
  }
  onWillAttachWebview(listener: (event: BrowserHostEvent) => void): void {
    this.willAttachListener = listener
  }
  onWillPreventUnload(listener: (event: BrowserHostEvent) => void): void {
    this.willPreventUnloadListener = listener
  }
  onSelectBluetoothDevice(
    listener: (
      event: BrowserHostEvent,
      devices: readonly unknown[],
      callback: (deviceId: string) => void
    ) => void
  ): void {
    this.bluetoothListener = listener
  }
  emitWillAttach(event: BrowserHostEvent): void {
    if (this.willAttachListener !== undefined) this.willAttachListener(event)
  }
  emitWillPreventUnload(event: BrowserHostEvent): void {
    if (this.willPreventUnloadListener !== undefined) this.willPreventUnloadListener(event)
  }
  emitBluetooth(
    event: BrowserHostEvent,
    devices: readonly unknown[],
    callback: (deviceId: string) => void
  ): void {
    if (this.bluetoothListener !== undefined) this.bluetoothListener(event, devices, callback)
  }
}

const makeHarness = () => {
  const app = new FakeApp()
  const session = new FakeSession()
  const partitionCalls: string[] = []
  const mkdirCalls: Array<{ dir: string; options: { recursive: true } }> = []
  const host = createBrowserHost({
    app,
    notify: () => undefined,
    openPage: async () => {
      throw new Error('unused')
    },
    profileRoot: '/profile-root',
    fromPartition: (partition) => {
      partitionCalls.push(partition)
      return session
    },
    mkdirSync: (dir, options) => {
      mkdirCalls.push({ dir, options })
    }
  })
  return { app, session, partitionCalls, mkdirCalls, host }
}

const rpcContext = (): PipeHandlerContext => {
  const controller = new AbortController()
  return { id: 1, body: Buffer.alloc(0), signal: controller.signal, isCancelled: () => false }
}

const call = async (
  host: ReturnType<typeof makeHarness>['host'],
  method: string,
  params: unknown,
  context: PipeHandlerContext = rpcContext()
): Promise<PipeHandlerResult> => {
  const handler = host.handlers[method]
  if (handler === undefined) throw new Error(`missing handler ${method}`)
  return await handler(params, context)
}

describe('B6b-2 segment 1: host skeleton and configure', () => {
  it('registers early switches, empty window-all-closed and web-contents-created before ready', () => {
    const h = makeHarness()
    expect(h.app.switches).toEqual([
      { name: 'disable-quic' },
      { name: 'force-webrtc-ip-handling-policy', value: 'disable_non_proxied_udp' }
    ])
    expect(h.app.windowAllClosedListener).toBeDefined()
    expect(h.app.webContentsListener).toBeDefined()
    expect(() => h.app.emitWindowAllClosed()).not.toThrow()
    expect(h.partitionCalls).toEqual([])
  })

  it('hardens every webContents: WebRTC, deny window handler, webview and bluetooth cancellation', () => {
    const h = makeHarness()
    const wc = new FakeWebContents()
    h.app.emitWebContents(wc)
    expect(wc.policies).toEqual([BROWSER_HOST_WEBRTC_POLICY])
    expect(wc.openHandler).toBeDefined()
    if (wc.openHandler !== undefined)
      expect(wc.openHandler({ url: 'https://example.test/' })).toEqual({ action: 'deny' })
    const webviewEvent = listenerEvent()
    wc.emitWillAttach(webviewEvent)
    expect(webviewEvent.prevented).toBe(true)
    const bluetoothEvent = listenerEvent()
    const selected: string[] = []
    wc.emitBluetooth(bluetoothEvent, [], (id: string) => selected.push(id))
    expect(bluetoothEvent.prevented).toBe(true)
    expect(selected).toEqual([''])
  })

  it('web-contents-created auto-accepts beforeunload via will-prevent-unload preventDefault', () => {
    const h = makeHarness()
    const wc = new FakeWebContents()
    h.app.emitWebContents(wc)
    const event = listenerEvent()
    wc.emitWillPreventUnload(event)
    expect(event.prevented).toBe(true)
  })

  it('creates non-persistent partition after ready and rejects permissions/devices/login on the same session', async () => {
    const h = makeHarness()
    expect(h.partitionCalls).toEqual([])
    h.app.readyResolve()
    await h.host.ready()
    expect(h.partitionCalls).toEqual([BROWSER_HOST_PARTITION])
    expect(h.host.currentSession()).toBe(h.session)
    expect(h.session.permissionRequest).toBeDefined()
    if (h.session.permissionRequest !== undefined) {
      const grants: boolean[] = []
      h.session.permissionRequest({}, 'media', (granted) => grants.push(granted))
      expect(grants).toEqual([false])
    }
    expect(h.session.permissionCheck).toBeDefined()
    if (h.session.permissionCheck !== undefined) {
      expect(h.session.permissionCheck({}, 'media', 'https://x.test', {})).toBe(false)
    }
    expect(h.session.devicePermission).toBeDefined()
    if (h.session.devicePermission !== undefined) expect(h.session.devicePermission({})).toBe(false)
    expect(h.session.displayMediaCalls).toBe(0)
    const hidEvent = listenerEvent()
    const hidCallbacks: Array<string | undefined> = []
    if (h.session.hidListener !== undefined)
      h.session.hidListener(hidEvent, {}, (id?: string) => hidCallbacks.push(id))
    expect(hidEvent.prevented).toBe(true)
    expect(hidCallbacks).toEqual([undefined])
    const serialEvent = listenerEvent()
    const serialCallbacks: string[] = []
    if (h.session.serialListener !== undefined)
      h.session.serialListener(serialEvent, [], {}, (id: string) => serialCallbacks.push(id))
    expect(serialEvent.prevented).toBe(true)
    expect(serialCallbacks).toEqual([''])
    const usbEvent = listenerEvent()
    const usbCallbacks: Array<string | undefined> = []
    if (h.session.usbListener !== undefined)
      h.session.usbListener(usbEvent, {}, (id?: string) => usbCallbacks.push(id))
    expect(usbEvent.prevented).toBe(true)
    expect(usbCallbacks).toEqual([undefined])
    expect(h.session.loginRegistered).toBe(false)
  })

  it('ping unchanged; before configure all methods except configure/quit/ping return not configured', async () => {
    const h = makeHarness()
    expect(await call(h.host, BROWSER_PIPE_PING_METHOD, undefined)).toEqual({
      result: BROWSER_PIPE_PING_RESULT
    })
    expect(
      await call(h.host, 'download.saveAs', { downloadId: 'd1', path: '/tmp/x' })
    ).toMatchObject({
      result: { ok: false, error: { message: 'browser is not configured' } }
    })
    expect(await call(h.host, 'page.title', { timeout: -1 })).toMatchObject({
      result: { ok: false, error: { message: 'the call failed' } }
    })
    expect(await call(h.host, 'browser.quit', {})).toEqual({
      result: { ok: true, value: null }
    })
  })

  it('configure sets proxy/creates downloads/saves viewport; later calls fail with call failed', async () => {
    const h = makeHarness()
    h.app.readyResolve()
    const out = await call(h.host, 'browser.configure', {
      proxyPort: 4321,
      viewport: { width: 800, height: 600 }
    })
    expect(out).toEqual({ result: { ok: true, value: { ok: true } } })
    expect(h.session.proxyCalls).toEqual([
      {
        mode: 'fixed_servers',
        proxyRules: 'http://127.0.0.1:4321',
        proxyBypassRules: '<-loopback>'
      }
    ])
    expect(h.mkdirCalls).toEqual([
      { dir: path.join('/profile-root', 'downloads'), options: { recursive: true } }
    ])
    expect(h.host.isConfigured()).toBe(true)
    expect(h.host.currentViewport()).toEqual({ width: 800, height: 600 })
    expect(await call(h.host, 'download.cancel', { downloadId: 'd1' })).toMatchObject({
      result: { ok: false, error: { message: 'the call failed' } }
    })
  })

  it('configure rejects aborted, port 0, setProxy failure and allows retry; duplicates rejected', async () => {
    const h = makeHarness()
    h.app.readyResolve()
    expect(
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 },
        aborted: true
      })
    ).toMatchObject({ result: { ok: false, error: { message: 'the call was cancelled' } } })
    expect(h.session.proxyCalls).toEqual([])
    expect(
      await call(h.host, 'browser.configure', {
        proxyPort: 0,
        viewport: { width: 800, height: 600 }
      })
    ).toMatchObject({ result: { ok: false, error: { message: 'the call failed' } } })
    expect(h.session.proxyCalls).toEqual([])
    expect(h.host.isConfigured()).toBe(false)
    let rejectOnce = true
    h.session.proxyImpl = async () => {
      if (rejectOnce) {
        rejectOnce = false
        throw new Error('proxy failed')
      }
    }
    expect(
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
    ).toMatchObject({ result: { ok: false, error: { message: 'the call failed' } } })
    expect(h.host.isConfigured()).toBe(false)
    expect(
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
    ).toEqual({ result: { ok: true, value: { ok: true } } })
    expect(
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
    ).toMatchObject({ result: { ok: false, error: { message: 'browser is already configured' } } })
  })

  it('rejects concurrent configure while first is in flight and map errors to DriverError envelope', async () => {
    const app = new FakeApp()
    const session = new FakeSession()
    let releaseProxy: () => void = () => {}
    session.proxyImpl = () =>
      new Promise<void>((resolve) => {
        releaseProxy = resolve
      })
    const host = createBrowserHost({
      app,
      notify: () => undefined,
      openPage: async () => {
        throw new Error('unused')
      },
      profileRoot: '/profile-root',
      fromPartition: () => session,
      mkdirSync: () => undefined
    })
    app.readyResolve()
    const first = call(host, 'browser.configure', {
      proxyPort: 4321,
      viewport: { width: 800, height: 600 }
    })
    await new Promise((r) => setImmediate(r))
    expect(
      await call(host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
    ).toMatchObject({ result: { ok: false, error: { message: 'browser is already configured' } } })
    releaseProxy()
    expect(await first).toEqual({ result: { ok: true, value: { ok: true } } })
    expect(session.proxyCalls).toHaveLength(1)
    const encoded = await call(host, 'download.cancel', { downloadId: 'd1' })
    expect(encoded.result).toMatchObject({
      ok: false,
      error: { tag: 'DriverError', message: 'the call failed' }
    })
    expect(DriverError).toBeDefined()
  })

  const makeOpenedHostPage = (id = 101): OpenedHostPage & { fireDestroyed(): void } => {
    const transport = { send: async () => ({}), subscribe: () => () => {} }
    const cdpSession = new BrowserCdpSession({ transport })
    const page = new BrowserCdpPage(cdpSession)
    let destroyedHandlers: Array<() => void> = []
    const registerDestroyed = (listener: () => void): (() => void) => {
      destroyedHandlers.push(listener)
      return () => {
        destroyedHandlers = destroyedHandlers.filter((item) => item !== listener)
      }
    }
    const webContents = {
      id,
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
      onDestroyed: (listener: () => void) => registerDestroyed(listener),
      capturePage: async () => makeFakeNativeImage(),
      isDestroyed: () => false,
      close: () => undefined,
      on: (_event: 'destroyed', listener: () => void) => registerDestroyed(listener),
      removeListener: (_event: 'destroyed', listener: () => void) => {
        destroyedHandlers = destroyedHandlers.filter((item) => item !== listener)
      }
    }
    return {
      window: { isVisible: () => false, isFocused: () => false, destroy: () => undefined },
      webContents,
      cdpSession,
      page,
      fireDestroyed: () => {
        for (const handler of [...destroyedHandlers]) handler()
      }
    }
  }

  const makeNewPageHost = (
    openPage: (o: {
      viewport: { width: number; height: number }
      signal: AbortSignal
      timeoutMs: number
    }) => Promise<OpenedHostPage>,
    onNotify?: (event: string) => void
  ) => {
    const app = new FakeApp()
    const session = new FakeSession()
    const host = createBrowserHost({
      app,
      profileRoot: '/profile-root',
      fromPartition: () => session,
      mkdirSync: () => undefined,
      openPage,
      notify: (event) => onNotify?.(event)
    })
    app.readyResolve()
    return { app, session, host }
  }

  describe('B6b-2b-1c Host newPage routing', () => {
    it('configure then newPage uses saved viewport and emits page.opened before reply', async () => {
      const log: string[] = []
      let receivedViewport: { width: number; height: number } | undefined
      let receivedTimeout: number | undefined
      let receivedSignal: AbortSignal | undefined
      const opened = makeOpenedHostPage()
      const app = new FakeApp()
      const session = new FakeSession()
      const host = createBrowserHost({
        app,
        profileRoot: '/profile-root',
        fromPartition: () => session,
        mkdirSync: () => undefined,
        notify: (event) => {
          log.push(`notify:${event}`)
        },
        openPage: async (options) => {
          log.push('openPage')
          receivedViewport = options.viewport
          receivedTimeout = options.timeoutMs
          receivedSignal = options.signal
          return opened
        }
      })
      app.readyResolve()
      await host.ready()
      await call(host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 640, height: 480 }
      })
      const result = await call(host, 'browser.newPage', { timeout: 2 })
      log.push('reply')
      expect(result).toEqual({
        result: { ok: true, value: { pageId: 'p-1', url: 'about:blank' } }
      })
      expect(receivedViewport).toEqual({ width: 640, height: 480 })
      expect(receivedTimeout).toBe(2000)
      expect(receivedSignal).toBeInstanceOf(AbortSignal)
      expect(log).toEqual(['openPage', 'notify:page.opened', 'reply'])
    })

    it('newPage before configure returns browser is not configured without calling openPage', async () => {
      let calls = 0
      const h = makeNewPageHost(async () => {
        calls += 1
        return makeOpenedHostPage()
      })
      expect(await call(h.host, 'browser.newPage', { timeout: 2 })).toMatchObject({
        result: { ok: false, error: { tag: 'DriverError', message: 'browser is not configured' } }
      })
      expect(calls).toBe(0)
    })

    it.each([
      [
        'DriverTimeoutError',
        new DriverTimeoutError('timed out'),
        'DriverTimeoutError',
        'timed out'
      ],
      ['plain', new Error('secret /path'), 'DriverError', 'the call failed']
    ] as const)('openPage rejection %s maps correctly', async (_kind, error, tag, message) => {
      const h = makeNewPageHost(async () => Promise.reject(error))
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 640, height: 480 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      expect(out).toMatchObject({ result: { ok: false, error: { tag, message } } })
      if (_kind === 'plain') expect(JSON.stringify(out)).not.toContain('secret')
    })
  })
  const pngHeader = (width: number, height: number, extra = 0): Uint8Array => {
    const bytes = Buffer.alloc(24 + extra)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
    bytes.writeUInt32BE(13, 8)
    bytes.write('IHDR', 12, 'ascii')
    bytes.writeUInt32BE(width, 16)
    bytes.writeUInt32BE(height, 20)
    return new Uint8Array(bytes)
  }

  const makeDownscaleHost = async (factory: HostNativeImageFactory) => {
    const app = new FakeApp()
    const session = new FakeSession()
    const host = createBrowserHost({
      app,
      profileRoot: '/profile-root',
      fromPartition: () => session,
      mkdirSync: () => undefined,
      notify: () => undefined,
      openPage: async () => {
        throw new Error('unused')
      },
      nativeImage: factory
    })
    app.readyResolve()
    await host.ready()
    await call(host, 'browser.configure', {
      proxyPort: 4321,
      viewport: { width: 800, height: 600 }
    })
    return host
  }

  const bodyContext = (body: Uint8Array): PipeHandlerContext => {
    const controller = new AbortController()
    return {
      id: 1,
      body: Buffer.from(body),
      signal: controller.signal,
      isCancelled: () => false
    }
  }

  describe('B6b-3b-2 image.downscale', () => {
    const img = (
      width: number,
      height: number,
      empty = false,
      fail?: 'driver' | 'plain'
    ): HostNativeImage => ({
      isEmpty: () => empty,
      getSize: () => ({ width, height }),
      resize: (options) => {
        if (fail === 'driver') throw new DriverError('the call failed', { detail: 'driver-detail' })
        if (fail === 'plain') throw new Error('secret /path')
        void options
        return img(65, 65)
      },
      toPNG: () => new Uint8Array(),
      toJPEG: () => new Uint8Array([1, 2, 3, 4, 5])
    })

    it.each([
      ['null result', 'empty'],
      ['success bytes/body', 'success'],
      ['DriverError passthrough', 'driver'],
      ['other error -> the call failed', 'plain']
    ] as const)('image.downscale %s', async (_name, kind) => {
      let decodes = 0
      let resized = 0
      const factory: HostNativeImageFactory = {
        createFromBuffer: () => {
          decodes += 1
          if (kind === 'empty') return img(400, 300, true)
          if (kind === 'driver') return img(400, 300, false, 'driver')
          if (kind === 'plain') return img(400, 300, false, 'plain')
          const base = img(400, 300)
          return {
            ...base,
            resize: (options) => {
              resized += 1
              void options
              return img(65, 65)
            }
          }
        }
      }
      const host = await makeDownscaleHost(factory)
      const data = pngHeader(400, 300, 1000)
      const out = await call(host, 'image.downscale', { maxBytes: 500 }, bodyContext(data))
      const value = out.result
      if (kind === 'empty') {
        expect(out).toEqual({ result: { ok: true, value: { bytes: null } } })
        expect(parseRpcResult('image.downscale', value, 0)).toEqual({
          ok: true,
          value: { bytes: null }
        })
        expect(decodes).toBe(1)
      } else if (kind === 'success') {
        const bodyLen = out.body?.byteLength ?? 0
        expect(out.result).toEqual({ ok: true, value: { bytes: 5 } })
        expect(bodyLen).toBe(5)
        expect(parseRpcResult('image.downscale', value, bodyLen)).toEqual({
          ok: true,
          value: { bytes: 5 }
        })
        expect(decodes).toBe(1)
        expect(resized).toBe(1)
      } else if (kind === 'driver') {
        expect(out).toMatchObject({
          result: {
            ok: false,
            error: { tag: 'DriverError', message: 'the call failed', detail: 'driver-detail' }
          }
        })
        expect(parseRpcResult('image.downscale', value, 0)).toMatchObject({ ok: false })
        expect(decodes).toBe(1)
      } else {
        expect(out).toMatchObject({
          result: { ok: false, error: { tag: 'DriverError', message: 'the call failed' } }
        })
        expect(JSON.stringify(out)).not.toContain('secret')
      }
    })

    it('image.downscale aborted before decode and unconfigured before decode', async () => {
      let decodes = 0
      const factory: HostNativeImageFactory = {
        createFromBuffer: () => {
          decodes += 1
          return img(1, 1, true)
        }
      }
      const host = await makeDownscaleHost(factory)
      const aborted = await call(
        host,
        'image.downscale',
        { maxBytes: 10, aborted: true },
        bodyContext(pngHeader(1, 1))
      )
      expect(aborted).toMatchObject({
        result: { ok: false, error: { message: 'the call was cancelled' } }
      })
      expect(decodes).toBe(0)
      const app = new FakeApp()
      const session = new FakeSession()
      const unconfigured = createBrowserHost({
        app,
        profileRoot: '/profile-root',
        fromPartition: () => session,
        mkdirSync: () => undefined,
        notify: () => undefined,
        openPage: async () => {
          throw new Error('unused')
        },
        nativeImage: factory
      })
      app.readyResolve()
      await unconfigured.ready()
      const out = await call(
        unconfigured,
        'image.downscale',
        { maxBytes: 10 },
        bodyContext(pngHeader(1, 1))
      )
      expect(out).toMatchObject({
        result: { ok: false, error: { message: 'browser is not configured' } }
      })
      expect(decodes).toBe(0)
    })

    it('two downscale requests create separate backends and decode each request', async () => {
      let decodes = 0
      const factory: HostNativeImageFactory = {
        createFromBuffer: () => {
          decodes += 1
          return img(2, 2, true)
        }
      }
      const host = await makeDownscaleHost(factory)
      const data = pngHeader(2, 2)
      const first = await call(host, 'image.downscale', { maxBytes: 10 }, bodyContext(data))
      const second = await call(host, 'image.downscale', { maxBytes: 10 }, bodyContext(data))
      expect(first.result).toMatchObject({ ok: true })
      expect(second.result).toMatchObject({ ok: true })
      expect(decodes).toBe(2)
    })
  })
  describe('B6b-3c page method dispatch', () => {
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })

    it.each(['page.title', 'page.goto', 'page.history', 'page.waitForLoad'] as const)(
      '%s success: exact CdpPage args, context.signal passthrough, parseRpcResult',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const controller = new AbortController()
        const seen: unknown[] = []
        let signal: AbortSignal | undefined
        if (method === 'page.title') {
          vi.spyOn(opened.page, 'title').mockImplementation(async (timeout, options) => {
            seen.push(timeout)
            signal = options?.signal
            return 'Hello'
          })
        } else if (method === 'page.goto') {
          vi.spyOn(opened.page, 'goto').mockImplementation(async (url, timeout, options) => {
            seen.push(url, timeout)
            signal = options?.signal
            return { url, status: 200, blocked: null, download: false }
          })
        } else if (method === 'page.history') {
          vi.spyOn(opened.page, 'history').mockImplementation(async (step, timeout, options) => {
            seen.push(step, timeout)
            signal = options?.signal
            return null
          })
        } else {
          vi.spyOn(opened.page, 'waitForLoad').mockImplementation(async (timeout, options) => {
            seen.push(timeout)
            signal = options?.signal
          })
        }
        const params =
          method === 'page.goto'
            ? { pageId, url: 'https://x.test/', timeout: 3 }
            : method === 'page.history'
              ? { pageId, step: 'back', timeout: 3 }
              : { pageId, timeout: 3 }
        const out = await call(host, method, params, ctx(controller.signal))
        expect(signal).toBe(controller.signal)
        if (method === 'page.title') {
          expect(seen).toEqual([3])
          expect(out.result).toEqual({ ok: true, value: { title: 'Hello' } })
        } else if (method === 'page.goto') {
          expect(seen).toEqual(['https://x.test/', 3])
          expect(out.result).toEqual({
            ok: true,
            value: { url: 'https://x.test/', status: 200, blocked: null, download: false }
          })
        } else if (method === 'page.history') {
          expect(seen).toEqual(['back', 3])
          expect(out.result).toEqual({ ok: true, value: null })
        } else {
          expect(seen).toEqual([3])
          expect(out.result).toEqual({ ok: true, value: null })
        }
        const bodyLen = out.body?.byteLength ?? 0
        expect(parseRpcResult(method, out.result, bodyLen).ok).toBe(true)
      }
    )

    it.each(['page.title', 'page.goto', 'page.history', 'page.waitForLoad'] as const)(
      '%s missing pageId target returns PageClosedError(the tab was closed)',
      async (method) => {
        const { host } = await openDispatch()
        const params =
          method === 'page.goto'
            ? { pageId: 'p-missing', url: 'https://x.test/', timeout: 1 }
            : method === 'page.history'
              ? { pageId: 'p-missing', step: 'back', timeout: 1 }
              : { pageId: 'p-missing', timeout: 1 }
        const out = await call(host, method, params, ctx(new AbortController().signal))
        expect(out.result).toMatchObject({
          ok: false,
          error: { tag: 'PageClosedError', message: 'the tab was closed' }
        })
      }
    )

    it.each(['page.title', 'page.goto', 'page.history', 'page.waitForLoad'] as const)(
      '%s aborted:true passes an already aborted signal',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        let signal: AbortSignal | undefined
        if (method === 'page.title') {
          vi.spyOn(opened.page, 'title').mockImplementation(async (_t, o) => {
            signal = o?.signal
            return 'x'
          })
        } else if (method === 'page.goto') {
          vi.spyOn(opened.page, 'goto').mockImplementation(async (_u, _t, o) => {
            signal = o?.signal
            return { url: 'u', status: null, blocked: null, download: false }
          })
        } else if (method === 'page.history') {
          vi.spyOn(opened.page, 'history').mockImplementation(async (_s, _t, o) => {
            signal = o?.signal
            return null
          })
        } else {
          vi.spyOn(opened.page, 'waitForLoad').mockImplementation(async (_t, o) => {
            signal = o?.signal
          })
        }
        const params =
          method === 'page.goto'
            ? { pageId, url: 'https://x.test/', timeout: 1, aborted: true }
            : method === 'page.history'
              ? { pageId, step: 'back', timeout: 1, aborted: true }
              : { pageId, timeout: 1, aborted: true }
        await call(host, method, params, ctx(new AbortController().signal))
        expect(signal?.aborted).toBe(true)
      }
    )

    it('page.title DriverTimeoutError preserves tag/text; plain Error maps to call failed without secret', async () => {
      const { host, opened, pageId } = await openDispatch()
      const spy = vi
        .spyOn(opened.page, 'title')
        .mockRejectedValueOnce(new DriverTimeoutError('timed out'))
      expect(
        await call(host, 'page.title', { pageId, timeout: 1 }, ctx(new AbortController().signal))
      ).toMatchObject({
        result: { ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } }
      })
      spy.mockRejectedValueOnce(new Error('secret /path'))
      const out = await call(
        host,
        'page.title',
        { pageId, timeout: 1 },
        ctx(new AbortController().signal)
      )
      expect(out).toMatchObject({
        result: { ok: false, error: { tag: 'DriverError', message: 'the call failed' } }
      })
      expect(JSON.stringify(out)).not.toContain('secret')
    })

    it('long page.title fails self-check without closing browser and Host still works', async () => {
      const { host, opened, pageId } = await openDispatch()
      const spy = vi.spyOn(opened.page, 'title')
      spy.mockResolvedValueOnce('a'.repeat(16_777_217))
      spy.mockResolvedValueOnce('ok')
      const first = await call(
        host,
        'page.title',
        { pageId, timeout: 1 },
        ctx(new AbortController().signal)
      )
      expect(first).toMatchObject({
        result: {
          ok: false,
          error: {
            tag: 'DriverError',
            message: 'the call failed',
            detail: 'the result exceeded the browser RPC limits'
          }
        }
      })
      const second = await call(
        host,
        'page.title',
        { pageId, timeout: 1 },
        ctx(new AbortController().signal)
      )
      expect(second.result).toEqual({ ok: true, value: { title: 'ok' } })
    })
  })
  describe('B6b-3d read methods', () => {
    const methods = ['page.snapshot', 'page.content', 'page.refCount', 'page.evaluate'] as const
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })
    const stub = (
      opened: ReturnType<typeof makeOpenedHostPage>,
      method: (typeof methods)[number],
      received: unknown[],
      captured: { signal?: AbortSignal }
    ) => {
      if (method === 'page.snapshot') {
        vi.spyOn(opened.page, 'snapshot').mockImplementation(async (timeout, boxes, options) => {
          received.push(timeout, boxes)
          captured.signal = options?.signal
          return 'snap'
        })
      } else if (method === 'page.content') {
        vi.spyOn(opened.page, 'content').mockImplementation(async (maxChars, timeout, options) => {
          received.push(maxChars, timeout)
          captured.signal = options?.signal
          return { html: '<html/>', text: 't', htmlChars: 7, textChars: 1, passwords: ['pw'] }
        })
      } else if (method === 'page.refCount') {
        vi.spyOn(opened.page, 'refCount').mockImplementation(async (ref, timeout, options) => {
          received.push(ref, timeout)
          captured.signal = options?.signal
          return 2
        })
      } else {
        vi.spyOn(opened.page, 'evaluate').mockImplementation(async (expression, arg, options) => {
          received.push(expression, arg, options?.ref)
          captured.signal = options?.signal
          return { raw: [1, 'x'] }
        })
      }
    }
    const paramsFor = (method: (typeof methods)[number], pageId: string, extra = {}) =>
      method === 'page.snapshot'
        ? { pageId, boxes: true, timeout: 3, ...extra }
        : method === 'page.content'
          ? { pageId, maxChars: 100, timeout: 3, ...extra }
          : method === 'page.refCount'
            ? { pageId, ref: 'e1', timeout: 3, ...extra }
            : { pageId, expression: '() => 1', arg: { a: 1 }, ref: null, timeout: 3, ...extra }

    it.each(methods)(
      '%s success: params exact, result passthrough, parseRpcResult',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const controller = new AbortController()
        const received: unknown[] = []
        const captured: { signal?: AbortSignal } = {}
        stub(opened, method, received, captured)
        const out = await call(host, method, paramsFor(method, pageId), ctx(controller.signal))
        expect(captured.signal).toBe(controller.signal)
        if (method === 'page.snapshot') {
          expect(received).toEqual([3, true])
          expect(out.result).toEqual({ ok: true, value: { snapshot: 'snap' } })
        } else if (method === 'page.content') {
          expect(received).toEqual([100, 3])
          expect(out.result).toEqual({
            ok: true,
            value: { html: '<html/>', text: 't', htmlChars: 7, textChars: 1, passwords: ['pw'] }
          })
        } else if (method === 'page.refCount') {
          expect(received).toEqual(['e1', 3])
          expect(out.result).toEqual({ ok: true, value: { count: 2 } })
        } else {
          expect(received).toEqual(['() => 1', { a: 1 }, null])
          expect(out.result).toEqual({ ok: true, value: { raw: [1, 'x'] } })
        }
        const bodyLen = out.body?.byteLength ?? 0
        expect(parseRpcResult(method, out.result, bodyLen).ok).toBe(true)
      }
    )

    it.each(methods)('%s missing page returns PageClosedError', async (method) => {
      const { host } = await openDispatch()
      const out = await call(
        host,
        method,
        paramsFor(method, 'p-missing'),
        ctx(new AbortController().signal)
      )
      expect(out.result).toMatchObject({
        ok: false,
        error: { tag: 'PageClosedError', message: 'the tab was closed' }
      })
    })

    it.each(methods)('%s aborted:true passes already aborted signal', async (method) => {
      const { host, opened, pageId } = await openDispatch()
      const received: unknown[] = []
      const captured: { signal?: AbortSignal } = {}
      stub(opened, method, received, captured)
      await call(
        host,
        method,
        paramsFor(method, pageId, { aborted: true }),
        ctx(new AbortController().signal)
      )
      expect(captured.signal?.aborted).toBe(true)
    })

    it.each(methods)(
      '%s DriverError preserved; plain Error maps to call failed',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const received: unknown[] = []
        const captured: { signal?: AbortSignal } = {}
        stub(opened, method, received, captured)
        const page = opened.page
        const target =
          method === 'page.snapshot'
            ? vi.spyOn(page, 'snapshot')
            : method === 'page.content'
              ? vi.spyOn(page, 'content')
              : method === 'page.refCount'
                ? vi.spyOn(page, 'refCount')
                : vi.spyOn(page, 'evaluate')
        target.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
        const first = await call(
          host,
          method,
          paramsFor(method, pageId),
          ctx(new AbortController().signal)
        )
        expect(first).toMatchObject({
          result: { ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } }
        })
        target.mockRejectedValueOnce(new Error('secret /path'))
        const second = await call(
          host,
          method,
          paramsFor(method, pageId),
          ctx(new AbortController().signal)
        )
        expect(second).toMatchObject({
          result: { ok: false, error: { tag: 'DriverError', message: 'the call failed' } }
        })
        expect(JSON.stringify(second)).not.toContain('secret')
      }
    )
  })
  describe('B6b-3e methods', () => {
    const methods = [
      'page.probe',
      'page.frameViews',
      'page.waitForText',
      'page.screenshot'
    ] as const
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })
    const paramsFor = (method: (typeof methods)[number], pageId: string, extra = {}) =>
      method === 'page.probe'
        ? { pageId, script: '() => 1', timeout: 3, ...extra }
        : method === 'page.frameViews'
          ? { pageId, refs: ['e1'], timeout: 3, ...extra }
          : method === 'page.waitForText'
            ? { pageId, text: 'hello', gone: true, timeout: 3, ...extra }
            : {
                pageId,
                ref: 'e1',
                fullPage: true,
                maxHeight: 999,
                imageType: 'jpeg',
                timeout: 3,
                ...extra
              }
    const stub = (
      opened: ReturnType<typeof makeOpenedHostPage>,
      method: (typeof methods)[number],
      received: unknown[],
      captured: { signal?: AbortSignal }
    ) => {
      if (method === 'page.probe') {
        vi.spyOn(opened.page, 'probe').mockImplementation(async (script, timeout, options) => {
          received.push(script, timeout)
          captured.signal = options?.signal
          return { results: [1, { a: 2 }], failed: 0 }
        })
      } else if (method === 'page.frameViews') {
        vi.spyOn(opened.page, 'frameViews').mockImplementation(async (refs, timeout, options) => {
          received.push([...refs], timeout)
          captured.signal = options?.signal
          return { f1: { url: 'https://u.test/', doc: { x: 1 } } }
        })
      } else if (method === 'page.waitForText') {
        vi.spyOn(opened.page, 'waitForText').mockImplementation(async (text, options) => {
          received.push(text, options.gone, options.timeout)
          captured.signal = options.signal
        })
      } else {
        vi.spyOn(opened.page, 'screenshot').mockImplementation(async (options) => {
          received.push(options)
          captured.signal = options.signal
          return new Uint8Array([1, 2, 3])
        })
      }
    }

    it.each(methods)('%s success params/result/okFor/parseRpcResult', async (method) => {
      const { host, opened, pageId } = await openDispatch()
      const controller = new AbortController()
      const received: unknown[] = []
      const captured: { signal?: AbortSignal } = {}
      stub(opened, method, received, captured)
      const out = await call(host, method, paramsFor(method, pageId), ctx(controller.signal))
      expect(captured.signal).toBe(controller.signal)
      const bodyLen = out.body?.byteLength ?? 0
      if (method === 'page.probe') {
        expect(received).toEqual(['() => 1', 3])
        expect(out.result).toEqual({ ok: true, value: { results: [1, { a: 2 }], failed: 0 } })
      } else if (method === 'page.frameViews') {
        expect(received).toEqual([['e1'], 3])
        expect(out.result).toEqual({
          ok: true,
          value: { f1: { url: 'https://u.test/', doc: { x: 1 } } }
        })
      } else if (method === 'page.waitForText') {
        expect(received).toEqual(['hello', true, 3])
        expect(out.result).toEqual({ ok: true, value: null })
      } else {
        expect(received).toHaveLength(1)
        expect(received[0]).toMatchObject({
          ref: 'e1',
          fullPage: true,
          maxHeight: 999,
          imageType: 'jpeg',
          timeout: 3,
          signal: controller.signal
        })
        expect(Object.prototype.hasOwnProperty.call(received[0] ?? {}, 'quality')).toBe(false)
        expect(out.result).toEqual({ ok: true, value: { bytes: 3 } })
        expect(bodyLen).toBe(3)
        expect(out.body).toEqual(new Uint8Array([1, 2, 3]))
      }
      expect(parseRpcResult(method, out.result, bodyLen).ok).toBe(true)
    })

    it.each(methods)(
      '%s missing page -> PageClosedError; aborted signal; errors',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const missing = await call(
          host,
          method,
          paramsFor(method, 'p-missing'),
          ctx(new AbortController().signal)
        )
        expect(missing.result).toMatchObject({
          ok: false,
          error: { tag: 'PageClosedError', message: 'the tab was closed' }
        })
        const received: unknown[] = []
        const captured: { signal?: AbortSignal } = {}
        stub(opened, method, received, captured)
        await call(
          host,
          method,
          paramsFor(method, pageId, { aborted: true }),
          ctx(new AbortController().signal)
        )
        expect(captured.signal?.aborted).toBe(true)
        const target =
          method === 'page.probe'
            ? vi.spyOn(opened.page, 'probe')
            : method === 'page.frameViews'
              ? vi.spyOn(opened.page, 'frameViews')
              : method === 'page.waitForText'
                ? vi.spyOn(opened.page, 'waitForText')
                : vi.spyOn(opened.page, 'screenshot')
        target.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
        const first = await call(
          host,
          method,
          paramsFor(method, pageId),
          ctx(new AbortController().signal)
        )
        expect(first.result).toMatchObject({
          ok: false,
          error: { tag: 'DriverTimeoutError', message: 'timed out' }
        })
        target.mockRejectedValueOnce(new Error('secret /path'))
        const second = await call(
          host,
          method,
          paramsFor(method, pageId),
          ctx(new AbortController().signal)
        )
        expect(second.result).toMatchObject({
          ok: false,
          error: { tag: 'DriverError', message: 'the call failed' }
        })
        expect(JSON.stringify(second)).not.toContain('secret')
      }
    )

    it('oversized screenshot returns success body at Host layer; pipe layer handles message-too-large non-fatally; Host still works', async () => {
      const { host, opened, pageId } = await openDispatch()
      const limit = BROWSER_RPC_METHOD_LIMITS['page.screenshot']
      const huge = new Uint8Array(limit + 1)
      vi.spyOn(opened.page, 'screenshot').mockResolvedValueOnce(huge)
      const out = await call(
        host,
        'page.screenshot',
        paramsFor('page.screenshot', pageId),
        ctx(new AbortController().signal)
      )
      expect(out).toMatchObject({ result: { ok: true, value: { bytes: limit + 1 } } })
      expect(out.body?.byteLength).toBe(limit + 1)
      vi.spyOn(opened.page, 'title').mockResolvedValueOnce('ok')
      const next = await call(
        host,
        'page.title',
        { pageId, timeout: 1 },
        ctx(new AbortController().signal)
      )
      expect(next.result).toEqual({ ok: true, value: { title: 'ok' } })
    })
  })
  describe('B6b-3f click/hover methods', () => {
    const methods = ['page.click', 'page.clickAt', 'page.hover', 'page.hoverAt'] as const
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })
    const paramsFor = (method: (typeof methods)[number], pageId: string, extra = {}) =>
      method === 'page.click'
        ? {
            pageId,
            ref: 'e1',
            button: 'right',
            clickCount: 2,
            modifiers: ['Alt', 'Shift'],
            timeout: 3,
            ...extra
          }
        : method === 'page.clickAt'
          ? {
              pageId,
              x: 10,
              y: 20,
              button: 'middle',
              clickCount: 2,
              modifiers: ['Control'],
              timeout: 3,
              ...extra
            }
          : method === 'page.hover'
            ? { pageId, ref: 'e1', timeout: 3, ...extra }
            : { pageId, x: 10, y: 20, timeout: 3, ...extra }
    const stub = (
      opened: ReturnType<typeof makeOpenedHostPage>,
      method: (typeof methods)[number],
      received: unknown[],
      captured: { signal?: AbortSignal }
    ) => {
      if (method === 'page.click') {
        vi.spyOn(opened.page, 'click').mockImplementation(async (ref, options) => {
          received.push(ref, options)
          captured.signal = options.signal
        })
      } else if (method === 'page.clickAt') {
        vi.spyOn(opened.page, 'clickAt').mockImplementation(async (x, y, options) => {
          received.push(x, y, options)
          captured.signal = options.signal
        })
      } else if (method === 'page.hover') {
        vi.spyOn(opened.page, 'hover').mockImplementation(async (ref, timeout, options) => {
          received.push(ref, timeout)
          captured.signal = options?.signal
        })
      } else {
        vi.spyOn(opened.page, 'hoverAt').mockImplementation(async (x, y, timeout, options) => {
          received.push(x, y, timeout)
          captured.signal = options?.signal
        })
      }
    }
    it.each(methods)(
      '%s success params/signal/void result, missing page, aborted, errors',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const controller = new AbortController()
        const received: unknown[] = []
        const captured: { signal?: AbortSignal } = {}
        stub(opened, method, received, captured)
        const out = await call(host, method, paramsFor(method, pageId), ctx(controller.signal))
        expect(captured.signal).toBe(controller.signal)
        if (method === 'page.click') {
          expect(received[0]).toBe('e1')
          expect(received[1]).toMatchObject({
            button: 'right',
            clickCount: 2,
            modifiers: ['Alt', 'Shift'],
            timeout: 3,
            signal: controller.signal
          })
        } else if (method === 'page.clickAt') {
          expect(received.slice(0, 2)).toEqual([10, 20])
          expect(received[2]).toMatchObject({
            button: 'middle',
            clickCount: 2,
            modifiers: ['Control'],
            timeout: 3,
            signal: controller.signal
          })
        } else if (method === 'page.hover') {
          expect(received).toEqual(['e1', 3])
        } else {
          expect(received).toEqual([10, 20, 3])
        }
        expect(out.result).toEqual({ ok: true, value: null })
        expect(parseRpcResult(method, out.result, 0).ok).toBe(true)
        const missing = await call(
          host,
          method,
          paramsFor(method, 'p-missing'),
          ctx(new AbortController().signal)
        )
        expect(missing.result).toMatchObject({
          ok: false,
          error: { tag: 'PageClosedError', message: 'the tab was closed' }
        })
        const received2: unknown[] = []
        const captured2: { signal?: AbortSignal } = {}
        stub(opened, method, received2, captured2)
        await call(
          host,
          method,
          paramsFor(method, pageId, { aborted: true }),
          ctx(new AbortController().signal)
        )
        expect(captured2.signal?.aborted).toBe(true)
        const target =
          method === 'page.click'
            ? vi.spyOn(opened.page, 'click')
            : method === 'page.clickAt'
              ? vi.spyOn(opened.page, 'clickAt')
              : method === 'page.hover'
                ? vi.spyOn(opened.page, 'hover')
                : vi.spyOn(opened.page, 'hoverAt')
        target.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
        expect(
          (await call(host, method, paramsFor(method, pageId), ctx(new AbortController().signal)))
            .result
        ).toMatchObject({ ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } })
        target.mockRejectedValueOnce(new Error('secret /path'))
        const plain = await call(
          host,
          method,
          paramsFor(method, pageId),
          ctx(new AbortController().signal)
        )
        expect(plain.result).toMatchObject({
          ok: false,
          error: { tag: 'DriverError', message: 'the call failed' }
        })
        expect(JSON.stringify(plain)).not.toContain('secret')
      }
    )

    it('clickAt abort waits for delayed CdpPage rejection before replying', async () => {
      const { host, opened, pageId } = await openDispatch()
      const controller = new AbortController()
      vi.spyOn(opened.page, 'clickAt').mockImplementation(async (_x, _y, options) => {
        await new Promise((resolve) => setTimeout(resolve, 25))
        if (options.signal?.aborted) throw new DriverError('the call was cancelled')
      })
      let settled = false
      const pending = call(
        host,
        'page.clickAt',
        paramsFor('page.clickAt', pageId),
        ctx(controller.signal)
      ).then((value) => {
        settled = true
        return value
      })
      controller.abort()
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(settled).toBe(false)
      const out = await pending
      expect(out.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call was cancelled' }
      })
    })
  })
  describe('B6b-3g fill/typeText/press/select', () => {
    const methods = ['page.fill', 'page.typeText', 'page.press', 'page.select'] as const
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })
    const paramsFor = (method: (typeof methods)[number], pageId: string, extra = {}) =>
      method === 'page.fill' || method === 'page.typeText'
        ? { pageId, ref: 'e1', text: 'hello', timeout: 3, ...extra }
        : method === 'page.press'
          ? { pageId, ref: null, key: 'Enter', timeout: 3, ...extra }
          : { pageId, ref: 'e1', labels: ['A', 'B'], timeout: 3, ...extra }
    const stub = (
      opened: ReturnType<typeof makeOpenedHostPage>,
      method: (typeof methods)[number],
      received: unknown[],
      captured: { signal?: AbortSignal }
    ) => {
      if (method === 'page.fill') {
        vi.spyOn(opened.page, 'fill').mockImplementation(async (ref, text, timeout, options) => {
          received.push(ref, text, timeout)
          captured.signal = options?.signal
        })
      } else if (method === 'page.typeText') {
        vi.spyOn(opened.page, 'typeText').mockImplementation(
          async (ref, text, timeout, options) => {
            received.push(ref, text, timeout)
            captured.signal = options?.signal
          }
        )
      } else if (method === 'page.press') {
        vi.spyOn(opened.page, 'press').mockImplementation(async (ref, key, timeout, options) => {
          received.push(ref, key, timeout)
          captured.signal = options?.signal
        })
      } else {
        vi.spyOn(opened.page, 'select').mockImplementation(
          async (ref, labels, timeout, options) => {
            received.push(ref, [...labels], timeout)
            captured.signal = options?.signal
            return ['A']
          }
        )
      }
    }
    it.each(methods)('%s success/params/signal, missing page, aborted, errors', async (method) => {
      const { host, opened, pageId } = await openDispatch()
      const controller = new AbortController()
      const received: unknown[] = []
      const captured: { signal?: AbortSignal } = {}
      stub(opened, method, received, captured)
      const out = await call(host, method, paramsFor(method, pageId), ctx(controller.signal))
      expect(captured.signal).toBe(controller.signal)
      if (method === 'page.fill' || method === 'page.typeText') {
        expect(received).toEqual(['e1', 'hello', 3])
      } else if (method === 'page.press') {
        expect(received).toEqual([null, 'Enter', 3])
      } else {
        expect(received).toEqual(['e1', ['A', 'B'], 3])
      }
      expect(out.result).toEqual(
        method === 'page.select'
          ? { ok: true, value: { selected: ['A'] } }
          : { ok: true, value: null }
      )
      expect(parseRpcResult(method, out.result, 0).ok).toBe(true)
      const missing = await call(
        host,
        method,
        paramsFor(method, 'p-missing'),
        ctx(new AbortController().signal)
      )
      expect(missing.result).toMatchObject({
        ok: false,
        error: { tag: 'PageClosedError', message: 'the tab was closed' }
      })
      const received2: unknown[] = []
      const captured2: { signal?: AbortSignal } = {}
      stub(opened, method, received2, captured2)
      await call(
        host,
        method,
        paramsFor(method, pageId, { aborted: true }),
        ctx(new AbortController().signal)
      )
      expect(captured2.signal?.aborted).toBe(true)
      const target =
        method === 'page.fill'
          ? vi.spyOn(opened.page, 'fill')
          : method === 'page.typeText'
            ? vi.spyOn(opened.page, 'typeText')
            : method === 'page.press'
              ? vi.spyOn(opened.page, 'press')
              : vi.spyOn(opened.page, 'select')
      target.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
      expect(
        (await call(host, method, paramsFor(method, pageId), ctx(new AbortController().signal)))
          .result
      ).toMatchObject({ ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } })
      target.mockRejectedValueOnce(new Error('secret /path'))
      const plain = await call(
        host,
        method,
        paramsFor(method, pageId),
        ctx(new AbortController().signal)
      )
      expect(plain.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
      expect(JSON.stringify(plain)).not.toContain('secret')
    })

    it.each(['page.fill', 'page.typeText'] as const)(
      '%s error message containing input text is not leaked',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const secret = 'P@ssw0rd-秘密'
        const target =
          method === 'page.fill' ? vi.spyOn(opened.page, 'fill') : vi.spyOn(opened.page, 'typeText')
        target.mockRejectedValueOnce(new Error(`failed typing ${secret}`))
        const out = await call(
          host,
          method,
          { pageId, ref: 'e1', text: secret, timeout: 1 },
          ctx(new AbortController().signal)
        )
        expect(out.result).toMatchObject({
          ok: false,
          error: { tag: 'DriverError', message: 'the call failed' }
        })
        expect(JSON.stringify(out)).not.toContain(secret)
      }
    )
  })
  describe('B6b-3h setChecked/scroll/wheel/drag/dragBetween', () => {
    const methods = [
      'page.setChecked',
      'page.scrollIntoView',
      'page.wheel',
      'page.drag',
      'page.dragBetween'
    ] as const
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })
    const paramsFor = (method: (typeof methods)[number], pageId: string, extra = {}) =>
      method === 'page.setChecked'
        ? { pageId, ref: 'e1', checked: true, timeout: 3, ...extra }
        : method === 'page.scrollIntoView'
          ? { pageId, ref: 'e1', timeout: 3, ...extra }
          : method === 'page.wheel'
            ? { pageId, dx: 0, dy: -5, timeout: 3, ...extra }
            : method === 'page.drag'
              ? { pageId, ref: 'e1', toRef: 'e2', timeout: 3, ...extra }
              : { pageId, start: 'e1', end: [10, 20], timeout: 3, ...extra }
    const stub = (
      opened: ReturnType<typeof makeOpenedHostPage>,
      method: (typeof methods)[number],
      received: unknown[],
      captured: { signal?: AbortSignal }
    ) => {
      if (method === 'page.setChecked') {
        vi.spyOn(opened.page, 'setChecked').mockImplementation(
          async (ref, checked, timeout, options) => {
            received.push(ref, checked, timeout)
            captured.signal = options?.signal
          }
        )
      } else if (method === 'page.scrollIntoView') {
        vi.spyOn(opened.page, 'scrollIntoView').mockImplementation(
          async (ref, timeout, options) => {
            received.push(ref, timeout)
            captured.signal = options?.signal
          }
        )
      } else if (method === 'page.wheel') {
        vi.spyOn(opened.page, 'wheel').mockImplementation(async (dx, dy, timeout, options) => {
          received.push(dx, dy, timeout)
          captured.signal = options?.signal
        })
      } else if (method === 'page.drag') {
        vi.spyOn(opened.page, 'drag').mockImplementation(async (ref, toRef, timeout, options) => {
          received.push(ref, toRef, timeout)
          captured.signal = options?.signal
        })
      } else {
        vi.spyOn(opened.page, 'dragBetween').mockImplementation(
          async (start, end, timeout, options) => {
            received.push(start, end, timeout)
            captured.signal = options?.signal
          }
        )
      }
    }
    it.each(methods)('%s success/params/signal, missing page, aborted, errors', async (method) => {
      const { host, opened, pageId } = await openDispatch()
      const controller = new AbortController()
      const received: unknown[] = []
      const captured: { signal?: AbortSignal } = {}
      stub(opened, method, received, captured)
      const out = await call(host, method, paramsFor(method, pageId), ctx(controller.signal))
      expect(captured.signal).toBe(controller.signal)
      if (method === 'page.setChecked') expect(received).toEqual(['e1', true, 3])
      else if (method === 'page.scrollIntoView') expect(received).toEqual(['e1', 3])
      else if (method === 'page.wheel') expect(received).toEqual([0, -5, 3])
      else if (method === 'page.drag') expect(received).toEqual(['e1', 'e2', 3])
      else expect(received).toEqual(['e1', [10, 20], 3])
      expect(out.result).toEqual({ ok: true, value: null })
      expect(parseRpcResult(method, out.result, 0).ok).toBe(true)
      const missing = await call(
        host,
        method,
        paramsFor(method, 'p-missing'),
        ctx(new AbortController().signal)
      )
      expect(missing.result).toMatchObject({
        ok: false,
        error: { tag: 'PageClosedError', message: 'the tab was closed' }
      })
      const received2: unknown[] = []
      const captured2: { signal?: AbortSignal } = {}
      stub(opened, method, received2, captured2)
      await call(
        host,
        method,
        paramsFor(method, pageId, { aborted: true }),
        ctx(new AbortController().signal)
      )
      expect(captured2.signal?.aborted).toBe(true)
      const target =
        method === 'page.setChecked'
          ? vi.spyOn(opened.page, 'setChecked')
          : method === 'page.scrollIntoView'
            ? vi.spyOn(opened.page, 'scrollIntoView')
            : method === 'page.wheel'
              ? vi.spyOn(opened.page, 'wheel')
              : method === 'page.drag'
                ? vi.spyOn(opened.page, 'drag')
                : vi.spyOn(opened.page, 'dragBetween')
      target.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
      expect(
        (await call(host, method, paramsFor(method, pageId), ctx(new AbortController().signal)))
          .result
      ).toMatchObject({ ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } })
      target.mockRejectedValueOnce(new Error('secret /path'))
      const plain = await call(
        host,
        method,
        paramsFor(method, pageId),
        ctx(new AbortController().signal)
      )
      expect(plain.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
      expect(JSON.stringify(plain)).not.toContain('secret')
    })

    it('dragBetween passes coordinate start and ref end unchanged; wheel handles negative/zero', async () => {
      const { host, opened, pageId } = await openDispatch()
      const seen: unknown[] = []
      vi.spyOn(opened.page, 'dragBetween').mockImplementation(
        async (start, end, timeout, options) => {
          seen.push(start, end, timeout)
          void options
        }
      )
      await call(
        host,
        'page.dragBetween',
        { pageId, start: [-3, 4.5], end: 'e2', timeout: 2 },
        ctx(new AbortController().signal)
      )
      expect(seen).toEqual([[-3, 4.5], 'e2', 2])
      const wheelSeen: unknown[] = []
      vi.spyOn(opened.page, 'wheel').mockImplementation(async (dx, dy, timeout, options) => {
        wheelSeen.push(dx, dy, timeout)
        void options
      })
      await call(
        host,
        'page.wheel',
        { pageId, dx: -1, dy: 0, timeout: 2 },
        ctx(new AbortController().signal)
      )
      expect(wheelSeen).toEqual([-1, 0, 2])
    })

    it.each(['page.drag', 'page.dragBetween'] as const)(
      '%s abort waits for delayed CdpPage rejection before replying',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const controller = new AbortController()
        if (method === 'page.drag') {
          vi.spyOn(opened.page, 'drag').mockImplementation(async (_r, _t, _timeout, options) => {
            await new Promise((resolve) => setTimeout(resolve, 25))
            if (options?.signal?.aborted) throw new DriverError('the call was cancelled')
          })
        } else {
          vi.spyOn(opened.page, 'dragBetween').mockImplementation(
            async (_s, _e, _timeout, options) => {
              await new Promise((resolve) => setTimeout(resolve, 25))
              if (options?.signal?.aborted) throw new DriverError('the call was cancelled')
            }
          )
        }
        let settled = false
        const pending = call(host, method, paramsFor(method, pageId), ctx(controller.signal)).then(
          (value) => {
            settled = true
            return value
          }
        )
        controller.abort()
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(settled).toBe(false)
        const out = await pending
        expect(out.result).toMatchObject({
          ok: false,
          error: { tag: 'DriverError', message: 'the call was cancelled' }
        })
      }
    )
  })
  describe('B6b-3i setInputFiles/chooseFiles/bringToFront/close', () => {
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })
    it.each(['page.setInputFiles', 'page.chooseFiles'] as const)(
      '%s passes files array verbatim; missing/aborted/errors',
      async (method) => {
        const { host, opened, pageId } = await openDispatch()
        const files = ['C:/tmp/a.txt', 'C:/tmp/sub/b.txt']
        const controller = new AbortController()
        const seen: unknown[] = []
        let signal: AbortSignal | undefined
        const stub =
          method === 'page.setInputFiles'
            ? vi
                .spyOn(opened.page, 'setInputFiles')
                .mockImplementation(async (ref, f, timeout, options) => {
                  seen.push(ref, [...f], timeout)
                  signal = options?.signal
                })
            : vi
                .spyOn(opened.page, 'chooseFiles')
                .mockImplementation(async (ref, f, timeout, options) => {
                  seen.push(ref, [...f], timeout)
                  signal = options?.signal
                })
        const out = await call(
          host,
          method,
          { pageId, ref: 'e1', files, timeout: 3 },
          ctx(controller.signal)
        )
        expect(seen).toEqual(['e1', files, 3])
        expect(signal).toBe(controller.signal)
        expect(out.result).toEqual({ ok: true, value: null })
        expect(parseRpcResult(method, out.result, 0).ok).toBe(true)
        const missing = await call(
          host,
          method,
          { pageId: 'p-missing', ref: 'e1', files, timeout: 3 },
          ctx(new AbortController().signal)
        )
        expect(missing.result).toMatchObject({
          ok: false,
          error: { tag: 'PageClosedError', message: 'the tab was closed' }
        })
        await call(
          host,
          method,
          { pageId, ref: 'e1', files, timeout: 3, aborted: true },
          ctx(new AbortController().signal)
        )
        expect(signal?.aborted).toBe(true)
        stub.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
        expect(
          (
            await call(
              host,
              method,
              { pageId, ref: 'e1', files, timeout: 3 },
              ctx(new AbortController().signal)
            )
          ).result
        ).toMatchObject({ ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } })
        stub.mockRejectedValueOnce(new Error('secret /path'))
        const plain = await call(
          host,
          method,
          { pageId, ref: 'e1', files, timeout: 3 },
          ctx(new AbortController().signal)
        )
        expect(plain.result).toMatchObject({
          ok: false,
          error: { tag: 'DriverError', message: 'the call failed' }
        })
        expect(JSON.stringify(plain)).not.toContain('secret')
      }
    )

    it('page.bringToFront success/missing/aborted/errors', async () => {
      const { host, opened, pageId } = await openDispatch()
      const controller = new AbortController()
      const seen: unknown[] = []
      let signal: AbortSignal | undefined
      const spy = vi
        .spyOn(opened.page, 'bringToFront')
        .mockImplementation(async (timeout, options) => {
          seen.push(timeout)
          signal = options?.signal
        })
      expect(
        (await call(host, 'page.bringToFront', { pageId, timeout: 3 }, ctx(controller.signal)))
          .result
      ).toEqual({ ok: true, value: null })
      expect(seen).toEqual([3])
      expect(signal).toBe(controller.signal)
      expect(
        (
          await call(
            host,
            'page.bringToFront',
            { pageId: 'p-missing', timeout: 3 },
            ctx(new AbortController().signal)
          )
        ).result
      ).toMatchObject({
        ok: false,
        error: { tag: 'PageClosedError', message: 'the tab was closed' }
      })
      await call(
        host,
        'page.bringToFront',
        { pageId, timeout: 3, aborted: true },
        ctx(new AbortController().signal)
      )
      expect(signal?.aborted).toBe(true)
      spy.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
      expect(
        (
          await call(
            host,
            'page.bringToFront',
            { pageId, timeout: 3 },
            ctx(new AbortController().signal)
          )
        ).result
      ).toMatchObject({ ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } })
      spy.mockRejectedValueOnce(new Error('secret /path'))
      const plain = await call(
        host,
        'page.bringToFront',
        { pageId, timeout: 3 },
        ctx(new AbortController().signal)
      )
      expect(plain.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
      expect(JSON.stringify(plain)).not.toContain('secret')
    })

    it('page.close missing-page special cases and existing-page delegation', async () => {
      const { host, opened, pageId } = await openDispatch()
      const zero = await call(
        host,
        'page.close',
        { pageId: 'p-missing', timeout: 0 },
        ctx(new AbortController().signal)
      )
      expect(zero.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverTimeoutError', message: 'timed out' }
      })
      expect(
        (
          await call(
            host,
            'page.close',
            { pageId: 'p-missing', timeout: 3, aborted: true },
            ctx(new AbortController().signal)
          )
        ).result
      ).toEqual({ ok: true, value: null })
      expect(
        (
          await call(
            host,
            'page.close',
            { pageId: 'p-missing', timeout: 3 },
            ctx(new AbortController().signal)
          )
        ).result
      ).toEqual({ ok: true, value: null })
      const seen: unknown[] = []
      let signal: AbortSignal | undefined
      const spy = vi.spyOn(opened.page, 'close').mockImplementation(async (timeout, options) => {
        seen.push(timeout)
        signal = options?.signal
      })
      expect(
        (await call(host, 'page.close', { pageId, timeout: 4 }, ctx(new AbortController().signal)))
          .result
      ).toEqual({ ok: true, value: null })
      expect(seen).toEqual([4])
      const c = new AbortController()
      await call(host, 'page.close', { pageId, timeout: 4, aborted: true }, ctx(c.signal))
      expect(signal?.aborted).toBe(true)
      spy.mockClear()
      const t0 = await call(
        host,
        'page.close',
        { pageId, timeout: 0 },
        ctx(new AbortController().signal)
      )
      expect(t0.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverTimeoutError', message: 'timed out' }
      })
      expect(spy).not.toHaveBeenCalled()
    })

    it('page.closed notification is emitted before close reply', async () => {
      const opened = makeOpenedHostPage()
      const log: string[] = []
      const h = makeNewPageHost(
        async () => opened,
        (event) => {
          if (event === 'page.closed') log.push('notify:page.closed')
        }
      )
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      vi.spyOn(opened.page, 'close').mockImplementation(async () => {
        opened.fireDestroyed()
      })
      const closeReply = await call(
        h.host,
        'page.close',
        { pageId: parsed.value.pageId, timeout: 3 },
        ctx(new AbortController().signal)
      ).then((value) => {
        log.push('close-reply')
        return value
      })
      expect(closeReply.result).toEqual({ ok: true, value: null })
      expect(log).toEqual(['notify:page.closed', 'close-reply'])
    })
  })
  describe('B6b-3j typeChecked methods', () => {
    const openDispatch = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened, pageId: parsed.value.pageId }
    }
    const ctx = (signal: AbortSignal = new AbortController().signal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal,
      isCancelled: () => false
    })

    it('typeChecked.begin success params/signal/okFor and oversized frameUrl aborts token before error', async () => {
      const { host, opened, pageId } = await openDispatch()
      const controller = new AbortController()
      const seen: unknown[] = []
      const beginSpy = vi
        .spyOn(opened.page, 'typeCheckedBegin')
        .mockImplementation(async (ref, timeout, options) => {
          seen.push(ref, timeout, options?.signal)
          return { token: 'tok', frameUrl: 'https://x.test/', remainingMs: 100 }
        })
      const out = await call(
        host,
        'typeChecked.begin',
        { pageId, ref: 'e1', timeout: 3 },
        ctx(controller.signal)
      )
      expect(seen).toEqual(['e1', 3, controller.signal])
      expect(out.result).toEqual({
        ok: true,
        value: { token: 'tok', frameUrl: 'https://x.test/', remainingMs: 100 }
      })
      expect(parseRpcResult('typeChecked.begin', out.result, 0).ok).toBe(true)
      beginSpy.mockResolvedValueOnce({
        token: 'tok2',
        frameUrl: 'a'.repeat(2_097_153),
        remainingMs: 100
      })
      const abortSpy = vi.spyOn(opened.page, 'typeCheckedAbort').mockResolvedValue(undefined)
      const bad = await call(host, 'typeChecked.begin', { pageId, ref: 'e1', timeout: 3 }, ctx())
      expect(bad).toMatchObject({
        result: {
          ok: false,
          error: {
            tag: 'DriverError',
            message: 'the call failed',
            detail: 'the result exceeded the browser RPC limits'
          }
        }
      })
      expect(abortSpy).toHaveBeenCalledTimes(1)
      expect(abortSpy).toHaveBeenCalledWith('tok2')
    })

    it('typeChecked.commit success/missing password non-leak and DriverError mapping', async () => {
      const { host, opened, pageId } = await openDispatch()
      const seen: unknown[] = []
      const spy = vi
        .spyOn(opened.page, 'typeCheckedCommit')
        .mockImplementation(async (token, text, options) => {
          seen.push(token, text, options?.signal)
          return 'https://x.test/'
        })
      const controller = new AbortController()
      const out = await call(
        host,
        'typeChecked.commit',
        { pageId, token: 'tok', text: 'hello' },
        ctx(controller.signal)
      )
      expect(seen).toEqual(['tok', 'hello', controller.signal])
      expect(out.result).toEqual({ ok: true, value: { url: 'https://x.test/' } })
      expect(parseRpcResult('typeChecked.commit', out.result, 0).ok).toBe(true)
      const missing = await call(
        host,
        'typeChecked.commit',
        { pageId: 'p-missing', token: 'tok', text: 'x' },
        ctx()
      )
      expect(missing.result).toMatchObject({
        ok: false,
        error: { tag: 'PageClosedError', message: 'the tab was closed' }
      })
      const secret = 'P@ssw0rd-秘密'
      spy.mockRejectedValueOnce(new Error(`bad ${secret}`))
      const plain = await call(
        host,
        'typeChecked.commit',
        { pageId, token: 'tok', text: secret },
        ctx()
      )
      expect(plain.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
      expect(JSON.stringify(plain)).not.toContain(secret)
      spy.mockRejectedValueOnce(new DriverTimeoutError('timed out'))
      expect(
        (await call(host, 'typeChecked.commit', { pageId, token: 'tok', text: 'x' }, ctx())).result
      ).toMatchObject({ ok: false, error: { tag: 'DriverTimeoutError', message: 'timed out' } })
    })

    it('typeChecked.abort missing -> {}, present url/undefined, ignores aborted, errors mapped', async () => {
      const { host, opened, pageId } = await openDispatch()
      expect(
        (await call(host, 'typeChecked.abort', { pageId: 'p-missing', token: 'tok' }, ctx())).result
      ).toEqual({ ok: true, value: {} })
      const spy = vi.spyOn(opened.page, 'typeCheckedAbort').mockResolvedValueOnce('https://u.test/')
      expect(
        (await call(host, 'typeChecked.abort', { pageId, token: 'tok' }, ctx())).result
      ).toEqual({ ok: true, value: { url: 'https://u.test/' } })
      spy.mockResolvedValueOnce(undefined)
      expect(
        (await call(host, 'typeChecked.abort', { pageId, token: 'tok', aborted: true }, ctx()))
          .result
      ).toEqual({ ok: true, value: {} })
      expect(spy).toHaveBeenLastCalledWith('tok')
      spy.mockRejectedValueOnce(new Error('secret /path'))
      expect(
        (await call(host, 'typeChecked.abort', { pageId, token: 'tok' }, ctx())).result
      ).toMatchObject({ ok: false, error: { tag: 'DriverError', message: 'the call failed' } })
    })
  })
  describe('B6b-3k-1 responsive/processIds', () => {
    const openHost = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      return h
    }
    const ctx = (): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
      isCancelled: () => false
    })

    it.each([
      ['resolve -> true', () => Promise.resolve([]), 1, true],
      ['reject -> false', () => Promise.reject(new Error('x')), 1, false],
      [
        'sync throw -> false',
        () => {
          throw new Error('sync')
        },
        1,
        false
      ]
    ] as const)('browser.responsive %s', async (_name, impl, timeout, expected) => {
      const h = await openHost()
      h.session.cookiesImpl = impl
      const out = await call(h.host, 'browser.responsive', { timeout, aborted: false }, ctx())
      expect(out.result).toEqual({ ok: true, value: { responsive: expected } })
      expect(parseRpcResult('browser.responsive', out.result, 0).ok).toBe(true)
    })

    it('browser.responsive timeout false clears timer; timeout 0 skips getCookies; aborted cancelled', async () => {
      vi.useFakeTimers()
      const h = await openHost()
      h.session.cookiesImpl = () => new Promise(() => {})
      const p = call(h.host, 'browser.responsive', { timeout: 0.05, aborted: false }, ctx())
      await Promise.resolve()
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(50)
      const out = await p
      expect(out.result).toEqual({ ok: true, value: { responsive: false } })
      expect(vi.getTimerCount()).toBe(0)
      const spy = vi.fn(() => Promise.resolve([]))
      h.session.cookiesImpl = spy
      expect((await call(h.host, 'browser.responsive', { timeout: 0 }, ctx())).result).toEqual({
        ok: true,
        value: { responsive: false }
      })
      expect(spy).not.toHaveBeenCalled()
      expect(
        (await call(h.host, 'browser.responsive', { timeout: 1, aborted: true }, ctx())).result
      ).toMatchObject({ ok: false, error: { message: 'the call was cancelled' } })
      vi.useRealTimers()
    })

    it('browser.processIds stable Browser first, throws -> [], filters invalid pids, 4097 -> okFor limit, aborted, extra field', async () => {
      const h = await openHost()
      h.app.metrics = [
        { pid: 3, type: 'GPU' },
        { pid: 2, type: 'Browser' },
        { pid: 1, type: 'Renderer' }
      ]
      const sorted = await call(h.host, 'browser.processIds', {}, ctx())
      expect(sorted.result).toEqual({ ok: true, value: { pids: [2, 3, 1] } })
      expect(parseRpcResult('browser.processIds', sorted.result, 0).ok).toBe(true)
      h.app.metricsThrow = true
      expect((await call(h.host, 'browser.processIds', {}, ctx())).result).toEqual({
        ok: true,
        value: { pids: [] }
      })
      h.app.metricsThrow = false
      h.app.metrics = [
        { pid: -1, type: 'Browser' },
        { pid: 1.5, type: 'Renderer' },
        { pid: 10, type: 'GPU' }
      ]
      expect((await call(h.host, 'browser.processIds', {}, ctx())).result).toEqual({
        ok: true,
        value: { pids: [10] }
      })
      h.app.metrics = Array.from({ length: 4097 }, (_, i) => ({ pid: i + 1, type: 'Renderer' }))
      const tooMany = await call(h.host, 'browser.processIds', {}, ctx())
      expect(tooMany.result).toMatchObject({
        ok: false,
        error: {
          tag: 'DriverError',
          message: 'the call failed',
          detail: 'the result exceeded the browser RPC limits'
        }
      })
      expect(
        (await call(h.host, 'browser.processIds', { aborted: true }, ctx())).result
      ).toMatchObject({ ok: false, error: { message: 'the call was cancelled' } })
      expect((await call(h.host, 'browser.processIds', { extra: 1 }, ctx())).result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
    })
  })
  describe('B6b-3k-2 closeContext', () => {
    const ctx = (): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
      isCancelled: () => false
    })
    const setupPages = async (count: number, notifyLog: string[]) => {
      const openedList = Array.from({ length: count }, () => makeOpenedHostPage())
      let index = 0
      const h = makeNewPageHost(
        async () => {
          const next = openedList[index]
          index += 1
          if (next === undefined) throw new Error('no more pages')
          return next
        },
        (event) => notifyLog.push(event)
      )
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const pageIds: string[] = []
      for (let i = 0; i < count; i += 1) {
        const out = await call(h.host, 'browser.newPage', { timeout: 2 })
        const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
        if (!parsed.ok) throw new Error('newPage failed')
        pageIds.push(parsed.value.pageId)
      }
      return { host: h.host, openedList, pageIds }
    }

    it('closes two pages in parallel, page.closed before reply, no browser.disconnected', async () => {
      const log: string[] = []
      const { host, openedList } = await setupPages(2, log)
      log.length = 0
      const started: number[] = []
      const resolvers: Array<() => void> = []
      for (const opened of openedList) {
        vi.spyOn(opened.page, 'close').mockImplementation(async () => {
          started.push(openedList.indexOf(opened) + 1)
          await new Promise<void>((resolve) => resolvers.push(resolve))
          opened.fireDestroyed()
        })
      }
      const pending = call(host, 'browser.closeContext', {}, ctx()).then((value) => {
        log.push('closeContext-reply')
        return value
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(started).toHaveLength(2)
      for (const resolve of resolvers) resolve()
      const out = await pending
      expect(out.result).toEqual({ ok: true, value: null })
      expect(log.filter((e) => e === 'page.closed')).toHaveLength(2)
      expect(log.indexOf('page.closed')).toBeLessThan(log.indexOf('closeContext-reply'))
      expect(log).not.toContain('browser.disconnected')
    })

    it('newPage in flight during closeContext gets DriverDisconnectedError and no page.opened', async () => {
      const log: string[] = []
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(
        (options) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () =>
              reject(new DriverError('the call was cancelled'))
            )
          }),
        (event) => log.push(event)
      )
      void opened
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const pendingNew = call(h.host, 'browser.newPage', { timeout: 2 }, ctx())
      await Promise.resolve()
      await Promise.resolve()
      const closing = call(h.host, 'browser.closeContext', {}, ctx())
      await expect(pendingNew).resolves.toMatchObject({
        result: {
          ok: false,
          error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
        }
      })
      await expect(closing).resolves.toEqual({ result: { ok: true, value: null } })
      expect(log).not.toContain('page.opened')
    })

    it('page.close throw destroys window', async () => {
      const log: string[] = []
      const { host, openedList } = await setupPages(1, log)
      const opened = openedList[0]
      if (opened === undefined) throw new Error('missing page')
      vi.spyOn(opened.page, 'close').mockRejectedValue(new Error('close failed'))
      const destroySpy = vi
        .spyOn(opened.window, 'destroy')
        .mockImplementation(() => opened.fireDestroyed())
      await expect(call(host, 'browser.closeContext', {}, ctx())).resolves.toEqual({
        result: { ok: true, value: null }
      })
      expect(destroySpy).toHaveBeenCalledTimes(1)
    })

    it('after close: title/newPage/configure/processIds disconnected, responsive false, ping/quit ok, aborted ignored', async () => {
      const log: string[] = []
      const { host, openedList, pageIds } = await setupPages(1, log)
      const opened = openedList[0]
      if (opened === undefined) throw new Error('missing page')
      vi.spyOn(opened.page, 'close').mockImplementation(async () => opened.fireDestroyed())
      await call(host, 'browser.closeContext', { aborted: true }, ctx())
      expect(
        (await call(host, 'page.title', { pageId: pageIds[0], timeout: 1 }, ctx())).result
      ).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
      expect((await call(host, 'browser.newPage', { timeout: 1 }, ctx())).result).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
      expect(
        (
          await call(
            host,
            'browser.configure',
            { proxyPort: 1, viewport: { width: 1, height: 1 } },
            ctx()
          )
        ).result
      ).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
      expect((await call(host, 'browser.processIds', {}, ctx())).result).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
      expect((await call(host, 'browser.responsive', { timeout: 1 }, ctx())).result).toEqual({
        ok: true,
        value: { responsive: false }
      })
      expect((await call(host, 'ping', undefined)).result).toBe('pong')
      expect((await call(host, 'browser.quit', {})).result).toEqual({ ok: true, value: null })
      expect(log).not.toContain('browser.disconnected')
    })
  })
  describe('B6b-3k-2-R closeContext timing', () => {
    const ctx = (): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
      isCancelled: () => false
    })
    const openOne = async () => {
      const opened = makeOpenedHostPage()
      const h = makeNewPageHost(async () => opened)
      await h.host.ready()
      await call(h.host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(h.host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      return { host: h.host, opened }
    }

    it('stuck closeContext times out at 10s, destroys window, replies within 11s, no timers left', async () => {
      vi.useFakeTimers()
      const { host, opened } = await openOne()
      vi.spyOn(opened.page, 'close').mockReturnValue(new Promise<void>(() => {}))
      const destroySpy = vi.spyOn(opened.window, 'destroy')
      let done = false
      const pending = call(host, 'browser.closeContext', {}, ctx()).then((value) => {
        done = true
        return value
      })
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
      vi.advanceTimersByTime(10_000)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
      expect(destroySpy).toHaveBeenCalledTimes(1)
      expect(done).toBe(false)
      vi.advanceTimersByTime(1000)
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
      const out = await pending
      expect(out.result).toEqual({ ok: true, value: null })
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
    })

    it('concurrent second closeContext waits same closing promise; page.close called once', async () => {
      const { host, opened } = await openOne()
      let releaseClose: () => void = () => {}
      let closeCalls = 0
      vi.spyOn(opened.page, 'close').mockImplementation(async () => {
        closeCalls += 1
        await new Promise<void>((resolve) => {
          releaseClose = resolve
        })
        opened.fireDestroyed()
      })
      const first = call(host, 'browser.closeContext', {}, ctx())
      for (let i = 0; i < 4; i += 1) await Promise.resolve()
      const second = call(host, 'browser.closeContext', {}, ctx())
      releaseClose()
      await expect(first).resolves.toEqual({ result: { ok: true, value: null } })
      await expect(second).resolves.toEqual({ result: { ok: true, value: null } })
      expect(closeCalls).toBe(1)
    })
  })
  describe('B6b-3l-T1 dialog tests', () => {
    const ctx = (): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
      isCancelled: () => false
    })
    const makeDialog = (over: Partial<DialogDriver> = {}): DialogDriver => ({
      kind: 'alert',
      message: 'hello',
      defaultValue: '',
      accept: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
      ...over
    })
    const setup = async (count = 1, throwFirstDialog = false) => {
      const openedList = Array.from({ length: count }, () => makeOpenedHostPage())
      const listeners: Array<((dialog: DialogDriver) => void) | undefined> = []
      const unsubs = openedList.map((opened, index) =>
        vi.spyOn(opened.page, 'onDialogOpened').mockImplementation((listener) => {
          listeners[index] = listener
          return () => undefined
        })
      )
      let index = 0
      let threwDialogNotify = false
      const events: Array<{ event: string; params: unknown }> = []
      const threwStarted = false
      const app = new FakeApp()
      const session = new FakeSession()
      const host = createBrowserHost({
        app,
        profileRoot: '/profile-root',
        fromPartition: () => session,
        mkdirSync: () => undefined,
        openPage: async () => {
          const next = openedList[index]
          index += 1
          if (next === undefined) throw new Error('no more pages')
          return next
        },
        notify: (event, params) => {
          if (throwFirstDialog && event === 'dialog.opened' && !threwDialogNotify) {
            threwDialogNotify = true
            throw new Error('notify failed')
          }
          events.push({ event, params })
        }
      })
      app.readyResolve()
      await call(host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const pageIds: string[] = []
      for (let i = 0; i < count; i += 1) {
        const out = await call(host, 'browser.newPage', { timeout: 2 })
        const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
        if (!parsed.ok) throw new Error('newPage failed')
        pageIds.push(parsed.value.pageId)
      }
      const trigger = (pageIndex: number, dialog: DialogDriver): void => {
        const listener = listeners[pageIndex]
        if (listener === undefined) throw new Error('no listener')
        listener(dialog)
      }
      return { host, openedList, pageIds, events, trigger, unsubs }
    }
    const dialogEvents = (
      events: Array<{ event: string; params: unknown }>
    ): Array<Extract<BrowserRpcEvent, { event: 'dialog.opened' }>> =>
      events.filter(
        (item): item is Extract<BrowserRpcEvent, { event: 'dialog.opened' }> =>
          item.event === 'dialog.opened'
      )

    it('emits dialog.opened fields without oversized', async () => {
      const { host, pageIds, events, trigger } = await setup()
      trigger(0, makeDialog({ kind: 'confirm', message: 'msg', defaultValue: 'def' }))
      expect(dialogEvents(events).map((e) => e.params)).toEqual([
        {
          pageId: pageIds[0],
          dialogId: 'd-0',
          kind: 'confirm',
          message: 'msg',
          defaultValue: 'def'
        }
      ])
      expect(dialogEvents(events)[0]?.params.oversized).toBeUndefined()
    })

    it('dialogIds increment across same page and different pages', async () => {
      const { pageIds, events, trigger } = await setup(2)
      trigger(0, makeDialog())
      trigger(0, makeDialog())
      trigger(1, makeDialog())
      expect(dialogEvents(events).map((e) => e.params.dialogId)).toEqual(['d-0', 'd-1', 'd-2'])
      expect(dialogEvents(events).map((e) => e.params.pageId)).toEqual([
        pageIds[0],
        pageIds[0],
        pageIds[1]
      ])
    })

    it('oversized message only -> null and oversized:true; oversized defaultValue only -> null and oversized:true', async () => {
      const { pageIds, events, trigger } = await setup()
      trigger(0, makeDialog({ message: 'm'.repeat(1_000_001), defaultValue: 'keep' }))
      trigger(0, makeDialog({ message: 'keep', defaultValue: 'd'.repeat(1_000_001) }))
      expect(dialogEvents(events).map((e) => e.params)).toEqual([
        {
          pageId: pageIds[0],
          dialogId: 'd-0',
          kind: 'alert',
          message: null,
          defaultValue: 'keep',
          oversized: true
        },
        {
          pageId: pageIds[0],
          dialogId: 'd-1',
          kind: 'alert',
          message: 'keep',
          defaultValue: null,
          oversized: true
        }
      ])
    })

    it('self-check failure dismisses, emits nothing, removes id -> accept returns call failed', async () => {
      const { host, events, trigger } = await setup()
      const dialog = makeDialog({ kind: 'k'.repeat(65) })
      trigger(0, dialog)
      expect(dialog.dismiss).toHaveBeenCalledTimes(1)
      expect(dialogEvents(events)).toHaveLength(0)
      const out = await call(host, 'dialog.accept', { dialogId: 'd-0' }, ctx())
      expect(out.result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
    })

    it('accept with text and without text passes args and returns null', async () => {
      const { host, trigger } = await setup()
      const withText = makeDialog()
      trigger(0, withText)
      const a = await call(host, 'dialog.accept', { dialogId: 'd-0', text: 'abc' }, ctx())
      expect(a.result).toEqual({ ok: true, value: null })
      expect(withText.accept).toHaveBeenCalledWith(
        'abc',
        expect.objectContaining({ signal: expect.any(AbortSignal) })
      )
      const noText = makeDialog()
      trigger(0, noText)
      const b = await call(host, 'dialog.accept', { dialogId: 'd-1' }, ctx())
      expect(b.result).toEqual({ ok: true, value: null })
      const callArgs = vi.mocked(noText.accept).mock.calls[0]
      expect(callArgs?.[0]).toBeUndefined()
      expect(callArgs?.[1]?.signal).toBeInstanceOf(AbortSignal)
    })

    it('dismiss returns null', async () => {
      const { host, trigger } = await setup()
      const dialog = makeDialog()
      trigger(0, dialog)
      const out = await call(host, 'dialog.dismiss', { dialogId: 'd-0' }, ctx())
      expect(out.result).toEqual({ ok: true, value: null })
      expect(dialog.dismiss).toHaveBeenCalledTimes(1)
    })

    it('second handle preserves CdpPage DriverError tag/message/detail', async () => {
      const { host, trigger } = await setup()
      const accept = vi
        .fn<() => Promise<void>>()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(
          new DriverError('the call failed', {
            detail: 'Cannot accept dialog which is already handled!'
          })
        )
      trigger(0, makeDialog({ accept }))
      expect((await call(host, 'dialog.accept', { dialogId: 'd-0' }, ctx())).result).toEqual({
        ok: true,
        value: null
      })
      const second = await call(host, 'dialog.accept', { dialogId: 'd-0' }, ctx())
      expect(second.result).toEqual({
        ok: false,
        error: {
          tag: 'DriverError',
          message: 'the call failed',
          detail: 'Cannot accept dialog which is already handled!'
        }
      })
    })

    it('page.opened is emitted before dialog.opened', async () => {
      const { events, trigger } = await setup()
      trigger(0, makeDialog())
      const names = events.map((e) => e.event)
      expect(names.indexOf('page.opened')).toBeGreaterThanOrEqual(0)
      expect(names.indexOf('page.opened')).toBeLessThan(names.indexOf('dialog.opened'))
    })

    it('prompt accept preserves DriverError detail prompt() is not supported', async () => {
      const { host, trigger } = await setup()
      trigger(
        0,
        makeDialog({
          kind: 'prompt',
          accept: vi.fn(async () => {
            throw new DriverError('the call failed', { detail: 'prompt() is not supported' })
          })
        })
      )
      const out = await call(host, 'dialog.accept', { dialogId: 'd-0', text: 'x' }, ctx())
      expect(out.result).toEqual({
        ok: false,
        error: {
          tag: 'DriverError',
          message: 'the call failed',
          detail: 'prompt() is not supported'
        }
      })
    })

    it('closed page dialogs return PageClosedError; unknown id returns call failed', async () => {
      const { host, openedList, trigger } = await setup()
      const opened = openedList[0]
      if (opened === undefined) throw new Error('missing opened')
      trigger(0, makeDialog())
      trigger(0, makeDialog())
      opened.fireDestroyed()
      expect((await call(host, 'dialog.accept', { dialogId: 'd-0' }, ctx())).result).toMatchObject({
        ok: false,
        error: { tag: 'PageClosedError', message: 'the tab was closed' }
      })
      expect((await call(host, 'dialog.dismiss', { dialogId: 'd-1' }, ctx())).result).toMatchObject(
        {
          ok: false,
          error: { tag: 'PageClosedError', message: 'the tab was closed' }
        }
      )
      expect((await call(host, 'dialog.accept', { dialogId: 'd-99' }, ctx())).result).toMatchObject(
        {
          ok: false,
          error: { tag: 'DriverError', message: 'the call failed' }
        }
      )
    })

    it('aborted flag and aborted ctx.signal return cancelled without calling accept/dismiss', async () => {
      const { host, trigger } = await setup()
      const dialog = makeDialog()
      trigger(0, dialog)
      const aborted = await call(host, 'dialog.accept', { dialogId: 'd-0', aborted: true }, ctx())
      expect(aborted.result).toMatchObject({
        ok: false,
        error: { message: 'the call was cancelled' }
      })
      const controller = new AbortController()
      controller.abort()
      const abortedCtx: PipeHandlerContext = {
        id: 1,
        body: Buffer.alloc(0),
        signal: controller.signal,
        isCancelled: () => false
      }
      const aborted2 = await call(host, 'dialog.dismiss', { dialogId: 'd-0' }, abortedCtx)
      expect(aborted2.result).toMatchObject({
        ok: false,
        error: { message: 'the call was cancelled' }
      })
      expect(dialog.accept).not.toHaveBeenCalled()
      expect(dialog.dismiss).not.toHaveBeenCalled()
    })

    it('closed dialog set keeps latest 64: oldest becomes call failed, second remains PageClosedError', async () => {
      const { host, openedList, trigger } = await setup()
      const opened = openedList[0]
      if (opened === undefined) throw new Error('missing opened')
      for (let i = 0; i < 65; i += 1) trigger(0, makeDialog())
      opened.fireDestroyed()
      expect((await call(host, 'dialog.accept', { dialogId: 'd-0' }, ctx())).result).toMatchObject({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
      expect((await call(host, 'dialog.dismiss', { dialogId: 'd-1' }, ctx())).result).toMatchObject(
        {
          ok: false,
          error: { tag: 'PageClosedError', message: 'the tab was closed' }
        }
      )
    })

    it('dialog.accept after closeContext returns DriverDisconnectedError', async () => {
      const { host, openedList, trigger } = await setup()
      const opened = openedList[0]
      if (opened === undefined) throw new Error('missing opened')
      trigger(0, makeDialog())
      vi.spyOn(opened.page, 'close').mockImplementation(async () => opened.fireDestroyed())
      await call(host, 'browser.closeContext', {}, ctx())
      expect((await call(host, 'dialog.accept', { dialogId: 'd-0' }, ctx())).result).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
    })

    it('notify throw on dialog.opened does not escape listener and next dialog still gets an id', async () => {
      const { host, events, trigger, pageIds } = await setup(1, true)
      trigger(0, makeDialog())
      expect(() => trigger(0, makeDialog())).not.toThrow()
      expect(dialogEvents(events).map((e) => e.params.dialogId)).toEqual(['d-1'])
      expect(dialogEvents(events)[0]?.params.pageId).toBe(pageIds[0])
      expect((await call(host, 'dialog.accept', { dialogId: 'd-1' }, ctx())).result).toEqual({
        ok: true,
        value: null
      })
    })
  })
  describe('B6b-3n-1 downloads', () => {
    class FakeDownloadItem implements BrowserHostDownloadItem {
      savePath?: string
      savedDuringHandler = false
      received = 0
      total = 0
      filename = 'a.txt'
      url = 'https://x.test/a'
      cancelCalls = 0
      updatedListener?: (state: string) => void
      doneListener?: (state: 'completed' | 'cancelled' | 'interrupted') => void
      setSavePath(p: string): void {
        this.savePath = p
        this.savedDuringHandler = true
      }
      getReceivedBytes(): number {
        return this.received
      }
      getTotalBytes(): number {
        return this.total
      }
      getFilename(): string {
        return this.filename
      }
      getURL(): string {
        return this.url
      }
      cancel(): void {
        this.cancelCalls += 1
      }
      onUpdated(listener: (state: string) => void): void {
        this.updatedListener = listener
      }
      onceDone(listener: (state: 'completed' | 'cancelled' | 'interrupted') => void): void {
        this.doneListener = listener
      }
      emitUpdated(): void {
        this.updatedListener?.('progressing')
      }
      emitDone(state: 'completed' | 'cancelled' | 'interrupted'): void {
        this.doneListener?.(state)
      }
    }
    const makeEvent = () => ({
      prevented: false,
      preventDefault(): void {
        this.prevented = true
      }
    })
    const setup = async (ids = [101], configure = true, throwOnStarted = false) => {
      const openedList = ids.map((id) => makeOpenedHostPage(id))
      let index = 0
      let now = 0
      const deleteFile = vi.fn()
      const copyFile = vi.fn(async (_source: string, _destination: string) => undefined)
      const events: Array<{ event: string; params: unknown }> = []
      let threwStarted = false
      const app = new FakeApp()
      const session = new FakeSession()
      const host = createBrowserHost({
        app,
        profileRoot: '/profile-root',
        fromPartition: () => session,
        mkdirSync: () => undefined,
        openPage: async () => {
          const next = openedList[index]
          index += 1
          if (next === undefined) throw new Error('no more pages')
          return next
        },
        notify: (event, params) => {
          if (throwOnStarted && event === 'download.started' && !threwStarted) {
            threwStarted = true
            throw new Error('notify failed')
          }
          events.push({ event, params })
        },
        randomUUID: (() => {
          let n = 0
          return () => `uuid-${++n}`
        })(),
        now: () => now,
        deleteFile,
        copyFile
      })
      app.readyResolve()
      await host.ready()
      if (configure) {
        await call(host, 'browser.configure', {
          proxyPort: 4321,
          viewport: { width: 800, height: 600 }
        })
      }
      const pageIds: string[] = []
      for (let i = 0; i < (configure ? ids.length : 0); i += 1) {
        const out = await call(host, 'browser.newPage', { timeout: 2 })
        const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
        if (!parsed.ok) throw new Error('newPage failed')
        pageIds.push(parsed.value.pageId)
      }
      const fire = (id: number, item: FakeDownloadItem) => {
        const event = makeEvent()
        session.willDownloadListener?.(event, item, { id })
        return event
      }
      return {
        host,
        session,
        openedList,
        pageIds,
        events,
        deleteFile,
        copyFile,
        fire,
        setNow: (v: number) => {
          now = v
        }
      }
    }

    it('setSavePath is synchronous and path is profileRoot/downloads/uuid.part', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      expect(item.savedDuringHandler).toBe(true)
      expect(item.savePath).toBe(path.join('/profile-root', 'downloads', 'uuid-1.part'))
      expect(h.events.filter((e) => e.event === 'download.started').map((e) => e.params)).toEqual([
        { pageId: 'p-1', downloadId: 'dl-0', suggestedFilename: 'a.txt', url: 'https://x.test/a' }
      ])
    })

    it('unconfigured and unknown page downloads preventDefault + cancel and emit nothing', async () => {
      const un = await setup([101], false)
      const i1 = new FakeDownloadItem()
      const e1 = un.fire(101, i1)
      expect(e1.prevented).toBe(true)
      expect(i1.cancelCalls).toBe(1)
      expect(un.events).toEqual([])
      const h = await setup()
      const i2 = new FakeDownloadItem()
      const e2 = h.fire(999, i2)
      expect(e2.prevented).toBe(true)
      expect(i2.cancelCalls).toBe(1)
      expect(h.events.filter((e) => e.event === 'download.started')).toHaveLength(0)
    })

    it('two pages map to correct pageIds; closed page download is rejected', async () => {
      const h = await setup([201, 202])
      const i1 = new FakeDownloadItem()
      const i2 = new FakeDownloadItem()
      h.fire(202, i2)
      h.fire(201, i1)
      expect(
        h.events.filter((e) => e.event === 'download.started').map((e) => e.params)
      ).toMatchObject([{ pageId: 'p-2' }, { pageId: 'p-1' }])
      h.openedList[1]?.fireDestroyed()
      const i3 = new FakeDownloadItem()
      const e3 = h.fire(202, i3)
      expect(e3.prevented).toBe(true)
      expect(i3.cancelCalls).toBe(1)
      expect(h.events.filter((e) => e.event === 'download.started')).toHaveLength(2)
    })

    it('oversized suggestedFilename only / url only sets null + oversized', async () => {
      const h = await setup()
      const a = new FakeDownloadItem()
      a.filename = 'f'.repeat(32_769)
      h.fire(101, a)
      const b = new FakeDownloadItem()
      b.url = 'u'.repeat(2_097_153)
      h.fire(101, b)
      expect(
        h.events.filter((e) => e.event === 'download.started').map((e) => e.params)
      ).toMatchObject([
        { suggestedFilename: null, url: 'https://x.test/a', oversized: true },
        { suggestedFilename: 'a.txt', url: null, oversized: true }
      ])
    })

    const isRecord = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null
    const byName = (events: Array<{ event: string; params: unknown }>, name: string) =>
      events.filter((e) => e.event === name)

    it('started fields are correct and downloadId increments', async () => {
      const h = await setup()
      h.fire(101, new FakeDownloadItem())
      const item2 = new FakeDownloadItem()
      item2.filename = 'b.txt'
      item2.url = 'https://x.test/b'
      h.fire(101, item2)
      const started = byName(h.events, 'download.started')
      expect(started.map((e) => e.params)).toEqual([
        { pageId: 'p-1', downloadId: 'dl-0', suggestedFilename: 'a.txt', url: 'https://x.test/a' },
        { pageId: 'p-1', downloadId: 'dl-1', suggestedFilename: 'b.txt', url: 'https://x.test/b' }
      ])
      for (const e of started) {
        if (!isRecord(e.params)) throw new Error('bad params')
        expect(Object.keys(e.params).sort()).toEqual([
          'downloadId',
          'pageId',
          'suggestedFilename',
          'url'
        ])
      }
    })

    it('progress throttles to 200ms and skips unchanged bytes', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      item.received = 10
      h.setNow(0)
      item.emitUpdated()
      expect(byName(h.events, 'download.progress')).toHaveLength(1)
      h.setNow(100)
      item.received = 20
      item.emitUpdated()
      expect(byName(h.events, 'download.progress')).toHaveLength(1)
      h.setNow(201)
      item.received = 30
      item.emitUpdated()
      expect(byName(h.events, 'download.progress')).toHaveLength(2)
      expect(byName(h.events, 'download.progress')[1]?.params).toMatchObject({ receivedBytes: 30 })
      h.setNow(500)
      item.emitUpdated()
      expect(byName(h.events, 'download.progress')).toHaveLength(2)
    })

    it('done sends final progress only when bytes changed, before finished', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      item.received = 10
      h.setNow(0)
      item.emitUpdated()
      item.received = 25
      h.setNow(50)
      item.emitDone('completed')
      const names = h.events.filter((e) => e.event.startsWith('download.')).map((e) => e.event)
      expect(names).toEqual([
        'download.started',
        'download.progress',
        'download.progress',
        'download.finished'
      ])
      expect(byName(h.events, 'download.progress')[1]?.params).toMatchObject({ receivedBytes: 25 })
      const h2 = await setup()
      const item2 = new FakeDownloadItem()
      h2.fire(101, item2)
      item2.received = 10
      item2.emitUpdated()
      item2.emitDone('completed')
      expect(h2.events.filter((e) => e.event.startsWith('download.')).map((e) => e.event)).toEqual([
        'download.started',
        'download.progress',
        'download.finished'
      ])
    })

    it('finished params exact for 3 states; deletes part for cancelled/interrupted only; delete error ignored', async () => {
      for (const state of ['completed', 'cancelled', 'interrupted'] as const) {
        const h = await setup()
        const item = new FakeDownloadItem()
        h.fire(101, item)
        item.received = 7
        item.emitDone(state)
        const finished = byName(h.events, 'download.finished')
        expect(finished).toHaveLength(1)
        if (!isRecord(finished[0]?.params)) throw new Error('bad params')
        expect(Object.keys(finished[0].params).sort()).toEqual([
          'downloadId',
          'receivedBytes',
          'state'
        ])
        expect(finished[0].params).toEqual({ downloadId: 'dl-0', state, receivedBytes: 7 })
        if (state === 'completed') expect(h.deleteFile).not.toHaveBeenCalled()
        else expect(h.deleteFile).toHaveBeenCalledWith(item.savePath)
      }
      const h = await setup()
      h.deleteFile.mockImplementation(() => {
        throw new Error('delete failed')
      })
      const item = new FakeDownloadItem()
      h.fire(101, item)
      item.emitDone('cancelled')
      expect(byName(h.events, 'download.finished')).toHaveLength(1)
    })

    it('event order is started -> progress -> finished', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      item.received = 5
      item.emitUpdated()
      item.emitDone('completed')
      expect(h.events.filter((e) => e.event.startsWith('download.')).map((e) => e.event)).toEqual([
        'download.started',
        'download.progress',
        'download.finished'
      ])
    })

    it('notify throw on started does not break progress/finished and next id increments', async () => {
      const h = await setup([101], true, true)
      const item = new FakeDownloadItem()
      h.fire(101, item)
      item.received = 5
      item.emitUpdated()
      item.emitDone('completed')
      expect(byName(h.events, 'download.started')).toHaveLength(0)
      expect(byName(h.events, 'download.progress')).toHaveLength(1)
      expect(byName(h.events, 'download.finished')).toHaveLength(1)
      const item2 = new FakeDownloadItem()
      h.fire(101, item2)
      expect(byName(h.events, 'download.started').map((e) => e.params)).toMatchObject([
        { downloadId: 'dl-1' }
      ])
    })

    const ctx = (signal?: AbortSignal): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal: signal ?? new AbortController().signal,
      isCancelled: () => false
    })

    it('saveAs completed copies twice and returns null', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      item.received = 3
      item.emitDone('completed')
      expect(
        (await call(h.host, 'download.saveAs', { downloadId: 'dl-0', path: '/dst/a' }, ctx()))
          .result
      ).toEqual({ ok: true, value: null })
      expect(h.copyFile).toHaveBeenCalledWith(item.savePath, '/dst/a')
      expect(
        (await call(h.host, 'download.saveAs', { downloadId: 'dl-0', path: '/dst/b' }, ctx()))
          .result
      ).toEqual({ ok: true, value: null })
      expect(h.copyFile).toHaveBeenCalledTimes(2)
    })

    it('saveAs progressing waits for done and copies after completion', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      const pending = call(h.host, 'download.saveAs', { downloadId: 'dl-0', path: '/dst/a' }, ctx())
      await Promise.resolve()
      expect(h.copyFile).not.toHaveBeenCalled()
      item.received = 9
      item.emitDone('completed')
      expect((await pending).result).toEqual({ ok: true, value: null })
      expect(h.copyFile).toHaveBeenCalledWith(item.savePath, '/dst/a')
    })

    it('saveAs cancelled/interrupted returns exact cancelled message without copy; copy failure call failed; unknown call failed', async () => {
      for (const state of ['cancelled', 'interrupted'] as const) {
        const h = await setup()
        const item = new FakeDownloadItem()
        h.fire(101, item)
        item.emitDone(state)
        const out = await call(
          h.host,
          'download.saveAs',
          { downloadId: 'dl-0', path: '/dst/a' },
          ctx()
        )
        expect(out.result).toEqual({
          ok: false,
          error: { tag: 'DriverError', message: 'Download.save_as: canceled' }
        })
        expect(h.copyFile).not.toHaveBeenCalled()
      }
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      item.emitDone('completed')
      h.copyFile.mockRejectedValueOnce(new Error('secret /path'))
      const fail = await call(
        h.host,
        'download.saveAs',
        { downloadId: 'dl-0', path: '/dst/a' },
        ctx()
      )
      expect(fail.result).toEqual({
        ok: false,
        error: { tag: 'DriverError', message: 'the call failed' }
      })
      expect(
        (await call(h.host, 'download.saveAs', { downloadId: 'dl-9', path: '/dst/a' }, ctx()))
          .result
      ).toMatchObject({ ok: false, error: { tag: 'DriverError', message: 'the call failed' } })
    })

    it('saveAs aborted flag and abort while waiting cancel without copy and cleanup', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      expect(
        (
          await call(
            h.host,
            'download.saveAs',
            { downloadId: 'dl-0', path: '/dst/a', aborted: true },
            ctx()
          )
        ).result
      ).toMatchObject({ ok: false, error: { message: 'the call was cancelled' } })
      const controller = new AbortController()
      const pending = call(
        h.host,
        'download.saveAs',
        { downloadId: 'dl-0', path: '/dst/a' },
        ctx(controller.signal)
      )
      await Promise.resolve()
      controller.abort()
      expect((await pending).result).toMatchObject({
        ok: false,
        error: { message: 'the call was cancelled' }
      })
      item.emitDone('completed')
      expect(h.copyFile).not.toHaveBeenCalled()
    })

    it('cancel progressing calls item.cancel; completed/aborted/unknown/throw behavior', async () => {
      const h = await setup()
      const item = new FakeDownloadItem()
      h.fire(101, item)
      expect((await call(h.host, 'download.cancel', { downloadId: 'dl-0' }, ctx())).result).toEqual(
        { ok: true, value: null }
      )
      expect(item.cancelCalls).toBe(1)
      const item2 = new FakeDownloadItem()
      h.fire(101, item2)
      item2.emitDone('completed')
      expect((await call(h.host, 'download.cancel', { downloadId: 'dl-1' }, ctx())).result).toEqual(
        { ok: true, value: null }
      )
      expect(item2.cancelCalls).toBe(0)
      expect(
        (await call(h.host, 'download.cancel', { downloadId: 'dl-1', aborted: true }, ctx())).result
      ).toMatchObject({ ok: false, error: { message: 'the call was cancelled' } })
      expect(
        (await call(h.host, 'download.cancel', { downloadId: 'dl-9' }, ctx())).result
      ).toMatchObject({ ok: false, error: { tag: 'DriverError', message: 'the call failed' } })
      const item3 = new FakeDownloadItem()
      h.fire(101, item3)
      item3.cancel = () => {
        throw new Error('cancel failed')
      }
      expect((await call(h.host, 'download.cancel', { downloadId: 'dl-2' }, ctx())).result).toEqual(
        { ok: false, error: { tag: 'DriverError', message: 'the call failed' } }
      )
    })

    it('closeContext cancels progressing downloads, fails waiting saveAs with TargetClosed, deletes completed part', async () => {
      const h = await setup()
      const a = new FakeDownloadItem()
      const b = new FakeDownloadItem()
      const c = new FakeDownloadItem()
      h.fire(101, a)
      h.fire(101, b)
      h.fire(101, c)
      b.emitDone('completed')
      const pendingSave = call(
        h.host,
        'download.saveAs',
        { downloadId: 'dl-2', path: '/dst/c' },
        ctx()
      )
      await Promise.resolve()
      const opened = h.openedList[0]
      if (opened === undefined) throw new Error('missing page')
      vi.spyOn(opened.page, 'close').mockImplementation(async () => opened.fireDestroyed())
      expect((await call(h.host, 'browser.closeContext', {}, ctx())).result).toEqual({
        ok: true,
        value: null
      })
      expect(a.cancelCalls).toBe(1)
      expect(c.cancelCalls).toBe(1)
      expect(b.cancelCalls).toBe(0)
      expect((await pendingSave).result).toEqual({
        ok: false,
        error: {
          tag: 'DriverError',
          message: 'Download.save_as: Target page, context or browser has been closed'
        }
      })
      expect(h.deleteFile).toHaveBeenCalledWith(b.savePath)
    })

    it('after closeContext saveAs and cancel return DriverDisconnectedError', async () => {
      const h = await setup()
      const a = new FakeDownloadItem()
      const b = new FakeDownloadItem()
      h.fire(101, a)
      h.fire(101, b)
      b.emitDone('completed')
      const opened = h.openedList[0]
      if (opened === undefined) throw new Error('missing page')
      vi.spyOn(opened.page, 'close').mockImplementation(async () => opened.fireDestroyed())
      await call(h.host, 'browser.closeContext', {}, ctx())
      expect(
        (await call(h.host, 'download.saveAs', { downloadId: 'dl-1', path: '/dst/b' }, ctx()))
          .result
      ).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
      expect(
        (await call(h.host, 'download.cancel', { downloadId: 'dl-0' }, ctx())).result
      ).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
    })

    it('closeContext succeeds even when item.cancel and deleteFile throw; later calls disconnected', async () => {
      const h = await setup()
      const a = new FakeDownloadItem()
      const b = new FakeDownloadItem()
      h.fire(101, a)
      h.fire(101, b)
      b.emitDone('completed')
      a.cancel = () => {
        throw new Error('cancel boom')
      }
      h.deleteFile.mockImplementation(() => {
        throw new Error('delete boom')
      })
      const opened = h.openedList[0]
      if (opened === undefined) throw new Error('missing page')
      vi.spyOn(opened.page, 'close').mockImplementation(async () => opened.fireDestroyed())
      expect((await call(h.host, 'browser.closeContext', {}, ctx())).result).toEqual({
        ok: true,
        value: null
      })
      expect(
        (await call(h.host, 'download.saveAs', { downloadId: 'dl-1', path: '/dst/b' }, ctx()))
          .result
      ).toMatchObject({
        ok: false,
        error: { tag: 'DriverDisconnectedError', message: 'the browser closed unexpectedly' }
      })
    })

    it('during closeContext a completed download saveAs still copies while page close is pending', async () => {
      const h = await setup()
      const b = new FakeDownloadItem()
      h.fire(101, b)
      b.emitDone('completed')
      const opened = h.openedList[0]
      if (opened === undefined) throw new Error('missing page')
      let releaseClose: () => void = () => {}
      vi.spyOn(opened.page, 'close').mockImplementation(async () => {
        await new Promise<void>((resolve) => {
          releaseClose = resolve
        })
        opened.fireDestroyed()
      })
      const closing = call(h.host, 'browser.closeContext', {}, ctx())
      await Promise.resolve()
      await Promise.resolve()
      const saved = await call(
        h.host,
        'download.saveAs',
        { downloadId: 'dl-0', path: '/dst/b' },
        ctx()
      )
      expect(saved.result).toEqual({ ok: true, value: null })
      expect(h.copyFile).toHaveBeenCalledWith(b.savePath, '/dst/b')
      releaseClose()
      expect((await closing).result).toEqual({ ok: true, value: null })
    })
  })
  describe('B6b-3o-2a window open handling', () => {
    const setupWindowHost = async (ids: number[]) => {
      const openedList = ids.map((id) => makeOpenedHostPage(id))
      let index = 0
      let openCalls = 0
      const events: Array<{ event: string; params: unknown }> = []
      const app = new FakeApp()
      const session = new FakeSession()
      const host = createBrowserHost({
        app,
        profileRoot: '/profile-root',
        fromPartition: () => session,
        mkdirSync: () => undefined,
        openPage: async () => {
          openCalls += 1
          const next = openedList[index]
          index += 1
          if (next === undefined) throw new Error('no more pages')
          return next
        },
        notify: (event, params) => {
          events.push({ event, params })
        }
      })
      app.readyResolve()
      await host.ready()
      await call(host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      const out = await call(host, 'browser.newPage', { timeout: 2 })
      const parsed = parseRpcResult('browser.newPage', out.result, out.body?.byteLength ?? 0)
      if (!parsed.ok) throw new Error('newPage failed')
      events.length = 0
      const opener = openedList[0]
      if (opener === undefined) throw new Error('missing opener')
      const openerWc = new FakeWebContents(opener.webContents.id)
      app.emitWebContents(openerWc)
      const flush = async (): Promise<void> => {
        for (let i = 0; i < 12; i += 1) await Promise.resolve()
      }
      return {
        host,
        app,
        events,
        openedList,
        openerWc,
        openCalls: () => openCalls,
        flush
      }
    }

    const invalidDetails: unknown[] = [null, 'x', {}, { url: 1 }, []]
    it.each(invalidDetails)(
      'invalid details %# always returns deny and does nothing',
      async (details) => {
        const h = await setupWindowHost([201, 202])
        expect(h.openerWc.openHandler?.(details)).toEqual({ action: 'deny' })
        await h.flush()
        expect(h.events).toEqual([])
        expect(h.openCalls()).toBe(1)
      }
    )

    it('http url emits window.opening then page.opened and loadURL with empty options', async () => {
      const h = await setupWindowHost([201, 202])
      const second = h.openedList[1]
      if (second === undefined) throw new Error('missing page')
      const loadSpy = vi.spyOn(second.webContents, 'loadURL')
      expect(h.openerWc.openHandler?.({ url: 'https://a.test/x' })).toEqual({ action: 'deny' })
      await h.flush()
      expect(h.events).toEqual([
        { event: 'window.opening', params: { pageId: 'p-1' } },
        {
          event: 'page.opened',
          params: { pageId: 'p-2', openerId: 'p-1', url: 'about:blank' }
        }
      ])
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith('https://a.test/x', {})
    })

    const referrerCases: Array<{
      label: string
      referrer: unknown
      expected: Record<string, unknown>
    }> = [
      {
        label: 'valid referrer',
        referrer: { url: 'https://r.test/', policy: 'strict-origin-when-cross-origin' },
        expected: {
          httpReferrer: { url: 'https://r.test/', policy: 'strict-origin-when-cross-origin' }
        }
      },
      {
        label: 'empty url',
        referrer: { url: '', policy: 'default' },
        expected: {}
      },
      {
        label: 'bogus policy',
        referrer: { url: 'https://r.test/', policy: 'bogus' },
        expected: {}
      },
      {
        label: 'non-string url',
        referrer: { url: 1, policy: 'default' },
        expected: {}
      },
      { label: 'string referrer', referrer: 'https://r.test/', expected: {} },
      { label: 'null referrer', referrer: null, expected: {} }
    ]
    it.each(referrerCases)('referrer $label', async ({ referrer, expected }) => {
      const h = await setupWindowHost([201, 202])
      const second = h.openedList[1]
      if (second === undefined) throw new Error('missing page')
      const loadSpy = vi.spyOn(second.webContents, 'loadURL')
      expect(h.openerWc.openHandler?.({ url: 'https://a.test/x', referrer })).toEqual({
        action: 'deny'
      })
      await h.flush()
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledWith('https://a.test/x', expected)
    })

    it('valid postBody with boundary sets postData and extraHeaders', async () => {
      const h = await setupWindowHost([201, 202])
      const second = h.openedList[1]
      if (second === undefined) throw new Error('missing page')
      const loadSpy = vi.spyOn(second.webContents, 'loadURL')
      h.openerWc.openHandler?.({
        url: 'https://a.test/x',
        postBody: {
          contentType: 'multipart/form-data',
          boundary: '----b1',
          data: [{ type: 'rawData', bytes: Buffer.from('a=1') }]
        }
      })
      await h.flush()
      expect(loadSpy).toHaveBeenCalledWith('https://a.test/x', {
        postData: [{ type: 'rawData', bytes: Buffer.from('a=1') }],
        extraHeaders: 'Content-Type: multipart/form-data; boundary=----b1'
      })
    })

    it('valid postBody without boundary has no boundary in extraHeaders', async () => {
      const h = await setupWindowHost([201, 202])
      const second = h.openedList[1]
      if (second === undefined) throw new Error('missing page')
      const loadSpy = vi.spyOn(second.webContents, 'loadURL')
      h.openerWc.openHandler?.({
        url: 'https://a.test/x',
        postBody: {
          contentType: 'application/x-www-form-urlencoded',
          data: [{ type: 'rawData', bytes: Buffer.from('a=1') }]
        }
      })
      await h.flush()
      expect(loadSpy).toHaveBeenCalledWith('https://a.test/x', {
        postData: [{ type: 'rawData', bytes: Buffer.from('a=1') }],
        extraHeaders: 'Content-Type: application/x-www-form-urlencoded'
      })
    })

    const invalidPostBodies: unknown[] = [
      { contentType: 'multipart/form-data', data: [{ type: 'file', filePath: 'C:/secret.txt' }] },
      {
        contentType: 'multipart/form-data\r\nX-Evil: 1',
        data: [{ type: 'rawData', bytes: Buffer.from('a=1') }]
      },
      {
        contentType: 'multipart/form-data',
        boundary: 'b\r\nX-Evil: 1',
        data: [{ type: 'rawData', bytes: Buffer.from('a=1') }]
      },
      {
        contentType: 'multipart/form-data',
        data: [{ type: 'rawData', bytes: 'a=1' }]
      },
      { contentType: 'multipart/form-data', data: 'not-array' },
      'post-body-string',
      {
        contentType: 'a'.repeat(1025),
        data: [{ type: 'rawData', bytes: Buffer.from('a=1') }]
      }
    ]
    it.each(invalidPostBodies)(
      'invalid postBody %# still opens page but does not call loadURL',
      async (postBody) => {
        const h = await setupWindowHost([201, 202])
        const second = h.openedList[1]
        if (second === undefined) throw new Error('missing page')
        const loadSpy = vi.spyOn(second.webContents, 'loadURL')
        expect(h.openerWc.openHandler?.({ url: 'https://a.test/x', postBody })).toEqual({
          action: 'deny'
        })
        await h.flush()
        expect(h.events).toEqual([
          { event: 'window.opening', params: { pageId: 'p-1' } },
          {
            event: 'page.opened',
            params: { pageId: 'p-2', openerId: 'p-1', url: 'about:blank' }
          }
        ])
        expect(loadSpy).not.toHaveBeenCalled()
      }
    )

    it.each(['data:text/html,x', 'file:///C:/x', 'javascript:alert(1)', 'about:blank'])(
      'non-http url %s opens about:blank page without loadURL',
      async (url) => {
        const h = await setupWindowHost([201, 202])
        const second = h.openedList[1]
        if (second === undefined) throw new Error('missing page')
        const loadSpy = vi.spyOn(second.webContents, 'loadURL')
        expect(h.openerWc.openHandler?.({ url })).toEqual({ action: 'deny' })
        await h.flush()
        expect(h.events).toEqual([
          { event: 'window.opening', params: { pageId: 'p-1' } },
          {
            event: 'page.opened',
            params: { pageId: 'p-2', openerId: 'p-1', url: 'about:blank' }
          }
        ])
        expect(loadSpy).not.toHaveBeenCalled()
      }
    )

    it('unknown opener webContents id opens nothing and emits no notification', async () => {
      const h = await setupWindowHost([201, 202])
      const unknown = new FakeWebContents(999)
      h.app.emitWebContents(unknown)
      expect(unknown.openHandler?.({ url: 'https://a.test/x' })).toEqual({ action: 'deny' })
      await h.flush()
      expect(h.events).toEqual([])
      expect(h.openCalls()).toBe(1)
    })

    it('nested window open uses popup page as openerId', async () => {
      const h = await setupWindowHost([201, 202, 203])
      h.openerWc.openHandler?.({ url: 'https://a.test/first' })
      await h.flush()
      const popupWc = new FakeWebContents(202)
      h.app.emitWebContents(popupWc)
      expect(popupWc.openHandler?.({ url: 'https://a.test/nested' })).toEqual({ action: 'deny' })
      await h.flush()
      expect(h.events).toEqual([
        { event: 'window.opening', params: { pageId: 'p-1' } },
        { event: 'page.opened', params: { pageId: 'p-2', openerId: 'p-1', url: 'about:blank' } },
        { event: 'window.opening', params: { pageId: 'p-2' } },
        { event: 'page.opened', params: { pageId: 'p-3', openerId: 'p-2', url: 'about:blank' } }
      ])
    })
  })
  describe('B6b-3o-2c window limits and failures', () => {
    const flushMany = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
    }
    const ctx = (): PipeHandlerContext => ({
      id: 1,
      body: Buffer.alloc(0),
      signal: new AbortController().signal,
      isCancelled: () => false
    })
    const setupPopupHost = async (
      initialIds: number[],
      onPopup: (options: { signal: AbortSignal }) => Promise<OpenedHostPage>,
      throwOnWindowOpening = false
    ) => {
      const initialPages = initialIds.map((id) => makeOpenedHostPage(id))
      let initialIndex = 0
      let popupCalls = 0
      const events: Array<{ event: string; params: unknown }> = []
      const app = new FakeApp()
      const session = new FakeSession()
      const host = createBrowserHost({
        app,
        profileRoot: '/profile-root',
        fromPartition: () => session,
        mkdirSync: () => undefined,
        openPage: async (options) => {
          if (options.timeoutMs === 30_000) {
            popupCalls += 1
            return await onPopup({ signal: options.signal })
          }
          const next = initialPages[initialIndex]
          initialIndex += 1
          if (next === undefined) throw new Error('no more initial pages')
          return next
        },
        notify: (event, params) => {
          if (throwOnWindowOpening && event === 'window.opening') {
            throw new Error('notify failed')
          }
          events.push({ event, params })
        }
      })
      app.readyResolve()
      await host.ready()
      await call(host, 'browser.configure', {
        proxyPort: 4321,
        viewport: { width: 800, height: 600 }
      })
      for (let i = 0; i < initialIds.length; i += 1) {
        await call(host, 'browser.newPage', { timeout: 2 })
      }
      events.length = 0
      const opener = initialPages[0]
      if (opener === undefined) throw new Error('missing opener')
      const openerWc = new FakeWebContents(opener.webContents.id)
      app.emitWebContents(openerWc)
      return {
        host,
        app,
        events,
        initialPages,
        openerWc,
        popupCalls: () => popupCalls,
        flush: flushMany
      }
    }

    it('limits popups in flight to 4 and accepts again after one finishes', async () => {
      const resolvers: Array<(opened: OpenedHostPage) => void> = []
      const h = await setupPopupHost([201], (options) => {
        void options
        return new Promise<OpenedHostPage>((resolve) => resolvers.push(resolve))
      })
      for (let i = 0; i < 5; i += 1) {
        expect(h.openerWc.openHandler?.({ url: `https://a.test/${i}` })).toEqual({
          action: 'deny'
        })
      }
      expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(4)
      expect(h.events.filter((e) => e.event === 'page.opened')).toHaveLength(0)
      await h.flush()
      const firstResolver = resolvers[0]
      if (firstResolver === undefined) throw new Error('missing resolver')
      firstResolver(makeOpenedHostPage(202))
      await h.flush()
      expect(h.events.filter((e) => e.event === 'page.opened')).toHaveLength(1)
      h.openerWc.openHandler?.({ url: 'https://a.test/after' })
      expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(5)
    })

    it('rejects popup at total page limit 40 including while a popup is opening', async () => {
      const initialIds = Array.from({ length: 39 }, (_, i) => 500 + i)
      const resolvers: Array<(opened: OpenedHostPage) => void> = []
      const h = await setupPopupHost(initialIds, (options) => {
        void options
        return new Promise<OpenedHostPage>((resolve) => resolvers.push(resolve))
      })
      h.openerWc.openHandler?.({ url: 'https://a.test/first' })
      await h.flush()
      expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(1)
      h.openerWc.openHandler?.({ url: 'https://a.test/second' })
      expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(1)
      const firstResolver = resolvers[0]
      if (firstResolver === undefined) throw new Error('missing resolver')
      firstResolver(makeOpenedHostPage(600))
      await h.flush()
      expect(h.events.filter((e) => e.event === 'page.opened')).toHaveLength(1)
      h.openerWc.openHandler?.({ url: 'https://a.test/third' })
      expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(1)
    })

    it('ignores window open while closeContext is in progress', async () => {
      const h = await setupPopupHost([201, 202], async () => makeOpenedHostPage(202))
      const opener = h.initialPages[0]
      if (opener === undefined) throw new Error('missing opener')
      let releaseClose: () => void = () => {}
      vi.spyOn(opener.page, 'close').mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            releaseClose = () => {
              opener.fireDestroyed()
              resolve()
            }
          })
      )
      const closing = call(h.host, 'browser.closeContext', {}, ctx())
      await flushMany()
      expect(h.openerWc.openHandler?.({ url: 'https://a.test/x' })).toEqual({ action: 'deny' })
      expect(h.events).toEqual([])
      expect(h.popupCalls()).toBe(0)
      releaseClose()
      const out = await closing
      expect(out.result).toEqual({ ok: true, value: null })
    })

    it('closeContext aborts a popup open in flight without page.opened and finishes', async () => {
      let popupSignal: AbortSignal | undefined
      const h = await setupPopupHost([201], (options) => {
        popupSignal = options.signal
        return new Promise<OpenedHostPage>((_resolve, reject) => {
          options.signal.addEventListener('abort', () => {
            reject(new DriverError('the call was cancelled'))
          })
        })
      })
      h.openerWc.openHandler?.({ url: 'https://a.test/slow' })
      await h.flush()
      expect(popupSignal?.aborted).toBe(false)
      const closing = call(h.host, 'browser.closeContext', {}, ctx())
      const out = await closing
      expect(out.result).toEqual({ ok: true, value: null })
      expect(popupSignal?.aborted).toBe(true)
      expect(
        h.events
          .filter((e) => e.event === 'page.opened')
          .some((e) => {
            const p = e.params
            return typeof p === 'object' && p !== null && 'pageId' in p && p.pageId === 'p-2'
          })
      ).toBe(false)
    })

    it('openPage rejections still emit window.opening each time and counter returns to zero', async () => {
      const h = await setupPopupHost([201], async () => {
        throw new Error('open failed')
      })
      for (let i = 0; i < 5; i += 1) {
        h.openerWc.openHandler?.({ url: `https://a.test/fail-${i}` })
        await h.flush()
        expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(i + 1)
        expect(h.events.filter((e) => e.event === 'page.opened')).toHaveLength(0)
      }
    })

    it.each(['sync', 'reject'])(
      'loadURL %s failure is swallowed and next popup is accepted',
      async (mode) => {
        const popupPages = [makeOpenedHostPage(202), makeOpenedHostPage(203)]
        let popupIndex = 0
        const h = await setupPopupHost([201], async () => {
          const next = popupPages[popupIndex]
          popupIndex += 1
          if (next === undefined) throw new Error('no more popup pages')
          return next
        })
        const firstPopup = popupPages[0]
        if (firstPopup === undefined) throw new Error('missing popup page')
        const loadSpy = vi.spyOn(firstPopup.webContents, 'loadURL').mockImplementation(() => {
          if (mode === 'sync') throw new Error('sync load failure')
          return Promise.reject(new Error('async load failure'))
        })
        h.openerWc.openHandler?.({ url: 'https://a.test/one' })
        await h.flush()
        expect(loadSpy).toHaveBeenCalledTimes(1)
        expect(h.events.filter((e) => e.event === 'page.opened')).toHaveLength(1)
        h.openerWc.openHandler?.({ url: 'https://a.test/two' })
        await h.flush()
        expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(2)
        expect(h.events.filter((e) => e.event === 'page.opened')).toHaveLength(2)
      }
    )

    it('notify throw on window.opening still returns deny and opens page', async () => {
      const h = await setupPopupHost([201], async () => makeOpenedHostPage(202), true)
      expect(h.openerWc.openHandler?.({ url: 'https://a.test/x' })).toEqual({ action: 'deny' })
      await h.flush()
      expect(h.events.filter((e) => e.event === 'window.opening')).toHaveLength(0)
      expect(h.events.filter((e) => e.event === 'page.opened')).toHaveLength(1)
    })
  })
})
