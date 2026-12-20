/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/options.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Browser session options: defaults, validation and normalisation. Python `os.PathLike` /
 * `os.fspath` maps to the injected `PathLike` structural interface (`fspath()`); no environment
 * or filesystem access happens here. Python `MappingProxyType` and frozen tuples become frozen
 * objects/arrays (strict-mode assignment raises TypeError).
 */

import { ConfigError, ValueError } from './agentThreadBrowserErrors'
import { HostPattern, NetworkPolicy, type ExternalCheck } from './agentThreadBrowserPolicy'
import { PyFloatNumber } from './agentThreadBrowserPyJson'
import {
  parseSecrets,
  pyIntStatus,
  pyRepr,
  pyStripText,
  type SecretSpec
} from './agentThreadBrowserSecrets'

export const VIEWPORT_WIDTH = Object.freeze([320, 7680] as const)
export const VIEWPORT_HEIGHT = Object.freeze([200, 4320] as const)
export const TIMEOUT_RANGE = Object.freeze([0.0, 3600.0] as const)
export const IDLE_CLOSE_RANGE = Object.freeze([0.0, 86400.0] as const)
export const SNAPSHOT_CHARS_RANGE = Object.freeze([1000, 1_000_000] as const)

/** Python `os.PathLike` / `os.fspath` replacement for option text values. */
export interface PathLike {
  fspath(): string
}

const PY_ND_BLOCKS = [
  0x30, 0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6,
  0xe50, 0xed0, 0xf20, 0x1040, 0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50,
  0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0, 0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10, 0x104a0,
  0x10d30, 0x11066, 0x110f0, 0x11136, 0x111d0, 0x112f0, 0x11450, 0x114d0, 0x11650, 0x116c0, 0x11730,
  0x118e0, 0x11950, 0x11c50, 0x11d50, 0x11da0, 0x11f50, 0x16a60, 0x16ac0, 0x16b50, 0x1d7ce, 0x1d7d8,
  0x1d7e2, 0x1d7ec, 0x1d7f6, 0x1e140, 0x1e2f0, 0x1e4f0, 0x1e950, 0x1fbf0
]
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

const isPySpaceChar = (ch: string): boolean => inRanges(PY_SPACE_RANGES, ch.codePointAt(0)!)

const isPyNdChar = (ch: string): boolean => {
  const cp = ch.codePointAt(0)!
  let low = 0
  let high = PY_ND_BLOCKS.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const start = PY_ND_BLOCKS[mid]
    if (cp < start) high = mid - 1
    else if (cp > start + 9) low = mid + 1
    else return true
  }
  return false
}

const isPyInt = (value: unknown): value is number | bigint =>
  typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value))

