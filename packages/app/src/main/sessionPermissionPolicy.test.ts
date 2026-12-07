import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'

const configState = vi.hoisted(() => ({
  // null: the configuration is not loaded yet, as getConfig() throws then.
  comfyOrigin: null as string | null,
  comfyPort: ''
}))

vi.mock('./config/config', () => ({
  getConfig: (): Config => {
    if (configState.comfyOrigin === null) throw new Error('Config not initialized')
    return {
      ...DEFAULT_CONFIG,
      local_comfyui_config: {
        ...DEFAULT_CONFIG.local_comfyui_config,
        comfyui_port: configState.comfyPort
      },
      remote_comfyui_config: {
        ...DEFAULT_CONFIG.remote_comfyui_config,
        comfyui_origin: configState.comfyOrigin
      }
    }
  }
}))
vi.mock('./config/buildEnv', () => ({
  getBuildEnv: () => ({
    env: { build: 'prod', platform: 'windows', buildMode: 'pure', packageVersion: 'test' },
    pathMap: { data: '/user-data', file: '/app-root', resources: '/resources' },
    embeddedDefaults: { pythonCmd: '', comfyuiDir: '', comfyuiArgs: [] }
  })
}))

import {
  COMFYUI_FRAME_PERMISSIONS,
  decideSessionPermission,
  installSessionPermissionPolicy,
  normalizeComfyOrigin,
  resetSessionPermissionLogForTest,
  resolveConfiguredComfyOrigin,
  type SessionPermissionContext
} from './sessionPermissionPolicy'

const RENDERER_FILE_URL = 'file:///C:/MagicPot/resources/app.asar/out/renderer/index.html'
const DEV_RENDERER_URL = 'http://127.0.0.1:5173'
const COMFY_FRAME_URL = 'http://127.0.0.1:8188/?workflow=a'
const UNKNOWN_FRAME_URL = 'https://attacker.example/page'

const packaged: SessionPermissionContext = {
  trustedRendererUrl: RENDERER_FILE_URL,
  comfyOrigin: 'http://127.0.0.1:8188'
}
const dev: SessionPermissionContext = {
  trustedRendererUrl: DEV_RENDERER_URL,
  comfyOrigin: 'http://127.0.0.1:8188',
  allowDevTools: true
}

/** The app's page asks from its window's main frame; ComfyUI and others from frames. */
const trustedPage = (permission: string, context = packaged) =>
  decideSessionPermission(permission, `${RENDERER_FILE_URL}#/canvas`, true, context)
const devPage = (permission: string) =>
  decideSessionPermission(permission, `${DEV_RENDERER_URL}/#/canvas`, true, dev)
const comfyFrame = (permission: string, context = packaged) =>
  decideSessionPermission(permission, COMFY_FRAME_URL, false, context)
const unknownFrame = (permission: string) =>
  decideSessionPermission(permission, UNKNOWN_FRAME_URL, false, packaged)

