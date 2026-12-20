import { afterEach, describe, expect, it, vi } from 'vitest'
import { DriverError, DriverTimeoutError } from './agentThreadBrowserErrors'
import type { HostNativeImage, HostNativeImageFactory } from './agentThreadBrowserHostPorts'
import {
  createElectronDebuggerTransport,
  installHostWindowGuards,
  openHostPage,
  rendererReady,
  type BrowserHostCdpWebContents,
  type BrowserHostDebugger,
  type HostGuardWindow
} from './agentThreadBrowserHostCdp'

class FakeDebugger implements BrowserHostDebugger {
  attached = 0
  detachCalls = 0
  unsubscribes = 0
  messageListener?: (method: string, params: unknown, sessionId: string) => void
  detachListener?: (reason: string) => void
  commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = []
  failOn?: string
  hangOn?: string
  failError: Error = new Error('cdp-fail')
  attachError?: Error
  commandHook?: (method: string) => void
  attach(): void {
    this.attached += 1
    if (this.attachError !== undefined) throw this.attachError
  }
  detach(): void {
    this.detachCalls += 1
  }
  async sendCommand(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<unknown> {
    this.commands.push({
      method,
      ...(params === undefined ? {} : { params }),
      ...(sessionId === undefined ? {} : { sessionId })
    })
    this.commandHook?.(method)
    if (this.hangOn === method) return new Promise(() => {})
    if (this.failOn === method) throw this.failError
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'root', loaderId: 'l1', url: 'about:blank' },
          childFrames: []
        }
      }
    }
    return {}
  }
  onMessage(listener: (method: string, params: unknown, sessionId: string) => void): () => void {
    this.messageListener = listener
    return () => {
      this.unsubscribes += 1
      this.messageListener = undefined
    }
  }
  onDetach(listener: (reason: string) => void): () => void {
    this.detachListener = listener
    return () => {
      this.unsubscribes += 1
      this.detachListener = undefined
    }
  }
  emit(method: string, params: unknown, sessionId: string): void {
    if (this.messageListener !== undefined) this.messageListener(method, params, sessionId)
  }
}

const fakePng = (width: number, height: number): Uint8Array => {
  const bytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'ascii')
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return new Uint8Array(bytes)
}
const makeFakeNativeImage = (width = 4, height = 4): HostNativeImage => ({
  isEmpty: () => false,
  getSize: () => ({ width, height }),
  resize: (options) => makeFakeNativeImage(options.width, options.height),
  toPNG: () => fakePng(width, height),
  toJPEG: () => new Uint8Array([1, 2])
})
const fakeNativeImageFactory: HostNativeImageFactory = {
  createFromBuffer: () => makeFakeNativeImage()
}

const makeWin = () => ({
  destroyed: 0,
  visible: false,
  focused: false,
  isVisible() {
    return this.visible
  },
  isFocused() {
    return this.focused
  },
  destroy() {
    this.destroyed += 1
  }
})

type WcOptions = {
  autoReady?: boolean
  throwOnRegister?: string
  throwGetURL?: boolean
  throwPid?: boolean
  pid?: number
  url?: string
  onFinish?: () => void
  abortOnPid?: AbortController
}

