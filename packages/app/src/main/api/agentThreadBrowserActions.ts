/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/actions.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * The `actions` batch of `browser_act`: parsing, validation and execution. `parseActions` accepts
 * a list of mappings, a mapping, a JSON string, or a call body containing JSON, and returns typed
 * `Action` values or raises `ActionSpecError` naming the action index and field. `runBatch` runs
 * them in order through an `ActionContext` and stops at the first failure or dialog.
 *
 * Modified for MagicPot (TypeScript port): async flow maps Python's asyncio wait/cancel with an
 * injected runtime (`BatchRuntime` clock + waitFor + AbortSignal); JSON parsing is a local
 * Python-compatible scanner (the HOLD Results `parsePythonJson` is not exported and throws
 * generic errors, while `_load_text` needs Python JSONDecodeError text and raw_decode); Python
 * int/float/bool distinctions are kept with `BigInt` and `PyFloatNumber`; action fields are
 * camelCase while parsed input keys stay snake_case (see `RV/report-B3d.md`).
 */

import { cpLen } from './agentThreadBrowserSnapshot'
import { pyRepr, pyStripText } from './agentThreadBrowserSecrets'
import {
  PyFloatNumber,
  PyJsonError,
  parsePythonJson,
  rawDecodePythonJson
} from './agentThreadBrowserPyJson'
import {
  ActionFailedError,
  ActionSpecError,
  DialogOpenedError,
  DriverDisconnectedError,
  DriverTimeoutError,
  KTError,
  NotFileInputError,
  PageClosedError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import type { PageDriver } from './agentThreadBrowserProtocol'

export const MAX_ACTIONS = 20
export const WAIT_MAX_S = 10.0
export const BATCH_MIN_S = 60.0
export const BATCH_SLOW_ACTIONS = 3
export const MAX_TEXT_CHARS = 10000
export const SLOW_KEY_S = 0.05
export const SCROLL_DEFAULT_PX = 600
export const SCROLL_MAX_PX = 100000
export const BUTTONS = ['left', 'right', 'middle'] as const
export const MODIFIERS = ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'] as const
export const FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  click: new Set(['ref', 'x', 'y', 'button', 'double', 'modifiers']),
  type: new Set(['ref', 'text', 'secret', 'submit', 'slowly']),
  select: new Set(['ref', 'values']),
  check: new Set(['ref', 'checked']),
  press: new Set(['key', 'ref']),
  hover: new Set(['ref', 'x', 'y']),
  scroll: new Set(['ref', 'dx', 'dy']),
  drag: new Set(['ref', 'x', 'y', 'to', 'to_x', 'to_y']),
  upload: new Set(['ref', 'files']),
  wait: new Set(['text', 'text_gone', 'seconds']),
  dialog: new Set(['accept', 'text'])
}
export const KINDS: readonly string[] = Object.freeze(Object.keys(FIELDS))
export const ACTION_NEUTRALS: Readonly<Record<string, unknown>> = Object.freeze({
  ref: '',
  x: 0,
  y: 0,
  button: 'left',
  double: false,
  modifiers: [],
  text: '',
  secret: '',
  submit: false,
  slowly: false,
  values: [],
  checked: true,
  key: '',
  dx: 0,
  dy: 0,
  to: '',
  to_x: 0,
  to_y: 0,
  files: [],
  seconds: 0,
  text_gone: '',
  accept: true
})
export const ALL_FIELDS: ReadonlySet<string> = new Set(
  Object.values(FIELDS).flatMap((fields) => [...fields])
)
const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['x', 'y'],
  ['to_x', 'to_y'],
  ['dx', 'dy']
]
const PAIR_KEYS = new Set(PAIRS.flat())
const OWN_KIND: Readonly<Record<string, string>> = { checked: 'check', accept: 'dialog' }
const FIRST_OF: Readonly<Record<string, readonly string[]>> = {
  wait: ['text', 'text_gone', 'seconds']
}
export const DONE = 'done'
export const FAILED = 'failed'
export const PENDING = 'dialog pending'
export const SKIPPED = 'not executed'
/** Upper bound for waiting on a cancelled action to unwind before treating the driver as dead. */
export const ABORT_UNWIND_TIMEOUT_S = 5.0

export class OverflowError extends Error {
  constructor(message = '') {
    super(message)
    this.name = 'OverflowError'
  }
}

/** Python IndexError (e.g. an upload index beyond the ctx.files sequence). */
export class IndexError extends Error {
  constructor(message = '') {
    super(message)
    this.name = 'IndexError'
  }
}

// ------------------------------------------------------------ Python scalar helpers

