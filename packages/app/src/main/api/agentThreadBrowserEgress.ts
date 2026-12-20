/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/egress.py` plus the
 * `EgressRecord` dataclass from `src/kohakuterrarium/browser/proxy.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Where a navigation went, as the filtering proxy records it, and why a hop was refused.
 * `proxy.py` itself is replaced by B1; only `EgressRecord` and the constants/functions that
 * depend on it are ported. No I/O.
 */

import {
  NetworkPolicy,
  WEB_SCHEMES,
  normalizeHost,
  parseIp,
  splitUrl
} from './agentThreadBrowserPolicy'

/** One proxy decision: target, request kind, outcome and the address used. */
export class EgressRecord {
  readonly host: string
  readonly port: number
  readonly method: string
  readonly blocked: boolean
  readonly code: string
  readonly address: string | null

  constructor(
    host: string,
    port: number,
    method: string,
    blocked: boolean,
    code: string,
    address: string | null = null
  ) {
    this.host = host
    this.port = port
    this.method = method
    this.blocked = blocked
    this.code = code
    this.address = address
    Object.freeze(this)
  }
}

export const UNREACHABLE: Readonly<Record<string, string>> = Object.freeze({
  upstream: 'connect to',
  resolve_failed: 'resolve'
})

/** `(host, port)` of `url` as the proxy records them; `("", 0)` when none. */
export function endpointOf(url: string): readonly [string, number] {
  try {
    const parts = splitUrl(url)
    const host = parts.hostname ?? ''
    if (!host) return ['', 0]
    const port = parts.port || WEB_SCHEMES[parts.scheme.toLowerCase()] || 0
    return [normalizeHost(host), port]
  } catch {
    return ['', 0]
  }
}

/** The policy's sentence for a blocked proxy decision, falling back to its code. */
export function blockedReason(record: EgressRecord, policy: NetworkPolicy): string {
  let address = record.address
  if (address === null && parseIp(record.host) !== null) address = record.host
  let decision
  if (address === null) {
    decision = policy.checkHost(record.host, record.port)
  } else {
    decision = policy.checkAddress(address, record.port)
    if (decision.allowed) decision = policy.checkHost(record.host, record.port)
  }
  return !decision.allowed ? decision.reason : record.code
}

const endpointKey = (host: string, port: number): string => JSON.stringify([host, port])

/** The blocked `records` whose host and port are those of one of `urls`. */
export function blockedHops(
  records: readonly EgressRecord[],
  urls: readonly string[]
): EgressRecord[] {
  const chain = new Set<string>()
  for (const url of urls) {
    const [host, port] = endpointOf(url)
    if (host) chain.add(endpointKey(host, port))
  }
  return records.filter(
    (record) => record.blocked && chain.has(endpointKey(record.host, record.port))
  )
}

/** ` (it led to …)` when `record` is not the target's own endpoint, else empty. */
export function hopNote(record: EgressRecord, target: string): string {
  const [host, port] = endpointOf(target)
  if (record.host === host && record.port === port) return ''
  if (record.host === host) return ` (it led to ${record.host}:${record.port})`
  return ` (it led to ${record.host})`
}

/** `could not connect to <host>` when the proxy recorded `code` for `url`; else empty. */
export function unreachable(
  records: readonly EgressRecord[],
  url: string,
  code: string | null | undefined
): string {
  const [host, port] = endpointOf(url)
  const verb = UNREACHABLE[code ?? '']
  if (!verb) return ''
  for (const record of records) {
    if (record.host === host && record.port === port && record.code === code)
      return `could not ${verb} ${host}`
  }
  return ''
}
