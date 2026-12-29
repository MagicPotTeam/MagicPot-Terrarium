import { describe, expect, it, vi } from 'vitest'
import {
  createKtPanelUnaskedGate,
  ktPanelAgentFrom,
  ktPanelSwitchedSaid,
  ktPanelToolList,
  ktPanelUnasked,
  ktPanelUnaskedReach,
  ktPanelUnaskedSaid,
  ktPanelUnaskedTools,
  type KtPanelUnaskedAgent
} from './ktPanelUnasked'

const asking = (asks: unknown, whose = 'start', settings = true) => ({ asks, whose, settings })
const plain = { gated_tools: [], allowlist: [] }

describe('whether the user has to be told of an agent', () => {
  it.each([
    ['it asks', asking(true, 'settings'), plain, null],
    ['its configuration switched the gate off', asking(false), plain, 'does-not'],
    ['it has no gate', asking(null, ''), plain, 'does-not'],
    ['the user let this one go ahead', asking(false, 'here'), plain, null],
    ['the user said never to ask', asking(false, 'settings', false), plain, null],
    ['never ask, but this one says so itself', asking(false, 'start', false), plain, 'does-not'],
    ['off while the settings ask', asking(false, 'settings', true), plain, 'does-not'],
    ['no answer', undefined, plain, 'unknown'],
    ['an answer without the point', { whose: 'start' }, plain, 'unknown'],
    ['its options cannot be read', asking(true), undefined, 'unknown'],
    ['only some tools are asked about', asking(true), { gated_tools: ['edit'] }, 'partly'],
    ['a tool is let through', asking(true), { allowlist: ['bash'] }, 'partly']
  ])('%s', (_what, answer, gate, why) => {
    expect(ktPanelUnasked(answer, gate, plain)).toBe(why)
  })

  it('takes what the settings of the user let through as the usual', () => {
    const usual = { gated_tools: ['bash'], allowlist: ['read'] }
    expect(ktPanelUnasked(asking(true), usual, usual)).toBeNull()
    expect(ktPanelUnasked(asking(true), { gated_tools: ['edit'] }, usual)).toBe('partly')
    expect(ktPanelUnasked(asking(true), { allowlist: ['read', 'bash'] }, usual)).toBe('partly')
  })
})

describe('what is said of an agent that may not run', () => {
  const agent = (why: KtPanelUnaskedAgent['why']): KtPanelUnaskedAgent => ({
    key: 's1\na',
    name: 'worker',
    from: 'the package x',
    why,
    ...(why === 'program' ? { program: 'Codex' } : {})
  })
  const whys = ['does-not', 'partly', 'unknown', 'program'] as const

  it.each(whys)('says how to have one again that was taken away (%s)', (why) => {
    const zh = ktPanelUnaskedSaid(agent(why), 'zh-CN', true)
    expect(zh).toMatch(/^没有用智能体 worker：.+。想用的话再添加一次，会重新问你。$/)
    expect(zh).not.toMatch(/没有运行|发一条消息/)
    const en = ktPanelUnaskedSaid(agent(why), 'en', true)
    expect(en).toMatch(
      /^The agent worker was not used: .+ To use it, add it again: you are asked again\.$/
    )
    expect(en).not.toMatch(/was not run|Send a message/)
    // Why it was not used stays in it.
    if (why === 'program') expect(zh + en).toContain('Codex')
    if (why === 'does-not' || why === 'partly') expect(en).toContain('(the package x)')
  })

  it.each(whys)('still says to send a message of one that is there (%s)', (why) => {
    expect(ktPanelUnaskedSaid(agent(why), 'zh-CN')).toMatch(/发一条消息可以重新决定。$/)
    expect(ktPanelUnaskedSaid(agent(why), 'en')).toMatch(/Send a message to decide again\.$/)
  })
})

