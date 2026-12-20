import type { SessionLogger } from './agentThreadBrowserSessionLifecycle'

export type BrowserLogBase = Readonly<{
  debug(msg: string): void
  warn(msg: string): void
}>

const SAFE_STRING = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/
const REDACTED = '[redacted]'

const formatRest = (item: unknown): string => {
  // An Error's name is normally a fixed class name, but it is writable; filter it like a string.
  if (item instanceof Error) return SAFE_STRING.test(item.name) ? item.name : REDACTED
  if (typeof item === 'string') return SAFE_STRING.test(item) ? item : REDACTED
  if (typeof item === 'number' || typeof item === 'boolean') return String(item)
  return REDACTED
}

const safeCall = (fn: () => void): void => {
  try {
    fn()
  } catch {
    // logging must never affect browser session behaviour
  }
}

export const createBrowserSessionLogger = (base: BrowserLogBase, scope: string): SessionLogger => {
  const prefix = `[browser:${scope}] `
  const format = (message: string, rest: readonly unknown[]): string => {
    const suffix = rest.length === 0 ? '' : ` ${rest.map(formatRest).join(' ')}`
    return `${prefix}${message}${suffix}`
  }
  return Object.freeze({
    debug(message: string, ...rest: unknown[]): void {
      const line = format(message, rest)
      safeCall(() => {
        base.debug(line)
      })
    },
    warning(message: string, ...rest: unknown[]): void {
      const line = format(message, rest)
      safeCall(() => {
        base.warn(line)
      })
    }
  })
}
