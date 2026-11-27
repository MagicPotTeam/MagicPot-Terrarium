import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildCanvasThreadStorageScope, getAgentSessionKey } from '@shared/agent'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { cliFromProfile } from '@shared/llm'
import { getConfig } from '../config/config'
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { seedLiveTeam } from '../tests/teamRosterFixture'
import { AgentTeamStore, closeAgentTeamStore, initializeAgentTeamStore } from './agentTeamStore'
import { AgentTeamMessageQueue, teamMessageStoreOpener } from './agentTeamMessageQueue'
import { LLMProxySvcImpl } from './svcLLMProxyImpl'
import { TeamMessageStore } from './teamMessageStore'

vi.unmock('node:fs')
const h = vi.hoisted(() => ({ data: '', fromId: vi.fn(), endCheck: vi.fn(), model: vi.fn() }))
vi.mock('electron', () => ({
  net: {},
  webContents: { fromId: h.fromId },
  BrowserWindow: {
    fromWebContents: (sender: unknown) => ({ isDestroyed: () => false, webContents: sender })
  }
}))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: () => ({ pathMap: { data: h.data } }) }))
vi.mock('../config/config', () => ({
  getConfig: vi.fn(),
  saveConfig: vi.fn(),
  onConfigCommitted: vi.fn()
}))
vi.mock(import('@shared/llm'), async (original) => ({
  ...(await original()),
  cliFromProfile: vi.fn()
}))
vi.mock('../mcp/runtime', () => ({ syncMcpClientManager: vi.fn() }))
vi.mock('../assistantRuntime/runtime', () => ({
  getAssistantRuntime: () => ({ listTools: () => [] })
}))
vi.mock('./teamEndStore', () => ({
  assertTeamRequestActive: h.endCheck,
  getTeamEndStore: () => ({ assertActive: vi.fn() })
}))

const routes = ['blue', 'green'].map((scopeId) => ({
  channel: 'canvas',
  scopeType: 'thread',
  scopeId,
  threadId: 'pane'
}))
let projectByWindow: number[]
const url = (pane: number) => `file:///fixture/index.html#/canvas?id=${routes[pane].scopeId}`
const invoke = (pane: number, method: string) => ({
  methodName: `svcLLMProxy.${method}`,
  senderId: pane + 1,
  frameUrl: url(projectByWindow[pane]),
  senderUrl: url(projectByWindow[pane]),
  isMainFrame: true
})
const team = (pane: number) => ({
  scope: buildCanvasThreadStorageScope(routes[pane].scopeId, 'pane'),
  thread: 'pane',
  lead: 'lead'
})
const scope = (pane: number) => ({
  route: routes[pane],
  storageScope: team(pane).scope,
  conversationId: 'lead'
})
const request = (pane: number, changes: Partial<LLMChatReq> = {}): LLMChatReq => ({
  route: routes[pane],
  conversationId: 'reader',
  teamMember: { ...team(pane), member: 'reader' },
  profileId: 'fixture',
  messages: [{ role: 'user', content: 'synthetic question' }],
  ...changes
})
let db: MagicAgentEventStore, roster: AgentTeamStore, service: LLMProxySvcImpl
const file = () => join(h.data, 'team-messages', 'messages.sqlite')
/** Persist before this service/boot: fresh-record ownership cannot mask a missing project check. */
function queued() {
  const opener = teamMessageStoreOpener(file(), 'previous-boot')
  try {
    return opener.open(true)!.append({
      source: { ...team(0), member: 'writer' },
      routeKey: getAgentSessionKey(routes[0]),
      kind: 'message',
      hop: 1,
      recipient: 'reader',
      text: 'synthetic delivery'
    }).intent.id
  } finally {
    opener.close()
  }
}
const list = (pane: number, storageScope = team(pane).scope) =>
  service.listAgentTeamMessages(
    { ...scope(pane), storageScope },
    invoke(pane, 'listAgentTeamMessages')
  )
const claim = (pane: number, id: string, storageScope = team(pane).scope) =>
  service.claimAgentTeamMessage(
    { ...scope(pane), storageScope, id },
    invoke(pane, 'claimAgentTeamMessage')
  )