describe('the gate for such agents', () => {
  const agent = (why: KtPanelUnaskedAgent['why'], key = 's1\na'): KtPanelUnaskedAgent => ({
    key,
    name: 'worker',
    from: 'the package x',
    why
  })
  const gate = (why: KtPanelUnaskedAgent['why'], yes = true) => {
    const confirm = vi.fn(async () => yes)
    const look = vi.fn(async (id: string) => agent(why, id))
    return { confirm, look, gate: createKtPanelUnaskedGate({ look, confirm }) }
  }

  it('lets an agent that asks through without a word', async () => {
    const t = gate(null)
    expect(await t.gate.pass('a', false)).toEqual({ ok: true })
    expect(t.confirm).not.toHaveBeenCalled()
  })

  it('says with the question that a no closes the conversation', async () => {
    const t = gate('program', false)
    await t.gate.pass('a', true, true)
    expect(t.confirm).toHaveBeenLastCalledWith(expect.objectContaining({ why: 'program' }), true)
    await t.gate.pass('a', true, false)
    expect(t.confirm.mock.lastCall).toHaveLength(1)
  })

  it('asks apart where a no closes the conversation and where it does not', async () => {
    const t = gate('program')
    await Promise.all([
      t.gate.pass('a', true),
      t.gate.pass('a', true, true),
      t.gate.pass('a', true, true)
    ])
    expect(t.confirm).toHaveBeenCalledTimes(2)
  })

  it('refuses one that woke by itself, and opens no window', async () => {
    const t = gate('does-not')
    expect(await t.gate.pass('a', false)).toMatchObject({ ok: false, why: 'does-not' })
    expect(t.confirm).not.toHaveBeenCalled()
  })

  it('remembers a yes for this agent, and not for another', async () => {
    const t = gate('does-not')
    expect(await t.gate.pass('a', true)).toEqual({ ok: true })
    expect(await t.gate.pass('a', false)).toEqual({ ok: true })
    expect(await t.gate.pass('b', false)).toMatchObject({ ok: false })
    expect(t.confirm).toHaveBeenCalledTimes(1)
    // Looked at every time: what an agent does without asking can grow.
    expect(t.look.mock.calls.map(([id]) => id)).toEqual(['a', 'a', 'b'])
  })

  it('asks again after a no', async () => {
    const t = gate('partly', false)
    expect(await t.gate.pass('a', true)).toMatchObject({ ok: false })
    expect(await t.gate.pass('a', true)).toMatchObject({ ok: false })
    expect(t.confirm).toHaveBeenCalledTimes(2)
  })

  it('opens one window for two that wait, and takes a failed one as a no', async () => {
    let answer!: (yes: boolean) => void
    const confirm = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)))
    const t = createKtPanelUnaskedGate({
      look: async (id) => agent('does-not', id),
      confirm
    })
    const both = [t.pass('a', true), t.pass('a', true)]
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    answer(true)
    expect(await Promise.all(both)).toEqual([{ ok: true }, { ok: true }])
    const broken = createKtPanelUnaskedGate({
      look: async (id) => agent('does-not', id),
      confirm: async () => {
        throw new Error('no window')
      }
    })
    expect(await broken.pass('a', true)).toMatchObject({ ok: false })
  })
})

