/**
 * B3g: MAIN-side decoding of Playwright SerializedValue (playwright-python 1.64
 * `_js_handle.py` parse_value) and Python value formatting (repr / type name / json.dumps)
 * for capture.py `json_text`. Pure logic; reuses HOLD PyJson PyFloatNumber/parsePythonJson.
 */
import { PyFloatNumber, parsePythonJson } from './agentThreadBrowserPyJson'
import { ValueError } from './agentThreadBrowserErrors'
import { pyIntStatus, pyStripText } from './agentThreadBrowserSecrets'
import { PY_PRINTABLE_RANGES } from './agentThreadBrowserPyValue.generated'

export class PyTypeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TypeError'
  }
}

export class PlaywrightValueError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PlaywrightValueError'
  }
}

// ------------------------------------------------------------ Python value model

export class PyDateTime {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly microsecond: number
  /** Minutes east of UTC; null means naive (Python tzinfo is None). Default 0 = aware UTC. */
  readonly tzinfoMinutes: number | null
  constructor(
    year: number,
    month: number,
    day: number,
    hour = 0,
    minute = 0,
    second = 0,
    microsecond = 0,
    tzinfoMinutes: number | null = 0
  ) {
    this.year = year
    this.month = month
    this.day = day
    this.hour = hour
    this.minute = minute
    this.second = second
    this.microsecond = microsecond
    this.tzinfoMinutes = tzinfoMinutes
  }
}

export class ParseResult {
  readonly scheme: string
  readonly netloc: string
  readonly path: string
  readonly params: string
  readonly query: string
  readonly fragment: string
  constructor(
    scheme: string,
    netloc: string,
    path: string,
    params: string,
    query: string,
    fragment: string
  ) {
    this.scheme = scheme
    this.netloc = netloc
    this.path = path
    this.params = params
    this.query = query
    this.fragment = fragment
  }
  fields(): readonly [string, string, string, string, string, string] {
    return [this.scheme, this.netloc, this.path, this.params, this.query, this.fragment]
  }
}

export class PyPattern {
  readonly pattern: string
  readonly flags: number
  constructor(pattern: string, flags: number) {
    this.pattern = pattern
    this.flags = flags
  }
}

export class PlaywrightError extends Error {
  pyName: string
  pyStack: string
  constructor(message: string, name = '', stack = '') {
    super(message)
    this.name = 'Error'
    this.pyName = name
    this.pyStack = stack
  }
}

export type PyValue =
  | null
  | boolean
  | bigint
  | number
  | PyFloatNumber
  | string
  | PyDateTime
  | ParseResult
  | PyPattern
  | PlaywrightError
  | PyValue[]
  | Map<unknown, PyValue>
  | { [key: string]: PyValue }

export class PyRecursionError extends RangeError {
  constructor() {
    super('maximum recursion depth exceeded in comparison')
    this.name = 'RecursionError'
  }
}

type NumClass = { kind: 'bool' | 'int' | 'float'; int: bigint | null; float: number | null }
const numClass = (v: unknown): NumClass | null => {
  if (typeof v === 'boolean') return { kind: 'bool', int: v ? 1n : 0n, float: null }
  if (typeof v === 'bigint') return { kind: 'int', int: v, float: null }
  if (typeof v === 'number') return { kind: 'float', int: null, float: v }
  if (v instanceof PyFloatNumber) return { kind: 'float', int: null, float: v.value }
  return null
}
const intEqualsFloat = (value: bigint, f: number): boolean => {
  if (Number.isNaN(f) || !Number.isFinite(f)) return false
  if (f === 0) return value === 0n
  if (!Number.isInteger(f)) return false
  return value === BigInt(f)
}
const numEqual = (a: NumClass, b: NumClass): boolean => {
  if (a.kind === 'float' && b.kind === 'float') {
    if (Number.isNaN(a.float) || Number.isNaN(b.float)) return false
    return a.float === b.float
  }
  if (a.kind !== 'float' && b.kind !== 'float') return a.int === b.int
  const i = (a.kind === 'float' ? b.int : a.int) as bigint
  const f = (a.kind === 'float' ? a.float : b.float) as number
  return intEqualsFloat(i, f)
}
const isPlainObject = (v: unknown): v is { [k: string]: PyValue } =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  !(v instanceof Map) &&
  !(v instanceof PyDateTime) &&
  !(v instanceof ParseResult) &&
  !(v instanceof PyPattern) &&
  !(v instanceof PlaywrightError) &&
  !(v instanceof PyFloatNumber)
const isDict = (v: unknown): v is Map<unknown, PyValue> | { [k: string]: PyValue } =>
  v instanceof Map || isPlainObject(v)
const dictEntries = (
  v: Map<unknown, PyValue> | { [k: string]: PyValue }
): Array<[unknown, PyValue]> => (v instanceof Map ? [...v.entries()] : Object.entries(v))
const utcMicros = (dt: PyDateTime): bigint => {
  let y = dt.year
  const m = dt.month
  const d = dt.day
  if (m <= 2) y -= 1
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const mp = m + (m > 2 ? -3 : 9)
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  const days = era * 146097 + doe - 719468
  const secs = BigInt(days) * 86400n + BigInt(dt.hour * 3600 + dt.minute * 60 + dt.second)
  const micros = secs * 1000000n + BigInt(dt.microsecond)
  return micros - BigInt((dt.tzinfoMinutes ?? 0) * 60) * 1000000n
}

/**
 * Python 3.13 `==` for every PyValue variant. Top-level list/dict compare elements/values with
 * PyObject_RichCompareBool identity shortcut (so the same NaN object inside lists compares equal
 * there, while scalar NaN != NaN). Distinct cyclic containers raise PyRecursionError (RangeError
 * subclass named RecursionError) instead of hanging; Python raises RecursionError for the same
 * case and also returns True for self-identical cycles via the element identity shortcut.
 */
