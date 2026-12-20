/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/errors.py` and the shared error
 * roots of `src/kohakuterrarium/errors.py` (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace),
 * KohakuTerrarium License 1.0; modified for MagicPot (TypeScript port).
 *
 * Pure error types for the browser runtime. Every message is fixed wording; page-derived text is
 * kept only in `detail`. No Electron, CDP, fs, network or config.
 *
 * Modified for MagicPot (TypeScript port): Python multiple inheritance is modelled with an
 * explicit category tag set per error plus queryable marker base classes whose `Symbol.hasInstance`
 * checks the tags (and whose own instances work by prototype), so every KT `isinstance` pair and
 * `str(e)` text matches the Python matrix; classes are constructible. Every class carries an
 * explicit literal Python class name (`static pythonName` and instance `name`) so bundlers that
 * rename colliding top-level classes cannot change error text, `reasonFor` fallbacks, kinds or
 * the isinstance matrix. `withText` also rewrites a previously cached V8 stack so the old message
 * is not retained there. `toString()` returns the message (`str(e)` semantics, including
 * NotFoundError's unquoted text).
 */

const ERROR_KINDS = new WeakMap<object, Set<string>>()

const FUNCTION_PROTOTYPE: unknown = Object.getPrototypeOf(() => undefined)
const BASE_HAS_INSTANCE = Object.getOwnPropertyDescriptor(
  FUNCTION_PROTOTYPE as object,
  Symbol.hasInstance
)?.value as ((this: unknown, value: unknown) => boolean) | undefined

type ConstructorLike = { pythonName?: string; pythonBaseTags?: readonly string[] }

const ownPythonName = (ctor: object): string | undefined => {
  if (!Object.prototype.hasOwnProperty.call(ctor, 'pythonName')) return undefined
  const value = (ctor as ConstructorLike).pythonName
  return typeof value === 'string' ? value : undefined
}

const PY_BASE_CLOSURE: Readonly<Record<string, readonly string[]>> = {
  Exception: ['BaseException'],
  KeyError: ['LookupError'],
  InvalidRequestError: ['ValueError'],
  ConfigError: ['ValueError'],
  NotFoundError: ['KeyError'],
  TimeoutError: ['OSError'],
  PermissionError: ['OSError']
}

const collectKinds = (target: object, root: object, includeRoot: boolean): Set<string> => {
  const kinds = new Set<string>(['Exception', 'BaseException'])
  let cursor: unknown = target
  while (typeof cursor === 'function') {
    const pythonName = ownPythonName(cursor as object)
    if (pythonName && (cursor !== root || includeRoot)) kinds.add(pythonName)
    const ctor = cursor as ConstructorLike
    if (Object.prototype.hasOwnProperty.call(ctor, 'pythonBaseTags'))
      for (const tag of ctor.pythonBaseTags ?? []) kinds.add(tag)
    if (cursor === root) break
    cursor = Object.getPrototypeOf(cursor)
  }
  let changed = true
  while (changed) {
    changed = false
    for (const tag of [...kinds]) {
      for (const extra of PY_BASE_CLOSURE[tag] ?? []) {
        if (!kinds.has(extra)) {
          kinds.add(extra)
          changed = true
        }
      }
    }
  }
  return kinds
}

const registerKinds = (error: object, target: object, root: object, includeRoot: boolean): void => {
  ERROR_KINDS.set(error, collectKinds(target, root, includeRoot))
}

const tagHasInstance = (ctor: object, value: unknown): boolean => {
  if (BASE_HAS_INSTANCE?.call(ctor, value)) return true
  const pythonName = ownPythonName(ctor)
  return (
    value instanceof Error &&
    pythonName !== undefined &&
    (ERROR_KINDS.get(value)?.has(pythonName) ?? false)
  )
}

/** Queryable Python-style error categories (class names and base class names). */
export function browserErrorKinds(error: unknown): readonly string[] {
  if (!(error instanceof Error)) return []
  return Object.freeze([...(ERROR_KINDS.get(error) ?? [])])
}

/** Python `isinstance(error, <Python class name>)` over registered Python class/base tags. */
export function pyIsInstance(error: unknown, pythonName: string): boolean {
  if (error instanceof Error && error.name === pythonName) return true
  if (
    error instanceof Error &&
    typeof (error as { constructor?: { pythonName?: string } }).constructor?.pythonName ===
      'string' &&
    (error as unknown as { constructor: { pythonName: string } }).constructor.pythonName ===
      pythonName
  )
    return true
  return browserErrorKinds(error).includes(pythonName)
}

/** Local analogue of `kohakuterrarium.errors.KTError`. */
export class KTError extends Error {
  static pythonName = 'KTError'
  static pythonBaseTags: readonly string[] = []

  constructor(message = '') {
    super(message)
    this.name = ownPythonName(new.target as object) ?? 'KTError'
    registerKinds(this, new.target as object, KTError, true)
  }

  override toString(): string {
    return this.message
  }
}

/** JS-only stand-in root for Python built-in error bases (not KTError subclasses). */
class PYBuiltinError extends Error {
  constructor(message = '') {
    super(message)
    this.name = ownPythonName(new.target as object) ?? 'Error'
    registerKinds(this, new.target as object, PYBuiltinError, false)
  }

  override toString(): string {
    return this.message
  }
}

export class OSError extends PYBuiltinError {
  static pythonName = 'OSError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class LookupError extends PYBuiltinError {
  static pythonName = 'LookupError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class KeyError extends LookupError {
  static pythonName = 'KeyError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }

  override toString(): string {
    // Python KeyError.__str__ shows repr(args[0]).
    return `'${this.message.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  }
}

