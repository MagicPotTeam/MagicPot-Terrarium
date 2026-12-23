/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_profiles.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
import { beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { BrowserUnavailableError } from './agentThreadBrowserErrors'
import {
  ProfileClaim,
  _claims,
  claimProfile,
  forgetIfReleased,
  profileKey,
  type ProfileRuntime
} from './agentThreadBrowserProfiles'

class Process {
  running = true
  exited(): boolean {
    return !this.running
  }
}

class FakeProfileRuntime implements ProfileRuntime {
  time = 0
  readonly releaseWaitS = 0.2
  readonly pollS = 0.01
  sleepers: Array<{ at: number; resolve: () => void }> = []
  now = (): number => this.time
  sleep(seconds: number): Promise<void> {
    return new Promise((resolve) => this.sleepers.push({ at: this.time + seconds, resolve }))
  }
  advance(delta: number): void {
    this.time += delta
    const due = this.sleepers.filter((s) => s.at <= this.time)
    this.sleepers = this.sleepers.filter((s) => s.at > this.time)
    for (const s of due) s.resolve()
  }
  realpath(p: string): string {
    return path.resolve(p)
  }
  normcase(p: string): string {
    return p
  }
}

const flush = async (turns = 12): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}
const tmpRoot = (): string => {
  const root = path.join(process.env.TEMP ?? os.tmpdir(), 'ktp-b3h2-profiles-tests')
  fs.mkdirSync(root, { recursive: true })
  return fs.mkdtempSync(path.join(root, 'run-'))
}

describe('profiles', () => {
  let rt: FakeProfileRuntime
  beforeEach(() => {
    _claims.clear()
    rt = new FakeProfileRuntime()
  })

  it('test_a_free_profile_is_claimed_at_once', async () => {
    const dir = path.join(tmpRoot(), 'p')
    const started = rt.now()
    const claim = await claimProfile(dir, rt)
    expect(rt.now() - started).toBeLessThan(0.1)
    claim.drop()
  })

  it('test_a_running_browser_keeps_its_profile_until_it_exits', async () => {
    const dir = path.join(tmpRoot(), 'p')
    const first = await claimProfile(dir, rt)
    const browser = new Process()
    first.heldBy(browser)
    const started = rt.now()
    const pending = claimProfile(dir, rt)
    await flush()
    rt.advance(0.2)
    let error: unknown
    try {
      await pending
    } catch (e) {
      error = e
    }
    expect(error).toBeInstanceOf(BrowserUnavailableError)
    expect(rt.now()).toBeGreaterThanOrEqual(started + rt.releaseWaitS)
    expect(String(error)).toContain(dir)
    expect(String(error)).toContain('could not be confirmed')
    browser.running = false
    const second = await claimProfile(dir, rt)
    expect(_claims.get(profileKey(dir, rt))).toEqual([second])
    second.drop()
  })

  it('test_a_browser_that_exits_while_waited_for_frees_the_profile', async () => {
    const dir = path.join(tmpRoot(), 'p')
    const first = await claimProfile(dir, rt)
    const browser = new Process()
    first.heldBy(browser)
    const pending = claimProfile(dir, rt)
    await flush()
    browser.running = false
    rt.advance(0.01)
    const second = await pending
    expect(second).toBeInstanceOf(ProfileClaim)
    second.drop()
  })

  it('test_a_launch_in_progress_holds_the_profile_until_dropped', async () => {
    const dir = path.join(tmpRoot(), 'p')
    const pendingClaim = await claimProfile(dir, rt)
    const pending = claimProfile(dir, rt)
    await flush()
    rt.advance(0.2)
    await expect(pending).rejects.toBeInstanceOf(BrowserUnavailableError)
    pendingClaim.drop()
    const again = await claimProfile(dir, rt)
    again.drop()
  })

  it('test_concurrent_claims_admit_exactly_one', async () => {
    const dir = path.join(tmpRoot(), 'p')
    const first = claimProfile(dir, rt)
    const second = claimProfile(dir, rt)
    await flush()
    const firstResult = await first
    rt.advance(0.2)
    const secondResult = await second.then(
      (v) => v,
      (e) => e
    )
    expect(firstResult).toBeInstanceOf(ProfileClaim)
    expect(secondResult).toBeInstanceOf(BrowserUnavailableError)
    firstResult.drop()
  })

  it('test_two_spellings_of_one_directory_are_one_profile', async () => {
    const root = tmpRoot()
    const p = path.join(root, 'p')
    fs.mkdirSync(p)
    const q = path.join(root, 'q')
    const first = await claimProfile(p, rt)
    const browser = new Process()
    first.heldBy(browser)
    const pending = claimProfile(path.join(p, '..', 'p'), rt)
    await flush()
    rt.advance(0.2)
    await expect(pending).rejects.toBeInstanceOf(BrowserUnavailableError)
    const other = await claimProfile(q, rt)
    other.drop()
    browser.running = false
    forgetIfReleased(first)
    expect(_claims.has(profileKey(p, rt))).toBe(false)
    expect(_claims.has(profileKey(q, rt))).toBe(false)
  })

  it('test_forget_drops_an_exited_claim_and_keeps_a_running_one', async () => {
    const dir = path.join(tmpRoot(), 'p')
    const claim = await claimProfile(dir, rt)
    const browser = new Process()
    claim.heldBy(browser)
    forgetIfReleased(claim)
    expect(_claims.get(profileKey(dir, rt))).toEqual([claim])
    browser.running = false
    forgetIfReleased(claim)
    expect(_claims.has(profileKey(dir, rt))).toBe(false)
  })
})