export function pyEqual(a: unknown, b: unknown): boolean {
  return pyEqualInner(a, b, new Map<object, Set<object>>())
}
const richEqual = (a: unknown, b: unknown, active: Map<object, Set<object>>): boolean => {
  if (a === b) return true
  return pyEqualInner(a, b, active)
}
function pyEqualInner(a: unknown, b: unknown, active: Map<object, Set<object>>): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a === null || b === null) return a === null && b === null
  const na = numClass(a)
  const nb = numClass(b)
  if (na !== null || nb !== null) {
    if (na === null || nb === null) return false
    return numEqual(na, nb)
  }
  if (typeof a === 'string' || typeof b === 'string') return a === b
  if (a instanceof PlaywrightError || b instanceof PlaywrightError) return a === b
  if (a instanceof PyPattern || b instanceof PyPattern) {
    if (!(a instanceof PyPattern) || !(b instanceof PyPattern)) return false
    return a.pattern === b.pattern && a.flags === b.flags
  }
  if (a instanceof ParseResult || b instanceof ParseResult) {
    if (!(a instanceof ParseResult) || !(b instanceof ParseResult)) return false
    const fa = a.fields()
    const fb = b.fields()
    return fa.every((v, i) => v === fb[i])
  }
  if (a instanceof PyDateTime || b instanceof PyDateTime) {
    if (!(a instanceof PyDateTime) || !(b instanceof PyDateTime)) return false
    if ((a.tzinfoMinutes === null) !== (b.tzinfoMinutes === null)) return false
    if (a.tzinfoMinutes === null) {
      return (
        a.year === b.year &&
        a.month === b.month &&
        a.day === b.day &&
        a.hour === b.hour &&
        a.minute === b.minute &&
        a.second === b.second &&
        a.microsecond === b.microsecond
      )
    }
    return utcMicros(a) === utcMicros(b)
  }
  const aArr = Array.isArray(a)
  const bArr = Array.isArray(b)
  if (aArr || bArr) {
    if (!aArr || !bArr) return false
    const pairKey = a as object
    let seen = active.get(pairKey)
    if (seen?.has(b as object)) throw new PyRecursionError()
    if (seen === undefined) {
      seen = new Set()
      active.set(pairKey, seen)
    }
    seen.add(b as object)
    try {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) if (!richEqual(a[i], b[i], active)) return false
      return true
    } finally {
      seen.delete(b as object)
      if (seen.size === 0) active.delete(pairKey)
    }
  }
  const aDict = isDict(a)
  const bDict = isDict(b)
  if (aDict || bDict) {
    if (!aDict || !bDict) return false
    let seen = active.get(a as object)
    if (seen?.has(b as object)) throw new PyRecursionError()
    if (seen === undefined) {
      seen = new Set()
      active.set(a as object, seen)
    }
    seen.add(b as object)
    try {
      const ea = dictEntries(a)
      const eb = dictEntries(b)
      if (ea.length !== eb.length) return false
      const used = new Set<number>()
      for (const [ka, va] of ea) {
        let found = -1
        for (let i = 0; i < eb.length; i += 1) {
          if (used.has(i)) continue
          const kb = eb[i][0]
          if (ka === kb || pyEqualInner(ka, kb, active)) {
            found = i
            break
          }
        }
        if (found < 0) return false
        used.add(found)
        if (!richEqual(va, eb[found][1], active)) return false
      }
      return true
    } finally {
      seen.delete(b as object)
      if (seen.size === 0) active.delete(a as object)
    }
  }
  return false
}

// ------------------------------------------------------------ Python re parser feasibility

const RE_IGNORECASE = 2
const RE_MULTILINE = 8
const RE_DOTALL = 16
const RE_UNICODE = 32
const RE_VERBOSE = 64
const RE_ASCII = 256

/** playwright `_str_utils.parse_regex_flags` (JS flags -> Python re flags). */
export function parseRegexFlags(flags: string): number {
  let result = 0
  if (flags.includes('i')) result |= RE_IGNORECASE
  if (flags.includes('m')) result |= RE_MULTILINE
  if (flags.includes('s')) result |= RE_DOTALL
  if (flags.includes('u')) result |= RE_UNICODE
  return result
}

class RegexSyntaxError extends Error {}
const rxErr = (message: string): never => {
  throw new RegexSyntaxError(message)
}

const isIdStart = (ch: string): boolean => /^[A-Za-z_]$/.test(ch) || ch.codePointAt(0)! > 127
const isIdContinue = (ch: string): boolean => /^[A-Za-z0-9_]$/.test(ch) || ch.codePointAt(0)! > 127

type Width = readonly [number, number] // min, max(Infinity)

/** Validate a Python 3.13 `re` pattern (success/failure only; Python syntax, not JS). */
export function regexCompiles(pattern: string, flags = 0): boolean {
  try {
    validateRegex(pattern, flags)
    return true
  } catch {
    return false
  }
}

