/** Worker entry: pure modules only (no electron / MAIN-only modules). */
import { parentPort, workerData } from 'node:worker_threads'
import { decodeValueChunked, encodeValueChunked } from './agentThreadBrowserCpuCodec'
import { executeCpuTask, type CpuTaskInput } from './agentThreadBrowserCpuTasks'
import { ActionFailedError, ActionSpecError, pyIsInstance } from './agentThreadBrowserErrors'
import { UnknownRefError } from './agentThreadBrowserSnapshot'
import { REDACTED, redactWithEntries, type RedactEntry } from './agentThreadBrowserRedaction'

const testHooks = (workerData as { testHooks?: boolean } | null)?.testHooks === true
const errorKind = (
  error: unknown
):
  | 'ActionFailedError'
  | 'ActionSpecError'
  | 'UnknownRefError'
  | 'Error'
  | 'TypeError'
  | 'RangeError'
  | 'CpuOffload' => {
  if (pyIsInstance(error, 'ActionFailedError')) return 'ActionFailedError'
  if (pyIsInstance(error, 'ActionSpecError')) return 'ActionSpecError'
  if (pyIsInstance(error, 'UnknownRefError')) return 'UnknownRefError'
  if (error instanceof TypeError) return 'TypeError'
  if (error instanceof RangeError) return 'RangeError'
  if (error instanceof Error) return 'Error'
  return 'CpuOffload'
}
const probePasswords = (raw: unknown): string[] => {
  const results = (raw as { results?: unknown[] } | undefined)?.results
  if (!Array.isArray(results)) return []
  const out: string[] = []
  for (const r of results) {
    const p = (r as { passwords?: unknown } | null)?.passwords
    if (Array.isArray(p))
      for (const v of p) if (typeof v === 'string' && !out.includes(v)) out.push(v)
  }
  return out
}
const errorFields = (
  error: unknown,
  entries: readonly RedactEntry[]
): { detail?: string; ref?: string } => {
  const out: { detail?: string; ref?: string } = {}
  if (error !== null && typeof error === 'object') {
    const detail = (error as { detail?: unknown }).detail
    const ref = (error as { ref?: unknown }).ref
    if (typeof detail === 'string') out.detail = safeSanitize(detail, entries)
    if (typeof ref === 'string') out.ref = safeSanitize(ref, entries)
  }
  return out
}
const safeSanitize = (err: unknown, entries: readonly RedactEntry[]): string => {
  const raw = err instanceof Error ? err.message : String(err)
  try {
    return redactWithEntries(raw, entries)
  } catch (redactError) {
    return redactError instanceof Error ? redactError.message : String(redactError)
  }
}
if (parentPort !== null) {
  parentPort.on('message', async (msg: { id: number; kind: string; payload: unknown }) => {
    if (testHooks && msg.kind === '__sleep') {
      await new Promise((r) => setTimeout(r, Number((msg.payload as { ms?: number })?.ms ?? 0)))
      parentPort!.postMessage({ id: msg.id, ok: true, value: null, plain: true })
      return
    }
    if (testHooks && msg.kind === '__crash') process.exit(1)
    const rawPayload = msg.payload as { entries?: RedactEntry[] } | undefined
    const baseEntries = Array.isArray(rawPayload?.entries) ? rawPayload!.entries! : []
    const entries: RedactEntry[] = [
      ...baseEntries,
      ...probePasswords(rawPayload).map((value) => ({ value, label: REDACTED }))
    ]
    try {
      if (testHooks && msg.kind === '__error')
        throw new Error(String((rawPayload as { message?: string })?.message ?? ''))
      if (testHooks && msg.kind === '__decodeError')
        await decodeValueChunked({
          __t: 'BadTag',
          secret: String((rawPayload as { secret?: string })?.secret ?? '')
        })
      if (testHooks && msg.kind === '__kindError') {
        const p = msg.payload as {
          errorKind?: string
          message?: string
          detail?: string
          ref?: string
        }
        if (p.errorKind === 'ActionFailedError')
          throw new ActionFailedError(String(p.message), { detail: String(p.detail ?? '') })
        if (p.errorKind === 'ActionSpecError')
          throw new ActionSpecError(String(p.message), { detail: String(p.detail ?? '') })
        if (p.errorKind === 'UnknownRefError') throw new UnknownRefError(String(p.ref ?? 'e1'))
        if (p.errorKind === 'TypeError') throw new TypeError(String(p.message))
        if (p.errorKind === 'RangeError') throw new RangeError(String(p.message))
        if (p.errorKind === 'Error') throw new Error(String(p.message))
        throw 'opaque detail'
      }
      const payload = await decodeValueChunked(msg.payload, { schedule: (fn) => setImmediate(fn) })
      const value = executeCpuTask({ kind: msg.kind, payload } as CpuTaskInput)
      const encoded = await encodeValueChunked(value, { schedule: (fn) => setImmediate(fn) })
      parentPort!.postMessage({ id: msg.id, ok: true, value: encoded, plain: encoded === value })
    } catch (error) {
      parentPort!.postMessage({
        id: msg.id,
        ok: false,
        error: safeSanitize(error, entries),
        errorKind: errorKind(error),
        fields: errorFields(error, entries)
      })
    }
  })
}
