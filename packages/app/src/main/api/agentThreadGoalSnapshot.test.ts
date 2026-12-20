import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const h = vi.hoisted(() => ({
  fromId: vi.fn(),
  parent: vi.fn(),
  config: { use_remote_llm: false }
}))
vi.mock('electron', () => ({
  webContents: { fromId: h.fromId },
  BrowserWindow: { fromWebContents: h.parent }
}))
vi.mock('../config/config', () => ({ getConfig: () => h.config }))
import { AgentThreadGoalStore } from './agentThreadGoalStore'
import { AgentThreadGoals } from './agentThreadGoals'
import { agentGoalScopeRevision, setAgentGoalScope } from './agentThreadGoalScope'
import {
  agentThreadInteractions,
  type AgentThreadInteractionChannel
} from './agentThreadInteractions'
import { normalizeAgentGoalSpec } from './agentThreadGoalPolicy'
import { sideTestCodec, sideScope as scope } from './agentThreadSideTestUtils'
import type { AgentGoalMutationReq } from '@shared/api/agentThreadGoal'
import {
  registerMagicAgentTrustedRouteBinding,
  clearMagicAgentTrustedRouteBindingsForTest
} from '../magicAgentRuntime/trustedRouteBinding'
const url = 'file:///D:/app/index.html#/canvas?id=project'
const invoke = (name: string, senderId = 71) => ({
  methodName: `svcLLMProxy.${name}`,
  senderId,
  isMainFrame: true,
  frameUrl: url,
  senderUrl: url
})
let sender: EventEmitter, store: AgentThreadGoalStore, service: AgentThreadGoals
beforeEach(() => {
  vi.clearAllMocks()
  h.config.use_remote_llm = false
  sender = Object.assign(new EventEmitter(), {
    id: 71,
    isDestroyed: () => false,
    getURL: () => url
  })
  h.fromId.mockImplementation((id: number) => ((id as number) === 71 ? sender : undefined))
  h.parent.mockImplementation((wc: unknown) => ({ isDestroyed: () => false, webContents: wc }))
  registerMagicAgentTrustedRouteBinding(71, scope.route, {
    trustedUrl: url,
    trustedWebContents: sender as never
  })
  store = new AgentThreadGoalStore(sideTestCodec())
  service = new AgentThreadGoals(async () => store)
})
afterEach(() => {
  sender.emit('did-start-navigation')
  sender.emit('destroyed')
  store.close()
  clearMagicAgentTrustedRouteBindingsForTest()
  vi.restoreAllMocks()
})
const bind = (conversationId: string = scope.conversationId) =>
  setAgentGoalScope(
    { ...scope, conversationId, active: true, lifecycleRevision: 1 },
    invoke('setAgentGoalScope')
  ).documentToken!
const seedGoal = async (): Promise<void> => {
  const request: AgentGoalMutationReq = {
    ...scope,
    documentToken: bind(),
    action: 'create',
    goalId: randomUUID(),
    title: 'Ship it <script>not executed</script>',
    spec: normalizeAgentGoalSpec({ objective: 'PRIVATE_GOAL_DATA' }),
    expectedRevision: 0,
    operationId: randomUUID()
  }
  await service.mutate(request, invoke('mutateAgentGoal'))
}

