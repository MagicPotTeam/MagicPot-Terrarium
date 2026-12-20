/** CPU offload seam (required in SessionConfig; no default). */
export type CpuTask =
  | { kind: 'observeFresh'; payload: unknown }
  | { kind: 'observeProcess'; payload: unknown }
  | { kind: 'diffSnapshots'; payload: unknown }
  | { kind: 'render'; payload: unknown }
export interface CpuOffload {
  run<T>(
    task: CpuTask,
    options?: { signal?: AbortSignal; schedule?: (fn: () => void) => void }
  ): Promise<T>
  /** Async downscale delegate; must return null or a Uint8Array <= maxBytes. */
  downscale(
    data: Uint8Array,
    maxBytes: number,
    options?: { signal?: AbortSignal }
  ): Promise<Uint8Array | null>
}
export class CpuOffloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CpuOffloadError'
  }
}