const pyStr = (value: unknown): string => {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

const compareCodePoints = (left: string, right: string): number => {
  const a = Array.from(left)
  const b = Array.from(right)
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const diff = a[index].codePointAt(0)! - b[index].codePointAt(0)!
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

const fail = (key: unknown, message: string): ConfigError =>
  new ConfigError(`browser option ${pyRepr(key)}: ${message}`)

export type BrowserOptionsInit = {
  headless?: boolean
  channel?: string | null
  executablePath?: string | null
  viewport?: readonly [number, number]
  profileDir?: string | null
  allowHosts?: readonly string[]
  blockHosts?: readonly string[]
  allowLoopback?: boolean
  allowPrivate?: boolean
  secrets?: Readonly<Record<string, SecretSpec>>
  navTimeoutS?: number
  actionTimeoutS?: number
  snapshotMaxChars?: number
  idleCloseS?: number
}

const emptySecrets = (): Readonly<Record<string, SecretSpec>> =>
  Object.freeze(Object.create(null) as Record<string, SecretSpec>)

export class BrowserOptions {
  readonly headless: boolean
  readonly channel: string | null
  readonly executablePath: string | null
  readonly viewport: readonly [number, number]
  readonly profileDir: string | null
  readonly allowHosts: readonly string[]
  readonly blockHosts: readonly string[]
  readonly allowLoopback: boolean
  readonly allowPrivate: boolean
  readonly secrets: Readonly<Record<string, SecretSpec>>
  readonly navTimeoutS: number
  readonly actionTimeoutS: number
  readonly snapshotMaxChars: number
  readonly idleCloseS: number

  constructor(init: BrowserOptionsInit = {}) {
    this.headless = init.headless ?? true
    this.channel = init.channel ?? null
    this.executablePath = init.executablePath ?? null
    this.viewport = Object.freeze([...(init.viewport ?? [1280, 800])] as [number, number])
    this.profileDir = init.profileDir ?? null
    this.allowHosts = Object.freeze([...(init.allowHosts ?? [])])
    this.blockHosts = Object.freeze([...(init.blockHosts ?? [])])
    this.allowLoopback = init.allowLoopback ?? false
    this.allowPrivate = init.allowPrivate ?? false
    this.secrets = init.secrets ?? emptySecrets()
    this.navTimeoutS = init.navTimeoutS ?? 30.0
    this.actionTimeoutS = init.actionTimeoutS ?? 5.0
    this.snapshotMaxChars = init.snapshotMaxChars ?? 20000
    this.idleCloseS = init.idleCloseS ?? 600.0
    Object.freeze(this)
  }

  /** Validate and normalise a plain options mapping; raises ConfigError. */
  static fromMapping(data: unknown = null): BrowserOptions {
    if (data === null || data === undefined) return new BrowserOptions()
    const isMap = data instanceof Map
    if (
      !isMap &&
      (typeof data !== 'object' || Array.isArray(data) || data instanceof PyFloatNumber)
    ) {
      throw new ConfigError('browser options must be a mapping')
    }
    const entries: Array<[unknown, unknown]> = isMap
      ? [...(data as Map<unknown, unknown>).entries()]
      : Object.entries(data as Record<string, unknown>)
    const unknown = entries
      .map(([key]) => key)
      .filter(
        (key) => typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(PARSERS, key)
      )
      .map((key) => pyStr(key))
      .sort(compareCodePoints)
    if (unknown.length > 0)
      throw new ConfigError(`unknown browser option(s): ${unknown.join(', ')}`)
    const parsed: BrowserOptionsInit = {}
    for (const [key, value] of entries) {
      const name = key as string
      const result = PARSERS[name](name, value)
      switch (name) {
        case 'headless':
          parsed.headless = result as boolean
          break
        case 'channel':
          parsed.channel = result as string | null
          break
        case 'executable_path':
          parsed.executablePath = result as string | null
          break
        case 'viewport':
          parsed.viewport = result as readonly [number, number]
          break
        case 'profile_dir':
          parsed.profileDir = result as string | null
          break
        case 'allow_hosts':
          parsed.allowHosts = result as readonly string[]
          break
        case 'block_hosts':
          parsed.blockHosts = result as readonly string[]
          break
        case 'allow_loopback':
          parsed.allowLoopback = result as boolean
          break
        case 'allow_private':
          parsed.allowPrivate = result as boolean
          break
        case 'secrets':
          parsed.secrets = result as Readonly<Record<string, SecretSpec>>
          break
        case 'nav_timeout_s':
          parsed.navTimeoutS = result as number
          break
        case 'action_timeout_s':
          parsed.actionTimeoutS = result as number
          break
        case 'snapshot_max_chars':
          parsed.snapshotMaxChars = result as number
          break
        case 'idle_close_s':
          parsed.idleCloseS = result as number
          break
      }
    }
    return new BrowserOptions(parsed)
  }

  /** The NetworkPolicy these options describe. */
  networkPolicy(externalCheck: ExternalCheck | null = null): NetworkPolicy {
    return new NetworkPolicy({
      allowHosts: this.allowHosts,
      blockHosts: this.blockHosts,
      allowLoopback: this.allowLoopback,
      allowPrivate: this.allowPrivate,
      externalCheck
    })
  }
}

const parseBool = (key: unknown, value: unknown): boolean => {
  if (typeof value !== 'boolean') throw fail(key, 'must be true or false')
  return value
}

const parseOptionalText = (key: unknown, value: unknown): string | null => {
  if (value === null || value === undefined) return null
  if (
    typeof value === 'object' &&
    value !== null &&
    'fspath' in value &&
    typeof (value as { fspath?: unknown }).fspath === 'function'
  ) {
    value = (value as PathLike).fspath()
  }
  if (typeof value !== 'string' || !pyStripText(value))
    throw fail(key, 'must be a non-empty string')
  return pyStripText(value)
}

const matchViewportText = (value: string): readonly [number, number] | null => {
  const chars = Array.from(value)
  let index = 0
  while (index < chars.length && isPySpaceChar(chars[index])) index += 1
  const readDigits = (): string | null => {
    const start = index
    while (index < chars.length && isPyNdChar(chars[index])) index += 1
    return index > start ? chars.slice(start, index).join('') : null
  }
  const widthText = readDigits()
  if (widthText === null) return null
  while (index < chars.length && isPySpaceChar(chars[index])) index += 1
  if (index >= chars.length || (chars[index] !== 'x' && chars[index] !== 'X')) return null
  index += 1
  while (index < chars.length && isPySpaceChar(chars[index])) index += 1
  const heightText = readDigits()
  if (heightText === null) return null
  while (index < chars.length && isPySpaceChar(chars[index])) index += 1
  if (index !== chars.length) return null
  const width = pyIntStatus(widthText)
  if (!width.accepted) throw new ValueError(width.errorMessage)
  const height = pyIntStatus(heightText)
  if (!height.accepted) throw new ValueError(height.errorMessage)
  return [width.value, height.value]
}

const parseViewport = (key: unknown, value: unknown): readonly [number, number] => {
  let pair: unknown[]
  if (typeof value === 'string') {
    const match = matchViewportText(value)
    if (match === null) throw fail(key, "must look like '1280x800'")
    pair = [...match]
  } else if (Array.isArray(value) && value.length === 2) {
    pair = [...value]
  } else {
    throw fail(key, "must be 'WIDTHxHEIGHT' or [width, height]")
  }
  const bounds = [VIEWPORT_WIDTH, VIEWPORT_HEIGHT] as const
  for (let index = 0; index < 2; index += 1) {
    const number = pair[index]
    const [low, high] = bounds[index]
    const valid = isPyInt(number) && typeof number !== 'bigint' && number >= low && number <= high
    if (!valid) throw fail(key, 'width (320, 7680) and height (200, 4320)')
  }
  return Object.freeze([pair[0] as number, pair[1] as number] as const)
}

const parseHosts = (key: unknown, value: unknown): readonly string[] => {
  if (!Array.isArray(value)) throw fail(key, 'must be a list of host patterns')
  const result: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw fail(key, `${pyRepr(entry)} is not a string`)
    let text: string
    try {
      text = HostPattern.parse(entry).text
    } catch (error) {
      throw fail(key, error instanceof Error ? error.message : String(error))
    }
    if (!result.includes(text)) result.push(text)
  }
  return Object.freeze(result)
}

const parseSecretsOption = (key: unknown, value: unknown): Readonly<Record<string, SecretSpec>> => {
  let parsed: ReadonlyMap<string, SecretSpec>
  try {
    parsed = parseSecrets(value)
  } catch (error) {
    if (error instanceof ConfigError) throw fail(key, error.message)
    throw error
  }
  const out = Object.create(null) as Record<string, SecretSpec>
  for (const [name, spec] of parsed)
    Object.defineProperty(out, name, {
      value: spec,
      writable: false,
      enumerable: true,
      configurable: false
    })
  return Object.freeze(out)
}

class OptionsOverflowError extends Error {
  constructor() {
    super('int too large to convert to float')
    this.name = 'OverflowError'
  }
}

const parseSeconds = (
  bounds: readonly [number, number]
): ((key: unknown, value: unknown) => number) => {
  return (key, value) => {
    if (typeof value === 'boolean' || value === null || value === undefined)
      throw fail(key, 'must be a number of seconds')
    let number: number
    if (value instanceof PyFloatNumber) number = value.value
    else if (typeof value === 'number') number = value
    else if (typeof value === 'bigint') {
      number = Number(value)
      if (!Number.isFinite(number)) throw new OptionsOverflowError()
    } else throw fail(key, 'must be a number of seconds')
    const [low, high] = bounds
    if (!Number.isFinite(number) || !(low < number && number <= high))
      throw fail(key, `must be greater than ${low} and at most ${high}`)
    return number
  }
}

const parseSnapshotChars = (key: unknown, value: unknown): number => {
  const [low, high] = SNAPSHOT_CHARS_RANGE
  const valid = isPyInt(value) && typeof value !== 'bigint' && value >= low && value <= high
  if (!valid) throw fail(key, `must be an integer from ${low} to ${high}`)
  return value as number
}

const PARSERS: Readonly<Record<string, (key: unknown, value: unknown) => unknown>> = Object.freeze({
  headless: parseBool,
  channel: parseOptionalText,
  executable_path: parseOptionalText,
  viewport: parseViewport,
  profile_dir: parseOptionalText,
  allow_hosts: parseHosts,
  block_hosts: parseHosts,
  allow_loopback: parseBool,
  allow_private: parseBool,
  secrets: parseSecretsOption,
  nav_timeout_s: parseSeconds(TIMEOUT_RANGE),
  action_timeout_s: parseSeconds(TIMEOUT_RANGE),
  snapshot_max_chars: parseSnapshotChars,
  idle_close_s: parseSeconds(IDLE_CLOSE_RANGE)
})
