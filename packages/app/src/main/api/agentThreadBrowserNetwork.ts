/* eslint-disable no-control-regex -- Reject control characters in untrusted URLs, hosts and headers. */
// Main-only browser network foundation: URL/host/address policy + an owned loopback
// forward proxy. No browser session, settings or tool exposure lives here.
//
// Guarantees implemented by the proxy:
// - every accepted client socket is admitted once (a per-socket latch covers CONNECT, absolute-form
//   HTTP, Upgrade, Expect/continue and parser errors); any second special request on an admitted
//   socket is rejected/destroyed before any DNS lookup, dial or handoff;
// - each operation is an Admission registered BEFORE resolution with one absolute deadline
//   covering resolution + connect; the current policy is re-read at admission, after resolution,
//   before every numeric dial and after connect before any bytes/headers/handoff; the periodic
//   re-check (and proxy.recheck()) revokes pending and established admissions irreversibly
//   (destroying their sockets); a client disconnect/close cancels the pending admission and its
//   dial; policy provider or policy method failures fail closed as `policy-error`;
// - DNS is resolved ONCE per admission; every answer must be a numeric IP and every answer is
//   judged (any special/blocked answer refuses the whole operation; nothing is dialled);
// - upstream dials go ONLY to approved numeric addresses (never a hostname, never re-resolved);
// - loopback, private, CGNAT, ULA, link-local, metadata, unspecified, multicast and reserved
//   addresses are always refused. IPv6 is only global 2000::/3, with two judged exceptions:
//   IPv4-mapped ::ffff:0:0/96 is judged as its IPv4 address, and 6to4 2002::/16 (inside 2000::/3)
//   is judged by its embedded IPv4; IPv4-compatible ::/96 and NAT64 64:ff9b::/96 stay IPv6-scope and are
//   refused even when the embedded IPv4 is public;
// - the header phase uses an absolute deadline from accept (not an inactivity timer); rejections
//   flush their bounded error text and then destroy the socket; close() is idempotent and tears
//   down the listener, all admissions and pending dials.
// Supported wire modes: CONNECT host:port tunnels (https/ws, opaque, never TLS-intercepted) and
// absolute-form plain HTTP requests (http; one request per connection, rewritten to origin-form,
// websocket upgrade passed through after a 101). Not supported: TLS MITM, HTTP/2, proxy auth
// (Proxy-Authorization is stripped and never forwarded), absolute-form https (CONNECT required),
// non-chunked transfer encodings, Expect, origin-form requests.
import { lookup } from 'node:dns/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { connect as netConnect, type Socket } from 'node:net'
import { domainToASCII } from 'node:url'

const CONTROL = /[\x00-\x1f\x7f]/
const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/
const METHOD_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const MAX_HEADER_BYTES = 16 * 1024
const MAX_HEADER_TIMEOUT_MS = 60_000
const MAX_CONNECT_TIMEOUT_MS = 120_000
const MAX_RECHECK_INTERVAL_MS = 600_000
const MAX_CONNECTIONS = 32
const MAX_BLOCKED_EVENTS = 64
const MAX_URL_LENGTH = 8192
const FLUSH_GRACE_MS = 250
const BLOCKED_REASONS = new Set<BrowserBlockedReason>([
  'blocked-host',
  'host-not-allowed',
  'loopback',
  'private',
  'cgnat',
  'ula',
  'link-local',
  'metadata',
  'unspecified',
  'multicast',
  'reserved',
  'ipv6-scope',
  'policy-error'
])
const REQUEST_SKIP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'upgrade',
  'forwarded',
  'via',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'expect'
])
const RESPONSE_SKIP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])
const STATUS_TEXT: Readonly<Record<number, string>> = {
  400: 'Bad Request',
  403: 'Forbidden',
  417: 'Expectation Failed',
  431: 'Request Header Fields Too Large',
  502: 'Bad Gateway',
  503: 'Service Unavailable'
}

export type BrowserBlockedReason =
  | 'scheme'
  | 'credentials'
  | 'control-char'
  | 'malformed'
  | 'port'
  | 'host-mismatch'
  | 'framing'
  | 'blocked-host'
  | 'host-not-allowed'
  | 'loopback'
  | 'private'
  | 'cgnat'
  | 'ula'
  | 'link-local'
  | 'metadata'
  | 'unspecified'
  | 'multicast'
  | 'reserved'
  | 'ipv6-scope'
  | 'policy-error'
export type BrowserHostKind = 'domain' | 'ipv4' | 'ipv6'
export type BrowserHostNormalization =
  { ok: true; host: string; kind: BrowserHostKind } | { ok: false; reason: BrowserBlockedReason }

const parseIpv4 = (text: string): number[] | undefined => {
  const parts = text.split('.')
  if (parts.length !== 4) return undefined
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return undefined
    const value = Number(part)
    if (value > 255) return undefined
    octets.push(value)
  }
  return octets
}

const parseIpv6 = (text: string): number[] | undefined => {
  if (!text || text.includes('%') || !text.includes(':')) return undefined
  const compression = text.indexOf('::')
  if (compression !== text.lastIndexOf('::')) return undefined
  const parseSide = (side: string): number[] | undefined => {
    if (side === '') return []
    const parts = side.split(':')
    const out: number[] = []
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]
      if (part === '') return undefined
      if (part.includes('.')) {
        if (index !== parts.length - 1) return undefined
        const v4 = parseIpv4(part)
        if (!v4) return undefined
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined
        out.push(Number.parseInt(part, 16))
      }
    }
    return out
  }
  if (compression >= 0) {
    const left = parseSide(text.slice(0, compression))
    const right = parseSide(text.slice(compression + 2))
    if (!left || !right || left.length + right.length >= 8) return undefined
    return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]
  }
  const words = parseSide(text)
  return words && words.length === 8 ? words : undefined
}

const formatIpv6 = (words: readonly number[]): string => {
  let bestStart = -1
  let bestLength = 0
  for (let index = 0; index < 8;) {
    if (words[index] !== 0) {
      index += 1
      continue
    }
    let end = index
    while (end < 8 && words[end] === 0) end += 1
    if (end - index > bestLength) {
      bestStart = index
      bestLength = end - index
    }
    index = end
  }
  const hex = words.map((word) => word.toString(16))
  if (bestLength < 2) return hex.join(':')
  const left = hex.slice(0, bestStart).join(':')
  const right = hex.slice(bestStart + bestLength).join(':')
  return `${left}::${right}`
}

const parseIpLiteral = (
  text: string
): { kind: 'ipv4' | 'ipv6'; host: string; family: 4 | 6 } | undefined => {
  const v4 = parseIpv4(text)
  if (v4) return { kind: 'ipv4', host: v4.join('.'), family: 4 }
  const v6 = parseIpv6(text)
  if (v6) return { kind: 'ipv6', host: formatIpv6(v6), family: 6 }
  return undefined
}

/** ONLY IPv4-mapped ::ffff:0:0/96 and 6to4 2002::/16 are judged by an embedded IPv4. */
const embeddedIpv4 = (words: readonly number[]): number[] | undefined => {
  const last = [(words[6] >> 8) & 0xff, words[6] & 0xff, (words[7] >> 8) & 0xff, words[7] & 0xff]
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff
  )
    return last // ::ffff:0:0/96
  if (words[0] === 0x2002)
    return [(words[1] >> 8) & 0xff, words[1] & 0xff, (words[2] >> 8) & 0xff, words[2] & 0xff] // 6to4
  return undefined
}

const classifyIpv4 = (octets: readonly number[]): BrowserBlockedReason | undefined => {
  const [a, b, c, d] = octets
  if (a === 0) return 'unspecified'
  if (a === 127) return 'loopback'
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private'
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat'
  if (a === 169 && b === 254) return c === 169 && d === 254 ? 'metadata' : 'link-local'
  if (
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  )
    return 'reserved'
  if (a >= 224 && a <= 239) return 'multicast'
  if (a >= 240) return 'reserved'
  return undefined
}

const classifyIpv6 = (words: readonly number[]): BrowserBlockedReason | undefined => {
  const embedded = embeddedIpv4(words)
  if (embedded) return classifyIpv4(embedded)
  if (words.every((word) => word === 0)) return 'unspecified'
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0 &&
    words[6] === 0 &&
    words[7] === 1
  )
    return 'loopback'
  if ((words[0] & 0xfe00) === 0xfc00) return 'ula'
  if ((words[0] & 0xffc0) === 0xfe80) return 'link-local'
  if ((words[0] & 0xffc0) === 0xfec0) return 'private'
  if ((words[0] & 0xff00) === 0xff00) return 'multicast'
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) return 'reserved' // 100::/64
  if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 1) return 'reserved' // 64:ff9b:1::/48
  if (words[0] === 0x2001 && words[1] === 0) return 'reserved' // 2001::/32
  if (words[0] === 0x2001 && words[1] === 0x0db8) return 'reserved' // 2001:db8::/32
  if (words[0] === 0x2001 && words[1] === 0x0002 && words[2] === 0) return 'reserved' // 2001:2::/48
  if (words[0] === 0x2001 && ((words[1] & 0xfff0) === 0x0010 || (words[1] & 0xfff0) === 0x0020))
    return 'reserved' // ORCHID
  if (words[0] === 0x3fff && (words[1] & 0xf000) === 0) return 'reserved' // 3fff::/20
  if ((words[0] & 0xe000) !== 0x2000) return 'ipv6-scope'
  return undefined
}

/** Special-use class of a numeric address, or undefined when it is public unicast. */
export function classifyBrowserAddress(address: string): BrowserBlockedReason | undefined {
  if (typeof address !== 'string' || address.length === 0 || address.length > 1024)
    return 'malformed'
  if (CONTROL.test(address) || /\s/.test(address)) return 'malformed'
  let text = address
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  const v4 = parseIpv4(text)
  if (v4) return classifyIpv4(v4)
  const v6 = parseIpv6(text)
  if (v6) return classifyIpv6(v6)
  return 'malformed'
}

/** Lower-case, strip one trailing dot, IDNA-encode a host name or canonicalize an IP literal. */
export function normalizeBrowserHost(raw: string): BrowserHostNormalization {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024)
    return { ok: false, reason: 'malformed' }
  if (CONTROL.test(raw)) return { ok: false, reason: 'control-char' }
  if (/\s/.test(raw)) return { ok: false, reason: 'malformed' }
  if (raw.startsWith('[')) {
    if (!raw.endsWith(']') || raw.indexOf('[', 1) >= 0 || raw.lastIndexOf(']') !== raw.length - 1)
      return { ok: false, reason: 'malformed' }
    const v6 = parseIpv6(raw.slice(1, -1))
    return v6
      ? { ok: true, host: formatIpv6(v6), kind: 'ipv6' }
      : { ok: false, reason: 'malformed' }
  }
  if (raw.includes('[') || raw.includes(']')) return { ok: false, reason: 'malformed' }
  const literal = parseIpLiteral(raw)
  if (literal) return { ok: true, host: literal.host, kind: literal.kind }
  let text = raw.toLowerCase()
  if (text.endsWith('.')) text = text.slice(0, -1)
  if (!text) return { ok: false, reason: 'malformed' }
  // domainToASCII silently truncates at some ASCII characters (for example "a/b" -> "a"),
  // so the raw host is restricted to hostname characters before IDNA conversion.
  if (/[^a-z0-9._\-\u0080-\uffff]/.test(text)) return { ok: false, reason: 'malformed' }
  let ascii: string
  try {
    ascii = domainToASCII(text).toLowerCase()
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (!ascii || ascii.length > 253) return { ok: false, reason: 'malformed' }
  for (const label of ascii.split('.'))
    if (!label || label.length > 63 || !LABEL.test(label)) return { ok: false, reason: 'malformed' }
  const literalAfterIdna = parseIpLiteral(ascii)
  if (literalAfterIdna)
    return { ok: true, host: literalAfterIdna.host, kind: literalAfterIdna.kind }
  return { ok: true, host: ascii, kind: 'domain' }
}