function validateRegex(source: string, initialFlags: number): void {
  const chars = Array.from(source)
  let i = 0
  let groupCount = 0
  const groupNames = new Set<string>()
  const openGroups: boolean[] = []
  const groupWidths: Width[] = []
  const widthByGroup = new Map<number, Width>()
  const closedGroups: Width[] = []
  let globalFlagsAllowed = true
  const verbose = (initialFlags & RE_VERBOSE) !== 0

  const skipVerbose = (): void => {
    if (!verbose) return
    for (;;) {
      while (i < chars.length && /\s/.test(chars[i])) i += 1
      if (chars[i] === '#') {
        while (i < chars.length && chars[i] !== '\n') i += 1
      } else break
    }
  }
  const checkEscape = (inClass: boolean): Width => {
    if (i >= chars.length) rxErr('bad escape (end of pattern)')
    const ch = chars[i++]
    if (/[1-9]/.test(ch) && !inClass) {
      let digits = ch
      while (i < chars.length && /[0-9]/.test(chars[i]) && digits.length < 2) digits += chars[i++]
      const num = Number(digits)
      if (num > groupCount) rxErr('invalid group reference')
      const w = closedGroups[num - 1]
      if (w === undefined) rxErr('invalid group reference')
      return w
    }
    if (ch === '0') {
      while (i < chars.length && /[0-7]/.test(chars[i]) && i < chars.length) {
        i += 1
        break
      }
      return [1, 1]
    }
    if (ch === 'x') {
      if (!/^[0-9a-fA-F]{2}$/.test(chars.slice(i, i + 2).join(''))) rxErr('incomplete escape \\x')
      i += 2
      return [1, 1]
    }
    if (ch === 'u') {
      if (!/^[0-9a-fA-F]{4}$/.test(chars.slice(i, i + 4).join(''))) rxErr('incomplete escape \\u')
      i += 4
      return [1, 1]
    }
    if (ch === 'U') {
      if (!/^[0-9a-fA-F]{8}$/.test(chars.slice(i, i + 8).join(''))) rxErr('incomplete escape \\U')
      const cp = parseInt(chars.slice(i, i + 8).join(''), 16)
      i += 8
      if (cp > 0x10ffff) rxErr('bad escape \\U')
      return [1, 1]
    }
    if (ch === 'N') {
      if (chars[i] !== '{') rxErr('missing {')
      let j = i + 1
      while (j < chars.length && chars[j] !== '}') j += 1
      if (j >= chars.length || j === i + 1) rxErr('missing }')
      i = j + 1
      return [1, 1]
    }
    if (inClass) {
      if ('dDsSwW'.includes(ch) || 'nrtfavb'.includes(ch) || !/[a-zA-Z]/.test(ch)) return [1, 1]
      rxErr('bad escape')
    }
    if ('dDsSwW'.includes(ch)) return [1, 1]
    if ('AbBZ'.includes(ch)) return [0, 0]
    if (
      'nrtfav'.includes(ch) ||
      ch === '\\' ||
      ch === '.' ||
      ch === '^' ||
      ch === '$' ||
      ch === '*' ||
      ch === '+' ||
      ch === '?' ||
      ch === '{' ||
      ch === '}' ||
      ch === '[' ||
      ch === ']' ||
      ch === '(' ||
      ch === ')' ||
      ch === '|' ||
      ch === '-'
    )
      return [1, 1]
    if (/[a-zA-Z]/.test(ch)) rxErr(`bad escape \\${ch}`)
    return [1, 1]
  }
  const parseClass = (): Width => {
    // at '['
    i += 1
    if (chars[i] === '^') i += 1
    let first = true
    let lastCp: number | null = null
    let items = 0
    while (i < chars.length) {
      if (chars[i] === ']' && !first) {
        i += 1
        return [1, 1]
      }
      first = false
      let cp: number | null = null
      if (chars[i] === '\\') {
        i += 1
        const beforeGroup = groupCount
        const start = i
        // class escapes consume one item; reject class backrefs
        const esc = chars[i]
        if (esc !== undefined && /[1-9]/.test(esc)) rxErr('bad escape')
        checkEscape(true)
        void beforeGroup
        void start
        lastCp = null
        items += 1
        continue
      }
      if (chars[i] === '[') rxErr('nested set')
      cp = chars[i].codePointAt(0)!
      i += 1
      if (chars[i] === '-' && chars[i + 1] !== ']' && i + 1 < chars.length) {
        i += 1
        let endCp: number
        if (chars[i] === '\\') {
          if ('dDsSwW'.includes(chars[i + 1] || '')) rxErr('bad character range')
          i += 1
          checkEscape(true)
          endCp = 0
          lastCp = null
          items += 1
          continue
        }
        endCp = chars[i].codePointAt(0)!
        i += 1
        if (endCp < cp) rxErr('bad character range')
        lastCp = null
      } else lastCp = cp
      items += 1
      void lastCp
    }
    return rxErr('unterminated character set')
  }
  const parseQuantifier = (): readonly [number, number] | null => {
    if (i >= chars.length) return null
    const ch = chars[i]
    if (ch === '*' || ch === '+' || ch === '?') {
      i += 1
      const min = ch === '+' ? 1 : 0
      const max = ch === '?' ? 1 : Infinity
      if (chars[i] === '?' || chars[i] === '+') i += 1
      return [min, max]
    }
    if (ch === '{') {
      const save = i
      i += 1
      let m = ''
      while (i < chars.length && /[0-9]/.test(chars[i])) m += chars[i++]
      if (m === '') {
        i = save
        return null
      }
      let maxText: string | null = m
      if (chars[i] === ',') {
        i += 1
        maxText = ''
        while (i < chars.length && /[0-9]/.test(chars[i])) maxText += chars[i++]
      }
      if (chars[i] !== '}') {
        i = save
        return null
      }
      i += 1
      const min = Number(m)
      const max = maxText === '' ? Infinity : Number(maxText!)
      if (max !== Infinity && max < min) rxErr('min repeat greater than max repeat')
      if (chars[i] === '?' || chars[i] === '+') i += 1
      return [min, max]
    }
    return null
  }
  const mulWidth = (w: Width, q: readonly [number, number]): Width => [
    w[0] * q[0],
    w[1] === Infinity || q[1] === Infinity ? Infinity : w[1] * q[1]
  ]
  const parseAlternation = (stopAtParen: boolean): { width: Width; branches: Width[] } => {
    const branches: Width[] = []
    for (;;) {
      let min = 0,
        max = 0
      const add = (w: Width): void => {
        min += w[0]
        max = max === Infinity || w[1] === Infinity ? Infinity : max + w[1]
      }
      let any = false
      let lastCanQuantify = false
      let lastWidth: Width = [0, 0]
      let repeated = false
      for (;;) {
        skipVerbose()
        if (i >= chars.length || chars[i] === '|' || (stopAtParen && chars[i] === ')')) break
        const ch = chars[i]
        if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
          if (!lastCanQuantify || repeated) {
            const q = parseQuantifier()
            if (q !== null) rxErr('multiple repeat')
          }
          const q = parseQuantifier()
          if (q === null) {
            // literal { when not a valid quantifier
            i += 1
            add([1, 1])
            lastCanQuantify = true
            lastWidth = [1, 1]
            repeated = false
            any = true
            continue
          }
          // replace previous atom's width with quantified width
          min -= lastWidth[0]
          max = max === Infinity || lastWidth[1] === Infinity ? Infinity : max - lastWidth[1]
          const qw = mulWidth(lastWidth, q)
          add(qw)
          repeated = true
          lastCanQuantify = false
          any = true
          continue
        }
        repeated = false
        let width: Width = [1, 1]
        let canQuantify = true
        if (ch === '^' || ch === '$') {
          width = [0, 0]
          canQuantify = false
          i += 1
        } else if (ch === '.') {
          i += 1
        } else if (ch === '[') {
          width = parseClass()
          canQuantify = true
        } else if (ch === '\\') {
          i += 1
          width = checkEscape(false)
          canQuantify = width[0] !== 0 || width[1] !== 0
        } else if (ch === '(') {
          globalFlagsAllowed = false
          i += 1
          if (chars[i] === '?') {
            i += 1
            if (chars[i] === '#') {
              while (i < chars.length && chars[i] !== ')') i += 1
              if (i >= chars.length) rxErr('missing ), unterminated comment')
              i += 1
              lastCanQuantify = false
              continue
            }
            let lookbehind = false
            let isGroup = true
            if (chars[i] === ':') {
              i += 1
            } else if (chars[i] === '=' || chars[i] === '!' || chars[i] === '>') i += 1
            else if (chars[i] === '<' && (chars[i + 1] === '=' || chars[i + 1] === '!')) {
              lookbehind = true
              i += 2
            } else if (chars[i] === 'P') {
              i += 1
              if (chars[i] === '<') {
                i += 1
                let name = ''
                while (i < chars.length && chars[i] !== '>') name += chars[i++]
                if (
                  chars[i] !== '>' ||
                  !name ||
                  !isIdStart(name[0]) ||
                  !Array.from(name).every(isIdContinue) ||
                  groupNames.has(name)
                )
                  rxErr('bad group name')
                i += 1
                groupNames.add(name)
                groupCount += 1
                const gidNamed = groupCount
                openGroups.push(true)
                void gidNamed
              } else if (chars[i] === '=') {
                i += 1
                let name = ''
                while (i < chars.length && chars[i] !== ')') name += chars[i++]
                if (chars[i] !== ')' || !groupNames.has(name)) rxErr('unknown group name')
                i += 1
                isGroup = false
                width = [0, Infinity]
              } else rxErr('unknown extension ?P')
            } else if (chars[i] === '(') {
              i += 1
              let ident = ''
              while (i < chars.length && chars[i] !== ')') ident += chars[i++]
              if (chars[i] !== ')') rxErr('missing )')
              i += 1
              const innerCond = parseAlternation(true)
              if (chars[i] !== ')') rxErr('missing ), unterminated subpattern')
              i += 1
              isGroup = false
              width = innerCond.width
            } else {
              // inline flags (?aiLmsux-imsx:...) or global (?aiLmsux)
              const startFlags = i
              let add = '',
                del = '',
                colon = false
              while (i < chars.length && /[aiLmsuxL-]/.test(chars[i])) {
                if (chars[i] === '-') {
                  i += 1
                  while (i < chars.length && /[imsx]/.test(chars[i])) del += chars[i++]
                  break
                }
                add += chars[i++]
              }
              if (chars[i] === ':') {
                colon = true
                i += 1
              } else if (chars[i] === ')') {
                if (any && add) rxErr('global flags not at the start')
                if (add.includes('L')) rxErr('cannot use LOCALE flag with a str pattern')
                if (add.includes('u') && add.includes('a')) rxErr('bad inline flags')
                i += 1
                lastCanQuantify = false
                continue
              } else if (i === startFlags || !(colon || chars[i] === ')'))
                rxErr('unknown extension')
              if (add.includes('L') || (add.includes('u') && add.includes('a')))
                rxErr('bad inline flags')
              if (!colon) rxErr('unknown extension')
              if (!colon) rxErr('unknown extension')
              if (colon) {
                // scoped flags
                // parse inner as group
                openGroups.push(false)
              } else {
                isGroup = false
                i += 1
                continue
              }
            }
            if (isGroup) {
              const inner = parseAlternation(true)
              if (chars[i] !== ')') rxErr('missing ), unterminated subpattern')
              i += 1
              if (openGroups.length > 0) openGroups.pop()
              const branches = inner.branches
              if (lookbehind) {
                const w0 = branches[0]
                if (branches.some((b) => b[0] !== b[1] || b[0] !== w0[0] || b[1] !== w0[1]))
                  rxErr('look-behind requires fixed-width pattern')
                width = w0
              } else width = inner.width
              if (groupWidths.length < groupCount) groupWidths.push(width)
              if (groupCount > closedGroups.length) {
                // approximate: record width when group closed
                while (closedGroups.length < groupCount) {
                  const idx = closedGroups.length
                  closedGroups.push(groupWidths[idx] ?? [0, Infinity])
                }
              }
              canQuantify = true
            }
          } else {
            groupCount += 1
            groupNames.add(`#${groupCount}`)
            openGroups.push(true)
            const inner = parseAlternation(true)
            if (chars[i] !== ')') rxErr('missing ), unterminated subpattern')
            i += 1
            openGroups.pop()
            groupWidths.push(inner.width)
            closedGroups.push(inner.width)
            width = inner.width
            canQuantify = true
          }
        } else if (ch === ')') {
          if (!stopAtParen) rxErr('unbalanced parenthesis')
          break
        } else {
          i += 1
          width = [1, 1]
        }
        add(width)
        lastWidth = width
        lastCanQuantify = canQuantify
        any = true
        if (any) skipVerbose()
      }
      branches.push([min, max])
      if (chars[i] === '|') {
        i += 1
        continue
      }
      break
    }
    const min = Math.min(...branches.map((b) => b[0]))
    const max = branches.some((b) => b[1] === Infinity)
      ? Infinity
      : Math.max(...branches.map((b) => b[1]))
    return { width: [min, max], branches }
  }
  const top = parseAlternation(false)
  if (i < chars.length) rxErr('unbalanced parenthesis')
  void top
}

