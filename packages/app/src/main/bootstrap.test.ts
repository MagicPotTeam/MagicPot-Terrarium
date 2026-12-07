import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const h = vi.hoisted(() => ({
  start: vi.fn(),
  normal: vi.fn(),
  exit: vi.fn(),
  enable: vi.fn(),
  order: [] as string[],
  app: { isPackaged: true }
}))
vi.mock('electron', () => ({
  app: {
    exit: h.exit,
    get isPackaged() {
      return h.app.isPackaged
    },
    getPath: () => 'C:/Users/u/AppData/Roaming',
    getVersion: () => '9.9.9',
    on: vi.fn(),
    once: vi.fn()
  }
}))
vi.mock('node:module', () => ({
  default: {
    enableCompileCache: h.enable,
    flushCompileCache: vi.fn(),
    constants: { compileCacheStatus: { ENABLED: 1 } }
  }
}))
vi.mock('./api/agentThreadHtmlChild', () => ({ startHtmlChildRuntime: h.start }))
const argv = [...process.argv]
// doMock per test: a vi.mock factory result survives vi.resetModules, so it would run only once.
beforeEach(() => {
  vi.doMock('./index', () => {
    h.normal()
    h.order.push('index')
    return {}
  })
  h.app.isPackaged = true
  h.order.length = 0
  h.enable.mockImplementation(() => {
    h.order.push('enable')
    return { status: 1 }
  })
})
afterEach(() => {
  process.argv = [...argv]
  vi.resetModules()
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})
describe('early isolated HTML bootstrap', () => {
  it('does not import normal application side effects for a helper launch', async () => {
    process.argv = [...argv, '--magicpot-isolated-html-child']
    await import('./bootstrap')
    expect(h.start).toHaveBeenCalledOnce()
    expect(h.normal).not.toHaveBeenCalled()
  })
  it('normal startup imports existing app initialization and never applies helper policies', async () => {
    process.argv = argv.filter((arg) => arg !== '--magicpot-isolated-html-child')
    await import('./bootstrap')
    await vi.waitFor(() => expect(h.normal).toHaveBeenCalledOnce())
    expect(h.start).not.toHaveBeenCalled()
  })
  it('enables the V8 compile cache in a packaged normal launch before the app chunk loads', async () => {
    process.argv = argv.filter((arg) => arg !== '--magicpot-isolated-html-child')
    await import('./bootstrap')
    await vi.waitFor(() => expect(h.normal).toHaveBeenCalledOnce())
    expect(h.enable).toHaveBeenCalledOnce()
    expect(h.order).toEqual(['enable', 'index'])
  })
  it('never enables the V8 compile cache for a helper launch or an unpackaged run without the opt-in', async () => {
    process.argv = [...argv, '--magicpot-isolated-html-child']
    await import('./bootstrap')
    expect(h.start).toHaveBeenCalledOnce()
    vi.resetModules()
    h.app.isPackaged = false
    vi.stubEnv('MAGICPOT_V8_COMPILE_CACHE', '')
    process.argv = argv.filter((arg) => arg !== '--magicpot-isolated-html-child')
    await import('./bootstrap')
    await vi.waitFor(() => expect(h.normal).toHaveBeenCalledOnce())
    expect(h.enable).not.toHaveBeenCalled()
  })
  it('still loads the app when enabling the V8 compile cache throws', async () => {
    process.argv = argv.filter((arg) => arg !== '--magicpot-isolated-html-child')
    h.enable.mockImplementation(() => {
      throw new Error('cache unavailable')
    })
    await import('./bootstrap')
    await vi.waitFor(() => expect(h.normal).toHaveBeenCalledOnce())
    expect(h.enable).toHaveBeenCalledOnce()
    expect(h.exit).not.toHaveBeenCalled()
  })
  it('fails closed without falling back to the user profile if helper initialization is invalid', async () => {
    process.argv = [...argv, '--magicpot-isolated-html-child']
    h.start.mockImplementationOnce(() => {
      throw new Error('invalid')
    })
    await import('./bootstrap')
    expect(h.exit).toHaveBeenCalledWith(1)
    expect(h.normal).not.toHaveBeenCalled()
  })
})
