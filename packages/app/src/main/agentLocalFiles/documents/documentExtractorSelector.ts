import { getConfig } from '../../config/config'
import { isPackagedElectronApp } from '../../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'
import type { DocumentProcessOutcome } from './documentProcessSupervisor'
import {
  createDocumentRustExtractor,
  type DocumentRustAttempt,
  type DocumentRustOptions
} from './documentRustProcess'
import { DOCUMENT_TEXT_PROTOCOL, type DocumentTextRequest } from './documentSchema'
import { createDocumentUtilityExtractor } from './documentUtilityProcess'
import { serializeDocumentTextResult } from './documentWorkerWire'

export const DOCUMENT_TEXT_ENGINE_ENV = 'MAGICPOT_DOCUMENT_TEXT_ENGINE'

export type DocumentTextEngine = 'ts' | 'shadow' | 'rust'

export type DocumentExtractor = {
  extract(request: DocumentTextRequest, signal: AbortSignal): Promise<DocumentProcessOutcome>
  dispose(): void
}

/** Trusted main-owned test dependencies only. No IPC method exposes these options. */
export type DocumentExtractorOptions = {
  env?: () => NodeJS.ProcessEnv
  isPackaged?: () => boolean
  /** Test seams of the Rust helper (spawn and candidates); the packaged check and the report stay fixed. */
  rust?: Pick<DocumentRustOptions, 'spawn' | 'candidates'>
}

/** Consecutive bad Rust attempts after which the rest of this run uses the TypeScript engine. */
export const DOCUMENT_TEXT_RUST_FAILURES_BEFORE_DISABLED = 3

export type DocumentTextDifference =
  | 'identical'
  | 'outcome-differs'
  | 'code-differs'
  | 'text-differs'
  | 'truncation-differs'
  | 'segments-differ'

type RustFallbackCategory = 'not-started' | 'failed' | 'timeout' | 'cancelled'

const engines: readonly DocumentTextEngine[] = ['ts', 'shadow', 'rust']

function isEngine(value: unknown): value is DocumentTextEngine {
  return typeof value === 'string' && (engines as readonly string[]).includes(value)
}

function configuredEngine(): unknown {
  try {
    // Startup and diagnostics may query this before the persisted config is loaded.
    return getConfig().document_text_config?.engine
  } catch {
    return undefined
  }
}

/**
 * The engine for one extraction, read again every time: the environment variable
 * first, then the configuration field, then `ts`. Unknown values count as not set.
 * A packaged application runs `shadow` as `ts`.
 */
export function resolveDocumentTextEngine(
  env: NodeJS.ProcessEnv = process.env,
  packaged: boolean = isPackagedElectronApp()
): DocumentTextEngine {
  const fromEnvironment = String(env[DOCUMENT_TEXT_ENGINE_ENV] ?? '')
    .trim()
    .toLowerCase()
  const fromConfig = configuredEngine()
  if (isEngine(fromEnvironment))
    return fromEnvironment === 'shadow' && packaged ? 'ts' : fromEnvironment
  if (isEngine(fromConfig)) return fromConfig === 'shadow' && packaged ? 'ts' : fromConfig
  return 'ts'
}

// Module-level on purpose: one call site creates a new extractor for every file it reads,
// and the decision to stop using the helper belongs to the whole run, not to one instance.
const rustHealth = { consecutiveFailures: 0, disabled: false }

/** Main-owned test seam: forgets the Rust failures observed so far in this run. */
export function resetDocumentTextRustHealthForTest(): void {
  rustHealth.consecutiveFailures = 0
  rustHealth.disabled = false
}

type DocumentTextSuccess = Extract<DocumentProcessOutcome, { ok: true }>

function isFullFailure(outcome: DocumentProcessOutcome): outcome is Extract<
  DocumentProcessOutcome,
  { ok: false }
> & {
  protocol: typeof DOCUMENT_TEXT_PROTOCOL
} {
  return !outcome.ok && 'protocol' in outcome
}