// ------------------------------------------------------------ SerializedValue validation + parse

export type PyValueLimits = { maxDepth?: number; maxNodes?: number; maxStringBytes?: number }
export const DEFAULT_PY_VALUE_LIMITS = Object.freeze({
  maxDepth: 64,
  maxNodes: 20_000,
  maxStringBytes: 4 * 1024 * 1024
})

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key)
const bad = (what: string): never => {
  throw new PlaywrightValueError(`invalid serialized value: ${what}`)
}

function validateSerialized(root: unknown, limits: PyValueLimits): void {
  const maxDepth = limits.maxDepth ?? DEFAULT_PY_VALUE_LIMITS.maxDepth
  const maxNodes = limits.maxNodes ?? DEFAULT_PY_VALUE_LIMITS.maxNodes
  const maxStringBytes = limits.maxStringBytes ?? DEFAULT_PY_VALUE_LIMITS.maxStringBytes
  let nodes = 0
  let stringBytes = 0
  const ids = new Set<number>()
  const addString = (text: unknown): string => {
    if (typeof text !== 'string') return bad('expected a string')
    const bytes = Buffer.byteLength(text, 'utf8')
    stringBytes += bytes
    if (stringBytes > maxStringBytes) bad('strings too large')
    return text
  }
  const visit = (value: unknown, depth: number): void => {
    nodes += 1
    if (nodes > maxNodes) bad('too many nodes')
    if (depth > maxDepth) bad('too deeply nested')
    if (value === null || value === undefined) return
    if (typeof value === 'string') {
      addString(value)
      return
    }
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return
    if (value instanceof PyFloatNumber) return
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1)
      return
    }
    if (typeof value !== 'object') return bad('unsupported node')
    const obj = value as Record<string, unknown>
    if (hasOwn(obj, 'ref')) {
      if (typeof obj.ref !== 'number' || !Number.isInteger(obj.ref)) bad('bad ref')
      if (!ids.has(obj.ref as number)) bad('unknown ref')
      return
    }
    if (hasOwn(obj, 'v')) {
      addString(obj.v)
      return
    }
    if (hasOwn(obj, 'u')) {
      addString(obj.u)
      return
    }
    if (hasOwn(obj, 'bi')) {
      addString(obj.bi)
      return
    }
    if (hasOwn(obj, 'e')) {
      if (typeof obj.e !== 'object' || obj.e === null || Array.isArray(obj.e)) bad('bad error')
      const e = obj.e as Record<string, unknown>
      addString(e.m)
      addString(e.n)
      addString(e.s)
      return
    }
    if (hasOwn(obj, 'r')) {
      if (typeof obj.r !== 'object' || obj.r === null || Array.isArray(obj.r)) bad('bad regexp')
      const r = obj.r as Record<string, unknown>
      addString(r.p)
      addString(r.f)
      return
    }
    if (hasOwn(obj, 'a')) {
      if (typeof obj.id !== 'number' || !Number.isInteger(obj.id)) bad('bad id')
      if (!Array.isArray(obj.a)) bad('bad array')
      ids.add(obj.id as number)
      for (const item of obj.a as unknown[]) visit(item, depth + 1)
      return
    }
    if (hasOwn(obj, 'd')) {
      addString(obj.d)
      return
    }
    if (hasOwn(obj, 'o')) {
      if (typeof obj.id !== 'number' || !Number.isInteger(obj.id)) bad('bad id')
      if (!Array.isArray(obj.o)) bad('bad object')
      ids.add(obj.id as number)
      for (const entry of obj.o as unknown[]) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
          bad('bad object entry')
        const e = entry as Record<string, unknown>
        if (!hasOwn(e, 'k') || !hasOwn(e, 'v')) bad('bad object entry')
        if (typeof e.k !== 'string') bad('non-string object key')
        addString(e.k)
        visit(e.v, depth + 1)
      }
      return
    }
    if (hasOwn(obj, 'n')) {
      if (
        typeof obj.n !== 'number' &&
        typeof obj.n !== 'bigint' &&
        !(obj.n instanceof PyFloatNumber)
      )
        bad('bad number')
      return
    }
    if (hasOwn(obj, 's')) {
      addString(obj.s)
      return
    }
    if (hasOwn(obj, 'b')) {
      if (typeof obj.b !== 'boolean') bad('bad bool')
      return
    }
    if (hasOwn(obj, 'ta')) {
      if (typeof obj.ta !== 'object' || obj.ta === null || Array.isArray(obj.ta))
        bad('bad typed array')
      const ta = obj.ta as Record<string, unknown>
      addString(ta.b)
      addString(ta.k)
      return
    }
    for (const key of Object.keys(obj)) {
      addString(key)
      visit(obj[key], depth + 1)
    }
  }
  visit(root, 0)
}

