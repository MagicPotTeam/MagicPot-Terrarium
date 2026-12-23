/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/sink.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/** Ported from KT v2.2.7 session/sink.py. */
import type { DialogDriver, DownloadDriver, LaunchedProcesses, PageDriver } from './agentThreadBrowserProtocol'
import { LAUNCHING, LOST_CRASH, READY, type Stack } from './agentThreadBrowserSessionTypes'

export interface SinkSession {
  readonly state: string
  readonly generation: number
  readClaims(page: PageDriver): boolean
  readClosed(page: PageDriver): void
  readDialog(page: PageDriver, dialog: DialogDriver): boolean
  readDownload(page: PageDriver, download: DownloadDriver): boolean
  readNavigation(page: PageDriver, url: string | null): boolean
  readWindow(page: PageDriver): boolean
  readPopup(opener: PageDriver, page: PageDriver): void
  onPageOpened(page: PageDriver): void
  onPageClosed(page: PageDriver): void
  onDialog(page: PageDriver, dialog: DialogDriver): void
  startDownload(download: DownloadDriver): void
  onNavigation(page: PageDriver, url: string | null): void
  onWindowOpening(page: PageDriver): void
  markLost(reason: string): void
  cleanUpSoon(): void
}

export class LaunchSink {
  private readonly session: SinkSession
  private readonly generation: number
  private readonly stack: Stack | null
  constructor(session: SinkSession, generation: number, stack: Stack | null = null) {
    this.session = session; this.generation = generation; this.stack = stack
  }
  private live(): boolean {
    return this.session.generation === this.generation &&
      (this.session.state === LAUNCHING || this.session.state === READY)
  }
  launchStarted(processes: LaunchedProcesses): void {
    if (this.stack !== null) {
      this.stack.started = processes
      this.stack.claim?.heldBy(processes)
    }
  }
  pageOpened(page: PageDriver): void {
    if (this.live() && !this.session.readClaims(page)) this.session.onPageOpened(page)
  }
  pageClosed(page: PageDriver): void {
    if (this.live()) { this.session.readClosed(page); this.session.onPageClosed(page) }
  }
  dialogOpened(page: PageDriver, dialog: DialogDriver): void {
    if (this.live() && !this.session.readDialog(page, dialog)) this.session.onDialog(page, dialog)
  }
  downloadStarted(page: PageDriver, download: DownloadDriver): void {
    if (this.live() && !this.session.readDownload(page, download)) this.session.startDownload(download)
  }
  navigationStarted(page: PageDriver, url?: string | null): void {
    const target = url ?? null
    if (this.live() && !this.session.readNavigation(page, target)) this.session.onNavigation(page, target)
  }
  windowOpening(page: PageDriver): void {
    if (this.live() && !this.session.readWindow(page)) this.session.onWindowOpening(page)
  }
  popupOpened(opener: PageDriver, page: PageDriver): void {
    if (this.live()) this.session.readPopup(opener, page)
  }
  disconnected(): void {
    if (this.live() && this.session.state === READY) {
      this.session.markLost(LOST_CRASH); this.session.cleanUpSoon()
    }
  }
}
