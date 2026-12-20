import * as dns from 'node:dns'
import {
  connect as netConnect,
  isIP,
  type LookupFunction,
  type Socket,
  type TcpNetConnectOpts
} from 'node:net'
import type { BrowserNetworkAddress } from './agentThreadBrowserNetwork'
import type { ProxyAdapterDeps } from './agentThreadBrowserProxyAdapter'

export type SystemLookupAddress = Readonly<{ address: string; family: number }>
export type SystemLookupAll = (hostname: string) => Promise<readonly SystemLookupAddress[]>

export const systemLookupAll: SystemLookupAll = (hostname) =>
  dns.promises.lookup(hostname, { all: true, order: 'verbatim' })

export const createSystemResolver = (lookupAll: SystemLookupAll): ProxyAdapterDeps['resolve'] => {
  return async (hostname: string): Promise<readonly BrowserNetworkAddress[]> => {
    const entries = await lookupAll(hostname)
    const result: BrowserNetworkAddress[] = []
    const seen = new Set<string>()
    for (const entry of entries) {
      if (entry.family !== 4 && entry.family !== 6) continue
      const key = `${entry.family}\u0000${entry.address}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push(Object.freeze({ address: entry.address, family: entry.family }))
    }
    return result
  }
}

export type SystemConnectOptions = TcpNetConnectOpts &
  Readonly<{
    host: string
    port: number
    family: 4 | 6
    lookup: LookupFunction
    autoSelectFamily: false
  }>

export type SystemConnect = (options: SystemConnectOptions) => Socket

const refuseLookup: LookupFunction = (_hostname, _options, callback) => {
  const error: NodeJS.ErrnoException = Object.assign(
    new Error('the system dialer refuses DNS resolution'),
    { code: 'ENOTFOUND' }
  )
  callback(error, '', 0)
}

export const createSystemDialer = (connect: SystemConnect): ProxyAdapterDeps['dial'] => {
  return (address, family, port): Socket => {
    if (isIP(address) !== family)
      throw new Error('the dial address does not match the address family')
    return connect({
      host: address,
      port,
      family,
      lookup: refuseLookup,
      autoSelectFamily: false
    })
  }
}

export const systemDialer: ProxyAdapterDeps['dial'] = createSystemDialer((options) =>
  netConnect(options)
)

export const systemRecheck = (fn: () => void, intervalMs: number): (() => void) => {
  const timer = setInterval(fn, intervalMs)
  timer.unref()
  return () => {
    clearInterval(timer)
  }
}
