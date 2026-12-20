import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import * as fsPromises from 'node:fs/promises'
import * as path from 'node:path'
import { createManagedProfiles, type ManagedProfiles } from './agentThreadBrowserManagedProfiles'
import type { SessionLogger } from './agentThreadBrowserSessionLifecycle'
import type { BrowserLogBase } from './agentThreadBrowserSessionLog'
import {
  createBrowserProcessLauncher,
  systemHelperSurvivorProbe,
  type BrowserChildProcessLike,
  type BrowserHelperResolution,
  type BrowserProcessLauncher,
  type BrowserProcessLauncherDeps
} from './agentThreadBrowserProcess'
import { createProxyAdapterFactory } from './agentThreadBrowserProxyAdapter'
import {
  createProxyRecordRegistry,
  type ProxyRecordRegistry
} from './agentThreadBrowserProxyRegistry'
import {
  createSystemResolver,
  systemDialer,
  systemLookupAll,
  systemRecheck
} from './agentThreadBrowserSystemNet'
import {
  createSharedCpuPool,
  createSharedCpuPoolHolder,
  resolveCpuWorkerScript,
  type CpuWorkerLocation,
  type SharedCpuPoolHolder
} from './agentThreadBrowserSessionCpuOffload'
import type { ProxyFactory } from './agentThreadBrowserSessionLifecycle'

export type ProductionLauncherFactoryInput = Readonly<{
  helper: BrowserHelperResolution | null
  execPath: string
  packaged: boolean
  appRoot?: string
}>

export type ProductionLauncherPerLaunch = Readonly<{
  requestGracefulClose: () => void
}>

export type ProductionLauncherFactory = (
  perLaunch: ProductionLauncherPerLaunch
) => BrowserProcessLauncher

const errorCodeOf = (error: unknown): string | undefined => {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = error.code
    if (typeof code === 'string') return code
  }
  return undefined
}

export const makeProductionLauncherFactory = (
  input: ProductionLauncherFactoryInput
): ProductionLauncherFactory => {
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  let nextTimer = 1
  const setTimeoutForLauncher = (handler: () => void, ms: number): unknown => {
    const id = nextTimer
    nextTimer += 1
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id)
        handler()
      }, ms)
    )
    return id
  }
  const clearTimeoutForLauncher = (handle: unknown): void => {
    if (typeof handle !== 'number') return
    const timer = timers.get(handle)
    if (timer === undefined) return
    timers.delete(handle)
    clearTimeout(timer)
  }
  return (perLaunch: ProductionLauncherPerLaunch): BrowserProcessLauncher => {
    const deps: BrowserProcessLauncherDeps = {
      spawn: (command, args, options): BrowserChildProcessLike =>
        spawn(command, [...args], options),
      killProcess: (pid: number): void => {
        process.kill(pid, 'SIGKILL')
      },
      probeSurvivors: systemHelperSurvivorProbe,
      requestGracefulClose: () => perLaunch.requestGracefulClose(),
      resolveHelper: () => input.helper,
      now: () => Date.now(),
      setTimeout: setTimeoutForLauncher,
      clearTimeout: clearTimeoutForLauncher,
      execPath: input.execPath,
      packaged: input.packaged,
      appRoot: input.appRoot,
      baseEnv: process.env
    }
    return createBrowserProcessLauncher(deps)
  }
}

export type ProductionProxyStack = Readonly<{
  registry: ProxyRecordRegistry
  proxyFactory: ProxyFactory
}>

export const createProductionProxyStack = (): ProductionProxyStack => {
  const registry = createProxyRecordRegistry()
  const adapterFactory = createProxyAdapterFactory({
    resolve: createSystemResolver(systemLookupAll),
    dial: systemDialer,
    recheck: systemRecheck
  })
  return Object.freeze({ registry, proxyFactory: registry.wrap(adapterFactory) })
}

export type ProductionProfilesInput = Readonly<{
  userDataDir: string
  logger: SessionLogger
}>

export const createProductionProfiles = (input: ProductionProfilesInput): ManagedProfiles => {
  const root = path.join(input.userDataDir, 'browser-profiles')
  return createManagedProfiles({
    root,
    fs: fsPromises,
    ownPid: process.pid,
    isAlive: (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch (error) {
        return errorCodeOf(error) === 'EPERM'
      }
    },
    randomUUID,
    delay: (ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms)
      }),
    logger: input.logger
  })
}

export const createProductionCpuPool = (location: CpuWorkerLocation): SharedCpuPoolHolder =>
  createSharedCpuPoolHolder(() => createSharedCpuPool(resolveCpuWorkerScript(location)))

export const productionLogBase: BrowserLogBase = Object.freeze({
  debug: (msg: string): void => {
    console.debug(msg)
  },
  warn: (msg: string): void => {
    console.warn(msg)
  }
})
