/* eslint-disable no-control-regex -- KT control character ranges are intentional. */
/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/secrets.py` and the host
 * normalization helpers used from `src/kohakuterrarium/browser/policy.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Pure browser-secret handling: env-var named secrets, allowed web origins, and redaction of raw /
 * encoded spellings. No Electron, CDP, fs, network or config reads; values are read from
 * `process.env` at call time. `MappingProxyType` becomes ReadonlyMap/frozen entries; Python
 * code-point length and string semantics are preserved explicitly.
 */

import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { ConfigError, NotFoundError } from './agentThreadBrowserErrors'
import {
  MIN_REDACT_LENGTH,
  REDACTED,
  valueForms,
  redactWithEntries,
  type RedactEntry
} from './agentThreadBrowserRedaction'
export { MIN_REDACT_LENGTH, REDACTED, valueForms } from './agentThreadBrowserRedaction'

const cpArray = (text: string): string[] => Array.from(text)

/** Python `len()` for strings (Unicode code points, not UTF-16 units). */
const cpLen = (text: string): number => cpArray(text).length

const PY_SPACE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x09, 0x0d],
  [0x1c, 0x20],
  [0x85, 0x85],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000]
]

const inRanges = (ranges: ReadonlyArray<readonly [number, number]>, cp: number): boolean => {
  let low = 0
  let high = ranges.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    if (cp < ranges[mid][0]) high = mid - 1
    else if (cp > ranges[mid][1]) low = mid + 1
    else return true
  }
  return false
}

const isPySpaceCp = (cp: number): boolean => inRanges(PY_SPACE_RANGES, cp)

// Python int() strips Unicode spaces but not the four ASCII information separators 0x1c-0x1f.
const PY_INT_SPACE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x09, 0x0d],
  [0x20, 0x20],
  [0x85, 0x85],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000]
]

const stripIntWhitespace = (text: string): string => {
  let start = 0
  let end = text.length
  while (start < end && inRanges(PY_INT_SPACE_RANGES, text.charCodeAt(start))) start += 1
  while (end > start && inRanges(PY_INT_SPACE_RANGES, text.charCodeAt(end - 1))) end -= 1
  return text.slice(start, end)
}

/** Python `str.strip()` using Python's Unicode whitespace set (all whitespace is BMP). */
export const pyStripText = (text: string): string => {
  let start = 0
  let end = text.length
  while (start < end && isPySpaceCp(text.charCodeAt(start))) start += 1
  while (end > start && isPySpaceCp(text.charCodeAt(end - 1))) end -= 1
  return text.slice(start, end)
}

// Python `str.isdigit()` ranges (Unicode decimal digits plus digit-valued number forms).
const PY_DIGIT_RANGES = (
  '30-39|b2-b3|b9|660-669|6f0-6f9|7c0-7c9|966-96f|9e6-9ef|a66-a6f|ae6-aef|b66-b6f|be6-bef|' +
  'c66-c6f|ce6-cef|d66-d6f|de6-def|e50-e59|ed0-ed9|f20-f29|1040-1049|1090-1099|1369-1371|' +
  '17e0-17e9|1810-1819|1946-194f|19d0-19da|1a80-1a89|1a90-1a99|1b50-1b59|1bb0-1bb9|' +
  '1c40-1c49|1c50-1c59|2070|2074-2079|2080-2089|2460-2468|2474-247c|2488-2490|24ea|' +
  '24f5-24fd|24ff|2776-277e|2780-2788|278a-2792|a620-a629|a8d0-a8d9|a900-a909|a9d0-a9d9|' +
  'a9f0-a9f9|aa50-aa59|abf0-abf9|ff10-ff19|104a0-104a9|10a40-10a43|10d30-10d39|10e60-10e68|' +
  '11052-1105a|11066-1106f|110f0-110f9|11136-1113f|111d0-111d9|112f0-112f9|11450-11459|' +
  '114d0-114d9|11650-11659|116c0-116c9|11730-11739|118e0-118e9|11950-11959|11c50-11c59|' +
  '11d50-11d59|11da0-11da9|11f50-11f59|16a60-16a69|16ac0-16ac9|16b50-16b59|1d7ce-1d7ff|' +
  '1e140-1e149|1e2f0-1e2f9|1e4f0-1e4f9|1e950-1e959|1f100-1f10a|1fbf0-1fbf9'
)
  .split('|')
  .map((part) => {
    const [start, end] = part.split('-')
    return [parseInt(start, 16), parseInt(end ?? start, 16)] as const
  })

