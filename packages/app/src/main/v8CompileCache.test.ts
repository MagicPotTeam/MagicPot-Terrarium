import path from 'node:path'
import { EventEmitter } from 'node:events'
import { vol } from 'memfs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  app: null as unknown as EventEmitter & {
    isPackaged: boolean
    getPath: (name: string) => string
    getVersion: () => string
  },
  enable: vi.fn(),
  flush: vi.fn()
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  h.app = Object.assign(new Emitter(), {
    isPackaged: true,
    getPath: () => path.join('C:', 'Users', 'u', 'AppData', 'Roaming'),
    getVersion: () => '2.0.0'
  })
  return { app: h.app }
})

vi.mock('node:module', () => ({
  default: {
    enableCompileCache: h.enable,
    flushCompileCache: h.flush,
    constants: { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } }
  }
}))

import {
  enableMainV8CompileCache,
  removeStaleV8CompileCacheDirs,
  resolveV8CompileCacheDir,
  V8_COMPILE_CACHE_FLUSH_DELAY_MS
} from './v8CompileCache'
import { getDefaultPortableStorageRoot } from './config/portablePaths'

const localAppData = path.join('C:', 'Users', 'u', 'AppData', 'Local')

const isInside = (child: string, parent: string): boolean => {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

beforeEach(() => {
  h.app.removeAllListeners()
  h.app.isPackaged = true
  h.enable.mockReturnValue({ status: 1 })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.clearAllMocks()
  vol.reset()
})

describe('resolveV8CompileCacheDir', () => {
  it('uses a per-version folder under local app data, outside the storage root, when packaged', () => {
    const dir = resolveV8CompileCacheDir({ LOCALAPPDATA: localAppData })
    expect(dir).toBe(path.join(localAppData, 'MagicPot', 'v8-compile-cache', '2.0.0'))
    expect(isInside(dir!, getDefaultPortableStorageRoot())).toBe(false)
  })

  it('falls back to app data without local app data and still stays outside the storage root', () => {
    const dir = resolveV8CompileCacheDir({})
    expect(dir).toBe(path.join(h.app.getPath('appData'), 'MagicPot', 'v8-compile-cache', '2.0.0'))
    expect(isInside(dir!, getDefaultPortableStorageRoot())).toBe(false)
  })

  it('is off in dev unless explicitly opted in, and never inside the dev storage root', () => {
    h.app.isPackaged = false
    expect(resolveV8CompileCacheDir({})).toBeNull()
    expect(resolveV8CompileCacheDir({ MAGICPOT_V8_COMPILE_CACHE: 'true' })).toBeNull()

    const dir = resolveV8CompileCacheDir({ MAGICPOT_V8_COMPILE_CACHE: '1' })
    expect(dir).toBe(
      path.join(process.cwd(), 'node_modules', '.cache', 'magicpot-v8-compile', '2.0.0')
    )
    expect(isInside(dir!, getDefaultPortableStorageRoot())).toBe(false)
  })
})

describe('enableMainV8CompileCache', () => {
  it('enables the cache and flushes once, late after the first window is ready', () => {
    vi.useFakeTimers()
    vi.stubEnv('LOCALAPPDATA', localAppData)
    const dir = enableMainV8CompileCache()

    expect(dir).toBe(path.join(localAppData, 'MagicPot', 'v8-compile-cache', '2.0.0'))
    expect(h.enable).toHaveBeenCalledWith(dir)

    const window = new EventEmitter()
    h.app.emit('browser-window-created', {}, window)
    window.emit('ready-to-show')
    vi.advanceTimersByTime(V8_COMPILE_CACHE_FLUSH_DELAY_MS - 1)
    expect(h.flush).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(h.flush).toHaveBeenCalledOnce()

    h.app.emit('before-quit')
    expect(h.flush).toHaveBeenCalledOnce()
  })

  it('flushes at quit when the app quits before the delayed flush', () => {
    vi.useFakeTimers()
    enableMainV8CompileCache()
    const window = new EventEmitter()
    h.app.emit('browser-window-created', {}, window)
    window.emit('ready-to-show')

    h.app.emit('before-quit')
    expect(h.flush).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(V8_COMPILE_CACHE_FLUSH_DELAY_MS)
    expect(h.flush).toHaveBeenCalledOnce()
  })

  it('does nothing more when the cache is not enabled, and never throws', () => {
    h.enable.mockReturnValue({ status: 3 })
    expect(enableMainV8CompileCache()).toBeNull()
    expect(h.app.listenerCount('before-quit')).toBe(0)

    h.enable.mockImplementation(() => {
      throw new Error('unavailable')
    })
    expect(enableMainV8CompileCache()).toBeNull()

    h.app.isPackaged = false
    vi.stubEnv('MAGICPOT_V8_COMPILE_CACHE', '')
    h.enable.mockClear()
    expect(enableMainV8CompileCache()).toBeNull()
    expect(h.enable).not.toHaveBeenCalled()
  })
})

describe('removeStaleV8CompileCacheDirs', () => {
  it('removes other version folders and keeps the current one', async () => {
    const root = path.join(localAppData, 'MagicPot', 'v8-compile-cache')
    vol.fromJSON({
      [path.join(root, '1.0.0', 'v24-x64', 'entry')]: 'old',
      [path.join(root, '2.0.0', 'v24-x64', 'entry')]: 'current',
      [path.join(localAppData, 'MagicPot', 'other', 'keep')]: 'unrelated'
    })

    await removeStaleV8CompileCacheDirs(path.join(root, '2.0.0'))

    expect(vol.existsSync(path.join(root, '1.0.0'))).toBe(false)
    expect(vol.readFileSync(path.join(root, '2.0.0', 'v24-x64', 'entry'), 'utf8')).toBe('current')
    expect(vol.existsSync(path.join(localAppData, 'MagicPot', 'other', 'keep'))).toBe(true)
  })

  it('never clears a folder that is not one of our cache folders', async () => {
    const storageRoot = path.join(localAppData, 'MagicPot')
    vol.fromJSON({ [path.join(storageRoot, 'aiengineelectron', 'config.json')]: '{}' })

    await removeStaleV8CompileCacheDirs(path.join(storageRoot, '2.0.0'))

    expect(vol.existsSync(path.join(storageRoot, 'aiengineelectron', 'config.json'))).toBe(true)
  })

  it('is off when the app reports no version', () => {
    const getVersion = h.app.getVersion
    h.app.getVersion = () => ''
    try {
      expect(resolveV8CompileCacheDir({ LOCALAPPDATA: localAppData })).toBeNull()
    } finally {
      h.app.getVersion = getVersion
    }
  })

  it('ignores a missing cache folder', async () => {
    await expect(
      removeStaleV8CompileCacheDirs(path.join(localAppData, 'missing', '2.0.0'))
    ).resolves.toBeUndefined()
  })
})
