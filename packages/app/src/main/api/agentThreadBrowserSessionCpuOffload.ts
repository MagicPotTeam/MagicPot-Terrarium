import path from 'node:path'
import type { CpuOffload, CpuTask } from './agentThreadBrowserCpuOffload'
import { CpuOffloadError } from './agentThreadBrowserCpuOffload'
import { DriverDisconnectedError } from './agentThreadBrowserErrors'
import { NodeWorkerCpuOffload, type DownscaleDelegate } from './agentThreadBrowserNodeCpuOffload'

export type CpuWorkerLocation = Readonly<{
  isPackaged: boolean
  appPath: string
  resourcesPath: string
}>

export const resolveCpuWorkerScript = (location: CpuWorkerLocation): string => {
  if (location.isPackaged)
    return path.join(
      location.resourcesPath,
      'app.asar.unpacked',
      'out',
      'cpu-worker',
      'cpuWorker.js'
    )
  return path.join(location.appPath, 'out', 'cpu-worker', 'cpuWorker.js')
}

export const rejectingDownscale: DownscaleDelegate = async () => {
  throw new CpuOffloadError('downscale is not available on the shared CPU pool')
}

export const createSharedCpuPool = (workerScript: string): NodeWorkerCpuOffload =>
  new NodeWorkerCpuOffload({ workerScript, downscaleDelegate: rejectingDownscale })

export type SharedCpuPool = CpuOffload & Readonly<{ terminate(): Promise<void> }>

export type SharedCpuPoolHolder = Readonly<{
  get(): CpuOffload
  terminate(): Promise<void>
}>

export const createSharedCpuPoolHolder = (create: () => SharedCpuPool): SharedCpuPoolHolder => {
  let pool: SharedCpuPool | null = null
  let closed = false
  let terminating: Promise<void> | null = null
  return Object.freeze({
    get(): CpuOffload {
      if (closed) throw new Error('the shared CPU pool is closed')
      if (pool === null) pool = create()
      return pool
    },
    terminate(): Promise<void> {
      if (terminating !== null) return terminating
      closed = true
      if (pool === null) {
        terminating = Promise.resolve()
        return terminating
      }
      const target = pool
      terminating = Promise.resolve().then(() => target.terminate())
      return terminating
    }
  })
}

export type SessionCpuOffloadDeps = Readonly<{
  shared: SharedCpuPoolHolder
  currentDownscaler: () => DownscaleDelegate | null
}>

export const createSessionCpuOffload = (deps: SessionCpuOffloadDeps): CpuOffload => ({
  run<T>(
    task: CpuTask,
    options?: { signal?: AbortSignal; schedule?: (fn: () => void) => void }
  ): Promise<T> {
    return deps.shared.get().run<T>(task, options)
  },
  async downscale(
    data: Uint8Array,
    maxBytes: number,
    options?: { signal?: AbortSignal }
  ): Promise<Uint8Array | null> {
    const delegate = deps.currentDownscaler()
    if (delegate === null) throw new DriverDisconnectedError('the browser closed unexpectedly')
    const result = await delegate(data, maxBytes, options)
    if (result === null) return null
    if (!(result instanceof Uint8Array) || result.length > maxBytes)
      throw new CpuOffloadError(
        'downscale delegate must return null or a Uint8Array within maxBytes'
      )
    return result
  }
})
