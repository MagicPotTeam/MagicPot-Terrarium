import { createContext, runInContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  expose: vi.fn(),
  inMainWorld: vi.fn(),
  ipc: {
    invoke: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
    send: vi.fn(),
    sendSync: vi.fn(),
    postMessage: vi.fn()
  },
  getPathForFile: vi.fn()
}))

// Only Electron is replaced: every module that index.ts imports runs as it is.
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.expose, executeInMainWorld: electron.inMainWorld },
  ipcRenderer: electron.ipc,
  webUtils: { getPathForFile: electron.getPathForFile }
}))

// The first load turns every imported module into JavaScript, which takes long on a busy machine;
// a load that outlives its test would be counted in the next one.
vi.setConfig({ testTimeout: 60_000 })

const PANEL = 'kt-panel://0a1b'
const addListener = vi.fn()
let frameWindow: Record<string, unknown>

const at = (protocol: string, above: string[]) =>
  vi.stubGlobal('location', { protocol, ancestorOrigins: above })

/** Loads the preload script as a frame does, `isMainFrame` being what Electron says there. */
const load = async (isMainFrame: unknown) => {
  Object.defineProperty(process, 'isMainFrame', { configurable: true, value: isMainFrame })
  await import('./index')
}

/** Nothing of MagicPot has reached the frame, nor does the script listen for anything in it. */
const expectNothingOfMagicPot = () => {
  expect(electron.expose).not.toHaveBeenCalled()
  for (const call of Object.values(electron.ipc)) expect(call).not.toHaveBeenCalled()
  expect(addListener).not.toHaveBeenCalled()
  expect(electron.getPathForFile).not.toHaveBeenCalled()
  expect(Object.keys(frameWindow)).toEqual(['addEventListener', 'removeEventListener'])
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  frameWindow = { addEventListener: addListener, removeEventListener: vi.fn() }
  vi.stubGlobal('window', frameWindow)
  Object.defineProperty(process, 'contextIsolated', { configurable: true, value: true })
  at('about:', [PANEL, 'file://'])
})
afterEach(() => {
  vi.unstubAllGlobals()
  delete (process as { isMainFrame?: boolean }).isMainFrame
})

describe('the preload script in a frame inside the window', () => {
  it.each([false, undefined, 0, 1, 'true'])(
    'gives nothing of MagicPot when isMainFrame is %j',
    async (isMainFrame) => {
      await load(isMainFrame)
      expectNothingOfMagicPot()
      expect(electron.inMainWorld).toHaveBeenCalledTimes(1)
    }
  )

  it('is locked down also when the module of the page of the window cannot load', async () => {
    vi.doMock('./mainFrame', () => {
      throw new Error('broken')
    })
    try {
      await load(false)
      expect(electron.inMainWorld).toHaveBeenCalledTimes(1)
      expectNothingOfMagicPot()
    } finally {
      vi.doUnmock('./mainFrame')
    }
  })

  it('does not fall back to the page of the window when its own part fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    electron.inMainWorld.mockImplementationOnce(() => {
      throw new Error('no main world')
    })
    await expect(load(false)).resolves.toBeUndefined()
    expectNothingOfMagicPot()
    expect(logged).toHaveBeenCalledTimes(1)
    logged.mockRestore()
  })

  it.each([
    ['apiIpc', () => import('./apiIpc')],
    ['winBridge', () => import('./winBridge')],
    ['externalImageDropLease', () => import('./externalImageDropLease')],
    ['mainFrame', () => import('./mainFrame')]
  ])(
    'loads %s, which index.ts imports for every frame, without doing anything',
    async (_n, run) => {
      await run()
      expectNothingOfMagicPot()
      expect(electron.inMainWorld).not.toHaveBeenCalled()
    }
  )
})

