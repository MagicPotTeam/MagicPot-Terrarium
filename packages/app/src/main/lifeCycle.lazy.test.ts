import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installedCatalogUnavailable } from '@shared/api/installedCatalog'
import { startupStorageMetadataUnavailable } from '@shared/api/startupStorageMetadata'

const h = vi.hoisted(() => ({
  register: vi.fn(),
  handle: vi.fn(),
  on: vi.fn(),
  start: vi.fn(async (_signal: AbortSignal) => {}),
  stop: vi.fn(async () => {}),
  prepare: vi.fn(async () => {}),
  resume: vi.fn(),
  checkpoint: vi.fn(),
  cleanup: { restorePersistedSnapshot: vi.fn(), stop: vi.fn(), submitSnapshot: vi.fn() }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/data' },
  ipcMain: { handle: h.handle, on: h.on },
  MessagePortMain: class {}
}))
vi.mock('./api/serverIpc', () => ({ initServerIpc: h.register }))
vi.mock('./config/config', () => ({
  initConfig: vi.fn(async () => {}),
  getConfig: vi.fn(() => ({}))
}))
vi.mock('./winControls', () => ({
  winController: { initIpc: vi.fn() },
  getAuthoritativeMainWindow: () => null
}))
vi.mock('./llmProxy/managedMediaCleanupScheduler', () => ({
  createManagedMediaCleanupScheduler: () => h.cleanup
}))
vi.mock('./llmProxy/managedMediaCleanup', () => ({ cleanupManagedMediaStagingOnShutdown: vi.fn() }))
vi.mock('./llmProxy/managedMediaReferenceSnapshotStore', () => ({
  loadManagedMediaReferenceSnapshot: vi.fn(),
  persistManagedMediaReferenceSnapshot: vi.fn()
}))
vi.mock('./llmProxy/chatMediaDir', () => ({ getChatMediaDir: () => '/data/media' }))
vi.mock('./utils/loggingOverride', () => ({ setConsoleTransportEnabled: vi.fn() }))
vi.mock('./runtimeServices', () => ({ startRuntimeServices: h.start, stopRuntimeServices: h.stop }))
vi.mock('./figplugin/checkpointCleanupScheduler', () => ({
  createCheckpointCleanupScheduler: () => ({ start: h.checkpoint, stop: vi.fn() })
}))
vi.mock('./figplugin/checkpointEncryption', () => ({ createCheckpointStore: vi.fn() }))

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  h.register.mockReturnValue({ prepareRuntime: h.prepare, resumeRecoveredJobs: h.resume })
  h.start.mockImplementation(async () => {})
})
afterEach(() => vi.useRealTimers())