// Python Unicode decimal digit (Nd) block starts: cp - start gives 0..9.
const PY_ND_BLOCKS = [
  0x30, 0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6,
  0xe50, 0xed0, 0xf20, 0x1040, 0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50,
  0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0, 0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10, 0x104a0,
  0x10d30, 0x11066, 0x110f0, 0x11136, 0x111d0, 0x112f0, 0x11450, 0x114d0, 0x11650, 0x116c0, 0x11730,
  0x118e0, 0x11950, 0x11c50, 0x11d50, 0x11da0, 0x11f50, 0x16a60, 0x16ac0, 0x16b50, 0x1d7ce, 0x1d7d8,
  0x1d7e2, 0x1d7ec, 0x1d7f6, 0x1e140, 0x1e2f0, 0x1e4f0, 0x1e950, 0x1fbf0
]

export const pyIsDigitString = (text: string): boolean => {
  if (text === '') return false
  for (const ch of text) {
    if (!inRanges(PY_DIGIT_RANGES, ch.codePointAt(0)!)) return false
  }
  return true
}

const INT_MAX_STR_DIGITS = 4300

const ndDigitValue = (cp: number): number => {
  let low = 0
  let high = PY_ND_BLOCKS.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const start = PY_ND_BLOCKS[mid]
    if (cp < start) high = mid - 1
    else if (cp > start + 9) low = mid + 1
    else return cp - start
  }
  return -1
}

export type PyIntStatus =
  { accepted: true; value: number } | { accepted: false; errorMessage: string }

/** Python 3.13 `int(text)` status (decimal digits, sign, underscores, 4300-digit limit). */
export const pyIntStatus = (text: string): PyIntStatus => {
  const trimmed = stripIntWhitespace(text)
  const invalid = {
    accepted: false as const,
    errorMessage: `invalid literal for int() with base 10: ${pyRepr(text)}`
  }
  let index = 0
  let sign = 1
  if (index < trimmed.length && (trimmed[index] === '+' || trimmed[index] === '-')) {
    if (trimmed[index] === '-') sign = -1
    index += 1
  }
  if (index >= trimmed.length) return invalid
  let digits = 0
  let previousDigit = false
  let value = 0n
  let tooLong = false
  while (index < trimmed.length) {
    if (trimmed[index] === '_') {
      if (!previousDigit || index === trimmed.length - 1) return invalid
      previousDigit = false
      index += 1
      continue
    }
    const cp = trimmed.codePointAt(index)!
    const digit = ndDigitValue(cp)
    if (digit < 0) return invalid
    index += cp > 0xffff ? 2 : 1
    digits += 1
    previousDigit = true
    if (digits > INT_MAX_STR_DIGITS) tooLong = true
    else value = value * 10n + BigInt(digit)
  }
  if (digits === 0 || !previousDigit) return invalid
  if (tooLong) {
    return {
      accepted: false,
      errorMessage:
        `Exceeds the limit (${INT_MAX_STR_DIGITS} digits) for integer string conversion: ` +
        `value has ${digits} digits; use sys.set_int_max_str_digits() to increase the limit`
    }
  }
  const signed = sign < 0 ? -value : value
  return { accepted: true, value: Number(signed) }
}

/** Python `int(text)` for a stripped, digit-like string; throws ValueError-like text. */
export const pyParseInt = (text: string): number => {
  const result = pyIntStatus(text)
  if (!result.accepted) throw new Error(result.errorMessage)
  return result.value
}

const PY_REPR_NONPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u
const isPyPrintable = (ch: string): boolean => ch === ' ' || !PY_REPR_NONPRINTABLE.test(ch)

