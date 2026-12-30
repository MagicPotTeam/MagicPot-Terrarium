// Compares the two sides. Answers are compared byte for byte; a byte difference is classified by
// what differs in the parsed JSON (ok flag, failure code, segment texts, anything else).
import type { MismatchKind, OldOutcome, SideOutcome, SkippedReason } from './types'
import type { OldAnswer } from './oldSide'
import type { NewResult } from './types'

export type Comparison = {
  result: 'matched' | 'mismatched' | 'skipped'
  mismatch?: MismatchKind
  tailBroken?: boolean
  detail?: string
  old: SideOutcome
  new: SideOutcome | number
  skippedReason?: SkippedReason
}

type Answer = { ok: boolean; code?: string; segments?: Array<{ text: string }> }

const MACHINE_DEPENDENT = new Set<string>(['TIMEOUT', 'CANCELLED'])

function parseAnswer(bytes: Buffer): Answer | null {
  try {
    return JSON.parse(bytes.toString('utf8')) as Answer
  } catch {
    return null
  }
}

function outcome(answer: Answer | null): OldOutcome | 'unparseable' {
  if (!answer || typeof answer.ok !== 'boolean') return 'unparseable'
  return answer.ok ? 'ok' : ((answer.code ?? 'INVALID') as OldOutcome)
}

function textDifference(a: Answer, b: Answer): MismatchKind {
  if (a.ok !== b.ok) return 'outcome'
  if (!a.ok && a.code !== b.code) return 'code'
  const left = (a.segments ?? []).map((segment) => segment.text)
  const right = (b.segments ?? []).map((segment) => segment.text)
  if (left.length !== right.length || left.some((text, index) => text !== right[index]))
    return 'text'
  return 'other'
}

export function compare(old: OldAnswer, next: NewResult): Comparison {
  if (old.kind === 'timeout') {
    return {
      result: 'skipped',
      old: 'timeout',
      new: 'none',
      skippedReason: 'old-machine-dependent'
    }
  }
  if (next.kind === 'spawn-error') {
    throw new Error(`cannot start the tested program: ${next.message}`)
  }
  if (next.kind === 'timeout') {
    return {
      result: 'mismatched',
      mismatch: 'hang',
      old: old.kind === 'response' ? outcome(parseAnswer(old.bytes)) : 'exit-2',
      new: 'timeout',
      detail: 'no answer within the input timeout'
    }
  }
  if (old.kind === 'exit') {
    if (next.kind === 'exit') {
      const written = next.stdoutBytes > 0 ? `, ${next.stdoutBytes} stdout bytes` : ''
      if (next.code === 2 && next.stdoutBytes === 0)
        return { result: 'matched', old: 'exit-2', new: 2 }
      return {
        result: 'mismatched',
        mismatch: 'tail',
        old: 'exit-2',
        new: next.code,
        detail:
          next.code === 2
            ? `exit code 2 with ${next.stdoutBytes} stdout bytes (should write nothing)`
            : `exit code ${next.code} instead of 2${written}`
      }
    }
    return {
      result: 'mismatched',
      mismatch: 'exit',
      old: 'exit-2',
      new: outcome(parseAnswer(next.bytes)),
      tailBroken: next.tailBroken,
      detail: next.tailBroken ? `answered, ${next.tailDetail}` : 'answered instead of exit 2'
    }
  }
  if (next.kind === 'exit') {
    return {
      result: 'mismatched',
      mismatch: 'exit',
      old: outcome(parseAnswer(old.bytes)),
      new: next.code,
      detail: `exit code ${next.code} without an answer${next.stdoutBytes > 0 ? `, ${next.stdoutBytes} stdout bytes` : ''}`
    }
  }
  // Both answered.
  const oldAnswer = parseAnswer(old.bytes)
  const newAnswer = parseAnswer(next.bytes)
  const oldOutcome = outcome(oldAnswer)
  const newOutcome = outcome(newAnswer)
  if (oldOutcome !== 'unparseable' && MACHINE_DEPENDENT.has(oldOutcome)) {
    return {
      result: 'skipped',
      old: oldOutcome,
      new: newOutcome,
      skippedReason: 'old-machine-dependent'
    }
  }
  if (newOutcome !== 'unparseable' && MACHINE_DEPENDENT.has(newOutcome)) {
    return {
      result: 'skipped',
      old: oldOutcome,
      new: newOutcome,
      skippedReason: 'new-machine-dependent'
    }
  }
  const tailBroken = next.tailBroken
  const base = { old: oldOutcome, new: newOutcome, tailBroken }
  if (old.bytes.equals(next.bytes)) {
    return tailBroken
      ? { result: 'mismatched', mismatch: 'tail', ...base, detail: next.tailDetail }
      : { result: 'matched', ...base }
  }
  if (!oldAnswer || !newAnswer) {
    return { result: 'mismatched', mismatch: 'other', ...base, detail: 'unparseable answer' }
  }
  return {
    result: 'mismatched',
    mismatch: textDifference(oldAnswer, newAnswer),
    ...base,
    detail: next.tailDetail || undefined
  }
}