describe('what a yes holds for', () => {
  type Gate = { gated_tools?: string[]; allowlist?: string[]; skip_unchanging?: boolean }
  const usual = { gated_tools: [], allowlist: [], skip_unchanging: false }
  const off = asking(false)
  const on = asking(true)
  /** One agent whose gate can be changed between two calls, with the yes of the user. */
  const agent = () => {
    let now: [unknown, Gate] = [on, {}]
    const confirm = vi.fn(async (_agent: KtPanelUnaskedAgent) => true)
    const gate = createKtPanelUnaskedGate({
      look: async () => {
        const [answer, options] = now
        const why = ktPanelUnasked(answer, options, usual)
        return {
          key: 's1\na',
          name: 'worker',
          from: 'x',
          why,
          ...(why === 'partly' ? { reach: ktPanelUnaskedReach(options, usual) } : {})
        }
      },
      confirm
    })
    return {
      confirm,
      /** Whether the agent goes on by itself once it is like this. */
      wakes: async (answer: unknown, options: Gate = {}) => {
        now = [answer, options]
        return (await gate.pass('a', false)).ok
      },
      send: async (answer: unknown, options: Gate = {}) => {
        now = [answer, options]
        return (await gate.pass('a', true)).ok
      }
    }
  }

  it('is not kept for an agent that asked: it is looked at again', async () => {
    const t = agent()
    expect(await t.send(on)).toBe(true)
    expect(t.confirm).not.toHaveBeenCalled()
    expect(await t.wakes(off)).toBe(false)
    expect(t.confirm).not.toHaveBeenCalled()
  })

  it.each<[string, [unknown, Gate], [unknown, Gate]]>([
    ['in part, then never', [on, { allowlist: ['bash'] }], [off, {}]],
    [
      'one tool, then another too',
      [on, { allowlist: ['bash'] }],
      [on, { allowlist: ['bash', 'edit'] }]
    ],
    [
      'one tool, then another instead',
      [on, { allowlist: ['bash'] }],
      [on, { allowlist: ['edit'] }]
    ],
    [
      'one tool, then all but a few',
      [on, { allowlist: ['bash'] }],
      [on, { gated_tools: ['edit'] }]
    ],
    [
      'all but two, then all but one',
      [on, { gated_tools: ['edit', 'write'] }],
      [on, { gated_tools: ['edit'] }]
    ],
    [
      'one tool, then also what changes nothing',
      [on, { allowlist: ['bash'] }],
      [on, { allowlist: ['bash'], skip_unchanging: true }]
    ],
    ['not found out, then never', [undefined, {}], [off, {}]],
    ['not found out, then in part', [undefined, {}], [on, { allowlist: ['bash'] }]],
    ['in part, then not found out', [on, { allowlist: ['bash'] }], [undefined, {}]]
  ])('%s: asked again, and not woken by itself before', async (_what, first, later) => {
    const t = agent()
    expect(await t.send(...first)).toBe(true)
    expect(await t.wakes(...first)).toBe(true)
    expect(await t.wakes(...later)).toBe(false)
    expect(t.confirm).toHaveBeenCalledTimes(1)
    expect(await t.send(...later)).toBe(true)
    expect(t.confirm).toHaveBeenCalledTimes(2)
  })

  it.each<[string, [unknown, Gate], [unknown, Gate]]>([
    ['never, then in part', [off, {}], [on, { allowlist: ['bash'] }]],
    ['never, then not found out', [off, {}], [undefined, {}]],
    ['two tools, then one', [on, { allowlist: ['bash', 'edit'] }], [on, { allowlist: ['edit'] }]],
    [
      'all but one, then all but two',
      [on, { gated_tools: ['edit'] }],
      [on, { gated_tools: ['edit', 'write'] }]
    ],
    [
      'all but one, then one named tool',
      [on, { gated_tools: ['edit'] }],
      [on, { allowlist: ['bash'] }]
    ],
    ['in part, then it asks', [on, { allowlist: ['bash'] }], [on, {}]]
  ])('%s: not asked again', async (_what, first, later) => {
    const t = agent()
    expect(await t.send(...first)).toBe(true)
    expect(await t.wakes(...later)).toBe(true)
    expect(await t.send(...later)).toBe(true)
    expect(t.confirm).toHaveBeenCalledTimes(1)
  })

  it('asks again for what grew while the window stood', async () => {
    let tools = ['bash']
    const answers: ((yes: boolean) => void)[] = []
    const confirm = vi.fn(
      (_agent: KtPanelUnaskedAgent) => new Promise<boolean>((resolve) => answers.push(resolve))
    )
    const gate = createKtPanelUnaskedGate({
      look: async () => ({
        key: 'k',
        name: 'worker',
        from: 'x',
        why: 'partly',
        reach: ktPanelUnaskedReach({ allowlist: tools }, usual)
      }),
      confirm
    })
    const first = gate.pass('a', true)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    tools = ['bash', 'write']
    const second = gate.pass('a', true)
    answers[0]!(true)
    expect(await first).toEqual({ ok: true })
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    answers[1]!(false)
    expect(await second).toMatchObject({ ok: false })
  })
})