describe('decideSessionPermission', () => {
  it('never grants openExternal, to the app page, ComfyUI or anyone else', () => {
    expect(trustedPage('openExternal')).toBe(false)
    expect(devPage('openExternal')).toBe(false)
    expect(comfyFrame('openExternal')).toBe(false)
    expect(unknownFrame('openExternal')).toBe(false)
    expect(decideSessionPermission('openExternal', UNKNOWN_FRAME_URL, true, packaged)).toBe(false)
  })

  it('keeps every other permission for the app page, packaged (file://) and in development', () => {
    for (const permission of [
      'clipboard-read',
      'clipboard-sanitized-write',
      'fullscreen',
      'media',
      'notifications'
    ]) {
      expect(trustedPage(permission)).toBe(true)
      expect(devPage(permission)).toBe(true)
    }
    // A check gives the frame's origin; in development that is the dev server's origin.
    expect(decideSessionPermission('clipboard-read', DEV_RENDERER_URL, true, dev)).toBe(true)
  })

  it('denies the sync clipboard read (execCommand paste) to everyone, as Electron did', () => {
    expect(trustedPage('deprecated-sync-clipboard-read')).toBe(false)
    expect(devPage('deprecated-sync-clipboard-read')).toBe(false)
    expect(comfyFrame('deprecated-sync-clipboard-read')).toBe(false)
    expect(unknownFrame('deprecated-sync-clipboard-read')).toBe(false)
    // The asynchronous clipboard and fullscreen stay granted to the app page.
    for (const permission of ['clipboard-read', 'clipboard-sanitized-write', 'fullscreen']) {
      expect(trustedPage(permission)).toBe(true)
      expect(devPage(permission)).toBe(true)
    }
  })

  it('treats only the main frame showing the renderer page as the app page', () => {
    // Another file, or the renderer origin loaded inside a frame, is not the app page.
    expect(
      decideSessionPermission('clipboard-read', 'file:///C:/Users/me/evil.html', true, packaged)
    ).toBe(false)
    expect(decideSessionPermission('clipboard-read', 'file:///', true, packaged)).toBe(false)
    expect(decideSessionPermission('clipboard-read', `${DEV_RENDERER_URL}/`, false, dev)).toBe(
      false
    )
    // Chromium reports fileSystem checks as subframe ones, even for the app page.
    expect(decideSessionPermission('fileSystem', RENDERER_FILE_URL, false, packaged)).toBe(true)
  })

  it('trusts DevTools only in unpackaged builds', () => {
    const devtools = 'devtools://devtools/bundled/devtools_app.html'
    expect(decideSessionPermission('clipboard-read', devtools, true, dev)).toBe(true)
    expect(decideSessionPermission('clipboard-read', devtools, true, packaged)).toBe(false)
  })

  it('gives the ComfyUI page the clipboard, fullscreen, pointer lock and notifications', () => {
    for (const permission of COMFYUI_FRAME_PERMISSIONS) {
      expect(comfyFrame(permission)).toBe(true)
    }
    // A check gives the frame's origin.
    expect(
      decideSessionPermission('clipboard-read', 'http://127.0.0.1:8188', false, packaged)
    ).toBe(true)
  })

  it('denies media, geolocation and the rest to ComfyUI and to unknown frames', () => {
    for (const permission of [
      'media',
      'geolocation',
      'midi',
      'display-capture',
      'keyboardLock',
      'window-management',
      'idle-detection',
      'fileSystem',
      'unknown'
    ]) {
      expect(comfyFrame(permission)).toBe(false)
      expect(unknownFrame(permission)).toBe(false)
    }
  })

  it('denies notifications and the clipboard to unknown frames', () => {
    expect(comfyFrame('notifications')).toBe(true)
    expect(unknownFrame('notifications')).toBe(false)
    expect(unknownFrame('clipboard-read')).toBe(false)
    expect(unknownFrame('clipboard-sanitized-write')).toBe(false)
  })

  it('matches the ComfyUI origin exactly: another port, scheme or host gets nothing', () => {
    expect(
      decideSessionPermission('clipboard-read', 'http://127.0.0.1:8189/', false, packaged)
    ).toBe(false)
    expect(
      decideSessionPermission('clipboard-read', 'https://127.0.0.1:8188/', false, packaged)
    ).toBe(false)
    expect(
      decideSessionPermission('clipboard-read', 'http://localhost:8188/', false, packaged)
    ).toBe(false)
    expect(decideSessionPermission('clipboard-read', 'about:srcdoc', false, packaged)).toBe(false)
    expect(decideSessionPermission('clipboard-read', 'not a url', false, packaged)).toBe(false)
  })

  it('denies the ComfyUI page everything when its origin is not known', () => {
    for (const permission of COMFYUI_FRAME_PERMISSIONS) {
      expect(comfyFrame(permission, { ...packaged, comfyOrigin: null })).toBe(false)
    }
  })
})

