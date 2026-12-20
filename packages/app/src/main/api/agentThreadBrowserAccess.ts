/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/access.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * How a tool reaches the agent's shared browser: the service key and its contract.
 * The `browser` plugin publishes a BrowserAccess under `runtime_services[BROWSER_SERVICE]`; any
 * tool reads it through `browserAccess` or `agentSession` without importing the plugin.
 * The Python `@runtime_checkable Protocol` structural check becomes `isBrowserAccess`.
 */

export const BROWSER_SERVICE = 'browser'

/** Hands out the agent's BrowserSession for one tool call. */
export interface BrowserAccess<TSession = unknown> {
  /** The current session without any gate, `null` before the first one exists. */
  readonly session: TSession | null
  /**
   * Apply the publisher's per-call gates (sandbox, host resources, closed session) and raise a
   * BrowserError when this call may not use the browser.
   */
  prepare(context: unknown): Promise<TSession>
}

/** Python runtime_checkable `isinstance(value, BrowserAccess)` (session and prepare attrs). */
export function isBrowserAccess(value: unknown): value is BrowserAccess {
  return (
    typeof value === 'object' &&
    value !== null &&
    'session' in value &&
    typeof (value as { prepare?: unknown }).prepare === 'function'
  )
}

const runtimeServices = (context: unknown): ReadonlyMap<unknown, unknown> | object | null => {
  if (typeof context !== 'object' || context === null) return null
  const services = (context as { runtime_services?: unknown }).runtime_services
  if (services === null || services === undefined) return null
  if (services instanceof Map) return services
  if (typeof services === 'object') return services
  return null
}

/** The access point published in `context.runtime_services`; `null` when absent. */
export function browserAccess<TSession = unknown>(
  context: unknown
): BrowserAccess<TSession> | null {
  const services = runtimeServices(context)
  if (services === null) return null
  let access: unknown
  if (services instanceof Map) access = services.get(BROWSER_SERVICE)
  else {
    const record = services as Record<string, unknown>
    access = Object.prototype.hasOwnProperty.call(record, BROWSER_SERVICE)
      ? record[BROWSER_SERVICE]
      : undefined
  }
  return isBrowserAccess(access) ? (access as BrowserAccess<TSession>) : null
}

/**
 * The agent's session prepared for the call behind `context`; `null` when no browser is
 * published (the plugin is not loaded); the publisher's refusals raise.
 */
export async function agentSession<TSession = unknown>(context: unknown): Promise<TSession | null> {
  const access = browserAccess<TSession>(context)
  if (access === null) return null
  return await access.prepare(context)
}