const PY_FLOAT_SPACE_RANGES: ReadonlyArray<readonly [number, number]> = [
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
const PY_ND_BLOCKS = [
  0x30, 0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xde6,
  0xe50, 0xed0, 0xf20, 0x1040, 0x1090, 0x17e0, 0x1810, 0x1946, 0x19d0, 0x1a80, 0x1a90, 0x1b50,
  0x1bb0, 0x1c40, 0x1c50, 0xa620, 0xa8d0, 0xa900, 0xa9d0, 0xa9f0, 0xaa50, 0xabf0, 0xff10, 0x104a0,
  0x10d30, 0x11066, 0x110f0, 0x11136, 0x111d0, 0x112f0, 0x11450, 0x114d0, 0x11650, 0x116c0, 0x11730,
  0x118e0, 0x11950, 0x11c50, 0x11d50, 0x11da0, 0x11f50, 0x16a60, 0x16ac0, 0x16b50, 0x1d7ce, 0x1d7d8,
  0x1d7e2, 0x1d7ec, 0x1d7f6, 0x1e140, 0x1e2f0, 0x1e4f0, 0x1e950, 0x1fbf0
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

const stripRanges = (text: string, ranges: ReadonlyArray<readonly [number, number]>): string => {
  let start = 0
  let end = text.length
  while (start < end && inRanges(ranges, text.charCodeAt(start))) start += 1
  while (end > start && inRanges(ranges, text.charCodeAt(end - 1))) end -= 1
  return text.slice(start, end)
}

/** Python `format(value, "g")` for the labels, limits and range messages. */
export const pyFormatG = (value: number, precision = 6): string => {
  if (Number.isNaN(value)) return 'nan'
  if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf'
  if (Object.is(value, -0)) return '-0'
  if (value === 0) return '0'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  const expForm = abs.toExponential(precision - 1)
  const [mantissa, expPart] = expForm.split('e')
  const exponent = Number(expPart)
  const digits = mantissa.replace('.', '').replace(/0+$/, '') || '0'
  if (exponent < -4 || exponent >= precision) {
    const core = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits
    const expAbs = String(Math.abs(exponent)).padStart(2, '0')
    return `${sign}${core}e${exponent < 0 ? '-' : '+'}${expAbs}`
  }
  if (exponent >= 0) {
    if (digits.length <= exponent + 1)
      return sign + digits + '0'.repeat(exponent + 1 - digits.length)
    const intPart = digits.slice(0, exponent + 1)
    const fracPart = digits.slice(exponent + 1)
    return `${sign}${intPart}.${fracPart}`
  }
  return `${sign}0.${'0'.repeat(-exponent - 1)}${digits}`
}

/** Python `float(text)` for a string; throws a ValueError-like Error when rejected. */
const pyFloatParse = (text: string): number => {
  const s = stripRanges(text, PY_FLOAT_SPACE_RANGES)
  if (s === '') throw new Error('could not convert string to float')
  const chars = Array.from(s)
  let index = 0
  let sign = 1
  if (chars[0] === '+' || chars[0] === '-') {
    if (chars[0] === '-') sign = -1
    index += 1
  }
  if (index >= chars.length) throw new Error('could not convert string to float')
  const tail = chars.slice(index).join('').toLowerCase()
  if (tail === 'inf' || tail === 'infinity') return sign < 0 ? -Infinity : Infinity
  if (tail === 'nan') return Number.NaN
  const readDigits = (): string => {
    let out = ''
    let count = 0
    let lastUnderscore = false
    while (index < chars.length) {
      const ch = chars[index]
      if (ch === '_') {
        if (count === 0 || lastUnderscore) throw new Error('could not convert string to float')
        const next = chars[index + 1]
        if (next === undefined || ndDigitValue(next.codePointAt(0)!) < 0)
          throw new Error('could not convert string to float')
        lastUnderscore = true
        index += 1
        continue
      }
      const digit = ndDigitValue(ch.codePointAt(0)!)
      if (digit < 0) break
      out += String(digit)
      count += 1
      lastUnderscore = false
      index += 1
    }
    if (lastUnderscore) throw new Error('could not convert string to float')
    return out
  }
  const intDigits = readDigits()
  let fracDigits = ''
  if (index < chars.length && chars[index] === '.') {
    index += 1
    fracDigits = readDigits()
  }
  if (intDigits === '' && fracDigits === '') throw new Error('could not convert string to float')
  let expPart = ''
  if (index < chars.length && (chars[index] === 'e' || chars[index] === 'E')) {
    index += 1
    let expSign = ''
    if (index < chars.length && (chars[index] === '+' || chars[index] === '-')) {
      expSign = chars[index]
      index += 1
    }
    const expDigits = readDigits()
    if (expDigits === '') throw new Error('could not convert string to float')
    expPart = `e${expSign}${expDigits}`
  }
  if (index !== chars.length) throw new Error('could not convert string to float')
  const normalized = `${sign < 0 ? '-' : ''}${intDigits || '0'}.${fracDigits || '0'}${expPart}`
  return Number(normalized)
}

const isPyIntValue = (value: unknown): value is number | bigint =>
  typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value))

const pyJsonDumpNeutral = (value: unknown): string => {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `[${value.map(pyJsonDumpNeutral).join(', ')}]`
  return JSON.stringify(value)
}

// ------------------------------------------------------------ fence / ref / text readers

const isPySpaceChar = (ch: string): boolean => inRanges(PY_SPACE_RANGES, ch.codePointAt(0)!)

interface FenceMatch {
  body: string
}

/** Python `_FENCE.search(body)` where `_FENCE = r"```[A-Za-z]*\s*(.*?)```"`, DOTALL. */
export function searchFence(body: string): FenceMatch | null {
  const cps = Array.from(body)
  let opening = -1
  for (let i = 0; i + 2 < cps.length; i += 1) {
    if (cps[i] === '`' && cps[i + 1] === '`' && cps[i + 2] === '`') {
      opening = i
      break
    }
  }
  if (opening < 0) return null
  let pos = opening + 3
  while (pos < cps.length && /^[A-Za-z]$/.test(cps[pos])) pos += 1
  while (pos < cps.length && isPySpaceChar(cps[pos])) pos += 1
  let closing = -1
  for (let i = pos; i + 2 < cps.length; i += 1) {
    if (cps[i] === '`' && cps[i + 1] === '`' && cps[i + 2] === '`') {
      closing = i
      break
    }
  }
  if (closing < 0) return null
  return { body: cps.slice(pos, closing).join('') }
}

interface RefRe {
  fullmatch(text: string): boolean
}
const REF_PATTERN: RefRe = {
  fullmatch(text: string): boolean {
    const chars = Array.from(text)
    let pos = 0
    if (chars[pos] === 'f') {
      pos += 1
      const start = pos
      while (pos < chars.length && ndDigitValue(chars[pos].codePointAt(0)!) >= 0) pos += 1
      if (pos === start) return false
      if (chars[pos] !== 'e') return false
      pos += 1
    } else if (chars[pos] === 'e') {
      pos += 1
    } else return false
    const digitStart = pos
    while (pos < chars.length && ndDigitValue(chars[pos].codePointAt(0)!) >= 0) pos += 1
    return pos > digitStart && pos === chars.length
  }
}

export function isNeutral(value: unknown, neutral: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof neutral === 'boolean') {
    if (typeof value === 'string')
      return pyStripText(value).toLowerCase() === (neutral ? 'true' : 'false')
    return value === neutral
  }
  if (typeof neutral === 'number') {
    if (typeof value === 'string') {
      try {
        const parsed = pyFloatParse(value)
        return parsed === neutral
      } catch {
        return false
      }
    }
    if (typeof value === 'boolean') return false
    const numeric =
      value instanceof PyFloatNumber
        ? value.value
        : typeof value === 'number'
          ? value
          : typeof value === 'bigint'
            ? Number.isSafeInteger(neutral)
              ? BigInt(Math.trunc(neutral)) === value
                ? neutral
                : Number.NaN
              : Number.NaN
            : Number.NaN
    return numeric === neutral
  }
  if (Array.isArray(neutral)) {
    if (Array.isArray(value)) return value.length === 0
    return value === '' || value === '[]'
  }
  return value === neutral
}

