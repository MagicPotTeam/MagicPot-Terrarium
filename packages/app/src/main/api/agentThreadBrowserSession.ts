/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/session/assembly.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-4: BrowserSession assembly (KT v2.2.7 session/assembly.py). Lifecycle, navigation,
 * observing, tab_ops, capture, acting and reading are all ported; no stubs remain. MagicPot requires
 * injected Driver and ProxyFactory
 * (no PlaywrightDriver/FilteringProxy defaults); Downloads gets the B3g Windows candidate-name
 * hook; ImageResizeBackend is injected (B8 nativeImage).
 */
import type { BrowserOptions } from './agentThreadBrowserOptions'
import type { Driver } from './agentThreadBrowserProtocol'
import type { ExternalCheck } from './agentThreadBrowserPolicy'
import type { Directory, WriteCheck } from './agentThreadBrowserDownloads'
import { Downloads } from './agentThreadBrowserDownloads'
import { windowsSafeCandidateHook } from './agentThreadBrowserDownloadNames'
import { batchDeadlineS, type BatchRuntime } from './agentThreadBrowserActions'
import { planLaunch, type BrowserLaunchPlan } from './agentThreadBrowserLaunch'
import {
  CLOSE_STAGE_TIMEOUT_S,
  CLOSE_TIMEOUT_S,
  type BrowserResult,
  type Op
} from './agentThreadBrowserSessionTypes'
import { NAV_GRACE_S } from './agentThreadBrowserSettle'
import {
  SessionLifecycle,
  type ProxyFactory,
  type SessionLogger
} from './agentThreadBrowserSessionLifecycle'
import {
  SessionNavigation,
  type NavigateOptions,
  type SnapshotOptions
} from './agentThreadBrowserSessionNavigation'
import {
  installSessionObserving,
  type SessionObservingApi
} from './agentThreadBrowserSessionObserving'
import { installSessionTabs, type SessionTabsApi } from './agentThreadBrowserSessionTabOps'
import { installSessionCapture, type SessionCaptureApi } from './agentThreadBrowserSessionCapture'
import { installSessionActing, type SessionActingApi } from './agentThreadBrowserSessionActing'
import { installSessionReading, type SessionReadingApi } from './agentThreadBrowserSessionReading'
import type { CpuOffload } from './agentThreadBrowserCpuOffload'
import type { EgressRecord } from './agentThreadBrowserEgress'
import type { Tab } from './agentThreadBrowserTabs'

export type SessionConfig = {
  driver: Driver
  proxyFactory: ProxyFactory
  downloadsDir?: Directory
  externalCheck?: ExternalCheck | null
  writeCheck?: WriteCheck | null
  closeStageTimeout?: number
  closeTimeout?: number
  settleGrace?: number
  runtime?: BatchRuntime
  tokenHex?: (bytes: number) => string
  logger: SessionLogger
  cpuOffload: CpuOffload
  batchDeadlineS?: (timeout: number) => number
  planLaunch?: (
    options: BrowserOptions,
    proxyServer: string,
    opts?: { bundledOnly?: boolean }
  ) => BrowserLaunchPlan
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class BrowserSession extends SessionLifecycle {
  declare options: BrowserOptions
  /** Injected seam matching KT tests monkeypatching actions.batch_deadline_s. */
  readonly batchDeadlineS: (timeout: number) => number
  cpuOffload!: CpuOffload
  readonly navigation: SessionNavigation

  constructor(options: BrowserOptions, config: SessionConfig) {
    super()
    this.options = options
    this.settleGrace = config.settleGrace ?? NAV_GRACE_S
    this.closeTimeout = config.closeTimeout ?? CLOSE_TIMEOUT_S
    this.batchDeadlineS = config.batchDeadlineS ?? batchDeadlineS
    const directory = config.downloadsDir ?? null
    const downloads = new Downloads(directory, {
      writeCheck: config.writeCheck ?? null,
      runtime: config.runtime,
      tokenHex: config.tokenHex,
      candidateNameHook: windowsSafeCandidateHook
    })
    this.initLifecycle({
      driver: config.driver,
      externalCheck: config.externalCheck ?? null,
      stageTimeout: config.closeStageTimeout ?? CLOSE_STAGE_TIMEOUT_S,
      downloads,
      proxyFactory: config.proxyFactory,
      runtime: config.runtime
    })
    this.logger = config.logger
    this.planLaunchFn = config.planLaunch ?? planLaunch
    this._initObserve()
    this._init_read()
    this.cpuOffload = config.cpuOffload
    this.navigation = new SessionNavigation(this)
  }

  /** Python __aenter__: the session is already open; returns itself. */
  async open(): Promise<BrowserSession> {
    return this
  }
  /** Python __aexit__: close for good. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  async navigate(url: string | null = null, options: NavigateOptions = {}): Promise<BrowserResult> {
    return await this.navigation.navigate(url, options)
  }
  async snapshot(options: SnapshotOptions = {}): Promise<BrowserResult> {
    return await this.navigation.snapshot(options)
  }

  /** Navigation mixin helpers used by tab_ops. */
  _check_url(url: unknown): string {
    return this.navigation._check_url(url)
  }
  _go(
    op: Op,
    tab: Tab,
    url: string | null,
    action: string | null,
    signal?: AbortSignal
  ): Promise<BrowserResult> {
    return this.navigation._go(op, tab, url, action, signal)
  }

  _blocked_hops(urls: readonly string[], mark: number, tab: Tab): EgressRecord[] {
    return this.navigation._blocked_hops(urls, mark, tab)
  }
  _settle_tab(tab: Tab, signal?: AbortSignal): Promise<void> {
    return this.navigation._settle_tab(tab, signal)
  }
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface BrowserSession
  extends
    SessionObservingApi,
    SessionTabsApi,
    SessionCaptureApi,
    SessionActingApi,
    SessionReadingApi {}

installSessionObserving(BrowserSession.prototype)
installSessionTabs(BrowserSession.prototype)
installSessionCapture(BrowserSession.prototype)
installSessionActing(BrowserSession.prototype)
installSessionReading(BrowserSession.prototype)
export default BrowserSession
