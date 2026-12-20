import type { Directory, WriteCheck } from './agentThreadBrowserDownloads'
import type { ExternalCheck } from './agentThreadBrowserPolicy'
import type { BrowserHelperResolution } from './agentThreadBrowserProcess'
import {
  createProductionCpuPool,
  createProductionProfiles,
  createProductionProxyStack,
  makeProductionLauncherFactory,
  productionLogBase
} from './agentThreadBrowserProductionDeps'
import { createRemoteSessionDriver } from './agentThreadBrowserRemoteLaunch'
import { BrowserSession } from './agentThreadBrowserSession'
import { createBrowserSessionLogger } from './agentThreadBrowserSessionLog'
import {
  createBrowserSessionManager,
  type BrowserSessionManager
} from './agentThreadBrowserSessionManager'
import type { CpuWorkerLocation } from './agentThreadBrowserSessionCpuOffload'

export type AgentThreadBrowserRuntimeInput = Readonly<{
  userDataDir: string
  execPath: string
  packaged: boolean
  appRoot?: string
  cpuWorker: CpuWorkerLocation
  helper: BrowserHelperResolution | null
  downloadsDirFor(threadId: string): Directory
  externalCheckFor(threadId: string): ExternalCheck
  writeCheckFor(threadId: string): WriteCheck
}>

export type AgentThreadBrowserRuntime = Readonly<{
  manager: BrowserSessionManager<BrowserSession>
  dispose(): Promise<void>
}>

const createSystemTimers = () => {
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  let next = 1
  return {
    setTimer(fn: () => void, ms: number): unknown {
      const id = next
      next += 1
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id)
          fn()
        }, ms)
      )
      return id
    },
    clearTimer(handle: unknown): void {
      if (typeof handle !== 'number') return
      const timer = timers.get(handle)
      if (timer === undefined) return
      timers.delete(handle)
      clearTimeout(timer)
    }
  }
}

export const createAgentThreadBrowserRuntime = (
  input: AgentThreadBrowserRuntimeInput
): AgentThreadBrowserRuntime => {
  const launcherFactory = makeProductionLauncherFactory({
    helper: input.helper,
    execPath: input.execPath,
    packaged: input.packaged,
    appRoot: input.appRoot
  })
  const proxy = createProductionProxyStack()
  const profiles = createProductionProfiles({
    userDataDir: input.userDataDir,
    logger: createBrowserSessionLogger(productionLogBase, 'profiles')
  })
  const cpuPool = createProductionCpuPool(input.cpuWorker)
  const timers = createSystemTimers()
  const manager = createBrowserSessionManager<BrowserSession>({
    createSession: (options, config) => new BrowserSession(options, config),
    createSessionDriver: ({ prepareProfile, logger }) =>
      createRemoteSessionDriver({
        makeLauncher: launcherFactory,
        prepareProfile,
        proxyRecords: (url) => proxy.registry.proxyRecords(url),
        logger,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer
      }),
    profiles,
    proxyFactory: proxy.proxyFactory,
    cpuPool,
    logBase: productionLogBase,
    downloadsDirFor: input.downloadsDirFor,
    externalCheckFor: input.externalCheckFor,
    writeCheckFor: input.writeCheckFor,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  })
  return Object.freeze({
    manager,
    dispose: () => manager.dispose()
  })
}