const given = (item: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(item, key) && !isNeutral(item[key], ACTION_NEUTRALS[key])

const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

export function failAction(
  index: number,
  kind: string | null | undefined,
  message: string
): ActionSpecError {
  const where = `actions[${index}]` + (kind ? ` (${kind})` : '')
  return new ActionSpecError(`${where}: ${message}`)
}

export function settleItem(index: number, kind: string, item: Record<string, unknown>): void {
  for (const [ref, x, y] of [
    ['ref', 'x', 'y'],
    ['to', 'to_x', 'to_y']
  ] as const) {
    if (given(item, ref)) {
      delete item[x]
      delete item[y]
    }
  }
  if (kind === 'scroll' && given(item, 'ref')) {
    delete item.dx
    delete item.dy
  }
  if (kind === 'type' && given(item, 'secret')) delete item.text
  const order = FIRST_OF[kind] ?? []
  const first = order.find((key) => given(item, key)) ?? null
  for (const key of order) if (key !== first) delete item[key]
  for (const [a, b] of PAIRS) {
    if (!given(item, a) && !given(item, b)) {
      delete item[a]
      delete item[b]
    }
  }
  for (const key of Object.keys(item)) {
    if (!hasOwn(ACTION_NEUTRALS, key)) continue
    const own = OWN_KIND[key]
    if (own !== undefined && own !== kind) delete item[key]
    else if (key === 'text' && kind === 'type') continue
    else if (!PAIR_KEYS.has(key) && !given(item, key)) delete item[key]
  }
  const sortedKeys = Object.keys(item).sort()
  for (const key of sortedKeys) {
    if (ALL_FIELDS.has(key) && !FIELDS[kind].has(key)) {
      const neutral = pyJsonDumpNeutral(ACTION_NEUTRALS[key])
      throw failAction(
        index,
        kind,
        `field ${pyRepr(key)} does not apply to ${kind}; set it to ${neutral} or remove it`
      )
    }
  }
}

export function loadText(text: string): unknown {
  let body = pyStripText(text)
  const fenced = searchFence(body)
  if (fenced) body = pyStripText(fenced.body)
  try {
    return parsePythonJson(body)
  } catch (error) {
    if (!(error instanceof PyJsonError)) throw error
  }
  const bodyChars = Array.from(body)
  const starts: number[] = []
  for (const target of ['[', '{']) {
    const index = bodyChars.indexOf(target)
    if (index >= 0) starts.push(index)
  }
  if (starts.length === 0)
    throw new ActionSpecError(
      'actions must be a JSON list of action objects, e.g. ' + '[{"kind": "click", "ref": "e5"}]'
    )
  try {
    return rawDecodePythonJson(body, Math.min(...starts))
  } catch (error) {
    if (error instanceof PyJsonError)
      throw new ActionSpecError(`actions is not valid JSON: ${error.message}`)
    throw error
  }
}

const isMappingValue = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof PyFloatNumber)

export function itemsOf(value: unknown): unknown[] {
  let current = value
  if (typeof current === 'string') current = loadText(current)
  if (isMappingValue(current)) {
    if (!hasOwn(current, 'kind') && !hasOwn(current, 'action') && hasOwn(current, 'actions'))
      return itemsOf(current.actions)
    current = [current]
  }
  if (!Array.isArray(current)) throw new ActionSpecError('actions must be a list of action objects')
  if (current.length === 0) throw new ActionSpecError('actions is empty; give at least one action')
  if (current.length > MAX_ACTIONS)
    throw new ActionSpecError(
      `at most ${MAX_ACTIONS} actions per call, got ${current.length}; split the batch`
    )
  return [...current]
}

// ------------------------------------------------------------ Action / Outcome / BatchReport

export type ActionInit = {
  index: number
  kind: string
  ref?: string | null
  x?: number | null
  y?: number | null
  button?: string
  double?: boolean
  modifiers?: readonly string[]
  text?: string | null
  secret?: string | null
  submit?: boolean
  slowly?: boolean
  values?: readonly string[]
  checked?: boolean
  key?: string | null
  dx?: number
  dy?: number
  to?: string | null
  toX?: number | null
  toY?: number | null
  files?: readonly number[]
  textGone?: string | null
  seconds?: number | null
  accept?: boolean
}

export class Action {
  readonly index: number
  readonly kind: string
  readonly ref: string | null
  readonly x: number | null
  readonly y: number | null
  readonly button: string
  readonly double: boolean
  readonly modifiers: readonly string[]
  readonly text: string | null
  readonly secret: string | null
  readonly submit: boolean
  readonly slowly: boolean
  readonly values: readonly string[]
  readonly checked: boolean
  readonly key: string | null
  readonly dx: number
  readonly dy: number
  readonly to: string | null
  readonly toX: number | null
  readonly toY: number | null
  readonly files: readonly number[]
  readonly textGone: string | null
  readonly seconds: number | null
  readonly accept: boolean

  constructor(init: ActionInit) {
    this.index = init.index
    this.kind = init.kind
    this.ref = init.ref ?? null
    this.x = init.x ?? null
    this.y = init.y ?? null
    this.button = init.button ?? 'left'
    this.double = init.double ?? false
    this.modifiers = init.modifiers ? [...init.modifiers] : []
    this.text = init.text ?? null
    this.secret = init.secret ?? null
    this.submit = init.submit ?? false
    this.slowly = init.slowly ?? false
    this.values = init.values ? [...init.values] : []
    this.checked = init.checked ?? true
    this.key = init.key ?? null
    this.dx = init.dx ?? 0.0
    this.dy = init.dy ?? 0.0
    this.to = init.to ?? null
    this.toX = init.toX ?? null
    this.toY = init.toY ?? null
    this.files = init.files ? [...init.files] : []
    this.textGone = init.textGone ?? null
    this.seconds = init.seconds ?? null
    this.accept = init.accept ?? true
  }