export class ValueError extends PYBuiltinError {
  static pythonName = 'ValueError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class RuntimeError extends PYBuiltinError {
  static pythonName = 'RuntimeError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class TimeoutError extends OSError {
  static pythonName = 'TimeoutError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class PermissionError extends OSError {
  static pythonName = 'PermissionError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class ConfigError extends KTError {
  static pythonName = 'ConfigError'
  static pythonBaseTags: readonly string[] = ['ValueError']

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class NotFoundError extends KTError {
  static pythonName = 'NotFoundError'
  static pythonBaseTags: readonly string[] = ['KeyError']

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class InvalidRequestError extends KTError {
  static pythonName = 'InvalidRequestError'
  static pythonBaseTags: readonly string[] = ['ValueError']

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export class ConflictError extends KTError {
  static pythonName = 'ConflictError'

  static [Symbol.hasInstance](value: unknown): boolean {
    return tagHasInstance(this, value)
  }
}

export type BrowserErrorCategory = 'conflict' | 'invalid-request' | 'permission' | 'timeout'

const categoriesOf = (kinds: Set<string>): ReadonlySet<BrowserErrorCategory> => {
  const categories = new Set<BrowserErrorCategory>()
  if (kinds.has('ConflictError')) categories.add('conflict')
  if (kinds.has('InvalidRequestError')) categories.add('invalid-request')
  if (kinds.has('PermissionError')) categories.add('permission')
  if (kinds.has('TimeoutError')) categories.add('timeout')
  return categories
}

const rewriteStack = (error: Error): void => {
  const current = error.stack
  if (typeof current !== 'string') return
  const lines = current.split('\n')
  const frameIndex = lines.findIndex((line) => /^\s+at /.test(line))
  const header = error.name + (error.message ? `: ${error.message}` : '')
  const frames = frameIndex >= 0 ? lines.slice(frameIndex) : []
  Object.defineProperty(error, 'stack', {
    value: [header, ...frames].join('\n'),
    writable: true,
    configurable: true,
    enumerable: false
  })
}

export class BrowserError extends KTError {
  static pythonName = 'BrowserError'
  static pythonBaseTags: readonly string[] = []

  /** Page-derived text kept apart from the fixed message. */
  detail: string
  readonly categories: ReadonlySet<BrowserErrorCategory>

  constructor(message = '', options?: { detail?: string }) {
    super(message)
    this.detail = options?.detail ?? ''
    this.categories = categoriesOf(ERROR_KINDS.get(this) ?? new Set())
  }

  /** Apply `change` to the message and `detail` in place; returns `this`. */
  withText(change: (text: string) => string): this {
    this.message = change(this.message)
    this.detail = this.detail ? change(this.detail) : ''
    rewriteStack(this)
    return this
  }
}

export class BrowserUnavailableError extends BrowserError {
  static pythonName = 'BrowserUnavailableError'
  static pythonBaseTags: readonly string[] = ['RuntimeError']
}

export class BrowserLaunchError extends BrowserError {
  static pythonName = 'BrowserLaunchError'
  static pythonBaseTags: readonly string[] = ['RuntimeError']
}

export class BrowserClosedError extends BrowserError {
  static pythonName = 'BrowserClosedError'
  static pythonBaseTags: readonly string[] = ['RuntimeError']
}

export class BrowserTimeoutError extends BrowserError {
  static pythonName = 'BrowserTimeoutError'
  static pythonBaseTags: readonly string[] = ['TimeoutError']
}

export class BrowserStateLostError extends BrowserError {
  static pythonName = 'BrowserStateLostError'
  static pythonBaseTags: readonly string[] = ['RuntimeError']
}

export class NoTabError extends BrowserError {
  static pythonName = 'NoTabError'
  static pythonBaseTags: readonly string[] = ['InvalidRequestError']
}

export class TabLimitError extends BrowserError {
  static pythonName = 'TabLimitError'
  static pythonBaseTags: readonly string[] = ['ConflictError']
}

export class DialogPendingError extends BrowserError {
  static pythonName = 'DialogPendingError'
  static pythonBaseTags: readonly string[] = ['ConflictError']
}

export class NavigationBlockedError extends BrowserError {
  static pythonName = 'NavigationBlockedError'
  static pythonBaseTags: readonly string[] = ['PermissionError']
}

export class NavigationError extends BrowserError {
  static pythonName = 'NavigationError'
  static pythonBaseTags: readonly string[] = ['RuntimeError']
}

export class PageNavigatingError extends BrowserError {
  static pythonName = 'PageNavigatingError'
  static pythonBaseTags: readonly string[] = ['RuntimeError']
}

export class ActionSpecError extends BrowserError {
  static pythonName = 'ActionSpecError'
  static pythonBaseTags: readonly string[] = ['InvalidRequestError']
}

export class ActionFailedError extends BrowserError {
  static pythonName = 'ActionFailedError'
}

export class DialogOpenedError extends DialogPendingError {
  static pythonName = 'DialogOpenedError'
  readonly record: unknown

  constructor(record: unknown, message: string, options?: { detail?: string }) {
    super(message, options)
    this.record = record
  }
}

export class DriverError extends BrowserError {
  static pythonName = 'DriverError'
}

export class DriverTimeoutError extends DriverError {
  static pythonName = 'DriverTimeoutError'
  static pythonBaseTags: readonly string[] = ['TimeoutError']
}

export class DriverDisconnectedError extends DriverError {
  static pythonName = 'DriverDisconnectedError'
}

export class PageClosedError extends DriverError {
  static pythonName = 'PageClosedError'
}

export class ContextDestroyedError extends DriverError {
  static pythonName = 'ContextDestroyedError'
}

export class NotFileInputError extends DriverError {
  static pythonName = 'NotFileInputError'
}