describe('ComfyUI origin', () => {
  afterEach(() => {
    configState.comfyOrigin = null
    configState.comfyPort = ''
  })

  it('normalizes the configured address to an origin', () => {
    expect(normalizeComfyOrigin('http://127.0.0.1:8188/')).toBe('http://127.0.0.1:8188')
    expect(normalizeComfyOrigin(' https://gpu.example.com:9443/comfy ')).toBe(
      'https://gpu.example.com:9443'
    )
    expect(normalizeComfyOrigin('localhost:8288')).toBe('http://localhost:8288')
    expect(normalizeComfyOrigin('')).toBeNull()
    expect(normalizeComfyOrigin(undefined)).toBeNull()
    expect(normalizeComfyOrigin('http://')).toBeNull()
    expect(normalizeComfyOrigin('file:///C:/comfy')).toBeNull()
  })

  it('reads the configured address, a scheme-less one included, each time it is asked', () => {
    configState.comfyOrigin = 'localhost:8288'
    const comfyOrigin = resolveConfiguredComfyOrigin()
    expect(comfyOrigin).toBe('http://localhost:8288')
    expect(
      decideSessionPermission('clipboard-read', 'http://localhost:8288/', false, {
        ...packaged,
        comfyOrigin
      })
    ).toBe(true)

    configState.comfyOrigin = 'http://127.0.0.1:8190'
    expect(resolveConfiguredComfyOrigin()).toBe('http://127.0.0.1:8190')
  })

  it('denies the ComfyUI path while the configuration is not loaded', () => {
    configState.comfyOrigin = null
    const comfyOrigin = resolveConfiguredComfyOrigin()
    expect(comfyOrigin).toBeNull()
    expect(comfyFrame('clipboard-read', { ...packaged, comfyOrigin })).toBe(false)
  })
})