  /** `click e5`, `press Enter`: what was done, never what was typed. */
  get label(): string {
    switch (this.kind) {
      case 'click':
        if (this.ref === null)
          return `click at (${pyFormatG(this.x as number)}, ${pyFormatG(this.y as number)})`
        break
      case 'press':
        return `press ${this.key}` + (this.ref ? ` on ${this.ref}` : '')
      case 'hover':
        if (this.ref === null)
          return `hover at (${pyFormatG(this.x as number)}, ${pyFormatG(this.y as number)})`
        break
      case 'drag': {
        const start = this.ref || `(${pyFormatG(this.x as number)}, ${pyFormatG(this.y as number)})`
        const end =
          this.to || `(${pyFormatG(this.toX as number)}, ${pyFormatG(this.toY as number)})`
        return `drag ${start} to ${end}`
      }
      case 'wait':
        if (this.seconds !== null) return `wait ${pyFormatG(this.seconds)} s`
        return this.textGone === null ? 'wait for text' : 'wait for text gone'
      case 'dialog':
        return this.accept ? 'dialog accept' : 'dialog dismiss'
      case 'scroll':
        if (this.ref === null) return `scroll by (${pyFormatG(this.dx)}, ${pyFormatG(this.dy)})`
        break
    }
    return this.ref ? `${this.kind} ${this.ref}` : this.kind
  }
}

export class Outcome {
  readonly action: Action
  readonly status: string
  readonly reason: string
  readonly detail: string

  constructor(action: Action, status: string, reason = '', detail = '') {
    this.action = action
    this.status = status
    this.reason = reason
    this.detail = detail
  }
}

export class BatchReport {
  readonly outcomes: readonly Outcome[]
  readonly lost: boolean

  constructor(outcomes: readonly Outcome[], lost = false) {
    this.outcomes = [...outcomes]
    this.lost = lost
  }

  get ok(): boolean {
    return this.outcomes.every((outcome) => outcome.status === DONE)
  }

  /** The action the batch stopped at, if it stopped early. */
  get stopped(): Outcome | null {
    return (
      this.outcomes.find((outcome) => outcome.status === FAILED || outcome.status === PENDING) ??
      null
    )
  }
}

export interface ActionContext {
  readonly page: PageDriver
  readonly timeout: number
  readonly files: readonly string[]
  requireNoDialog(): void
  /**
   * Type secret `name` into `ref`, judged by that element's own document.
   * `ActionFailedError` unless that document is on one of the secret's origins.
   */
  typeSecret(name: string, ref: string, signal?: AbortSignal): Promise<void>
  /** Raise `ActionFailedError` unless `ref` is known, unchanged and on the page. */
  checkRef(ref: string, signal?: AbortSignal): Promise<void>
  /**
   * Run one driver call, bounded, raising `DialogOpenedError` if a dialog interrupts it.
   * The operation receives the action's cancellation signal (MagicPot addition).
   */
  call<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeout: number,
    signal?: AbortSignal
  ): Promise<T>
  settle(signal?: AbortSignal): Promise<void>
  answerDialog(accept: boolean, text: string | null, signal?: AbortSignal): Promise<string>
  /** Sleep, raising `DialogOpenedError` early if a dialog opens meanwhile. */
  pause(seconds: number, signal?: AbortSignal): Promise<void>
  /** Called after every executed action, before settling. */
  actionDone(): void
  /** After an action settled: why its main-frame landing was blocked, else `null`. */
  blockedLanding(): string | null
}

// ------------------------------------------------------------ parse_actions

class Reader {
  readonly index: number
  readonly kind: string
  readonly item: Record<string, unknown>

  constructor(index: number, kind: string, item: Record<string, unknown>) {
    this.index = index
    this.kind = kind
    this.item = item
  }

  fail(message: string): ActionSpecError {
    return failAction(this.index, this.kind, message)
  }

  ref(key: string, options: { required?: boolean; hint?: string } = {}): string | null {
    const required = options.required ?? true
    const hint = options.hint ?? ''
    const value = hasOwn(this.item, key) ? this.item[key] : undefined
    if (value === null || value === undefined) {
      if (required) {
        const extra = hint ? ` (${hint})` : ''
        throw this.fail(`field ${pyRepr(key)} is required${extra}`)
      }
      return null
    }
    if (typeof value !== 'string' || !REF_PATTERN.fullmatch(pyStripText(value))) {
      throw this.fail(
        `field ${pyRepr(key)} must be a ref from a snapshot, like 'e12', got ${pyRepr(value)}`
      )
    }
    return pyStripText(value)
  }

  pointOrRef(ref: string, x: string, y: string): Record<string, unknown> {
    if (hasOwn(this.item, ref)) return { [ref]: this.ref(ref) }
    if (hasOwn(this.item, x) || hasOwn(this.item, y)) {
      return {
        [x]: this.number(x, 0, 100000),
        [y]: this.number(y, 0, 100000)
      }
    }
    return {
      [ref]: this.ref(ref, { hint: `or '${x}' and '${y}' in CSS pixels` })
    }
  }

  text(
    key: string,
    options: { required: boolean; empty?: boolean; limit?: number }
  ): string | null {
    const empty = options.empty ?? false
    const limit = options.limit ?? MAX_TEXT_CHARS
    const value = hasOwn(this.item, key) ? this.item[key] : undefined
    if (value === null || value === undefined) {
      if (options.required) throw this.fail(`field ${pyRepr(key)} is required`)
      return null
    }
    if (typeof value !== 'string') {
      throw this.fail(`field ${pyRepr(key)} must be a string`)
    }
    if (!value && !empty) throw this.fail(`field ${pyRepr(key)} must not be empty`)
    if (cpLen(value) > limit)
      throw this.fail(`field ${pyRepr(key)} is longer than ${limit} characters`)
    return value
  }

  boolean(key: string, defaultValue: boolean): boolean {
    const value = hasOwn(this.item, key) ? this.item[key] : defaultValue
    if (typeof value === 'string' && ['true', 'false'].includes(value.toLowerCase())) {
      return value.toLowerCase() === 'true'
    }
    if (typeof value !== 'boolean') {
      throw this.fail(`field ${pyRepr(key)} must be true or false`)
    }
    return value
  }

