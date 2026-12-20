/** Explicit literal-tag codec (iterative stack + visited memo; preserves DAG sharing). */
import { CpuOffloadError } from './agentThreadBrowserCpuOffload'
import { PyFloatNumber } from './agentThreadBrowserPyJson'
import { PyDateTime, PyPattern, ParseResult, PlaywrightError } from './agentThreadBrowserPyValue'
import { ProbeResult } from './agentThreadBrowserObserve'

const TAG_NUM = 'num',
  TAG_BIG = 'bigint',
  TAG_FLOAT = 'PyFloatNumber',
  TAG_DATE = 'PyDateTime'
const TAG_PATTERN = 'PyPattern',
  TAG_PARSE = 'ParseResult',
  TAG_PROBE = 'ProbeResult',
  TAG_OBJ = 'obj'
const CLASS_TAGS = [TAG_FLOAT, TAG_DATE, TAG_PATTERN, TAG_PARSE, TAG_PROBE] as const
type ClassTag = (typeof CLASS_TAGS)[number]
const isClassTag = (v: unknown): v is ClassTag =>
  typeof v === 'string' && (CLASS_TAGS as readonly string[]).includes(v)
const isPlain = (v: object): boolean => {
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
const encNum = (n: number): unknown =>
  Number.isNaN(n)
    ? { __t: TAG_NUM, v: 'nan' }
    : n === Infinity
      ? { __t: TAG_NUM, v: 'inf' }
      : n === -Infinity
        ? { __t: TAG_NUM, v: '-inf' }
        : Object.is(n, -0)
          ? { __t: TAG_NUM, v: '-0' }
          : n
const decNum = (v: unknown): number =>
  typeof v === 'object' && v !== null
    ? decNum((v as { v: unknown }).v)
    : v === 'nan'
      ? NaN
      : v === 'inf'
        ? Infinity
        : v === '-inf'
          ? -Infinity
          : v === '-0'
            ? -0
            : Number(v)
const scanEncode = (root: unknown): boolean => {
  const stack: unknown[] = [root]
  const seen = new Set<object>()
  while (stack.length > 0) {
    const v = stack.pop()
    if (v === null || v === undefined || typeof v === 'string' || typeof v === 'boolean') continue
    if (typeof v === 'number') {
      if (encNum(v) !== v) return true
      continue
    }
    if (typeof v === 'bigint') return true
    if (typeof v === 'function') throw new CpuOffloadError('cannot offload a function')
    if (v instanceof PlaywrightError) throw new CpuOffloadError('cannot offload PlaywrightError')
    if (v instanceof Error) throw new CpuOffloadError('cannot offload Error instance')
    if (v instanceof Uint8Array) continue
    if (typeof v !== 'object') throw new CpuOffloadError('cannot offload value')
    const o = v as object
    if (seen.has(o)) continue
    if (
      o instanceof PyFloatNumber ||
      o instanceof PyDateTime ||
      o instanceof PyPattern ||
      o instanceof ParseResult ||
      o instanceof ProbeResult
    )
      return true
    if (Array.isArray(o)) {
      seen.add(o)
      for (const x of o) stack.push(x)
      continue
    }
    if (o instanceof Map) {
      seen.add(o)
      for (const [k, val] of o) {
        stack.push(k)
        stack.push(val)
      }
      continue
    }
    if (o instanceof Set) {
      seen.add(o)
      for (const val of o) stack.push(val)
      continue
    }
    if (!isPlain(o)) throw new CpuOffloadError('cannot offload unknown class instance')
    if (
      Object.prototype.hasOwnProperty.call(o, '__t') ||
      Object.prototype.hasOwnProperty.call(o, '__proto__')
    )
      return true
    seen.add(o)
    for (const val of Object.values(o)) stack.push(val)
  }
  return false
}
const scanDecode = (root: unknown): boolean => {
  const stack: unknown[] = [root]
  const seen = new Set<object>()
  while (stack.length > 0) {
    const v = stack.pop()
    if (v === null || v === undefined || typeof v !== 'object' || v instanceof Uint8Array) continue
    const o = v as object
    if (seen.has(o)) continue
    seen.add(o)
    if (Array.isArray(o)) {
      for (const x of o) stack.push(x)
      continue
    }
    if (o instanceof Map) {
      for (const [k, val] of o) {
        stack.push(k)
        stack.push(val)
      }
      continue
    }
    if (o instanceof Set) {
      for (const val of o) stack.push(val)
      continue
    }
    if (!isPlain(o)) throw new CpuOffloadError('cannot decode unknown class instance')
    const tag = (o as { __t?: unknown }).__t
    if (tag !== undefined) return true
    for (const val of Object.values(o)) stack.push(val)
  }
  return false
}
type EncodeTask =
  { op: 'visit'; src: unknown; assign: (v: unknown) => void } | { op: 'finish'; src: object }
export function encodeValue(root: unknown): unknown {
  if (!scanEncode(root)) return root
  let result: unknown
  const memo = new Map<object, unknown>()
  const visiting = new Set<object>()
  const stack: EncodeTask[] = [
    {
      op: 'visit',
      src: root,
      assign: (v) => {
        result = v
      }
    }
  ]
  while (stack.length > 0) {
    const task = stack.pop()!
    if (task.op === 'finish') {
      visiting.delete(task.src)
      continue
    }
    const src = task.src
    if (src === null || src === undefined || typeof src === 'string' || typeof src === 'boolean') {
      task.assign(src)
      continue
    }
    if (typeof src === 'number') {
      task.assign(encNum(src))
      continue
    }
    if (typeof src === 'bigint') {
      task.assign({ __t: TAG_BIG, v: src.toString() })
      continue
    }
    if (typeof src === 'function') throw new CpuOffloadError('cannot offload a function')
    if (src instanceof PlaywrightError) throw new CpuOffloadError('cannot offload PlaywrightError')
    if (src instanceof Error) throw new CpuOffloadError('cannot offload Error instance')
    if (src instanceof Uint8Array) {
      task.assign(src)
      continue
    }
    if (typeof src !== 'object') throw new CpuOffloadError('cannot offload value')
    const obj = src as object
    if (visiting.has(obj)) throw new CpuOffloadError('cyclic offload value')
    if (memo.has(obj)) {
      task.assign(memo.get(obj))
      continue
    }
    if (obj instanceof PyFloatNumber) {
      const tag = { __t: TAG_FLOAT, v: encNum(obj.value) }
      memo.set(obj, tag)
      task.assign(tag)
      continue
    }
    if (obj instanceof PyDateTime) {
      const tag = {
        __t: TAG_DATE,
        f: [
          obj.year,
          obj.month,
          obj.day,
          obj.hour,
          obj.minute,
          obj.second,
          obj.microsecond,
          obj.tzinfoMinutes
        ]
      }
      memo.set(obj, tag)
      task.assign(tag)
      continue
    }
    if (obj instanceof PyPattern) {
      const tag = { __t: TAG_PATTERN, pattern: obj.pattern, flags: obj.flags }
      memo.set(obj, tag)
      task.assign(tag)
      continue
    }
    if (obj instanceof ParseResult) {
      const tag = { __t: TAG_PARSE, f: [...obj.fields()] }
      memo.set(obj, tag)
      task.assign(tag)
      continue
    }
    if (obj instanceof ProbeResult) {
      const tag = {
        __t: TAG_PROBE,
        hidden: [...obj.hidden],
        visible: [...obj.visible],
        passwords: [...obj.passwords],
        truncated: obj.truncated
      }
      memo.set(obj, tag)
      task.assign(tag)
      continue
    }
    if (Array.isArray(obj)) {
      const out: unknown[] = []
      memo.set(obj, out)
      visiting.add(obj)
      task.assign(out)
      stack.push({ op: 'finish', src: obj })
      for (let i = obj.length - 1; i >= 0; i--)
        stack.push({
          op: 'visit',
          src: obj[i],
          assign: (v) => {
            out[i] = v
          }
        })
      continue
    }
    if (obj instanceof Map) {
      const out = new Map<unknown, unknown>()
      memo.set(obj, out)
      visiting.add(obj)
      task.assign(out)
      stack.push({ op: 'finish', src: obj })
      for (const [k, v] of [...obj.entries()].reverse()) {
        const pair: { k?: unknown; v?: unknown; done: number } = { done: 0 }
        stack.push({
          op: 'visit',
          src: v,
          assign: (x) => {
            pair.v = x
            pair.done += 1
            if (pair.done === 2) out.set(pair.k, pair.v)
          }
        })
        stack.push({
          op: 'visit',
          src: k,
          assign: (x) => {
            pair.k = x
            pair.done += 1
            if (pair.done === 2) out.set(pair.k, pair.v)
          }
        })
      }
      continue
    }
    if (obj instanceof Set) {
      const out = new Set<unknown>()
      memo.set(obj, out)
      visiting.add(obj)
      task.assign(out)
      stack.push({ op: 'finish', src: obj })
      for (const v of [...obj].reverse())
        stack.push({ op: 'visit', src: v, assign: (x) => out.add(x) })
      continue
    }
    if (!isPlain(obj)) throw new CpuOffloadError('cannot offload unknown class instance')
    const escape =
      Object.prototype.hasOwnProperty.call(obj, '__t') ||
      Object.prototype.hasOwnProperty.call(obj, '__proto__') ||
      Object.getPrototypeOf(obj) === null
    const fields: Record<string, unknown> = {}
    const out = escape
      ? { __t: TAG_OBJ, v: fields, np: Object.getPrototypeOf(obj) === null }
      : fields
    memo.set(obj, out)
    visiting.add(obj)
    task.assign(out)
    stack.push({ op: 'finish', src: obj })
    for (const [k, v] of Object.entries(obj).reverse())
      stack.push({
        op: 'visit',
        src: v,
        assign: (x) => {
          Object.defineProperty(fields, k, {
            value: x,
            writable: true,
            enumerable: true,
            configurable: true
          })
        }
      })
  }
  return result
}
type DecodeTask =
  { op: 'visit'; src: unknown; assign: (v: unknown) => void } | { op: 'finish'; src: object }
export function decodeValue(root: unknown): unknown {
  if (!scanDecode(root)) return root
  let result: unknown
  const memo = new Map<object, unknown>()
  const visiting = new Set<object>()
  const stack: DecodeTask[] = [
    {
      op: 'visit',
      src: root,
      assign: (v) => {
        result = v
      }
    }
  ]
  while (stack.length > 0) {
    const task = stack.pop()!
    if (task.op === 'finish') {
      visiting.delete(task.src)
      continue
    }
    const src = task.src
    if (
      src === null ||
      src === undefined ||
      typeof src === 'string' ||
      typeof src === 'boolean' ||
      typeof src === 'number' ||
      typeof src === 'bigint' ||
      src instanceof Uint8Array
    ) {
      task.assign(src)
      continue
    }
    if (typeof src !== 'object') throw new CpuOffloadError('invalid encoded offload value')
    const obj = src as object
    if (visiting.has(obj)) throw new CpuOffloadError('cyclic offload value')
    if (memo.has(obj)) {
      task.assign(memo.get(obj))
      continue
    }
    if (Array.isArray(obj)) {
      const out: unknown[] = []
      memo.set(obj, out)
      visiting.add(obj)
      task.assign(out)
      stack.push({ op: 'finish', src: obj })
      for (let i = obj.length - 1; i >= 0; i--)
        stack.push({
          op: 'visit',
          src: obj[i],
          assign: (v) => {
            out[i] = v
          }
        })
      continue
    }
    if (obj instanceof Map) {
      const out = new Map<unknown, unknown>()
      memo.set(obj, out)
      visiting.add(obj)
      task.assign(out)
      stack.push({ op: 'finish', src: obj })
      for (const [k, v] of [...obj.entries()].reverse()) {
        const pair: { k?: unknown; v?: unknown; done: number } = { done: 0 }
        stack.push({
          op: 'visit',
          src: v,
          assign: (x) => {
            pair.v = x
            pair.done += 1
            if (pair.done === 2) out.set(pair.k, pair.v)
          }
        })
        stack.push({
          op: 'visit',
          src: k,
          assign: (x) => {
            pair.k = x
            pair.done += 1
            if (pair.done === 2) out.set(pair.k, pair.v)
          }
        })
      }
      continue
    }
    if (obj instanceof Set) {
      const out = new Set<unknown>()
      memo.set(obj, out)
      visiting.add(obj)
      task.assign(out)
      stack.push({ op: 'finish', src: obj })
      for (const v of [...obj].reverse())
        stack.push({ op: 'visit', src: v, assign: (x) => out.add(x) })
      continue
    }
    if (!isPlain(obj)) throw new CpuOffloadError('cannot decode unknown class instance')
    const rec = obj as { __t?: unknown; [k: string]: unknown }
    const tag = rec.__t
    if (tag === TAG_NUM) {
      task.assign(decNum(rec.v))
      continue
    }
    if (tag === TAG_BIG) {
      task.assign(BigInt(rec.v as string))
      continue
    }
    if (tag === TAG_FLOAT) {
      task.assign(new PyFloatNumber(decNum(rec.v)))
      continue
    }
    if (tag === TAG_DATE) {
      const f = rec.f as number[]
      task.assign(new PyDateTime(f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7] as number | null))
      continue
    }
    if (tag === TAG_PATTERN) {
      task.assign(new PyPattern(rec.pattern as string, rec.flags as number))
      continue
    }
    if (tag === TAG_PARSE) {
      const f = rec.f as string[]
      task.assign(new ParseResult(f[0], f[1], f[2], f[3], f[4], f[5]))
      continue
    }
    if (tag === TAG_PROBE) {
      task.assign(
        new ProbeResult({
          hidden: rec.hidden as string[],
          visible: rec.visible as string[],
          passwords: rec.passwords as string[],
          truncated: Boolean(rec.truncated)
        })
      )
      continue
    }
    if (tag !== undefined && tag !== TAG_OBJ)
      throw new CpuOffloadError('invalid encoded offload value')
    const fields = tag === TAG_OBJ ? (rec.v as Record<string, unknown>) : rec
    const out: Record<string, unknown> =
      tag === TAG_OBJ && rec.np === true ? Object.create(null) : {}
    memo.set(obj, out)
    visiting.add(obj)
    task.assign(out)
    stack.push({ op: 'finish', src: obj })
    for (const [k, v] of Object.entries(fields).reverse())
      stack.push({
        op: 'visit',
        src: v,
        assign: (x) => {
          Object.defineProperty(out, k, {
            value: x,
            writable: true,
            enumerable: true,
            configurable: true
          })
        }
      })
  }
  return result
}
export const CPU_CODEC_TAGS = [TAG_NUM, TAG_BIG, ...CLASS_TAGS, TAG_OBJ] as const

