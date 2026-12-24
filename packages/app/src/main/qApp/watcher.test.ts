import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as buildEnvMod from '../config/buildEnv'
import * as configMod from '../config/config'

vi.mock(import('../config/config'), () => ({
  getConfig: vi.fn()
}))

vi.mock(import('../config/buildEnv'), () => ({
  getBuildEnv: vi.fn()
}))

type WatchCallback = (eventType: string, filename: string | null) => void

type WatchRecord = {
  path: string
  callback: WatchCallback
  close: ReturnType<typeof vi.fn>
  fail: (error: Error) => void
}

const { existsSyncMock, mkdirSyncMock, watchMock, readdirMock, statMock } = vi.hoisted(() => ({
  readdirMock: vi.fn(),
  statMock: vi.fn(),
  existsSyncMock: vi.fn(() => true),
  mkdirSyncMock: vi.fn(),
  watchMock: vi.fn()
}))

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs')
  return {
    ...actual,
    existsSync: existsSyncMock,
    mkdirSync: mkdirSyncMock,
    watch: watchMock,
    promises: { ...actual.promises, readdir: readdirMock, stat: statMock }
  }
})

function createWindowStub() {
  return {
    isDestroyed: vi.fn(() => false),
    webContents: {
      send: vi.fn()
    }
  }
}

describe('qApp watcher restart safety', () => {
  const watchRecords: WatchRecord[] = []

  beforeEach(() => {
    vi.useFakeTimers()
    watchRecords.length = 0
    existsSyncMock.mockClear()
    existsSyncMock.mockReturnValue(true)
    mkdirSyncMock.mockClear()
    watchMock.mockReset()
    watchMock.mockImplementation(
      (watchPath: string, _options: unknown, callback: WatchCallback) => {
        const record: WatchRecord = {
          path: watchPath,
          callback,
          close: vi.fn(),
          fail: () => undefined
        }
        watchRecords.push(record)
        return {
          close: record.close,
          on: (_event: string, listener: (error: Error) => void) => {
            record.fail = listener
          }
        }
      }
    )

    vi.mocked(configMod.getConfig).mockReturnValue({} as never)
    vi.mocked(buildEnvMod.getBuildEnv).mockReturnValue({
      env: {
        build: 'development',
        platform: 'unknown',
        buildMode: 'pure',
        packageVersion: 'test'
      },
      pathMap: {
        data: '/data',
        file: '/file',
        resources: '/resources'
      },
      embeddedDefaults: {
        pythonCmd: '',
        comfyuiDir: '',
        comfyuiArgs: []
      }
    } as never)
  })

  afterEach(async () => {
    const mod = await import('./watcher')
    mod.stopQAppWatcher()
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('closes the previous watcher before starting a replacement watcher', async () => {
    const mod = await import('./watcher')
    const firstWindow = createWindowStub()
    const secondWindow = createWindowStub()

    mod.startQAppWatcher(firstWindow as never)
    expect(watchRecords).toHaveLength(1)

    mod.startQAppWatcher(secondWindow as never)

    expect(watchRecords).toHaveLength(2)
    expect(watchRecords[0]?.close).toHaveBeenCalledTimes(1)
    expect(watchRecords[1]?.close).not.toHaveBeenCalled()
  })

  it('drops the old debounced callback and only notifies the replacement window', async () => {
    const mod = await import('./watcher')
    const firstWindow = createWindowStub()
    const secondWindow = createWindowStub()

    mod.startQAppWatcher(firstWindow as never)
    watchRecords[0]?.callback('change', 'first.qacfg.json')

    mod.startQAppWatcher(secondWindow as never)
    watchRecords[1]?.callback('change', 'second.qacfg.json')

    vi.advanceTimersByTime(500)

    expect(firstWindow.webContents.send).not.toHaveBeenCalled()
    expect(secondWindow.webContents.send).toHaveBeenCalledTimes(1)
    expect(secondWindow.webContents.send).toHaveBeenCalledWith('qapp:dir-changed')
  })

  describe('on a drive that does not report changes', () => {
    let files: Record<string, number>
    const refuseLater = (): void =>
      watchRecords.at(-1)!.fail(new Error('UNKNOWN: unknown error, watch'))

    beforeEach(() => {
      files = { 'a.qacfg.json': 1 }
      readdirMock.mockReset().mockImplementation(async () => Object.keys(files))
      statMock.mockReset().mockImplementation(async (file: string) => ({
        isDirectory: () => false,
        size: 10,
        mtimeMs: files[file.split(/[\\/]/).at(-1)!]
      }))
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    })

    it.each(['after it was created', 'at once'])(
      'checks regularly when watching fails %s',
      async (when) => {
        const mod = await import('./watcher')
        const window = createWindowStub()
        if (when === 'at once') {
          watchMock.mockImplementation(() => {
            throw new Error('UNKNOWN: unknown error, watch')
          })
        }
        mod.startQAppWatcher(window as never)
        if (when !== 'at once') refuseLater()
        await vi.advanceTimersByTimeAsync(mod.QAPP_POLL_MS * 3)
        expect(window.webContents.send).not.toHaveBeenCalled()

        for (const change of [
          () => (files['b.qacfg.json'] = 1),
          () => (files['a.qacfg.json'] = 2),
          () => delete files['b.qacfg.json']
        ]) {
          window.webContents.send.mockClear()
          change()
          await vi.advanceTimersByTimeAsync(mod.QAPP_POLL_MS + 500)
          expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith('qapp:dir-changed')
        }
      }
    )

    it('says nothing while the share does not answer and compares again afterwards', async () => {
      const mod = await import('./watcher')
      const window = createWindowStub()
      mod.startQAppWatcher(window as never)
      refuseLater()
      await vi.advanceTimersByTimeAsync(0)
      readdirMock.mockRejectedValueOnce(new Error('offline'))
      await vi.advanceTimersByTimeAsync(mod.QAPP_POLL_MS * 2 + 500)
      expect(window.webContents.send).not.toHaveBeenCalled()
      files['b.qacfg.json'] = 1
      await vi.advanceTimersByTimeAsync(mod.QAPP_POLL_MS + 500)
      expect(window.webContents.send).toHaveBeenCalledTimes(1)
    })

    it('ends with the watcher, also in the middle of a check', async () => {
      const mod = await import('./watcher')
      const window = createWindowStub()
      mod.startQAppWatcher(window as never)
      refuseLater()
      await vi.advanceTimersByTimeAsync(mod.QAPP_POLL_MS - 1)
      let answer: (names: string[]) => void = () => undefined
      readdirMock.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      await vi.advanceTimersByTimeAsync(1)
      mod.stopQAppWatcher()
      answer(['new.qacfg.json'])
      const checks = readdirMock.mock.calls.length
      await vi.advanceTimersByTimeAsync(mod.QAPP_POLL_MS * 3)
      expect(readdirMock).toHaveBeenCalledTimes(checks)
      expect(window.webContents.send).not.toHaveBeenCalled()
    })
  })
})