/** Python `repr()` for the scalar values used in messages (None/bool/number/str). */
export const pyRepr = (value: unknown): string => {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value !== 'string') return String(value)
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const ch of cpArray(value)) {
    const cp = ch.codePointAt(0)!
    if (ch === quote) out += `\\${quote}`
    else if (ch === '\\') out += '\\\\'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (cp < 0x20 || cp === 0x7f || !isPyPrintable(ch)) {
      if (cp < 0x100) out += `\\x${cp.toString(16).padStart(2, '0')}`
      else if (cp < 0x10000) out += `\\u${cp.toString(16).padStart(4, '0')}`
      else out += `\\U${cp.toString(16).padStart(8, '0')}`
    } else out += ch
  }
  return out + quote
}

/** Python `str(value)` for message interpolation of non-string keys. */
const pyStr = (value: unknown): string => {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

export const SPEC_KEYS = ['env', 'origins'] as const
export const DEFAULT_PORTS: Readonly<Record<string, number>> = Object.freeze({
  http: 80,
  https: 443
})
export const SHAPE = "{env: VAR_NAME, origins: ['https://site.example']}"

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const CONTROL_PATTERN = /[\x00-\x1f\x7f]/
const LABEL_PATTERN = /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?|[a-z0-9_])$/

type UrlParts = {
  scheme: string
  path: string
  username: string | null
  password: string | null
  hostname: string | null
  portRaw: string | null
}

