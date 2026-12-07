import type { LocalExtractPipelineResult } from './localImageExtractPipeline'

export type LocalImageExtractWorkerRequest = {
  type: 'run-local-extract'
  width: number
  height: number
  /** RGBA region pixels; transferred, so the sender's copy is detached. */
  buffer: ArrayBuffer
}

export type LocalImageExtractWorkerResponse =
  | {
      type: 'result'
      result: Omit<LocalExtractPipelineResult, 'trimmed'> & { trimmed: ArrayBuffer | null }
    }
  | { type: 'error'; message: string }
