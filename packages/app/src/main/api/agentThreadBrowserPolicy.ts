/* eslint-disable no-control-regex, no-misleading-character-class -- Python _CONTROL and IDNA nameprep character sets are intentional. */
/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/policy.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Network policy decisions for browser traffic: URLs, host lists, resolved addresses. Pure
 * decision logic with no I/O. Python `ipaddress`, `urllib.parse.urlsplit` and IDNA (IDNA2003)
 * behaviours are reproduced explicitly; no Electron, CDP, fs, network or config.
 */

import { domainToASCII } from 'node:url'
import { ValueError } from './agentThreadBrowserErrors'
import { pyIntStatus, pyIsDigitString, pyRepr, pyStripText } from './agentThreadBrowserSecrets'

export type ExternalCheck = (host: string, port: number) => string | null

export const WEB_SCHEMES: Readonly<Record<string, number>> = Object.freeze({
  http: 80,
  https: 443
})

export const FLAG_CLASSES: Readonly<Record<string, string>> = Object.freeze({
  loopback: 'allow_loopback',
  private: 'allow_private',
  cgnat: 'allow_private',
  unique_local: 'allow_private'
})

const LABEL = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?|[a-z0-9_])$/
const CONTROL = /[\x00-\x1f\x7f]/

// ------------------------------------------------------------ Python ipaddress port

const V4_OCTET = /^(?:0|[1-9][0-9]{0,2})$/

const parseIPv4Text = (text: string): number | null => {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!V4_OCTET.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = value * 256 + octet
  }
  return value
}

const parseHexText = (text: string, maxLength: number, radix: number): number | null => {
  if (text.length === 0 || text.length > maxLength) return null
  const valid = radix === 16 ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/
  if (!valid.test(text)) return null
  return Number.parseInt(text, radix)
}

const ipv4FromNumber = (value: number): IPAddress => new IPAddress(4, BigInt(value >>> 0), null)

const splitScope = (text: string): { address: string; scopeId: string | null } | null => {
  const percent = text.indexOf('%')
  if (percent < 0) return { address: text, scopeId: null }
  const scopeId = text.slice(percent + 1)
  if (!scopeId || scopeId.includes('%')) return null
  return { address: text.slice(0, percent), scopeId }
}

const parseIPv6Value = (addr: string): { value: bigint; scopeId: string | null } | null => {
  const scoped = splitScope(addr)
  if (!scoped) return null
  const text = scoped.address
  if (text.length === 0 || text.length > 45) return null
  const parts: string[] = []
  let start = 0
  for (let count = 0; count < 9; count += 1) {
    const colon = text.indexOf(':', start)
    if (colon < 0) {
      parts.push(text.slice(start))
      break
    }
    parts.push(text.slice(start, colon))
    start = colon + 1
    if (count === 8) {
      parts.push(text.slice(start))
    }
  }
  if (parts.length < 3) return null
  if (parts.length > 9) return null
  if (parts[parts.length - 1].includes('.')) {
    const v4 = parseIPv4Text(parts.pop() as string)
    if (v4 === null) return null
    parts.push(((v4 >>> 16) & 0xffff).toString(16))
    parts.push((v4 & 0xffff).toString(16))
  }
  if (parts.length > 9) return null
  let skipIndex = -1
  for (let index = 1; index < parts.length - 1; index += 1) {
    if (parts[index] === '') {
      if (skipIndex >= 0) return null
      skipIndex = index
    }
  }
  const words: number[] = []
  if (skipIndex < 0) {
    if (parts.length !== 8) return null
    if (parts[0] === '' || parts[parts.length - 1] === '') return null
    for (const part of parts) {
      const word = parseHexText(part, 4, 16)
      if (word === null) return null
      words.push(word)
    }
  } else {
    let hi = skipIndex
    let lo = parts.length - skipIndex - 1
    if (parts[0] === '') {
      hi -= 1
      if (hi !== 0) return null
    }
    if (parts[parts.length - 1] === '') {
      lo -= 1
      if (lo !== 0) return null
    }
    const skipped = 8 - (hi + lo)
    if (skipped < 1) return null
    for (let index = 0; index < hi; index += 1) {
      const word = parseHexText(parts[index], 4, 16)
      if (word === null) return null
      words.push(word)
    }
    for (let index = 0; index < skipped; index += 1) words.push(0)
    for (let index = parts.length - lo; index < parts.length; index += 1) {
      const word = parseHexText(parts[index], 4, 16)
      if (word === null) return null
      words.push(word)
    }
  }
  let value = 0n
  for (const word of words) value = (value << 16n) | BigInt(word)
  return { value, scopeId: scoped.scopeId }
}

