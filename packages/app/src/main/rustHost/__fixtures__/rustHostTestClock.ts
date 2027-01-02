// Test clock for the Rust host: the timers of a process in the test's hand. Nothing fires unless
// the test fires it, and the clock only moves when it is read (every reading is later than the
// one before, as frames would see it).
import type { RustHostTimers } from '../hostProcess'

export function manualTimers() {
  let clock = 1_000
  let next = 1
  const timers = new Map<number, { fn: () => void; ms: number }>()
  const immediates: (() => void)[] = []
  const api: RustHostTimers = {
    setTimeout: (fn, ms) => {
      const id = next++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number)
    },
    setImmediate: (fn) => {
      immediates.push(fn)
      return immediates.length
    },
    now: () => ++clock
  }
  return {
    timers: api,
    /** The delays of the timers waiting to fire, in the order they were set. */
    pending: () => [...timers.values()].map((timer) => timer.ms),
    fire: (ms: number) => {
      const entry = [...timers.entries()].find(([, timer]) => timer.ms === ms)
      if (!entry)
        throw new Error(
          `No timer of ${ms} ms is pending: ${JSON.stringify([...timers.values()].map((t) => t.ms))}`
        )
      timers.delete(entry[0])
      entry[1].fn()
    },
    runImmediates: async () => {
      for (const fn of immediates.splice(0)) fn()
      await Promise.resolve()
    }
  }
}