const pyIntFromText = (text: string): bigint => {
  const status = pyIntStatus(text)
  if (!status.accepted) throw new ValueError(status.errorMessage)
  const clean = text.trim().replace(/_/g, '')
  if (/^[+-]?[0-9]+$/.test(clean)) return BigInt(clean)
  return BigInt(Math.trunc(status.value))
}

const b64Decode = (text: string): Uint8Array => {
  const filtered = text.replace(/[^A-Za-z0-9+/=]/g, '')
  if (filtered.length % 4 !== 0) {
    const n = filtered.replace(/=+$/, '').length
    throw Object.assign(
      new Error(
        `Invalid base64-encoded string: number of data characters (${n}) cannot be 1 more than a multiple of 4`
      ),
      { name: 'Error' }
    )
  }
  return new Uint8Array(Buffer.from(filtered, 'base64'))
}

const MASK: Readonly<Record<string, { size: number; kind: string }>> = {
  i8: { size: 1, kind: 'i8' },
  ui8: { size: 1, kind: 'u8' },
  ui8c: { size: 1, kind: 'u8' },
  i16: { size: 2, kind: 'i16' },
  ui16: { size: 2, kind: 'u16' },
  i32: { size: 4, kind: 'i32' },
  ui32: { size: 4, kind: 'u32' },
  f32: { size: 4, kind: 'f32' },
  f64: { size: 8, kind: 'f64' },
  bi64: { size: 8, kind: 'i64' },
  bui64: { size: 8, kind: 'u64' }
}

function unpackTypedArray(kind: string, bytes: Uint8Array): PyValue[] {
  const spec = MASK[kind]
  if (spec === undefined) throw new ValueError(`Unsupported array type: ${kind}`)
  if (bytes.length % spec.size !== 0)
    throw new ValueError(
      `Decoded bytes length ${bytes.length} is not a multiple of word size ${spec.size}`
    )
  if (bytes.length === 0) return []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: PyValue[] = []
  for (let off = 0; off < bytes.length; off += spec.size) {
    switch (spec.kind) {
      case 'i8':
        out.push(BigInt(view.getInt8(off)))
        break
      case 'u8':
        out.push(BigInt(view.getUint8(off)))
        break
      case 'i16':
        out.push(BigInt(view.getInt16(off, true)))
        break
      case 'u16':
        out.push(BigInt(view.getUint16(off, true)))
        break
      case 'i32':
        out.push(BigInt(view.getInt32(off, true)))
        break
      case 'u32':
        out.push(BigInt(view.getUint32(off, true)))
        break
      case 'i64':
        out.push(view.getBigInt64(off, true))
        break
      case 'u64':
        out.push(view.getBigUint64(off, true))
        break
      case 'f32':
        out.push(new PyFloatNumber(view.getFloat32(off, true)))
        break
      case 'f64':
        out.push(new PyFloatNumber(view.getFloat64(off, true)))
        break
    }
  }
  return out
}