const formatIPv4 = (value: number): string =>
  `${(value >>> 24) & 255}.${(value >>> 16) & 255}.${(value >>> 8) & 255}.${value & 255}`

export class IPAddress {
  readonly version: 4 | 6
  readonly value: bigint
  readonly scopeId: string | null

  constructor(version: 4 | 6, value: bigint, scopeId: string | null = null) {
    this.version = version
    this.value = value
    this.scopeId = version === 6 ? scopeId : null
  }

  get ipv4Mapped(): IPAddress | null {
    if (this.version !== 6) return null
    if (this.value >> 32n !== 0xffffn) return null
    return ipv4FromNumber(Number(this.value & 0xffffffffn))
  }

  get sixToFour(): IPAddress | null {
    if (this.version !== 6) return null
    if (this.value >> 112n !== 0x2002n) return null
    return ipv4FromNumber(Number((this.value >> 80n) & 0xffffffffn))
  }

  equals(other: unknown): boolean {
    return (
      other instanceof IPAddress &&
      other.version === this.version &&
      other.value === this.value &&
      other.scopeId === this.scopeId
    )
  }

  toString(): string {
    if (this.version === 4) return formatIPv4(Number(this.value))
    const mapped = this.ipv4Mapped
    let text: string
    if (mapped !== null) text = `::ffff:${mapped.toString()}`
    else {
      const words: number[] = []
      for (let shift = 112n; shift >= 0n; shift -= 16n)
        words.push(Number((this.value >> shift) & 0xffffn))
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
      if (bestLength < 2) text = hex.join(':')
      else {
        const left = hex.slice(0, bestStart).join(':')
        const right = hex.slice(bestStart + bestLength).join(':')
        text = `${left}::${right}`
      }
    }
    return this.scopeId !== null ? `${text}%${this.scopeId}` : text
  }
}

const ipAddressStrict = (text: string): IPAddress => {
  const v4 = parseIPv4Text(text)
  if (v4 !== null) return ipv4FromNumber(v4)
  const v6 = parseIPv6Value(text)
  if (v6 !== null) return new IPAddress(6, v6.value, v6.scopeId)
  throw new ValueError(`${pyRepr(text)} does not appear to be an IPv4 or IPv6 address`)
}

/** Return `host` as an IP address when it is a literal, else `null`. */
export function parseIp(host: string): IPAddress | null {
  let text = pyStripText(host)
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  try {
    return ipAddressStrict(text)
  } catch {
    return null
  }
}

/** The same text for an address on every Python version, without scope id. */
export function canonicalIp(ip: IPAddress): string {
  if (ip.version === 4) return ip.toString()
  const mapped = ip.ipv4Mapped
  if (mapped !== null) return `::ffff:${mapped.toString()}`
  return ip.toString().split('%')[0]
}

const plainIp = (address: string | IPAddress): IPAddress => {
  const ip = typeof address === 'string' ? ipAddressStrict(address) : address
  if (ip.version === 6 && ip.ipv4Mapped !== null) return ip.ipv4Mapped
  return ip
}

// ------------------------------------------------------------ Python IDNA2003 (normalize_host)

