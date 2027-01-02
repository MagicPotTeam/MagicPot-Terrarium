import path from 'node:path'
import { app } from 'electron'
import { initServerIpc, type IpcStartupTasks } from './api/serverIpc'
import { initConfig } from './config/config'
import {
  createManagedMediaCleanupScheduler,
  type ManagedMediaCleanupScheduler
} from './llmProxy/managedMediaCleanupScheduler'
import { cleanupManagedMediaStagingOnShutdown } from './llmProxy/managedMediaCleanup'
import {
  loadManagedMediaReferenceSnapshot,
  persistManagedMediaReferenceSnapshot
} from './llmProxy/managedMediaReferenceSnapshotStore'
import { getChatMediaDir } from './llmProxy/chatMediaDir'
import { setConsoleTransportEnabled } from './utils/loggingOverride'
import { getAuthoritativeMainWindow, winController } from './winControls'
import type { CheckpointCleanupScheduler } from './figplugin/checkpointCleanupScheduler'

let managedMediaCleanupScheduler: ManagedMediaCleanupScheduler | undefined
let checkpointCleanupScheduler: CheckpointCleanupScheduler | undefined
let checkpointTimer: ReturnType<typeof setTimeout> | undefined
let runtimeReady: Promise<void> | undefined
let ipcStartup: IpcStartupTasks | undefined
let quitting = false
const runtimeAbort = new AbortController()

async function runLifecycleStep(
  stepName: string,
  action: () => void | Promise<void>
): Promise<boolean> {
  try {
    await action()
    console.log(`[App] ${stepName}`)
    return true
  } catch (error) {
    console.error(`[App] ${stepName} failed`, error)
    return false
  }
}

export function ensureRuntimeServices(): Promise<void> {
  if (quitting) return Promise.reject(new Error('Application is shutting down.'))
  return (runtimeReady ??= import('./runtimeServices').then(async ({ startRuntimeServices }) => {
    runtimeAbort.signal.throwIfAborted()
    await ipcStartup?.prepareRuntime()
    await startRuntimeServices(runtimeAbort.signal)
    runtimeAbort.signal.throwIfAborted()
    ipcStartup?.resumeRecoveredJobs(runtimeAbort.signal)
  }))
}

function startBackgroundTasks(): void {
  winController.initIpc()
  if (!managedMediaCleanupScheduler) {
    const chatMediaRoot = getChatMediaDir()
    managedMediaCleanupScheduler = createManagedMediaCleanupScheduler({
      persistSnapshot: persistManagedMediaReferenceSnapshot,
      loadPersistedSnapshot: () => loadManagedMediaReferenceSnapshot(chatMediaRoot),
      logger: {
        snapshotPersistenceFailed: () =>
          console.warn('[ManagedMedia] Failed to persist the reference snapshot'),
        cleanupFailed: () => console.warn('[ManagedMedia] Cleanup pass failed')
      }
    })
    void managedMediaCleanupScheduler.restorePersistedSnapshot()
  }
  ipcStartup = initServerIpc(managedMediaCleanupScheduler, getAuthoritativeMainWindow, {
    beforeInvoke: (service, method) => {
      if (quitting) return Promise.reject(new Error('Application is shutting down.'))
      // Config/metadata, files and basic UI are usable while runtime recovery proceeds.
      // Calls observing runtime state or starting work wait for the same startup promise.
      const needsRuntime =
        service === 'svcLLMProxy' ||
        (service === 'svcMagicAgentPlatform' && method !== 'readInstalledCatalog') ||
        service === 'svcComfy' ||
        service === 'svcComfyBatch' ||
        (service === 'svcState' &&
          ['saveConfig', 'getMcpStatus', 'getLlmProxyAccessUsage'].includes(method))
      if (service === 'svcState' && method === 'saveConfig') {
        // A failed optional runtime must not lock users out of repairing their configuration.
        return ensureRuntimeServices().catch(() => undefined)
      }
      return needsRuntime ? ensureRuntimeServices() : Promise.resolve()
    }
  })
}