const makeWc = (dbg: FakeDebugger, opts: WcOptions = {}) => {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- The fake stores listeners of every WebContents event signature.
  const listeners = new Map<string, Function[]>()
  let url = opts.url ?? 'about:blank'
  let pid = opts.pid ?? 42
  let abortQueued = false
  // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- Same listener store as above.
  const add = (event: string, listener: Function): (() => void) => {
    if (opts.throwOnRegister === event) throw new Error(`register ${event}`)
    const list = listeners.get(event) ?? []
    list.push(listener)
    listeners.set(event, list)
    return () => {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((x) => x !== listener)
      )
    }
  }
  const fire = (event: string, ...args: unknown[]): void => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
  }
  const win = makeWin()
  const captureCalls: Array<{ rect: unknown; options: unknown }> = []
  const closeCalls: unknown[] = []
  let destroyedHandlers: Array<() => void> = []
  let nextFakeWcId = 1
  const wc: BrowserHostCdpWebContents & {
    captureCalls: Array<{ rect: unknown; options: unknown }>
    closeCalls: unknown[]
    fireDestroyedPort(): void
    fireDom(): void
    fireFinish(): void
    fireFail(main: boolean): void
    fireGone(): void
    fireDestroyed(): void
    count(): number
  } = {
    id: nextFakeWcId++,
    debugger: dbg,
    captureCalls,
    closeCalls,
    fireDestroyedPort() {
      for (const handler of [...destroyedHandlers]) handler()
    },
    capturePage: async (rect, options) => {
      captureCalls.push({ rect, options })
      return makeFakeNativeImage(9, 8)
    },
    isDestroyed: () => false,
    close: (options) => {
      closeCalls.push(options)
    },
    on: (_event, listener) => {
      destroyedHandlers.push(listener)
    },
    removeListener: (_event, listener) => {
      destroyedHandlers = destroyedHandlers.filter((item) => item !== listener)
    },
    fireDom() {
      fire('dom-ready')
    },
    fireFinish() {
      opts.onFinish?.()
      fire('did-finish-load')
    },
    fireFail(main) {
      fire('did-fail-load', 1, 'fail', 'about:blank', main)
    },
    fireGone() {
      fire('render-process-gone', {})
    },
    fireDestroyed() {
      fire('destroyed')
    },
    count() {
      let n = 0
      for (const list of listeners.values()) n += list.length
      return n
    },
    loadURL: vi.fn(async () => {
      if (opts.autoReady !== false) {
        queueMicrotask(() => {
          fire('dom-ready')
          if (opts.autoReady === undefined) opts.onFinish?.()
          fire('did-finish-load')
        })
      }
    }),
    getURL: () => {
      if (opts.throwGetURL === true) throw new Error('getURL')
      return url
    },
    getOSProcessId: () => {
      if (opts.throwPid === true) throw new Error('pid')
      if (opts.abortOnPid !== undefined && !abortQueued) {
        abortQueued = true
        const c = opts.abortOnPid
        queueMicrotask(() => c.abort())
      }
      return pid
    },
    onDomReady: (l) => add('dom-ready', l),
    onDidFinishLoad: (l) => add('did-finish-load', l),
    onDidFailLoad: (l) => add('did-fail-load', l),
    onRenderProcessGone: (l) => add('render-process-gone', l),
    onDestroyed: (l) => add('destroyed', l)
  }
  return { win, wc, setUrl: (v: string) => (url = v), setPid: (v: number) => (pid = v) }
}

const cleanupChecks = (
  wc: { count(): number },
  controller: AbortController,
  removeSpy: ReturnType<typeof vi.spyOn>
) => {
  expect(wc.count()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  expect(removeSpy.mock.calls.some((call) => call[0] === 'abort')).toBe(true)
  void controller
}

const catchError = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (error: unknown) => error
  )

afterEach(() => {
  vi.useRealTimers()
})

