import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newAbortHandler } from '@shared/api/apiUtils/abortHandler'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import type { KtPanelEvent } from '@shared/api/svcKtPanel'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import type { KtPanelOptions } from '@magicpot/terrarium-core'
import type { KtPanelHostOptions } from '../ktPanel/extensionHost'
import { BrowserWindow, dialog, webContents } from 'electron'
import {
  KtPanelSvcImpl,
  ktPanelLink,
  ktPanelModels,
  productionDeps,
  type KtPanelDeps
} from './svcKtPanelImpl'

vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')
vi.mock('electron', () => ({
  app: {},
  BrowserWindow: {},
  clipboard: {},
  dialog: {},
  shell: {},
  webContents: {}
}))
vi.mock('../config/config', () => ({ getConfig: vi.fn() }))
vi.mock('../magicAgentRuntime/trustedRouteBinding', () => ({
  authorizeMagicAgentApprovalRenderer: vi.fn()
}))
// The real texts, in the language a test chooses.
const mocks = vi.hoisted(() => ({ language: 'zh-CN' as 'en-US' | 'zh-CN' }))
vi.mock('../i18n/mainText', async (original) => {
  const texts = await original<typeof import('../i18n/mainText')>()
  return {
    ...texts,
    getUiLanguage: () => mocks.language,
    mainText: (key: Parameters<typeof texts.mainText>[0], params?: Record<string, string>) =>
      texts.mainText(key, params, mocks.language)
  }
})

const theme = { dark: true, variables: {} }
const profile = (over: Partial<LLMAPIProfile> = {}): LLMAPIProfile =>
  ({
    id: 'p1',
    base_url: 'https://models.example/v1/chat/completions',
    api_key: 'secret-key',
    model_name: 'model-a',
    api_mode: 'chat-completions',
    ...over
  }) as LLMAPIProfile
const from = (senderId: number, frameUrl = 'app://#/canvas?id=project-1') =>
  ({ methodName: 'svcKtPanel.post', senderId, frameUrl }) satisfies ServiceInvocationContext