  number(key: string, low: number, high: number, defaultValue: number | null = null): number {
    let value: unknown = hasOwn(this.item, key) ? this.item[key] : defaultValue
    if (value === null || value === undefined) {
      throw this.fail(`field ${pyRepr(key)} is required`)
    }
    if (typeof value === 'string') {
      try {
        value = new PyFloatNumber(pyFloatParse(value))
      } catch {
        throw this.fail(`field ${pyRepr(key)} must be a number`)
      }
    }
    if (typeof value === 'boolean') {
      throw this.fail(`field ${pyRepr(key)} must be a number`)
    }
    let numeric: number
    if (value instanceof PyFloatNumber) numeric = value.value
    else if (typeof value === 'number') numeric = value
    else if (typeof value === 'bigint') {
      const converted = Number(value)
      if (!Number.isFinite(converted)) throw new OverflowError('int too large to convert to float')
      numeric = converted
    } else {
      throw this.fail(`field ${pyRepr(key)} must be a number`)
    }
    if (!Number.isFinite(numeric) || !(low <= numeric && numeric <= high)) {
      throw this.fail(
        `field ${pyRepr(key)} must be between ${pyFormatG(low)} and ${pyFormatG(high)}`
      )
    }
    return numeric
  }

  choice(key: string, options: readonly string[], defaultValue: string): string {
    const value = hasOwn(this.item, key) ? this.item[key] : defaultValue
    if (typeof value !== 'string' || !options.includes(value)) {
      throw this.fail(`field ${pyRepr(key)} must be one of ${options.join(', ')}`)
    }
    return value
  }

  modifiers(): string[] {
    let value: unknown = hasOwn(this.item, 'modifiers') ? this.item.modifiers : []
    if (typeof value === 'string') value = [value]
    if (
      !Array.isArray(value) ||
      value.some(
        (entry) => typeof entry !== 'string' || !(MODIFIERS as readonly string[]).includes(entry)
      )
    ) {
      throw this.fail(`field 'modifiers' must list keys from ${MODIFIERS.join(', ')}`)
    }
    return [...value]
  }

  strings(key: string): string[] {
    let value: unknown = hasOwn(this.item, key) ? this.item[key] : undefined
    if (typeof value === 'string') value = [value]
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((entry) => typeof entry === 'string')
    ) {
      throw this.fail(`field ${pyRepr(key)} must be a non-empty list of option labels`)
    }
    return [...value]
  }

  indexes(key: string, fileCount: number): number[] {
    let value: unknown = hasOwn(this.item, key) ? this.item[key] : undefined
    if (isPyIntValue(value)) value = [value]
    if (!Array.isArray(value) || value.length === 0) {
      throw this.fail(`field ${pyRepr(key)} must list indexes into the call's 'files' argument`)
    }
    const out: number[] = []
    for (const number of value) {
      if (typeof number === 'boolean' || !isPyIntValue(number)) {
        throw this.fail(`field ${pyRepr(key)} must contain integer indexes`)
      }
      const big = typeof number === 'bigint' ? number : BigInt(number)
      if (big < 0n || big >= BigInt(fileCount)) {
        throw this.fail(
          `file index ${big.toString()} is out of range: the call's 'files' ` +
            `argument has ${fileCount} entr${fileCount === 1 ? 'y' : 'ies'}`
        )
      }
      out.push(Number(big))
    }
    return out
  }
}

const clickValues = (reader: Reader): Record<string, unknown> => ({
  button: reader.choice('button', BUTTONS, 'left'),
  double: reader.boolean('double', false),
  modifiers: reader.modifiers(),
  ...reader.pointOrRef('ref', 'x', 'y')
})

const typeValues = (reader: Reader, secrets: readonly string[] | null): Record<string, unknown> => {
  const values: Record<string, unknown> = {
    ref: reader.ref('ref'),
    submit: reader.boolean('submit', false),
    slowly: reader.boolean('slowly', false)
  }
  if (hasOwn(reader.item, 'secret')) {
    if (values.slowly) {
      throw reader.fail(
        'a secret cannot be typed slowly: it is set in one step on the ' +
          'checked element; set slowly to false or remove it'
      )
    }
    const name = reader.text('secret', { required: true, limit: 128 }) as string
    if (secrets !== null && !secrets.includes(name)) {
      const known = secrets.length > 0 ? secrets.join(', ') : 'none are configured'
      throw reader.fail(`unknown secret ${pyRepr(name)}; known secrets: ${known}`)
    }
    values.secret = name
  } else {
    values.text = reader.text('text', { required: false, empty: true }) ?? ''
  }
  return values
}

const scrollValues = (reader: Reader): Record<string, unknown> => {
  if (hasOwn(reader.item, 'ref')) return { ref: reader.ref('ref') }
  const defaultValue = hasOwn(reader.item, 'dx') ? 0.0 : SCROLL_DEFAULT_PX
  const dy = reader.number('dy', -SCROLL_MAX_PX, SCROLL_MAX_PX, defaultValue)
  return {
    dx: reader.number('dx', -SCROLL_MAX_PX, SCROLL_MAX_PX, 0.0),
    dy
  }
}

const waitValues = (reader: Reader): Record<string, unknown> => {
  const order = ['text', 'text_gone', 'seconds'] as const
  const givenKeys = order.filter((key) => hasOwn(reader.item, key))
  if (givenKeys.length === 0) {
    throw reader.fail("wait needs 'text', 'text_gone' or 'seconds' above 0; set one of them")
  }
  switch (givenKeys[0]) {
    case 'seconds':
      return { seconds: reader.number('seconds', 0, WAIT_MAX_S) }
    case 'text':
      return { text: reader.text('text', { required: true }) }
    default:
      return { textGone: reader.text('text_gone', { required: true }) }
  }
}

const outputKey = (key: string): string => (key === 'to_x' ? 'toX' : key === 'to_y' ? 'toY' : key)