const splitUrl = (raw: string): UrlParts => {
  let scheme = ''
  let rest = raw
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(raw)
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase()
    rest = raw.slice(schemeMatch[0].length)
  }
  let netloc = ''
  if (rest.startsWith('//')) {
    const after = rest.slice(2)
    const end = after.search(/[/?#]/)
    netloc = end < 0 ? after : after.slice(0, end)
    rest = end < 0 ? '' : after.slice(end)
  }
  const pathEnd = rest.search(/[?#]/)
  const path = pathEnd < 0 ? rest : rest.slice(0, pathEnd)
  let username: string | null = null
  let password: string | null = null
  let hostport = netloc
  const at = netloc.lastIndexOf('@')
  if (at >= 0) {
    const userinfo = netloc.slice(0, at)
    hostport = netloc.slice(at + 1)
    const colon = userinfo.indexOf(':')
    if (colon >= 0) {
      username = userinfo.slice(0, colon)
      password = userinfo.slice(colon + 1)
    } else {
      username = userinfo
    }
  }
  let hostRaw: string | null = null
  let portRaw: string | null = null
  if (hostport.startsWith('[')) {
    const close = hostport.indexOf(']')
    if (close < 0) throw new Error('Invalid IPv6 URL')
    hostRaw = hostport.slice(1, close)
    const after = hostport.slice(close + 1)
    if (after.startsWith(':')) portRaw = after.slice(1)
    else if (after !== '') throw new Error('Invalid IPv6 URL')
  } else if (hostport !== '') {
    const colon = hostport.lastIndexOf(':')
    if (colon >= 0) {
      hostRaw = hostport.slice(0, colon)
      portRaw = hostport.slice(colon + 1)
    } else {
      hostRaw = hostport
    }
  }
  const hostname = hostRaw === null || hostRaw === '' ? null : hostRaw.toLowerCase()
  return { scheme, path, username, password, hostname, portRaw }
}

const parseIp = (host: string): { version: 4 | 6; canonical: string } | null => {
  let text = pyStripText(host)
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1)
  const ipv6 = text.replace(/%.*$/, '')
  if (isIP(ipv6) === 6) {
    let canonical = new URL(`http://[${ipv6}]/`).hostname
    canonical = canonical.slice(1, -1)
    // Python policy.canonical_ip renders IPv4-mapped IPv6 as ::ffff:a.b.c.d.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical)
    if (mapped) {
      const hi = parseInt(mapped[1], 16)
      const lo = parseInt(mapped[2], 16)
      const value = ((hi << 16) | lo) >>> 0
      canonical = `::ffff:${(value >>> 24) & 255}.${(value >>> 16) & 255}.${(value >>> 8) & 255}.${value & 255}`
    }
    return { version: 6, canonical }
  }
  if (
    /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(text) &&
    text.split('.').every((part) => Number(part) <= 255)
  ) {
    return {
      version: 4,
      canonical: text
        .split('.')
        .map((part) => String(Number(part)))
        .join('.')
    }
  }
  return null
}

const normalizeHost = (host: string): string => {
  const ip = parseIp(host)
  if (ip) return ip.canonical
  let text = pyStripText(host).toLowerCase()
  if (text.endsWith('.')) text = text.slice(0, -1)
  if (text === '' || CONTROL_PATTERN.test(text)) throw new Error(`invalid host ${pyRepr(host)}`)
  const ascii = domainToASCII(text).toLowerCase()
  if (ascii === '' || ascii.endsWith('.')) throw new Error(`invalid host ${pyRepr(host)}`)
  if (!ascii.split('.').every((label) => LABEL_PATTERN.test(label)))
    throw new Error(`invalid host ${pyRepr(host)}`)
  return ascii
}

const partsPort = (parts: UrlParts): number | null => {
  if (parts.portRaw === null || parts.portRaw === '') return null
  if (!/^[0-9]+$/.test(parts.portRaw))
    throw new Error(`Port could not be cast to integer value as '${parts.portRaw}'`)
  const port = Number(parts.portRaw)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
    throw new Error('Port out of range 0-65535')
  return port
}

const originOf = (parts: UrlParts): string => {
  const scheme = parts.scheme.toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') throw new Error('the scheme must be http or https')
  if (!parts.hostname) throw new Error('there is no host')
  let host = normalizeHost(parts.hostname)
  if (host.includes(':')) host = `[${host}]`
  const port = partsPort(parts)
  if (port !== null && port !== DEFAULT_PORTS[scheme]) return `${scheme}://${host}:${port}`
  return `${scheme}://${host}`
}

/**
 * The normalised origin a secret option names: `scheme://host[:port]`.
 * Raises ConfigError for anything else: a path, query or fragment, credentials, a wildcard, or a
 * scheme other than http and https.
 */
export function parseOrigin(text: unknown): string {
  if (typeof text !== 'string' || pyStripText(text) === '')
    throw new ConfigError(`${pyRepr(text)} is not an origin like 'https://site.example'`)
  const raw = pyStripText(text)
  if (raw.includes('*')) throw new ConfigError(`origin ${pyRepr(raw)}: wildcards are not supported`)
  try {
    const parts = splitUrl(raw)
    if ((parts.path !== '' && parts.path !== '/') || raw.includes('?') || raw.includes('#'))
      throw new Error('give only scheme, host and port, without a path')
    if (parts.username !== null || parts.password !== null)
      throw new Error('credentials are not allowed')
    return originOf(parts)
  } catch (error) {
    throw new ConfigError(`origin ${pyRepr(raw)}: ${(error as Error).message}`)
  }
}

/** The normalised origin of an http(s) page URL; `null` for any other URL. */
export function webOrigin(url: string): string | null {
  if (typeof url !== 'string') return null
  try {
    return originOf(splitUrl(url))
  } catch {
    return null
  }
}

type MappingLike = ReadonlyMap<unknown, unknown> | Readonly<Record<string, unknown>>

const isMapping = (value: unknown): value is MappingLike =>
  value instanceof Map || (typeof value === 'object' && value !== null && !Array.isArray(value))

const mappingEntries = (value: MappingLike): Array<[unknown, unknown]> =>
  value instanceof Map ? [...value.entries()] : Object.entries(value)

const mappingGet = (value: MappingLike, key: string): unknown =>
  value instanceof Map ? value.get(key) : value[key]

export type SecretSpec = Readonly<{ env: string; origins: readonly string[] }>

const buildSpec = (name: unknown, value: unknown): SecretSpec => {
  if (!isMapping(value)) throw new ConfigError(`secret ${pyRepr(name)} must be a mapping ${SHAPE}`)
  const extra = mappingEntries(value)
    .map(([key]) => pyStr(key))
    .filter((key) => !(SPEC_KEYS as readonly string[]).includes(key))
    .sort((a, b) => {
      const left = cpArray(a)
      const right = cpArray(b)
      for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
        const diff = left[index].codePointAt(0)! - right[index].codePointAt(0)!
        if (diff !== 0) return diff
      }
      return left.length - right.length
    })
  if (extra.length > 0)
    throw new ConfigError(`secret ${pyRepr(name)}: unknown key(s) ${extra.join(', ')}`)
  const variable = mappingGet(value, 'env')
  if (typeof variable !== 'string' || !ENV_VAR_PATTERN.test(pyStripText(variable)))
    throw new ConfigError(
      `secret ${pyRepr(name)}: env must name an environment variable, like SHOP_PW`
    )
  const origins = mappingGet(value, 'origins')
  if (!Array.isArray(origins) || origins.length === 0)
    throw new ConfigError(
      `secret ${pyRepr(name)}: origins must be a non-empty list of web origins ` +
        "it may be typed into, like ['https://site.example']"
    )
  const parsed: string[] = []
  for (const entry of origins) {
    let origin: string
    try {
      origin = parseOrigin(entry)
    } catch (error) {
      throw new ConfigError(`secret ${pyRepr(name)}: ${(error as Error).message}`)
    }
    if (!parsed.includes(origin)) parsed.push(origin)
  }
  return Object.freeze({ env: pyStripText(variable), origins: Object.freeze(parsed) })
}

/**
 * Validated, normalised secret options; raises ConfigError. The returned ReadonlyMap and its
 * entries are snapshots, independent of the source mapping (KT MappingProxyType semantics).
 */
export function parseSecrets(value: unknown): ReadonlyMap<string, SecretSpec> {
  if (!isMapping(value)) throw new ConfigError(`secrets must map secret names to ${SHAPE}`)
  const parsed = new Map<string, SecretSpec>()
  for (const [name, rawSpec] of mappingEntries(value)) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name))
      throw new ConfigError(`invalid secret name ${pyRepr(name)}`)
    parsed.set(name, buildSpec(name, rawSpec))
  }
  return parsed
}