/** Chunked codec (same stack/visited semantics; yields via injected scheduler). */
export type ChunkOptions = {
  schedule?: (fn: () => void) => void
  signal?: AbortSignal
  budgetMs?: number
  smallNodes?: number
  onSlice?: (ms: number) => void
  shouldStop?: () => boolean
}
const nextTick = (schedule: (fn: () => void) => void): Promise<void> =>
  new Promise<void>((resolve) => schedule(resolve))
const isSmall = (root: unknown, limit: number): boolean => {
  const stack: unknown[] = [root]
  const seen = new Set<object>()
  let count = 0
  while (stack.length > 0) {
    const v = stack.pop()
    if (v === null || v === undefined || typeof v !== 'object' || v instanceof Uint8Array) continue
    if (seen.has(v)) continue
    seen.add(v)
    count += 1
    if (count > limit) return false
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x)
      continue
    }
    if (v instanceof Map) {
      for (const [k, val] of v) {
        stack.push(k)
        stack.push(val)
      }
      continue
    }
    if (v instanceof Set) {
      for (const val of v) stack.push(val)
      continue
    }
    if (isPlain(v)) for (const val of Object.values(v)) stack.push(val)
  }
  return true
}
export async function encodeValueChunked(
  root: unknown,
  options: ChunkOptions = {}
): Promise<unknown> {
  if (isSmall(root, options.smallNodes ?? 256)) return encodeValue(root)
  const schedule = options.schedule ?? ((fn) => setImmediate(fn))
  const budget = Math.min(options.budgetMs ?? 20, 20)
  let result: unknown
  const memo = new Map<object, unknown>()
  const visiting = new Set<object>()
  const stack: EncodeTask[] = [
    {
      op: 'visit',
      src: root,
      assign: (v) => {
        result = v
      }
    }
  ]
  let sliceStart = performance.now()
  let steps = 0
  while (stack.length > 0) {
    if (options.signal?.aborted || options.shouldStop?.())
      throw options.signal?.reason ?? new CpuOffloadError('CPU offload cancelled')
    const task = stack.pop()!
    if (task.op === 'finish') {
      visiting.delete(task.src)
    } else {
      const src = task.src
      if (src === null || src === undefined || typeof src === 'string' || typeof src === 'boolean')
        task.assign(src)
      else if (typeof src === 'number') task.assign(encNum(src))
      else if (typeof src === 'bigint') task.assign({ __t: TAG_BIG, v: src.toString() })
      else if (typeof src === 'function') throw new CpuOffloadError('cannot offload a function')
      else if (src instanceof PlaywrightError)
        throw new CpuOffloadError('cannot offload PlaywrightError')
      else if (src instanceof Error) throw new CpuOffloadError('cannot offload Error instance')
      else if (src instanceof Uint8Array) task.assign(src)
      else if (typeof src !== 'object') throw new CpuOffloadError('cannot offload value')
      else {
        const obj = src as object
        if (visiting.has(obj)) throw new CpuOffloadError('cyclic offload value')
        else if (memo.has(obj)) task.assign(memo.get(obj))
        else if (obj instanceof PyFloatNumber) {
          const tag = { __t: TAG_FLOAT, v: encNum(obj.value) }
          memo.set(obj, tag)
          task.assign(tag)
        } else if (obj instanceof PyDateTime) {
          const tag = {
            __t: TAG_DATE,
            f: [
              obj.year,
              obj.month,
              obj.day,
              obj.hour,
              obj.minute,
              obj.second,
              obj.microsecond,
              obj.tzinfoMinutes
            ]
          }
          memo.set(obj, tag)
          task.assign(tag)
        } else if (obj instanceof PyPattern) {
          const tag = { __t: TAG_PATTERN, pattern: obj.pattern, flags: obj.flags }
          memo.set(obj, tag)
          task.assign(tag)
        } else if (obj instanceof ParseResult) {
          const tag = { __t: TAG_PARSE, f: [...obj.fields()] }
          memo.set(obj, tag)
          task.assign(tag)
        } else if (obj instanceof ProbeResult) {
          const tag = {
            __t: TAG_PROBE,
            hidden: [...obj.hidden],
            visible: [...obj.visible],
            passwords: [...obj.passwords],
            truncated: obj.truncated
          }
          memo.set(obj, tag)
          task.assign(tag)
        } else if (Array.isArray(obj)) {
          const out: unknown[] = []
          memo.set(obj, out)
          visiting.add(obj)
          task.assign(out)
          stack.push({ op: 'finish', src: obj })
          for (let i = obj.length - 1; i >= 0; i--)
            stack.push({
              op: 'visit',
              src: obj[i],
              assign: (v) => {
                out[i] = v
              }
            })
        } else if (obj instanceof Map) {
          const out = new Map<unknown, unknown>()
          memo.set(obj, out)
          visiting.add(obj)
          task.assign(out)
          stack.push({ op: 'finish', src: obj })
          for (const [k, v] of [...obj.entries()].reverse()) {
            const pair: { k?: unknown; v?: unknown; done: number } = { done: 0 }
            stack.push({
              op: 'visit',
              src: v,
              assign: (x) => {
                pair.v = x
                pair.done += 1
                if (pair.done === 2) out.set(pair.k, pair.v)
              }
            })
            stack.push({
              op: 'visit',
              src: k,
              assign: (x) => {
                pair.k = x
                pair.done += 1
                if (pair.done === 2) out.set(pair.k, pair.v)
              }
            })
          }
        } else if (obj instanceof Set) {
          const out = new Set<unknown>()
          memo.set(obj, out)
          visiting.add(obj)
          task.assign(out)
          stack.push({ op: 'finish', src: obj })
          for (const v of [...obj].reverse())
            stack.push({ op: 'visit', src: v, assign: (x) => out.add(x) })
        } else if (!isPlain(obj)) throw new CpuOffloadError('cannot offload unknown class instance')
        else {
          const escape =
            Object.prototype.hasOwnProperty.call(obj, '__t') ||
            Object.prototype.hasOwnProperty.call(obj, '__proto__') ||
            Object.getPrototypeOf(obj) === null
          const fields: Record<string, unknown> = {}
          const out = escape
            ? { __t: TAG_OBJ, v: fields, np: Object.getPrototypeOf(obj) === null }
            : fields
          memo.set(obj, out)
          visiting.add(obj)
          task.assign(out)
          stack.push({ op: 'finish', src: obj })
          for (const [k, v] of Object.entries(obj).reverse())
            stack.push({
              op: 'visit',
              src: v,
              assign: (x) => {
                Object.defineProperty(fields, k, {
                  value: x,
                  writable: true,
                  enumerable: true,
                  configurable: true
                })
              }
            })
        }
      }
    }
    steps += 1
    if (performance.now() - sliceStart >= budget) {
      options.onSlice?.(performance.now() - sliceStart)
      await nextTick(schedule)
      if (options.signal?.aborted || options.shouldStop?.())
        throw options.signal?.reason ?? new CpuOffloadError('CPU offload cancelled')
      sliceStart = performance.now()
      steps = 0
    }
  }
  return result
}
export async function decodeValueChunked(
  root: unknown,
  options: ChunkOptions = {}
): Promise<unknown> {
  if (isSmall(root, options.smallNodes ?? 256)) return decodeValue(root)
  const schedule = options.schedule ?? ((fn) => setImmediate(fn))
  const budget = Math.min(options.budgetMs ?? 20, 20)
  let result: unknown
  const memo = new Map<object, unknown>()
  const visiting = new Set<object>()
  const stack: DecodeTask[] = [
    {
      op: 'visit',
      src: root,
      assign: (v) => {
        result = v
      }
    }
  ]
  let sliceStart = performance.now()
  let steps = 0
  while (stack.length > 0) {
    if (options.signal?.aborted || options.shouldStop?.())
      throw options.signal?.reason ?? new CpuOffloadError('CPU offload cancelled')
    const task = stack.pop()!
    if (task.op === 'finish') {
      visiting.delete(task.src)
    } else {
      const src = task.src
      if (
        src === null ||
        src === undefined ||
        typeof src === 'string' ||
        typeof src === 'boolean' ||
        typeof src === 'number' ||
        typeof src === 'bigint' ||
        src instanceof Uint8Array
      )
        task.assign(src)
      else if (typeof src !== 'object') throw new CpuOffloadError('invalid encoded offload value')
      else {
        const obj = src as object
        if (visiting.has(obj)) throw new CpuOffloadError('cyclic offload value')
        else if (memo.has(obj)) task.assign(memo.get(obj))
        else if (Array.isArray(obj)) {
          const out: unknown[] = []
          memo.set(obj, out)
          visiting.add(obj)
          task.assign(out)
          stack.push({ op: 'finish', src: obj })
          for (let i = obj.length - 1; i >= 0; i--)
            stack.push({
              op: 'visit',
              src: obj[i],
              assign: (v) => {
                out[i] = v
              }
            })
        } else if (obj instanceof Map) {
          const out = new Map<unknown, unknown>()
          memo.set(obj, out)
          visiting.add(obj)
          task.assign(out)
          stack.push({ op: 'finish', src: obj })
          for (const [k, v] of [...obj.entries()].reverse()) {
            const pair: { k?: unknown; v?: unknown; done: number } = { done: 0 }
            stack.push({
              op: 'visit',
              src: v,
              assign: (x) => {
                pair.v = x
                pair.done += 1
                if (pair.done === 2) out.set(pair.k, pair.v)
              }
            })
            stack.push({
              op: 'visit',
              src: k,
              assign: (x) => {
                pair.k = x
                pair.done += 1
                if (pair.done === 2) out.set(pair.k, pair.v)
              }
            })
          }
        } else if (obj instanceof Set) {
          const out = new Set<unknown>()
          memo.set(obj, out)
          visiting.add(obj)
          task.assign(out)
          stack.push({ op: 'finish', src: obj })
          for (const v of [...obj].reverse())
            stack.push({ op: 'visit', src: v, assign: (x) => out.add(x) })
        } else if (!isPlain(obj)) throw new CpuOffloadError('cannot decode unknown class instance')
        else {
          const rec = obj as { __t?: unknown; [k: string]: unknown }
          const tag = rec.__t
          if (tag === TAG_NUM) task.assign(decNum(rec.v))
          else if (tag === TAG_BIG) task.assign(BigInt(rec.v as string))
          else if (tag === TAG_FLOAT) task.assign(new PyFloatNumber(decNum(rec.v)))
          else if (tag === TAG_DATE) {
            const f = rec.f as number[]
            task.assign(
              new PyDateTime(f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7] as number | null)
            )
          } else if (tag === TAG_PATTERN)
            task.assign(new PyPattern(rec.pattern as string, rec.flags as number))
          else if (tag === TAG_PARSE) {
            const f = rec.f as string[]
            task.assign(new ParseResult(f[0], f[1], f[2], f[3], f[4], f[5]))
          } else if (tag === TAG_PROBE)
            task.assign(
              new ProbeResult({
                hidden: rec.hidden as string[],
                visible: rec.visible as string[],
                passwords: rec.passwords as string[],
                truncated: Boolean(rec.truncated)
              })
            )
          else if (tag !== undefined && tag !== TAG_OBJ)
            throw new CpuOffloadError('invalid encoded offload value')
          else {
            const fields = tag === TAG_OBJ ? (rec.v as Record<string, unknown>) : rec
            const out: Record<string, unknown> =
              tag === TAG_OBJ && rec.np === true ? Object.create(null) : {}
            memo.set(obj, out)
            visiting.add(obj)
            task.assign(out)
            stack.push({ op: 'finish', src: obj })
            for (const [k, v] of Object.entries(fields).reverse())
              stack.push({
                op: 'visit',
                src: v,
                assign: (x) => {
                  Object.defineProperty(out, k, {
                    value: x,
                    writable: true,
                    enumerable: true,
                    configurable: true
                  })
                }
              })
          }
        }
      }
    }
    steps += 1
    if (performance.now() - sliceStart >= budget) {
      options.onSlice?.(performance.now() - sliceStart)
      await nextTick(schedule)
      if (options.signal?.aborted || options.shouldStop?.())
        throw options.signal?.reason ?? new CpuOffloadError('CPU offload cancelled')
      sliceStart = performance.now()
      steps = 0
    }
  }
  if (steps > 0) options.onSlice?.(performance.now() - sliceStart)
  return result
}