export function parseOne(
  index: number,
  source: Record<string, unknown>,
  fileCount: number,
  secrets: readonly string[] | null
): Action {
  const item: Record<string, unknown> = { ...source }
  let kind: unknown = hasOwn(item, 'kind') ? item.kind : undefined
  if (hasOwn(item, 'kind')) delete item.kind
  if (kind === null || kind === undefined) {
    kind = hasOwn(item, 'action') ? item.action : undefined
    if (hasOwn(item, 'action')) delete item.action
  }
  if (typeof kind !== 'string' || !kind) {
    throw failAction(index, null, `missing 'kind'; one of ${KINDS.join(', ')}`)
  }
  if (!hasOwn(FIELDS, kind)) {
    throw failAction(index, null, `unknown kind ${pyRepr(kind)}; one of ${KINDS.join(', ')}`)
  }
  const unknown = Object.keys(item)
    .filter((key) => !ALL_FIELDS.has(key))
    .sort()
  if (unknown.length > 0) {
    const allowed = [...FIELDS[kind]].sort().join(', ') || 'none'
    throw failAction(index, kind, `unknown field ${pyRepr(unknown[0])}; allowed: ${allowed}`)
  }
  settleItem(index, kind, item)
  const reader = new Reader(index, kind, item)
  let values: Record<string, unknown> = { index, kind }
  switch (kind) {
    case 'click':
      values = { ...values, ...clickValues(reader) }
      break
    case 'type':
      values = { ...values, ...typeValues(reader, secrets) }
      break
    case 'select':
      values = {
        ...values,
        ref: reader.ref('ref'),
        values: reader.strings('values')
      }
      break
    case 'check':
      values = {
        ...values,
        ref: reader.ref('ref'),
        checked: reader.boolean('checked', true)
      }
      break
    case 'press':
      values = {
        ...values,
        key: reader.text('key', { required: true, limit: 64 }),
        ref: reader.ref('ref', { required: false })
      }
      break
    case 'hover':
      values = { ...values, ...reader.pointOrRef('ref', 'x', 'y') }
      break
    case 'scroll':
      values = { ...values, ...scrollValues(reader) }
      break
    case 'drag': {
      const start = reader.pointOrRef('ref', 'x', 'y')
      const end = reader.pointOrRef('to', 'to_x', 'to_y')
      for (const [key, val] of Object.entries(end)) values[outputKey(key)] = val
      values = { ...values, ...start }
      break
    }
    case 'upload':
      values = {
        ...values,
        ref: reader.ref('ref'),
        files: reader.indexes('files', fileCount)
      }
      break
    case 'wait':
      values = { ...values, ...waitValues(reader) }
      break
    case 'dialog':
      values = {
        ...values,
        accept: reader.boolean('accept', true),
        text: reader.text('text', { required: false })
      }
      break
  }
  return new Action(values as unknown as ActionInit)
}

export function parseActions(
  value: unknown,
  options: { files?: readonly string[]; secrets?: readonly string[] | null } = {}
): Action[] {
  const files = options.files ?? []
  const secrets = options.secrets ?? null
  const actions: Action[] = []
  itemsOf(value).forEach((item, index) => {
    if (!isMappingValue(item))
      throw failAction(index, null, "each action must be an object with a 'kind'")
    actions.push(parseOne(index, item, files.length, secrets))
  })
  return actions
}

// ------------------------------------------------------------ execution

export function batchDeadlineS(actionTimeout: number): number {
  return Math.max(BATCH_MIN_S, BATCH_SLOW_ACTIONS * (actionTimeout + WAIT_MAX_S))
}

export type BatchWaitResult<T> =
  | { status: 'value'; value: T }
  | { status: 'error'; error: unknown }
  | { status: 'timeout' }
  | { status: 'aborted' }

/** Injected clock / timeout race: tests use a fake so no real waiting happens. */
export interface BatchRuntime {
  now(): number
  /** asyncio.call_soon analogue (macro task); production uses setImmediate. */
  callSoon?(fn: () => void): void
  waitFor<T>(
    promise: Promise<T>,
    timeoutSeconds: number,
    signal?: AbortSignal
  ): Promise<BatchWaitResult<T>>
}

/** Largest delay Node/browser timers accept without overflowing to ~1 ms. */
export const MAX_BATCH_TIMER_MS = 2_147_483_647

const scheduleTimeout = (timeoutMs: number, onFire: () => void): (() => void) => {
  if (!Number.isFinite(timeoutMs)) return () => undefined
  let remaining = Math.max(0, timeoutMs)
  let handle: ReturnType<typeof setTimeout> | undefined
  let cancelled = false
  const arm = (): void => {
    if (cancelled) return
    const chunk = Math.min(remaining, MAX_BATCH_TIMER_MS)
    handle = setTimeout(() => {
      remaining -= chunk
      if (remaining <= 0) onFire()
      else arm()
    }, chunk)
  }
  arm()
  return () => {
    cancelled = true
    if (handle !== undefined) clearTimeout(handle)
  }
}