function urlparsePy(input: string): ParseResult {
  // scheme/netloc/path/query/fragment split (simplified Python urlsplit semantics)
  let s = input
  let scheme = '',
    netloc = '',
    path = '',
    params = '',
    query = '',
    fragment = ''
  const colon = s.indexOf(':')
  if (colon > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(s.slice(0, colon))) {
    scheme = s.slice(0, colon).toLowerCase()
    s = s.slice(colon + 1)
  }
  if (s.startsWith('//')) {
    const rest = s.slice(2)
    const end = rest.search(/[/?#]/)
    netloc = end < 0 ? rest : rest.slice(0, end)
    s = end < 0 ? '' : rest.slice(end)
  }
  const hash = s.indexOf('#')
  if (hash >= 0) {
    fragment = s.slice(hash + 1)
    s = s.slice(0, hash)
  }
  const q = s.indexOf('?')
  if (q >= 0) {
    query = s.slice(q + 1)
    s = s.slice(0, q)
  }
  path = s
  const slash = path.lastIndexOf('/')
  const semi = path.indexOf(';', slash + 1)
  if (semi >= 0) {
    params = path.slice(semi + 1)
    path = path.slice(0, semi)
  }
  return new ParseResult(scheme, netloc, path, params, query, fragment)
}

const daysInMonth = (y: number, m: number): number => {
  if (m === 2) return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28
  return [4, 6, 9, 11].includes(m) ? 30 : 31
}

function strptimeDate(text: string): PyDateTime {
  const fmt = '%Y-%m-%dT%H:%M:%S.%fZ'
  const head = /^(\d{4})-(\d{1,2})-(\d{1,2})T(\d{1,2}):(\d{1,2}):(\d{1,2})\.(\d{1,6})Z/.exec(text)
  if (head === null)
    throw new ValueError(`time data ${pyRepr(text)} does not match format ${pyRepr(fmt)}`)
  const consumed = head[0].length
  if (consumed < text.length)
    throw new ValueError(`unconverted data remains: ${text.slice(consumed)}`)
  const [year, month, day, hour, minute, second] = head.slice(1, 7).map(Number)
  const micro = Number(head[7].padEnd(6, '0'))
  if (
    !(month >= 1 && month <= 12) ||
    !(day >= 1 && day <= 31) ||
    !(hour <= 23) ||
    !(minute <= 59) ||
    !(second <= 61)
  )
    throw new ValueError(`time data ${pyRepr(text)} does not match format ${pyRepr(fmt)}`)
  if (day > daysInMonth(year, month) && month >= 1 && month <= 12)
    throw new ValueError('day is out of range for month')
  if (year === 0) throw new ValueError('year 0 is out of range')
  if (second > 59) throw new ValueError('second must be in 0..59')
  return new PyDateTime(year, month, day, hour, minute, second, micro)
}

/** `_js_handle.py:219-341 parse_value` after structural validation. */
export function parsePlaywrightValue(serialized: unknown, limits: PyValueLimits = {}): PyValue {
  let raw = serialized
  if (typeof raw === 'string') {
    try {
      raw = parsePythonJson(raw)
    } catch {
      throw new PlaywrightValueError('invalid serialized value: malformed JSON')
    }
  }
  try {
    validateSerialized(raw, limits)
  } catch (error) {
    if (error instanceof PlaywrightValueError) throw error
    throw new PlaywrightValueError('invalid serialized value: malformed node')
  }
  const refs = new Map<number, PyValue>()
  const parse = (value: unknown): PyValue => {
    if (value === null || value === undefined) return null
    if (typeof value !== 'object' || value instanceof PyFloatNumber) return value as PyValue
    if (Array.isArray(value)) return value as PyValue
    const obj = value as Record<string, unknown>
    if (hasOwn(obj, 'ref')) {
      if (!refs.has(obj.ref as number)) bad('unknown ref')
      return refs.get(obj.ref as number) as PyValue
    }
    if (hasOwn(obj, 'v')) {
      const v = obj.v
      if (v === 'Infinity') return new PyFloatNumber(Infinity)
      if (v === '-Infinity') return new PyFloatNumber(-Infinity)
      if (v === '-0') return new PyFloatNumber(-0)
      if (v === 'NaN') return new PyFloatNumber(Number.NaN)
      if (v === 'undefined' || v === 'null') return null
      return v as PyValue
    }
    if (hasOwn(obj, 'u')) return urlparsePy(obj.u as string)
    if (hasOwn(obj, 'bi')) return pyIntFromText(obj.bi as string)
    if (hasOwn(obj, 'e')) {
      const e = obj.e as Record<string, unknown>
      return new PlaywrightError(e.m as string, e.n as string, e.s as string)
    }
    if (hasOwn(obj, 'r')) {
      const r = obj.r as Record<string, unknown>
      const rp = r.p as string
      const rf = r.f as string
      let flags = parseRegexFlags(rf)
      let inline = ''
      if (rp.startsWith('(?')) {
        const close = rp.indexOf(')')
        if (close > 2) {
          let ok = true
          for (const c of rp.slice(2, close)) if (!'aiLmsux'.includes(c)) ok = false
          if (ok) inline = rp.slice(2, close)
        }
      }
      if (inline) {
        for (const c of inline) {
          if (c === 'i') flags |= RE_IGNORECASE
          else if (c === 'm') flags |= RE_MULTILINE
          else if (c === 's') flags |= RE_DOTALL
          else if (c === 'x') flags |= RE_VERBOSE
          else if (c === 'a') flags |= RE_ASCII
          else if (c === 'u') flags |= RE_UNICODE
        }
      }
      if (!(flags & RE_ASCII)) flags |= RE_UNICODE
      if (!regexCompiles(rp, parseRegexFlags(rf))) return value as PyValue
      return new PyPattern(rp, flags)
    }
    if (hasOwn(obj, 'a')) {
      const out: PyValue[] = []
      refs.set(obj.id as number, out)
      for (const item of obj.a as unknown[]) out.push(parse(item))
      return out
    }
    if (hasOwn(obj, 'd')) return strptimeDate(obj.d as string)
    if (hasOwn(obj, 'o')) {
      const out = new Map<unknown, PyValue>()
      refs.set(obj.id as number, out)
      for (const entry of obj.o as Array<Record<string, unknown>>) {
        out.set(entry.k, parse(entry.v))
      }
      return out
    }
    if (hasOwn(obj, 'n')) {
      const n = obj.n
      if (n instanceof PyFloatNumber) return n
      if (typeof n === 'bigint') return n
      return BigInt(n as number)
    }
    if (hasOwn(obj, 's')) return obj.s as string
    if (hasOwn(obj, 'b')) return obj.b as boolean
    if (hasOwn(obj, 'ta')) {
      const ta = obj.ta as Record<string, unknown>
      return unpackTypedArray(ta.k as string, b64Decode(ta.b as string))
    }
    return value as PyValue
  }
  return parse(raw)
}

// ------------------------------------------------------------ serialize_value replacement

export function serializePlaywrightArgument(pyValue: unknown): unknown {
  const visited = new Map<object, number>()
  let lastId = 0
  const visit = (value: unknown): unknown => {
    if (value === null || value === undefined) return { v: 'null' }
    if (typeof value === 'boolean') return { b: value }
    if (typeof value === 'bigint') {
      const n = Number(value)
      return { n: Number.isSafeInteger(n) ? n : value }
    }
    if (typeof value === 'number') {
      const f = value
      if (f === Infinity) return { v: 'Infinity' }
      if (f === -Infinity) return { v: '-Infinity' }
      if (f === 0 && Object.is(f, -0)) return { v: '-0' }
      if (Number.isNaN(f)) return { v: 'NaN' }
      return { n: f }
    }
    if (value instanceof PyFloatNumber) {
      const f = value.value
      if (f === Infinity) return { v: 'Infinity' }
      if (f === -Infinity) return { v: '-Infinity' }
      if (f === 0 && Object.is(f, -0)) return { v: '-0' }
      if (Number.isNaN(f)) return { v: 'NaN' }
      return { n: f }
    }
    if (typeof value === 'string') return { s: value }
    if (value instanceof PyDateTime) {
      const pad = (n: number, w = 2): string => String(n).padStart(w, '0')
      return {
        d: `${pad(value.year, 4)}-${pad(value.month)}-${pad(value.day)}T${pad(value.hour)}:${pad(value.minute)}:${pad(value.second)}.${pad(value.microsecond, 6)}Z`
      }
    }
    if (value instanceof PlaywrightError) {
      return { e: { m: value.message, n: value.pyName || '', s: value.pyStack || '' } }
    }
    if (value instanceof ParseResult) return { u: urlunparse(value) }
    if (value instanceof PyPattern)
      return { r: { p: value.pattern, f: escapeRegexFlags(value.flags) } }
    if (typeof value === 'object' && value !== null) {
      const existing = visited.get(value)
      if (existing !== undefined) return { ref: existing }
      if (Array.isArray(value)) {
        lastId += 1
        visited.set(value, lastId)
        return { a: value.map((item) => visit(item)), id: lastId }
      }
      if (value instanceof Map) {
        lastId += 1
        visited.set(value, lastId)
        const o: Array<{ k: unknown; v: unknown }> = []
        for (const [k, v] of value) o.push({ k, v: visit(v) })
        return { o, id: lastId }
      }
      lastId += 1
      visited.set(value, lastId)
      const o: Array<{ k: string; v: unknown }> = []
      for (const [k, v] of Object.entries(value as Record<string, unknown>))
        o.push({ k, v: visit(v) })
      return { o, id: lastId }
    }
    return { v: 'undefined' }
  }
  return visit(pyValue)
}

const escapeRegexFlags = (flags: number): string => {
  let out = ''
  if (flags & RE_IGNORECASE) out += 'i'
  if (flags & RE_MULTILINE) out += 'm'
  if (flags & RE_DOTALL) out += 's'
  if (flags & RE_UNICODE) out += 'u'
  return out
}

const urlunparse = (r: ParseResult): string => {
  let url = r.path
  if (r.params) url += `;${r.params}`
  if (r.scheme) url = `${r.scheme}:${r.netloc ? '//' + r.netloc : ''}${url}`
  else if (r.netloc) url = `//${r.netloc}${url}`
  if (r.query) url += `?${r.query}`
  if (r.fragment) url += `#${r.fragment}`
  return url
}

// ------------------------------------------------------------ Python repr / type names / json.dumps

const isPrintable = (cp: number): boolean => {
  let lo = 0,
    hi = PY_PRINTABLE_RANGES.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [a, b] = PY_PRINTABLE_RANGES[mid]
    if (cp < a) hi = mid - 1
    else if (cp > b) lo = mid + 1
    else return true
  }
  return false
}

const pyFloatRepr = (value: number): string => {
  if (Number.isNaN(value)) return 'nan'
  if (value === Infinity) return 'inf'
  if (value === -Infinity) return '-inf'
  if (Object.is(value, -0)) return '-0.0'
  if (value === 0) return '0.0'
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(value)
  const js = String(abs)
  let mantissa = js
  let e = 0
  const ei = js.search(/[eE]/)
  if (ei >= 0) {
    mantissa = js.slice(0, ei)
    e = Number(js.slice(ei + 1))
  }
  let digits = mantissa
  const intLen = mantissa.includes('.') ? mantissa.indexOf('.') : mantissa.length
  digits = digits.replace('.', '')
  let lead = 0
  while (lead < digits.length - 1 && digits[lead] === '0') lead += 1
  digits = digits.slice(lead)
  const exp = intLen - lead - 1 + e
  digits = digits.replace(/0+$/, '')
  if (digits === '') digits = '0'
  if (exp < -4 || exp >= 16) {
    const core = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits
    const expAbs = String(Math.abs(exp)).padStart(2, '0')
    return `${sign}${core}e${exp < 0 ? '-' : '+'}${expAbs}`
  }
  if (exp >= 0) {
    if (digits.length <= exp + 1) return `${sign}${digits}${'0'.repeat(exp + 1 - digits.length)}.0`
    return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`
  }
  return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`
}

const isIntValue = (value: unknown): value is bigint | number =>
  typeof value === 'bigint' ||
  (typeof value === 'number' && Number.isInteger(value) && !Number.isNaN(value))

export function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'bigint') return 'int'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (value instanceof PyFloatNumber) return 'float'
  if (typeof value === 'string') return 'str'
  if (Array.isArray(value)) return 'list'
  if (value instanceof PyDateTime) return 'datetime'
  if (value instanceof ParseResult) return 'ParseResult'
  if (value instanceof PyPattern) return 'Pattern'
  if (value instanceof PlaywrightError) return 'Error'
  if (value instanceof Map) return 'dict'
  if (typeof value === 'object' && value !== null && value.constructor === Object) return 'dict'
  return 'object'
}