const methods = ['chat', 'chatStream'] as const
type Method = (typeof methods)[number]
const run = (method: Method, req: LLMChatReq, pane: number, ipc = true) => {
  const invocation = ipc ? invoke(pane, method) : undefined
  return method === 'chat'
    ? service.chat(req, invocation)
    : service.chatStream(req, { onData: vi.fn() }, invocation)
}
beforeEach(() => {
  vi.clearAllMocks()
  h.data = mkdtempSync(join(realpathSync(tmpdir()), 'team-admission-'))
  projectByWindow = [0, 1]
  const senders = routes.map((route, i) => {
    const sender = Object.assign(new EventEmitter(), {
      id: i + 1,
      isDestroyed: () => false,
      getURL: () => url(projectByWindow[i])
    })
    registerMagicAgentTrustedRouteBinding(i + 1, route, {
      trustedUrl: url(i),
      trustedWebContents: sender
    })
    return sender
  })
  h.fromId.mockImplementation((id: number) => senders[id - 1])
  const config = structuredClone(DEFAULT_CONFIG)
  config.llm_config.api_profiles = [
    {
      id: 'fixture',
      model_name: 'fixture',
      base_url: 'https://example.invalid/v1',
      api_key: 'unused'
    }
  ]
  vi.mocked(getConfig).mockReturnValue(config)
  h.model.mockResolvedValue('synthetic answer')
  vi.mocked(cliFromProfile).mockReturnValue({ chat: h.model, supportsNativeTools: false } as never)
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw Error('Unexpected network')
    })
  )
  db = new MagicAgentEventStore(':memory:')
  roster = new AgentTeamStore(db)
  service = new LLMProxySvcImpl()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  ;(service as unknown as { teamMessageQueue: AgentTeamMessageQueue }).teamMessageQueue.dispose()
  closeAgentTeamStore()
  db.close()
  clearMagicAgentTrustedRouteBindingsForTest()
  rmSync(h.data, { recursive: true, force: true })
})

