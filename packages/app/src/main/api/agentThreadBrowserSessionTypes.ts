/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/types.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/** Ported from KT v2.2.7 session/types.py (partial B3h: constants and shared value types). */
import type { BrowserDriver, LaunchedProcesses } from './agentThreadBrowserProtocol'
import type { ProfileClaim } from './agentThreadBrowserProfiles'
import type { EgressRecord } from './agentThreadBrowserEgress'
import type { Tab } from './agentThreadBrowserTabs'

export const NEW = 'new'
export const LAUNCHING = 'launching'
export const READY = 'ready'
export const CLOSED = 'closed'
export const CALL_MARGIN_S = 0.5
export const CLOSE_STAGE_TIMEOUT_S = 5.0
export const CLOSE_TIMEOUT_S = 20.0
export const PROBE_TIMEOUT_S = 1.0
export const COMPACT_MAX_CHARS = 4000
export const PAGE_TEXT_MAX_CHARS = 8000
export const FULL_PAGE_MAX_HEIGHT = 8000
export const EVAL_MAX_CHARS = 10000
export const DETAIL_MAX_CHARS = 200
export const DOWNLOAD_WAIT_S = 2.0
export const WINDOW_WAIT_S = 10.0
export const JPEG_QUALITIES = [75, 50, 30] as const
export const HISTORY_STEPS = ['back', 'forward', 'reload'] as const
export const LOST_CRASH = 'the browser crashed or was closed from outside'
export const LOST_HUNG = 'the browser stopped responding'
export const MAX_TABS = 20
export const NAV_CHAIN_MAX = 20
export type SessionState = typeof NEW | typeof LAUNCHING | typeof READY | typeof CLOSED
export type HistoryStep = (typeof HISTORY_STEPS)[number]

export type BrowserMetaAction = {
  readonly index: number
  readonly kind: string
  readonly ref: string | null
  readonly status: string
}
export type BrowserMetaTab = { readonly tab: string; readonly url: string }
/** Closed set of session result metadata fields (KT BrowserResult.meta). */
export type BrowserResultMeta = {
  readonly tab?: string
  readonly url?: string
  readonly dialog?: string | null
  readonly width?: number
  readonly height?: number
  readonly tabs?: readonly BrowserMetaTab[]
  readonly active?: string | null
  readonly closed?: boolean
  readonly ok?: boolean
  readonly actions?: readonly BrowserMetaAction[]
}

export class BrowserResult {
  readonly text: string
  readonly meta: Readonly<BrowserResultMeta>
  readonly image: Uint8Array | null
  readonly mimeType: string | null
  readonly isError: boolean
  constructor(
    text: string,
    meta: Record<string, unknown> = {},
    options: { image?: Uint8Array | null; mimeType?: string | null; isError?: boolean } = {}
  ) {
    this.text = text
    this.meta = Object.freeze({ ...meta })
    this.image = options.image ?? null
    this.mimeType = options.mimeType ?? null
    this.isError = options.isError ?? false
  }
}

/** The seams python proxy.py/driver.py/profiles.py fill in MagicPot (B6b adapters). */
export interface SessionProxy {
  readonly url: string
  readonly port: number
  start(options?: { signal?: AbortSignal }): Promise<void>
  close(): Promise<void>
  mark(): number
  since(mark: number): EgressRecord[]
  drainBlocked(): EgressRecord[]
  forgetBlocked(records: readonly EgressRecord[]): void
  dropConnections(): Promise<void>
  rejudge(): Promise<number>
}

export class Stack {
  readonly proxy: SessionProxy
  readonly generation: number
  browser: BrowserDriver | null = null
  started: LaunchedProcesses | null = null
  proxyStart: Promise<void> | null = null
  tornDown = false
  bundledOnly = false
  claim: ProfileClaim | null = null
  constructor(proxy: SessionProxy, generation: number) {
    this.proxy = proxy
    this.generation = generation
  }
}

export class Op {
  tab: Tab | null = null
  readonly notes: string[] = []
  stack: Stack | null = null
  launched = false
  downloadsMark = 0
  quiet = false
}