/** The canonical frame of one outcome; null only when it cannot be serialized, which a settled outcome always can. */
function frameOf(outcome: DocumentProcessOutcome, request: DocumentTextRequest): string | null {
  const value = isFullFailure(outcome)
    ? outcome
    : outcome.ok
      ? outcome
      : {
          protocol: DOCUMENT_TEXT_PROTOCOL,
          jobId: request.jobId,
          format: request.format,
          ok: false as const,
          code: outcome.code
        }
  try {
    return serializeDocumentTextResult(value, request.jobId, request.format)
  } catch {
    return null
  }
}

const joinedText = (result: DocumentTextSuccess): string =>
  result.segments.map((segment) => segment.text).join('')

/** The kind of difference between two outcomes, most significant first. */
export function compareDocumentTextOutcomes(
  legacy: DocumentProcessOutcome,
  rust: DocumentProcessOutcome,
  legacyFrame: string | null,
  rustFrame: string | null
): DocumentTextDifference {
  if (legacyFrame !== null && legacyFrame === rustFrame) return 'identical'
  if (legacy.ok !== rust.ok) return 'outcome-differs'
  if (!legacy.ok || !rust.ok) return 'code-differs'
  if (joinedText(legacy) !== joinedText(rust)) return 'text-differs'
  if (
    legacy.truncated !== rust.truncated ||
    legacy.warnings.length !== rust.warnings.length ||
    legacy.warnings.some((warning, index) => warning !== rust.warnings[index])
  )
    return 'truncation-differs'
  return 'segments-differ'
}

/** Coarse input size, so a record never identifies a file by its exact length. */
function sizeBucket(bytes: number): '<=64KiB' | '<=1MiB' | '<=4MiB' | '<=8MiB' {
  if (bytes <= 64 * 1024) return '<=64KiB'
  if (bytes <= 1024 * 1024) return '<=1MiB'
  if (bytes <= 4 * 1024 * 1024) return '<=4MiB'
  return '<=8MiB'
}

const sideLabel = (outcome: DocumentProcessOutcome): string => (outcome.ok ? 'ok' : outcome.code)
const sideTextLength = (outcome: DocumentProcessOutcome): number =>
  outcome.ok ? outcome.segments.reduce((total, segment) => total + segment.text.length, 0) : 0

/** Only format, size class, outcome classes, lengths and durations: never text, paths, names or hashes. */
function logShadowComparison(
  request: DocumentTextRequest,
  legacy: DocumentProcessOutcome,
  rust: DocumentProcessOutcome,
  legacyMs: number,
  rustMs: number
): void {
  try {
    const legacyFrame = frameOf(legacy, request)
    const difference = compareDocumentTextOutcomes(
      legacy,
      rust,
      legacyFrame,
      frameOf(rust, request)
    )
    console.info(
      `[DocumentText] shadow compare format=${request.format} size=${sizeBucket(request.bytes.length)} ` +
        `legacy=${sideLabel(legacy)} rust=${sideLabel(rust)} difference=${difference} ` +
        `legacyTextLength=${sideTextLength(legacy)} rustTextLength=${sideTextLength(rust)} ` +
        `legacyMs=${Math.max(0, Math.round(legacyMs))} rustMs=${Math.max(0, Math.round(rustMs))}`
    )
  } catch {
    // The record is diagnostic only; it never changes the returned outcome.
  }
}

/** One line per automatic fallback, carrying the category only. */
function logRustFallback(category: RustFallbackCategory): void {
  const line =
    `[DocumentText] rust engine fell back to the TypeScript engine category=${category} ` +
    `consecutive=${rustHealth.consecutiveFailures}`
  console.warn(rustHealth.disabled ? `${line} disabled=true` : line)
}

/**
 * The fault of the helper behind an outcome, or undefined when the outcome is an answer about the
 * document: the helper failed or timed out, or hit its own deadline (CANCELLED without a caller cancel).
 */
function rustFault(
  outcome: DocumentProcessOutcome,
  signal: AbortSignal
): Extract<DocumentProcessOutcome, { ok: false }> | undefined {
  if (outcome.ok) return undefined
  if (outcome.code === 'EXECUTION_FAILED' || outcome.code === 'TIMEOUT') return outcome
  return outcome.code === 'CANCELLED' && !signal.aborted ? outcome : undefined
}