describe('team admission at the MAIN execution and delivery boundaries', () => {
  it('runs no member and consumes no delivery before, during, or after an unsuccessful restart sweep', async () => {
    seedLiveTeam(db, team(0), ['reader', 'writer'])
    const id = queued(),
      claimWrite = vi.spyOn(TeamMessageStore.prototype, 'claim'),
      start = vi.spyOn(TeamMessageStore.prototype, 'start')
    const denied = () =>
      Promise.all([
        ...methods.map((method) => expect(run(method, request(0), 0)).rejects.toThrow('not ready')),
        expect(list(0)).resolves.toEqual({ intents: [] }),
        expect(claim(0, id)).rejects.toThrow('not ready')
      ])
    await denied()
    let during: ReturnType<typeof denied> | undefined
    // Reenter the real synchronous sweep at its first write, while the old live row still exists.
    vi.spyOn(db, 'mutateResource').mockImplementationOnce(() => {
      during = denied()
      throw Error('synthetic write failure')
    })
    const closed = vi.spyOn(roster, 'close')
    expect(() => initializeAgentTeamStore(() => roster)).toThrow('restart update failed')
    expect(closed).toHaveBeenCalledOnce()
    expect(during).toBeDefined()
    await during
    await denied()
    expect(h.endCheck).not.toHaveBeenCalled()
    expect(cliFromProfile).not.toHaveBeenCalled()
    expect(h.model).not.toHaveBeenCalled()
    expect(claimWrite).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    // Non-team service remains usable: the test isn't passing just because all chat is broken.
    await expect(
      service.chat({ profileId: 'fixture', messages: request(0).messages })
    ).resolves.toMatchObject({ content: 'synthetic answer' })
    expect(h.model).toHaveBeenCalledOnce()
  })

  it('does not open the message file for an enqueue before recovery or outside its project', () => {
    const opener = teamMessageStoreOpener(file(), 'current-boot')
    const open = vi.spyOn(opener, 'open')
    const producer = new AgentTeamMessageQueue({ store: opener })
    const enqueue = (pane: number) =>
      producer.enqueue(
        { source: { ...team(0), member: 'writer' }, kind: 'channel', hop: 1, text: 'fixture' },
        {
          invocation: invoke(pane, 'chatStream'),
          route: routes[pane],
          lease: { assertLive: () => {} }
        }
      )
    try {
      expect(() => enqueue(0)).toThrow('not ready')
      initializeAgentTeamStore(() => roster)
      seedLiveTeam(db, team(0), ['writer'])
      expect(() => enqueue(1)).toThrow('access denied')
      expect(open).not.toHaveBeenCalled()
      expect(enqueue(0).requestId).toEqual(expect.any(String))
    } finally {
      producer.dispose()
    }
  })

  it('publishes only after recovery; a previously live member stays dormant, but an eligible member can run', async () => {
    seedLiveTeam(db, team(0), ['reader', 'writer'])
    initializeAgentTeamStore(() => roster)
    expect(roster.get(team(0))?.roster.members).toContainEqual(
      expect.objectContaining({ id: 'reader', state: 'stopped', heldBy: 'restart' })
    )
    for (const method of methods)
      await expect(run(method, request(0), 0)).rejects.toThrow('not live')
    expect(h.model).not.toHaveBeenCalled()
    seedLiveTeam(db, team(1), ['reader', 'writer'])
    for (const method of methods) await run(method, request(1), 1)
    expect(h.model).toHaveBeenCalledTimes(2)
  })

  it.each(methods)(
    '%s binds pane, project, conversation and roster before any effects or claim consumption',
    async (method) => {
      initializeAgentTeamStore(() => roster)
      for (const pane of [0, 1]) seedLiveTeam(db, team(pane), ['reader', 'writer'])
      const id = queued(),
        claimWrite = vi.spyOn(TeamMessageStore.prototype, 'claim'),
        start = vi.spyOn(TeamMessageStore.prototype, 'start')
      const read = vi.spyOn(roster, 'get')
      // Identical pane, lead and member in both live rosters. First use the other scope with one's own route,
      // then send the matching scope *and* route from the wrong document. Neither may read either roster.
      await expect(run(method, request(0, { route: routes[1] }), 1)).rejects.toThrow(
        'access denied'
      )
      await expect(run(method, request(0), 1)).rejects.toThrow('access denied')
      await expect(run(method, request(0, { conversationId: 'writer' }), 0)).rejects.toThrow(
        'access denied'
      )
      await expect(run(method, request(0), 0, false)).rejects.toThrow('access denied')
      await expect(list(1, team(0).scope)).rejects.toThrow('access denied')
      await expect(claim(1, id, team(0).scope)).rejects.toThrow('access denied')
      await expect(
        service.claimAgentTeamMessage({ ...scope(0), id }, invoke(1, 'claimAgentTeamMessage'))
      ).rejects.toThrow('access denied')
      await expect(
        service.listAgentTeamMessages(scope(0), invoke(1, 'listAgentTeamMessages'))
      ).rejects.toThrow('access denied')
      expect(read).not.toHaveBeenCalled()
      expect((await claim(1, id)).intent).toBeUndefined()
      expect((await list(1)).intents).toEqual([])
      expect(claimWrite).not.toHaveBeenCalled()
      expect(h.endCheck).not.toHaveBeenCalled()
      expect((await list(0)).intents.map((intent) => intent.id)).toEqual([id])
      const { intent } = await claim(0, id)
      expect(intent?.lease).toEqual(expect.any(String))
      expect((await claim(0, id)).intent).toBeUndefined()
      const delivery = {
        teamMessageHop: 1 as const,
        teamMessageDelivery: { id, lease: intent!.lease! }
      }
      await expect(run(method, request(0, { ...delivery, route: routes[1] }), 1)).rejects.toThrow(
        'no longer available'
      )
      await expect(run(method, request(1, delivery), 1)).rejects.toThrow('no longer available')
      // Same claiming webContents, same live lease and request, but now displaying the other project.
      // A lease/senderId comparison alone cannot distinguish these two calls.
      const navigateHolder = (project: number) => {
        projectByWindow[0] = project
        h.fromId(1).emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
      }
      navigateHolder(1)
      await expect(run(method, request(0, delivery), 0)).rejects.toThrow('no longer available')
      navigateHolder(0)
      expect(start).not.toHaveBeenCalled()
      expect(cliFromProfile).not.toHaveBeenCalled()
      expect(h.model).not.toHaveBeenCalled()
      await run(method, request(0, delivery), 0)
      expect(claimWrite).toHaveBeenCalledTimes(1)
      expect(start).toHaveBeenCalledExactlyOnceWith(id, 'reader')
      expect(h.model).toHaveBeenCalledOnce()
      expect(start.mock.invocationCallOrder[0]).toBeLessThan(h.model.mock.invocationCallOrder[0])
      await expect(
        run(method === 'chat' ? 'chatStream' : 'chat', request(0, delivery), 0)
      ).rejects.toThrow('no longer available')
      expect(h.model).toHaveBeenCalledOnce()
      expect((await list(0)).intents).toEqual([])
    }
  )
})
