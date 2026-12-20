/** Pure CPU task dispatcher used by the worker and the in-process test CpuOffload. */
import { CpuOffloadError } from './agentThreadBrowserCpuOffload'
import { diffSnapshots } from './agentThreadBrowserResults'
import { redactWithEntries, type RedactEntry } from './agentThreadBrowserRedaction'
import { render, type SnapshotNode, type SnapshotRenderOptions } from './agentThreadBrowserSnapshot'
import { freshWithTable, processSnapshot, type ProbeResult } from './agentThreadBrowserObserve'
import type { FrameView } from './agentThreadBrowserProtocol'

export type ObserveFreshPayload = { text: string; limit: number; entries: readonly RedactEntry[] }
export type ObserveProcessPayload = {
  text: string
  results: readonly ProbeResult[]
  limit: number
  entries: readonly RedactEntry[]
  views: Map<string, FrameView>
  pageOrigin: string | null
  withhold: boolean
}
export type DiffSnapshotsPayload = {
  before: readonly SnapshotNode[]
  after: readonly SnapshotNode[]
}
export type RenderPayload = { nodes: readonly SnapshotNode[]; options: SnapshotRenderOptions }
export type CpuTaskInput =
  | { kind: 'observeFresh'; payload: ObserveFreshPayload }
  | { kind: 'observeProcess'; payload: ObserveProcessPayload }
  | { kind: 'diffSnapshots'; payload: DiffSnapshotsPayload }
  | { kind: 'render'; payload: RenderPayload }

export function executeCpuTask(task: CpuTaskInput): unknown {
  switch (task.kind) {
    case 'observeFresh':
      return freshWithTable(task.payload.text, task.payload.limit, task.payload.entries)
    case 'observeProcess': {
      const p = task.payload
      return processSnapshot(
        p.text,
        [...p.results],
        p.limit,
        (t) => redactWithEntries(t, p.entries),
        {
          views: p.views,
          pageOrigin: p.pageOrigin,
          withhold: p.withhold
        }
      )
    }
    case 'diffSnapshots':
      return diffSnapshots(task.payload.before, task.payload.after)
    case 'render':
      return render(task.payload.nodes, task.payload.options)
    default: {
      const never: never = task
      void never
      throw new CpuOffloadError('unknown CPU task')
    }
  }
}