describe('a gate that no longer asks about what changes nothing', () => {
  const usual = { skip_unchanging: false }

  it('is one that asks only in part, and no tool can be named', () => {
    expect(ktPanelUnasked(asking(true), { skip_unchanging: true }, usual)).toBe('partly')
    expect(
      ktPanelUnaskedTools({ skip_unchanging: true, allowlist: ['bash'] }, usual)
    ).toBeUndefined()
  })

  it('is not one where the settings of the user skip it too', () => {
    const both = { skip_unchanging: true }
    expect(ktPanelUnasked(asking(true), both, both)).toBeNull()
  })

  it('takes `*` among the named tools as every tool', () => {
    expect(ktPanelUnasked(asking(true), { gated_tools: ['*'] }, {})).toBeNull()
  })
})

describe('what an agent does without asking', () => {
  it('is named where it can be', () => {
    expect(ktPanelUnaskedTools({ allowlist: ['bash', 'edit'] }, plain)).toEqual(['bash', 'edit'])
    const usual = { gated_tools: ['bash', 'write'] }
    expect(ktPanelUnaskedTools({ gated_tools: ['write'] }, usual)).toEqual(['bash'])
  })

  it('is not named where any tool but a few is let through', () => {
    expect(
      ktPanelUnaskedTools({ gated_tools: ['edit'], allowlist: ['bash'] }, plain)
    ).toBeUndefined()
    expect(ktPanelUnaskedTools({}, plain)).toBeUndefined()
  })

  it('is cut short where it is long', () => {
    const tools = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    expect(ktPanelToolList(tools, 'zh-CN')).toBe('a、b、c、d、e 等 7 个')
    expect(ktPanelToolList(tools, 'en')).toBe('a, b, c, d, e and 2 more')
    expect(ktPanelToolList(['a', 'b'], 'en')).toBe('a, b')
  })
})

describe('one program', () => {
  it('is asked about once, for every agent of it', async () => {
    const confirm = vi.fn(async () => true)
    const look = async (id: string): Promise<KtPanelUnaskedAgent> => ({
      key: 'program:codex',
      name: id,
      from: '',
      why: 'program',
      program: 'Codex'
    })
    const t = createKtPanelUnaskedGate({ look, confirm })
    expect(await t.pass('a', true)).toEqual({ ok: true })
    expect(await t.pass('b', true)).toEqual({ ok: true })
    expect(await t.pass('c', false)).toEqual({ ok: true })
    expect(confirm).toHaveBeenCalledTimes(1)
  })
})

describe('what is said of an agent that was given another model', () => {
  it('says that a message leads to a choice, not that it runs it', () => {
    expect(ktPanelSwitchedSaid('bg', 'Codex', 'zh-CN')).toContain('发一条消息可以决定要不要用它。')
    expect(ktPanelSwitchedSaid('bg', 'Codex', 'en')).toContain(
      'send a message to decide whether to use it.'
    )
  })
})

describe('where an agent is from', () => {
  it.each([
    ['@some-pack/creatures/worker', '扩展包 some-pack'],
    ['C:\\Users\\me\\agents\\worker', '配置文件夹 worker'],
    ['/home/me/agents/worker/config.yaml', '配置文件夹 worker'],
    [undefined, '一份来历不明的配置'],
    [
      'C:\\KT\\Lib\\site-packages\\kohakuterrarium\\studio\\gems\\creature',
      'KohakuTerrarium 自带的 Gem'
    ],
    ['/opt/kt/src/kohakuterrarium/studio/gems/creature/config.yaml', 'KohakuTerrarium 自带的 Gem'],
    ['/home/me/studio/gems/creature', '配置文件夹 creature']
  ])('%s', (ref, told) => {
    expect(ktPanelAgentFrom(ref, 'zh-CN')).toBe(told)
  })
})