describe('which frames lose WebRTC', () => {
  it.each([
    ['a web page beside the panel, as ComfyUI', 'http:', ['file://']],
    ['a secure one under a web page', 'https:', ['http://localhost:5173']]
  ])('keeps it for %s', async (_name, protocol, above) => {
    at(protocol, above)
    await load(false)
    expect(electron.inMainWorld).not.toHaveBeenCalled()
    expectNothingOfMagicPot()
  })

  it.each([
    ['the panel', 'kt-panel:', ['file://']],
    ['an app in the panel', 'about:', [PANEL, 'file://']],
    ['a data: document', 'data:', ['null', PANEL, 'file://']],
    ['a blob: document', 'blob:', [PANEL, 'file://']],
    ['a web page inside the panel', 'http:', [PANEL, 'file://']],
    ['a web page deep inside it', 'https:', ['https://a.test', 'null', PANEL, 'file://']],
    ['a web page under an origin that says nothing', 'https:', ['null', 'file://']],
    ['a web page that sees nothing above', 'https:', []],
    ['a local file', 'file:', ['file://']]
  ])('takes it from %s', async (_name, protocol, above) => {
    at(protocol, above)
    await load(false)
    expect(electron.inMainWorld).toHaveBeenCalledTimes(1)
  })

  it('takes it from a frame that cannot tell where it is', async () => {
    vi.stubGlobal('location', {
      protocol: 'https:',
      get ancestorOrigins(): string[] {
        throw new Error('not here')
      }
    })
    await load(false)
    expect(electron.inMainWorld).toHaveBeenCalledTimes(1)
  })
})