const NAME_PREP_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/[\u00ad\u034f\u1806\u180b-\u180d\u200b-\u200d\u2060\ufe00-\ufe0f\ufeff]/g, ''],
  [/\u00df/g, 'ss'],
  [/\u1e9e/g, 'ss'],
  [/\u03c2/g, '\u03c3'],
  [/\u00b5/g, '\u03bc'],
  [/\u017f/g, 's']
]
const PROHIBITED_LABEL = /[\p{Z}\p{C}]/u

const pythonIdnaLabel = (label: string): string => {
  if (label === '') throw new ValueError('label empty')
  const codePoints = Array.from(label).length
  if (/^[\x00-\x7f]*$/.test(label)) {
    if (codePoints > 0 && codePoints < 64) return label
    throw new ValueError('label too long')
  }
  let prepped = label.toLowerCase()
  for (const [pattern, replacement] of NAME_PREP_MAP)
    prepped = prepped.replace(pattern, replacement)
  prepped = prepped.normalize('NFKC')
  for (const [pattern, replacement] of NAME_PREP_MAP)
    prepped = prepped.replace(pattern, replacement)
  if (PROHIBITED_LABEL.test(prepped)) throw new ValueError('Invalid character')
  if (/^[\x00-\x7f]*$/.test(prepped)) {
    if (prepped.toLowerCase().startsWith('xn--')) throw new ValueError('ACE prefix')
    if (Array.from(prepped).length > 63) throw new ValueError('label too long')
    return prepped
  }
  if (prepped.toLowerCase().startsWith('xn--')) throw new ValueError('ACE prefix')
  const encoded = domainToASCII(prepped).toLowerCase()
  if (!encoded || encoded.includes('.') || !encoded.startsWith('xn--'))
    throw new ValueError('Invalid character')
  if (Array.from(encoded).length >= 64) throw new ValueError('label too long')
  return encoded
}

/** Lower-case, strip one trailing dot and IDNA-encode a host; IP literals canonicalized. */
export function normalizeHost(host: string): string {
  const ip = parseIp(host)
  if (ip !== null) return canonicalIp(ip)
  let text = pyStripText(host).toLowerCase()
  if (text.endsWith('.')) text = text.slice(0, -1)
  if (!text || CONTROL.test(text)) throw new ValueError(`invalid host ${pyRepr(host)}`)
  let asciiHost: string
  try {
    const dotted = text.replace(/[\u3002\uff0e\uff61]/g, '.')
    asciiHost = dotted
      .split('.')
      .map((label) => pythonIdnaLabel(label))
      .join('.')
      .toLowerCase()
  } catch {
    throw new ValueError(`invalid host ${pyRepr(host)}`)
  }
  if (!asciiHost.split('.').every((label) => LABEL.test(label)))
    throw new ValueError(`invalid host ${pyRepr(host)}`)
  return asciiHost
}

// ------------------------------------------------------------ Python urlsplit port

export class SplitUrlResult {
  readonly scheme: string
  readonly netloc: string
  readonly path: string
  readonly query: string
  readonly fragment: string

  constructor(scheme: string, netloc: string, path: string, query: string, fragment: string) {
    this.scheme = scheme
    this.netloc = netloc
    this.path = path
    this.query = query
    this.fragment = fragment
  }

  private get userinfo(): readonly [string | null, string | null] {
    const at = this.netloc.lastIndexOf('@')
    if (at < 0) return [null, null]
    const info = this.netloc.slice(0, at)
    const colon = info.indexOf(':')
    if (colon < 0) return [info, null]
    return [info.slice(0, colon), info.slice(colon + 1)]
  }

  get username(): string | null {
    return this.userinfo[0]
  }

  get password(): string | null {
    return this.userinfo[1]
  }

  private get hostinfo(): readonly [string, string | null] {
    const at = this.netloc.lastIndexOf('@')
    const hostinfo = at >= 0 ? this.netloc.slice(at + 1) : this.netloc
    if (hostinfo.includes('[')) {
      const open = hostinfo.indexOf('[')
      const close = hostinfo.indexOf(']', open + 1)
      const hostname = hostinfo.slice(open + 1, close)
      const rest = hostinfo.slice(close + 1)
      return [hostname, rest.startsWith(':') ? rest.slice(1) : null]
    }
    const colon = hostinfo.indexOf(':')
    if (colon < 0) return [hostinfo, null]
    const port = hostinfo.slice(colon + 1)
    return [hostinfo.slice(0, colon), port === '' ? null : port]
  }

