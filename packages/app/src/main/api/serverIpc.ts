import { type Api, type BaseApi, apiDef } from '@shared/api'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import { cancelInstalledCatalogPublication } from '@shared/api/createServer/installedCatalogPublication'
import { registerIpcServer } from '@shared/api/createServer/registerIpcServer'
import { installedCatalogUnavailable } from '@shared/api/installedCatalog'
import { createLazyServices, type ServiceLoaders } from './lazyServices'
import type { ManagedMediaCleanupScheduler } from '../llmProxy/managedMediaCleanupScheduler'

type ServerOptions = { beforeInvoke?: (service: keyof Api, method: string) => Promise<void> }
export type IpcStartupTasks = {
  prepareRuntime(): Promise<void>
  resumeRecoveredJobs(signal: AbortSignal): void
}

export function createServer(
  managedMediaCleanupScheduler?: ManagedMediaCleanupScheduler,
  getMainWindow: () => Electron.BrowserWindow | null = () => null,
  options: ServerOptions = {}
): Api {
  return createServerRegistry(managedMediaCleanupScheduler, getMainWindow, options).api
}

function createServerRegistry(
  managedMediaCleanupScheduler: ManagedMediaCleanupScheduler | undefined,
  getMainWindow: () => Electron.BrowserWindow | null,
  options: ServerOptions
) {
  const baseFactories: ServiceLoaders<BaseApi> = {
    svcAdobeBridge: async () => new (await import('./svcAdobeBridgeImpl')).AdobeBridgeSvcImpl(),
    svcState: async () => {
      const [{ StateSvcImpl }, { createStartupStorageReadDelegate }] = await Promise.all([
        import('./svcStateImpl'),
        import('../storageMetadata/startupStorageReadBinding')
      ])
      return new StateSvcImpl({
        startupStorageRead: createStartupStorageReadDelegate(getMainWindow)
      })
    },
    svcHyper: async () => new (await import('./svcHyperImpl')).HyperSvcImpl(),
    svcComfy: async () => new (await import('./svcComfyImpl')).ComfySvcImpl(),
    svcComfyBatch: async () => new (await import('./svcComfyBatchImpl')).ComfyBatchSvcImpl(),
    svcModelKeyConsent: async () =>
      new (await import('./svcModelKeyConsentImpl')).ModelKeyConsentSvcImpl(),
    svcQApp: async () => new (await import('./svcQAppImpl')).QAppSvcImpl(),
    svcTargetScheme: async () => new (await import('./svcTargetSchemeImpl')).TargetSchemeSvcImpl(),
    svcProjectTrace: async () => new (await import('./svcProjectTraceImpl')).ProjectTraceSvcImpl(),
    svcCustomSkill: async () => new (await import('./svcCustomSkillImpl')).CustomSkillSvcImpl(),
    svcPysssss: async () => new (await import('./svcPysssssImpl')).PysssssSvcImpl(),
    svcCanvasThumbnail: async () =>
      new (await import('./svcCanvasThumbnailImpl')).CanvasThumbnailSvcImpl(),
    svcDialog: async () => new (await import('./svcDialogImpl')).DialogSvcImpl(),
    svcFigPluginCenter: async () =>
      new (await import('./svcFigPluginCenterImpl')).FigPluginCenterSvcImpl(
        undefined,
        getMainWindow
      ),
    svcAgentLocalFiles: async () => {
      const [
        { AgentLocalFilesSvcImpl },
        { LocalFileReadGrants },
        { createDocumentUtilityExtractor }
      ] = await Promise.all([
        import('./svcAgentLocalFilesImpl'),
        import('../agentLocalFiles/readGrants'),
        import('../agentLocalFiles/documents/documentUtilityProcess')
      ])
      return new AgentLocalFilesSvcImpl(
        // Every file read here was picked by the user in the native dialog, or is in a folder
        // picked there, so a mapped network drive is as good as a local one.
        new LocalFileReadGrants(createDocumentUtilityExtractor(), { mappedDrives: () => true }),
        getMainWindow
      )
    },
    svcShell: async () => new (await import('./svcShellImpl')).ShellSvcImpl(),
    svcPhotoshop: async () => new (await import('./svcPhotoshopImpl')).PhotoshopSvcImpl(),
    svcLLMProxy: async () => new (await import('./svcLLMProxyImpl')).LLMProxySvcImpl(),
    svcLog: async () => new (await import('./svcLogImpl')).LogSvcImpl(),
    svcFs: async () => new (await import('./svcFsImpl')).FsSvcImpl(),
    svcDccBridge: async () => new (await import('./svcDccBridgeImpl')).DccBridgeSvcImpl(),
    svcDuplicateCheck: async () =>
      new (await import('./svcDuplicateCheckImpl')).DuplicateCheckSvcImpl(),
    svcAppUpdate: async () => new (await import('./svcAppUpdateImpl')).AppUpdateSvcImpl(),
    svcKtPanel: async () => new (await import('./svcKtPanelImpl')).KtPanelSvcImpl(),
    svcMagicAgentPlatform: async () => {
      const [{ MagicAgentPlatformSvcImpl }, { createInstalledCatalogReadDelegate }] =
        await Promise.all([
          import('./svcMagicAgentPlatformImpl'),
          import('../magicAgentRuntime/installedCatalogReadBinding')
        ])
      return new MagicAgentPlatformSvcImpl({
        installedCatalogRead: createInstalledCatalogReadDelegate(getMainWindow)
      })
    },
    svcManagedMedia: async () => {
      const [
        { ManagedMediaSvcImpl, MANAGED_MEDIA_IMPORT_FILE_MAX_BYTES },
        { authorizeLocalMediaImportSourcePathAsync, spendLocalMediaImportGrant },
        { getLocalMediaAllowedRoots },
        { DEFAULT_IMPORT_SOURCE_GUARD, importSourceRootKey, runImportSourceOperation },
        { getChatMediaDir }
      ] = await Promise.all([
        import('./svcManagedMediaImpl'),
        import('../localMediaAccess'),
        import('../localMediaAllowedRoots'),
        import('../llmProxy/managedMediaStore'),
        import('../llmProxy/chatMediaDir')
      ])
      return new ManagedMediaSvcImpl({
        // Keep renderer paths under the original authorization, deadline and one-use grant policy.
        authorizeImportSourcePath: (sourcePath) =>
          runImportSourceOperation(
            () => authorizeLocalMediaImportSourcePathAsync(sourcePath, getLocalMediaAllowedRoots()),
            {
              key: importSourceRootKey(sourcePath),
              file: sourcePath,
              timeoutMs: DEFAULT_IMPORT_SOURCE_GUARD.operationTimeoutMs
            }
          ),
        consumeImportGrant: (canonicalPath) => spendLocalMediaImportGrant(canonicalPath, 'import'),
        maxImportFileBytes: MANAGED_MEDIA_IMPORT_FILE_MAX_BYTES,
        importSourceGuard: DEFAULT_IMPORT_SOURCE_GUARD,
        updateReferenceSnapshot: async (snapshot) => {
          const chatMediaRoot = await getChatMediaDir()
          managedMediaCleanupScheduler?.submitSnapshot({
            complete: snapshot.complete,
            chatMediaRoot,
            referencedMediaIds: snapshot.ids,
            referenceCounts: snapshot.referenceCounts
          })
        }
      })
    },
    svcReportBundles: async () =>
      new (await import('./svcReportBundlesImpl')).ReportBundlesSvcImpl({ getMainWindow })
  }

  // Extensions share one factory result (notably the Codex auth lifecycle).
  let extensions: Promise<Omit<Api, keyof BaseApi>> | undefined
  const loadExtensions = () =>
    (extensions ??= import('./extensionServices').then(({ createApiExtensionServices }) =>
      createApiExtensionServices({ baseApi: registry.api, getMainWindow })
    ))
  const factories = { ...baseFactories } as ServiceLoaders<Api>
  for (const service of Object.keys(apiDef) as Array<keyof Api>) {
    if (Object.hasOwn(baseFactories, service)) continue
    Object.assign(factories, {
      [service]: async () => (await loadExtensions())[service as keyof Omit<Api, keyof BaseApi>]
    })
  }
  const registry = createLazyServices(apiDef, factories, options.beforeInvoke)
  type ReadInstalledCatalog = (
    req: Parameters<Api['svcMagicAgentPlatform']['readInstalledCatalog']>[0],
    invocation?: ServiceInvocationContext
  ) => ReturnType<Api['svcMagicAgentPlatform']['readInstalledCatalog']>
  const lazyReadInstalledCatalog = registry.api.svcMagicAgentPlatform
    .readInstalledCatalog as ReadInstalledCatalog
  const readInstalledCatalog: ReadInstalledCatalog = async (req, invocation) => {
    try {
      return await lazyReadInstalledCatalog(req, invocation)
    } catch {
      // Match HEAD's eager path: gate/shutdown/lazy-load failures must never leak internal errors
      // over IPC; request/response schema validation still runs in registerIpcServer.
      cancelInstalledCatalogPublication(invocation)
      return installedCatalogUnavailable
    }
  }
  registry.api.svcMagicAgentPlatform.readInstalledCatalog = readInstalledCatalog
  return registry
}

/** All channels exist before the window loads. Only explicit background recovery is eager later. */
export function initServerIpc(
  managedMediaCleanupScheduler?: ManagedMediaCleanupScheduler,
  getMainWindow: () => Electron.BrowserWindow | null = () => null,
  options: ServerOptions = {}
): IpcStartupTasks {
  const registry = createServerRegistry(managedMediaCleanupScheduler, getMainWindow, options)
  registerIpcServer(apiDef, registry.api)
  return {
    async prepareRuntime() {
      // Preserve job-report sink construction order: IPC owner, then AssistantRuntime owner.
      await registry.load('svcLLMProxy')
    },
    resumeRecoveredJobs(signal) {
      // A recovered job can run for hours. It must not hold runtime readiness/IPC/quit hostage.
      void registry
        .load('svcComfyBatch')
        .then((service) =>
          (service as import('./svcComfyBatchImpl').ComfyBatchSvcImpl).resumeRecoveredJobs(signal)
        )
        .catch((error) =>
          console.error('[serverIpc] Failed to resume recovered ComfyUI batch jobs:', error)
        )
    }
  }
}
