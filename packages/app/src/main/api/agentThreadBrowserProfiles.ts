/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/profiles.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * Ported from KT v2.2.7 browser/profiles.py (B3h-2). Pure claim bookkeeping with injected
 * clock/sleep/realpath/normcase; MagicPot first version keeps throwaway profiles, but persistent
 * claims use this port when B6b enables a persistent profile.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { BrowserUnavailableError } from './agentThreadBrowserErrors'

export const RELEASE_WAIT_S = 5.0
export const POLL_S = 0.05

export interface Exiting {
  exited(): boolean
}

export interface ProfileRuntime {
  readonly releaseWaitS?: number
  readonly pollS?: number
  now(): number
  sleep(seconds: number): Promise<void>
  realpath?(p: string): string
  normcase?(p: string): string
}

const defaultRuntime: ProfileRuntime = {
  now: () => performance.now() / 1000,
  sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000))
}
export const _claims = new Map<string, ProfileClaim[]>()

export class ProfileClaim {
  readonly key: string
  browser: Exiting | null = null
  private dropped = false
  constructor(key: string) {
    this.key = key
  }
  heldBy(browser: Exiting): void {
    this.browser = browser
  }
  drop(): void {
    this.dropped = true
    forget(this)
  }
  released(): boolean {
    if (this.browser === null) return this.dropped
    return this.browser.exited()
  }
}

const realpathPy = (input: string): string => {
  const absolute = path.resolve(input)
  try {
    return fs.realpathSync.native(absolute)
  } catch {
    const parent = path.dirname(absolute)
    if (parent === absolute) return absolute
    return path.join(realpathPy(parent), path.basename(absolute))
  }
}
const normcasePy = (input: string): string =>
  process.platform === 'win32' ? path.normalize(input).toLowerCase() : input

export function profileKey(profileDir: string, runtime: ProfileRuntime = defaultRuntime): string {
  const real = runtime.realpath ? runtime.realpath(profileDir) : realpathPy(profileDir)
  return runtime.normcase ? runtime.normcase(real) : normcasePy(real)
}

export async function claimProfile(
  profileDir: string,
  runtime: ProfileRuntime = defaultRuntime
): Promise<ProfileClaim> {
  const waitS = runtime.releaseWaitS ?? RELEASE_WAIT_S
  const pollS = runtime.pollS ?? POLL_S
  const key = profileKey(profileDir, runtime)
  const deadline = runtime.now() + waitS
  for (;;) {
    const held = (_claims.get(key) ?? []).filter((claim) => !claim.released())
    if (held.length === 0) {
      const claim = new ProfileClaim(key)
      _claims.set(key, [claim])
      return claim
    }
    _claims.set(key, held)
    if (runtime.now() >= deadline) {
      throw new BrowserUnavailableError(
        `the browser profile ${profileDir} is in use by a browser that could not be confirmed ` +
          'to have exited, and two browsers on one profile corrupt it; try again once that browser ' +
          'has exited, or end its processes'
      )
    }
    await runtime.sleep(pollS)
  }
}

export function forgetIfReleased(claim: ProfileClaim): void {
  if (claim.released()) forget(claim)
}
function forget(claim: ProfileClaim): void {
  const rest = (_claims.get(claim.key) ?? []).filter((c) => c !== claim)
  if (rest.length > 0) _claims.set(claim.key, rest)
  else _claims.delete(claim.key)
}
