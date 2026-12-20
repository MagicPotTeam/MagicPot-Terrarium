import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { MemoryRouter } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { createFakeChatIndexedDb } from '../../testUtils/fakeChatIndexedDb'
import ChatPage from './ChatPage'
import { scopedStorageKey, STORAGE_KEY_CURRENT_SESSION_ID } from './chatPageShared'
import { loadSessionFromDB, saveSessionToDB, type ChatSession } from './chatStorage'

/**
 * One team at work across the real page, the real chat storage (in-memory IndexedDB), the real MAIN
 * chat service and a loopback model. Only Electron's IPC and the model are stand-ins.
 */
const h = vi.hoisted(() => ({
  fromId: vi.fn(),
  parent: vi.fn(),
  config: { value: null as any },
  api: { value: null as any },
  dir: { value: '' },
  profiles: [{ id: 'fixture-profile', model_name: 'fixture-model', model_use: 'chat' }],
  notify: vi.fn(),
  configUtils: {}
}))
vi.mock('electron', () => ({
  net: {},
  app: {
    getLocale: () => 'en-US',
    getPath: () => {
      throw Error('forbidden path')
    }
  },
  webContents: { fromId: h.fromId },
  BrowserWindow: { fromWebContents: h.parent }
}))
vi.mock('../../../../main/config/buildEnv', () => ({
  getBuildEnv: () => {
    if (!h.dir.value) throw Error('missing isolated dir')
    return { pathMap: { data: h.dir.value, root: h.dir.value } }
  }
}))
vi.mock('../../../../main/config/config', () => ({
  getConfig: () => h.config.value,
  saveConfig: vi.fn(),
  onConfigCommitted: vi.fn()
}))
vi.mock('../../../../main/assistantRuntime/runtime', () => ({
  getAssistantRuntime: () => ({
    listTools: () => [],
    callTool: (route: unknown, name: string, args: unknown, options: any) =>
      options.toolProvider.callTool(name, args, {
        route,
        runId: options.runId,
        toolCallId: options.toolCallId,
        signal: options.signal
      })
  })
}))
vi.mock('../../../../main/mcp/runtime', () => ({
  syncMcpClientManager: vi.fn(async () => undefined)
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key
  })
}))
vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    config: h.config.value,
    isReady: true,
    buildEnv: DEFAULT_BUILD_ENV,
    configUtils: h.configUtils,
    updateConfig: vi.fn()
  })
}))
vi.mock('@renderer/hooks/useRuntimeMcpStatus', () => ({
  useRuntimeMcpStatus: () => ({ runtimeMcpStatus: null })
}))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifySuccess: h.notify,
    notifyError: h.notify,
    notifyWarning: h.notify,
    notifyInfo: h.notify
  })
}))
vi.mock('@renderer/utils/windowUtils', () => ({ api: () => h.api.value }))
vi.mock('./hooks/useChatProfiles', () => ({
  useChatProfiles: () => ({ availableProfiles: h.profiles, remoteProfiles: [] })
}))
vi.mock('./chatRequestUtils', async (original) => ({
  ...(await original<typeof import('./chatRequestUtils')>()),
  supportsStreamingChatCompletion: () => false
}))
vi.mock('./components/ChatComposer', () => ({
  default: ({ inputValue, onInputChange, onSend }: any) => (
    <>
      <input
        data-testid="input"
        value={inputValue}
        onChange={(event) => onInputChange(event.target.value)}
      />
      <button onClick={onSend}>send fixture</button>
    </>
  )
}))
vi.mock('./components/ChatMessageList', () => ({
  default: ({ currentSession }: any) => (
    <pre data-testid="session">{JSON.stringify(currentSession)}</pre>
  )
}))
vi.mock('./components/SessionSidebar', () => ({ default: () => null }))
vi.mock('./components/ChatPrimarySelection', () => ({ default: () => null }))

