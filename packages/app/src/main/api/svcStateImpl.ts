import {
  StateSvc,
  GetConfigReq,
  GetConfigResp,
  SaveConfigReq,
  SaveConfigResp,
  GetBuildEnvReq,
  GetBuildEnvResp,
  GetUserDataDirectoryStateReq,
  GetUserDataDirectoryStateResp,
  SetUserDataDirectoryReq,
  SetUserDataDirectoryResp,
  GetStorageLocationsReq,
  GetStorageLocationsResp,
  WatchConfigReq,
  WatchConfigResp,
  GetMcpStatusReq,
  GetMcpStatusResp,
  GetLlmProxyAccessUsageReq,
  GetLlmProxyAccessUsageResp,
  ConsumeConfigRecoveryNoticeReq,
  ConsumeConfigRecoveryNoticeResp
} from '@shared/api/svcState'
import { ServerStreaming } from '@shared/api/apiUtils/streaming'
import { getBuildEnv } from '../config/buildEnv'
import { consumeConfigRecoveryNotice, getConfig, listenConfig, saveConfig } from '../config/config'
import { getStorageLocations } from '../config/storageLocations'
import {
  beginUserDataDirectoryChange,
  getCurrentUserDataDirectoryState
} from '../config/userDataDirectory'
import { getLlmProxyAccessUsageSnapshot } from '../llmProxy/accessUsage'
import { app } from 'electron'
import { startupStorageSnapshot } from '../config/startupStorageSnapshot'
import fs from 'node:fs'
import path from 'node:path'
import { isProxy } from 'node:util/types'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import { getIpcInvocationOrigin } from '@shared/api/createServer/ipcInvocationOrigin'
import {
  cancelStartupStoragePublication,
  STARTUP_STORAGE_PUBLICATION_METHOD
} from '@shared/api/createServer/startupStoragePublication'
import {
  parseStartupStorageMetadataRequest,
  parseStartupStorageMetadataResponse,
  startupStorageMetadataUnavailable as storageUnavailable,
  type StartupStorageMetadataRequest,
  type StartupStorageMetadataResponse
} from '@shared/api/startupStorageMetadata'
import type { StartupStorageReadDelegate } from '../storageMetadata/startupStorageReadBinding'

type StateSvcImplDeps = { startupStorageRead?: StartupStorageReadDelegate }

export class StateSvcImpl implements StateSvc {
  constructor(private readonly deps: StateSvcImplDeps = {}) {}

  async readStartupStorageMetadata(
    req: StartupStorageMetadataRequest,
    invocation?: ServiceInvocationContext
  ): Promise<StartupStorageMetadataResponse> {
    try {
      if (
        !getIpcInvocationOrigin(invocation) ||
        invocation?.methodName !== STARTUP_STORAGE_PUBLICATION_METHOD
      )
        return storageUnavailable
      if (req && (typeof req === 'object' || typeof req === 'function') && isProxy(req))
        return storageUnavailable
      parseStartupStorageMetadataRequest(req)
      const read = this.deps.startupStorageRead
      if (!read) return storageUnavailable
      const candidate = await read(req, invocation)
      if (
        candidate &&
        (typeof candidate === 'object' || typeof candidate === 'function') &&
        isProxy(candidate)
      ) {
        cancelStartupStoragePublication(invocation)
        return storageUnavailable
      }
      const response = parseStartupStorageMetadataResponse(candidate)
      if (response.status !== 'available') cancelStartupStoragePublication(invocation)
      // Freshness is NOT granted here: the exact IPC final transform must consume its capsule.
      return response
    } catch {
      cancelStartupStoragePublication(invocation)
      return storageUnavailable
    }
  }

  async getConfig(_req: GetConfigReq): Promise<GetConfigResp> {
    return { config: getConfig() }
  }

  async watchConfig(_req: WatchConfigReq, resp: ServerStreaming<WatchConfigResp>): Promise<void> {
    resp.onData({ config: getConfig() })
    return new Promise((resolve) => {
      listenConfig({
        id: crypto.randomUUID(),
        abortReceiver: resp.abortReceiver,
        onEvent: async (config) => {
          resp.onData({ config })
        },
        onEnd: async () => {
          resolve()
        }
      })
    })
  }

  async saveConfig(req: SaveConfigReq): Promise<SaveConfigResp> {
    await saveConfig(req.config)
    return {}
  }

  async getBuildEnv(_req: GetBuildEnvReq): Promise<GetBuildEnvResp> {
    return { buildEnv: getBuildEnv() }
  }

  async consumeConfigRecoveryNotice(
    _req: ConsumeConfigRecoveryNoticeReq
  ): Promise<ConsumeConfigRecoveryNoticeResp> {
    return { notice: consumeConfigRecoveryNotice() }
  }

  async getUserDataDirectoryState(
    _req: GetUserDataDirectoryStateReq
  ): Promise<GetUserDataDirectoryStateResp> {
    return { state: getCurrentUserDataDirectoryState() }
  }

  async setUserDataDirectory(req: SetUserDataDirectoryReq): Promise<SetUserDataDirectoryResp> {
    // Service preflight can throw or migrate bootstrap before the canonical change helper runs.
    startupStorageSnapshot.invalidate()
    const currentConfig = getConfig()
    const currentDirectoryState = getCurrentUserDataDirectoryState()
    const configuredProjectRoot = currentConfig.download_dir?.trim()
    const projectsFrom = configuredProjectRoot || currentDirectoryState.projectRoot
    const autoSaveCandidates = [
      path.join(projectsFrom, '.AutoSave'),
      path.join(projectsFrom, 'AutoSave'),
      path.join(currentDirectoryState.storageRoot, '.AutoSave'),
      path.join(currentDirectoryState.storageRoot, 'AutoSave')
    ].filter((candidate) => fs.existsSync(candidate))
    const prepared = await beginUserDataDirectoryChange(
      req.path,
      currentDirectoryState.currentPath,
      {
        projectsFrom,
        autoSaveFromCandidates: autoSaveCandidates
      }
    )
    if (!prepared.changed) return { restartRequired: false }

    try {
      // Publish the storage-root bootstrap as the only switch transaction. On the next launch,
      // the unified Data config is normalized to the sibling Projects directory. Writing the old
      // root's config here would create an unrecoverable split-root window if the process crashed
      // before the bootstrap commit.
      await prepared.commit()
    } catch (error) {
      await prepared.rollback()
      throw error
    }

    setTimeout(() => {
      app.relaunch()
      app.quit()
    }, 500)
    return { restartRequired: true }
  }

  async getStorageLocations(_req: GetStorageLocationsReq): Promise<GetStorageLocationsResp> {
    return { locations: await getStorageLocations() }
  }

  async getLlmProxyAccessUsage(
    _req: GetLlmProxyAccessUsageReq
  ): Promise<GetLlmProxyAccessUsageResp> {
    const { getLLMProxyServerStatus } = await import('../llmProxy/server')
    const serverStatus = getLLMProxyServerStatus()
    return {
      running: serverStatus.running,
      port: serverStatus.port,
      usage: getLlmProxyAccessUsageSnapshot()
    }
  }

  async getMcpStatus(req: GetMcpStatusReq): Promise<GetMcpStatusResp> {
    const { getMcpRuntimeStatus } = await import('../mcp/status')
    return getMcpRuntimeStatus(getConfig(), undefined, req.passive === true)
  }
}