const rawWaitFor = <T>(
  promise: Promise<T>,
  timeoutSeconds: number,
  signal?: AbortSignal
): Promise<BatchWaitResult<T>> =>
  new Promise<BatchWaitResult<T>>((resolve) => {
    if (signal?.aborted) {
      resolve({ status: 'aborted' })
      return
    }
    let settled = false
    const cancelTimer = scheduleTimeout(timeoutSeconds * 1000, () => {
      void promise.catch(() => undefined)
      finish({ status: 'timeout' })
    })
    const finish = (result: BatchWaitResult<T>): void => {
      if (settled) return
      settled = true
      cancelTimer()
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = (): void => {
      void promise.catch(() => undefined)
      finish({ status: 'aborted' })
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish({ status: 'value', value }),
      (error) => finish({ status: 'error', error })
    )
  })

export const defaultBatchRuntime: BatchRuntime = {
  now: () => performance.now() / 1000,
  callSoon: (fn) => {
    setImmediate(fn)
  },
  waitFor<T>(promise: Promise<T>, timeoutSeconds: number, signal?: AbortSignal) {
    return rawWaitFor(promise, timeoutSeconds, signal)
  }
}

export type RunBatchOptions = {
  deadlineS?: number
  runtime?: BatchRuntime
  signal?: AbortSignal
}

const abortErrorFor = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')

export function hideTyped(text: string, action: Action): string {
  if (text && action.text && cpLen(action.text) >= 4) {
    return text.split(action.text).join('[typed text]')
  }
  return text
}

export function reasonFor(error: unknown, action: Action): string {
  let text = ''
  if (error instanceof Error) text = error.message || error.name || 'Error'
  else if (typeof error === 'object' && error !== null && 'message' in error)
    text = String((error as { message: unknown }).message)
  else text = String(error)
  if (pyIsInstance(error, 'DriverTimeoutError') && !text.toLowerCase().includes('timed out')) {
    text = `timed out: ${text}`
  }
  return hideTyped(text, action)
}

const callDriver = <T>(
  ctx: ActionContext,
  signal: AbortSignal,
  timeout: number,
  operation: (callSignal: AbortSignal) => Promise<T>
): Promise<T> => {
  signal.throwIfAborted()
  return ctx.call(
    (callSignal) => {
      callSignal.throwIfAborted()
      return operation(callSignal)
    },
    timeout,
    signal
  )
}

export async function executeBy(
  action: Action,
  ctx: ActionContext,
  deadline: number,
  limit: number,
  runtime: BatchRuntime,
  signal?: AbortSignal
): Promise<string> {
  const remaining = deadline - runtime.now()
  if (remaining <= 0) {
    throw new ActionFailedError(
      `not started: the batch reached its ${pyFormatG(limit)} s time limit`
    )
  }
  if (signal?.aborted) throw abortErrorFor(signal)
  const controller = new AbortController()
  const onAbort = (): void => {
    controller.abort(signal?.reason)
  }
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const running = execute(action, ctx, controller.signal)
  let outcome: BatchWaitResult<string>
  try {
    outcome = await runtime.waitFor(running, remaining, signal)
  } catch (error) {
    signal?.removeEventListener('abort', onAbort)
    throw error
  }
  if (outcome.status === 'value') {
    signal?.removeEventListener('abort', onAbort)
    return outcome.value
  }
  if (outcome.status === 'error' && !signal?.aborted && !controller.signal.aborted) {
    signal?.removeEventListener('abort', onAbort)
    throw outcome.error
  }
  const wasAborted = outcome.status === 'aborted' || signal?.aborted === true
  if (!controller.signal.aborted)
    controller.abort(
      wasAborted
        ? (signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'))
        : new DOMException('Action timed out', 'AbortError')
    )
  signal?.removeEventListener('abort', onAbort)
  const unwind = running.then(
    () => undefined,
    () => undefined
  )
  const settled = await runtime.waitFor(unwind, ABORT_UNWIND_TIMEOUT_S)
  if (settled.status !== 'value') {
    void unwind.catch(() => undefined)
    throw new DriverDisconnectedError(
      `the browser driver did not finish the cancelled action within ${pyFormatG(ABORT_UNWIND_TIMEOUT_S)} s`
    )
  }
  if (wasAborted) throw abortErrorFor(signal)
  throw new ActionFailedError(
    `the batch reached its ${pyFormatG(limit)} s time limit while this action ran`
  )
}

export async function runBatch(
  actions: readonly Action[],
  ctx: ActionContext,
  options: RunBatchOptions | number = {}
): Promise<BatchReport> {
  const resolved: RunBatchOptions = typeof options === 'number' ? { deadlineS: options } : options
  const runtime = resolved.runtime ?? defaultBatchRuntime
  const limit = resolved.deadlineS === undefined ? batchDeadlineS(ctx.timeout) : resolved.deadlineS
  const deadline = runtime.now() + limit
  const outcomes: Outcome[] = []
  let stopped = false
  let lost = false
  for (const action of actions) {
    if (resolved.signal?.aborted) throw abortErrorFor(resolved.signal)
    if (stopped) {
      outcomes.push(new Outcome(action, SKIPPED))
      continue
    }
    let reason: string
    try {
      reason = await executeBy(action, ctx, deadline, limit, runtime, resolved.signal)
    } catch (error) {
      if (pyIsInstance(error, 'DialogOpenedError')) {
        outcomes.push(new Outcome(action, PENDING, String(error)))
        stopped = true
        continue
      }
      if (
        pyIsInstance(error, 'DriverDisconnectedError') ||
        pyIsInstance(error, 'PageClosedError')
      ) {
        lost = pyIsInstance(error, 'DriverDisconnectedError')
        const lostReason = lost ? 'the browser closed unexpectedly' : 'the tab was closed'
        outcomes.push(new Outcome(action, FAILED, lostReason))
        stopped = true
        continue
      }
      if (pyIsInstance(error, 'KTError')) {
        const detailValue = (error as { detail?: unknown }).detail
        const detail = hideTyped(typeof detailValue === 'string' ? detailValue : '', action)
        outcomes.push(new Outcome(action, FAILED, reasonFor(error, action), detail))
        stopped = true
        continue
      }
      throw error
    }
    if (resolved.signal?.aborted) throw abortErrorFor(resolved.signal)
    ctx.actionDone()
    if (resolved.signal?.aborted) throw abortErrorFor(resolved.signal)
    if (action.kind !== 'wait') {
      await ctx.settle(resolved.signal)
      if (resolved.signal?.aborted) throw abortErrorFor(resolved.signal)
    }
    const blocked = ctx.blockedLanding()
    if (blocked) {
      outcomes.push(new Outcome(action, FAILED, blocked))
      stopped = true
      continue
    }
    outcomes.push(new Outcome(action, DONE, reason))
  }
  return new BatchReport(outcomes, lost)
}

export async function execute(
  action: Action,
  ctx: ActionContext,
  signal: AbortSignal = new AbortController().signal
): Promise<string> {
  signal.throwIfAborted()
  if (action.kind === 'dialog') {
    return await ctx.answerDialog(action.accept, action.text, signal)
  }
  ctx.requireNoDialog()
  for (const ref of [action.ref, action.to]) {
    if (ref !== null) {
      signal.throwIfAborted()
      await ctx.checkRef(ref, signal)
    }
  }
  signal.throwIfAborted()
  const page = ctx.page
  const t = ctx.timeout
  switch (action.kind) {
    case 'click': {
      const count = action.double ? 2 : 1
      if (action.ref === null) {
        await callDriver(ctx, signal, t, (callSignal) =>
          page.clickAt(action.x as number, action.y as number, {
            button: action.button,
            clickCount: count,
            modifiers: action.modifiers,
            timeout: t,
            signal: callSignal
          })
        )
      } else {
        await callDriver(ctx, signal, t, (callSignal) =>
          page.click(action.ref as string, {
            button: action.button,
            clickCount: count,
            modifiers: action.modifiers,
            timeout: t,
            signal: callSignal
          })
        )
      }
      return ''
    }
    case 'type':
      return await typeTextAction(action, ctx, signal)
    case 'select': {
      const chosen = await callDriver(ctx, signal, t, (callSignal) =>
        page.select(action.ref as string, action.values, t, { signal: callSignal })
      )
      return `${chosen.length} option${chosen.length === 1 ? '' : 's'} selected`
    }
    case 'check':
      await callDriver(ctx, signal, t, (callSignal) =>
        page.setChecked(action.ref as string, action.checked, t, { signal: callSignal })
      )
      return action.checked ? 'checked' : 'unchecked'
    case 'press':
      await callDriver(ctx, signal, t, (callSignal) =>
        page.press(action.ref, action.key as string, t, { signal: callSignal })
      )
      return ''
    case 'hover':
      if (action.ref === null) {
        await callDriver(ctx, signal, t, (callSignal) =>
          page.hoverAt(action.x as number, action.y as number, t, { signal: callSignal })
        )
      } else {
        await callDriver(ctx, signal, t, (callSignal) =>
          page.hover(action.ref as string, t, { signal: callSignal })
        )
      }
      return ''
    case 'scroll':
      if (action.ref !== null) {
        await callDriver(ctx, signal, t, (callSignal) =>
          page.scrollIntoView(action.ref as string, t, { signal: callSignal })
        )
      } else {
        await callDriver(ctx, signal, t, (callSignal) =>
          page.wheel(action.dx, action.dy, t, { signal: callSignal })
        )
      }
      return ''
    case 'drag':
      if (action.ref !== null && action.to !== null) {
        await callDriver(ctx, signal, t, (callSignal) =>
          page.drag(action.ref as string, action.to as string, t, { signal: callSignal })
        )
      } else {
        const start = action.ref || ([action.x as number, action.y as number] as const)
        const end = action.to || ([action.toX as number, action.toY as number] as const)
        await callDriver(ctx, signal, t, (callSignal) =>
          page.dragBetween(start, end, t, { signal: callSignal })
        )
      }
      return ''
    case 'upload':
      return await uploadAction(action, ctx, signal)
    default:
      return await waitAction(action, ctx, signal)
  }
}

async function typeTextAction(
  action: Action,
  ctx: ActionContext,
  signal: AbortSignal
): Promise<string> {
  const page = ctx.page
  const t = ctx.timeout
  const value = action.text ?? ''
  if (action.secret) {
    signal.throwIfAborted()
    await ctx.typeSecret(action.secret, action.ref as string, signal)
  } else if (action.slowly) {
    const slow = t + cpLen(value) * SLOW_KEY_S
    await callDriver(ctx, signal, t, (callSignal) =>
      page.fill(action.ref as string, '', t, { signal: callSignal })
    )
    signal.throwIfAborted()
    await callDriver(ctx, signal, slow, (callSignal) =>
      page.typeText(action.ref as string, value, slow, { signal: callSignal })
    )
  } else {
    await callDriver(ctx, signal, t, (callSignal) =>
      page.fill(action.ref as string, value, t, { signal: callSignal })
    )
  }
  if (action.submit) {
    signal.throwIfAborted()
    await callDriver(ctx, signal, t, (callSignal) =>
      page.press(action.ref as string, 'Enter', t, { signal: callSignal })
    )
  }
  const what = action.secret ? `secret ${action.secret}` : `${cpLen(value)} characters`
  return `typed ${what}` + (action.submit ? ' and pressed Enter' : '')
}

async function uploadAction(
  action: Action,
  ctx: ActionContext,
  signal: AbortSignal
): Promise<string> {
  const page = ctx.page
  const t = ctx.timeout
  const paths = action.files.map((index) => {
    const at = index < 0 ? ctx.files.length + index : index
    const resolved = at >= 0 && at < ctx.files.length ? ctx.files[at] : undefined
    if (resolved === undefined) throw new IndexError('list index out of range')
    return resolved
  })
  try {
    await callDriver(ctx, signal, t, (callSignal) =>
      page.setInputFiles(action.ref as string, paths, t, { signal: callSignal })
    )
  } catch (error) {
    signal.throwIfAborted()
    if (!pyIsInstance(error, 'NotFileInputError')) throw error
    signal.throwIfAborted()
    await callDriver(ctx, signal, t, (callSignal) =>
      page.chooseFiles(action.ref as string, paths, t, { signal: callSignal })
    )
    return `${paths.length} file${paths.length === 1 ? '' : 's'} chosen via the file dialog`
  }
  return `${paths.length} file${paths.length === 1 ? '' : 's'} attached`
}

async function waitAction(
  action: Action,
  ctx: ActionContext,
  signal: AbortSignal
): Promise<string> {
  if (action.seconds !== null) {
    signal.throwIfAborted()
    await ctx.pause(action.seconds, signal)
    return ''
  }
  const gone = action.text === null
  const text = (gone ? action.textGone : action.text) as string
  const page = ctx.page
  const t = ctx.timeout
  try {
    await callDriver(ctx, signal, t, (callSignal) =>
      page.waitForText(text, { gone, timeout: t, signal: callSignal })
    )
  } catch (error) {
    signal.throwIfAborted()
    if (!pyIsInstance(error, 'DriverTimeoutError')) throw error
    const state = gone ? 'still shown' : 'did not appear'
    throw new ActionFailedError(`the text ${state} within ${pyFormatG(t)} s`)
  }
  return ''
}

export function formatReport(report: BatchReport): string {
  const doneCount = report.outcomes.filter((outcome) => outcome.status === DONE).length
  const total = report.outcomes.length
  const stop = report.stopped
  let head = `Actions: ${doneCount} of ${total} done`
  if (stop !== null) {
    head += `; stopped at ${stop.action.index + 1} (${stop.status})`
  }
  const lines = [head]
  for (const outcome of report.outcomes) {
    let line = `${outcome.action.index + 1}. ${outcome.action.label}: ${outcome.status}`
    if (outcome.reason) line += ` — ${outcome.reason}`
    lines.push(line)
  }
  return lines.join('\n')
}

export function formatDetails(
  report: BatchReport,
  shown: (detail: string) => string = (detail) => detail
): string {
  return report.outcomes
    .filter((outcome) => outcome.detail)
    .map((outcome) => `Action ${outcome.action.index + 1}: ${shown(outcome.detail)}`)
    .join('\n')
}
