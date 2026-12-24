/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_launch.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
import { describe, expect, it } from 'vitest'
import { BrowserUnavailableError } from './agentThreadBrowserErrors'
import { BrowserOptions } from './agentThreadBrowserOptions'
import {
  BUNDLED,
  Candidate,
  LOOPBACK_BYPASS_ARG,
  NETWORK_ARGS,
  SYSTEM_CHANNELS,
  checkEventLoop,
  planLaunch
} from './agentThreadBrowserLaunch'

const PROXY = 'http://127.0.0.1:4567'
const plan = (opts: Record<string, unknown> = {}) =>
  planLaunch(BrowserOptions.fromMapping(opts), PROXY)

describe('launch', () => {
  it('test_default_order_is_bundled_then_system_chrome_and_edge', () => {
    expect(plan().candidates).toEqual([
      BUNDLED,
      new Candidate('system chrome', { channel: 'chrome' }),
      new Candidate('system msedge', { channel: 'msedge' })
    ])
    expect(SYSTEM_CHANNELS).toEqual(['chrome', 'msedge'])
  })

  it('test_explicit_executable_or_channel_is_used_alone', () => {
    expect(plan({ executable_path: '/opt/chrome', channel: 'chrome' }).candidates).toEqual([
      new Candidate('executable_path', { executablePath: '/opt/chrome' })
    ])
    expect(plan({ channel: 'msedge' }).candidates).toEqual([
      new Candidate('channel msedge', { channel: 'msedge' })
    ])
  })

  it('test_bundled_only_plans_the_bundled_chromium_alone', () => {
    const bundled = [BUNDLED]
    const options = BrowserOptions.fromMapping({})
    expect(planLaunch(options, PROXY, { bundledOnly: true }).candidates).toEqual(bundled)
    const explicit = BrowserOptions.fromMapping({
      channel: 'chrome',
      executable_path: '/opt/chrome'
    })
    expect(planLaunch(explicit, PROXY, { bundledOnly: true }).candidates).toEqual(bundled)
  })

  it('test_launch_kwargs_route_everything_through_the_proxy', () => {
    const p = plan({ headless: false })
    const kwargs = p.launchKargs(p.candidates[0])
    expect(kwargs.proxy).toEqual({ server: PROXY })
    expect('bypass' in (kwargs.proxy as object)).toBe(false)
    expect(kwargs.headless).toBe(false)
    expect(kwargs.handle_sigint).toBe(false)
    expect(kwargs.timeout).toBe(p.timeoutS * 1000)
    expect('executable_path' in kwargs).toBe(false)
    expect('channel' in kwargs).toBe(false)
    expect(LOOPBACK_BYPASS_ARG).toBe('--proxy-bypass-list=<-loopback>')
    expect(kwargs.args).toEqual([
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      LOOPBACK_BYPASS_ARG
    ])
    expect((kwargs.args as string[]).some((a) => a.startsWith('--disable-features'))).toBe(false)
    expect(p.launchKargs(p.candidates[1]).channel).toBe('chrome')
    expect(
      plan({ executable_path: '/x/chrome' }).launchKargs(
        new Candidate('executable_path', { executablePath: '/x/chrome' })
      ).executable_path
    ).toBe('/x/chrome')
    expect(p.launch_kwargs(p.candidates[0])).toEqual(kwargs)
  })

  it('test_context_kwargs_fix_viewport_and_scale', () => {
    expect(plan({ viewport: '1024x700' }).contextKwargs()).toEqual({
      viewport: { width: 1024, height: 700 },
      device_scale_factor: 1.0,
      accept_downloads: true,
      service_workers: 'allow'
    })
    expect(plan().context_kwargs()).toEqual(plan().contextKwargs())
  })

  it('test_profile_choice', () => {
    expect(plan().profileDir).toBeNull()
    expect(plan().persistent).toBe(false)
    const persistent = plan({ profile_dir: '/tmp/profile' })
    expect(persistent.persistent).toBe(true)
    expect(persistent.profileDir).toBe('/tmp/profile')
  })

  it('test_non_proactor_loop_is_rejected_on_windows', () => {
    expect(() => checkEventLoop({ loop: { name: 'FakeSelectorLoop' }, platform: 'win32' })).toThrow(
      BrowserUnavailableError
    )
    expect(() => checkEventLoop({ loop: { name: 'FakeSelectorLoop' }, platform: 'win32' })).toThrow(
      /Proactor event loop/
    )
    checkEventLoop({ loop: { name: 'FakeSelectorLoop' }, platform: 'linux' })
    expect(() =>
      checkEventLoop({
        loop: { name: 'FakeSelectorLoop' },
        platform: 'win32',
        proactorAvailable: false
      })
    ).toThrow(/Proactor event loop/)
  })

  it('test_proactor_loop_is_accepted', () => {
    checkEventLoop({ loop: { name: 'ProactorEventLoop' }, platform: 'win32' })
  })

  it('test_running_loop_is_checked_by_default', () => {
    checkEventLoop({ platform: 'linux' })
    expect(() =>
      checkEventLoop({ platform: 'win32', loop: { name: 'SelectorEventLoop' } })
    ).toThrow(/Proactor event loop/)
    expect(NETWORK_ARGS).toEqual([
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      LOOPBACK_BYPASS_ARG
    ])
  })
})