describe('B6b-2a HostCdp tests', () => {
  it.each([null, [1], 'str', undefined])(
    'transport forwards %s params as message without params field',
    (bad) => {
      const dbg = new FakeDebugger()
      const got: unknown[] = []
      const unsub = createElectronDebuggerTransport(dbg).subscribe((m) => got.push(m))
      dbg.emit('Inspector.targetCrashed', bad, '')
      expect(got).toEqual([{ method: 'Inspector.targetCrashed' }])
      unsub()
      expect(dbg.unsubscribes).toBe(1)
      dbg.emit('Inspector.targetCrashed', bad, '')
      expect(got).toHaveLength(1)
    }
  )

  it('transport forwards object params and sessionId, omits empty sessionId', () => {
    const dbg = new FakeDebugger()
    const got: unknown[] = []
    createElectronDebuggerTransport(dbg).subscribe((m) => got.push(m))
    dbg.emit('X', { a: 1 }, 'S1')
    dbg.emit('X', { a: 2 }, '')
    expect(got).toEqual([
      { method: 'X', params: { a: 1 }, sessionId: 'S1' },
      { method: 'X', params: { a: 2 } }
    ])
  })

  it('success: exact window options, no session key, 7-field override same object, no screen override, attach after loadURL', async () => {
    const dbg = new FakeDebugger()
    const f = makeWc(dbg)
    const events: string[] = []
    const originalLoad = f.wc.loadURL
    f.wc.loadURL = vi.fn(async () => {
      events.push('loadURL')
      await originalLoad('about:blank')
    })
    dbg.attach = () => {
      events.push('attach')
      dbg.attached += 1
    }
    const seen: unknown[] = []
    const opened = await openHostPage({
      viewport: { width: 800, height: 600 },
      timeoutMs: 5000,
      nativeImage: fakeNativeImageFactory,
      createWindow: (options) => {
        seen.push(options)
        return { window: f.win, webContents: f.wc }
      }
    })
    expect(events[0]).toBe('loadURL')
    expect(events.indexOf('attach')).toBeGreaterThan(0)
    const options = seen[0]
    expect(options).toEqual({
      show: false,
      frame: true,
      focusable: false,
      skipTaskbar: true,
      fullscreenable: false,
      useContentSize: true,
      width: 800,
      height: 600,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        plugins: false,
        devTools: false,
        disableDialogs: true,
        safeDialogs: true,
        backgroundThrottling: false,
        spellcheck: false
      }
    })
    if (typeof options === 'object' && options !== null && 'webPreferences' in options) {
      const prefs = options.webPreferences
      if (typeof prefs === 'object' && prefs !== null) {
        expect('session' in prefs).toBe(false)
      }
    }
    const overrides = dbg.commands.filter((c) => c.method === 'Emulation.setDeviceMetricsOverride')
    expect(overrides).toHaveLength(1)
    expect(overrides[0]?.params).toEqual({
      mobile: false,
      width: 800,
      height: 600,
      screenWidth: 800,
      screenHeight: 600,
      deviceScaleFactor: 1,
      screenOrientation: { angle: 0, type: 'landscapePrimary' }
    })
    expect(dbg.commands.some((c) => c.method === 'Page.setScreenSizeOverride')).toBe(false)
    expect(dbg.commands.filter((c) => c.method === 'Target.setAutoAttach')).toHaveLength(1)
    expect(
      await (async () => {
        const baseSend = dbg.sendCommand.bind(dbg)
        dbg.sendCommand = async (method, params, sessionId) => {
          const original = await baseSend(method, params, sessionId)
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
          if (method === 'Runtime.evaluate') {
            return params?.returnByValue === true
              ? { result: { value: 1000 } }
              : { result: { objectId: 'world' } }
          }
          if (method === 'Runtime.callFunctionOn') {
            return {
              result: {
                value: {
                  scrollWidth: 1000,
                  scrollHeight: 1000,
                  innerWidth: 800,
                  innerHeight: 600,
                  dpr: 1,
                  scrollX: 0,
                  scrollY: 0
                }
              }
            }
          }
          return original
        }
        await catchError(
          opened.page.screenshot({
            fullPage: true,
            maxHeight: 1000,
            imageType: 'png',
            timeout: 5
          })
        )
        const sets = dbg.commands.filter(
          (command) => command.method === 'Emulation.setDeviceMetricsOverride'
        )
        return sets[sets.length - 1]?.params
      })()
    ).toEqual(overrides[0]?.params)
  })

  it.each([
    ['url', {}, (f: ReturnType<typeof makeWc>) => f.setUrl('https://bad.test/'), 'the call failed'],
    ['visible', {}, (f: ReturnType<typeof makeWc>) => (f.win.visible = true), 'the call failed'],
    ['focused', {}, (f: ReturnType<typeof makeWc>) => (f.win.focused = true), 'the call failed'],
    ['preVisible', {}, (f: ReturnType<typeof makeWc>) => (f.win.visible = true), 'the call failed'],
    ['preFocused', {}, (f: ReturnType<typeof makeWc>) => (f.win.focused = true), 'the call failed'],
    ['pid0', { pid: 0 }, () => undefined, 'the call failed'],
    ['pidFloat', { pid: 1.5 }, () => undefined, 'the call failed'],
    ['pidThrow', { throwPid: true }, () => undefined, 'the call failed'],
    ['urlThrow', { throwGetURL: true }, () => undefined, 'the call failed'],
    [
      'registerThrow',
      { throwOnRegister: 'render-process-gone' },
      () => undefined,
      'the call failed'
    ],
    ['mainFail', {}, (f: ReturnType<typeof makeWc>) => f.wc.fireFail(true), 'the call failed'],
    ['gone', {}, (f: ReturnType<typeof makeWc>) => f.wc.fireGone(), 'the call failed'],
    ['destroyed', {}, (f: ReturnType<typeof makeWc>) => f.wc.fireDestroyed(), 'the call failed'],
    [
      'loadReject',
      {},
      (f: ReturnType<typeof makeWc>) => {
        f.wc.loadURL = vi.fn(async () => Promise.reject(new Error('load')))
      },
      'the call failed'
    ],
    [
      'loadSync',
      {},
      (f: ReturnType<typeof makeWc>) => {
        f.wc.loadURL = vi.fn(() => {
          throw new Error('sync')
        })
      },
      'the call failed'
    ],
    ['timeout', {}, () => undefined, 'timed out'],
    ['preAbort', {}, () => undefined, 'the call was cancelled'],
    ['midAbort', {}, () => undefined, 'the call was cancelled']
  ] as const)(
    'rendererReady rejects %s with %s and cleans up',
    async (kind, opts, mutate, message) => {
      vi.useFakeTimers()
      const dbg = new FakeDebugger()
      const f = makeWc(
        dbg,
        kind === 'mainFail' || kind === 'gone' || kind === 'destroyed' || kind === 'midAbort'
          ? { ...opts, autoReady: false }
          : opts
      )
      mutate(f)
      const controller = new AbortController()
      const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')
      if (kind === 'preAbort') controller.abort()
      const p = rendererReady(f.win, f.wc, { timeoutMs: 50, signal: controller.signal })
      if (kind === 'timeout') vi.advanceTimersByTime(60)
      else if (kind === 'preAbort' || kind === 'registerThrow') {
        /* rejected synchronously path */
      } else if (kind === 'midAbort') {
        await Promise.resolve()
        controller.abort()
      } else if (kind === 'loadReject' || kind === 'loadSync') {
        await Promise.resolve()
      } else if (kind === 'mainFail' || kind === 'gone' || kind === 'destroyed') {
        /* fired in mutate before listeners registered; fire again below if needed */
        await Promise.resolve()
        if (kind === 'mainFail') f.wc.fireFail(true)
        if (kind === 'gone') f.wc.fireGone()
        if (kind === 'destroyed') f.wc.fireDestroyed()
      } else {
        await Promise.resolve()
        f.wc.fireDom()
        f.wc.fireFinish()
        await Promise.resolve()
      }
      const error = await catchError(p)
      if (message === 'timed out') expect(error).toBeInstanceOf(DriverTimeoutError)
      else expect(error).toBeInstanceOf(DriverError)
      if (error instanceof Error) expect(error.message).toBe(message)
      if (kind === 'preVisible' || kind === 'preFocused') {
        expect(f.wc.loadURL).not.toHaveBeenCalled()
      }
      cleanupChecks(f.wc, controller, removeSpy)
    }
  )

  it('rendererReady ignores child-frame did-fail-load and succeeds', async () => {
    const f = makeWc(new FakeDebugger())
    const p = rendererReady(f.win, f.wc, { timeoutMs: 100 })
    await Promise.resolve()
    f.wc.fireFail(false)
    await expect(p).resolves.toBeUndefined()
  })

  it.each([
    ['createWindow', { create: true }, 0, 0, 0, 'err'],
    ['rendererReady', {}, 0, 0, 1, 'the call failed'],
    ['attach', { attach: true }, 0, 0, 1, 'err'],
    ['start', { failOn: 'Page.enable' }, 1, 1, 1, 'cdp-fail'],
    ['override', { failOn: 'Emulation.setDeviceMetricsOverride' }, 1, 1, 1, 'cdp-fail'],
    ['abortAfterRenderer', { abortOnPid: true }, 0, 0, 1, 'the call was cancelled'],
    [
      'abortAfterStart',
      { hook: 'Page.getFrameTree', abort: true },
      1,
      1,
      1,
      'the call was cancelled'
    ],
    [
      'abortAfterOverride',
      { hook: 'Emulation.setDeviceMetricsOverride', abort: true },
      1,
      1,
      1,
      'the call was cancelled'
    ],
    ['deadline', { deadline: true }, 0, 0, 1, 'timed out']
  ] as const)(
    'openHostPage failure %s cleanup counts and error',
    async (kind, cfg, disposeMin, detach, destroy, message) => {
      vi.useFakeTimers()
      const dbg = new FakeDebugger()
      const controller = new AbortController()
      const err = new Error('original-err')
      const f = makeWc(dbg, {
        ...(kind === 'abortAfterRenderer' ? { abortOnPid: controller } : {}),
        ...(kind === 'createWindow' ? { autoReady: false } : {})
      })
      const attachThrows = 'attach' in cfg && cfg.attach === true
      const failOn = 'failOn' in cfg ? cfg.failOn : undefined
      const hook = 'hook' in cfg ? cfg.hook : undefined
      if (attachThrows) dbg.attachError = err
      if (failOn !== undefined) dbg.failOn = failOn
      if (hook !== undefined) {
        dbg.commandHook = (method: string) => {
          if (method === hook) queueMicrotask(() => controller.abort())
        }
      }
      if (kind === 'rendererReady')
        f.wc.loadURL = vi.fn(async () => Promise.reject(new Error('load')))
      const p = openHostPage({
        viewport: { width: 800, height: 600 },
        signal: controller.signal,
        timeoutMs: kind === 'deadline' ? 5 : 5000,
        nativeImage: fakeNativeImageFactory,
        createWindow: () => {
          if (kind === 'createWindow') throw err
          if (kind === 'deadline') vi.setSystemTime(Date.now() + 10)
          return { window: f.win, webContents: f.wc }
        }
      })
      const error = await catchError(p)
      if (attachThrows || kind === 'createWindow') expect(error).toBe(err)
      else {
        if (message === 'timed out') expect(error).toBeInstanceOf(DriverTimeoutError)
        else if (message === 'the call was cancelled') expect(error).toBeInstanceOf(DriverError)
        else expect(error).toBeInstanceOf(Error)
        if (error instanceof Error) expect(error.message).toBe(message)
      }
      expect(f.win.destroyed).toBe(destroy)
      expect(dbg.detachCalls).toBe(detach)
      if (disposeMin > 0) expect(dbg.unsubscribes).toBeGreaterThanOrEqual(disposeMin)
      expect(f.wc.count()).toBe(0)
    }
  )
  it('openHostPage start timeout maps BrowserCdpTimeoutError to DriverTimeoutError(timed out)', async () => {
    vi.useFakeTimers()
    const dbg = new FakeDebugger()
    dbg.hangOn = 'Page.enable'
    const f = makeWc(dbg)
    const p = openHostPage({
      viewport: { width: 800, height: 600 },
      timeoutMs: 50,
      nativeImage: fakeNativeImageFactory,
      createWindow: () => ({ window: f.win, webContents: f.wc })
    })
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    vi.advanceTimersByTime(100)
    const error = await catchError(p)
    expect(error).toBeInstanceOf(DriverTimeoutError)
    if (error instanceof Error) expect(error.message).toBe('timed out')
    expect(f.win.destroyed).toBe(1)
    expect(dbg.detachCalls).toBe(1)
    expect(dbg.unsubscribes).toBeGreaterThanOrEqual(1)
  })
  it('HostCdp wires closeTab port into real BrowserCdpPage (public page.close)', async () => {
    const dbg = new FakeDebugger()
    const f = makeWc(dbg)
    const opened = await openHostPage({
      viewport: { width: 800, height: 600 },
      timeoutMs: 5000,
      nativeImage: fakeNativeImageFactory,
      createWindow: () => ({ window: f.win, webContents: f.wc })
    })
    const pending = opened.page.close(5)
    await Promise.resolve()
    expect(f.wc.closeCalls).toEqual([{ waitForBeforeUnload: false }])
    f.wc.fireDestroyedPort()
    await expect(pending).resolves.toBeUndefined()
  })

  it('HostCdp wires screenshot ports: screenshot reaches CDP instead of missing-host-ports error', async () => {
    const dbg = new FakeDebugger()
    const f = makeWc(dbg)
    const opened = await openHostPage({
      viewport: { width: 800, height: 600 },
      timeoutMs: 5000,
      nativeImage: fakeNativeImageFactory,
      createWindow: () => ({ window: f.win, webContents: f.wc })
    })
    dbg.failOn = 'Page.createIsolatedWorld'
    const error = await catchError(
      opened.page.screenshot({ imageType: 'png', fullPage: false, maxHeight: 1000, timeout: 5 })
    )
    expect(error).toBeInstanceOf(Error)
    if (error instanceof Error) {
      expect(error.message).not.toContain('screenshot host ports are not available')
    }
    expect(JSON.stringify(error)).not.toContain('screenshot host ports are not available')
  })
})

