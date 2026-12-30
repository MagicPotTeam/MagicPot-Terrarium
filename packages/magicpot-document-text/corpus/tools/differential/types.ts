// Shared types of the differential fuzzer.
import type { DocumentTextFailureCode } from '../../../../app/src/main/agentLocalFiles/documents/documentSchema'

export type Format = 'docx' | 'xlsx' | 'pptx'
export type Category = 'frame' | 'zip' | 'xml'
export type MismatchKind = 'outcome' | 'code' | 'text' | 'other' | 'exit' | 'tail' | 'hang'
export type OldOutcome = 'ok' | DocumentTextFailureCode | 'exit-2'

/** What one side answered, in short: an outcome, a timeout, or an exit code that broke the rules. */
export type SideOutcome = OldOutcome | 'timeout' | 'unparseable' | 'none'

export type GeneratedInput = {
  /** Index in the seed's sequence. */
  index: number
  format: Format
  bytes: Buffer
  frame: Buffer
  /** jobId of the frame when it is well formed (sha256 of format + NUL + bytes, first 32 hex). */
  jobId: string
  /** Id for file names: sha256 of the frame, first 16 hex. */
  fileKey: string
  seedId: string
  /** Applied mutations, outermost last, e.g. 'xml-attribute-value(r:id=External)'. */
  techniques: string[]
  categories: Category[]
  /** Payload above the 8 MiB input limit or the base64 budget (kept only occasionally). */
  overLimit: boolean
  /** The frame itself was mutated (may be unparseable). */
  frameMutated: boolean
}

export type OldResult =
  | { kind: 'response'; bytes: Buffer; durationMs: number }
  | { kind: 'exit'; code: number; durationMs: number }
  | { kind: 'timeout'; durationMs: number }

export type NewResult =
  | {
      kind: 'response'
      bytes: Buffer
      tailBroken: boolean
      tailDetail: string
      durationMs: number
    }
  | { kind: 'exit'; code: number; durationMs: number; stdoutBytes: number }
  | { kind: 'timeout'; durationMs: number }
  | { kind: 'spawn-error'; message: string; durationMs: number }

export type SkippedReason = 'old-machine-dependent' | 'new-machine-dependent'

/** What became of one input. */
export type InputRecord = {
  index: number
  id: string
  jobId: string
  seed: string
  format: Format
  techniques: string[]
  categories: Category[]
  overLimit: boolean
  result: 'matched' | 'mismatched' | 'skipped' | 'pending'
  mismatch?: MismatchKind
  tailBroken?: boolean
  old: SideOutcome
  new: SideOutcome | number
  skippedReason?: SkippedReason
  oldDurationMs?: number
  newDurationMs?: number
}

export type Anomaly =
  | { kind: 'old-nondeterministic'; index: number; fileKey: string; detail: string }
  | { kind: 'old-slow'; index: number; fileKey: string; durationMs: number }
  | { kind: 'old-unexpected-error'; index: number; fileKey: string; name: string; message: string }
  | { kind: 'old-exit-not-zero-after-ack'; index: number; fileKey: string; code: number }
  | { kind: 'process'; name: string; message: string; lastIndex: number }
