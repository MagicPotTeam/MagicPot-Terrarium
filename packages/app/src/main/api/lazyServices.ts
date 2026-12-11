import type { ApiDefSheet } from '@shared/api/apiUtils/serviceDefSheet'
import type { ServerStreaming } from '@shared/api/apiUtils/streaming'

export type ServiceLoaders<T extends object> = { [K in keyof T]: () => Promise<T[K]> }

/** One instance (including one failed load) per service, never a proxy or an eager getter.
 * The transport wraps these stubs in its existing validation and captures origin before awaiting.
 */
export function createLazyServices<T extends object>(
  definitions: ApiDefSheet<T>,
  factories: ServiceLoaders<T>,
  beforeInvoke?: (service: keyof T, method: string) => Promise<void>
): { api: T; load: <K extends keyof T>(service: K) => Promise<T[K]> } {
  const pending = new Map<keyof T, Promise<T[keyof T]>>()
  const load = <K extends keyof T>(service: K): Promise<T[K]> => {
    let promise = pending.get(service)
    if (!promise) {
      // Install the promise before executing the factory, including synchronous factory failures.
      promise = Promise.resolve().then(factories[service])
      pending.set(service, promise)
    }
    return promise as Promise<T[K]>
  }
  const api = {} as T
  for (const service of Object.keys(definitions) as Array<keyof T>) {
    const stub: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
    for (const method of Object.keys(definitions[service])) {
      stub[method] = async (...args) => {
        const isCancelled = () =>
          (args[1] as ServerStreaming<unknown> | undefined)?.abortReceiver?.isAborted() === true
        if (isCancelled()) return
        await beforeInvoke?.(service, method)
        if (isCancelled()) return
        const implementation = await load(service)
        // Loading can race shutdown or navigation. Recheck admission before running the method.
        await beforeInvoke?.(service, method)
        if (isCancelled()) return
        const handler = (implementation as Record<string, (...args: unknown[]) => unknown>)[method]
        return handler.apply(implementation, args)
      }
    }
    api[service] = stub as T[keyof T]
  }
  return { api, load }
}