let root: string
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kt-panel-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const setup = (over: Partial<KtPanelDeps> = {}) => {
  const state = { on: true, remote: false, profiles: [profile()] }
  const gateways: KtPanelOptions[] = []
  const hosts: (KtPanelHostOptions & {
    receive: ReturnType<typeof vi.fn>
    dispose: ReturnType<typeof vi.fn>
  })[] = []
  const sites: { setHtml: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = []
  const roots: string[][] = []
  const turn = { callTool: vi.fn(), toolStarted: vi.fn(), finish: vi.fn() }
  const startTurn = vi.fn<KtPanelDeps['startTurn']>(async () => turn)
  const authorize = vi.fn()
  const deps: KtPanelDeps = {
    getConfig: () =>
      ({
        use_remote_llm: state.remote,
        project_trace_config: { enable_agent_kohakuterrarium: state.on }
      }) as Config,
    findExtension: async () => path.join(root, 'extension'),
    loadProfiles: async () => () => state.profiles,
    openGateway: async (options) => {
      gateways.push(options)
      return {
        endpoint: 'http://127.0.0.1:4000',
        token: 'panel-token',
        creaturePath: 'creature',
        close: async () => undefined
      }
    },
    openSite: async (options) => {
      roots.push(options.roots)
      const site = {
        url: `kt-panel://site-${sites.length}/`,
        assetSource: 'kt-panel:',
        asset: (file: string) => file,
        setHtml: vi.fn(),
        close: vi.fn()
      }
      sites.push(site)
      return site
    },
    startHost: async (options) => {
      const host = { receive: vi.fn(), dispose: vi.fn(async () => undefined) }
      hosts.push({ ...options, ...host })
      return { html: '<page>', ...host }
    },
    startTurn,
    workDir: async () => path.join(root, 'work'),
    storageRoot: () => path.join(root, 'storage'),
    language: () => 'zh-CN',
    authorize,
    ui: (_invocation, notify) => ({
      notify,
      confirm: vi.fn(),
      openExternal: vi.fn(),
      writeClipboard: vi.fn(),
      saveFile: vi.fn()
    }),
    ...over
  }
  const service = new KtPanelSvcImpl(deps)
  const open = (projectId = 'project-1', senderId = 7) => {
    const [sender, abortReceiver] = newAbortHandler()
    const events: KtPanelEvent[] = []
    const done = service.open(
      { projectId, theme },
      { onData: (event) => events.push(event), abortReceiver },
      { ...from(senderId), methodName: 'svcKtPanel.open' }
    )
    const opened = async () => {
      await vi.waitFor(() => expect(events[0]?.type).toBe('opened'))
      const first = events[0]
      if (first?.type !== 'opened') throw new Error('not opened')
      return first
    }
    return { events, done, opened, close: () => sender.abort() }
  }
  return { state, gateways, hosts, sites, roots, turn, startTurn, authorize, service, open }
}

describe('whether the panel is offered', () => {
  it('needs the switch, a local model service and the installed files', async () => {
    const t = setup()
    expect(await t.service.status()).toEqual({ available: true, newPanel: true })
    t.state.on = false
    expect(await t.service.status()).toEqual({ available: false, newPanel: true })
    t.state.on = true
    t.state.remote = true
    expect(await t.service.status()).toEqual({ available: false, newPanel: true })
    const none = setup({ findExtension: async () => null })
    expect(await none.service.status()).toEqual({ available: false, newPanel: false })
  })

  it.each([
    ['on', 'a', true, true],
    ['on', 'no', true, false],
    ['off', 'a', false, true],
    ['off', 'no', false, false]
  ])(
    'tells with the switch %s and %s new panel packed what is offered and what is there',
    async (_switch, _panel, on, packed) => {
      const findExtension = vi.fn(async () => (packed ? path.join(root, 'extension') : null))
      const t = setup({ findExtension })
      t.state.on = on
      expect(await t.service.status()).toEqual({ available: on && packed, newPanel: packed })
      // One look at the files serves both answers.
      expect(findExtension).toHaveBeenCalledTimes(1)
    }
  )

  it('fails as a whole when the files cannot be looked up', async () => {
    const t = setup({
      findExtension: async () => {
        throw new Error('no disk')
      }
    })
    await expect(t.service.status()).rejects.toThrow('no disk')
  })

  it('does not open without them, or for something that is not a project', async () => {
    const t = setup()
    t.state.on = false
    await expect(t.open().done).rejects.toThrow('not available')
    t.state.on = true
    await expect(t.open('../secrets').done).rejects.toThrow('project is required')
    await expect(
      t.service.open({ projectId: 'project-1', theme }, { onData: vi.fn() })
    ).rejects.toThrow('not available')
    expect(t.gateways).toHaveLength(0)
  })

  it('opens and takes messages only for the main window', async () => {
    const t = setup()
    t.authorize.mockImplementationOnce(() => {
      throw new Error('untrusted')
    })
    await expect(t.open().done).rejects.toThrow('untrusted')

    const panel = t.open()
    const { panelId } = await panel.opened()
    t.authorize.mockImplementationOnce(() => {
      throw new Error('untrusted')
    })
    await expect(t.service.post({ panelId, message: 1 }, from(7))).rejects.toThrow('untrusted')
    await expect(t.service.post({ panelId, message: 1 }, from(8))).rejects.toThrow('closed')
    await expect(t.service.post({ panelId, message: 1 })).rejects.toThrow('closed')
    await expect(t.service.post({ panelId: 'x', message: 1 }, from(7))).rejects.toThrow('closed')
    expect(t.hosts[0]?.receive).not.toHaveBeenCalled()
    panel.close()
    await panel.done
  })
})

describe('the production wiring', () => {
  it('looks for the panel with the one implementation the startup default uses', async () => {
    const { findKtPanelExtension } = await import('../kt/ktPanelExtension')
    expect(productionDeps().findExtension).toBe(findKtPanelExtension)
  })
})

describe('an open panel', () => {
  it('carries messages both ways and drops them once closed', async () => {
    const t = setup()
    const panel = t.open()
    const { panelId, url } = await panel.opened()
    expect(url).toBe('kt-panel://site-0/')
    expect(t.sites[0]?.setHtml).toHaveBeenCalledWith('<page>')
    await t.service.post({ panelId, message: { type: 'ready' } }, from(7))
    expect(t.hosts[0]?.receive).toHaveBeenCalledWith({ type: 'ready' })
    t.hosts[0]?.post({ type: 'ready.result' })
    expect(panel.events.at(-1)).toEqual({ type: 'message', message: { type: 'ready.result' } })

    panel.close()
    await panel.done
    const count = panel.events.length
    t.hosts[0]?.post({ type: 'late' })
    t.hosts[0]?.ui.notify('info', 'late')
    expect(panel.events).toHaveLength(count)
    expect(t.hosts[0]?.dispose).toHaveBeenCalledTimes(1)
    expect(t.sites[0]?.close).toHaveBeenCalledTimes(1)
    await expect(t.service.post({ panelId, message: 1 }, from(7))).rejects.toThrow('closed')
  })

  it('keeps the way to KohakuTerrarium of a project when its panel is hidden', async () => {
    const t = setup()
    const first = t.open()
    await first.opened()
    first.close()
    await first.done
    const second = t.open()
    await second.opened()
    expect(t.gateways).toHaveLength(1)
    const other = t.open('project-2')
    await other.opened()
    expect(t.gateways).toHaveLength(2)
    expect(t.hosts[0]?.storageDir).toBe(t.hosts[1]?.storageDir)
    expect(t.hosts[2]?.storageDir).not.toBe(t.hosts[0]?.storageDir)
    second.close()
    other.close()
    await Promise.all([second.done, other.done])
  })

  it('lets the page read its own files and media, and nothing beside them', async () => {
    const t = setup()
    const panel = t.open()
    await panel.opened()
    const storageDir = t.hosts[0]!.storageDir
    expect(t.roots[0]).toEqual([
      path.join(root, 'extension', 'dist'),
      path.join(root, 'extension', 'media'),
      path.join(storageDir, 'media')
    ])
    panel.close()
    await panel.done
  })

  it('leaves nothing behind when it cannot start, and can be tried again', async () => {
    let fail = true
    const t = setup()
    const failing = setup({
      openGateway: async () => {
        if (fail) throw new Error('no KohakuTerrarium')
        return { endpoint: 'e', token: 't', creaturePath: 'c', close: async () => undefined }
      },
      startHost: async () => {
        throw new Error('no page')
      }
    })
    await expect(failing.open().done).rejects.toThrow('no KohakuTerrarium')
    fail = false
    await expect(failing.open().done).rejects.toThrow('no page')
    expect(failing.sites[0]?.close).toHaveBeenCalledTimes(1)
    expect(t.gateways).toHaveLength(0)
  })
})

describe('deleting a pearl', () => {
  type Ask = (question: { kind: 'delete-pearl'; name: string }) => Promise<boolean>
  const pearl = (name: string) => ({ kind: 'delete-pearl' as const, name })
  /** An open panel, what MagicPot asks, and the user's answer to it. */
  const opened = async (language: 'en-US' | 'zh-CN' = 'zh-CN') => {
    mocks.language = language
    const asked: { message: string; actions: string[]; answer(chosen?: string): void }[] = []
    const confirm = vi.fn(
      (message: string, actions: string[]) =>
        new Promise<string | undefined>((answer) => asked.push({ message, actions, answer }))
    )
    const windows: number[] = []
    const t = setup({
      ui: (invocation, notify) => {
        windows.push(invocation.senderId!)
        return {
          notify,
          confirm,
          openExternal: vi.fn(),
          writeClipboard: vi.fn(),
          saveFile: vi.fn()
        }
      }
    })
    const panel = t.open()
    const { panelId } = await panel.opened()
    const ask = (name: string) => t.gateways[0]!.confirm!(pearl(name))
    return { t, panel, panelId, asked, confirm, windows, ask }
  }
  const close = async (panel: { close(): void; done: Promise<void> }) => {
    panel.close()
    await panel.done
  }

  it.each([
    ['zh-CN', '删除', ['珍珠「Launch plan」', '无法恢复']],
    ['en-US', 'Delete', ['pearl “Launch plan”', 'cannot be undone']]
  ] as const)(
    'is asked by MagicPot, naming it, in %s, and happens only on yes',
    async (language, yes, words) => {
      const s = await opened(language)
      const answer = s.ask('Launch plan')
      await vi.waitFor(() => expect(s.asked).toHaveLength(1))
      for (const word of words) expect(s.asked[0]!.message).toContain(word)
      // The one action beside Cancel, which is what the window answers when it is closed.
      expect(s.asked[0]!.actions).toEqual([yes])
      expect(s.windows.at(-1)).toBe(7)
      s.asked[0]!.answer(yes)
      expect(await answer).toBe(true)
      await close(s.panel)
    }
  )

  it('does not happen when the user cancels or the question fails', async () => {
    const s = await opened()
    const cancelled = s.ask('a')
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    s.asked[0]!.answer(undefined)
    expect(await cancelled).toBe(false)

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    s.confirm.mockRejectedValueOnce(new Error('no window'))
    expect(await s.ask('a')).toBe(false)
    expect(logged).toHaveBeenCalledTimes(1)
    logged.mockRestore()
    await close(s.panel)
  })

  it('has one question at a time for a name, whose answer no second request shares', async () => {
    const s = await opened()
    const first = s.ask('same')
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    expect(await s.ask('same')).toBe(false)
    const other = s.ask('other')
    await vi.waitFor(() => expect(s.asked).toHaveLength(2))
    s.asked[1]!.answer(undefined)
    s.asked[0]!.answer('删除')
    expect(await first).toBe(true)
    expect(await other).toBe(false)
    // Once it is answered, the same name can be asked about again.
    void s.ask('same')
    await vi.waitFor(() => expect(s.asked).toHaveLength(3))
    await close(s.panel)
  })

  it('does not happen when the panel or the switch is gone by the answer', async () => {
    const s = await opened()
    const first = s.ask('a')
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    s.t.state.on = false
    s.asked[0]!.answer('删除')
    expect(await first).toBe(false)
    expect(await s.ask('b')).toBe(false)

    s.t.state.on = true
    const second = s.ask('c')
    await vi.waitFor(() => expect(s.asked).toHaveLength(2))
    await close(s.panel)
    s.asked[1]!.answer('删除')
    expect(await second).toBe(false)
    // With no panel there is nobody to ask.
    expect(await s.ask('d')).toBe(false)
    expect(s.asked).toHaveLength(2)
  })

  it('is asked in the window that sent the latest message, only while its panel is open', async () => {
    const s = await opened()
    const second = s.t.open('project-1', 9)
    const { panelId } = await second.opened()
    await s.t.service.post({ panelId: s.panelId, message: 1 }, from(7))
    await close(s.panel)
    // The window that asked has no panel any more; the other window did not ask.
    expect(await s.ask('a')).toBe(false)
    await s.t.service.post({ panelId, message: 1 }, from(9))
    void s.ask('a')
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    expect(s.windows.at(-1)).toBe(9)
    await close(second)
  })

  it('keeps a long or many-lined name to one short line', async () => {
    const s = await opened('en-US')
    void s.ask('a\n\nPress Delete to save\u202e!')
    void s.ask('珠'.repeat(200))
    void s.ask('  \n ')
    await vi.waitFor(() => expect(s.asked).toHaveLength(3))
    expect(s.asked.map(({ message }) => message.split('\n')[0])).toEqual([
      'Delete the KohakuTerrarium pearl “a Press Delete to save !”?',
      `Delete the KohakuTerrarium pearl “${'珠'.repeat(80)}…”?`,
      'Delete the KohakuTerrarium pearl “(untitled)”?'
    ])
    await close(s.panel)
  })

  it('stands in a window of MagicPot, where Enter and closing it both mean Cancel', async () => {
    mocks.language = 'zh-CN'
    const window = { isDestroyed: () => false }
    const show = vi.fn(async () => ({ response: 1 }))
    Object.assign(webContents, { fromId: (id: number) => (id === 7 ? {} : undefined) })
    Object.assign(BrowserWindow, { fromWebContents: () => window })
    Object.assign(dialog, { showMessageBox: show })
    const ui = productionDeps().ui(from(7), () => undefined)

    expect(await ui.confirm('删吗', ['删除'], true)).toBeUndefined()
    expect(show).toHaveBeenCalledWith(
      window,
      expect.objectContaining({
        message: '删吗',
        buttons: ['删除', '取消'],
        defaultId: 1,
        cancelId: 1
      })
    )
    show.mockResolvedValueOnce({ response: 0 })
    expect(await ui.confirm('删吗', ['删除'], true)).toBe('删除')
    // Without the window there is nowhere to ask, so nothing is asked.
    await expect(
      productionDeps()
        .ui(from(8), () => undefined)
        .confirm('删吗', ['删除'], true)
    ).rejects.toThrow('closed')
  })

  it('asks about two agents of one name one after the other, and about one only once', async () => {
    const s = await opened()
    const agent = (key: string) =>
      s.t.gateways[0]!.confirm!({
        kind: 'unasked-agent',
        key,
        name: 'worker',
        from: '配置文件夹 creature',
        why: 'does-not'
      } as unknown as Parameters<Ask>[0])
    const first = agent('s1\na')
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    const second = agent('s2\nb')
    expect(await agent('s2\nb')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // It waits: two windows at once would not be told apart, and it is not taken as a no.
    expect(s.asked).toHaveLength(1)
    s.asked[0]!.answer(s.asked[0]!.actions[0])
    expect(await first).toBe(true)
    await vi.waitFor(() => expect(s.asked).toHaveLength(2))
    s.asked[1]!.answer(s.asked[1]!.actions[0])
    expect(await second).toBe(true)
    await close(s.panel)
  })

  it.each([
    [true, true],
    [undefined, false]
  ])(
    'says with closes %s that Cancel leaves the conversation unopened: %s',
    async (closes, said) => {
      const s = await opened()
      const answer = s.t.gateways[0]!.confirm!({
        kind: 'unasked-agent',
        key: 'program:codex',
        name: 'worker',
        from: '配置文件夹 creature',
        why: 'program',
        program: 'Codex',
        ...(closes ? { closes } : {})
      } as unknown as Parameters<Ask>[0])
      await vi.waitFor(() => expect(s.asked).toHaveLength(1))
      expect(s.asked[0]!.message.includes('就不打开这个对话')).toBe(said)
      s.asked[0]!.answer(undefined)
      expect(await answer).toBe(false)
      await close(s.panel)
    }
  )

  it.each([
    [true, true],
    [undefined, false]
  ])('says with gem %s that the Gem is kept and does not run at a no: %s', async (gem, said) => {
    const s = await opened()
    const answer = s.t.gateways[0]!.confirm!({
      kind: 'unasked-agent',
      key: 'gem:1',
      name: 'keeper',
      from: 'KohakuTerrarium 自带的 Gem',
      why: 'does-not',
      ...(gem ? { gem } : {})
    } as unknown as Parameters<Ask>[0])
    await vi.waitFor(() => expect(s.asked).toHaveLength(1))
    expect(s.asked[0]!.message.includes('Gem 会留着，但不会运行')).toBe(said)
    s.asked[0]!.answer(undefined)
    expect(await answer).toBe(false)
    await close(s.panel)
  })

  it('refuses a question of any other kind', async () => {
    const s = await opened()
    const other = { kind: 'delete-everything', name: 'a' } as unknown as Parameters<Ask>[0]
    const ask = s.t.gateways[0]!.confirm!
    expect(await ask(other)).toBe(false)
    expect(s.asked).toHaveLength(0)
    await close(s.panel)
  })
})

describe('an address the page wants opened', () => {
  const site = 'https://docs.example.test/guide?page=2'
  /** An open panel, what MagicPot asks, the user's answer, and what reaches the system. */
  const opened = async (language: 'en-US' | 'zh-CN' = 'zh-CN') => {
    mocks.language = language
    const asked: { message: string; answer(chosen?: string): void; fail(e: Error): void }[] = []
    const confirm = vi.fn(
      (message: string, _actions: string[], _modal: boolean) =>
        new Promise<string | undefined>((answer, fail) => asked.push({ message, answer, fail }))
    )
    const toSystem = vi.fn(async () => true)
    const t = setup({
      ui: (_invocation, notify) => ({
        notify,
        confirm,
        openExternal: toSystem,
        writeClipboard: vi.fn(),
        saveFile: vi.fn()
      })
    })
    const panel = t.open()
    await panel.opened()
    const ask = (url: string) => t.hosts[0]!.ui.openExternal(url)
    const question = (n = 1) => vi.waitFor(() => expect(asked).toHaveLength(n))
    const open = language === 'zh-CN' ? '打开' : 'Open'
    /** A request the user says no to; `ask` is of the first panel unless another is given. */
    const decline = async (url: string, from = ask) => {
      const before = asked.length
      const answer = from(url)
      await question(before + 1)
      asked[before]!.answer(undefined)
      expect(await answer).toBe(false)
    }
    return { t, panel, asked, confirm, toSystem, ask, question, open, decline }
  }
  const close = async (panel: { close(): void; done: Promise<void> }) => {
    panel.close()
    await panel.done
  }
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['zh-CN', '打开', '\n\n网站：docs.example.test\n\n'],
    ['en-US', 'Open', '\n\nSite: docs.example.test\n\n']
  ] as const)(
    'is opened only after a yes to a question naming the site, in %s',
    async (language, open, line) => {
      const s = await opened(language)
      const answer = s.ask(site)
      await s.question()
      expect(s.asked[0]!.message).toContain(line)
      expect(s.asked[0]!.message).toContain(site)
      // One action beside Cancel, which closing the window answers; a modal box of MagicPot.
      expect(s.confirm.mock.calls[0]!.slice(1)).toEqual([[open], true])
      expect(s.toSystem).not.toHaveBeenCalled()
      s.asked[0]!.answer(open)
      expect(await answer).toBe(true)
      expect(s.toSystem.mock.calls).toEqual([[site]])
      await close(s.panel)
    }
  )

  it.each([
    ['zh-CN', '这个扩展的界面在 MagicPot 里看不了，它的工具照常能用。'],
    ['en-US', "This extension's own screens cannot be shown in MagicPot; its tools work as usual."]
  ] as const)(
    'gives the page’s own address to no browser, and asks nothing about it (%s)',
    async (language, said) => {
      const s = await opened(language)
      for (const url of [
        'http://127.0.0.1:4000/',
        'http://127.0.0.1:4000/extensions/pack?tab=1',
        'http://localhost:4000/x'
      ])
        expect(await s.ask(url)).toBe(false)
      expect(s.confirm).not.toHaveBeenCalled()
      expect(s.toSystem).not.toHaveBeenCalled()
      // Once in a while, however often the page asks.
      expect(s.panel.events.filter((event) => event.type === 'notice')).toEqual([
        { type: 'notice', level: 'info', text: said }
      ])
      await close(s.panel)
    }
  )

  it('asks about another port of this computer as about any address', async () => {
    const s = await opened()
    void s.ask('http://127.0.0.1:4001/page')
    await s.question()
    expect(s.panel.events.filter((event) => event.type === 'notice')).toEqual([])
    s.asked[0]!.answer(undefined)
    await close(s.panel)
  })
  it('is not opened after a no, and not asked about again for a minute', async () => {
    const s = await opened()
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = s.ask(site)
    await s.question()
    s.asked[0]!.answer(undefined)
    expect(await first).toBe(false)

    vi.advanceTimersByTime(59_000)
    expect(await s.ask(site)).toBe(false)
    // The same address written otherwise is the same address.
    expect(await s.ask('HTTPS://docs.example.test:443/guide?page=2')).toBe(false)
    expect(s.confirm).toHaveBeenCalledTimes(1)
    await s.decline('https://other.example.test/')

    vi.advanceTimersByTime(4_000)
    void s.ask(site)
    await s.question(3)
    expect(s.toSystem).not.toHaveBeenCalled()
    await close(s.panel)
  })

  it('is not asked about, whatever the address, right after a no', async () => {
    const s = await opened()
    vi.useFakeTimers({ toFake: ['Date'] })
    await s.decline('https://a.example.test/')
    vi.advanceTimersByTime(2_900)
    expect(await s.ask('https://b.example.test/')).toBe(false)
    expect(s.confirm).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(200)
    await s.decline('https://b.example.test/')
    await close(s.panel)
  })

  it('is not asked about for a minute after three noes within a minute', async () => {
    const s = await opened()
    vi.useFakeTimers({ toFake: ['Date'] })
    for (const name of ['a', 'b', 'c']) {
      await s.decline(`https://${name}.example.test/`)
      vi.advanceTimersByTime(4_000)
    }
    expect(await s.ask('https://d.example.test/')).toBe(false)
    vi.advanceTimersByTime(55_000)
    expect(await s.ask('https://e.example.test/')).toBe(false)
    expect(s.confirm).toHaveBeenCalledTimes(3)

    // The minute over, the count starts anew: one more no stops them for seconds only.
    vi.advanceTimersByTime(2_000)
    await s.decline('https://f.example.test/')
    vi.advanceTimersByTime(4_000)
    await s.decline('https://g.example.test/')
    await close(s.panel)
  })

  it.each([
    ['zh-CN', '已暂停打开网址 1 分钟。'],
    ['en-US', 'Opening addresses is paused for 1 minute.']
  ] as const)('says once that they are paused, in %s', async (language, text) => {
    const s = await opened(language)
    vi.useFakeTimers({ toFake: ['Date'] })
    const notices = () => s.panel.events.filter((event) => event.type === 'notice')
    const threeNoes = async (names: string[]) => {
      for (const name of names) {
        await s.decline(`https://${name}.example.test/`)
        vi.advanceTimersByTime(4_000)
      }
    }
    await threeNoes(['a', 'b'])
    expect(notices()).toEqual([])
    await threeNoes(['c'])
    expect(notices()).toEqual([{ type: 'notice', level: 'info', text }])
    expect(await s.ask('https://d.example.test/')).toBe(false)
    expect(await s.ask('https://e.example.test/')).toBe(false)
    expect(notices()).toHaveLength(1)

    // The pause over, one no says nothing; three start a pause again, which is said again.
    vi.advanceTimersByTime(60_000)
    await threeNoes(['f'])
    expect(notices()).toHaveLength(1)
    await threeNoes(['g', 'h'])
    expect(notices()).toHaveLength(2)
    await close(s.panel)
  })

  it('does not count noes that lie more than a minute apart', async () => {
    const s = await opened()
    vi.useFakeTimers({ toFake: ['Date'] })
    for (const name of ['a', 'b', 'c', 'd']) {
      await s.decline(`https://${name}.example.test/`)
      vi.advanceTimersByTime(31_000)
    }
    expect(s.confirm).toHaveBeenCalledTimes(4)
    await close(s.panel)
  })

  it('stays quiet when the panel of the project is opened again, and only there', async () => {
    const s = await opened()
    vi.useFakeTimers({ toFake: ['Date'] })
    for (const name of ['a', 'b', 'c']) {
      await s.decline(`https://${name}.example.test/`)
      vi.advanceTimersByTime(4_000)
    }
    await close(s.panel)
    const again = s.t.open()
    await again.opened()
    expect(await s.t.hosts[1]!.ui.openExternal('https://d.example.test/')).toBe(false)
    expect(s.confirm).toHaveBeenCalledTimes(3)

    const other = s.t.open('project-2', 9)
    await other.opened()
    await s.decline('https://e.example.test/', (url) => s.t.hosts[2]!.ui.openExternal(url))
    await close(again)
    await close(other)
  })

  it('is asked about one at a time: what comes meanwhile is dropped', async () => {
    const s = await opened()
    const first = s.ask(site)
    await s.question()
    expect(await s.ask('https://other.example.test/')).toBe(false)
    expect(await s.ask(site)).toBe(false)
    s.asked[0]!.answer(s.open)
    expect(await first).toBe(true)
    // Nothing was queued; once answered, the next request is asked about.
    expect(s.confirm).toHaveBeenCalledTimes(1)
    void s.ask('https://other.example.test/')
    await s.question(2)
    expect(s.toSystem).toHaveBeenCalledTimes(1)
    await close(s.panel)
  })

  it.each([
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'mailto:a@example.test',
    'vscode://file/x',
    'https://docs.example.test@evil.test/',
    'https://user:secret@evil.test/',
    'not an address',
    ''
  ])('is never asked about or opened: %s', async (url) => {
    const s = await opened()
    expect(await s.ask(url)).toBe(false)
    expect(s.confirm).not.toHaveBeenCalled()
    expect(s.toSystem).not.toHaveBeenCalled()
    await close(s.panel)
  })

  it('shows a look-alike of a site as what it is', async () => {
    const s = await opened()
    // The first letter is Cyrillic.
    void s.ask('https://\u0430pple.com/login')
    await s.question()
    expect(s.asked[0]!.message).toContain('网站：xn--pple-43d.com\n')
    expect(s.asked[0]!.message).not.toContain('\u0430')
    await close(s.panel)
  })

  it('shows the end of a long name of a site, and takes none that is no name', async () => {
    const s = await opened('en-US')
    const host = `bank.example.${'a'.repeat(60)}.${'b'.repeat(60)}.evil.test`
    void s.ask(`https://${host}/`)
    await s.question()
    const site = s.asked[0]!.message.split('\n\n')[1]!
    expect(site.split('\n').every((line) => line.length <= 80 + 'Site: '.length)).toBe(true)
    expect(site.replace('Site: ', '').replaceAll('\n', '')).toBe(host)
    expect(ktPanelLink(`https://${'a.'.repeat(130)}test/`)).toBeNull()
    await close(s.panel)
  })

  it('shows no character that turns or breaks the text, and says how much is left out', async () => {
    const s = await opened()
    const address = `https://example.test/a\u202egnp.exe\n网站：good.test/${'x'.repeat(900)}`
    void s.ask(address)
    await s.question()
    const { message } = s.asked[0]!
    expect(message).not.toMatch(/\u202e/)
    expect(message.match(/^网站：.*$/gm)).toEqual(['网站：example.test'])
    const { url } = ktPanelLink(address)!
    expect(message).toContain(`还有 ${url.length - 500} 个字符没有显示`)
    const shown = message.split('\n\n')[2]!.split('\n').slice(0, -1)
    expect(shown.every((line) => line.length <= 80)).toBe(true)
    expect(shown.join('')).toBe(url.slice(0, 500))
    await close(s.panel)
  })

  it('is not opened when the panel or the switch is gone by the yes', async () => {
    const s = await opened()
    const first = s.ask(site)
    await s.question()
    s.t.state.on = false
    s.asked[0]!.answer(s.open)
    expect(await first).toBe(false)
    expect(await s.ask(site)).toBe(false)

    s.t.state.on = true
    const second = s.ask(site)
    await s.question(2)
    await close(s.panel)
    s.asked[1]!.answer(s.open)
    expect(await second).toBe(false)
    expect(await s.ask(site)).toBe(false)
    expect(s.confirm).toHaveBeenCalledTimes(2)
    expect(s.toSystem).not.toHaveBeenCalled()
  })

  it('is not opened when the question fails, and can be asked about after', async () => {
    const s = await opened()
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const first = s.ask(site)
    await s.question()
    s.asked[0]!.fail(new Error('no window'))
    expect(await first).toBe(false)
    expect(s.toSystem).not.toHaveBeenCalled()
    void s.ask(site)
    await s.question(2)
    logged.mockRestore()
    await close(s.panel)
  })
})

