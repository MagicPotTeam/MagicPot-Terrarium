// How a service call is split between the TypeScript implementation and the resident Rust host.
// `ts` is today's behavior and the default. `rust` uses the host and hands back to the
// TypeScript implementation when the host cannot be used. `shadow` runs both for reads only,
// returns the TypeScript result and records the kind of difference, never any value.
// Only Windows has the host: everywhere else every service is `ts`, before anything is looked for.
import { isPackagedElectronApp } from '../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'
import { nodeErrorFromDetail } from './errors'
import { getRustHostClient } from './rustHost'
import {
  RustHostLostError,
  RustHostMethodError,
  RustHostUnavailableError,
  type RustHostClient,
  type RustHostEngine,
  type RustHostServiceCall,
  type RustHostServiceName
} from './types'

export const RUST_HOST_ENGINE_ENV = 'MAGICPOT_RUST_HOST_ENGINE'

const engines: readonly RustHostEngine[] = ['ts', 'shadow', 'rust']
const isEngine = (value: unknown): value is RustHostEngine =>
  typeof value === 'string' && (engines as readonly string[]).includes(value)

/**
 * The configuration is loaded the first time an engine is resolved, not with this module: it
 * brings in the whole main-process configuration, which needs the real electron. Where that is
 * not there (a test without a stand-in for electron) the configuration cannot be read, and that
 * counts as nothing configured, which is `ts`; it is no fault of the host and is not logged.
 */
let configModule: { getConfig: () => unknown } | undefined
let configLoading: Promise<void> | undefined

function loadConfig(): Promise<void> {
  configLoading ??= import('../config/config')
    .then((module) => {
      configModule = module as { getConfig: () => unknown }
    })
    .catch(() => undefined)
  return configLoading
}

function configuredEngine(service: RustHostServiceName): unknown {
  if (!configModule) return undefined
  try {
    // Startup and diagnostics may query this before the persisted config is loaded. An old or
    // hand-edited file may hold anything here; a value of the wrong shape counts as not set.
    const config: unknown = (configModule.getConfig() as { rust_host_config?: unknown })
      .rust_host_config
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined
    return (config as Record<RustHostServiceName, unknown>)[service]
  } catch {
    return undefined
  }
}

/**
 * The engine for one call of one service, read again every time: the environment variable first
 * (it covers every service at once), then the service's configuration field, then `ts`.
 * Unknown values count as not set. A packaged application runs `shadow` as `ts`. On a system
 * other than Windows there is no host to find, so it is `ts` whatever is configured.
 *
 * The configuration starts loading with the first call and is read from the one after it has
 * loaded; runRustHostService waits for it, so a call never misses what is configured.
 */
export function resolveRustHostEngine(
  service: RustHostServiceName,
  env: NodeJS.ProcessEnv = process.env,
  packaged: boolean = isPackagedElectronApp(),
  platform: NodeJS.Platform = process.platform
): RustHostEngine {
  if (platform !== 'win32') return 'ts'
  void loadConfig()
  const fromEnvironment = String(env[RUST_HOST_ENGINE_ENV] ?? '')
    .trim()
    .toLowerCase()
  const fromConfig = configuredEngine(service)
  const chosen = isEngine(fromEnvironment)
    ? fromEnvironment
    : isEngine(fromConfig)
      ? fromConfig
      : 'ts'
  return chosen === 'shadow' && packaged ? 'ts' : chosen
}

/** What differed between the two implementations in a `shadow` read, most significant first. */
export type RustHostShadowDifference =
  'identical' | 'outcome-differs' | 'count-differs' | 'content-differs' | 'error-differs'

/** Lengths of every array in the value, in a fixed order of keys; a cycle is walked once. */
function arrayLengths(value: unknown, into: number[], seen: Set<object>): void {
  if (Array.isArray(value)) {
    into.push(value.length)
    for (const item of value) arrayLengths(item, into, seen)
    return
  }
  if (typeof value === 'object' && value !== null) {
    if (seen.has(value)) return
    seen.add(value)
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record).sort()) arrayLengths(record[key], into, seen)
  }
}

const errorKey = (error: unknown): string => {
  if (error instanceof Error) {
    const { code, message } = error as NodeJS.ErrnoException
    return `${String(code)}:${String(message)}`
  }
  return `:${String(error)}`
}

/** The JSON text of a result without these keys, or undefined for what has none (a cycle). */
const jsonText = (value: unknown, without: readonly string[]): string | undefined => {
  try {
    return JSON.stringify(value, (key, entry: unknown) =>
      without.includes(key) ? undefined : entry
    )
  } catch {
    return undefined
  }
}

/** The kind of difference between the two final results of one read, most significant first. */
export function compareRustHostShadowResults(
  legacyValue: unknown,
  legacyError: unknown,
  rustValue: unknown,
  rustError: unknown,
  clockKeys: readonly string[] = []
): RustHostShadowDifference {
  const legacyFailed = legacyError !== undefined
  const rustFailed = rustError !== undefined
  if (legacyFailed || rustFailed) {
    if (legacyFailed !== rustFailed) return 'outcome-differs'
    return errorKey(legacyError) === errorKey(rustError) ? 'identical' : 'error-differs'
  }
  const legacyLengths: number[] = []
  const rustLengths: number[] = []
  arrayLengths(legacyValue, legacyLengths, new Set())
  arrayLengths(rustValue, rustLengths, new Set())
  if (
    legacyLengths.length !== rustLengths.length ||
    legacyLengths.some((length, index) => length !== rustLengths[index])
  )
    return 'count-differs'
  // The host answers from JSON, so a result without JSON text differs from it whatever it is.
  const legacyText = jsonText(legacyValue, clockKeys)
  const rustText = jsonText(rustValue, clockKeys)
  return legacyText !== undefined && legacyText === rustText ? 'identical' : 'content-differs'
}