const reprString = (text: string): string => {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = quote
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0)!
    if (ch === '\\') out += '\\\\'
    else if (ch === quote) out += `\\${quote}`
    else if (ch === '\t') out += '\\t'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (cp < 0x20 || cp === 0x7f) out += `\\x${cp.toString(16).padStart(2, '0')}`
    else if (!isPrintable(cp)) {
      if (cp <= 0xff) out += `\\x${cp.toString(16).padStart(2, '0')}`
      else if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, '0')}`
      else out += `\\U${cp.toString(16).padStart(8, '0')}`
    } else out += ch
  }
  return out + quote
}

const reprPattern = (pattern: PyPattern): string => {
  let body = pattern.pattern
  if (Array.from(body).length > 200) {
    body = Array.from(body).slice(0, 200).join('') + '...'
  }
  const names: string[] = []
  if (pattern.flags & RE_IGNORECASE) names.push('re.IGNORECASE')
  if (pattern.flags & RE_MULTILINE) names.push('re.MULTILINE')
  if (pattern.flags & RE_DOTALL) names.push('re.DOTALL')
  if (pattern.flags & RE_VERBOSE) names.push('re.VERBOSE')
  if (pattern.flags & RE_ASCII) names.push('re.ASCII')
  const flagsText = names.length > 0 ? ', ' + names.join('|') : ''
  return `re.compile(${reprString(body)}${flagsText})`
}

export function pyRepr(value: unknown, seen: Map<object, number> = new Map()): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : pyFloatRepr(value)
  if (value instanceof PyFloatNumber) return pyFloatRepr(value.value)
  if (typeof value === 'string') return reprString(value)
  if (value instanceof PyDateTime) {
    const parts = [value.year, value.month, value.day, value.hour, value.minute]
    if (value.second !== 0 || value.microsecond !== 0) {
      parts.push(value.second)
      if (value.microsecond !== 0) parts.push(value.microsecond)
    }
    return value.tzinfoMinutes === null
      ? `datetime.datetime(${parts.join(', ')})`
      : value.tzinfoMinutes === 0
        ? `datetime.datetime(${parts.join(', ')}, tzinfo=datetime.timezone.utc)`
        : `datetime.datetime(${parts.join(', ')}, tzinfo=datetime.timezone(datetime.timedelta(minutes=${value.tzinfoMinutes})))`
  }
  if (value instanceof ParseResult) {
    const f = value.fields()
    return `ParseResult(scheme=${reprString(f[0])}, netloc=${reprString(f[1])}, path=${reprString(f[2])}, params=${reprString(f[3])}, query=${reprString(f[4])}, fragment=${reprString(f[5])})`
  }
  if (value instanceof PyPattern) return reprPattern(value)
  if (value instanceof PlaywrightError) return `Error(${reprString(value.message)})`
  if (typeof value === 'object' && value !== null) {
    const id = seen.get(value)
    if (id !== undefined) {
      if (Array.isArray(value)) return '[...]'
      if (value instanceof Map || value.constructor === Object) return '{...}'
    }
    seen.set(value, 1)
    try {
      if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item, seen)).join(', ')}]`
      if (value instanceof Map) {
        return `{${[...value.entries()].map(([k, v]) => `${pyRepr(k, seen)}: ${pyRepr(v, seen)}`).join(', ')}}`
      }
      if (value.constructor === Object) {
        const obj = value as Record<string, unknown>
        return `{${Object.keys(obj)
          .map((k) => `${reprString(k)}: ${pyRepr(obj[k], seen)}`)
          .join(', ')}}`
      }
    } finally {
      seen.delete(value)
    }
  }
  return `<${pyTypeName(value)}>`
}

