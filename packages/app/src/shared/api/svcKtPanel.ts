import type { ServerStreaming } from './apiUtils/streaming'
import type { ServiceDefSheet } from './apiUtils/serviceDefSheet'

/** The page of the KohakuTerrarium panel takes its colours from these variables. */
export type KtPanelTheme = { dark: boolean; variables: Record<string, string> }

export type KtPanelOpenReq = { projectId: string; theme: KtPanelTheme }

export type KtPanelEvent =
  | { type: 'opened'; panelId: string; url: string }
  /** For the page in the panel, unchanged. */
  | { type: 'message'; message: unknown }
  /** For the user, outside the page. */
  | { type: 'notice'; level: 'info' | 'error'; text: string }

export type KtPanelPostReq = { panelId: string; message: unknown }

export type KtPanelSvc = {
  /** False keeps the present Agent panel. */
  status(req: Record<string, never>): Promise<{
    available: boolean
    /** Only that the app was packed with the new panel, not that it can be used now. */
    newPanel: boolean
  }>
  /** The panel lives as long as this stream. */
  open(req: KtPanelOpenReq, resp: ServerStreaming<KtPanelEvent>): Promise<void>
  post(req: KtPanelPostReq): Promise<Record<string, never>>
}

export const ktPanelSvcDef: ServiceDefSheet<KtPanelSvc> = {
  status: { type: 'unary' },
  open: { type: 'serverStreaming' },
  post: { type: 'unary' }
}
