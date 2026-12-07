import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getErrorText, shouldForceDevReload } from './devReload'

// The single-shot flag is module state: each scheduling test loads a fresh copy of the module.
async function loadFreshDevReload(): Promise<typeof import('./devReload')> {
  vi.resetModules()
  return import('./devReload')
}

describe('getErrorText', () => {
  it('joins an Error message and stack, and stringifies anything else', () => {
    const error = new Error('boom')
    expect(getErrorText(error)).toBe(`boom\n${error.stack}`)
    expect(getErrorText('plain reason')).toBe('plain reason')
    expect(getErrorText(null)).toBe('')
    expect(getErrorText(undefined)).toBe('')
  })
})

describe('shouldForceDevReload', () => {
  it.each([
    'Should have a queue. You are likely calling Hooks conditionally.',
    'Invalid hook call. Hooks can only be called inside of the body of a function component.',
    'Rendered more hooks than during the previous render.',
    'Rendered fewer hooks than expected. This may be caused by an accidental early return.'
  ])('matches the Fast Refresh hook error %j', (message) => {
    expect(shouldForceDevReload(new Error(message))).toBe(true)
    expect(shouldForceDevReload(message)).toBe(true)
  })

  it('matches a hook error mentioned only in the stack', () => {
    const error = new Error('wrapped')
    error.stack = 'Error: wrapped\nCaused by: Invalid hook call.'
    expect(shouldForceDevReload(error)).toBe(true)
  })

  it.each([
    new Error('Cannot read properties of undefined'),
    new Error('Failed to fetch dynamically imported module'),
    'network down',
    null,
    undefined
  ])('ignores the unrelated error %j', (reason) => {
    expect(shouldForceDevReload(reason)).toBe(false)
  })
})

describe('scheduleDevReload', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('reloads once, shortly after the first matching error, in development', async () => {
    vi.stubEnv('DEV', true)
    const { scheduleDevReload } = await loadFreshDevReload()
    const reload = vi.fn()

    scheduleDevReload(new Error('Rendered fewer hooks than expected.'), reload)
    expect(reload).not.toHaveBeenCalled()
    vi.advanceTimersByTime(119)
    expect(reload).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledTimes(1)
  })

  it('stays single-shot across the boundaries and listeners that share it', async () => {
    vi.stubEnv('DEV', true)
    const { scheduleDevReload } = await loadFreshDevReload()
    const firstReload = vi.fn()
    const laterReload = vi.fn()

    // Root boundary, route boundary and the window listeners can all see the same failure.
    scheduleDevReload(new Error('Invalid hook call.'), firstReload)
    scheduleDevReload(new Error('Should have a queue.'), laterReload)
    vi.runAllTimers()
    scheduleDevReload('Rendered more hooks than during the previous render', laterReload)
    vi.runAllTimers()

    expect(firstReload).toHaveBeenCalledTimes(1)
    expect(laterReload).not.toHaveBeenCalled()
  })

  it('does not use up the single shot on an unrelated error', async () => {
    vi.stubEnv('DEV', true)
    const { scheduleDevReload } = await loadFreshDevReload()
    const reload = vi.fn()

    scheduleDevReload(new Error('Cannot read properties of undefined'), reload)
    vi.runAllTimers()
    expect(reload).not.toHaveBeenCalled()

    scheduleDevReload(new Error('Invalid hook call.'), reload)
    vi.runAllTimers()
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('never reloads outside development', async () => {
    vi.stubEnv('DEV', false)
    const { scheduleDevReload } = await loadFreshDevReload()
    const reload = vi.fn()

    scheduleDevReload(new Error('Invalid hook call.'), reload)
    vi.runAllTimers()

    expect(reload).not.toHaveBeenCalled()
    expect(console.warn).not.toHaveBeenCalled()
  })
})