describe('B6b-3p installHostWindowGuards', () => {
  const makeGuardWindow = (throwOn?: 'hide' | 'blur' | 'full') => {
    const showListeners: Array<() => void> = []
    const focusListeners: Array<() => void> = []
    const fullListeners: Array<() => void> = []
    const htmlListeners: Array<() => void> = []
    let hideCalls = 0
    let blurCalls = 0
    const fullCalls: boolean[] = []
    const win: HostGuardWindow = {
      hide: () => {
        hideCalls += 1
        if (throwOn === 'hide') throw new Error('hide failed')
      },
      blur: () => {
        blurCalls += 1
        if (throwOn === 'blur') throw new Error('blur failed')
      },
      setFullScreen: (flag) => {
        fullCalls.push(flag)
        if (throwOn === 'full') throw new Error('fullscreen failed')
      },
      onShow: (listener) => {
        showListeners.push(listener)
      },
      onFocus: (listener) => {
        focusListeners.push(listener)
      },
      onEnterFullScreen: (listener) => {
        fullListeners.push(listener)
      },
      onEnterHtmlFullScreen: (listener) => {
        htmlListeners.push(listener)
      }
    }
    return {
      win,
      showListeners,
      focusListeners,
      fullListeners,
      htmlListeners,
      hideCalls: () => hideCalls,
      blurCalls: () => blurCalls,
      fullCalls
    }
  }

  it('registers exactly four listeners and responds to each event once', () => {
    const h = makeGuardWindow()
    installHostWindowGuards(h.win)
    expect(h.showListeners).toHaveLength(1)
    expect(h.focusListeners).toHaveLength(1)
    expect(h.fullListeners).toHaveLength(1)
    expect(h.htmlListeners).toHaveLength(1)
    h.showListeners[0]?.()
    expect(h.hideCalls()).toBe(1)
    h.focusListeners[0]?.()
    expect(h.blurCalls()).toBe(1)
    h.fullListeners[0]?.()
    expect(h.fullCalls).toEqual([false])
    h.htmlListeners[0]?.()
    expect(h.fullCalls).toEqual([false, false])
  })

  it.each(['hide', 'blur', 'full'] as const)('swallows errors thrown by %s', (kind) => {
    const h = makeGuardWindow(kind)
    installHostWindowGuards(h.win)
    expect(() => h.showListeners[0]?.()).not.toThrow()
    expect(() => h.focusListeners[0]?.()).not.toThrow()
    expect(() => h.fullListeners[0]?.()).not.toThrow()
    expect(() => h.htmlListeners[0]?.()).not.toThrow()
  })
})
