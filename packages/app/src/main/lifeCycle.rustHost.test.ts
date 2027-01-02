// The resident Rust process is closed on the way out, and nothing of it is loaded before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  register: vi.fn(),
  handle: vi.fn(),
  on: vi.fn(),
  start: vi.fn(async (_signal: AbortSignal) => {}),
  stop: vi.fn(async () => {}),
  prepare: vi.fn(async () => {}),
  resume: vi.fn(),
  initConfig: vi.fn(async (_defaults?: unknown) => {}),
  findExtension: vi.fn(async (): Promise<string | null> => null),
  /** The modules of the Rust host whose factory ran: a module is loaded when its factory runs. */
  loaded: [] as string[],
  closeRustHost: vi.fn(async () => {}),
  cleanup: { restorePersistedSnapshot: vi.fn(), stop: vi.fn(), submitSnapshot: vi.fn() }
}))
vi.mock('electron', () => ({
  app: { getPath: () => '/data' },
  ipcMain: { handle: h.handle, on: h.on },
  MessagePortMain: class {}
}))
vi.mock('./api/serverIpc', () => ({ initServerIpc: h.register }))
vi.mock('./config/config', () => ({ initConfig: h.initConfig, getConfig: vi.fn(() => ({})) }))
vi.mock('./kt/ktPanelExtension', () => ({ findKtPanelExtension: h.findExtension }))
vi.mock('./kt/ktPanelDefault', async (original) => {
  h.loaded.push('ktPanelDefault')
  return original<typeof import('./kt/ktPanelDefault')>()
})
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
  createCheckpointCleanupScheduler: () => ({ start: vi.fn(), stop: vi.fn() })
}))
vi.mock('./figplugin/checkpointEncryption', () => ({ createCheckpointStore: vi.fn() }))
vi.mock('./rustHost/rustHost', async (original) => {
  h.loaded.push('rustHost')
  return { ...original<typeof import('./rustHost/rustHost')>(), closeRustHost: h.closeRustHost }
})
vi.mock('./rustHost/hostProcess', async (original) => {
  h.loaded.push('hostProcess')
  return original<typeof import('./rustHost/hostProcess')>()
})

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  h.loaded.length = 0
  h.register.mockReturnValue({ prepareRuntime: h.prepare, resumeRecoveredJobs: h.resume })
  h.closeRustHost.mockResolvedValue(undefined)
})
afterEach(() => vi.useRealTimers())

describe('the Rust host in the application life cycle', () => {
  it('loads nothing of the host with the first window', async () => {
    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    expect(h.loaded).toEqual([])
    expect(h.closeRustHost).not.toHaveBeenCalled()
  })

  it('closes the host on quit after the runtime services stopped, loading only the small module', async () => {
    const lifecycle = await import('./lifeCycle')
    await lifecycle.beforeShow()
    await lifecycle.beforeQuit()
    expect(h.closeRustHost).toHaveBeenCalledTimes(1)
    expect(h.stop.mock.invocationCallOrder[0]).toBeLessThan(
      h.closeRustHost.mock.invocationCallOrder[0]!
    )
    expect(h.loaded).toEqual(['rustHost'])
  })

  it('goes on quitting when closing the host fails', async () => {
    const lifecycle = await import('./lifeCycle')
    h.closeRustHost.mockRejectedValueOnce(new Error('close failed'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(lifecycle.beforeQuit()).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith('[App] Rust host stopped failed', expect.any(Error))
    error.mockRestore()
  })
})