type CompiledHostPattern = {
  host: string
  kind: BrowserHostKind
  wildcard: boolean
  port: number | undefined
  text: string
}

const invalidPattern = (): Error => new Error('Invalid browser network host pattern.')

const parsePatternPort = (text: string): number => {
  if (!/^[0-9]{1,5}$/.test(text)) throw invalidPattern()
  const port = Number(text)
  if (port < 1 || port > 65535) throw invalidPattern()
  return port
}

const parseHostPattern = (raw: unknown): CompiledHostPattern => {
  if (typeof raw !== 'string') throw invalidPattern()
  const text = raw.trim()
  if (!text || text.length > 300 || CONTROL.test(text) || /\s/.test(text)) throw invalidPattern()
  let hostPart = text
  let port: number | undefined
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end < 0) throw invalidPattern()
    hostPart = text.slice(0, end + 1)
    const rest = text.slice(end + 1)
    if (rest) {
      if (!rest.startsWith(':')) throw invalidPattern()
      port = parsePatternPort(rest.slice(1))
    }
  } else {
    const colons = text.split(':').length - 1
    if (colons === 1) {
      const index = text.indexOf(':')
      hostPart = text.slice(0, index)
      port = parsePatternPort(text.slice(index + 1))
    } else if (colons > 1) {
      throw invalidPattern() // IPv6 patterns require brackets
    }
  }
  const wildcard = hostPart.startsWith('*.')
  if (wildcard) hostPart = hostPart.slice(2)
  if (hostPart.includes('*')) throw invalidPattern()
  const normalized = normalizeBrowserHost(hostPart)
  if (!normalized.ok) throw invalidPattern()
  if (wildcard && normalized.kind !== 'domain') throw invalidPattern()
  const written =
    (wildcard
      ? `*.${normalized.host}`
      : normalized.kind === 'ipv6'
        ? `[${normalized.host}]`
        : normalized.host) + (port === undefined ? '' : `:${port}`)
  return { host: normalized.host, kind: normalized.kind, wildcard, port, text: written }
}

const patternMatches = (
  pattern: CompiledHostPattern,
  host: string,
  kind: BrowserHostKind,
  port: number
): boolean => {
  if (pattern.port !== undefined && pattern.port !== port) return false
  if (pattern.wildcard) return kind === 'domain' && host.endsWith(`.${pattern.host}`)
  return host === pattern.host
}

const validPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535

export type BrowserNetworkPolicyOptions = Readonly<{
  /** Empty = any public host; entries: host, *.suffix, host:port, [v6]:port. */
  allowHosts?: readonly string[]
  blockHosts?: readonly string[]
}>

export type BrowserNetworkPolicy = {
  readonly allowHosts: readonly string[]
  readonly blockHosts: readonly string[]
  checkHost(host: string, port: number): BrowserBlockedReason | undefined
  checkAddress(address: string, port?: number): BrowserBlockedReason | undefined
  checkTarget(host: string, port: number): BrowserBlockedReason | undefined
}

const hostListReason = (
  allow: readonly CompiledHostPattern[],
  block: readonly CompiledHostPattern[],
  host: string,
  kind: BrowserHostKind,
  port: number
): BrowserBlockedReason | undefined => {
  if (block.some((pattern) => patternMatches(pattern, host, kind, port))) return 'blocked-host'
  if (allow.length > 0 && !allow.some((pattern) => patternMatches(pattern, host, kind, port)))
    return 'host-not-allowed'
  return undefined
}

/**
 * Main-only strict browser network policy. Model/renderer settings cannot toggle address classes:
 * unknown option names (for example allowPrivate/allowLoopback) are rejected.
 */
export function createBrowserNetworkPolicy(
  options: BrowserNetworkPolicyOptions = {}
): BrowserNetworkPolicy {
  if (!options || typeof options !== 'object')
    throw new Error('Invalid browser network policy options.')
  const keys = new Set(['allowHosts', 'blockHosts'])
  for (const key of Object.keys(options))
    if (!keys.has(key)) throw new Error(`Unsupported browser network policy option: ${key}`)
  const parseList = (value: unknown): CompiledHostPattern[] => {
    if (value === undefined) return []
    if (!Array.isArray(value)) throw new Error('Invalid browser network policy host list.')
    return value.map(parseHostPattern)
  }
  const allow = parseList(options.allowHosts)
  const block = parseList(options.blockHosts)

  const checkHost = (host: string, port: number): BrowserBlockedReason | undefined => {
    if (!validPort(port)) return 'port'
    const normalized = normalizeBrowserHost(host)
    if (!normalized.ok) return normalized.reason
    return hostListReason(allow, block, normalized.host, normalized.kind, port)
  }

  const checkAddress = (address: string, port?: number): BrowserBlockedReason | undefined => {
    if (typeof address !== 'string' || !address || address.length > 1024) return 'malformed'
    if (CONTROL.test(address) || /\s/.test(address)) return 'malformed'
    let text = address
    if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
    const literal = parseIpLiteral(text)
    if (!literal) return 'malformed'
    if (port !== undefined && !validPort(port)) return 'port'
    for (const pattern of block) {
      if (pattern.wildcard || pattern.kind !== literal.kind || pattern.host !== literal.host)
        continue
      if (pattern.port !== undefined && (port === undefined || pattern.port !== port)) continue
      return 'blocked-host'
    }
    return literal.kind === 'ipv4'
      ? classifyIpv4(parseIpv4(literal.host)!)
      : classifyIpv6(parseIpv6(literal.host)!)
  }

  const checkTarget = (host: string, port: number): BrowserBlockedReason | undefined => {
    if (!validPort(port)) return 'port'
    const normalized = normalizeBrowserHost(host)
    if (!normalized.ok) return normalized.reason
    if (normalized.kind !== 'domain') {
      const reason = checkAddress(normalized.host, port)
      if (reason) return reason
    }
    return hostListReason(allow, block, normalized.host, normalized.kind, port)
  }

  return {
    allowHosts: Object.freeze(allow.map((pattern) => pattern.text)),
    blockHosts: Object.freeze(block.map((pattern) => pattern.text)),
    checkHost,
    checkAddress,
    checkTarget
  }
}

export type BrowserHttpTarget =
  | {
      ok: true
      host: string
      hostKind: BrowserHostKind
      port: number
      hostHeader: string
      path: string
    }
  | { ok: false; reason: BrowserBlockedReason; host: string }

/** Parse and judge an absolute-form `http://` proxy request target (https requires CONNECT). */
export function checkBrowserHttpTarget(
  policy: BrowserNetworkPolicy,
  rawUrl: string
): BrowserHttpTarget {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH)
    return { ok: false, reason: 'malformed', host: '' }
  if (CONTROL.test(rawUrl)) return { ok: false, reason: 'control-char', host: '' }
  if (/\s/.test(rawUrl)) return { ok: false, reason: 'malformed', host: '' }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(rawUrl)) return { ok: false, reason: 'malformed', host: '' }
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { ok: false, reason: 'malformed', host: '' }
  }
  const hostGuess = normalizeBrowserHost(url.hostname)
  const hostForEvent = hostGuess.ok ? hostGuess.host : ''
  if (url.protocol.toLowerCase() !== 'http:')
    return { ok: false, reason: 'scheme', host: hostForEvent }
  if (url.username !== '' || url.password !== '' || /^http:\/\/[^/?#]*@/i.test(rawUrl))
    return { ok: false, reason: 'credentials', host: hostForEvent }
  if (url.port === '0') return { ok: false, reason: 'port', host: hostForEvent }
  const port = url.port === '' ? 80 : Number(url.port)
  if (!validPort(port)) return { ok: false, reason: 'port', host: hostForEvent }
  const normalized = normalizeBrowserHost(url.hostname)
  if (!normalized.ok) return { ok: false, reason: normalized.reason, host: hostForEvent }
  if (policy !== null) {
    const hostPolicy = policy.checkTarget(normalized.host, port)
    if (hostPolicy) return { ok: false, reason: hostPolicy, host: normalized.host }
  }
  const hostHeader =
    (normalized.kind === 'ipv6' ? `[${normalized.host}]` : normalized.host) +
    (port === 80 ? '' : `:${port}`)
  return {
    ok: true,
    host: normalized.host,
    hostKind: normalized.kind,
    port,
    hostHeader,
    path: `${url.pathname || '/'}${url.search}`
  }
}

export type BrowserConnectTarget =
  | { ok: true; host: string; hostKind: BrowserHostKind; port: number }
  | { ok: false; reason: BrowserBlockedReason; host: string }

/** Parse and judge a CONNECT authority (`host:port` or `[v6]:port`; no userinfo/path/query). */
export function checkBrowserConnectAuthority(
  policy: BrowserNetworkPolicy | null,
  authority: string
): BrowserConnectTarget {
  if (typeof authority !== 'string' || authority.length === 0 || authority.length > 2048)
    return { ok: false, reason: 'malformed', host: '' }
  if (CONTROL.test(authority)) return { ok: false, reason: 'control-char', host: '' }
  if (/\s/.test(authority)) return { ok: false, reason: 'malformed', host: '' }
  if (authority.includes('@')) return { ok: false, reason: 'credentials', host: '' }
  if (authority.includes('/') || authority.includes('?') || authority.includes('#'))
    return { ok: false, reason: 'malformed', host: '' }
  let hostPart: string
  let portPart: string
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']')
    if (end < 0) return { ok: false, reason: 'malformed', host: '' }
    hostPart = authority.slice(0, end + 1)
    const rest = authority.slice(end + 1)
    if (!rest.startsWith(':')) return { ok: false, reason: 'malformed', host: '' }
    portPart = rest.slice(1)
  } else {
    const colon = authority.indexOf(':')
    if (colon < 0 || authority.indexOf(':', colon + 1) >= 0)
      return { ok: false, reason: 'malformed', host: '' }
    hostPart = authority.slice(0, colon)
    portPart = authority.slice(colon + 1)
  }
  if (!/^[0-9]{1,5}$/.test(portPart)) return { ok: false, reason: 'port', host: '' }
  const port = Number(portPart)
  if (!validPort(port)) return { ok: false, reason: 'port', host: '' }
  const normalized = normalizeBrowserHost(hostPart)
  if (!normalized.ok) return { ok: false, reason: normalized.reason, host: '' }
  if (policy !== null) {
    const hostPolicy = policy.checkTarget(normalized.host, port)
    if (hostPolicy) return { ok: false, reason: hostPolicy, host: normalized.host }
  }
  return { ok: true, host: normalized.host, hostKind: normalized.kind, port }
}

