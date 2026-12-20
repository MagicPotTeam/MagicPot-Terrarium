/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_access.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port: vitest; the browser plugin and navigate tool are B7 wiring, so the two
 * integration tests use a minimal local BrowserService/navigate shim over the ported access
 * contract; see RV/report-B3e.md).
 */
import { describe, expect, it } from 'vitest'
import { NO_PLUGIN } from './agentThreadBrowserResults'
import { BrowserUnavailableError } from './agentThreadBrowserErrors'
import {
  BROWSER_SERVICE,
  agentSession,
  browserAccess,
  isBrowserAccess,
  type BrowserAccess
} from './agentThreadBrowserAccess'

class Access<TSession = object> implements BrowserAccess<TSession> {
  readonly session: TSession | null
  readonly error: Error | null
  readonly prepared: unknown[] = []

  constructor(options: { session?: TSession | null; error?: Error | null } = {}) {
    this.session = options.session ?? null
    this.error = options.error ?? null
  }

  async prepare(context: unknown): Promise<TSession> {
    this.prepared.push(context)
    if (this.error !== null) throw this.error
    return this.session as TSession
  }
}

const contextWith = (services: unknown): { runtime_services: unknown } => ({
  runtime_services: services
})

// Local stand-in for the B7 browser plugin's published BrowserService.
class BrowserService implements BrowserAccess<object> {
  readonly session: object | null = null
  async prepare(): Promise<object> {
    return {}
  }
}

// Local stand-in for BrowserNavigateTool's no-plugin branch (the tool is B7 wiring).
const navigateWithoutPressedBrowser = async (
  context: unknown
): Promise<{ error: string } | { session: unknown }> => {
  const session = await agentSession(context)
  if (session === null) return { error: NO_PLUGIN }
  return { session }
}

describe('TestBrowserAccess', () => {
  it('test_the_plugin_publishes_its_service_under_the_key', () => {
    const service = new BrowserService()
    const services = { [BROWSER_SERVICE]: service }
    expect(BROWSER_SERVICE).toBe('browser')
    expect(Object.keys(services)).toEqual([BROWSER_SERVICE])
    expect(services[BROWSER_SERVICE]).toBeInstanceOf(BrowserService)
    expect(isBrowserAccess(services[BROWSER_SERVICE])).toBe(true)
  })

  it('test_no_published_browser_reads_as_none', async () => {
    const contexts: unknown[] = [
      null,
      { runtime_services: null },
      contextWith(null),
      contextWith({}),
      contextWith({ network_policy: {} }),
      contextWith({ [BROWSER_SERVICE]: null })
    ]
    for (const context of contexts) {
      expect(browserAccess(context), String(context)).toBeNull()
      expect(await agentSession(context), String(context)).toBeNull()
    }
  })

  it('test_a_published_browser_is_prepared_for_the_calling_context', async () => {
    const session = {}
    const access = new Access({ session })
    const context = contextWith({ [BROWSER_SERVICE]: access })
    expect(browserAccess(context)).toBe(access)
    expect(await agentSession(context)).toBe(session)
    expect(access.prepared).toEqual([context])
  })

  it('test_a_refusal_of_the_gates_is_raised_not_swallowed', async () => {
    const refusal = new BrowserUnavailableError('the sandbox refuses the browser')
    const context = contextWith({
      [BROWSER_SERVICE]: new Access({ error: refusal })
    })
    await expect(agentSession(context)).rejects.toThrow(BrowserUnavailableError)
    await expect(agentSession(context)).rejects.toThrow('sandbox refuses')
  })

  it('test_something_else_under_the_key_is_not_an_access_point', () => {
    const context = contextWith({ [BROWSER_SERVICE]: 'not a service' })
    expect(browserAccess(context)).toBeNull()
  })
})

describe('browser access tool', () => {
  it('test_a_tool_without_a_published_browser_says_the_plugin_is_missing', async () => {
    const result = await navigateWithoutPressedBrowser(contextWith({}))
    expect('error' in result).toBe(true)
    if ('error' in result) expect(result.error).toContain('need the browser plugin')
  })
})
