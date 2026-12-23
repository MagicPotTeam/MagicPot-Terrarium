/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/builtins/plugins/repeat_guard/plugin.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the repeated-failure
 * rule and its texts. Modified for MagicPot.
 */
import { createHash } from 'node:crypto'
import { AssistantToolResultError } from '../assistantRuntime/toolFailure'

/** The same call may fail this many times in one turn before it is refused without running. */
export const REPEATED_FAILURE_LIMIT = 3
const MAX_OUTPUT_BYTES = 32 * 1024
const MAX_MESSAGE_BYTES = 4 * 1024
const MAX_REPORT_BYTES = MAX_OUTPUT_BYTES / 2
const MAX_NOTE_BYTES = 1024
const MAX_PREVIEW_CHARS = 200
/** Call control that does not change what a tool does. */
const CONTROL_KEYS = new Set(['run_in_background'])

const messageOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).trim() || 'The tool failed.'

/** Cut text to at most maxBytes of UTF-8 without splitting a character. */
const clipUtf8 = (text: string, maxBytes: number): string => {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/** What the model is told when a call failed after a refusal, an expired approval or an uncertain effect. */
export const APPROVAL_DENIED_NOTE =
  'The user refused this action. Do not repeat it and do not try to get the same effect another way. Say what you wanted to do and why; continue only with work that does not need it, or ask the user.'
export const APPROVAL_EXPIRED_NOTE =
  'Nobody answered the approval request in time. Do not ask again in this turn; continue with work that does not need it, or end your turn and say what is waiting for approval.'
export const EFFECT_UNCERTAIN_NOTE =
  'The effect of this call is not known: it may have happened. Check the current state before you act on it. Do not send the same call again in this turn.'
/** Refusal text for an identical call repeated in the same turn after a refusal or an uncertain effect. */
export const DENIED_CALL_REFUSAL =
  'The user refused this exact call in this turn. Do not send it again; ask the user.'
export const EXPIRED_CALL_REFUSAL = 'This exact call got no approval in this turn. Do not send it again.'
export const UNCERTAIN_CALL_REFUSAL =
  'This exact call may already have taken effect in this turn. Check the state instead of sending it again.'

/** What the model reads as the result of a call that failed: the reason, the tool's own report, and any note. */
export function toolFailureOutput(error: unknown, note?: string): string {
  const message = messageOf(error)
  const code = (error as { code?: unknown } | null)?.code
  const failure = { message, ...(typeof code === 'string' && code ? { code } : {}) }
  const report = error instanceof AssistantToolResultError ? error.toolResult.content.trim() : ''
  const boundedNote = note ? clipUtf8(note, MAX_NOTE_BYTES) : ''
  const output =
    report && report.includes(JSON.stringify(message).slice(1, -1)) && !boundedNote
      ? report
      : JSON.stringify({
          error: failure,
          ...(report ? { result: report } : {}),
          ...(boundedNote ? { note: boundedNote } : {})
        })
  if (Buffer.byteLength(output, 'utf8') <= MAX_OUTPUT_BYTES) return output
  // Both the reason and the report are bounded and cut on a character boundary. JSON escaping
  // can grow them again, so shrink both until the serialized form fits the cap.
  let messageBytes = MAX_MESSAGE_BYTES
  let reportBytes = MAX_REPORT_BYTES
  for (;;) {
    const truncated = JSON.stringify({
      error: { ...failure, message: clipUtf8(message, messageBytes) },
      ...(report ? { result: clipUtf8(report, reportBytes) } : {}),
      ...(boundedNote ? { note: boundedNote } : {}),
      truncated: true
    })
    if (Buffer.byteLength(truncated, 'utf8') <= MAX_OUTPUT_BYTES) return truncated
    if (messageBytes === 0 && reportBytes === 0) return truncated
    messageBytes = Math.floor(messageBytes / 2)
    reportBytes = Math.floor(reportBytes / 2)
  }
}

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([key, item]) => [key, canonical(item)])
        )
      : value
const digest = (text: string): string => createHash('sha256').update(text).digest('hex')
const callKey = (tool: string, args: Record<string, unknown>): string =>
  digest(
    JSON.stringify([
      tool,
      canonical(Object.fromEntries(Object.entries(args).filter(([key]) => !CONTROL_KEYS.has(key))))
    ])
  )

/**
 * Refuses a call that keeps failing the same way: the same tool with the same arguments and the
 * same failure, three times in a row within one turn. One instance per turn.
 */
export class ToolRepeatGuard {
  private readonly streaks = new Map<string, { count: number; failure: string; reason: string }>()
  /** Calls refused outright for the rest of the turn (refusal or uncertain effect), with the text to read. */
  private readonly blocked = new Map<string, string>()

  /** Refuses this exact call for the rest of the turn without running it or asking approval again. */
  refuse(tool: string, args: Record<string, unknown>, reason: string): void {
    this.blocked.set(callKey(tool, args), reason)
  }

  /** Why this call must not run again, or undefined. */
  refusal(tool: string, args: Record<string, unknown>): string | undefined {
    const key = callKey(tool, args)
    const blocked = this.blocked.get(key)
    if (blocked) return blocked
    const streak = this.streaks.get(key)
    return streak && streak.count >= REPEATED_FAILURE_LIMIT
      ? `This exact call to ${tool} failed ${streak.count} times in a row with the same arguments: ${streak.reason}. Change the arguments or take another approach; repeating it will fail the same way.`
      : undefined
  }

  succeeded(tool: string, args: Record<string, unknown>): void {
    this.streaks.delete(callKey(tool, args))
  }

  failed(tool: string, args: Record<string, unknown>, error: unknown): void {
    const key = callKey(tool, args)
    if (this.blocked.has(key)) return
    const failure = digest(toolFailureOutput(error))
    const streak = this.streaks.get(key)
    if (streak?.failure === failure) {
      streak.count += 1
      return
    }
    const line = messageOf(error).split('\n', 1)[0].trim().replace(/\.$/, '')
    const reason = line.length > MAX_PREVIEW_CHARS ? `${line.slice(0, MAX_PREVIEW_CHARS)}...` : line
    this.streaks.set(key, { count: 1, failure, reason })
  }
}