  get hostname(): string | null {
    const raw = this.hostinfo[0]
    if (!raw) return null
    const percent = raw.indexOf('%')
    if (percent < 0) return raw.toLowerCase()
    return raw.slice(0, percent).toLowerCase() + raw.slice(percent)
  }

  get port(): number | null {
    const raw = this.hostinfo[1]
    if (raw === null) return null
    if (!/^[0-9]+$/.test(raw)) {
      throw new ValueError(`Port could not be cast to integer value as ${pyRepr(raw)}`)
    }
    const port = Number(raw)
    if (port < 0 || port > 65535) throw new ValueError('Port out of range 0-65535')
    return port
  }
}

const checkBracketedHost = (hostname: string): void => {
  if (hostname.startsWith('v')) {
    if (/^v[a-fA-F0-9]+\..+$/.test(hostname)) return
    throw new ValueError('Invalid IPv6 URL')
  }
  const ip = ipAddressStrict(hostname)
  if (ip.version === 4) throw new ValueError('An IPv4 address cannot be in brackets')
}

const checkNetloc = (netloc: string): void => {
  if (!netloc || /^[\x00-\x7f]*$/.test(netloc)) return
  const normalized = netloc.replace(/[@:#?]/g, '').normalize('NFKC')
  if (normalized !== netloc && /[/?#@:]/.test(normalized))
    throw new ValueError(
      `netloc ${pyRepr(netloc)} contains invalid characters under NFKC normalization`
    )
}

/** Python `urllib.parse.urlsplit` for the ASCII/Unicode URLs the policy handles. */
export function splitUrl(url: string): SplitUrlResult {
  let rest = url
  while (rest.length > 0 && rest.charCodeAt(0) <= 0x20) rest = rest.slice(1)
  rest = rest.replace(/[\t\r\n]/g, '')
  let scheme = ''
  const colon = rest.indexOf(':')
  if (colon > 0 && /^[A-Za-z]$/.test(rest[0]) && /^[A-Za-z0-9+.-]+$/.test(rest.slice(0, colon))) {
    scheme = rest.slice(0, colon).toLowerCase()
    rest = rest.slice(colon + 1)
  }
  let netloc = ''
  if (rest.startsWith('//')) {
    const after = rest.slice(2)
    const end = after.search(/[/?#]/)
    netloc = end < 0 ? after : after.slice(0, end)
    rest = end < 0 ? '' : after.slice(end)
    if (netloc) {
      if (netloc.includes('[') && !netloc.includes(']')) throw new ValueError('Invalid IPv6 URL')
      if (netloc.includes(']') && !netloc.includes('[')) throw new ValueError('Invalid IPv6 URL')
      if (netloc.includes('[')) {
        const lastAt = netloc.lastIndexOf('@')
        const authority = lastAt >= 0 ? netloc.slice(lastAt + 1) : netloc
        const open = authority.indexOf('[')
        if (open > 0) throw new ValueError('Invalid IPv6 URL')
        const close = authority.indexOf(']', open + 1)
        const portPart = authority.slice(close + 1)
        if (portPart && !portPart.startsWith(':')) throw new ValueError('Invalid IPv6 URL')
        checkBracketedHost(authority.slice(open + 1, close))
      }
      checkNetloc(netloc)
    }
  }
  let fragment = ''
  const hash = rest.indexOf('#')
  if (hash >= 0) {
    fragment = rest.slice(hash + 1)
    rest = rest.slice(0, hash)
  }
  let query = ''
  const question = rest.indexOf('?')
  if (question >= 0) {
    query = rest.slice(question + 1)
    rest = rest.slice(0, question)
  }
  return new SplitUrlResult(scheme, netloc, rest, query, fragment)
}

// ------------------------------------------------------------ classification

const V4_CLASSES: ReadonlyArray<readonly [number, number, string]> = [
  [0x00000000, 8, 'unspecified'],
  [0x7f000000, 8, 'loopback'],
  [0x0a000000, 8, 'private'],
  [0xac100000, 12, 'private'],
  [0xc0a80000, 16, 'private'],
  [0x64400000, 10, 'cgnat'],
  [0xa9fe0000, 16, 'link_local'],
  [0xc0000000, 24, 'reserved'],
  [0xe0000000, 4, 'multicast'],
  [0xf0000000, 4, 'reserved']
].map(([base, prefix, name]) => [base as number, prefix as number, name as string] as const)

type V6Net = { base: bigint; prefix: number; name: string }
const v6Base = (...words: number[]): bigint =>
  words.reduce((acc, word) => (acc << 16n) | BigInt(word), 0n)
const v6 = (base: bigint, prefix: number, name: string): V6Net => ({ base, prefix, name })
const V6_CLASSES: readonly V6Net[] = [
  v6(v6Base(0, 0, 0, 0, 0, 0, 0, 0), 128, 'unspecified'),
  v6(v6Base(0, 0, 0, 0, 0, 0, 0, 1), 128, 'loopback'),
  v6(v6Base(0xfc00, 0, 0, 0, 0, 0, 0, 0), 7, 'unique_local'),
  v6(v6Base(0xfe80, 0, 0, 0, 0, 0, 0, 0), 10, 'link_local'),
  v6(v6Base(0xfec0, 0, 0, 0, 0, 0, 0, 0), 10, 'private'),
  v6(v6Base(0xff00, 0, 0, 0, 0, 0, 0, 0), 8, 'multicast'),
  v6(v6Base(0x0100, 0, 0, 0, 0, 0, 0, 0), 64, 'reserved'),
  v6(v6Base(0x2001, 0, 0, 0, 0, 0, 0, 0), 32, 'reserved')
]
const inV6 = (value: bigint, base: bigint, prefix: number): boolean => {
  const shift = BigInt(128 - prefix)
  return value >> shift === base >> shift
}
const IPV4_MAPPED = v6(v6Base(0, 0, 0, 0, 0, 0xffff, 0, 0), 96, '')
const IPV4_COMPATIBLE = v6(v6Base(0, 0, 0, 0, 0, 0, 0, 0), 96, '')
const NAT64 = v6(v6Base(0x0064, 0xff9b, 0, 0, 0, 0, 0, 0), 96, '')
const GLOBAL_UNICAST = v6(v6Base(0x2000, 0, 0, 0, 0, 0, 0, 0), 3, '')
const SIX_TO_FOUR = v6(v6Base(0x2002, 0, 0, 0, 0, 0, 0, 0), 16, '')

const classifyIPv4 = (value: number): string | null => {
  for (const [base, prefix, name] of V4_CLASSES) {
    const shift = 32 - prefix
    if (value >>> shift === base >>> shift) return name
  }
  return null
}

const embeddedIpv4 = (ip: IPAddress): IPAddress | null => {
  if (
    inV6(ip.value, IPV4_MAPPED.base, IPV4_MAPPED.prefix) ||
    inV6(ip.value, NAT64.base, NAT64.prefix)
  )
    return ipv4FromNumber(Number(ip.value & 0xffffffffn))
  if (inV6(ip.value, IPV4_COMPATIBLE.base, IPV4_COMPATIBLE.prefix) && ip.value > 1n)
    return ipv4FromNumber(Number(ip.value & 0xffffffffn))
  if (inV6(ip.value, SIX_TO_FOUR.base, SIX_TO_FOUR.prefix)) return ip.sixToFour
  return null
}

/** Special-use class of an address, or `null` when public. Throws ValueError for non-addresses. */
export function classifyAddress(address: string | IPAddress): string | null {
  const ip = typeof address === 'string' ? ipAddressStrict(address) : address
  if (ip.version === 6) {
    const embedded = embeddedIpv4(ip)
    if (embedded !== null) return classifyAddress(embedded)
    for (const network of V6_CLASSES)
      if (inV6(ip.value, network.base, network.prefix)) return network.name
    return inV6(ip.value, GLOBAL_UNICAST.base, GLOBAL_UNICAST.prefix) ? null : 'reserved'
  }
  return classifyIPv4(Number(ip.value))
}

// ------------------------------------------------------------ decisions, patterns, policy

export class Decision {
  readonly allowed: boolean
  readonly code: string
  readonly reason: string

  constructor(allowed: boolean, code: string, reason: string) {
    this.allowed = allowed
    this.code = code
    this.reason = reason
  }

  toString(): string {
    return `${this.code}: ${this.reason}`
  }
}

export const ALLOWED = Object.freeze(new Decision(true, 'ok', 'allowed'))

const deny = (code: string, reason: string): Decision => new Decision(false, code, reason)

export class HostPattern {
  readonly host: string
  readonly wildcard: boolean
  readonly port: number | null

  constructor(host: string, wildcard = false, port: number | null = null) {
    this.host = host
    this.wildcard = wildcard
    this.port = port
  }

  static parse(text: string): HostPattern {
    const raw = pyStripText(text)
    let host = raw
    let port: number | null = null
    if (raw.startsWith('[')) {
      const end = raw.indexOf(']')
      if (end < 0) throw new ValueError(`invalid host pattern ${pyRepr(text)}`)
      host = raw.slice(0, end + 1)
      const rest = raw.slice(end + 1)
      if (rest) port = parsePort(rest.startsWith(':') ? rest.slice(1) : rest, text)
    } else if (raw.split(':').length - 1 === 1) {
      const index = raw.indexOf(':')
      host = raw.slice(0, index)
      port = parsePort(raw.slice(index + 1), text)
    }
    const wildcard = host.startsWith('*.')
    if (wildcard) host = host.slice(2)
    if (host.includes('*')) throw new ValueError(`invalid host pattern ${pyRepr(text)}`)
    const normal = normalizeHost(host)
    if (wildcard && parseIp(normal) !== null)
      throw new ValueError(`wildcard over an IP address in ${pyRepr(text)}`)
    return new HostPattern(normal, wildcard, port)
  }

  get text(): string {
    let host = this.wildcard ? `*.${this.host}` : this.host
    if (this.port === null) return host
    if (host.includes(':')) host = `[${host}]`
    return `${host}:${this.port}`
  }

  matches(host: string, port: number): boolean {
    if (this.port !== null && this.port !== port) return false
    let normal: string
    try {
      normal = normalizeHost(host)
    } catch {
      return false
    }
    if (this.wildcard) return normal.endsWith(`.${this.host}`)
    return normal === this.host
  }

  toString(): string {
    return this.text
  }
}

const parsePort = (text: string, pattern: string): number => {
  if (!pyIsDigitString(text))
    throw new ValueError(`invalid port in host pattern ${pyRepr(pattern)}`)
  const status = pyIntStatus(text)
  if (!status.accepted) throw new ValueError(status.errorMessage)
  if (!(status.value > 0 && status.value < 65536))
    throw new ValueError(`invalid port in host pattern ${pyRepr(pattern)}`)
  return status.value
}

export type NetworkPolicyInit = {
  allowHosts?: readonly (string | HostPattern)[]
  blockHosts?: readonly (string | HostPattern)[]
  allowLoopback?: boolean
  allowPrivate?: boolean
  externalCheck?: ExternalCheck | null
}

const parsePatterns = (entries: readonly (string | HostPattern)[]): readonly HostPattern[] =>
  entries.map((entry) => (entry instanceof HostPattern ? entry : HostPattern.parse(entry)))

const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

export class NetworkPolicy {
  readonly allowHosts: readonly HostPattern[]
  readonly blockHosts: readonly HostPattern[]
  readonly allowLoopback: boolean
  readonly allowPrivate: boolean
  readonly externalCheck: ExternalCheck | null

  constructor(init: NetworkPolicyInit = {}) {
    this.allowHosts = parsePatterns(init.allowHosts ?? [])
    this.blockHosts = parsePatterns(init.blockHosts ?? [])
    this.allowLoopback = init.allowLoopback ?? false
    this.allowPrivate = init.allowPrivate ?? false
    this.externalCheck = init.externalCheck ?? null
    Object.freeze(this)
  }

  withExternalCheck(check: ExternalCheck | null): NetworkPolicy {
    return new NetworkPolicy({
      allowHosts: this.allowHosts,
      blockHosts: this.blockHosts,
      allowLoopback: this.allowLoopback,
      allowPrivate: this.allowPrivate,
      externalCheck: check
    })
  }

  checkUrl(url: string): Decision {
    if (CONTROL.test(url)) return deny('control_char', 'the URL contains control characters')
    if (pyStripText(url).toLowerCase() === 'about:blank') return ALLOWED
    let parts: SplitUrlResult
    let hostname: string | null
    try {
      parts = splitUrl(pyStripText(url))
      hostname = parts.hostname
    } catch {
      return deny('malformed', 'the URL cannot be parsed')
    }
    const scheme = parts.scheme.toLowerCase()
    if (!Object.prototype.hasOwnProperty.call(WEB_SCHEMES, scheme))
      return deny('scheme', `only http and https URLs are allowed, not ${pyRepr(url)}`)
    if (parts.username !== null || parts.password !== null)
      return deny('credentials', 'URLs with embedded credentials are refused')
    let port: number | null
    try {
      port = parts.port
    } catch {
      port = 0
    }
    if (port === 0) return deny('malformed', 'the URL has an invalid port')
    port = port ?? WEB_SCHEMES[scheme]
    if (!hostname) return deny('malformed', 'the URL has no host')
    const decision = this.checkHost(hostname, port)
    if (decision.allowed && parseIp(hostname) !== null) return this.checkAddress(hostname, port)
    return decision
  }

  checkHost(host: string, port: number): Decision {
    let normal: string
    try {
      normal = normalizeHost(host)
    } catch {
      return deny('malformed', 'the host name is not valid')
    }
    if (this.blockHosts.some((pattern) => pattern.matches(normal, port)))
      return deny('blocked_host', `${normal} is in block_hosts`)
    if (
      this.allowHosts.length > 0 &&
      !this.allowHosts.some((pattern) => pattern.matches(normal, port))
    )
      return deny('not_allowed_host', `${normal} is not in allow_hosts`)
    if (this.externalCheck !== null) {
      let verdict: string | null
      try {
        verdict = this.externalCheck(normal, port)
      } catch (error) {
        return deny('external', `the external network check failed: ${errorText(error)}`)
      }
      if (verdict !== null && verdict !== undefined)
        return deny('external', `${normal} denied: ${verdict}`)
    }
    return ALLOWED
  }

  checkAddress(address: string | IPAddress, port: number | null = null): Decision {
    let kind: string | null
    try {
      kind = classifyAddress(address)
    } catch {
      return deny('malformed', `${pyRepr(address)} is not an IP address`)
    }
    const same = plainIp(address)
    for (const pattern of this.blockHosts) {
      const literal = parseIp(pattern.host)
      if (literal === null || !plainIp(literal).equals(same)) continue
      if (pattern.port === null || pattern.port === port)
        return deny(
          'blocked_host',
          `address ${String(address)} is in block_hosts (${pattern.text})`
        )
    }
    if (kind === null) return ALLOWED
    const flag = FLAG_CLASSES[kind]
    if (flag !== undefined) {
      const enabled =
        flag === 'allow_loopback'
          ? this.allowLoopback
          : flag === 'allow_private'
            ? this.allowPrivate
            : false
      if (enabled) return ALLOWED
    }
    const hint = flag ? ` (set ${flag} to permit)` : ''
    return deny(kind, `address ${String(address)} is ${kind.replace(/_/g, '-')}${hint}`)
  }
}