export type BrowserNetworkAddress = Readonly<{ address: string; family: 4 | 6 }>

export type JudgeFailure = Readonly<{ code: string; reason: string; status: number }>
export type BrowserJudgeDecision =
  { allowed: true } | { allowed: false; code: string; reason: string }
export type BrowserJudgeHostInput = Readonly<{
  host: string
  port: number
  method: string
  kind: 'connect'
  authority?: string
}>
export type BrowserJudgeUrlInput = Readonly<{ url: string; method: string }>
export type BrowserConnection = Readonly<{
  id: string
  host: string
  port: number
  method: string
  kind: 'connect' | 'http' | 'upgrade'
  address: string | null
  established: boolean
}>
export type BrowserNetworkProxyEvent =
  | {
      kind: 'registered'
      id: string
      host: string
      port: number
      method: string
      connectionKind: 'connect' | 'http' | 'upgrade'
      target: string
    }
  | { kind: 'pinned'; id: string; address: string }
  | {
      kind: 'decision'
      id?: string
      host: string
      port: number
      method: string
      target: string
      address: string | null
      phase:
        | 'request'
        | 'host'
        | 'resolve'
        | 'address'
        | 'dial'
        | 'upstream'
        | 'rejudge'
        | 'early'
        | 'cut'
      allowed: boolean
      code: string
      text?: string
      recorded: boolean
    }
  | { kind: 'closed'; id: string }
export type BrowserDenialDescription = Readonly<{ status: number; code: string; text: string }>
export type BrowserFailureKind =
  'head-too-large' | 'resolve-failed' | 'connect-failed' | 'upstream-head-too-large'
export type BrowserFailureInfo = Readonly<{ host: string; port: number; address: string | null }>
export type BrowserFailureDescription = Readonly<{ status: number; code: string; text: string }>
export type BrowserNetworkProxyOptions = Readonly<{
  describeDenial?: (
    reason: BrowserBlockedReason,
    ctx: { host: string; port: number; address: string | null; target: string }
  ) => BrowserDenialDescription
  describeFailure?: (
    kind: BrowserFailureKind,
    info: BrowserFailureInfo
  ) => BrowserFailureDescription
  event?: (event: BrowserNetworkProxyEvent) => void
  judgeHost?: (input: BrowserJudgeHostInput) => unknown
  judgeUrl?: (input: BrowserJudgeUrlInput) => unknown
  judgeAddress?: (address: string, port: number) => unknown
  /** Main-only policy (or a provider re-read for every request, checkpoint and re-check). */
  policy?: BrowserNetworkPolicy | (() => BrowserNetworkPolicy)
  /** Main-only test seam; production default resolves real DNS (all answers, once per admission). */
  resolve?: (hostname: string) => Promise<readonly BrowserNetworkAddress[]>
  /** Main-only test seam; production default dials only the numeric approved address. */
  dial?: (address: string, family: 4 | 6, port: number) => Socket
  /** Main-only test seam for the 2 s re-check; production default is setInterval. */
  recheck?: (fn: () => void, intervalMs: number) => () => void
  headerTimeoutMs?: number
  connectTimeoutMs?: number
  recheckIntervalMs?: number
  maxConnections?: number
  maxHeaderBytes?: number
  idleTimeoutMs?: number
}>

export type BrowserBlockedEvent = Readonly<{
  host: string
  reason: BrowserBlockedReason
}>

export type BrowserNetworkProxy = {
  readonly port: number
  readonly url: string
  drainBlockedRequests(): BrowserBlockedEvent[]
  connections(): readonly BrowserConnection[]
  cut(ids?: readonly string[]): Promise<void>
  recheck(): void
  close(): Promise<void>
}

type AdmissionKind = 'connect' | 'http' | 'upgrade'
/**
 * One pending or established proxy operation. Registered synchronously at admission (before DNS)
 * and owned by its client socket: re-check can revoke it, the client close cancels it, and every
 * later step (dial attempt, handoff) checks `revoked`/`cancelled`/deadline first.
 */
type Admission = {
  id: string
  kind: AdmissionKind
  method: string
  host: string
  hostKind: BrowserHostKind
  port: number
  target: string
  client: Socket
  controller: AbortController
  sockets: Set<Socket>
  /** Approved numeric candidates/pins; populated once resolved (single-element for IP literals). */
  addresses: string[]
  revoked: BrowserBlockedReason | undefined
  cancelled: boolean
  settled: boolean
  /** True once the operation was handed off (200/101 written or upstream request started). */
  established: boolean
  /** Absolute deadline computed at admission: bounds DNS resolution AND numeric connect. */
  deadline: number
  pinnedAddress: string | null
}

type Checkpoint =
  | { state: 'ok' }
  | { state: 'aborted' }
  | { state: 'denied'; reason: BrowserBlockedReason; address: string | null }

type ResolveOutcome = readonly BrowserNetworkAddress[] | 'aborted' | 'failed' | 'timeout' | 'busy'

type ConnectOutcome =
  | { ok: true; socket: Socket }
  | { ok: false; kind: 'aborted' }
  | { ok: false; kind: 'upstream'; phase?: 'resolve' | 'upstream'; address?: string | null }
  | {
      ok: false
      kind: 'denied'
      reason: BrowserBlockedReason | 'external-policy'
      kt?: JudgeFailure
      address?: string | null
    }

const captureLimit = (
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string
): number => {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error(`Invalid browser network proxy option: ${name}`)
  return value
}

const defaultResolve = async (hostname: string): Promise<readonly BrowserNetworkAddress[]> => {
  const answers = await lookup(hostname, { all: true, verbatim: true })
  return answers.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? (6 as const) : (4 as const)
  }))
}

const defaultDial = (address: string, family: 4 | 6, port: number): Socket =>
  netConnect({ host: address, port, family })

const connectionTokens = (value: string | string[] | undefined): Set<string> =>
  new Set(
    (Array.isArray(value) ? value.join(',') : (value ?? ''))
      .split(',')
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean)
  )

const rawHeaderValues = (req: IncomingMessage, name: string): string[] => {
  const values: string[] = []
  for (let index = 0; index < req.rawHeaders.length; index += 2)
    if (req.rawHeaders[index].toLowerCase() === name) values.push(req.rawHeaders[index + 1])
  return values
}

const requestFramingReason = (req: IncomingMessage): BrowserBlockedReason | undefined => {
  const lengths = rawHeaderValues(req, 'content-length')
  if (lengths.length > 1) return 'framing'
  if (lengths.length === 1 && !/^[0-9]{1,12}$/.test(lengths[0].trim())) return 'framing'
  const encodings = rawHeaderValues(req, 'transfer-encoding')
  if (encodings.length > 1) return 'framing'
  if (encodings.length === 1 && encodings[0].trim().toLowerCase() !== 'chunked') return 'framing'
  if (lengths.length > 0 && encodings.length > 0) return 'framing'
  if (encodings.length > 0 && req.httpVersion === '1.0') return 'framing'
  return undefined
}

const hostHeaderMatches = (
  rawHostHeader: string,
  target: { host: string; hostKind: BrowserHostKind; port: number }
): boolean => {
  const value = rawHostHeader.trim()
  if (!value || value.length > 1024 || CONTROL.test(value) || /\s/.test(value)) return false
  let hostPart = value
  let portPart = ''
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end < 0) return false
    hostPart = value.slice(0, end + 1)
    const rest = value.slice(end + 1)
    if (rest) {
      if (!rest.startsWith(':')) return false
      portPart = rest.slice(1)
    }
  } else if (value.includes(':')) {
    const colon = value.indexOf(':')
    if (value.indexOf(':', colon + 1) >= 0) return false
    hostPart = value.slice(0, colon)
    portPart = value.slice(colon + 1)
  }
  if (portPart && !/^[0-9]{1,5}$/.test(portPart)) return false
  const port = portPart ? Number(portPart) : 80
  if (port !== target.port) return false
  const normalized = normalizeBrowserHost(hostPart)
  return normalized.ok && normalized.host === target.host
}

/**
 * Start the main-owned loopback filtering forward proxy on 127.0.0.1 with an ephemeral port.
 * `resolve`/`dial` are main-only dependency seams (never fed from renderer or model input).
 */
