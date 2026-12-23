/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/proxy.py` and `src/kohakuterrarium/browser/policy.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the error texts, status
 * handling and start/close rules of the filtering proxy. Modified for MagicPot.
 */
import type { Socket } from 'node:net'
import { RuntimeError } from './agentThreadBrowserErrors'
import { EgressRecord } from './agentThreadBrowserEgress'
import {
  createBrowserNetworkPolicy,
  startBrowserNetworkProxy,
  type BrowserBlockedReason,
  type BrowserFailureInfo,
  type BrowserFailureKind,
  type BrowserNetworkAddress,
  type BrowserNetworkProxy,
  type BrowserNetworkProxyEvent,
  type BrowserNetworkProxyOptions
} from './agentThreadBrowserNetwork'
import { Decision, normalizeHost, splitUrl, type NetworkPolicy } from './agentThreadBrowserPolicy'
import { pyRepr } from './agentThreadBrowserSecrets'
import type { ProxyFactory } from './agentThreadBrowserSessionLifecycle'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'

export type ProxyAdapterDeps = Readonly<{
  resolve: (hostname: string) => Promise<readonly BrowserNetworkAddress[]>
  dial: (address: string, family: 4 | 6, port: number) => Socket
  recheck: (fn: () => void, intervalMs: number) => () => void
}>

const LOG_SIZE = 256
// eslint-disable-next-line no-control-regex -- Strip control characters from untrusted proxy log text.
const CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/g
const CLIENT_ERROR_CODES = new Set(['malformed', 'credentials', 'control_char'])
const ABSOLUTE_URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

const abortError = (signal: AbortSignal): Error => {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

export class KtAuthorityError extends Error {
  constructor(readonly ktText: 'malformed CONNECT target' | 'malformed CONNECT port') {
    super(ktText)
    this.name = 'KtAuthorityError'
  }
}

export function ktAuthority(target: string): { host: string; port: number } {
  let host: string
  let portText: string
  if (target.startsWith('[')) {
    const end = target.indexOf(']')
    if (end < 0) throw new KtAuthorityError('malformed CONNECT target')
    host = target.slice(1, end)
    const rest = target.slice(end + 1)
    if (!rest.startsWith(':')) throw new KtAuthorityError('malformed CONNECT target')
    portText = rest.slice(1)
  } else {
    const idx = target.lastIndexOf(':')
    if (idx < 0) throw new KtAuthorityError('malformed CONNECT target')
    host = target.slice(0, idx)
    if (host.includes(':')) throw new KtAuthorityError('malformed CONNECT target')
    portText = target.slice(idx + 1)
  }
  if (!/^[0-9]+$/.test(portText)) throw new KtAuthorityError('malformed CONNECT port')
  const port = Number(portText)
  if (!(port > 0 && port < 65536)) throw new KtAuthorityError('malformed CONNECT port')
  return { host, port }
}

const parseIpv6Groups = (address: string): number[] | null => {
  let text = address.trim()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  if (!text.includes(':')) return null
  const split = text.split('::')
  if (split.length > 2) return null
  const parseParts = (part: string, allowIpv4: boolean): number[] | null => {
    if (part === '') return []
    const pieces = part.split(':')
    const out: number[] = []
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]
      if (piece.includes('.')) {
        if (!allowIpv4 || i !== pieces.length - 1) return null
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(piece)
        if (!m) return null
        const oct = m.slice(1).map(Number)
        if (oct.some((n) => n > 255)) return null
        out.push((oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3])
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null
        out.push(parseInt(piece, 16))
      }
    }
    return out
  }
  const left = parseParts(split[0], split.length === 1)
  if (left === null) return null
  if (split.length === 1) return left.length === 8 ? left : null
  const right = parseParts(split[1], true)
  if (right === null) return null
  const zeros = 8 - left.length - right.length
  if (zeros < 1) return null
  return [...left, ...Array<number>(zeros).fill(0), ...right]
}