describe('read-only thread goals snapshot', () => {
  it('authorizes the exact snapshot method, sender, frame and route and rejects extra keys', async () => {
    for (const invocation of [
      undefined,
      invoke('listAgentGoals'),
      invoke('mutateAgentGoal'),
      invoke('agentGoalScopeRevision'),
      { ...invoke('agentGoalSnapshot'), senderId: 72 },
      { ...invoke('agentGoalSnapshot'), isMainFrame: false },
      { ...invoke('agentGoalSnapshot'), frameUrl: 'file:///D:/app/index.html#/canvas?id=other' },
      { ...invoke('agentGoalSnapshot'), senderUrl: 'file:///D:/app/index.html#/canvas?id=other' }
    ])
      await expect(service.snapshot(scope, invocation)).rejects.toThrow()
    await expect(
      service.snapshot({ ...scope, conversationId: '../escape' }, invoke('agentGoalSnapshot'))
    ).rejects.toThrow()
    await expect(
      service.snapshot(
        { ...scope, route: { ...scope.route, threadId: 'bad/id' } },
        invoke('agentGoalSnapshot')
      )
    ).rejects.toThrow()
    await expect(
      service.snapshot(
        { ...scope, route: { ...scope.route, scopeId: 'elsewhere' } },
        invoke('agentGoalSnapshot')
      )
    ).rejects.toThrow()
    await expect(
      service.snapshot({ ...scope, documentToken: 'forged' } as never, invoke('agentGoalSnapshot'))
    ).rejects.toThrow('Invalid goal snapshot request.')
    await expect(
      service.snapshot(
        { ...scope, active: true, lifecycleRevision: 2 } as never,
        invoke('agentGoalSnapshot')
      )
    ).rejects.toThrow('Invalid goal snapshot request.')
    expect(store.read(scope).revision).toBe(0)
  })

  it('reads the stored list data raw with the revision unchanged and the panel binding untouched', async () => {
    await seedGoal()
    const listed = await service.list({ ...scope, documentToken: bind() }, invoke('listAgentGoals'))
    expect(listed).toMatchObject({
      revision: 1,
      goals: [{ title: 'Ship it <script>not executed</script>' }],
      untrustedData: true,
      grantsPermission: false
    })
    const before = {
      revision: store.read(scope).revision,
      scopeRevision: agentGoalScopeRevision(scope, invoke('agentGoalScopeRevision')).revision,
      token: bind()
    }
    const snapshot = await service.snapshot(scope, invoke('agentGoalSnapshot'))
    expect(snapshot).toEqual(listed)
    expect(JSON.stringify(snapshot)).toBe(JSON.stringify(listed))
    expect(snapshot).not.toHaveProperty('drive')
    expect(store.read(scope).revision).toBe(before.revision)
    expect(agentGoalScopeRevision(scope, invoke('agentGoalScopeRevision'))).toEqual({
      revision: before.scopeRevision
    })
    expect(
      setAgentGoalScope(
        { ...scope, active: true, lifecycleRevision: before.scopeRevision },
        invoke('setAgentGoalScope')
      ).documentToken
    ).toBe(before.token)
  })

  it('creates no binding for a fresh sender and leaves another conversation’s panel binding intact', async () => {
    const otherSender = Object.assign(new EventEmitter(), {
      id: 72,
      isDestroyed: () => false,
      getURL: () => url
    })
    h.fromId.mockImplementation((id: number) =>
      id === 71 ? sender : id === 72 ? otherSender : undefined
    )
    registerMagicAgentTrustedRouteBinding(72, scope.route, {
      trustedUrl: url,
      trustedWebContents: otherSender as never
    })
    expect(await service.snapshot(scope, invoke('agentGoalSnapshot', 72))).toMatchObject({
      revision: 0,
      goals: [],
      untrustedData: true,
      grantsPermission: false
    })
    expect(agentGoalScopeRevision(scope, invoke('agentGoalScopeRevision', 72))).toEqual({
      revision: 0
    })
    const token = bind('other')
    expect(await service.snapshot(scope, invoke('agentGoalSnapshot'))).toMatchObject({
      revision: 0,
      goals: []
    })
    expect(agentGoalScopeRevision(scope, invoke('agentGoalScopeRevision'))).toEqual({ revision: 1 })
    expect(
      setAgentGoalScope(
        { ...scope, conversationId: 'other', active: true, lifecycleRevision: 1 },
        invoke('setAgentGoalScope')
      ).documentToken
    ).toBe(token)
    otherSender.emit('destroyed')
  })

  it.each(['navigation', 'destruction'] as const)(
    'rejects a %s during the deferred store read and disposes its lease',
    async (end) => {
      await seedGoal()
      let release!: () => void
      const pendingService = new AgentThreadGoals(
        () =>
          new Promise((resolve) => {
            release = () => resolve(store)
          })
      )
      const pending = pendingService.snapshot(scope, invoke('agentGoalSnapshot'))
      if (end === 'navigation') sender.emit('did-start-navigation')
      else sender.emit('destroyed')
      release()
      await expect(pending).rejects.toThrow()
    }
  )

  it('rejects remote routing and disposes its scoped lease on success and on failure', async () => {
    await seedGoal()
    const channels: AgentThreadInteractionChannel[] = []
    const createScoped = agentThreadInteractions.createScoped.bind(agentThreadInteractions)
    vi.spyOn(agentThreadInteractions, 'createScoped').mockImplementation((input, invocation) => {
      const channel = createScoped(input, invocation)
      if (channel) channels.push(channel)
      return channel
    })
    await service.snapshot(scope, invoke('agentGoalSnapshot'))
    expect(channels).toHaveLength(1)
    expect(channels[0].signal.aborted).toBe(true)
    h.config.use_remote_llm = true
    await expect(service.snapshot(scope, invoke('agentGoalSnapshot'))).rejects.toThrow(
      'local desktop'
    )
    expect(channels).toHaveLength(2)
    expect(channels[1].signal.aborted).toBe(true)
    h.config.use_remote_llm = false
    const failing = new AgentThreadGoals(
      async () =>
        ({
          read: () => {
            throw new Error('read failed')
          }
        }) as unknown as AgentThreadGoalStore
    )
    await expect(failing.snapshot(scope, invoke('agentGoalSnapshot'))).rejects.toThrow(
      'read failed'
    )
    expect(channels).toHaveLength(3)
    expect(channels[2].signal.aborted).toBe(true)
  })
})
