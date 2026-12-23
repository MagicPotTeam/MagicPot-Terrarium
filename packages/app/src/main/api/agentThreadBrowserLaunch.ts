/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/launch.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * Ported from KT v2.2.7 browser/launch.py (B3h-2). Pure planning/kwargs/event-loop check.
 * I/O seams: executable discovery/Playwright launch are implemented by B4/B6b launcher;
 * MagicPot first version uses throwaway profiles only (profile_dir stays null unless caller
 * explicitly passes one; B6b owns persistence).
 */
import { BrowserUnavailableError } from './agentThreadBrowserErrors'
import type { BrowserOptions } from './agentThreadBrowserOptions'
import type { LaunchCandidate, LaunchPlan } from './agentThreadBrowserProtocol'

export const LAUNCH_TIMEOUT_S = 60.0
export const LOOPBACK_BYPASS_ARG = '--proxy-bypass-list=<-loopback>'
export const NETWORK_ARGS: readonly string[] = Object.freeze([
  '--disable-quic',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  LOOPBACK_BYPASS_ARG
])
export const SYSTEM_CHANNELS = ['chrome', 'msedge'] as const

export type LaunchPlanData = LaunchPlan & {
  readonly candidates: readonly Candidate[]
}
export class Candidate {
  readonly label: string
  readonly executablePath: string | null
  readonly channel: string | null
  constructor(
    label: string,
    options: { executablePath?: string | null; channel?: string | null } = {}
  ) {
    this.label = label
    this.executablePath = options.executablePath ?? null
    this.channel = options.channel ?? null
  }
}
export const BUNDLED = Object.freeze(new Candidate('bundled chromium'))

/** Pure LaunchPlan value with KT launch_kwargs/context_kwargs/persistent property. */
export class BrowserLaunchPlan implements LaunchPlanData {
  readonly candidates: readonly Candidate[]
  readonly headless: boolean
  readonly args: readonly string[]
  readonly proxyServer: string
  readonly viewport: readonly [number, number]
  readonly profileDir: string | null
  readonly deviceScaleFactor: number
  readonly timeoutS: number
  constructor(init: {
    candidates: readonly Candidate[]
    headless: boolean
    args: readonly string[]
    proxyServer: string
    viewport: readonly [number, number]
    profileDir?: string | null
    deviceScaleFactor?: number
    timeoutS?: number
  }) {
    this.candidates = Object.freeze([...init.candidates])
    this.headless = init.headless
    this.args = Object.freeze([...init.args])
    this.proxyServer = init.proxyServer
    this.viewport = Object.freeze([init.viewport[0], init.viewport[1]] as [number, number])
    this.profileDir = init.profileDir ?? null
    this.deviceScaleFactor = init.deviceScaleFactor ?? 1.0
    this.timeoutS = init.timeoutS ?? LAUNCH_TIMEOUT_S
  }
  get persistent(): boolean {
    return this.profileDir !== null
  }
  launchKargs(candidate: Candidate): Record<string, unknown> {
    const kwargs: Record<string, unknown> = {
      headless: this.headless,
      args: [...this.args],
      proxy: { server: this.proxyServer },
      handle_sigint: false,
      timeout: this.timeoutS * 1000
    }
    if (candidate.executablePath) kwargs.executable_path = candidate.executablePath
    if (candidate.channel) kwargs.channel = candidate.channel
    return kwargs
  }
  /** Python name alias */
  launch_kwargs(candidate: Candidate): Record<string, unknown> {
    return this.launchKargs(candidate)
  }
  contextKwargs(): Record<string, unknown> {
    return {
      viewport: { width: this.viewport[0], height: this.viewport[1] },
      device_scale_factor: this.deviceScaleFactor,
      accept_downloads: true,
      service_workers: 'allow'
    }
  }
  context_kwargs(): Record<string, unknown> {
    return this.contextKwargs()
  }
}

export function candidatesFor(options: BrowserOptions, bundledOnly = false): readonly Candidate[] {
  if (bundledOnly) return [BUNDLED]
  if (options.executablePath)
    return [new Candidate('executable_path', { executablePath: options.executablePath })]
  if (options.channel)
    return [new Candidate(`channel ${options.channel}`, { channel: options.channel })]
  return [BUNDLED, ...SYSTEM_CHANNELS.map((c) => new Candidate(`system ${c}`, { channel: c }))]
}

/** Pure plan_launch. `profileDir` is left as options provide (MagicPot v1 uses throwaway/null). */
export function planLaunch(
  options: BrowserOptions,
  proxyServer: string,
  opts: { bundledOnly?: boolean } = {}
): BrowserLaunchPlan {
  return new BrowserLaunchPlan({
    candidates: candidatesFor(options, opts.bundledOnly ?? false),
    headless: options.headless,
    args: NETWORK_ARGS,
    proxyServer,
    viewport: options.viewport,
    profileDir: options.profileDir,
    deviceScaleFactor: 1.0,
    timeoutS: LAUNCH_TIMEOUT_S
  })
}

export interface EventLoopProbe {
  readonly name?: string
}
export type EventLoopCheckOptions = {
  platform?: string
  loop?: EventLoopProbe | null
  proactorAvailable?: boolean
}
/** KT check_event_loop: on win32 only ProactorEventLoop can start Playwright (TS launcher seam B6b). */
export function checkEventLoop(options: EventLoopCheckOptions = {}): void {
  const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform)
  if (platform !== 'win32') return
  const proactorAvailable = options.proactorAvailable ?? true
  const name = options.loop?.name ?? 'ProactorEventLoop'
  if (!proactorAvailable || name !== 'ProactorEventLoop') {
    const current = options.loop?.name ?? 'unknown loop'
    throw new BrowserUnavailableError(
      'the browser needs the Proactor event loop on Windows, but this process runs ' +
        `${current}; remove any WindowsSelectorEventLoopPolicy set before the agent starts`
    )
  }
}
