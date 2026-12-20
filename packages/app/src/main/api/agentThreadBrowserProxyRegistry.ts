import type { ProxyRecordSource } from './agentThreadBrowserRemoteDriver'
import type { ProxyFactory } from './agentThreadBrowserSessionLifecycle'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'
import type { EgressRecord } from './agentThreadBrowserEgress'

export type ProxyRecordRegistry = Readonly<{
  wrap(factory: ProxyFactory): ProxyFactory
  proxyRecords(proxyServerUrl: string): ProxyRecordSource | undefined
}>

type Registration = Readonly<{
  owner: SessionProxy
  source: ProxyRecordSource
}>

export const createProxyRecordRegistry = (): ProxyRecordRegistry => {
  const registrations = new Map<string, Registration>()
  const wrap = (factory: ProxyFactory): ProxyFactory => {
    return (policy): SessionProxy => {
      const inner = factory(policy)
      let registeredUrl: string | null = null
      // Once close() has begun, a start() that settles later must not register a source for a
      // proxy that is going away; a launch then finds no source and fails closed.
      let closing = false
      const proxy: SessionProxy = {
        get url(): string {
          return inner.url
        },
        get port(): number {
          return inner.port
        },
        async start(options): Promise<void> {
          await inner.start(options)
          if (closing || registeredUrl !== null) return
          const url = inner.url
          const existing = registrations.get(url)
          if (existing !== undefined && existing.owner !== proxy) {
            try {
              await inner.close()
            } catch {
              // ignore close failures while rejecting a duplicate registration
            }
            throw new Error('the proxy record source is already registered')
          }
          const source: ProxyRecordSource = Object.freeze({
            mark: (): number => inner.mark(),
            since: (mark: number): readonly EgressRecord[] => inner.since(mark)
          })
          registrations.set(url, Object.freeze({ owner: proxy, source }))
          registeredUrl = url
        },
        async close(): Promise<void> {
          closing = true
          try {
            await inner.close()
          } finally {
            if (registeredUrl !== null) {
              const current = registrations.get(registeredUrl)
              if (current !== undefined && current.owner === proxy)
                registrations.delete(registeredUrl)
            }
          }
        },
        mark(): number {
          return inner.mark()
        },
        since(mark: number): EgressRecord[] {
          return inner.since(mark)
        },
        drainBlocked(): EgressRecord[] {
          return inner.drainBlocked()
        },
        forgetBlocked(records: readonly EgressRecord[]): void {
          inner.forgetBlocked(records)
        },
        dropConnections(): Promise<void> {
          return inner.dropConnections()
        },
        rejudge(): Promise<number> {
          return inner.rejudge()
        }
      }
      return proxy
    }
  }
  const proxyRecords = (proxyServerUrl: string): ProxyRecordSource | undefined => {
    return registrations.get(proxyServerUrl)?.source
  }
  return Object.freeze({ wrap, proxyRecords })
}
