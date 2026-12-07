import { describe, expect, it, vi } from 'vitest'

// These packages are expensive to require and are not needed before the first window. The modules
// that use them load them on first use, so importing those modules must not load the packages.
const { loaded } = vi.hoisted(() => ({ loaded: new Set<string>() }))

vi.mock('jszip', () => {
  loaded.add('jszip')
  return { default: vi.fn() }
})

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => 'C:\\magicpot-deferred-sdk-user-data'
  }
}))

describe('deferred startup SDKs', () => {
  it('does not load jszip when its module is imported', async () => {
    await import('./projectTrace/fs')

    expect([...loaded]).toEqual([])
  }, 30_000) // Cold transforms of these module graphs can be slow on a loaded machine.

  it('resolves the real package behind the lazy wrapper', async () => {
    const jszip = await vi.importActual<{ default: unknown }>('jszip')

    expect(typeof jszip.default).toBe('function')
  })
})