/**
 * Chooses between the TypeScript utility process and the Rust helper for each extraction.
 * PDF always goes to the TypeScript engine. `ts` is exactly today's behavior. `rust` uses the
 * helper and falls back to the TypeScript engine when the helper cannot be started or fails;
 * three consecutive faults stop the helper for the rest of the run. `shadow` runs both, returns
 * the TypeScript result and records the kind of difference (never document data).
 * One extraction at a time: a second request while one runs is refused with LIMIT, as before.
 */
export function createDocumentExtractor(options: DocumentExtractorOptions = {}): DocumentExtractor {
  const env = options.env ?? (() => process.env)
  const packaged = options.isPackaged ?? isPackagedElectronApp
  const legacy = createDocumentUtilityExtractor()
  let lastAttempt: DocumentRustAttempt | undefined
  // Read through a function: the attempt is recorded by the helper's report hook while this runs.
  const attemptOf = (): DocumentRustAttempt | undefined => lastAttempt
  const rustOptions: DocumentRustOptions = {
    ...options.rust,
    isPackaged: packaged,
    report: (attempt) => {
      lastAttempt = attempt
    }
  }
  const rust = createDocumentRustExtractor(rustOptions)
  let disposed = false
  let active = false

  const runRust = async (
    request: DocumentTextRequest,
    signal: AbortSignal
  ): Promise<DocumentProcessOutcome> => {
    if (rustHealth.disabled) return legacy.extract(request, signal)
    lastAttempt = undefined
    const outcome = await rust.extract(request, signal)
    const fault = rustFault(outcome, signal)
    if (!fault) {
      // A real answer (success, unsupported, invalid, limit, no text) is the result. A caller
      // cancel tells nothing about the helper, so it neither counts nor clears the failures.
      if (!signal.aborted) rustHealth.consecutiveFailures = 0
      return outcome
    }
    // The caller cancelled meanwhile: the outcome stands and nothing is rerun.
    if (signal.aborted) return outcome
    const category: RustFallbackCategory = !attemptOf()?.started
      ? 'not-started'
      : fault.code === 'TIMEOUT'
        ? 'timeout'
        : fault.code === 'CANCELLED'
          ? 'cancelled'
          : 'failed'
    rustHealth.consecutiveFailures += 1
    if (rustHealth.consecutiveFailures >= DOCUMENT_TEXT_RUST_FAILURES_BEFORE_DISABLED)
      rustHealth.disabled = true
    logRustFallback(category)
    return legacy.extract(request, signal)
  }

  const runShadow = async (
    request: DocumentTextRequest,
    signal: AbortSignal
  ): Promise<DocumentProcessOutcome> => {
    const legacyStarted = Date.now()
    const legacyOutcome = await legacy.extract(request, signal)
    const legacyMs = Date.now() - legacyStarted
    // A cancelled caller gets its result at once; the helper is not run and nothing is compared.
    if (signal.aborted) return legacyOutcome
    const rustStarted = Date.now()
    const rustOutcome = await rust.extract(request, signal)
    const rustMs = Date.now() - rustStarted
    if (signal.aborted) return legacyOutcome
    logShadowComparison(request, legacyOutcome, rustOutcome, legacyMs, rustMs)
    return legacyOutcome
  }

  const extract = async (
    request: DocumentTextRequest,
    signal: AbortSignal
  ): Promise<DocumentProcessOutcome> => {
    if (disposed) return { ok: false, code: 'EXECUTION_FAILED' }
    if (active) return { ok: false, code: 'LIMIT' }
    active = true
    try {
      const engine = request.format === 'pdf' ? 'ts' : resolveDocumentTextEngine(env(), packaged())
      if (engine === 'rust') return await runRust(request, signal)
      if (engine === 'shadow') return await runShadow(request, signal)
      return await legacy.extract(request, signal)
    } finally {
      active = false
    }
  }
  return {
    extract,
    dispose: (): void => {
      disposed = true
      legacy.dispose()
      rust.dispose()
    }
  }
}