export const pyIpString = (address: string): string => {
  if (!address.includes(':')) return address
  const groups = parseIpv6Groups(address)
  if (groups === null) return address
  const hex = (g: number) => g.toString(16).toLowerCase()
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const a = groups[6]
    const b = groups[7]
    return `::ffff:${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`
  }
  let bestStart = -1
  let bestLen = 0
  for (let i = 0; i < 8;) {
    if (groups[i] !== 0) {
      i += 1
      continue
    }
    let j = i
    while (j < 8 && groups[j] === 0) j += 1
    if (j - i > bestLen && j - i > 1) {
      bestStart = i
      bestLen = j - i
    }
    i = j
  }
  if (bestLen < 2) return groups.map(hex).join(':')
  const left = groups.slice(0, bestStart).map(hex).join(':')
  const right = groups
    .slice(bestStart + bestLen)
    .map(hex)
    .join(':')
  if (bestStart === 0 && bestStart + bestLen === 8) return '::'
  if (bestStart === 0) return '::' + right
  if (bestStart + bestLen === 8) return left + '::'
  return left + '::' + right
}

export const normalizeKtHost = (raw: string): string => {
  try {
    return pyIpString(normalizeHost(raw))
  } catch {
    return raw.replace(CONTROL_RE, '')
  }
}

const decisionResult = (decision: Decision): unknown =>
  decision.allowed
    ? { allowed: true }
    : { allowed: false, code: decision.code, reason: decision.reason }

const ktFailure = (
  kind: BrowserFailureKind,
  info: BrowserFailureInfo
): { status: number; code: string; text: string } => {
  switch (kind) {
    case 'head-too-large':
      return { status: 431, code: 'head_too_large', text: 'request head too large' }
    case 'resolve-failed':
      return { status: 502, code: 'resolve_failed', text: 'cannot resolve ' + info.host }
    case 'connect-failed':
      return {
        status: 502,
        code: 'upstream',
        text: 'cannot connect to ' + info.host + ':' + info.port
      }
    case 'upstream-head-too-large':
      return { status: 502, code: 'upstream', text: 'the upstream response head is too large' }
  }
}

const ktDenial = (
  reason: BrowserBlockedReason,
  ctx: { host: string; port: number; address: string | null; target: string }
): { status: number; code: string; text: string } => {
  let addr = ctx.address ?? ''
  if (addr === '') {
    let parsed = { host: '', port: 0 }
    try {
      parsed = ktAuthority(ctx.target)
    } catch {
      /* keep */
    }
    addr = parsed.host || ctx.host
    try {
      addr = normalizeHost(addr)
    } catch {
      /* keep */
    }
  }
  let code: string
  let text: string
  switch (reason) {
    case 'scheme':
      code = 'scheme'
      text = `only http and https URLs are allowed, not ${pyRepr(ctx.target)}`
      break
    case 'credentials':
      code = 'credentials'
      text = 'URLs with embedded credentials are refused'
      break
    case 'control-char':
      code = 'control_char'
      text = 'the URL contains control characters'
      break
    case 'port': {
      code = 'malformed'
      if (ABSOLUTE_URL_RE.test(ctx.target)) text = 'the URL cannot be parsed'
      else {
        try {
          ktAuthority(ctx.target)
          text = 'malformed CONNECT port'
        } catch (e) {
          text = e instanceof KtAuthorityError ? e.ktText : 'malformed CONNECT target'
        }
      }
      break
    }
    case 'malformed':
    case 'host-mismatch':
    case 'framing': {
      code = 'malformed'
      if (ABSOLUTE_URL_RE.test(ctx.target)) text = 'the URL cannot be parsed'
      else if (ctx.target !== '' && reason === 'malformed') {
        try {
          const auth = ktAuthority(ctx.target)
          text = auth.host === '' ? 'the host name is not valid' : 'malformed CONNECT port'
        } catch (e) {
          text = e instanceof KtAuthorityError ? e.ktText : 'malformed CONNECT target'
        }
      } else text = 'the URL cannot be parsed'
      break
    }
    case 'blocked-host':
      code = 'blocked_host'
      text = `${ctx.host} is in block_hosts`
      break
    case 'host-not-allowed':
      code = 'not_allowed_host'
      text = `${ctx.host} is not in allow_hosts`
      break
    case 'loopback':
      code = 'loopback'
      text = `address ${addr} is loopback (set allow_loopback to permit)`
      break
    case 'private':
      code = 'private'
      text = `address ${addr} is private (set allow_private to permit)`
      break
    case 'cgnat':
      code = 'cgnat'
      text = `address ${addr} is cgnat (set allow_private to permit)`
      break
    case 'ula':
      code = 'unique_local'
      text = `address ${addr} is unique-local (set allow_private to permit)`
      break
    case 'link-local':
    case 'metadata':
      code = 'link_local'
      text = `address ${addr} is link-local`
      break
    case 'unspecified':
    case 'multicast':
      code = reason
      text = `address ${addr} is ${reason}`
      break
    case 'reserved':
    case 'ipv6-scope':
      code = 'reserved'
      text = `address ${addr} is reserved`
      break
    case 'policy-error':
      code = 'external'
      text = 'the external network check failed: policy error'
      break
  }
  return { status: CLIENT_ERROR_CODES.has(code) ? 400 : 403, code, text }
}