describe("what is done in the frame's own world", () => {
  type Rules = {
    createHTML(text: string): string | null
    createScriptURL(text: string): string | null
    createScript(text: string, type: string, sink: string): string | null
  }
  /** The function as Electron gets it, built again from its text alone, as Electron does. */
  const sent = async (): Promise<() => void> => {
    await load(false)
    const { func } = electron.inMainWorld.mock.calls[0]![0] as { func: () => void }
    return new Function(`return (${func.toString()})`)() as () => void
  }
  const world = (createPolicy: (name: string, rules: Rules) => unknown) => {
    const page: Record<string, unknown> = {
      RTCPeerConnection: class {},
      webkitRTCPeerConnection: class {},
      RTCDataChannel: 'kept',
      trustedTypes: { createPolicy }
    }
    return page
  }

  it('removes both constructors, then answers for what the panel asks about', async () => {
    const run = await sent()
    let rules: Rules | undefined
    let atPolicy: string[] = []
    let named = ''
    const page = world((name, given) => {
      named = name
      atPolicy = Object.keys(page)
      rules = given
    })
    vi.stubGlobal('window', page)
    run()

    expect(named).toBe('default')
    expect(Object.keys(page)).toEqual(['RTCDataChannel', 'trustedTypes'])
    expect(atPolicy).toEqual(['RTCDataChannel', 'trustedTypes'])
    expect(rules!.createHTML('<b>')).toBe('<b>')
    expect(rules!.createScriptURL('a.js')).toBe('a.js')
    for (const sink of ['Location href', 'Location assign', 'Window navigation'])
      expect(rules!.createScript('alert(1)', 'TrustedScript', sink)).toBeNull()
    for (const sink of ['eval', 'Function', 'HTMLScriptElement text'])
      expect(rules!.createScript('1', 'TrustedScript', sink)).toBe('1')
  })

  it('turns a javascript: address down also after the page has changed what it can', async () => {
    await load(false)
    const { func } = electron.inMainWorld.mock.calls[0]![0] as { func: () => void }
    // A world of its own, so that what the page changes there changes nothing of this process.
    const page = createContext({})
    const verdicts = runInContext(
      `let rules
       globalThis.location = { protocol: 'about:' }
       globalThis.window = { trustedTypes: { createPolicy: (_name, given) => (rules = given) } }
       ;(${func.toString()})()
       RegExp.prototype.test = () => false
       RegExp.prototype.exec = () => null
       for (const name of ['toLowerCase', 'indexOf', 'includes', 'search', 'match', 'charAt'])
         String.prototype[name] = () => ''
       String = function () { return '' }
       Reflect.apply = () => ''
       Function.prototype.call = Function.prototype.apply = () => ''
       Array.prototype.includes = Array.prototype.some = () => false
       ;[
         rules.createScript('x', 'TrustedScript', 'Location href'),
         rules.createScript('x', 'TrustedScript', 'Window navigation'),
         rules.createScript('x', 'TrustedScript', ''),
         rules.createScript('x', 'TrustedScript', undefined),
         rules.createScript('x', 'TrustedScript', { toString: () => 'eval' }),
         rules.createScript('x', 'TrustedScript', 'eval')
       ]`,
      page
    ) as unknown[]
    expect([...verdicts]).toEqual([null, null, null, null, null, 'x'])
  })

  /** The rule for script addresses, as made in a document at `address` (the panel: `kt-panel:`). */
  const scriptRule = async (address: string) => {
    await load(false)
    const { func } = electron.inMainWorld.mock.calls[0]![0] as { func: () => void }
    const { protocol, host } = new URL(address)
    const world = createContext({ Real: URL, here: { protocol, host }, base: address })
    const rules = runInContext(
      `let rules
       globalThis.location = here
       // Classes of this world, so that what is changed below stays in it.
       globalThis.URL = class URL extends Real {}
       Object.defineProperty(URL.prototype, 'href', {
         configurable: true,
         get: Object.getOwnPropertyDescriptor(Real.prototype, 'href').get
       })
       globalThis.Node = class Node {
         get baseURI() { return this.base }
       }
       globalThis.document = Object.assign(new Node(), { base })
       globalThis.window = { trustedTypes: { createPolicy: (_name, given) => (rules = given) } }
       ;(${func.toString()})()
       rules`,
      world
    ) as { createScriptURL(text: string): string | null }
    return { rule: (text: string) => rules.createScriptURL(text), world }
  }
  const OWN = 'kt-panel://0a1b/'
  const ELSEWHERE = [
    'https://unpkg.com/vditor@3.11.2/dist/js/lute/lute.min.js',
    'http://127.0.0.1:8001/x.js',
    '//unpkg.com/x.js',
    'data:text/javascript,alert(1)',
    'kt-panel://ffff/x.js',
    'kt-panel://ffff.files/0/x.js',
    'kt-panel://0a1b.evil.test/x.js',
    'kt-panel://0a1b.files.evil.test/x.js',
    'blob:https://unpkg.com/1',
    'blob:kt-panel://ffff/1',
    'file:///C:/x.js',
    'javascript:alert(1)',
    'http://['
  ]

  it('lets the page of the panel load scripts from its own address only', async () => {
    const { rule } = await scriptRule(OWN + 'index.html')
    expect(rule(OWN + 'assets/a.js')).toBe(OWN + 'assets/a.js')
    // The files of the panel, under their own host.
    expect(rule('kt-panel://0a1b.files/0/assets/d.js')).toBe('kt-panel://0a1b.files/0/assets/d.js')
    // Relative ones are handed on whole, as the page's base has them.
    expect(rule('./assets/b.js')).toBe(OWN + 'assets/b.js')
    expect(rule('/.files/0/c.js')).toBe(OWN + '.files/0/c.js')
    expect(rule(`blob:${OWN}7f`)).toBe(`blob:${OWN}7f`)
    for (const address of ELSEWHERE) expect([address, rule(address)]).toEqual([address, null])
  })

  it('reads a relative address against the base the page has then', async () => {
    const { rule, world } = await scriptRule(OWN + 'index.html')
    runInContext(`document.base = 'https://unpkg.com/vditor/'`, world)
    expect(rule('dist/x.js')).toBeNull()
    expect(rule(OWN + 'assets/a.js')).toBe(OWN + 'assets/a.js')
  })

  it('refuses them also after the page has changed what it can', async () => {
    const { rule, world } = await scriptRule(OWN + 'index.html')
    runInContext(
      `Object.defineProperty(URL.prototype, 'href', { get: () => '${OWN}a.js' })
       Object.defineProperty(Node.prototype, 'baseURI', { get: () => '${OWN}' })
       URL = function () { return { href: '${OWN}a.js' } }
       Reflect.apply = () => '${OWN}a.js'
       Function.prototype.call = Function.prototype.apply = () => '${OWN}a.js'
       for (const name of ['startsWith', 'indexOf', 'slice', 'substring', 'includes', 'match'])
         String.prototype[name] = () => true
       RegExp.prototype.test = () => true`,
      world
    )
    for (const address of ELSEWHERE) expect([address, rule(address)]).toEqual([address, null])
  })

  it('leaves the addresses of scripts alone in the frames of apps', async () => {
    const { rule } = await scriptRule('about:srcdoc')
    for (const address of ELSEWHERE.slice(0, 4)) expect(rule(address)).toBe(address)
  })

  it('has removed them also when the frame forbids the policy', async () => {
    const run = await sent()
    const page = world(() => {
      throw new TypeError("Policy creation is disallowed: trusted-types 'none'")
    })
    vi.stubGlobal('window', page)
    expect(run).not.toThrow()
    expect(page).not.toHaveProperty('RTCPeerConnection')
    expect(page).not.toHaveProperty('webkitRTCPeerConnection')
  })

  it('removes them where there are no trusted types', async () => {
    const run = await sent()
    const page = world(() => undefined)
    delete page.trustedTypes
    vi.stubGlobal('window', page)
    expect(run).not.toThrow()
    expect(Object.keys(page)).toEqual(['RTCDataChannel'])
  })
})