/** The rust side as the TypeScript side sees it: an `io` or `message` answer is the error it
 * would have thrown; anything else stays what it is (unavailable, lost, unsupported...). */
function shadowErrorOf(error: unknown): unknown {
  if (error instanceof RustHostMethodError) {
    const nodeError = nodeErrorFromDetail(error.detail)
    if (nodeError) return nodeError
  }
  return error
}

/** Only categories, counts and durations: never a path, a name or content. */
function logShadowComparison(
  call: RustHostServiceCall<unknown>,
  difference: RustHostShadowDifference,
  legacyMs: number,
  rustMs: number
): void {
  try {
    console.info(
      `[RustHost] shadow compare service=${call.service} method=${call.method} ` +
        `difference=${difference} legacyMs=${Math.max(0, Math.round(legacyMs))} ` +
        `rustMs=${Math.max(0, Math.round(rustMs))}`
    )
  } catch {
    // The record is diagnostic only.
  }
}

async function runShadow<T>(call: RustHostServiceCall<T>, client: RustHostClient): Promise<T> {
  // Writes run the TypeScript implementation only: both would write the user's data twice.
  if (!call.readOnly) return call.legacy()
  const legacyStarted = Date.now()
  let legacyValue: T | undefined
  let legacyError: unknown
  try {
    legacyValue = await call.legacy()
  } catch (error) {
    legacyError = error
  }
  const legacyMs = Date.now() - legacyStarted
  const rustStarted = Date.now()
  let rustValue: T | undefined
  let rustError: unknown
  try {
    rustValue = await call.rust(client)
  } catch (error) {
    rustError = shadowErrorOf(error)
  }
  logShadowComparison(
    call,
    compareRustHostShadowResults(legacyValue, legacyError, rustValue, rustError, call.clockKeys),
    legacyMs,
    Date.now() - rustStarted
  )
  if (legacyError !== undefined) throw legacyError
  return legacyValue as T
}

/** The answers that mean the host did nothing for this request: the TypeScript implementation does the whole call instead. */
const isFallbackAnswer = (error: unknown): boolean =>
  error instanceof RustHostUnavailableError ||
  (error instanceof RustHostMethodError &&
    (error.detail.kind === 'unsupported' ||
      error.detail.kind === 'too-large' ||
      error.detail.kind === 'bad-request'))

/** What was said about refused requests so far, one line for each method and reason in a run. */
const refusalsLogged = new Set<string>()

/**
 * A request the running host refused is done by the TypeScript implementation, and nobody would
 * notice that the host never does this one: a wrong parameter looks like a working service.
 */
function logRefusal(call: { service: string; method: string }, error: unknown): void {
  if (!(error instanceof RustHostMethodError)) return
  const line = `[RustHost] refused service=${call.service} method=${call.method} reason=${error.detail.kind}`
  if (refusalsLogged.has(line)) return
  refusalsLogged.add(line)
  console.warn(line)
}

/**
 * The client as one call sees it: it remembers whether any request of the call was answered with
 * `done`, so that a write which already changed something is never redone from the start.
 */
function trackingClient(client: RustHostClient): {
  client: RustHostClient
  answered: () => boolean
} {
  let answered = false
  return {
    answered: () => answered,
    client: {
      call: (method, params, onPart) =>
        client.call(method, params, onPart).then((value) => {
          answered = true
          return value
        })
    }
  }
}

/**
 * Runs one call of a service by the engine chosen for it (see resolveRustHostEngine).
 *
 * `rust`: the host's result, or its error. When the host cannot be used at all (not found, not
 * started, disabled, closing, request too large) or answered `unsupported`, `too-large` or
 * `bad-request`, the TypeScript implementation does the whole call instead. When the process was
 * lost after a request of the call was sent, `afterLoss` does, or the TypeScript implementation
 * when the call gives none; whatever `afterLoss` throws is the answer. The same for a write of
 * which an earlier request was already answered with `done`: the disk may have moved, so it is
 * not redone from the start. An `io`, `message` or `thrown` answer is thrown as the error the
 * TypeScript implementation would have thrown, never redone. Any other error of `rust` (a value
 * that is not valid JSON, for instance) is the answer too.
 */
export async function runRustHostService<T>(
  call: RustHostServiceCall<T>,
  client: RustHostClient = getRustHostClient()
): Promise<T> {
  await loadConfig()
  const engine = resolveRustHostEngine(call.service)
  if (engine === 'ts') return call.legacy()
  if (engine === 'shadow') return runShadow(call, client)
  const tracked = trackingClient(client)
  try {
    return await call.rust(tracked.client)
  } catch (error) {
    const notSent = isFallbackAnswer(error)
    if (notSent) logRefusal(call, error)
    if (error instanceof RustHostLostError || (notSent && !call.readOnly && tracked.answered()))
      return (call.afterLoss ?? call.legacy)()
    if (notSent) return call.legacy()
    if (error instanceof RustHostMethodError) {
      const nodeError = nodeErrorFromDetail(error.detail)
      if (nodeError) throw nodeError
    }
    throw error
  }
}
