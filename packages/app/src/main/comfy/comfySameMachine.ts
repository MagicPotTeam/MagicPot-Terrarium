/**
 * Whether the ComfyUI behind an address of this computer also runs on it. An SSH tunnel, a
 * container or WSL answer on 127.0.0.1 as well, and their nodes cannot reach the key relay: a
 * workflow with its address would fail. ComfyUI says which system it runs on and how much memory
 * it has (`/system_stats`); what does not match this computer, or does not say, is elsewhere.
 *
 * A ComfyUI that is busy may not answer in time. It is asked once more and waited for longer; then
 * what it was found to be before still holds, unless contact was lost in between. One that was
 * never seen to run here stays `unknown`: taking it for elsewhere would send the real key.
 *
 * One that answers with a refusal or a redirect (something in front of it may) is `untold`: it
 * was reached, and asking again would not help.
 *
 * Another machine of the same system and exactly the same memory would pass.
 */
import os from 'node:os'

/** How long an answer is believed without asking again. */
const BELIEVED_MS = 60_000
/** How long each of the two tries waits for an answer. */
const TIMEOUTS_MS = [5_000, 15_000]

export type Whereabouts = 'here' | 'elsewhere' | 'unknown' | 'untold'

/** An answer came, and it was not to tell. */
export class SystemStatsWithheld extends Error {}

/** Statuses of the 3xx and 4xx kind that only mean: not now. */
const NOT_NOW = [408, 425, 429]

export function isSameMachine(
  stats: unknown,
  here: { memory: number; platform: string } = {
    memory: os.totalmem(),
    platform: process.platform
  }
): boolean {
  const system = (stats as { system?: { os?: unknown; ram_total?: unknown } } | null)?.system
  // `sys.platform` of Python, as `process.platform`; older versions of ComfyUI give `os.name`.
  const osName = here.platform === 'win32' ? 'nt' : 'posix'
  return system?.ram_total === here.memory && (system.os === here.platform || system.os === osName)
}

export type SameMachineCheck = {
  check(comfyBaseUrl: string): Promise<Whereabouts>
  /** Asks again next time, for one address or for all. */
  forget(comfyBaseUrl?: string): void
}

const readSystemStats = async (comfyBaseUrl: string, timeoutMs: number): Promise<unknown> => {
  const response = await fetch(new URL('system_stats', comfyBaseUrl.replace(/\/*$/, '/')), {
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs)
  })
  const { status } = response
  if (status >= 300 && status < 500 && !NOT_NOW.includes(status))
    throw new SystemStatsWithheld(`system_stats: ${status}`)
  if (!response.ok) throw new Error(`system_stats: ${status}`)
  return response.json()
}

export function createSameMachineCheck(
  dependencies: {
    stats?(comfyBaseUrl: string, timeoutMs: number): Promise<unknown>
    now?(): number
  } = {}
): SameMachineCheck {
  const read = dependencies.stats ?? readSystemStats
  const now = dependencies.now ?? Date.now
  const known = new Map<string, { where: Exclude<Whereabouts, 'unknown'>; until: number }>()
  const keyOf = (url: string): string => url.replace(/\/+$/, '')

  return {
    async check(comfyBaseUrl) {
      const key = keyOf(comfyBaseUrl)
      const earlier = known.get(key)
      if (earlier !== undefined && now() < earlier.until) return earlier.where
      const remember = (where: Exclude<Whereabouts, 'unknown'>): Whereabouts => {
        known.set(key, { where, until: now() + BELIEVED_MS })
        return where
      }
      for (const timeoutMs of TIMEOUTS_MS) {
        try {
          const same = isSameMachine(await read(comfyBaseUrl, timeoutMs))
          return remember(same ? 'here' : 'elsewhere')
        } catch (error) {
          if (error instanceof SystemStatsWithheld) return remember('untold')
          // Nothing was learned.
        }
      }
      return earlier?.where === 'here' ? 'here' : 'unknown'
    },
    forget(comfyBaseUrl) {
      if (comfyBaseUrl === undefined) known.clear()
      else known.delete(keyOf(comfyBaseUrl))
    }
  }
}

export const sameMachine: SameMachineCheck = createSameMachineCheck()