/** Secret names to environment variables and allowed origins, resolved at call time. */
export class SecretStore {
  private readonly variables: ReadonlyMap<string, string>
  private readonly originLists: ReadonlyMap<string, readonly string[]>

  constructor(specs: unknown) {
    const parsed = parseSecrets(specs)
    const variables = new Map<string, string>()
    const origins = new Map<string, readonly string[]>()
    for (const [name, spec] of parsed) {
      variables.set(name, spec.env)
      origins.set(name, spec.origins)
    }
    this.variables = variables
    this.originLists = origins
  }

  /** The configured secret names. */
  get names(): readonly string[] {
    return Object.freeze([...this.variables.keys()])
  }

  has(name: unknown): boolean {
    return typeof name === 'string' && this.variables.has(name)
  }

  /** The origins secret `name` may be typed into; empty for an unknown name. */
  origins(name: string): readonly string[] {
    return this.originLists.get(name) ?? Object.freeze([])
  }

  /** Whether secret `name` may be typed into a document of `origin`. */
  allows(name: string, origin: string | null | undefined): boolean {
    return origin !== null && origin !== undefined && this.origins(name).includes(origin)
  }

  /** The current value of secret `name`; errors name the secret, never a value. */
  resolve(name: string): string {
    const variable = this.variables.get(name)
    if (variable === undefined) throw new NotFoundError(`unknown secret ${pyRepr(name)}`)
    const value = process.env[variable]
    if (!value)
      throw new ConfigError(
        `secret ${pyRepr(name)} is unavailable: environment variable ` +
          `${variable} is unset or empty`
      )
    if (cpLen(value) < MIN_REDACT_LENGTH)
      throw new ConfigError(
        `secret ${pyRepr(name)} is shorter than ${MIN_REDACT_LENGTH} characters ` +
          'and could not be redacted'
      )
    return value
  }

  entries(extra: Iterable<string> = []): RedactEntry[] {
    const entries: RedactEntry[] = []
    for (const [name, variable] of this.variables) {
      const value = process.env[variable]
      if (value) entries.push({ value, label: `[secret:${name}]` })
    }
    for (const value of extra) entries.push({ value, label: REDACTED })
    return entries
  }

  /**
   * Replace secret values with `[secret:<name>]` and `extra` values with `[redacted]`.
   * Raw and encoded spellings are replaced; values shorter than MIN_REDACT_LENGTH are left alone;
   * longer values win where values overlap.
   */
  redact(text: string, extra: Iterable<string> = []): string {
    return redactWithEntries(text, this.entries(extra))
  }
}