export type TickDecision = Extract<BrowserNetworkProxyEvent, { kind: 'decision' }>
export function mergeTickEvents(
  buffered: readonly BrowserNetworkProxyEvent[],
  ktCutIds: readonly string[]
): { decisions: TickDecision[]; removeIds: string[] } {
  const cut = new Set(ktCutIds)
  const remove = new Set<string>(ktCutIds)
  const decisions: TickDecision[] = []
  for (const ev of buffered) {
    if (ev.kind === 'decision' && ev.recorded) {
      if (ev.id !== undefined && cut.has(ev.id)) continue
      decisions.push(ev)
    } else if (ev.kind === 'closed') remove.add(ev.id)
  }
  return { decisions, removeIds: [...remove] }
}

export type ProxyAdapterOptions = Readonly<{
  connectTimeoutMs?: number
  headerTimeoutMs?: number
  idleTimeoutMs?: number
  maxHeaderBytes?: number
  logSize?: number
  recheckIntervalMs?: number
}>

type ResolvedProxyAdapterOptions = Readonly<{
  connectTimeoutMs: number
  headerTimeoutMs: number
  idleTimeoutMs: number
  maxHeaderBytes: number
  logSize: number
  recheckIntervalMs: number
}>

const resolveProxyAdapterOptions = (
  options: ProxyAdapterOptions = {}
): ResolvedProxyAdapterOptions => {
  const positive = (
    name: string,
    value: number | undefined,
    fallback: number,
    integer = false
  ): number => {
    if (value === undefined) return fallback
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (integer && !Number.isInteger(value))
    )
      throw new Error(`Invalid adapter option ${name}`)
    return value
  }
  return {
    connectTimeoutMs: positive('connectTimeoutMs', options.connectTimeoutMs, 10000),
    headerTimeoutMs: positive('headerTimeoutMs', options.headerTimeoutMs, 30000),
    idleTimeoutMs: positive('idleTimeoutMs', options.idleTimeoutMs, 300000),
    maxHeaderBytes: positive('maxHeaderBytes', options.maxHeaderBytes, 65536, true),
    logSize: positive('logSize', options.logSize, LOG_SIZE, true),
    recheckIntervalMs: positive('recheckIntervalMs', options.recheckIntervalMs, 2000)
  }
}