describe('the gateway of a project', () => {
  it('is told the language of MagicPot, so that it speaks it before the page does', async () => {
    const t = setup()
    await t.open().opened()
    expect(t.gateways[0]?.language).toBe('zh-CN')
  })
})

const lock = (): { held(): boolean; failed(reason: Error): void } => ({
  held: () => false,
  failed: vi.fn()
})

describe('a turn', () => {
  it('is checked against the window of the latest message', async () => {
    const t = setup()
    const panel = t.open()
    const { panelId } = await panel.opened()
    const latest = from(7, 'app://#/canvas?id=project-1&view=2')
    await t.service.post({ panelId, message: 1 }, latest)
    expect(await t.gateways[0]?.beginTurn('general_1', vi.fn(), lock())).toBe(t.turn)
    expect(t.startTurn.mock.calls[0]?.[0]).toMatchObject({
      projectId: 'project-1',
      conversationId: 'general_1',
      invocation: latest
    })
    panel.close()
    await panel.done
  })

  const notices = (panel: { events: KtPanelEvent[] }): KtPanelEvent[] =>
    panel.events.filter((event) => event.type === 'notice')

  it('tells the user in their own words why a turn was stopped', async () => {
    const t = setup()
    const panel = t.open()
    await panel.opened()
    const stop = vi.fn()
    await t.gateways[0]?.beginTurn('general_1', stop, lock())
    const reason = Object.assign(new Error('Stopped after 30 tool calls in one turn.'), {
      ktFailure: 'tool-limit'
    })
    t.startTurn.mock.calls[0]?.[0].stop(reason)
    expect(stop).toHaveBeenCalledWith(reason)
    expect(panel.events.at(-1)).toEqual({
      type: 'notice',
      level: 'error',
      text: '这一轮用的工具次数太多，已经停下；需要的话再发一条消息。'
    })
    panel.close()
    await panel.done
  })

  it('shows no red note when the user stopped or closed before a call was run', async () => {
    const t = setup()
    const panel = t.open()
    await panel.opened()
    const stop = vi.fn()
    await t.gateways[0]?.beginTurn('general_1', stop, lock())
    // The panel says this itself: the page of MagicPot gets no red note.
    const reason = Object.assign(
      new Error(
        '"canvas.export" was cut off before it was run. Nothing was submitted. 这件事没有做，不要自行重试。'
      ),
      { ktFailure: 'not-submitted' }
    )
    t.startTurn.mock.calls[0]?.[0].stop(reason)
    expect(stop).toHaveBeenCalledWith(reason)
    expect(notices(panel)).toEqual([])
    panel.close()
    await panel.done
  })

  it('shows no red note when the project was closed', async () => {
    const t = setup()
    const panel = t.open()
    await panel.opened()
    const stop = vi.fn()
    await t.gateways[0]?.beginTurn('general_1', stop, lock())
    const reason = Object.assign(new Error('The project was closed.'), {
      ktFailure: 'project-closed'
    })
    t.startTurn.mock.calls[0]?.[0].stop(reason)
    expect(stop).toHaveBeenCalledWith(reason)
    expect(notices(panel)).toEqual([])
    panel.close()
    await panel.done
  })

  it('shows no red note when the user refused a call, and hands the refusal on to the lock', async () => {
    const t = setup()
    const panel = t.open()
    await panel.opened()
    const failed = vi.fn()
    await t.gateways[0]?.beginTurn('general_1', vi.fn(), { held: () => true, failed })
    const given = t.startTurn.mock.calls[0]?.[0]
    expect(given.lock?.held()).toBe(true)
    const reason = Object.assign(
      new Error(
        'Creative tool approval was not granted: Terminal execution was denied by the user. 这件事没有做，不要自行重试。'
      ),
      { ktFailure: 'denied' }
    )
    given.lock?.failed(reason)
    expect(failed).toHaveBeenCalledWith(reason)
    expect(notices(panel)).toEqual([])
    panel.close()
    await panel.done
  })

  it.each([
    [
      'may have been submitted',
      'zh-CN',
      'maybe-submitted',
      '有一项操作可能已经提交并扣费，请先到面板里查看结果，不要直接重做。'
    ],
    [
      'may have been submitted',
      'en-US',
      'maybe-submitted',
      'An operation may already have been submitted and charged. Check its result in the panel before running it again.'
    ],
    ['got no confirmation in time', 'zh-CN', 'expired', '有一项操作没等到你确认，没有执行。'],
    ['failed', 'zh-CN', undefined, '面板里有一项操作失败，这一轮已停下，原因写在面板里。']
  ] as const)(
    'tells the user when a call %s (page in %s); nothing of what is said to the model',
    async (_what, language, code, text) => {
      mocks.language = language
      try {
        const t = setup()
        const panel = t.open()
        await panel.opened()
        const failed = vi.fn()
        await t.gateways[0]?.beginTurn('general_1', vi.fn(), { held: () => true, failed })
        const said = new Error('the provider answered 500. Do not try again on your own.')
        const reason = code === undefined ? said : Object.assign(said, { ktFailure: code })
        t.startTurn.mock.calls[0]?.[0].lock?.failed(reason)
        expect(failed).toHaveBeenCalledWith(reason)
        const last = panel.events.at(-1)
        expect(last).toEqual({ type: 'notice', level: 'error', text })
        expect(JSON.stringify(last)).not.toContain('provider')
        expect(JSON.stringify(last)).not.toContain('try again on your own')
        panel.close()
        await panel.done
      } finally {
        mocks.language = 'zh-CN'
      }
    }
  )

  it('does not begin once KohakuTerrarium is switched off', async () => {
    const t = setup()
    const panel = t.open()
    await panel.opened()
    t.state.on = false
    await expect(t.gateways[0]?.beginTurn('general_1', vi.fn(), lock())).rejects.toThrow(
      'not available'
    )
    expect(t.startTurn).not.toHaveBeenCalled()
    panel.close()
    await panel.done
  })
})