/** Only configuration, security plumbing and all IPC stubs precede the first window. */
export async function beforeShow(): Promise<void> {
  if (/^(1|true|yes|on)$/i.test(process.env.MAGICPOT_MCP_STDIO_SERVER?.trim() ?? '')) {
    setConsoleTransportEnabled(false)
  }
  console.log('[App] beforeShow started')
  await runLifecycleStep('Config initialized', () =>
    initConfig((config) =>
      // Loaded here, not at the top: nothing of KohakuTerrarium belongs to the first window.
      import('./kt/ktPanelDefault').then(({ ktPanelDefaults }) => ktPanelDefaults(config))
    )
  )
  startBackgroundTasks()
  console.log('[App] beforeShow finished')
}

/** Called after ready-to-show (including deliberately hidden automation windows). */
export async function afterShow(): Promise<void> {
  if (quitting) return
  if (!checkpointTimer && !checkpointCleanupScheduler) {
    checkpointTimer = setTimeout(() => {
      checkpointTimer = undefined
      void runLifecycleStep('FIGPLUGIN checkpoint cleanup started', async () => {
        const [{ createCheckpointCleanupScheduler }, { createCheckpointStore }] = await Promise.all(
          [
            import('./figplugin/checkpointCleanupScheduler'),
            import('./figplugin/checkpointEncryption')
          ]
        )
        if (quitting) return
        checkpointCleanupScheduler = createCheckpointCleanupScheduler({
          createStore: () =>
            createCheckpointStore(path.join(app.getPath('userData'), 'figplugin-center')),
          cleanupCompleted: ({ expiredRecordCount }) => {
            if (expiredRecordCount > 0)
              console.log(`[FIGPLUGIN] Removed ${expiredRecordCount} expired checkpoint(s)`)
          },
          cleanupFailed: () => console.warn('[FIGPLUGIN] Checkpoint cleanup pass failed')
        })
        checkpointCleanupScheduler.start()
      })
    }, 60_000)
    checkpointTimer.unref?.()
  }
  await ensureRuntimeServices()
}

export function cancelStartupTasks(): void {
  quitting = true
  runtimeAbort.abort()
  if (checkpointTimer) clearTimeout(checkpointTimer)
  checkpointTimer = undefined
}

export async function beforeQuit(): Promise<void> {
  cancelStartupTasks()
  // A quit racing first use must not leave newly started owners behind its cleanup.
  await runtimeReady?.catch(() => undefined)
  await runLifecycleStep('Runtime services stopped', async () => {
    await (await import('./runtimeServices')).stopRuntimeServices()
  })
  // Ends the resident Rust process once nothing asks it any more, so its program file is free.
  await runLifecycleStep('Rust host stopped', async () => {
    const { closeRustHost } = await import('./rustHost/rustHost')
    await closeRustHost()
  })
  // The image-model cooldown store keeps one SQLite connection per data root; close it before
  // the process exits.
  await runLifecycleStep('Image model cooldown stores closed', async () => {
    const { closeImageModelCooldownStores } = await import('./api/codexImageModelCooldownStore')
    closeImageModelCooldownStores()
  })
  const managedMediaSchedulerStopped = await runLifecycleStep(
    'Managed media cleanup scheduler stopped',
    async () => {
      await managedMediaCleanupScheduler?.stop()
      managedMediaCleanupScheduler = undefined
    }
  )
  await runLifecycleStep('FIGPLUGIN checkpoint cleanup scheduler stopped', async () => {
    await checkpointCleanupScheduler?.stop()
    checkpointCleanupScheduler = undefined
  })
  if (managedMediaSchedulerStopped) {
    await runLifecycleStep('Managed media shutdown staging cleanup finished', async () => {
      await cleanupManagedMediaStagingOnShutdown({ chatMediaRoot: getChatMediaDir() })
    })
  }
}