describe('startup lazy runtime barrier', () => {
  it('registers first, starts once on first dependent call, and lets basic state queries through', async () => {
    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    expect(h.register).toHaveBeenCalledOnce()
    expect(h.start).not.toHaveBeenCalled()
    const gate = h.register.mock.calls[0][2].beforeInvoke
    await gate('svcState', 'getConfig')
    await gate('svcState', 'readStartupStorageMetadata')
    await gate('svcMagicAgentPlatform', 'readInstalledCatalog')
    expect(h.start).not.toHaveBeenCalled()
    let finish!: () => void
    h.start.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const first = gate('svcLLMProxy', 'chat'),
      second = gate('svcMagicAgentPlatform', 'list')
    await vi.waitFor(() => expect(h.start).toHaveBeenCalledOnce())
    expect(h.prepare).toHaveBeenCalledOnce()
    expect(h.resume).not.toHaveBeenCalled()
    finish()
    await Promise.all([first, second])
    expect(h.resume).toHaveBeenCalledOnce()
    await lifecycle.beforeQuit()
  })

  it('starts checkpoint cleanup only 60 seconds after show and cancels it on quit', async () => {
    vi.useFakeTimers()
    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    await lifecycle.afterShow()
    expect(h.checkpoint).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(h.checkpoint).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(h.checkpoint).toHaveBeenCalledOnce()
    await lifecycle.beforeQuit()
  })

  it('keeps configuration repair available after runtime failure and drains startup on quit', async () => {
    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    h.start.mockRejectedValueOnce(new Error('runtime failed'))
    await expect(lifecycle.ensureRuntimeServices()).rejects.toThrow('runtime failed')
    const gate = h.register.mock.calls[0][2].beforeInvoke
    await expect(gate('svcState', 'saveConfig')).resolves.toBeUndefined()
    await lifecycle.beforeQuit()
    expect(h.stop).toHaveBeenCalledOnce()
    await expect(lifecycle.ensureRuntimeServices()).rejects.toThrow('shutting down')
  })

  it('aborts startup before shutdown rather than waiting for it to finish unaided', async () => {
    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    h.start.mockImplementationOnce(
      (signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const starting = lifecycle.ensureRuntimeServices().catch(() => {})
    await vi.waitFor(() => expect(h.start).toHaveBeenCalledOnce())
    await lifecycle.beforeQuit()
    await starting
    expect(h.stop).toHaveBeenCalledOnce()
    expect(h.resume).not.toHaveBeenCalled()
    expect(h.checkpoint).not.toHaveBeenCalled()
  })
})

describe('readInstalledCatalog through real lifeCycle + serverIpc + registerIpcServer', () => {
  const catalogEvent = () => ({
    sender: new EventEmitter(),
    senderFrame: { url: 'file:///app/index.html#/agent-management', parent: null }
  })

  // Each test below sets the real/mocked state of all five modules it touches, and afterEach
  // queues no mock changes. A doMock and a doUnmock of the same module left pending across a
  // test boundary can be replayed out of order by a concurrent import (vitest resolveMocks),
  // which intermittently kept serverIpc mocked. These tests must stay after the
  // 'startup lazy runtime barrier' tests, which rely on the file-level serverIpc mock.
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('serves a normal call without starting the runtime', async () => {
    vi.doUnmock('./api/serverIpc')
    vi.doUnmock('./api/svcLLMProxyImpl')
    vi.doUnmock('./api/svcStateImpl')
    const { registerInstalledCatalogPublication } =
      await import('@shared/api/createServer/installedCatalogPublication')
    const entries = Object.freeze([
      Object.freeze({
        id: 'demo-pkg',
        name: 'Demo Package',
        version: '1.0.0',
        installedAt: '2026-01-01T00:00:00.000Z'
      })
    ])
    const readInstalledCatalog = vi.fn(async (_req: unknown, invocation?: unknown) => {
      registerInstalledCatalogPublication(invocation as never, {
        complete: () => true,
        cancel: () => {}
      })
      return { status: 'available' as const, entries }
    })
    vi.doMock('./api/svcMagicAgentPlatformImpl', () => ({
      MagicAgentPlatformSvcImpl: class {
        readInstalledCatalog = readInstalledCatalog
      }
    }))
    vi.doMock('./magicAgentRuntime/installedCatalogReadBinding', () => ({
      createInstalledCatalogReadDelegate: () => vi.fn()
    }))
    h.start.mockRejectedValue(new Error('PRIVATE_RUNTIME_BOOT_ERR'))

    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    const handler = h.handle.mock.calls.find(
      ([name]) => name === 'svcMagicAgentPlatform.readInstalledCatalog'
    )?.[1]
    expect(handler).toBeTypeOf('function')

    await expect(handler(catalogEvent(), {})).resolves.toEqual({ status: 'available', entries })
    expect(readInstalledCatalog).toHaveBeenCalledOnce()
    expect(h.start).not.toHaveBeenCalled()
    await lifecycle.beforeQuit()
  })

  it('fails closed during quit without starting the runtime or loading the service', async () => {
    vi.doUnmock('./api/serverIpc')
    vi.doUnmock('./magicAgentRuntime/installedCatalogReadBinding')
    vi.doUnmock('./api/svcLLMProxyImpl')
    vi.doUnmock('./api/svcStateImpl')
    const factoryLoaded = vi.fn()
    vi.doMock('./api/svcMagicAgentPlatformImpl', () => {
      factoryLoaded()
      return { MagicAgentPlatformSvcImpl: class {} }
    })
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    const catalogHandler = h.handle.mock.calls.find(
      ([name]) => name === 'svcMagicAgentPlatform.readInstalledCatalog'
    )?.[1]
    const storageHandler = h.handle.mock.calls.find(
      ([name]) => name === 'svcState.readStartupStorageMetadata'
    )?.[1]
    expect(catalogHandler).toBeTypeOf('function')
    expect(storageHandler).toBeTypeOf('function')

    lifecycle.cancelStartupTasks()
    await expect(catalogHandler(catalogEvent(), {})).resolves.toEqual(installedCatalogUnavailable)
    await expect(storageHandler(catalogEvent(), {})).resolves.toEqual(
      startupStorageMetadataUnavailable
    )
    expect(factoryLoaded).not.toHaveBeenCalled()
    expect(h.start).not.toHaveBeenCalled()
    expect(errorLog).not.toHaveBeenCalled()
    await lifecycle.beforeQuit()
  })

  it('fails closed when the lazy import rejects without leaking internal errors', async () => {
    vi.doUnmock('./api/serverIpc')
    vi.doUnmock('./magicAgentRuntime/installedCatalogReadBinding')
    vi.doUnmock('./api/svcLLMProxyImpl')
    vi.doMock('./api/svcMagicAgentPlatformImpl', () => {
      throw new Error('PRIVATE_LAZY_IMPORT_ERR')
    })
    vi.doMock('./api/svcStateImpl', () => {
      throw new Error('PRIVATE_STATE_IMPORT_ERR')
    })
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    const catalogHandler = h.handle.mock.calls.find(
      ([name]) => name === 'svcMagicAgentPlatform.readInstalledCatalog'
    )?.[1]
    const storageHandler = h.handle.mock.calls.find(
      ([name]) => name === 'svcState.readStartupStorageMetadata'
    )?.[1]
    expect(catalogHandler).toBeTypeOf('function')
    expect(storageHandler).toBeTypeOf('function')

    await expect(catalogHandler(catalogEvent(), {})).resolves.toEqual(installedCatalogUnavailable)
    await expect(storageHandler(catalogEvent(), {})).resolves.toEqual(
      startupStorageMetadataUnavailable
    )
    expect(h.start).not.toHaveBeenCalled()
    expect(errorLog).not.toHaveBeenCalled()
    await lifecycle.beforeQuit()
  })

  it('runs the real MagicAgentPlatformSvcImpl catalog read without booting runtime, while other platform methods still require it', async () => {
    vi.doUnmock('./api/serverIpc')
    vi.doUnmock('./api/svcMagicAgentPlatformImpl')
    vi.doUnmock('./magicAgentRuntime/installedCatalogReadBinding')
    vi.doUnmock('./api/svcStateImpl')
    vi.doMock('./api/svcLLMProxyImpl', () => ({ LLMProxySvcImpl: class {} }))
    h.start.mockRejectedValueOnce(new Error('PRIVATE_RUNTIME_BOOT_ERR'))
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})

    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    const catalogHandler = h.handle.mock.calls.find(
      ([name]) => name === 'svcMagicAgentPlatform.readInstalledCatalog'
    )?.[1]
    const statusHandler = h.handle.mock.calls.find(
      ([name]) => name === 'svcMagicAgentPlatform.getStatus'
    )?.[1]
    expect(catalogHandler).toBeTypeOf('function')
    expect(statusHandler).toBeTypeOf('function')

    await expect(catalogHandler(catalogEvent(), {})).resolves.toEqual(installedCatalogUnavailable)
    expect(h.start).not.toHaveBeenCalled()
    expect(errorLog).not.toHaveBeenCalled()

    await expect(statusHandler(catalogEvent(), {})).rejects.toThrow('PRIVATE_RUNTIME_BOOT_ERR')
    expect(h.start).toHaveBeenCalledOnce()
    await lifecycle.beforeQuit()
  })
})