class KtProxyAdapter implements SessionProxy {
  private state: 'idle' | 'starting' | 'started' | 'closed' = 'idle'
  private network: BrowserNetworkProxy | null = null
  private startPromise: Promise<void> | null = null
  private closePromise: Promise<void> | null = null
  private startedOnce = false
  private portValue: number | null = null
  private readonly log: EgressRecord[] = []
  private blockedRecords: EgressRecord[] = []
  private count = 0
  private readonly connections = new Map<
    string,
    { id: string; host: string; port: number; method: string; address: string | null }
  >()
  private b1Recheck: (() => void) | null = null
  private recheckInterval: number
  private stopTick: (() => void) | null = null
  private tickActive = false
  private buffered: BrowserNetworkProxyEvent[] = []

  constructor(
    private readonly ktPolicy: NetworkPolicy,
    private readonly deps: ProxyAdapterDeps,
    private readonly adapterOptions: ResolvedProxyAdapterOptions
  ) {
    this.recheckInterval = adapterOptions.recheckIntervalMs
  }

  get port(): number {
    if (this.portValue === null) throw new RuntimeError('the proxy is not started')
    return this.portValue
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`
  }

  start(options: { signal?: AbortSignal } = {}): Promise<void> {
    // Only the call that moves the adapter into 'starting' is the start close() waits for; a
    // concurrent second start() rejects at once and must not replace it.
    const wasStarting = this.state === 'starting'
    const promise = this.runStart(options)
    if (!wasStarting && this.state === 'starting') {
      this.startPromise = promise
      const clearStart = (): void => {
        if (this.startPromise === promise) this.startPromise = null
      }
      void promise.then(clearStart, clearStart)
    }
    return promise
  }

  private async runStart(options: { signal?: AbortSignal } = {}): Promise<void> {
    if (this.startedOnce || this.state === 'started' || this.state === 'starting')
      throw new RuntimeError('the proxy was already started')
    const signal = options.signal
    if (signal?.aborted) throw abortError(signal)
    this.state = 'starting'
    const judgeHost = (input: { host: string; port: number; authority?: string }) => {
      let host = input.host
      let port = input.port
      if (input.authority !== undefined) {
        const parsed = (() => {
          try {
            return ktAuthority(input.authority)
          } catch {
            return { host: input.host, port: input.port }
          }
        })()
        host = parsed.host
        port = parsed.port
      }
      return decisionResult(this.ktPolicy.checkHost(host, port))
    }
    const judgeUrl = (input: { url: string }) => {
      if (!ABSOLUTE_URL_RE.test(input.url))
        return { allowed: false, code: 'malformed', reason: 'the proxy needs an absolute URL' }
      const decision = this.ktPolicy.checkUrl(input.url)
      let scheme = ''
      try {
        const parts = splitUrl(input.url)
        scheme = parts.scheme.toLowerCase()
        // Reading .port throws like Python urlsplit().port on invalid ports.
        void parts.port
      } catch {
        return { allowed: false, code: 'malformed', reason: 'the URL cannot be parsed' }
      }
      if (decision.allowed && scheme !== 'http')
        return {
          allowed: false,
          code: 'scheme',
          reason: 'only http:// is forwarded; https uses CONNECT'
        }
      return decisionResult(decision)
    }

    const judgeAddress = (address: string, port: number) =>
      decisionResult(this.ktPolicy.checkAddress(pyIpString(address), port))
    const event = (e: BrowserNetworkProxyEvent) => {
      if (e.kind === 'registered') {
        const hp = this.hostPortFor(e)
        this.connections.set(e.id, {
          id: e.id,
          host: hp.host,
          port: hp.port,
          method: e.method,
          address: null
        })
        this.ensureTick()
      } else if (e.kind === 'pinned') {
        const c = this.connections.get(e.id)
        if (c) c.address = pyIpString(e.address)
      } else if (e.kind === 'closed') {
        if (this.tickActive) this.buffered.push(e)
        else this.closeTracked(e.id)
      } else if (e.kind === 'decision' && e.recorded) {
        if (this.tickActive) this.buffered.push(e)
        else this.recordDecision(e)
      }
    }
    const proxyOptions: BrowserNetworkProxyOptions = {
      policy: createBrowserNetworkPolicy(),
      resolve: this.deps.resolve,
      dial: this.deps.dial,
      recheck: (fn, ms) => {
        this.b1Recheck = fn
        this.recheckInterval = ms
        return () => {
          this.b1Recheck = null
          this.stopTickNow()
        }
      },
      maxHeaderBytes: this.adapterOptions.maxHeaderBytes,
      headerTimeoutMs: this.adapterOptions.headerTimeoutMs,
      connectTimeoutMs: this.adapterOptions.connectTimeoutMs,
      recheckIntervalMs: this.adapterOptions.recheckIntervalMs,
      idleTimeoutMs: this.adapterOptions.idleTimeoutMs,
      judgeHost,
      judgeUrl,
      judgeAddress,
      describeDenial: ktDenial,
      describeFailure: ktFailure,
      event
    }
    let network: BrowserNetworkProxy
    try {
      network = await startBrowserNetworkProxy(proxyOptions)
    } catch (error) {
      this.state = 'idle'
      throw error
    }
    if (signal?.aborted) {
      await network.close()
      this.state = 'idle'
      throw abortError(signal)
    }
    this.network = network
    this.portValue = network.port
    this.startedOnce = true
    this.state = 'started'
  }

  private hostPortFor(e: { host: string; port: number; method: string; target: string }): {
    host: string
    port: number
  } {
    let host = e.host
    let port = e.port
    if (e.method === 'CONNECT') {
      try {
        const parsed = ktAuthority(e.target)
        if (parsed.host !== '') host = parsed.host
        port = parsed.port
      } catch {
        /* fall back */
      }
    } else {
      try {
        const parts = splitUrl(e.target)
        if (parts.hostname) host = parts.hostname
        const parsedPort = parts.port
        port = parsedPort !== null ? parsedPort : parts.scheme.toLowerCase() === 'https' ? 443 : 80
      } catch {
        /* fall back to B1 event host/port */
      }
    }
    return { host: normalizeKtHost(host), port }
  }

  private appendRecord(
    host: string,
    port: number,
    method: string,
    blocked: boolean,
    code: string,
    address: string | null
  ): void {
    const record = new EgressRecord(host, port, method, blocked, code, address)
    this.count += 1
    if (this.log.length >= this.adapterOptions.logSize) this.log.shift()
    this.log.push(record)
    if (blocked) {
      if (this.blockedRecords.length >= this.adapterOptions.logSize) this.blockedRecords.shift()
      this.blockedRecords.push(record)
    }
  }

  private recordDecision(e: Extract<BrowserNetworkProxyEvent, { kind: 'decision' }>): void {
    if (e.method === 'CONNECT') {
      try {
        ktAuthority(e.target)
      } catch {
        return
      }
    } else {
      if (!ABSOLUTE_URL_RE.test(e.target)) return
      try {
        void splitUrl(e.target).port
      } catch {
        return
      }
    }
    const hp = this.hostPortFor(e)
    const blocked = !e.allowed && e.code !== 'upstream' && e.code !== 'resolve_failed'
    this.appendRecord(
      hp.host,
      hp.port,
      e.method,
      blocked,
      e.code,
      e.address === null ? null : pyIpString(e.address)
    )
  }

  private closeTracked(id: string): void {
    this.connections.delete(id)
    if (this.connections.size === 0) this.stopTickNow()
  }

  private ensureTick(): void {
    if (this.stopTick !== null || this.state !== 'started' || this.connections.size === 0) return
    this.stopTick = this.deps.recheck(() => {
      this.runTick().catch(() => undefined)
    }, this.recheckInterval)
  }

  private stopTickNow(): void {
    const stop = this.stopTick
    this.stopTick = null
    if (stop !== null) stop()
  }

  private async runKtRejudge(): Promise<{ count: number; ids: string[] }> {
    const ids: string[] = []
    let count = 0
    for (const conn of [...this.connections.values()]) {
      let decision: Decision
      try {
        decision = this.ktPolicy.checkHost(conn.host, conn.port)
        if (decision.allowed && conn.address !== null)
          decision = this.ktPolicy.checkAddress(conn.address, conn.port)
      } catch {
        decision = new Decision(
          false,
          'external',
          'the external network check failed: policy error'
        )
      }
      if (decision.allowed) continue
      this.appendRecord(conn.host, conn.port, conn.method, true, decision.code, conn.address)
      ids.push(conn.id)
      count += 1
    }
    if (ids.length > 0 && this.network !== null) await this.network.cut(ids)
    return { count, ids }
  }

  private async runTick(): Promise<void> {
    if (this.tickActive || this.state !== 'started' || this.connections.size === 0) return
    this.tickActive = true
    this.buffered = []
    let ids: string[] = []
    try {
      try {
        this.b1Recheck?.()
      } catch (error) {
        console.warn('[agentThreadBrowserProxyAdapter] B1 recheck failed', error)
      }
      const result = await this.runKtRejudge()
      ids = result.ids
    } catch (error) {
      console.warn('[agentThreadBrowserProxyAdapter] rejudge tick failed', error)
    } finally {
      const buffered = this.buffered
      this.buffered = []
      this.tickActive = false
      const merged = mergeTickEvents(buffered, ids)
      for (const ev of merged.decisions) this.recordDecision(ev)
      for (const id of merged.removeIds) this.connections.delete(id)
      if (this.connections.size === 0) this.stopTickNow()
    }
  }

  mark(): number {
    return this.count
  }

  since(mark: number): EgressRecord[] {
    const newer = this.count - mark
    if (newer <= 0) return []
    return this.log.slice(-newer)
  }

  drainBlocked(): EgressRecord[] {
    const out = this.blockedRecords
    this.blockedRecords = []
    return out
  }

  forgetBlocked(records: readonly EgressRecord[]): void {
    this.blockedRecords = this.blockedRecords.filter((record) => !records.includes(record))
  }

  async dropConnections(): Promise<void> {
    if (this.network !== null) await this.network.cut()
  }

  async rejudge(): Promise<number> {
    if (this.state !== 'started') return 0
    const { count, ids } = await this.runKtRejudge()
    for (const id of ids) this.connections.delete(id)
    if (this.connections.size === 0) this.stopTickNow()
    return count
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    const promise = this.runClose()
    this.closePromise = promise
    const clearClose = (): void => {
      if (this.closePromise === promise) this.closePromise = null
    }
    void promise.then(clearClose, clearClose)
    return promise
  }

  private async runClose(): Promise<void> {
    const waitingForStart = this.state === 'starting'
    if (waitingForStart) {
      const pending = this.startPromise
      if (pending === null) {
        this.state = 'closed'
        return
      }
      try {
        await pending
      } catch {
        /* a failed start is still finished by this close */
      }
      if (this.state === 'idle') {
        this.state = 'closed'
        return
      }
      if (this.state === 'closed') return
    } else if (this.state === 'idle' || this.state === 'closed') {
      return
    }
    this.stopTickNow()
    const network = this.network
    this.network = null
    if (network !== null) {
      this.portValue = network.port
      await network.close()
    }
    this.state = 'closed'
  }
}

export function createProxyAdapterFactory(
  deps: ProxyAdapterDeps,
  options?: ProxyAdapterOptions
): ProxyFactory {
  const resolved = resolveProxyAdapterOptions(options)
  return (policy: NetworkPolicy): SessionProxy => new KtProxyAdapter(policy, deps, resolved)
}