export async function startBrowserNetworkProxy(
  options: BrowserNetworkProxyOptions = {}
): Promise<BrowserNetworkProxy> {
  if (!options || typeof options !== 'object')
    throw new Error('Invalid browser network proxy options.')
  const policyOption = options.policy ?? createBrowserNetworkPolicy()
  const currentPolicy = typeof policyOption === 'function' ? policyOption : () => policyOption
  // A policy provider that throws denies (fail closed) instead of leaking an unhandled error.
  const readPolicy = (): BrowserNetworkPolicy | undefined => {
    try {
      return currentPolicy()
    } catch {
      return undefined
    }
  }
  const closeController = new AbortController()
  const httpTargetHostPort = (raw: string): { host: string; port: number } => {
    try {
      const u = new URL(raw)
      return { host: sanitizeHost(u.hostname), port: u.port === '' ? 80 : Number(u.port) }
    } catch {
      return { host: '', port: 0 }
    }
  }
  type JudgeVerdict =
    { kind: 'ok' } | ({ kind: 'denied' } & JudgeFailure) | { kind: 'aborted' } | { kind: 'timeout' }
  const CLIENT_ERROR_CODES = new Set(['malformed', 'credentials', 'control_char'])
  const sanitizeJudgeText = (text: string): string =>
    Array.from(text)
      .filter((ch) => {
        const c = ch.codePointAt(0)!
        return !(c <= 8 || (c >= 10 && c <= 31) || c === 127)
      })
      .join('')
  const normalizeJudge = (raw: unknown): JudgeVerdict => {
    if (raw === undefined || raw === null) return { kind: 'ok' }
    if (typeof raw === 'object') {
      if ('allowed' in raw && raw.allowed === true) return { kind: 'ok' }
      if (
        'allowed' in raw &&
        raw.allowed === false &&
        'code' in raw &&
        typeof raw.code === 'string' &&
        'reason' in raw &&
        typeof raw.reason === 'string'
      )
        return {
          kind: 'denied',
          code: raw.code,
          reason: sanitizeJudgeText(raw.reason),
          status: CLIENT_ERROR_CODES.has(raw.code) ? 400 : 403
        }
    }
    return {
      kind: 'denied',
      code: 'policy-error',
      reason: 'the external network check failed: policy error',
      status: 403
    }
  }
  const runJudge = async (
    deadline: number,
    signal: AbortSignal | undefined,
    call: () => unknown
  ): Promise<JudgeVerdict> => {
    if (closed || signal?.aborted) return { kind: 'aborted' }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { kind: 'timeout' }
    return await new Promise<JudgeVerdict>((resolveVerdict) => {
      let done = false
      const finish = (v: JudgeVerdict) => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolveVerdict(v)
      }
      const onAbort = () => finish({ kind: 'aborted' })
      const timer = setTimeout(() => finish({ kind: 'timeout' }), remaining)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      Promise.resolve()
        .then(call)
        .then(
          (raw) => finish(normalizeJudge(raw)),
          () =>
            finish({
              kind: 'denied',
              code: 'policy-error',
              reason: 'the external network check failed: policy error',
              status: 403
            })
        )
    })
  }
  const hookAbort = (socket: Socket) => {
    const controller = new AbortController()
    const onCancel = () => controller.abort()
    socket.once('close', onCancel)
    socket.once('end', onCancel)
    closeController.signal.addEventListener('abort', onCancel, { once: true })
    return {
      signal: controller.signal,
      dispose: () => {
        socket.removeListener('close', onCancel)
        socket.removeListener('end', onCancel)
        closeController.signal.removeEventListener('abort', onCancel)
      }
    }
  }
  const closingErrorSockets = new WeakSet<Socket>()
  const markClosingError = (socket: Socket): void => {
    if (!socket.destroyed) closingErrorSockets.add(socket)
  }
  const sendKtHttpReject = (res: ServerResponse, failure: JudgeFailure) => {
    if (res.headersSent || res.destroyed) return
    const prefix = failure.status === 403 ? 'Blocked by the browser network policy: ' : ''
    const body = prefix + sanitizeJudgeText(failure.reason) + '\n'
    const target = res.socket
    if (target) {
      markClosingError(target)
      res.once('finish', () => closeAfterFlush(target))
    }
    res.writeHead(failure.status, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      connection: 'close',
      'cache-control': 'no-store',
      'x-kt-browser-blocked': failure.code
    })
    res.end(body)
  }
  const writeKtRawReject = (socket: Socket, failure: JudgeFailure) => {
    markClosingError(socket)
    const prefix = failure.status === 403 ? 'Blocked by the browser network policy: ' : ''
    const body = prefix + sanitizeJudgeText(failure.reason) + '\n'
    const payload =
      'HTTP/1.1 ' +
      failure.status +
      ' ' +
      (STATUS_TEXT[failure.status] ?? 'Error') +
      '\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      'Content-Length: ' +
      Buffer.byteLength(body) +
      '\r\n' +
      'Connection: close\r\n' +
      'X-KT-Browser-Blocked: ' +
      failure.code +
      '\r\n\r\n' +
      body
    closeAfterFlush(socket, payload)
  }
  const authorityHostPort = (raw: string): { host: string; port: number } => {
    try {
      const u = new URL('http://' + raw)
      return { host: sanitizeHost(u.hostname), port: u.port === '' ? 443 : Number(u.port) }
    } catch {
      return { host: '', port: 0 }
    }
  }
  const describeFailureFor = (
    kind: BrowserFailureKind,
    host: string,
    port: number,
    address: string | null
  ): BrowserFailureDescription | null => {
    const cb = options.describeFailure
    if (!cb) return null
    const expected = kind === 'head-too-large' ? 431 : 502
    try {
      const r = cb(kind, { host, port, address })
      if (
        r !== null &&
        typeof r === 'object' &&
        'status' in r &&
        r.status === expected &&
        typeof r.code === 'string' &&
        /^[A-Za-z0-9_-]+$/.test(r.code) &&
        r.code.length > 0 &&
        r.code.length <= 128 &&
        typeof r.text === 'string'
      )
        return { status: r.status, code: r.code, text: sanitizeJudgeText(r.text) }
    } catch {
      /* fallback */
    }
    return null
  }
  const describeB1Denial = (
    reason: BrowserBlockedReason,
    host: string,
    port: number,
    address: string | null,
    target: string
  ): JudgeFailure | null => {
    const cb = options.describeDenial
    if (!cb) return null
    const fallback = {
      status: 403,
      code: 'external',
      reason: 'the external network check failed: policy error'
    }
    try {
      const r = cb(reason, { host, port, address, target })
      if (
        r !== null &&
        typeof r === 'object' &&
        'status' in r &&
        typeof r.status === 'number' &&
        Number.isInteger(r.status) &&
        r.status >= 100 &&
        r.status <= 599 &&
        'code' in r &&
        typeof r.code === 'string' &&
        r.code.length > 0 &&
        'text' in r &&
        typeof r.text === 'string'
      )
        return { status: r.status, code: r.code, reason: sanitizeJudgeText(r.text) }
    } catch {
      return fallback
    }
    return fallback
  }
  const replyB1Http = (
    res: ServerResponse,
    reason: BrowserBlockedReason,
    host: string,
    port: number,
    address: string | null,
    target: string
  ): boolean => {
    const d = describeB1Denial(reason, host, port, address, target)
    if (!d) return false
    sendKtHttpReject(res, d)
    return true
  }
  const replyB1Raw = (
    socket: Socket,
    reason: BrowserBlockedReason,
    host: string,
    port: number,
    address: string | null,
    target: string
  ): boolean => {
    const d = describeB1Denial(reason, host, port, address, target)
    if (!d) return false
    writeKtRawReject(socket, d)
    return true
  }
  const resolve = options.resolve ?? defaultResolve
  const dial = options.dial ?? defaultDial
  const headerTimeoutMs = captureLimit(
    options.headerTimeoutMs,
    5_000,
    1,
    MAX_HEADER_TIMEOUT_MS,
    'headerTimeoutMs'
  )
  const connectTimeoutMs = captureLimit(
    options.connectTimeoutMs,
    10_000,
    1,
    MAX_CONNECT_TIMEOUT_MS,
    'connectTimeoutMs'
  )
  const recheckIntervalMs = captureLimit(
    options.recheckIntervalMs,
    2_000,
    10,
    MAX_RECHECK_INTERVAL_MS,
    'recheckIntervalMs'
  )
  const maxConnections = captureLimit(
    options.maxConnections,
    MAX_CONNECTIONS,
    1,
    256,
    'maxConnections'
  )
  const maxHeaderBytes = captureLimit(
    options.maxHeaderBytes,
    MAX_HEADER_BYTES,
    1024,
    64 * 1024,
    'maxHeaderBytes'
  )

  const blocked: BrowserBlockedEvent[] = []
  const admissions = new Set<Admission>()
  // Proxy-instance capacity for underlying OS-style lookups that cannot be cancelled. A slot is
  // reserved before calling resolve() and released only when the underlying promise settles.
  let outstandingResolves = 0
  const clients = new Set<Socket>()
  const claimed = new WeakSet<Socket>()
  const headerTimers = new WeakMap<Socket, NodeJS.Timeout>()
  let closed = false
  let closing: Promise<void> | undefined
  const idleTimers = new Map<Admission, NodeJS.Timeout>()
  const clearIdleWatch = (admission: Admission) => {
    const timer = idleTimers.get(admission)
    if (timer) {
      clearTimeout(timer)
      idleTimers.delete(admission)
    }
  }
  type IdleDataEmitter = {
    on: (event: 'data', listener: () => void) => unknown
    removeListener: (event: 'data', listener: () => void) => unknown
  }
  const startIdleWatch = (
    admission: Admission,
    a: Socket,
    b: Socket,
    dataA: IdleDataEmitter = a,
    dataB: IdleDataEmitter = b
  ) => {
    const idleMs = options.idleTimeoutMs
    if (
      idleMs === undefined ||
      !Number.isFinite(idleMs) ||
      idleMs <= 0 ||
      idleTimers.has(admission)
    )
      return
    const onData = () => reset()
    let closedSockets = 0
    const stop = () => {
      clearIdleWatch(admission)
      dataA.removeListener('data', onData)
      dataB.removeListener('data', onData)
    }
    const onClose = () => {
      closedSockets += 1
      if (closedSockets >= 2) stop()
    }
    const reset = () => {
      clearIdleWatch(admission)
      const timer = setTimeout(() => {
        idleTimers.delete(admission)
        removeAdmission(admission)
        if (!a.destroyed) a.destroy()
        if (!b.destroyed) b.destroy()
      }, idleMs)
      timer.unref?.()
      idleTimers.set(admission, timer)
    }
    dataA.on('data', onData)
    dataB.on('data', onData)
    a.once('close', onClose)
    b.once('close', onClose)
    reset()
  }
  let nextConnectionId = 0
  const emit = (event: BrowserNetworkProxyEvent) => {
    try {
      options.event?.(event)
    } catch {
      /* observer failures must not affect proxy behavior */
    }
  }
  const emitDecision = (
    admission: Admission | undefined,
    fields: Omit<
      Extract<BrowserNetworkProxyEvent, { kind: 'decision' }>,
      'kind' | 'id' | 'host' | 'port' | 'method' | 'target'
    >
  ) => {
    if (!admission) return
    emit({
      kind: 'decision',
      id: admission.id,
      host: sanitizeHost(admission.host),
      port: admission.port,
      method: admission.method,
      target: admission.target,
      ...fields
    })
  }

  const sanitizeHost = (host: string) =>
    host
      .replace(/[^\x21-\x7e]/g, '?')
      .replace(/@/g, '?')
      .slice(0, 255)
  const recordBlocked = (host: string, reason: BrowserBlockedReason) => {
    if (blocked.length >= MAX_BLOCKED_EVENTS) blocked.shift()
    blocked.push({ host: sanitizeHost(host), reason })
  }
  const disarmHeaderTimer = (socket: Socket) => {
    const timer = headerTimers.get(socket)
    if (timer) {
      clearTimeout(timer)
      headerTimers.delete(socket)
    }
  }
  const claimSocket = (socket: Socket): boolean => {
    if (claimed.has(socket)) return false
    claimed.add(socket)
    disarmHeaderTimer(socket)
    return true
  }
  /** Flush bounded error bytes, then destroy; never leave a half-open client holding the slot. */
  const closeAfterFlush = (socket: Socket, payload?: string, graceMs = FLUSH_GRACE_MS) => {
    if (socket.destroyed) return
    let completed = false
    const done = () => {
      if (completed) return
      completed = true
      clearTimeout(timer)
      socket.removeListener('finish', done)
      socket.removeListener('error', done)
      socket.removeListener('close', done)
      if (!socket.destroyed) socket.destroy()
    }
    const timer = setTimeout(done, graceMs)
    timer.unref?.()
    socket.once('finish', done)
    socket.once('error', done)
    socket.once('close', done)
    try {
      if (payload !== undefined && socket.writable) socket.end(payload)
      else socket.end()
    } catch {
      done()
    }
  }
  const rawErrorPayload = (status: number, body: string) =>
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n${body}`
  const writeRawError = (socket: Socket, status: number, body: string) => {
    markClosingError(socket)
    return closeAfterFlush(socket, rawErrorPayload(status, body))
  }
  /** For origin response bodies: destroy only after the socket's own writes flush (no timer). */
  const destroyAfterFlush = (socket: Socket) => {
    if (socket.destroyed) return
    let done = false
    const finish = () => {
      if (done) return
      done = true
      socket.removeListener('finish', finish)
      socket.removeListener('error', finish)
      socket.removeListener('close', finish)
      if (!socket.destroyed) socket.destroy()
    }
    if (socket.writableFinished) {
      finish()
      return
    }
    socket.once('finish', finish)
    socket.once('error', finish)
    socket.once('close', finish)
    if (socket.writable && !socket.writableEnded) socket.end()
  }
  const sendHttpError = (res: ServerResponse, status: number, body: string) => {
    if (res.headersSent || res.destroyed) return
    const target = res.socket
    if (target) {
      markClosingError(target)
      res.once('finish', () => closeAfterFlush(target))
    }
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      connection: 'close',
      'cache-control': 'no-store'
    })
    res.end(body)
  }
  const removeAdmission = (admission: Admission) => {
    admission.settled = true
    clearIdleWatch(admission)
    if (admissions.delete(admission)) emit({ kind: 'closed', id: admission.id })
  }
  /** Policy re-check revocation: recorded once, irreversible, destroys every owned socket. */
  const revokeAdmission = (admission: Admission, reason: BrowserBlockedReason) => {
    if (admission.revoked) return
    admission.revoked = reason
    recordBlocked(admission.host, reason)
    emitDecision(admission, {
      address: admission.pinnedAddress,
      phase: 'rejudge',
      allowed: false,
      code: reason,
      recorded: true
    })
    admission.controller.abort()
    for (const socket of [...admission.sockets]) socket.destroy()
    removeAdmission(admission)
  }
  /** Client close / cancellation: aborts pending work without a policy event. */
  const cancelAdmission = (admission: Admission) => {
    if (admission.cancelled) return
    admission.cancelled = true
    admission.controller.abort()
    for (const socket of [...admission.sockets]) if (socket !== admission.client) socket.destroy()
    removeAdmission(admission)
  }
  const cutAdmission = (admission: Admission): boolean => {
    if (admission.settled || admission.cancelled || admission.revoked) return false
    admission.cancelled = true
    admission.controller.abort()
    emitDecision(admission, {
      address: admission.pinnedAddress,
      phase: 'cut',
      allowed: false,
      code: 'cut',
      recorded: false
    })
    for (const socket of [...admission.sockets]) socket.destroy()
    if (!admission.client.destroyed) admission.client.destroy()
    removeAdmission(admission)
    return true
  }
  const isAborted = (admission: Admission): boolean =>
    closed ||
    admission.cancelled ||
    admission.revoked !== undefined ||
    admission.client.destroyed ||
    admission.controller.signal.aborted
  const rejudge = () => {
    if (closed) return
    const policy = readPolicy()
    if (!policy) {
      for (const admission of [...admissions]) revokeAdmission(admission, 'policy-error')
      return
    }
    for (const admission of [...admissions]) {
      if (admission.revoked || admission.settled) continue
      let reason: BrowserBlockedReason | undefined
      try {
        reason = policy.checkTarget(admission.host, admission.port)
        if (!reason)
          for (const address of admission.addresses) {
            reason = policy.checkAddress(address, admission.port)
            if (reason) break
          }
      } catch {
        reason = 'policy-error'
      }
      if (reason) revokeAdmission(admission, reason)
    }
  }
  const createAdmission = (
    kind: AdmissionKind,
    host: string,
    hostKind: BrowserHostKind,
    port: number,
    clientSocket: Socket,
    deadline?: number,
    method?: string,
    target = ''
  ): Admission | undefined => {
    if (closed || clientSocket.destroyed || admissions.size >= maxConnections) return undefined
    const admission: Admission = {
      id: `conn-${++nextConnectionId}`,
      kind,
      method: method ?? (kind === 'connect' ? 'CONNECT' : ''),
      host,
      hostKind,
      port,
      target,
      client: clientSocket,
      controller: new AbortController(),
      sockets: new Set([clientSocket]),
      addresses: [],
      revoked: undefined,
      cancelled: false,
      settled: false,
      established: false,
      deadline: deadline ?? Date.now() + connectTimeoutMs,
      pinnedAddress: null
    }
    admissions.add(admission)
    emit({
      kind: 'registered',
      id: admission.id,
      host: sanitizeHost(admission.host),
      port: admission.port,
      method: admission.method,
      connectionKind: admission.kind,
      target: admission.target
    })
    clientSocket.once('close', () => cancelAdmission(admission))
    // CONNECT/Upgrade sockets are paused by Node after their headers; a client FIN then surfaces
    // only as 'end'. While the admission is still pending that is a cancellation (no late dial).
    clientSocket.once('end', () => {
      if (admission.established) return
      cancelAdmission(admission)
      if (!clientSocket.destroyed) clientSocket.destroy()
    })
    return admission
  }
  /**
   * Re-read the current policy before/after each async step: host patterns (checkTarget) and every
   * pinned/candidate address (checkAddress). Throwing methods fail closed as `policy-error`.
   */
  const checkpoint = (admission: Admission): Checkpoint => {
    if (isAborted(admission)) return { state: 'aborted' }
    const policy = readPolicy()
    if (!policy) return { state: 'denied', reason: 'policy-error', address: null }
    try {
      const hostReason = policy.checkTarget(admission.host, admission.port)
      if (hostReason) return { state: 'denied', reason: hostReason, address: null }
      for (const address of admission.addresses) {
        const addressReason = policy.checkAddress(address, admission.port)
        if (addressReason) return { state: 'denied', reason: addressReason, address }
      }
    } catch {
      return { state: 'denied', reason: 'policy-error', address: null }
    }
    return { state: 'ok' }
  }
  /** DNS resolution raced against the admission deadline/abort; late settlement is swallowed. */
  const resolveWithin = (admission: Admission, host: string): Promise<ResolveOutcome> =>
    new Promise((resolveOutcome) => {
      if (closed || isAborted(admission)) {
        resolveOutcome('aborted')
        return
      }
      const remaining = admission.deadline - Date.now()
      if (remaining <= 0) {
        resolveOutcome('timeout')
        return
      }
      if (outstandingResolves >= maxConnections) {
        resolveOutcome('busy')
        return
      }
      let done = false
      let released = false
      const releaseResolve = () => {
        if (released) return
        released = true
        outstandingResolves -= 1
      }
      const finish = (outcome: ResolveOutcome) => {
        if (done) return
        done = true
        clearTimeout(timer)
        admission.controller.signal.removeEventListener('abort', onAbort)
        resolveOutcome(outcome)
      }
      const onAbort = () => finish('aborted')
      const timer = setTimeout(() => finish('timeout'), remaining)
      timer.unref?.()
      admission.controller.signal.addEventListener('abort', onAbort, { once: true })
      // Reserve before starting the lookup. The OS lookup cannot be cancelled, so the slot is
      // released only when the underlying promise truly settles (never on cancel/timeout/close).
      outstandingResolves += 1
      let pending: Promise<readonly BrowserNetworkAddress[]>
      try {
        pending = Promise.resolve(resolve(host))
      } catch {
        releaseResolve()
        finish('failed')
        return
      }
      pending.then(
        (answers) => {
          releaseResolve()
          finish(Array.isArray(answers) ? answers : [])
        },
        () => {
          releaseResolve()
          finish('failed')
        }
      )
    })
  const openSocket = (
    admission: Admission,
    address: string,
    family: 4 | 6,
    port: number,
    timeoutMs: number
  ): Promise<Socket | undefined> =>
    new Promise((resolveSocket) => {
      if (isAborted(admission)) {
        resolveSocket(undefined)
        return
      }
      let socket: Socket
      try {
        socket = dial(address, family, port)
      } catch {
        resolveSocket(undefined)
        return
      }
      admission.sockets.add(socket)
      let settled = false
      const finish = (connected: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.removeListener('connect', onConnect)
        socket.removeListener('error', onError)
        admission.controller.signal.removeEventListener('abort', onAbort)
        if (connected) resolveSocket(socket)
        else {
          admission.sockets.delete(socket)
          socket.destroy()
          resolveSocket(undefined)
        }
      }
      const onConnect = () => finish(Date.now() < admission.deadline)
      const onError = () => finish(false)
      const onAbort = () => finish(false)
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      socket.once('connect', onConnect)
      socket.once('error', onError)
      admission.controller.signal.addEventListener('abort', onAbort, { once: true })
      if (admission.controller.signal.aborted) onAbort()
      // An unconnected `new Socket()` also reports readyState 'open' with pending: true.
      else if (!socket.pending && socket.readyState === 'open')
        finish(Date.now() < admission.deadline)
    })
  const connectTarget = async (admission: Admission): Promise<ConnectOutcome> => {
    const { host, hostKind, port } = admission
    if (hostKind === 'domain') {
      const answers = await resolveWithin(admission, host)
      if (answers === 'aborted') return { ok: false, kind: 'aborted' }
      if (answers === 'timeout' || answers === 'failed' || answers === 'busy' || !answers.length)
        return { ok: false, kind: 'upstream', phase: 'resolve', address: null }
      const addresses: string[] = []
      for (const answer of answers) {
        if (
          !answer ||
          typeof answer.address !== 'string' ||
          classifyBrowserAddress(answer.address) === 'malformed'
        )
          return { ok: false, kind: 'upstream', phase: 'resolve', address: null }
        addresses.push(answer.address)
      }
      if (isAborted(admission)) return { ok: false, kind: 'aborted' }
      admission.addresses = addresses
    } else {
      admission.addresses = [host]
    }
    let ktDenied: JudgeFailure | null = null
    let ktDeniedAddress: string | null = null
    const judgeAddress = options.judgeAddress
    if (judgeAddress && admission.addresses.length > 0) {
      const approved: string[] = []
      for (const address of admission.addresses) {
        const v = await runJudge(admission.deadline, admission.controller.signal, () =>
          judgeAddress(address, admission.port)
        )
        if (v.kind === 'aborted') return { ok: false, kind: 'aborted' }
        if (v.kind === 'timeout')
          return { ok: false, kind: 'upstream', phase: 'upstream', address: null }
        if (v.kind === 'denied') {
          if (ktDenied === null) {
            ktDenied = v
            ktDeniedAddress = address
          }
        } else approved.push(address)
      }
      if (isAborted(admission)) return { ok: false, kind: 'aborted' }
      const judgedB1 = checkpoint(admission)
      if (judgedB1.state === 'aborted') return { ok: false, kind: 'aborted' }
      if (judgedB1.state === 'denied') {
        if (approved.length === 0 && ktDenied !== null)
          return {
            ok: false,
            kind: 'denied',
            reason: judgedB1.reason,
            kt: ktDenied,
            address: ktDeniedAddress
          }
        return { ok: false, kind: 'denied', reason: judgedB1.reason, address: judgedB1.address }
      }
      if (approved.length === 0) {
        if (ktDenied !== null)
          return {
            ok: false,
            kind: 'denied',
            reason: 'external-policy',
            kt: ktDenied,
            address: ktDeniedAddress
          }
        return { ok: false, kind: 'denied', reason: 'policy-error', address: ktDeniedAddress }
      }
      admission.addresses = approved
    } else {
      const judged = checkpoint(admission)
      if (judged.state === 'aborted') return { ok: false, kind: 'aborted' }
      if (judged.state === 'denied')
        return { ok: false, kind: 'denied', reason: judged.reason, address: judged.address }
    }
    let lastAttempted: string | null = null
    for (const address of admission.addresses) {
      lastAttempted = address
      // Pre-dial checkpoint before EVERY numeric dial attempt.
      const before = checkpoint(admission)
      if (before.state === 'aborted') return { ok: false, kind: 'aborted' }
      if (before.state === 'denied')
        return { ok: false, kind: 'denied', reason: before.reason, address: before.address }
      const remaining = admission.deadline - Date.now()
      if (remaining <= 0)
        return { ok: false, kind: 'upstream', phase: 'upstream', address: lastAttempted }
      const literal = parseIpLiteral(address)
      if (!literal)
        return { ok: false, kind: 'upstream', phase: 'upstream', address: lastAttempted }
      const socket = await openSocket(admission, address, literal.family, port, remaining)
      if (!socket) {
        if (isAborted(admission)) return { ok: false, kind: 'aborted' }
        if (admission.deadline - Date.now() <= 0)
          return { ok: false, kind: 'upstream', phase: 'upstream', address: lastAttempted }
        continue
      }
      // Post-connect checkpoint BEFORE any bytes, headers or tunnel handoff. An expired
      // admission deadline is an upstream failure (502), never policy denial or a silent abort.
      if (isAborted(admission)) {
        socket.destroy()
        return { ok: false, kind: 'aborted' }
      }
      if (Date.now() >= admission.deadline) {
        socket.destroy()
        return { ok: false, kind: 'upstream', phase: 'upstream', address: lastAttempted }
      }
      const after = checkpoint(admission)
      if (after.state === 'aborted' || isAborted(admission)) {
        socket.destroy()
        return { ok: false, kind: 'aborted' }
      }
      if (after.state === 'denied') {
        socket.destroy()
        return {
          ok: false,
          kind: 'denied',
          reason: after.reason,
          address: after.address ?? lastAttempted
        }
      }
      if (Date.now() >= admission.deadline) {
        socket.destroy()
        return { ok: false, kind: 'upstream', phase: 'upstream', address: lastAttempted }
      }
      admission.pinnedAddress = address
      emit({ kind: 'pinned', id: admission.id, address })
      emitDecision(admission, { address, phase: 'dial', allowed: true, code: 'ok', recorded: true })
      return { ok: true, socket }
    }
    return { ok: false, kind: 'upstream', phase: 'upstream', address: lastAttempted }
  }

  const handleConnect = async (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    if (closed) {
      clientSocket.destroy()
      return
    }
    if (!claimSocket(clientSocket)) {
      recordBlocked('', 'malformed')
      clientSocket.destroy()
      return
    }
    const policy = readPolicy()
    if (!policy) {
      recordBlocked('', 'policy-error')
      if (
        !replyB1Raw(
          clientSocket,
          'policy-error',
          '',
          0,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        writeRawError(clientSocket, 403, 'Blocked: policy-error\n')
      return
    }
    const rawAuthority = typeof req.url === 'string' ? req.url : ''
    let target: BrowserConnectTarget
    let hookDeadline: number | undefined
    const judgeHost = options.judgeHost
    if (judgeHost) {
      target = checkBrowserConnectAuthority(null, rawAuthority)
      if (!target.ok) {
        recordBlocked(target.host, target.reason)
        if (
          !replyB1Raw(
            clientSocket,
            target.reason,
            target.host,
            authorityHostPort(typeof req.url === 'string' ? req.url : '').port,
            null,
            typeof req.url === 'string' ? req.url : ''
          )
        )
          writeRawError(clientSocket, statusFor(target.reason), bodyFor(target.reason))
        return
      }
      const hook = hookAbort(clientSocket)
      hookDeadline = Date.now() + connectTimeoutMs
      const judgedHost = target.host
      const judgedPort = target.port
      const verdict = await runJudge(hookDeadline, hook.signal, () =>
        judgeHost({
          host: judgedHost,
          port: judgedPort,
          method: 'CONNECT',
          kind: 'connect',
          authority: rawAuthority
        })
      )
      hook.dispose()
      if (verdict.kind === 'aborted') {
        clientSocket.destroy()
        return
      }
      if (verdict.kind === 'timeout') {
        writeRawError(clientSocket, 502, 'Bad gateway.\n')
        return
      }
      if (verdict.kind === 'denied') {
        emit({
          kind: 'decision',
          host: target.host,
          port: target.port,
          method: 'CONNECT',
          target: rawAuthority,
          address: null,
          phase: 'host',
          allowed: false,
          code: verdict.code,
          text: verdict.reason,
          recorded: true
        })
        writeKtRawReject(clientSocket, verdict)
        return
      }
      let hostPolicy: BrowserBlockedReason | undefined
      try {
        if (target.hostKind === 'domain') hostPolicy = policy.checkTarget(target.host, target.port)
      } catch {
        if (
          !replyB1Raw(
            clientSocket,
            'policy-error',
            '',
            0,
            null,
            typeof req.url === 'string' ? req.url : ''
          )
        )
          recordBlocked('', 'policy-error')
        writeRawError(clientSocket, 403, 'Blocked: policy-error\n')
        return
      }
      if (hostPolicy) {
        recordBlocked(target.host, hostPolicy)
        if (!replyB1Raw(clientSocket, hostPolicy, target.host, target.port, null, rawAuthority))
          writeRawError(clientSocket, statusFor(hostPolicy), bodyFor(hostPolicy))
        return
      }
    } else {
      try {
        target = checkBrowserConnectAuthority(policy, rawAuthority)
      } catch {
        if (
          !replyB1Raw(
            clientSocket,
            'policy-error',
            '',
            0,
            null,
            typeof req.url === 'string' ? req.url : ''
          )
        )
          recordBlocked('', 'policy-error')
        writeRawError(clientSocket, 403, 'Blocked: policy-error\n')
        return
      }
      if (!target.ok) {
        recordBlocked(target.host, target.reason)
        if (
          !replyB1Raw(
            clientSocket,
            target.reason,
            target.host,
            authorityHostPort(typeof req.url === 'string' ? req.url : '').port,
            null,
            typeof req.url === 'string' ? req.url : ''
          )
        )
          writeRawError(clientSocket, statusFor(target.reason), bodyFor(target.reason))
        return
      }
    }
    const admission = createAdmission(
      'connect',
      target.host,
      target.hostKind,
      target.port,
      clientSocket,
      hookDeadline,
      'CONNECT',
      rawAuthority
    )
    if (!admission) {
      writeRawError(clientSocket, 503, 'Service unavailable.\n')
      return
    }
    void (async () => {
      const outcome = await connectTarget(admission)
      if (!outcome.ok) {
        if (outcome.kind !== 'aborted') {
          const phase = outcome.kind === 'upstream' ? (outcome.phase ?? 'upstream') : 'address'
          const code =
            outcome.kind === 'upstream'
              ? phase === 'resolve'
                ? 'resolve_failed'
                : 'upstream'
              : (outcome.kt?.code ?? outcome.reason)
          emitDecision(admission, {
            address: outcome.address ?? null,
            phase,
            allowed: false,
            code,
            text: outcome.kind === 'denied' ? outcome.kt?.reason : undefined,
            recorded: true
          })
        }
        removeAdmission(admission)
        if (outcome.kind === 'aborted') return
        if (outcome.kind === 'upstream') {
          const failure = describeFailureFor(
            outcome.phase === 'resolve' ? 'resolve-failed' : 'connect-failed',
            target.host,
            target.port,
            outcome.address ?? null
          )
          if (failure !== null) {
            writeKtRawReject(clientSocket, {
              status: failure.status,
              code: failure.code,
              reason: failure.text
            })
            return
          }
          writeRawError(clientSocket, 502, 'Bad gateway.\n')
          return
        }
        if (outcome.kt) {
          const outcomeReason = outcome.reason
          if (outcomeReason !== 'external-policy') recordBlocked(target.host, outcomeReason)
          writeKtRawReject(clientSocket, outcome.kt)
          return
        }
        const b1Reason = outcome.reason === 'external-policy' ? 'policy-error' : outcome.reason
        recordBlocked(target.host, b1Reason)
        if (
          !replyB1Raw(
            clientSocket,
            b1Reason,
            target.host,
            target.port,
            outcome.address ?? null,
            typeof req.url === 'string' ? req.url : ''
          )
        )
          writeRawError(clientSocket, 403, `Blocked: ${b1Reason}\n`)
        return
      }
      if (isAborted(admission)) {
        outcome.socket.destroy()
        removeAdmission(admission)
        return
      }
      const upstream = outcome.socket
      admission.sockets.add(upstream)
      admission.established = true
      startIdleWatch(admission, clientSocket, upstream)
      const teardown = () => {
        removeAdmission(admission)
        clientSocket.destroy()
        upstream.destroy()
      }
      clientSocket.on('error', teardown)
      clientSocket.on('close', teardown)
      upstream.on('error', teardown)
      upstream.on('close', teardown)
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })()
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    res.sendDate = false
    const clientSocket = req.socket
    if (closed) {
      clientSocket.destroy()
      return
    }
    if (!claimSocket(clientSocket)) {
      recordBlocked('', 'malformed')
      res.destroy()
      clientSocket.destroy()
      return
    }
    const policy = readPolicy()
    if (!policy) {
      recordBlocked('', 'policy-error')
      if (
        !replyB1Http(res, 'policy-error', '', 0, null, typeof req.url === 'string' ? req.url : '')
      )
        sendHttpError(res, 403, 'Blocked: policy-error\n')
      return
    }
    if (!METHOD_TOKEN.test(req.method ?? '')) {
      if (!replyB1Http(res, 'malformed', '', 0, null, typeof req.url === 'string' ? req.url : ''))
        sendHttpError(res, 400, 'Bad request: malformed\n')
      return
    }
    let hookDeadline: number | undefined
    const rawTarget = typeof req.url === 'string' ? req.url : ''
    const judgeUrl = options.judgeUrl
    if (judgeUrl) {
      const hook = hookAbort(clientSocket)
      hookDeadline = Date.now() + connectTimeoutMs
      const verdict = await runJudge(hookDeadline, hook.signal, () =>
        judgeUrl({ url: rawTarget, method: req.method ?? '' })
      )
      hook.dispose()
      if (verdict.kind === 'aborted') {
        clientSocket.destroy()
        return
      }
      if (verdict.kind === 'timeout') {
        sendHttpError(res, 502, 'Bad gateway.\n')
        return
      }
      if (verdict.kind === 'denied') {
        emit({
          kind: 'decision',
          host: httpTargetHostPort(rawTarget).host,
          port: httpTargetHostPort(rawTarget).port,
          method: req.method ?? '',
          target: rawTarget,
          address: null,
          phase: 'request',
          allowed: false,
          code: verdict.code,
          text: verdict.reason,
          recorded: true
        })
        sendKtHttpReject(res, verdict)
        return
      }
    }
    let target: BrowserHttpTarget
    try {
      target = checkBrowserHttpTarget(policy, typeof req.url === 'string' ? req.url : '')
    } catch {
      recordBlocked('', 'policy-error')
      if (
        !replyB1Http(res, 'policy-error', '', 0, null, typeof req.url === 'string' ? req.url : '')
      )
        sendHttpError(res, 403, 'Blocked: policy-error\n')
      return
    }
    if (!target.ok) {
      recordBlocked(target.host, target.reason)
      const rawUrl = typeof req.url === 'string' ? req.url : ''
      const hp = httpTargetHostPort(rawUrl)
      const d = describeB1Denial(target.reason, target.host, hp.port, null, rawUrl)
      emit({
        kind: 'decision',
        host: hp.host,
        port: hp.port,
        method: req.method ?? '',
        target: rawUrl,
        address: null,
        phase: 'request',
        allowed: false,
        code: d?.code ?? target.reason,
        text: d?.reason,
        recorded: true
      })
      if (d !== null) sendKtHttpReject(res, d)
      else sendHttpError(res, statusFor(target.reason), bodyFor(target.reason))
      return
    }
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : ''
    if (!hostHeaderMatches(hostHeader, target)) {
      recordBlocked(target.host, 'host-mismatch')
      if (
        !replyB1Http(
          res,
          'host-mismatch',
          target.host,
          target.port,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        sendHttpError(res, 400, 'Bad request: host-mismatch\n')
      return
    }
    const framing = requestFramingReason(req)
    if (framing) {
      emit({
        kind: 'decision',
        host: sanitizeHost(target.host),
        port: target.port,
        method: req.method ?? '',
        target: typeof req.url === 'string' ? req.url : '',
        address: null,
        phase: 'early',
        allowed: false,
        code: framing,
        recorded: false
      })
      recordBlocked(target.host, framing)
      if (
        !replyB1Http(
          res,
          framing,
          target.host,
          target.port,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        sendHttpError(res, 400, `Bad request: ${framing}\n`)
      return
    }
    if (req.headers.expect !== undefined) {
      recordBlocked(target.host, 'framing')
      if (
        !replyB1Http(
          res,
          'framing',
          httpTargetHostPort(typeof req.url === 'string' ? req.url : '').host,
          httpTargetHostPort(typeof req.url === 'string' ? req.url : '').port,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        sendHttpError(res, 417, 'Expectation failed.\n')
      return
    }
    const hopHeaders = connectionTokens(req.headers.connection)
    const upstreamHeaders: Record<string, string> = { host: target.hostHeader }
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lower = name.toLowerCase()
      if (
        lower === 'host' ||
        lower === 'connection' ||
        REQUEST_SKIP_HEADERS.has(lower) ||
        hopHeaders.has(lower)
      )
        continue
      upstreamHeaders[lower] = Array.isArray(value) ? value.join(', ') : value
    }
    const admission = createAdmission(
      'http',
      target.host,
      target.hostKind,
      target.port,
      clientSocket,
      hookDeadline,
      req.method ?? '',
      typeof req.url === 'string' ? req.url : ''
    )
    if (!admission) {
      sendHttpError(res, 503, 'Service unavailable.\n')
      return
    }
    // Node's HTTP response emits 'close' when the connection ends/aborts; before handoff that is
    // a client cancellation.
    res.once('close', () => {
      if (!admission.established) cancelAdmission(admission)
    })
    void (async () => {
      const outcome = await connectTarget(admission)
      if (!outcome.ok) {
        if (outcome.kind !== 'aborted') {
          const phase = outcome.kind === 'upstream' ? (outcome.phase ?? 'upstream') : 'address'
          const code =
            outcome.kind === 'upstream'
              ? phase === 'resolve'
                ? 'resolve_failed'
                : 'upstream'
              : (outcome.kt?.code ?? outcome.reason)
          emitDecision(admission, {
            address: outcome.address ?? null,
            phase,
            allowed: false,
            code,
            text: outcome.kind === 'denied' ? outcome.kt?.reason : undefined,
            recorded: true
          })
        }
        removeAdmission(admission)
        if (outcome.kind === 'aborted') return
        if (outcome.kind === 'upstream') {
          const failure = describeFailureFor(
            outcome.phase === 'resolve' ? 'resolve-failed' : 'connect-failed',
            target.host,
            target.port,
            outcome.address ?? null
          )
          if (failure !== null) {
            sendKtHttpReject(res, {
              status: failure.status,
              code: failure.code,
              reason: failure.text
            })
            return
          }
          sendHttpError(res, 502, 'Bad gateway.\n')
          return
        }
        if (outcome.kt) {
          const outcomeReason = outcome.reason
          if (outcomeReason !== 'external-policy') recordBlocked(target.host, outcomeReason)
          sendKtHttpReject(res, outcome.kt)
          return
        }
        const b1Reason = outcome.reason === 'external-policy' ? 'policy-error' : outcome.reason
        recordBlocked(target.host, b1Reason)
        if (
          !replyB1Http(
            res,
            b1Reason,
            target.host,
            target.port,
            outcome.address ?? null,
            typeof req.url === 'string' ? req.url : ''
          )
        )
          sendHttpError(res, 403, `Blocked: ${b1Reason}\n`)
        return
      }
      if (isAborted(admission) || res.destroyed) {
        outcome.socket.destroy()
        removeAdmission(admission)
        return
      }
      const upstreamSocket = outcome.socket
      admission.sockets.add(upstreamSocket)
      admission.established = true
      const cleanup = () => {
        removeAdmission(admission)
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      }
      let upstreamReq: ReturnType<typeof httpRequest>
      try {
        upstreamReq = httpRequest({
          createConnection: () => upstreamSocket,
          method: req.method,
          path: target.path,
          headers: upstreamHeaders,
          setHost: false,
          ...(options.describeFailure !== undefined ? { maxHeaderSize: 65536 } : {})
        })
      } catch {
        cleanup()
        sendHttpError(res, 502, 'Bad gateway.\n')
        return
      }
      upstreamReq.on('response', (upstreamRes) => {
        const responseHops = connectionTokens(upstreamRes.headers.connection)
        const headers: Record<string, string | string[]> = {}
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue
          const lower = name.toLowerCase()
          if (
            RESPONSE_SKIP_HEADERS.has(lower) ||
            responseHops.has(lower) ||
            (options.describeFailure !== undefined && lower === 'x-kt-browser-blocked')
          )
            continue
          headers[lower] = value
        }
        headers.connection = 'close'
        if (res.destroyed || res.headersSent) {
          upstreamRes.resume()
          cleanup()
          return
        }
        if (upstreamRes.statusMessage) res.statusMessage = upstreamRes.statusMessage
        res.writeHead(upstreamRes.statusCode ?? 502, headers)
        upstreamRes.on('error', () => {
          res.destroy()
          cleanup()
        })
        upstreamRes.pipe(res)
        res.once('finish', () => {
          cleanup()
          destroyAfterFlush(clientSocket)
        })
      })
      upstreamReq.on('error', (error: NodeJS.ErrnoException) => {
        if (
          options.describeFailure !== undefined &&
          !res.headersSent &&
          error.code === 'HPE_HEADER_OVERFLOW'
        ) {
          const failure = describeFailureFor(
            'upstream-head-too-large',
            target.host,
            target.port,
            admission.pinnedAddress ?? null
          )
          if (failure !== null) {
            emit({
              kind: 'decision',
              host: target.host,
              port: target.port,
              method: req.method ?? '',
              target: typeof req.url === 'string' ? req.url : '',
              address: admission.pinnedAddress ?? null,
              phase: 'upstream',
              allowed: false,
              code: failure.code,
              text: failure.text,
              recorded: false
            })
            sendKtHttpReject(res, {
              status: failure.status,
              code: failure.code,
              reason: failure.text
            })
            cleanup()
            return
          }
        }
        if (!res.headersSent) sendHttpError(res, 502, 'Bad gateway.\n')
        else res.destroy()
        cleanup()
      })
      res.on('close', () => {
        if (!res.writableEnded) upstreamReq.destroy()
        cleanup()
      })
      req.pipe(upstreamReq)
      startIdleWatch(admission, clientSocket, upstreamSocket, req, upstreamSocket)
    })()
  }

  const handleUpgrade = async (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    if (closed) {
      clientSocket.destroy()
      return
    }
    if (!claimSocket(clientSocket)) {
      recordBlocked('', 'malformed')
      clientSocket.destroy()
      return
    }
    const policy = readPolicy()
    if (!policy) {
      recordBlocked('', 'policy-error')
      if (
        !replyB1Raw(
          clientSocket,
          'policy-error',
          '',
          0,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        writeRawError(clientSocket, 403, 'Blocked: policy-error\n')
      return
    }
    let hookDeadline: number | undefined
    const rawTarget = typeof req.url === 'string' ? req.url : ''
    const judgeUrl = options.judgeUrl
    if (judgeUrl) {
      const hook = hookAbort(clientSocket)
      hookDeadline = Date.now() + connectTimeoutMs
      const verdict = await runJudge(hookDeadline, hook.signal, () =>
        judgeUrl({ url: rawTarget, method: req.method ?? '' })
      )
      hook.dispose()
      if (verdict.kind === 'aborted') {
        clientSocket.destroy()
        return
      }
      if (verdict.kind === 'timeout') {
        writeRawError(clientSocket, 502, 'Bad gateway.\n')
        return
      }
      if (verdict.kind === 'denied') {
        emit({
          kind: 'decision',
          host: httpTargetHostPort(rawTarget).host,
          port: httpTargetHostPort(rawTarget).port,
          method: req.method ?? '',
          target: rawTarget,
          address: null,
          phase: 'request',
          allowed: false,
          code: verdict.code,
          text: verdict.reason,
          recorded: true
        })
        writeKtRawReject(clientSocket, verdict)
        return
      }
    }
    let target: BrowserHttpTarget
    try {
      target = checkBrowserHttpTarget(policy, typeof req.url === 'string' ? req.url : '')
    } catch {
      recordBlocked('', 'policy-error')
      if (
        !replyB1Raw(
          clientSocket,
          'policy-error',
          '',
          0,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        writeRawError(clientSocket, 403, 'Blocked: policy-error\n')
      return
    }
    if (!target.ok) {
      recordBlocked(target.host, target.reason)
      if (
        !replyB1Raw(
          clientSocket,
          target.reason,
          target.host,
          authorityHostPort(typeof req.url === 'string' ? req.url : '').port,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        writeRawError(clientSocket, statusFor(target.reason), bodyFor(target.reason))
      return
    }
    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : ''
    if (!hostHeaderMatches(hostHeader, target)) {
      recordBlocked(target.host, 'host-mismatch')
      if (
        !replyB1Raw(
          clientSocket,
          'host-mismatch',
          target.host,
          target.port,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        writeRawError(clientSocket, 400, 'Bad request: host-mismatch\n')
      return
    }
    const upgrade = typeof req.headers.upgrade === 'string' ? req.headers.upgrade.trim() : ''
    const framing =
      requestFramingReason(req) ??
      (req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')
        ? 'framing'
        : undefined)
    if (!upgrade || !METHOD_TOKEN.test(upgrade) || framing) {
      recordBlocked(target.host, 'framing')
      if (
        !replyB1Raw(
          clientSocket,
          'framing',
          target.host,
          target.port,
          null,
          typeof req.url === 'string' ? req.url : ''
        )
      )
        writeRawError(clientSocket, 400, 'Bad request: framing\n')
      return
    }
    const hopHeaders = connectionTokens(req.headers.connection)
    const upstreamHeaders: Record<string, string> = {
      host: target.hostHeader,
      connection: 'Upgrade',
      upgrade
    }
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      const lower = name.toLowerCase()
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'upgrade' ||
        lower === 'content-length' ||
        REQUEST_SKIP_HEADERS.has(lower) ||
        hopHeaders.has(lower)
      )
        continue
      upstreamHeaders[lower] = Array.isArray(value) ? value.join(', ') : value
    }
    const admission = createAdmission(
      'upgrade',
      target.host,
      target.hostKind,
      target.port,
      clientSocket,
      hookDeadline,
      req.method ?? '',
      typeof req.url === 'string' ? req.url : ''
    )
    if (!admission) {
      writeRawError(clientSocket, 503, 'Service unavailable.\n')
      return
    }
    void (async () => {
      const outcome = await connectTarget(admission)
      if (!outcome.ok) {
        if (outcome.kind !== 'aborted') {
          const phase = outcome.kind === 'upstream' ? (outcome.phase ?? 'upstream') : 'address'
          const code =
            outcome.kind === 'upstream'
              ? phase === 'resolve'
                ? 'resolve_failed'
                : 'upstream'
              : (outcome.kt?.code ?? outcome.reason)
          emitDecision(admission, {
            address: outcome.address ?? null,
            phase,
            allowed: false,
            code,
            text: outcome.kind === 'denied' ? outcome.kt?.reason : undefined,
            recorded: true
          })
        }
        removeAdmission(admission)
        if (outcome.kind === 'aborted') return
        if (outcome.kind === 'upstream') {
          const failure = describeFailureFor(
            outcome.phase === 'resolve' ? 'resolve-failed' : 'connect-failed',
            target.host,
            target.port,
            outcome.address ?? null
          )
          if (failure !== null) {
            writeKtRawReject(clientSocket, {
              status: failure.status,
              code: failure.code,
              reason: failure.text
            })
            return
          }
          writeRawError(clientSocket, 502, 'Bad gateway.\n')
          return
        }
        if (outcome.kt) {
          const outcomeReason = outcome.reason
          if (outcomeReason !== 'external-policy') recordBlocked(target.host, outcomeReason)
          writeKtRawReject(clientSocket, outcome.kt)
          return
        }
        const b1Reason = outcome.reason === 'external-policy' ? 'policy-error' : outcome.reason
        recordBlocked(target.host, b1Reason)
        if (
          !replyB1Raw(
            clientSocket,
            b1Reason,
            target.host,
            target.port,
            outcome.address ?? null,
            typeof req.url === 'string' ? req.url : ''
          )
        )
          writeRawError(clientSocket, 403, `Blocked: ${b1Reason}\n`)
        return
      }
      if (isAborted(admission)) {
        outcome.socket.destroy()
        removeAdmission(admission)
        return
      }
      const upstreamSocket = outcome.socket
      admission.sockets.add(upstreamSocket)
      admission.established = true
      startIdleWatch(admission, clientSocket, upstreamSocket)
      let upgraded = false
      const cleanup = () => {
        removeAdmission(admission)
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      }
      const teardown = () => {
        cleanup()
        if (!clientSocket.destroyed) clientSocket.destroy()
      }
      const writeResponseHead = (res: IncomingMessage, stripHops: boolean) => {
        const hops = stripHops
          ? new Set([...RESPONSE_SKIP_HEADERS, ...connectionTokens(res.headers.connection)])
          : undefined
        let raw = `HTTP/1.1 ${res.statusCode ?? 502} ${res.statusMessage ?? 'Error'}\r\n`
        for (let index = 0; index < res.rawHeaders.length; index += 2) {
          const name = res.rawHeaders[index]
          if (
            hops?.has(name.toLowerCase()) ||
            (options.describeFailure !== undefined && name.toLowerCase() === 'x-kt-browser-blocked')
          )
            continue
          raw += `${name}: ${res.rawHeaders[index + 1]}\r\n`
        }
        return `${raw}${stripHops ? 'connection: close\r\n' : ''}\r\n`
      }
      let upstreamReq: ReturnType<typeof httpRequest>
      try {
        upstreamReq = httpRequest({
          createConnection: () => upstreamSocket,
          method: req.method,
          path: target.path,
          headers: upstreamHeaders,
          setHost: false,
          ...(options.describeFailure !== undefined ? { maxHeaderSize: 65536 } : {})
        })
      } catch {
        teardown()
        return
      }
      upstreamReq.on('upgrade', (res, upstream, upstreamHead) => {
        upgraded = true
        if (clientSocket.destroyed || closed) {
          teardown()
          return
        }
        clientSocket.on('error', teardown)
        clientSocket.on('close', teardown)
        upstream.on('error', teardown)
        upstream.on('close', teardown)
        clientSocket.write(writeResponseHead(res, false))
        if (upstreamHead.length > 0) clientSocket.write(upstreamHead)
        if (head.length > 0) upstream.write(head)
        clientSocket.pipe(upstream)
        upstream.pipe(clientSocket)
      })
      upstreamReq.on('response', (res) => {
        upgraded = true
        if (clientSocket.destroyed || closed) {
          res.resume()
          teardown()
          return
        }
        // Non-101 answer: decoded body with close-delimited framing (no raw chunked headers).
        clientSocket.write(writeResponseHead(res, true))
        res.on('error', teardown)
        res.on('end', () => destroyAfterFlush(clientSocket))
        res.pipe(clientSocket)
      })
      upstreamReq.on('error', (error: NodeJS.ErrnoException) => {
        if (!upgraded && !closed) {
          if (options.describeFailure !== undefined && error.code === 'HPE_HEADER_OVERFLOW') {
            const failure = describeFailureFor(
              'upstream-head-too-large',
              target.host,
              target.port,
              admission.pinnedAddress ?? null
            )
            if (failure !== null) {
              emit({
                kind: 'decision',
                host: target.host,
                port: target.port,
                method: req.method ?? '',
                target: typeof req.url === 'string' ? req.url : '',
                address: admission.pinnedAddress ?? null,
                phase: 'upstream',
                allowed: false,
                code: failure.code,
                text: failure.text,
                recorded: false
              })
              writeKtRawReject(clientSocket, {
                status: failure.status,
                code: failure.code,
                reason: failure.text
              })
              cleanup()
              return
            }
          }
          cleanup()
          writeRawError(clientSocket, 502, 'Bad gateway.\n')
        } else teardown()
      })
      clientSocket.once('close', cleanup)
      upstreamReq.end()
    })()
  }

  const statusFor = (reason: BrowserBlockedReason) => (BLOCKED_REASONS.has(reason) ? 403 : 400)
  const bodyFor = (reason: BrowserBlockedReason) =>
    BLOCKED_REASONS.has(reason) ? `Blocked: ${reason}\n` : `Bad request: ${reason}\n`

  const server = createServer({ maxHeaderSize: maxHeaderBytes }, handleRequest)
  server.maxRequestsPerSocket = 1
  server.on('connect', handleConnect)
  server.on('upgrade', handleUpgrade)
  server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
    if (closed) {
      req.socket.destroy()
      return
    }
    if (!claimSocket(req.socket)) {
      recordBlocked('', 'malformed')
      req.socket.destroy()
      return
    }
    recordBlocked('', 'framing')
    if (
      !replyB1Http(
        res,
        'framing',
        httpTargetHostPort(typeof req.url === 'string' ? req.url : '').host,
        httpTargetHostPort(typeof req.url === 'string' ? req.url : '').port,
        null,
        typeof req.url === 'string' ? req.url : ''
      )
    )
      sendHttpError(res, 400, 'Bad request: framing\n')
  })
  server.on('checkExpectation', (req: IncomingMessage, res: ServerResponse) => {
    if (closed) {
      req.socket.destroy()
      return
    }
    if (!claimSocket(req.socket)) {
      recordBlocked('', 'malformed')
      req.socket.destroy()
      return
    }
    recordBlocked('', 'framing')
    if (
      !replyB1Http(
        res,
        'framing',
        httpTargetHostPort(typeof req.url === 'string' ? req.url : '').host,
        httpTargetHostPort(typeof req.url === 'string' ? req.url : '').port,
        null,
        typeof req.url === 'string' ? req.url : ''
      )
    )
      sendHttpError(res, 417, 'Expectation failed.\n')
  })
  server.on('clientError', (error: NodeJS.ErrnoException, socket: Socket) => {
    if (closed || socket.destroyed) {
      socket.destroy()
      return
    }
    if (claimed.has(socket)) {
      if (closingErrorSockets.has(socket)) return
      socket.destroy()
      return
    }
    disarmHeaderTimer(socket)
    if (options.describeFailure !== undefined && error.code === 'HPE_INVALID_EOF_STATE') {
      socket.destroy()
      return
    }
    if (options.describeFailure !== undefined && error.code === 'HPE_HEADER_OVERFLOW') {
      const failure = describeFailureFor('head-too-large', '', 0, null)
      if (failure !== null) {
        recordBlocked('', 'malformed')
        emit({
          kind: 'decision',
          host: '',
          port: 0,
          method: '',
          target: '',
          address: null,
          phase: 'request',
          allowed: false,
          code: failure.code,
          text: failure.text,
          recorded: false
        })
        writeKtRawReject(socket, {
          status: failure.status,
          code: failure.code,
          reason: failure.text
        })
        return
      }
    }
    recordBlocked('', 'malformed')
    const described = describeB1Denial('malformed', '', 0, null, '')
    if (described !== null) {
      writeKtRawReject(socket, described)
      return
    }
    const status = error.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400
    closeAfterFlush(
      socket,
      rawErrorPayload(
        status,
        status === 431 ? 'Request headers too large.\r\n' : 'Bad request.\r\n'
      )
    )
  })
  server.on('connection', (socket: Socket) => {
    if (closed || clients.size >= maxConnections) {
      socket.destroy()
      return
    }
    clients.add(socket)
    socket.on('close', () => {
      clients.delete(socket)
      disarmHeaderTimer(socket)
    })
    socket.on('error', () => undefined)
    // Absolute header deadline from accept: trickled bytes do not extend it.
    const timer = setTimeout(() => {
      headerTimers.delete(socket)
      socket.destroy()
    }, headerTimeoutMs)
    timer.unref?.()
    headerTimers.set(socket, timer)
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Browser network proxy did not bind a loopback port.')
  }
  const stopRecheck = options.recheck
    ? options.recheck(rejudge, recheckIntervalMs)
    : (() => {
        const timer = setInterval(rejudge, recheckIntervalMs)
        timer.unref?.()
        return () => clearInterval(timer)
      })()

  const close = (): Promise<void> => {
    if (closing) return closing
    closing = (async () => {
      closed = true
      closeController.abort()
      try {
        stopRecheck()
      } catch {
        /* Cleanup failure must not keep the listener or sockets alive. */
      }
      for (const admission of [...admissions]) {
        admission.cancelled = true
        admission.controller.abort()
        for (const socket of [...admission.sockets]) socket.destroy()
        removeAdmission(admission)
      }
      for (const socket of [...clients]) {
        disarmHeaderTimer(socket)
        socket.destroy()
      }
      server.closeAllConnections?.()
      await new Promise<void>((resolveClose) => {
        try {
          server.close(() => resolveClose())
        } catch {
          resolveClose()
        }
      })
    })()
    return closing
  }

  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    drainBlockedRequests: () => blocked.splice(0, blocked.length),
    connections: () =>
      [...admissions].map((a) => ({
        id: a.id,
        host: a.host,
        port: a.port,
        method: a.method,
        kind: a.kind,
        address: a.pinnedAddress,
        established: a.established
      })),
    cut: (ids?: readonly string[]) => {
      const wanted = ids ? new Set(ids) : null
      for (const admission of [...admissions]) {
        if (wanted === null || wanted.has(admission.id)) cutAdmission(admission)
      }
      return Promise.resolve()
    },
    recheck: rejudge,
    close
  }
}