describe('installSessionPermissionPolicy', () => {
  type RequestHandler = (
    webContents: unknown,
    permission: string,
    callback: (granted: boolean) => void,
    details: { requestingUrl?: string; isMainFrame: boolean }
  ) => void
  type CheckHandler = (
    webContents: unknown,
    permission: string,
    requestingOrigin: string,
    details: { requestingUrl?: string; isMainFrame: boolean }
  ) => boolean

  const install = (getContext: () => SessionPermissionContext = () => packaged) => {
    const target = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn()
    }
    installSessionPermissionPolicy(
      target as unknown as Parameters<typeof installSessionPermissionPolicy>[0],
      getContext
    )
    const request = target.setPermissionRequestHandler.mock.calls[0]?.[0] as RequestHandler
    const check = target.setPermissionCheckHandler.mock.calls[0]?.[0] as CheckHandler
    const device = target.setDevicePermissionHandler.mock.calls[0]?.[0] as () => boolean
    const ask = (permission: string, requestingUrl: string, isMainFrame: boolean) => {
      const callback = vi.fn()
      request({}, permission, callback, { requestingUrl, isMainFrame })
      expect(callback).toHaveBeenCalledOnce()
      return callback.mock.calls[0]?.[0] as boolean
    }
    return { ask, check, device }
  }

  let warn: MockInstance<typeof console.warn>
  beforeEach(() => {
    resetSessionPermissionLogForTest()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    warn.mockRestore()
  })

  it('decides requests from the frame URL', () => {
    const { ask } = install()
    expect(ask('clipboard-read', `${RENDERER_FILE_URL}#/canvas`, true)).toBe(true)
    expect(ask('clipboard-read', COMFY_FRAME_URL, false)).toBe(true)
    expect(ask('openExternal', `${RENDERER_FILE_URL}#/canvas`, true)).toBe(false)
    expect(ask('openExternal', COMFY_FRAME_URL, false)).toBe(false)
    expect(ask('media', COMFY_FRAME_URL, false)).toBe(false)
  })

  it('recognizes the app page in checks by its URL, since its origin is only file:///', () => {
    const { check } = install()
    const page = { requestingUrl: `${RENDERER_FILE_URL}#/chat`, isMainFrame: true }
    expect(check({}, 'clipboard-sanitized-write', 'file:///', page)).toBe(true)
    expect(check({}, 'clipboard-sanitized-write', 'file:///', { isMainFrame: true })).toBe(false)
    expect(check({}, 'clipboard-read', 'http://127.0.0.1:8188', { isMainFrame: false })).toBe(true)
    expect(check({}, 'media', 'http://127.0.0.1:8188', { isMainFrame: false })).toBe(false)
    expect(check({}, 'openExternal', 'file:///', page)).toBe(false)
  })

  it('denies the app page the sync clipboard read in requests and checks alike', () => {
    const { ask, check } = install()
    const pageUrl = `${RENDERER_FILE_URL}#/canvas`
    const page = { requestingUrl: pageUrl, isMainFrame: true }
    expect(ask('deprecated-sync-clipboard-read', pageUrl, true)).toBe(false)
    expect(check({}, 'deprecated-sync-clipboard-read', 'file:///', page)).toBe(false)
    expect(ask('clipboard-read', pageUrl, true)).toBe(true)
    expect(check({}, 'clipboard-read', 'file:///', page)).toBe(true)
    expect(check({}, 'clipboard-sanitized-write', 'file:///', page)).toBe(true)
    expect(check({}, 'fullscreen', 'file:///', page)).toBe(true)
  })

  it('recognizes the app page on Windows when the exe was started from a lower-case drive', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    try {
      // pathToFileURL keeps the drive letter as given; Chromium reports it upper case.
      const startedLowerCase = RENDERER_FILE_URL.replace('file:///C:', 'file:///c:')
      const { ask, check } = install(() => ({ ...packaged, trustedRendererUrl: startedLowerCase }))
      const page = { requestingUrl: `${RENDERER_FILE_URL}#/chat`, isMainFrame: true }
      expect(ask('clipboard-read', `${RENDERER_FILE_URL}#/chat`, true)).toBe(true)
      expect(check({}, 'clipboard-sanitized-write', 'file:///', page)).toBe(true)
      expect(check({}, 'deprecated-sync-clipboard-read', 'file:///', page)).toBe(false)
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('denies checks without a WebContents and every device', () => {
    const { check, device } = install()
    const page = { requestingUrl: RENDERER_FILE_URL, isMainFrame: true }
    expect(check(null, 'clipboard-read', 'file:///', page)).toBe(false)
    expect(device()).toBe(false)
  })

  it('reads the context for every decision and denies when it cannot be read', () => {
    let comfyOrigin: string | null = 'http://127.0.0.1:8188'
    const { ask, check } = install(() => {
      if (comfyOrigin === 'broken') throw new Error('context failed')
      return { ...packaged, comfyOrigin }
    })
    expect(ask('fullscreen', COMFY_FRAME_URL, false)).toBe(true)
    comfyOrigin = 'http://127.0.0.1:8190'
    expect(ask('fullscreen', COMFY_FRAME_URL, false)).toBe(false)
    expect(ask('fullscreen', 'http://127.0.0.1:8190/', false)).toBe(true)
    comfyOrigin = 'broken'
    expect(ask('fullscreen', 'http://127.0.0.1:8190/', false)).toBe(false)
    expect(check({}, 'fullscreen', 'http://127.0.0.1:8190', { isMainFrame: false })).toBe(false)
  })

  it('logs each denied request once per origin and permission, and never logs checks', () => {
    const { ask, check } = install()
    ask('openExternal', COMFY_FRAME_URL, false)
    ask('openExternal', 'http://127.0.0.1:8188/other', false)
    ask('media', COMFY_FRAME_URL, false)
    ask('openExternal', `${RENDERER_FILE_URL}#/canvas`, true)
    ask('clipboard-read', COMFY_FRAME_URL, false)
    check({}, 'media', 'http://127.0.0.1:8188', { isMainFrame: false })
    check({}, 'geolocation', 'https://attacker.example', { isMainFrame: false })

    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      '[App] denied permission "openExternal" for http://127.0.0.1:8188',
      '[App] denied permission "media" for http://127.0.0.1:8188',
      '[App] denied permission "openExternal" for file:'
    ])
  })
})