export type PyJsonDumpsOptions = { ensureAscii?: boolean; allowNan?: boolean }

export function pyJsonDumps(
  value: unknown,
  options: PyJsonDumpsOptions = { ensureAscii: false, allowNan: false }
): string {
  const ensureAscii = options.ensureAscii ?? false
  const allowNan = options.allowNan ?? false
  const stack = new Set<object>()
  const encodeString = (text: string): string => {
    let out = '"'
    for (const ch of Array.from(text)) {
      const cp = ch.codePointAt(0)!
      if (ch === '"') out += '\\"'
      else if (ch === '\\') out += '\\\\'
      else if (ch === '\b') out += '\\b'
      else if (ch === '\f') out += '\\f'
      else if (ch === '\n') out += '\\n'
      else if (ch === '\r') out += '\\r'
      else if (ch === '\t') out += '\\t'
      else if (cp < 0x20) out += `\\u${cp.toString(16).padStart(4, '0')}`
      else if (ensureAscii && cp > 0x7f) {
        if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, '0')}`
        else {
          const v = cp - 0x10000
          out += `\\u${(0xd800 + (v >> 10)).toString(16).padStart(4, '0')}`
          out += `\\u${(0xdc00 + (v & 0x3ff)).toString(16).padStart(4, '0')}`
        }
      } else if (ensureAscii && cp === 0x7f) out += '\\u007f'
      else out += ch
    }
    return out + '"'
  }
  const intToString = (value: bigint): string => {
    const digits = value.toString()
    const count = digits.startsWith('-') ? digits.length - 1 : digits.length
    if (count > 4300)
      throw new ValueError(
        `Exceeds the limit (4300 digits) for integer string conversion: value has ${count} digits; use sys.set_int_max_str_digits() to increase the limit`
      )
    return digits
  }
  const floatString = (value: number): string => {
    if (Number.isNaN(value) || !Number.isFinite(value)) {
      if (!allowNan) {
        const text = Number.isNaN(value) ? 'nan' : value > 0 ? 'inf' : '-inf'
        throw new ValueError(`Out of range float values are not JSON compliant: ${text}`)
      }
      if (Number.isNaN(value)) return 'NaN'
      return value > 0 ? 'Infinity' : '-Infinity'
    }
    return pyFloatRepr(value)
  }
  const encode = (val: unknown): string => {
    if (val === null || val === undefined) return 'null'
    if (typeof val === 'boolean') return val ? 'true' : 'false'
    if (typeof val === 'bigint') return intToString(val)
    if (typeof val === 'number') {
      if (Number.isInteger(val) && !Object.is(val, -0)) return intToString(BigInt(val))
      return floatString(val)
    }
    if (val instanceof PyFloatNumber) return floatString(val.value)
    if (typeof val === 'string') return encodeString(val)
    if (val instanceof ParseResult) return `[${val.fields().map(encodeString).join(', ')}]`
    if (
      val instanceof PyDateTime ||
      val instanceof PyPattern ||
      val instanceof PlaywrightError ||
      val instanceof Map ||
      Array.isArray(val) ||
      typeof val === 'object'
    ) {
      if (val instanceof Map) {
        if (stack.has(val)) throw new ValueError('Circular reference detected')
        stack.add(val)
        try {
          const pairs: string[] = []
          for (const [k, v] of val) {
            let key: string
            if (typeof k === 'string') key = k
            else if (k === null) key = 'null'
            else if (typeof k === 'boolean') key = k ? 'true' : 'false'
            else if (typeof k === 'bigint') key = intToString(k)
            else if (typeof k === 'number')
              key =
                Number.isInteger(k) && !Object.is(k, -0) ? intToString(BigInt(k)) : floatString(k)
            else if (k instanceof PyFloatNumber) key = floatString(k.value)
            else
              throw new PyTypeError(
                `keys must be str, int, float, bool or None, not ${pyTypeName(k)}`
              )
            pairs.push(`${encodeString(key)}: ${encode(v)}`)
          }
          return `{${pairs.join(', ')}}`
        } finally {
          stack.delete(val)
        }
      }
      if (Array.isArray(val)) {
        if (stack.has(val)) throw new ValueError('Circular reference detected')
        stack.add(val)
        try {
          return `[${val.map(encode).join(', ')}]`
        } finally {
          stack.delete(val)
        }
      }
      if (val.constructor === Object) {
        if (stack.has(val)) throw new ValueError('Circular reference detected')
        stack.add(val)
        try {
          const obj = val as Record<string, unknown>
          return `{${Object.keys(obj)
            .map((k) => `${encodeString(k)}: ${encode(obj[k])}`)
            .join(', ')}}`
        } finally {
          stack.delete(val)
        }
      }
      throw new PyTypeError(`Object of type ${pyTypeName(val)} is not JSON serializable`)
    }
    throw new PyTypeError(`Object of type ${pyTypeName(val)} is not JSON serializable`)
  }
  return encode(value)
}

/** capture.py `json_text`: compact JSON or the plain non-serialisable note. */
export function jsonText(value: unknown): string {
  try {
    return pyJsonDumps(value, { ensureAscii: false, allowNan: false })
  } catch (error) {
    if (error instanceof PyTypeError || error instanceof ValueError)
      return `(the result is not JSON-serialisable: ${pyTypeName(value)}) ${pyRepr(value)}`
    throw error
  }
}

void pyStripText