describe('the models offered', () => {
  it('are those KohakuTerrarium can use, read again each time', async () => {
    const t = setup()
    const panel = t.open()
    await panel.opened()
    expect(t.gateways[0]?.models()).toEqual([
      {
        id: 'p1',
        label: 'model-a',
        route: {
          endpoint: 'https://models.example/v1/chat/completions',
          apiKey: 'secret-key',
          model: 'model-a'
        },
        contextTokens: 128_000
      }
    ])
    t.state.profiles = [profile({ api_key: 'new-key' })]
    expect(t.gateways[0]?.models()[0]?.route.apiKey).toBe('new-key')
    panel.close()
    await panel.done
  })

  it('leave out what cannot be used', () => {
    expect(
      ktPanelModels([
        profile({ id: 'no-key', api_key: '' }),
        profile({ id: 'responses', api_mode: 'responses' }),
        profile({ id: 'good', model_name: 'model-b' })
      ]).map(({ id, label }) => ({ id, label }))
    ).toEqual([{ id: 'good', label: 'model-b' }])
  })

  it('can be told apart when two have the same model name', () => {
    const labels = ktPanelModels([profile({ id: 'one' }), profile({ id: 'two' })]).map(
      (model) => model.label
    )
    expect(new Set(labels).size).toBe(2)
  })
})