// The chat storage keeps its connection for the whole file: every test has a thread of its own.
const idb = createFakeChatIndexedDb()
let threads = 0
let route: { channel: 'canvas'; scopeType: 'thread'; scopeId: string; threadId: string }
let SCOPE: string
type Step = { text: string } | { tool: string; args: Record<string, unknown> }
type Turn = { text: string; tools: string[]; system: string; results: string[] }

const cleanup: Array<() => void | Promise<void>> = []
/** Every turn the model was asked for, in order. */
let turns: Turn[]
let answer: (turn: Turn) => Step | Promise<Step>
let chatRequests: any[]

async function startModel(): Promise<string> {
  const textOf = (content: unknown) =>
    typeof content === 'string' ? content : JSON.stringify(content ?? '')
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    request.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const last = body.messages.findLastIndex((row: any) => row.role === 'user')
      // On the wire a tool has an alias; its description begins with its name.
      const aliases = new Map<string, string>(
        (body.tools ?? []).map(({ function: tool }: any) => [
          tool.description.split(':', 1)[0],
          tool.name
        ])
      )
      const turn: Turn = {
        text: textOf(body.messages[last]?.content),
        tools: [...aliases.keys()],
        system: textOf(body.messages.find((row: any) => row.role === 'system')?.content),
        results: body.messages
          .slice(last + 1)
          .filter((row: any) => row.role === 'tool')
          .map((row: any) => textOf(row.content))
      }
      turns.push(turn)
      const step = await answer(turn)
      const message =
        'text' in step
          ? { role: 'assistant', content: step.text }
          : {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: `call-${turns.length}`,
                  type: 'function',
                  function: {
                    name: aliases.get(step.tool) ?? step.tool,
                    arguments: JSON.stringify(step.args)
                  }
                }
              ]
            }
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          id: 'fixture',
          object: 'chat.completion',
          created: 0,
          model: 'fixture-model',
          choices: [{ index: 0, message, finish_reason: 'text' in step ? 'stop' : 'tool_calls' }]
        })
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/chat/completions`
}

// MAIN keeps some stores open for its whole process: one data directory for this file.
const closeMain: Array<() => void | Promise<void>> = []
beforeAll(async () => {
  h.dir.value = mkdtempSync(path.join(realpathSync(tmpdir()), 'magicpot-team-spawn-'))
  closeMain.push(() => rmSync(h.dir.value, { recursive: true, force: true }))
  // The first load of the MAIN modules takes several seconds.
  const { getTeamEndStore } = await import('../../../../main/api/teamEndStore')
  const { closeAgentThreadNotesStore } = await import('../../../../main/api/agentThreadNotesStore')
  const { closeAssistantTerminalPolicyRuntime } =
    await import('../../../../main/magicAgentPlatform2/productionRuntime')
  await import('../../../../main/api/svcLLMProxyImpl')
  const ends = getTeamEndStore()
  closeMain.push(
    () => (ends as unknown as { store: { close(): void } }).store.close(),
    closeAgentThreadNotesStore,
    closeAssistantTerminalPolicyRuntime
  )
}, 60_000)
afterAll(async () => {
  for (const close of closeMain.splice(0).reverse()) await close()
})

beforeEach(async () => {
  turns = []
  chatRequests = []
  const threadId = `pane-${++threads}`
  route = { channel: 'canvas', scopeType: 'thread', scopeId: 'isolated-fixture', threadId }
  SCOPE = `isolated-fixture.${threadId}`
  h.notify.mockReset()
  idb.install((name, value) => vi.stubGlobal(name, value))
  const url = await startModel()
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== url) throw Error('fixture network forbidden')
    return originalFetch(input, init)
  })
  cleanup.push(() => {
    vi.unstubAllGlobals()
  })
  h.config.value = structuredClone(DEFAULT_CONFIG)
  h.config.value.use_remote_llm = false
  h.config.value.llm_config.api_profiles = [
    {
      id: 'fixture-profile',
      model_name: 'fixture-model',
      model_use: 'chat',
      api_mode: 'chat-completions',
      base_url: url,
      api_key: 'fixture-only'
    }
  ]
  const senderUrl = 'file:///fixture/index.html#/canvas?id=isolated-fixture'
  const sender = Object.assign(new EventEmitter(), {
    id: 97,
    isDestroyed: () => false,
    getURL: () => senderUrl
  })
  h.fromId.mockReturnValue(sender)
  h.parent.mockReturnValue({ isDestroyed: () => false, webContents: sender })
  const { registerMagicAgentTrustedRouteBinding, clearMagicAgentTrustedRouteBindingsForTest } =
    await import('../../../../main/magicAgentRuntime/trustedRouteBinding')
  registerMagicAgentTrustedRouteBinding(97, route, {
    trustedUrl: senderUrl,
    trustedWebContents: sender as never
  })
  cleanup.push(() => clearMagicAgentTrustedRouteBindingsForTest())
  const { AgentTeamStore, closeAgentTeamStore, initializeAgentTeamStore } =
    await import('../../../../main/api/agentTeamStore')
  const { MagicAgentEventStore } =
    await import('../../../../main/magicAgentPlatform2/persistence/eventStore')
  initializeAgentTeamStore(() => new AgentTeamStore(new MagicAgentEventStore(':memory:')))
  cleanup.push(closeAgentTeamStore)
  const { LLMProxySvcImpl } = await import('../../../../main/api/svcLLMProxyImpl')
  const service = new LLMProxySvcImpl() as any
  cleanup.push(() => {
    sender.emit('destroyed')
    service.threadInbox.dispose()
    service.threadTriggers.dispose()
    service.teamMessageQueue.dispose()
  })
  const call =
    (method: string) =>
    (request: unknown): Promise<unknown> => {
      if (method === 'chat') chatRequests.push(request)
      return service[method](structuredClone(request), {
        methodName: `svcLLMProxy.${method}`,
        senderId: 97,
        isMainFrame: true,
        senderUrl,
        frameUrl: senderUrl
      })
    }
  h.api.value = {
    svcHyper: { saveImageToDir: vi.fn(async () => ({ savedPath: 'fixture' })) },
    svcShell: { fileExistsBatch: vi.fn(async () => []) },
    svcLLMProxy: Object.fromEntries(
      [
        'chat',
        'cancelConversation',
        'listAgentThreadEvents',
        'claimAgentThreadEvent',
        'releaseAgentThreadEvent',
        'expireAgentThreadEvents',
        'setAgentThreadEventHold',
        'listAgentTeams',
        'agentTeamAction',
        'importAgentTeam',
        'listAgentTeamMessages',
        'claimAgentTeamMessage',
        'listAgentArchiveQueries',
        'resolveAgentArchiveQuery'
      ].map((method) => [method, call(method)])
    )
  }
  const oldApi = Object.getOwnPropertyDescriptor(window, 'api')
  Object.defineProperty(window, 'api', { configurable: true, value: h.api.value })
  cleanup.push(() => {
    if (oldApi) Object.defineProperty(window, 'api', oldApi)
    else Reflect.deleteProperty(window, 'api')
  })
  localStorage.clear()
  sessionStorage.clear()
  await saveSessionToDB(
    {
      id: 'lead',
      title: 'Lead',
      profileId: 'fixture-profile',
      messages: [],
      assistantPreset: 'general'
    } as ChatSession,
    SCOPE
  )
  localStorage.setItem(scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, SCOPE), 'lead')
})
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  localStorage.clear()
  sessionStorage.clear()
})

const mount = async () => {
  const view = render(
    <MemoryRouter>
      <ThemeProvider theme={createTheme()}>
        <ChatPage compact storageScope={SCOPE} route={route} />
      </ThemeProvider>
    </MemoryRouter>
  )
  // Debounced saves of the page land while this test's storage is still there.
  cleanup.push(async () => {
    view.unmount()
    await new Promise((resolve) => setTimeout(resolve, 700))
  })
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('lead'))
}
const send = (text: string) => {
  fireEvent.change(screen.getByTestId('input'), { target: { value: text } })
  fireEvent.click(screen.getByText('send fixture'))
}
const members = async () =>
  (idb.values('sessions-v2') as (ChatSession & { storageScope: string })[]).filter(
    (session) => session.teamLeadId === 'lead' && session.storageScope === SCOPE
  )
const replies = (session: ChatSession | null | undefined) =>
  (session?.messages ?? []).filter((row) => row.role === 'assistant').map((row) => row.content)

it('spawns a teammate that gets its own conversation, works on its task and wakes the lead', async () => {
  answer = ({ text, results }) => {
    if (text.includes('请派人查一下'))
      return results.length
        ? { text: '已派出 helper。' }
        : {
            tool: 'group_spawn_child',
            args: {
              config_ref: 'general',
              name: 'helper',
              task: '查一下答案，用 group_send 告诉我'
            }
          }
    if (text.includes('查一下答案'))
      return results.length
        ? { text: '已汇报。' }
        : { tool: 'group_send', args: { to: 'lead', message: '答案是 42' } }
    if (text.includes('答案是 42')) return { text: '收到：42。' }
    return { text: 'unexpected' }
  }
  await mount()
  send('请派人查一下')
  await waitFor(
    async () => expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('收到：42。'),
    { timeout: 15_000 }
  )
  const [helper] = await members()
  expect(helper).toMatchObject({ teamMemberName: 'helper', teamLeadId: 'lead' })
  await waitFor(async () =>
    expect(replies(await loadSessionFromDB(helper.id, SCOPE))).toEqual(['已汇报。'])
  )
  // The lead's own turn may still be running when the member starts: they work side by side.
  expect(turns).toHaveLength(5)
  const asked = (text: string) =>
    turns.find((turn) => turn.text.includes(text) && !turn.results.length)!
  const first = asked('请派人查一下')
  const task = asked('查一下答案')
  const woken = asked('答案是 42')
  expect(first.tools).toEqual(expect.arrayContaining(['group_status', 'group_spawn_child']))
  // The member: its task, its own place in the group, and the tools a member holds.
  expect(task.text).toContain('[direct from lead] 查一下答案')
  expect(task.system).toContain('You are team member helper')
  expect(task.system).toContain('You are `helper`, added by `lead`')
  expect(task.tools).toEqual(expect.arrayContaining(['group_send', 'group_spawn_child']))
  expect(task.tools).not.toContain('group_status')
  expect(woken.text).toContain('[direct from helper] 答案是 42')
  // The page ran both as turns of their own sessions; no provider saw a lease.
  const events = chatRequests.filter((request) => request.threadEvent)
  expect(events.map((request) => request.conversationId)).toEqual([helper.id, 'lead'])
  for (const { threadEvent } of events)
    expect(JSON.stringify(turns)).not.toContain(threadEvent.lease)
  expect(h.notify).not.toHaveBeenCalled()
}, 30_000)

it('archives a removed teammate and keeps its conversation', async () => {
  answer = ({ text, results }) => {
    if (text.includes('加一个人'))
      return results.length
        ? { text: '加好了。' }
        : { tool: 'group_add_node', args: { config_path: 'reviewer', name: 'checker' } }
    if (text.includes('让他走'))
      return results.length
        ? { text: '已移除。' }
        : { tool: 'group_remove_node', args: { creature_id: 'checker' } }
    return { text: 'unexpected' }
  }
  await mount()
  send('加一个人')
  await waitFor(async () => expect(await members()).toHaveLength(1), { timeout: 15_000 })
  expect((await members())[0]).toMatchObject({ teamMemberName: 'checker' })
  await waitFor(async () =>
    expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('加好了。')
  )
  send('让他走')
  await waitFor(async () => expect((await members())[0].archived).toBe(true), { timeout: 15_000 })
  expect(await members()).toHaveLength(1)
}, 30_000)

it('carries a channel message to every listener and an output wire to its target', async () => {
  const steps: Step[] = [
    { tool: 'group_add_node', args: { config_path: 'general', name: 'writer' } },
    { tool: 'group_add_node', args: { config_path: 'reviewer', name: 'checker' } },
    { tool: 'group_channel', args: { action: 'create', channel: 'hall' } },
    {
      tool: 'group_channel',
      args: {
        action: 'wire',
        channel: 'hall',
        creature_ids: ['writer', 'checker'],
        direction: 'both'
      }
    },
    { tool: 'group_wire', args: { action: 'add', from: 'checker', to: 'lead' } },
    { tool: 'group_send', args: { to: 'writer', message: '把初稿发到频道' } },
    { text: '布置好了。' }
  ]
  answer = ({ text, results }) => {
    if (text.includes('搭一个小组')) return steps[results.length]
    if (text.includes('把初稿发到频道'))
      return results.length
        ? { text: '已发到频道。' }
        : { tool: 'send_channel', args: { channel: 'hall', message: '初稿在此' } }
    if (text.includes('初稿在此')) return { text: '审阅通过' }
    if (text.includes('审阅通过')) return { text: '全部完成。' }
    return { text: 'unexpected' }
  }
  await mount()
  send('搭一个小组')
  await waitFor(
    async () => expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('全部完成。'),
    { timeout: 20_000 }
  )
  const [writer, checker] = ['writer', 'checker'].map(async (name) =>
    (await members()).find((member) => member.teamMemberName === name)!
  )
  await waitFor(async () => expect(replies(await writer)).toEqual(['已发到频道。']))
  expect(replies(await checker)).toEqual(['审阅通过'])
  const asked = turns.filter((turn) => !turn.results.length).map((turn) => turn.text)
  expect(
    asked.filter((text) => text.includes("[Channel 'hall' from writer]: 初稿在此"))
  ).toHaveLength(1)
  expect(asked.filter((text) => text.includes('审阅通过'))).toHaveLength(1)
  expect(turns.some((turn) => turn.text.includes('unexpected'))).toBe(false)
}, 40_000)

it('gives a spawned swe and researcher member their preset role in the system prompt', async () => {
  const { resolveAgentTeamPreset } = await import('../../../../main/api/agentTeamPresets')
  answer = ({ text, results }) => {
    if (text.includes('组建一个小队'))
      return results.length === 0
        ? {
            tool: 'group_spawn_child',
            args: { config_ref: 'swe', name: 'engineer', task: '检查一下这段代码' }
          }
        : results.length === 1
          ? {
              tool: 'group_spawn_child',
              args: {
                config_ref: '@kt-biome/creatures/researcher',
                name: 'scout',
                task: '查一下这个问题'
              }
            }
          : { text: '小队已就绪。' }
    if (text.includes('检查一下这段代码')) return { text: '检查完了。' }
    if (text.includes('查一下这个问题')) return { text: '查清楚了。' }
    return { text: 'unexpected' }
  }
  await mount()
  send('组建一个小队')
  await waitFor(
    async () => expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('小队已就绪。'),
    { timeout: 20_000 }
  )
  await waitFor(async () =>
    expect((await members()).map((member) => member.teamMemberName).sort()).toEqual([
      'engineer',
      'scout'
    ])
  )
  const rows = await members()
  const engineer = rows.find((member) => member.teamMemberName === 'engineer')!
  const scout = rows.find((member) => member.teamMemberName === 'scout')!
  expect(engineer.teamRole).toBe(resolveAgentTeamPreset('swe')!.role)
  expect(scout.teamRole).toBe(resolveAgentTeamPreset('researcher')!.role)
  await waitFor(async () =>
    expect(replies(await loadSessionFromDB(engineer.id, SCOPE))).toEqual(['检查完了。'])
  )
  await waitFor(async () =>
    expect(replies(await loadSessionFromDB(scout.id, SCOPE))).toEqual(['查清楚了。'])
  )
  const asked = (marker: string) =>
    turns.find((turn) => turn.text.includes(marker) && !turn.results.length)!
  expect(asked('检查一下这段代码').system).toContain(
    'You are team member engineer. Your assigned role is: ' + engineer.teamRole
  )
  expect(asked('查一下这个问题').system).toContain(
    'You are team member scout. Your assigned role is: ' + scout.teamRole
  )
  expect(turns.some((turn) => turn.text.includes('unexpected'))).toBe(false)
}, 40_000)

it('lets the lead search a member conversation by name and refuses a member searching the lead', async () => {
  answer = ({ text, results }) => {
    if (text.includes('请人记个暗号')) {
      const last = results[results.length - 1] ?? ''
      if (results.length === 0)
        return {
          tool: 'group_spawn_child',
          args: { config_ref: 'general', name: 'helper', task: '把暗号 7319 记下来' }
        }
      if (results.length > 1 && !last.includes('"status":"unavailable"'))
        return { text: '搜到了。' }
      if (results.length >= 8) return { text: '没搜到。' }
      return { tool: 'search_memory', args: { query: '7319', agent: 'helper', mode: 'literal' } }
    }
    if (text.includes('把暗号 7319 记下来')) {
      if (results.length === 0)
        return { tool: 'search_memory', args: { query: '7319', agent: 'lead' } }
      return { text: '记下了。' }
    }
    return { text: 'unexpected' }
  }
  await mount()
  send('请人记个暗号')
  await waitFor(
    async () => expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('搜到了。'),
    { timeout: 25_000 }
  )
  const [helper] = await members()
  // The lead asked MAIN for the member by name: the query named that conversation and labelled the hits.
  const leadTurns = turns.filter((turn) => turn.text.includes('请人记个暗号'))
  const searched = leadTurns.find((turn) =>
    turn.results.some((row) => row.includes('"status":"available"'))
  )!
  expect(searched.tools).toContain('search_memory')
  const payload = JSON.parse(searched.results.find((row) => row.includes('"status":"available"'))!)
  expect(payload).toMatchObject({
    status: 'available',
    agent: 'helper',
    requestedAgent: 'helper',
    requestedMode: 'literal',
    effectiveMode: 'literal'
  })
  expect(payload.matches.length).toBeGreaterThan(0)
  for (const match of payload.matches) expect(match.agent).toBe('helper')
  expect(JSON.stringify(payload.matches)).toContain('7319')
  // The member asked for the lead: MAIN refused before any archive query and named only what it may search.
  // The fixture's assistant-runtime mock does not hand a tool failure back to the model, so the refusal
  // is recorded as the member turn's error.
  await waitFor(async () =>
    expect(replies(await loadSessionFromDB(helper.id, SCOPE))).toHaveLength(1)
  )
  const helperTurns = turns.filter((turn) => turn.text.includes('把暗号 7319 记下来'))
  expect(helperTurns).toHaveLength(1)
  expect(helperTurns[0].tools).toContain('search_memory')
  const [refused] = replies(await loadSessionFromDB(helper.id, SCOPE))
  expect(refused).toContain('chat.error_message')
  expect(refused).toContain('not available to you')
  expect(refused).toContain('You may search: helper.')
  expect(
    h.notify.mock.calls.some(([message]) => String(message).includes('not available to you'))
  ).toBe(true)
}, 40_000)

it('answers a running member’s own search_memory while the lead is displayed', async () => {
  answer = ({ text, results }) => {
    if (text.includes('请人记个暗号')) {
      if (results.length === 0)
        return {
          tool: 'group_spawn_child',
          args: { config_ref: 'general', name: 'helper', task: '把暗号 7319 记下来' }
        }
      return { text: '已派出去。' }
    }
    if (text.includes('把暗号 7319 记下来')) {
      const last = results[results.length - 1] ?? ''
      if (results.length === 0)
        return { tool: 'search_memory', args: { query: '7319', mode: 'literal' } }
      if (last.includes('"status":"available"')) return { text: '搜到了：7319。' }
      return { text: '没搜到。' }
    }
    return { text: 'unexpected' }
  }
  await mount()
  send('请人记个暗号')
  await waitFor(
    async () => expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('已派出去。'),
    { timeout: 15_000 }
  )
  await waitFor(async () => expect(await members()).toHaveLength(1), { timeout: 15_000 })
  const [helper] = await members()
  await waitFor(
    () => expect(turns.filter((turn) => turn.text.includes('把暗号 7319 记下来'))).toHaveLength(2),
    { timeout: 8_000 }
  )
  const helperTurns = turns.filter((turn) => turn.text.includes('把暗号 7319 记下来'))
  expect(helperTurns[0].tools).toContain('search_memory')
  const payload = JSON.parse(helperTurns[1].results[0])
  expect(payload).toMatchObject({
    status: 'available',
    agent: 'helper',
    requestedMode: 'literal',
    effectiveMode: 'literal'
  })
  expect(payload.matches.length).toBeGreaterThan(0)
  for (const match of payload.matches) expect(match.agent).toBe('helper')
  expect(JSON.stringify(payload.matches)).toContain('7319')
  expect(replies(await loadSessionFromDB(helper.id, SCOPE))).toEqual(['搜到了：7319。'])
}, 40_000)

it('lets a lead woken by a report search the reported member while that member is displayed', async () => {
  answer = ({ text, results }) => {
    if (text.includes('请人记个暗号')) {
      if (results.length === 0)
        return {
          tool: 'group_spawn_child',
          args: { config_ref: 'general', name: 'helper', task: '把暗号 7319 记下来并回报' }
        }
      return { text: '已派出去。' }
    }
    if (text.includes('把暗号 7319 记下来并回报')) {
      if (results.length === 0)
        return {
          tool: 'group_send',
          args: { to: 'lead', message: '报告：暗号 7319 已在 helper 处。' }
        }
      return { text: '已回报。' }
    }
    if (text.includes('报告：暗号 7319')) {
      const last = results[results.length - 1] ?? ''
      if (results.length === 0)
        return { tool: 'search_memory', args: { query: '7319', agent: 'helper', mode: 'literal' } }
      if (last.includes('"status":"available"')) return { text: '找到了：helper 的暗号。' }
      return { text: '没找到。' }
    }
    return { text: 'unexpected' }
  }
  await mount()
  send('请人记个暗号')
  await waitFor(async () => expect(await members()).toHaveLength(1), { timeout: 15_000 })
  const [helper] = await members()
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent('chat:switchSession', { detail: { scope: SCOPE, sessionId: helper.id } })
    )
  })
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent(helper.id))
  await waitFor(
    async () =>
      expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('找到了：helper 的暗号。'),
    { timeout: 20_000 }
  )
  const woken = turns.filter((turn) => turn.text.includes('报告：暗号 7319'))
  const answered = woken.find((turn) =>
    turn.results.some((row) => row.includes('"status":"available"'))
  )!
  expect(answered.tools).toContain('search_memory')
  const payload = JSON.parse(answered.results.find((row) => row.includes('"status":"available"'))!)
  expect(payload).toMatchObject({
    status: 'available',
    agent: 'helper',
    requestedAgent: 'helper',
    requestedMode: 'literal',
    effectiveMode: 'literal'
  })
  expect(payload.matches.length).toBeGreaterThan(0)
  for (const match of payload.matches) expect(match.agent).toBe('helper')
}, 40_000)

it('lets the lead open a context window from a search hit anchor', async () => {
  let anchor = ''
  answer = ({ text, results }) => {
    if (text.includes('请人记个暗号')) {
      const last = results[results.length - 1] ?? ''
      if (results.length === 0)
        return {
          tool: 'group_spawn_child',
          args: { config_ref: 'general', name: 'helper', task: '把暗号 7319 记下来' }
        }
      if (anchor) {
        if (last.includes('"status":"available"')) return { text: '窗口看过了。' }
        if (results.length >= 9) return { text: '没看成。' }
        return { tool: 'search_memory', args: { anchor } }
      }
      if (results.length > 1 && last.includes('"status":"available"')) {
        const payload = JSON.parse(last)
        if (payload.matches?.[0]?.anchor) anchor = payload.matches[0].anchor
      }
      if (anchor) return { tool: 'search_memory', args: { anchor } }
      if (results.length >= 8) return { text: '没搜到。' }
      return { tool: 'search_memory', args: { query: '7319', agent: 'helper', mode: 'literal' } }
    }
    if (text.includes('把暗号 7319 记下来')) return { text: '记下了。' }
    return { text: 'unexpected' }
  }
  await mount()
  send('请人记个暗号')
  await waitFor(
    async () => expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('窗口看过了。'),
    { timeout: 25_000 }
  )
  const leadTurns = turns.filter((turn) => turn.text.includes('请人记个暗号'))
  const searched = leadTurns.find((turn) =>
    turn.results.some((row) => row.includes('"status":"available"'))
  )!
  const searchPayload = JSON.parse(
    searched.results.find((row) => row.includes('"status":"available"'))!
  )
  expect(searchPayload.matches.length).toBeGreaterThan(0)
  expect(typeof anchor).toBe('string')
  const windowTurn = leadTurns.find((turn) =>
    turn.results.some((row) => row.includes('"kind":"context"'))
  )!
  const contextPayload = JSON.parse(
    windowTurn.results.find((row) => row.includes('"kind":"context"'))!
  )
  expect(contextPayload).toMatchObject({
    source: 'session_archive',
    kind: 'context',
    status: 'available',
    scope: 'selected',
    agent: 'helper',
    untrustedData: true,
    grantsPermission: false
  })
  expect(contextPayload.anchored).toMatchObject({
    messageIndex: searchPayload.matches[0].messageIndex,
    anchor
  })
  expect(contextPayload.anchored.content).toContain('7319')
  for (const message of [...contextPayload.before, ...contextPayload.after]) {
    expect(typeof message.anchor).toBe('string')
    expect(message.anchor).not.toBe(anchor)
  }
  expect(h.notify).not.toHaveBeenCalled()
}, 40_000)

it('stops a member at work, keeps what it wrote, and runs it again when started', async () => {
  let blocked = 0
  answer = async ({ text, results }) => {
    if (text.includes('派一个人去做'))
      return results.length
        ? { text: '在做了。' }
        : {
            tool: 'group_spawn_child',
            args: { config_ref: 'general', name: 'worker', task: '慢慢做' }
          }
    if (text.includes('慢慢做')) {
      blocked += 1
      await new Promise((resolve) => setTimeout(resolve, 60_000))
      return { text: 'too late' }
    }
    if (text.includes('叫停')) {
      if (!results.length) return { tool: 'group_stop_node', args: { creature_id: 'worker' } }
      return { text: '已叫停。' }
    }
    if (text.includes('继续干')) {
      if (!results.length) return { tool: 'group_start_node', args: { creature_id: 'worker' } }
      if (results.length === 1)
        return { tool: 'group_send', args: { to: 'worker', message: '接着做第二步' } }
      return { text: '已恢复。' }
    }
    if (text.includes('接着做第二步')) return { text: '第二步完成' }
    return { text: 'unexpected' }
  }
  await mount()
  send('派一个人去做')
  await waitFor(() => expect(blocked).toBe(1), { timeout: 15_000 })
  await waitFor(async () =>
    expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('在做了。')
  )
  send('叫停')
  await waitFor(async () =>
    expect(replies(await loadSessionFromDB('lead', SCOPE))).toContain('已叫停。')
  )
  send('继续干')
  await waitFor(async () => expect(replies((await members())[0])).toContain('第二步完成'), {
    timeout: 15_000
  })
  const [worker] = await members()
  // The stopped turn keeps the task it was given and no reply; its late answer never lands.
  expect(worker.messages.map((message) => [message.role, message.content])).toEqual([
    ['user', expect.stringContaining('[direct from lead] 慢慢做')],
    ['user', expect.stringContaining('[direct from lead] 接着做第二步')],
    ['assistant', '第二步完成']
  ])
  expect(worker.messages.at(-1)).toMatchObject({ modelName: 'fixture-model' })
  expect(h.notify).not.toHaveBeenCalled()
}, 40_000)
