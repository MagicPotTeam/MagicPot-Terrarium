import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

import { KtAgent, type KtAgentTurn } from './ktAgent'
import type { KtCanvasCall, KtCanvasServer } from './ktCanvasServer'
import { startKtCanvasServer } from './ktCanvasServer'
import {
  KtClient,
  type KtConfirmRequest,
  type KtConversation,
  type KtContentPart,
  type KtTurnEvent
} from './ktClient'
import { KtConversations, type KtConversationPlan } from './ktConversations'
import { KtModelProfiles } from './ktModelProfiles'
import { startKtModelRelay, type KtModelRelay, type KtModelRoute } from './ktModelRelay'
import type { KtRunning } from './ktRuntime'
import { startOnGoodPort } from './ktTestPorts'

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

type RunTurnOptions = {
  conversation: KtConversation
  content: KtContentPart[]
  signal: AbortSignal
  onEvent: (event: KtTurnEvent) => void
  confirm: (request: KtConfirmRequest, signal: AbortSignal) => Promise<boolean>
  onAccepted?(): void
}

type ClientBehavior = {
  create?: (options: { configPath: string; workDir: string }) => Promise<KtConversation>
  resume?: (creatureId: string) => Promise<KtConversation>
  setModel?: (conversation: KtConversation, selector: string) => Promise<void>
  runTurn?: (options: RunTurnOptions) => Promise<'completed' | 'cancelled'>
}

function deferred<T>(): Deferred<T> {
  let resolveFn: ((value: T) => void) | null = null
  let rejectFn: ((error: unknown) => void) | null = null
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve
    rejectFn = reject
  })
  return {
    promise,
    resolve: (value) => {
      if (resolveFn !== null) resolveFn(value)
    },
    reject: (error) => {
      if (rejectFn !== null) rejectFn(error)
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

class FakeClient extends KtClient {
  behavior: ClientBehavior = {}
  private created = 0

  constructor(
    private readonly label: string,
    private readonly log: string[]
  ) {
    super({ baseUrl: 'http://127.0.0.1:1', hostToken: 'fake-host-token' })
  }

  override create(options: { configPath: string; workDir: string }): Promise<KtConversation> {
    this.log.push(`client:${this.label}:create`)
    if (this.behavior.create !== undefined) return this.behavior.create(options)
    this.created += 1
    return Promise.resolve({
      sessionId: `session-${this.label}-${this.created}`,
      creatureId: `creature-${this.created}`
    })
  }

  override resume(creatureId: string): Promise<KtConversation> {
    this.log.push(`client:${this.label}:resume:${creatureId}`)
    if (this.behavior.resume !== undefined) return this.behavior.resume(creatureId)
    return Promise.resolve({ sessionId: `session-${this.label}`, creatureId })
  }

  override setModel(conversation: KtConversation, selector: string): Promise<void> {
    this.log.push(`client:${this.label}:setModel:${conversation.creatureId}:${selector}`)
    if (this.behavior.setModel !== undefined) {
      return this.behavior.setModel(conversation, selector)
    }
    return Promise.resolve()
  }

  override runTurn(options: RunTurnOptions): Promise<'completed' | 'cancelled'> {
    this.log.push(`client:${this.label}:runTurn:${options.conversation.creatureId}`)
    if (this.behavior.runTurn !== undefined) return this.behavior.runTurn(options)
    this.log.push(`client:${this.label}:accepted:${options.conversation.creatureId}`)
    if (options.onAccepted !== undefined) options.onAccepted()
    return Promise.resolve('completed')
  }
}

class FakeRuntime {
  generation = 1
  currentClient: FakeClient
  ensureImpl: (() => Promise<KtRunning>) | null = null
  closeImpl: (() => Promise<void>) | null = null
  ensureCalls = 0
  closeCalls = 0
  /** What the two looks after the agent's folder answer; written to the log only when asked for. */
  restoreImpl: () => Promise<void> = async () => undefined
  troubleImpl: () => Promise<string | null> = async () => null
  logCreature = false
  readonly relay: KtModelRelay
  readonly canvas: KtCanvasServer
  private readonly log: string[]
  private readonly creaturePath: string

  constructor(
    log: string[],
    realRelay: KtModelRelay,
    realCanvas: KtCanvasServer,
    creaturePath: string
  ) {
    this.log = log
    this.creaturePath = creaturePath
    this.relay = {
      url: realRelay.url,
      setRoute: (conversationId, route) => {
        this.log.push(`relay:setRoute:${conversationId}:${route === null ? 'null' : route.model}`)
        realRelay.setRoute(conversationId, route)
      },
      close: () => realRelay.close()
    }
    this.canvas = {
      url: realCanvas.url,
      openTurn: (conversationId, callTool) => {
        this.log.push(`canvas:openTurn:${conversationId}`)
        const end = realCanvas.openTurn(conversationId, callTool)
        let ended = false
        return () => {
          if (!ended) {
            ended = true
            this.log.push(`canvas:endTurn:${conversationId}`)
          }
          end()
        }
      },
      cancelCall: (conversationId, job) => realCanvas.cancelCall(conversationId, job),
      close: () => realCanvas.close()
    }
    this.currentClient = new FakeClient('g1', log)
  }

  setGeneration(generation: number): void {
    this.generation = generation
    this.currentClient = new FakeClient(`g${generation}`, this.log)
  }

  running(): KtRunning {
    return Object.freeze({
      generation: this.generation,
      creaturePath: this.creaturePath,
      client: this.currentClient,
      relay: this.relay,
      canvas: this.canvas,
      ownLibraries: false,
      turnEvents: true,
      spawnJoins: true,
      mergeByCreature: true,
      sourceVersion: '2.2.7',
      restoreCreature: () => {
        if (this.logCreature) this.log.push('runtime:restoreCreature')
        return this.restoreImpl()
      },
      creatureTrouble: () => {
        if (this.logCreature) this.log.push('runtime:creatureTrouble')
        return this.troubleImpl()
      }
    })
  }

  ensure(): Promise<KtRunning> {
    this.ensureCalls += 1
    this.log.push('runtime:ensure')
    if (this.ensureImpl !== null) return this.ensureImpl()
    return Promise.resolve(this.running())
  }

  close(): Promise<void> {
    this.closeCalls += 1
    this.log.push('runtime:close')
    if (this.closeImpl !== null) return this.closeImpl()
    return Promise.resolve()
  }
}

type Harness = {
  root: string
  userDataDir: string
  log: string[]
  runtime: FakeRuntime
  agent: KtAgent
  relay: KtModelRelay
  canvas: KtCanvasServer
  relayToken: string
  canvasToken: string
  ticketKey: string
}

type TurnOptions = {
  conversationId?: string
  userKeys?: readonly (string | null)[]
  contextTokens?: number
  missedSeen?: number[]
  callTool?: KtCanvasCall
  model?: KtModelRoute
  prepareError?: { value: unknown }
}

const tempRoots: string[] = []
const realRelays: KtModelRelay[] = []
const realCanvases: KtCanvasServer[] = []

function installOrderSpies(log: string[]): void {
  const originalPlan = KtConversations.prototype.plan
  const originalDelivered = KtConversations.prototype.delivered
  const originalProfileSet = KtModelProfiles.prototype.set
  vi.spyOn(KtConversations.prototype, 'plan').mockImplementation(function (
    this: KtConversations,
    conversationId: string,
    userKeys: readonly (string | null)[]
  ): Promise<KtConversationPlan> {
    log.push(`conversations:plan:${conversationId}`)
    return originalPlan.call(this, conversationId, userKeys)
  })
  vi.spyOn(KtConversations.prototype, 'delivered').mockImplementation(function (
    this: KtConversations,
    conversationId: string,
    creatureId: string,
    userKeys: readonly (string | null)[]
  ): Promise<void> {
    log.push(`conversations:delivered:${creatureId}`)
    return originalDelivered.call(this, conversationId, creatureId, userKeys)
  })
  vi.spyOn(KtModelProfiles.prototype, 'set').mockImplementation(function (
    this: KtModelProfiles,
    creatureId: string,
    contextTokens: number
  ): Promise<void> {
    log.push(`profiles:set:${creatureId}:${String(contextTokens)}`)
    return originalProfileSet.call(this, creatureId, contextTokens)
  })
}

const defaultFetch: typeof fetch = async () =>
  new Response(JSON.stringify({ id: 'ok', choices: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })

async function createHarness(
  options: {
    stopGraceMs?: number
    fetchImpl?: typeof fetch
  } = {}
): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-agent-test-'))
  tempRoots.push(root)
  const log: string[] = []
  installOrderSpies(log)
  const relayToken = 'model-token-agent-test'
  const canvasToken = 'canvas-token-agent-test'
  const ticketKey = 'ticket-key-agent-test'
  const relay = await startOnGoodPort(
    () =>
      startKtModelRelay({
        token: relayToken,
        fetch: options.fetchImpl ?? defaultFetch
      }),
    (value) => Number(new URL(value.url).port),
    (value) => value.close()
  )
  realRelays.push(relay)
  const canvas = await startOnGoodPort(
    () =>
      startKtCanvasServer({
        token: canvasToken,
        ticketKey,
        tools: [{ name: 'canvas.status', description: 'status', inputSchema: { type: 'object' } }]
      }),
    (value) => Number(new URL(value.url).port),
    (value) => value.close()
  )
  realCanvases.push(canvas)
  const userDataDir = path.join(root, 'user-data')
  const runtime = new FakeRuntime(log, relay, canvas, path.join(root, 'creature'))
  const agent = new KtAgent({
    userDataDir,
    runtime,
    stopGraceMs: options.stopGraceMs ?? 40
  })
  return {
    root,
    userDataDir,
    log,
    runtime,
    agent,
    relay,
    canvas,
    relayToken,
    canvasToken,
    ticketKey
  }
}

function makeTurn(
  harness: Harness,
  controller: AbortController,
  options: TurnOptions = {}
): KtAgentTurn {
  return {
    conversationId: options.conversationId ?? 'conversation-1',
    workDir: path.join(harness.root, 'work'),
    userKeys: options.userKeys ?? ['u1'],
    prepare: (missed) => {
      if (options.missedSeen !== undefined) options.missedSeen.push(missed)
      harness.log.push(`prepare:${String(missed)}`)
      if (options.prepareError !== undefined) throw options.prepareError.value
      return {
        content: [{ type: 'text', text: `missed=${String(missed)}` }],
        model: options.model ?? {
          endpoint: 'http://127.0.0.1:1/v1/chat/completions',
          apiKey: 'upstream-key',
          model: 'upstream-model'
        },
        contextTokens: options.contextTokens ?? 128000
      }
    },
    signal: controller.signal,
    callTool: options.callTool ?? (async () => 'ok'),
    confirm: async () => false,
    onEvent: () => undefined
  }
}

const conversationsPath = (userDataDir: string): string =>
  path.join(userDataDir, 'kt', 'conversations.json')

async function readConversationRecord(
  userDataDir: string,
  conversationId: string
): Promise<{ creatureId: string; sent: string[] }> {
  const raw = await fs.readFile(conversationsPath(userDataDir), 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) throw new Error('conversations file is not an object')
  const record = parsed[conversationId]
  if (!isRecord(record)) throw new Error('missing conversation record')
  const creatureId = record.creatureId
  const sent = record.sent
  if (typeof creatureId !== 'string' || creatureId.length === 0) {
    throw new Error('invalid creatureId in conversations file')
  }
  if (!Array.isArray(sent) || !sent.every((item) => typeof item === 'string')) {
    throw new Error('invalid sent in conversations file')
  }
  return { creatureId, sent }
}

async function modelRequestStatus(harness: Harness, creatureId: string): Promise<number> {
  const response = await fetch(`${harness.relay.url}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${harness.relayToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify({
      model: creatureId,
      messages: [{ role: 'user', content: 'ping' }]
    })
  })
  await response.text()
  return response.status
}

async function failureOf(action: Promise<unknown>): Promise<unknown> {
  try {
    await action
  } catch (error) {
    return error
  }
  throw new Error('expected operation to fail')
}

async function seedDelivered(
  harness: Harness,
  conversationId: string,
  creatureId: string,
  keys: readonly string[]
): Promise<void> {
  const conversations = new KtConversations(harness.userDataDir)
  await conversations.delivered(conversationId, creatureId, keys)
  harness.log.length = 0
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const relay of realRelays.splice(0)) {
    try {
      await relay.close()
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const canvas of realCanvases.splice(0)) {
    try {
      await canvas.close()
    } catch {
      // Best-effort cleanup.
    }
  }
  for (const root of tempRoots.splice(0)) {
    try {
      await fs.rm(root, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup.
    }
  }
})

describe('KtAgent', () => {
  it('creates a conversation in the complete specified order', async () => {
    const harness = await createHarness()
    const missedSeen: number[] = []
    const result = await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), { userKeys: ['u1'], missedSeen })
    )
    expect(result).toBe('completed')
    expect(missedSeen).toEqual([0])
    expect(harness.log).toEqual([
      'conversations:plan:conversation-1',
      'prepare:0',
      'runtime:ensure',
      'client:g1:create',
      'profiles:set:creature-1:128000',
      'client:g1:setModel:creature-1:magicpot/creature-1',
      'relay:setRoute:creature-1:upstream-model',
      'canvas:openTurn:creature-1',
      'client:g1:runTurn:creature-1',
      'client:g1:accepted:creature-1',
      'conversations:delivered:creature-1',
      'canvas:endTurn:creature-1'
    ])
    expect(await readConversationRecord(harness.userDataDir, 'conversation-1')).toMatchObject({
      creatureId: 'creature-1'
    })
  })

  it('continues an already opened conversation without re-registering or resuming', async () => {
    const harness = await createHarness()
    await harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1'] }))
    harness.log.length = 0

    const missedSeen: number[] = []
    const result = await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2'], missedSeen })
    )
    expect(result).toBe('completed')
    expect(missedSeen).toEqual([0])
    expect(harness.log).toEqual([
      'conversations:plan:conversation-1',
      'prepare:0',
      'runtime:ensure',
      'relay:setRoute:creature-1:upstream-model',
      'canvas:openTurn:creature-1',
      'client:g1:runTurn:creature-1',
      'client:g1:accepted:creature-1',
      'conversations:delivered:creature-1',
      'canvas:endTurn:creature-1'
    ])
  })

  it('re-registers and re-sets the model when the context length changes on an opened conversation', async () => {
    const harness = await createHarness()
    await harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1'] }))
    harness.log.length = 0

    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2'],
        contextTokens: 64000
      })
    )
    expect(harness.log).toEqual([
      'conversations:plan:conversation-1',
      'prepare:0',
      'runtime:ensure',
      'profiles:set:creature-1:64000',
      'client:g1:setModel:creature-1:magicpot/creature-1',
      'relay:setRoute:creature-1:upstream-model',
      'canvas:openTurn:creature-1',
      'client:g1:runTurn:creature-1',
      'client:g1:accepted:creature-1',
      'conversations:delivered:creature-1',
      'canvas:endTurn:creature-1'
    ])
  })

  it('resumes and re-registers before resume after a KT generation change', async () => {
    const harness = await createHarness()
    await harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1'] }))
    harness.runtime.setGeneration(2)
    harness.log.length = 0

    const missedSeen: number[] = []
    const result = await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2'],
        missedSeen
      })
    )
    expect(result).toBe('completed')
    expect(missedSeen).toEqual([0])
    expect(harness.log).toEqual([
      'conversations:plan:conversation-1',
      'prepare:0',
      'runtime:ensure',
      'profiles:set:creature-1:128000',
      'client:g2:resume:creature-1',
      'client:g2:setModel:creature-1:magicpot/creature-1',
      'relay:setRoute:creature-1:upstream-model',
      'canvas:openTurn:creature-1',
      'client:g2:runTurn:creature-1',
      'client:g2:accepted:creature-1',
      'conversations:delivered:creature-1',
      'canvas:endTurn:creature-1'
    ])
  })

  it('propagates resume failure unchanged and never creates a replacement conversation', async () => {
    const harness = await createHarness()
    await seedDelivered(harness, 'conversation-resume', 'creature-old', ['u1'])
    const resumeError = new Error('resume failed exactly')
    harness.runtime.currentClient.behavior.resume = () => Promise.reject(resumeError)

    const error = await failureOf(
      harness.agent.runTurn(
        makeTurn(harness, new AbortController(), {
          conversationId: 'conversation-resume',
          userKeys: ['u1', 'u2']
        })
      )
    )
    expect(error).toBe(resumeError)
    expect(harness.log).toEqual([
      'conversations:plan:conversation-resume',
      'prepare:0',
      'runtime:ensure',
      'profiles:set:creature-old:128000',
      'client:g1:resume:creature-old'
    ])
    expect(await readConversationRecord(harness.userDataDir, 'conversation-resume')).toMatchObject({
      creatureId: 'creature-old'
    })
  })

  it('propagates prepare errors unchanged before ensure and next turn carries the undelivered message', async () => {
    const harness = await createHarness()
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const prepareError = new Error('prepare failed exactly')
    const firstMissed: number[] = []
    const error = await failureOf(
      harness.agent.runTurn(
        makeTurn(harness, new AbortController(), {
          userKeys: ['u1', 'u2'],
          missedSeen: firstMissed,
          prepareError: { value: prepareError }
        })
      )
    )
    expect(error).toBe(prepareError)
    expect(firstMissed).toEqual([0])
    expect(harness.log).toEqual(['conversations:plan:conversation-1', 'prepare:0'])

    const secondMissed: number[] = []
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2', 'u3'],
        missedSeen: secondMissed
      })
    )
    expect(secondMissed).toEqual([1])
    expect(harness.log).toContain('client:g1:resume:creature-1')
  })

  it('propagates ensure failures unchanged and next turn carries the undelivered message', async () => {
    const harness = await createHarness()
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const ensureError = new Error('ensure failed exactly')
    harness.runtime.ensureImpl = () => {
      harness.runtime.ensureImpl = null
      return Promise.reject(ensureError)
    }
    const firstMissed: number[] = []
    const error = await failureOf(
      harness.agent.runTurn(
        makeTurn(harness, new AbortController(), {
          userKeys: ['u1', 'u2'],
          missedSeen: firstMissed
        })
      )
    )
    expect(error).toBe(ensureError)
    expect(firstMissed).toEqual([0])

    const secondMissed: number[] = []
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2', 'u3'],
        missedSeen: secondMissed
      })
    )
    expect(secondMissed).toEqual([1])
    expect(harness.log).toContain('client:g1:resume:creature-1')
  })

  it('returns cancelled immediately when stopped during ensure and next turn waits that step', async () => {
    const harness = await createHarness()
    const ensureGate = deferred<KtRunning>()
    const ensureStarted = deferred<void>()
    harness.runtime.ensureImpl = () => {
      ensureStarted.resolve(undefined)
      return ensureGate.promise
    }
    const firstMissed: number[] = []
    const firstController = new AbortController()
    const first = harness.agent.runTurn(
      makeTurn(harness, firstController, { userKeys: ['u1'], missedSeen: firstMissed })
    )
    await ensureStarted.promise
    firstController.abort()
    await expect(first).resolves.toBe('cancelled')
    expect(firstMissed).toEqual([0])
    expect(harness.log).toEqual([
      'conversations:plan:conversation-1',
      'prepare:0',
      'runtime:ensure'
    ])

    harness.runtime.ensureImpl = null
    const secondMissed: number[] = []
    const second = harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2'],
        missedSeen: secondMissed
      })
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(
      harness.log.filter((entry) => entry === 'conversations:plan:conversation-1')
    ).toHaveLength(1)
    ensureGate.reject(new Error('late ensure failure'))
    await expect(second).resolves.toBe('completed')
    expect(secondMissed).toEqual([1])
    expect(harness.log.filter((entry) => entry === 'client:g1:create')).toHaveLength(1)
  })

  it('stops after create while setModel is pending and next turn waits that step before creating again', async () => {
    const harness = await createHarness()
    const setModelStarted = deferred<void>()
    const setModelGate = deferred<void>()
    harness.runtime.currentClient.behavior.setModel = () => {
      setModelStarted.resolve(undefined)
      return setModelGate.promise
    }
    const firstMissed: number[] = []
    const firstController = new AbortController()
    const first = harness.agent.runTurn(
      makeTurn(harness, firstController, { userKeys: ['u1'], missedSeen: firstMissed })
    )
    await setModelStarted.promise
    firstController.abort()
    await expect(first).resolves.toBe('cancelled')
    expect(firstMissed).toEqual([0])
    expect(harness.log).not.toContain('relay:setRoute:creature-1:upstream-model')
    expect(harness.log).not.toContain('canvas:openTurn:creature-1')
    expect(harness.log).not.toContain('client:g1:runTurn:creature-1')
    expect(harness.log).not.toContain('conversations:delivered:creature-1')

    harness.runtime.currentClient.behavior.setModel = undefined
    const secondMissed: number[] = []
    const second = harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2'],
        missedSeen: secondMissed
      })
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(
      harness.log.filter((entry) => entry === 'conversations:plan:conversation-1')
    ).toHaveLength(1)
    harness.log.push('release-old-setModel')
    setModelGate.resolve(undefined)
    await expect(second).resolves.toBe('completed')
    expect(secondMissed).toEqual([1])
    expect(harness.log.filter((entry) => entry === 'client:g1:create')).toHaveLength(2)
    const releaseIndex = harness.log.indexOf('release-old-setModel')
    const secondPlanIndex = harness.log.lastIndexOf('conversations:plan:conversation-1')
    expect(secondPlanIndex).toBeGreaterThan(releaseIndex)
  })

  it('stops during resume and next turn waits so two resumes never overlap', async () => {
    const harness = await createHarness()
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const resumeStarted = deferred<void>()
    const resumeGate = deferred<KtConversation>()
    harness.runtime.currentClient.behavior.resume = () => {
      resumeStarted.resolve(undefined)
      return resumeGate.promise
    }
    const firstMissed: number[] = []
    const firstController = new AbortController()
    const first = harness.agent.runTurn(
      makeTurn(harness, firstController, {
        userKeys: ['u1', 'u2'],
        missedSeen: firstMissed
      })
    )
    await resumeStarted.promise
    firstController.abort()
    await expect(first).resolves.toBe('cancelled')
    expect(firstMissed).toEqual([0])

    harness.runtime.currentClient.behavior.resume = undefined
    const secondMissed: number[] = []
    const second = harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2', 'u3'],
        missedSeen: secondMissed
      })
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(
      harness.log.filter((entry) => entry === 'conversations:plan:conversation-1')
    ).toHaveLength(1)
    expect(harness.log.filter((entry) => entry === 'client:g1:resume:creature-1')).toHaveLength(1)
    harness.log.push('release-old-resume')
    resumeGate.resolve({ sessionId: 'session-g1', creatureId: 'creature-1' })
    await expect(second).resolves.toBe('completed')
    expect(secondMissed).toEqual([1])
    const resumes = harness.log.filter((entry) => entry === 'client:g1:resume:creature-1')
    expect(resumes).toHaveLength(2)
    const releaseIndex = harness.log.indexOf('release-old-resume')
    const secondPlanIndex = harness.log.lastIndexOf('conversations:plan:conversation-1')
    expect(secondPlanIndex).toBeGreaterThan(releaseIndex)
  })

  it('keeps pending cleanup when a waiting next turn is stopped, and a third turn still waits', async () => {
    const harness = await createHarness({ stopGraceMs: 10 })
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const oldRun = deferred<'completed' | 'cancelled'>()
    const runEntered = deferred<void>()
    harness.runtime.currentClient.behavior.runTurn = () => {
      runEntered.resolve(undefined)
      return oldRun.promise
    }
    const firstController = new AbortController()
    const first = harness.agent.runTurn(
      makeTurn(harness, firstController, { userKeys: ['u1', 'u2'] })
    )
    await runEntered.promise
    firstController.abort()
    await expect(first).resolves.toBe('cancelled')

    const secondController = new AbortController()
    const second = harness.agent.runTurn(
      makeTurn(harness, secondController, { userKeys: ['u1', 'u2', 'u3'] })
    )
    const thirdError = await failureOf(
      harness.agent.runTurn(
        makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2', 'u3', 'u4'] })
      )
    )
    expect(thirdError instanceof Error ? thirdError.message : '').toBe(
      'This conversation is already running.'
    )
    secondController.abort()
    await expect(second).resolves.toBe('cancelled')
    expect(
      harness.log.filter((entry) => entry === 'conversations:plan:conversation-1')
    ).toHaveLength(1)

    harness.runtime.currentClient.behavior.runTurn = undefined
    const thirdMissed: number[] = []
    const third = harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2', 'u3', 'u4'],
        missedSeen: thirdMissed
      })
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(
      harness.log.filter((entry) => entry === 'conversations:plan:conversation-1')
    ).toHaveLength(1)
    harness.log.push('release-old-run')
    oldRun.resolve('cancelled')
    await expect(third).resolves.toBe('completed')
    expect(thirdMissed).toEqual([2])
    const releaseIndex = harness.log.indexOf('release-old-run')
    const thirdPlanIndex = harness.log.lastIndexOf('conversations:plan:conversation-1')
    expect(thirdPlanIndex).toBeGreaterThan(releaseIndex)
  })

  it('aborts the canvas call signal synchronously when stopped while waiting for confirmation', async () => {
    const harness = await createHarness()
    const callStarted = deferred<void>()
    const callAborted = deferred<void>()
    const callSignal: { value: AbortSignal | null } = { value: null }
    const callTool: KtCanvasCall = async (_name, _args, signal) => {
      callSignal.value = signal
      signal.addEventListener('abort', () => callAborted.resolve(undefined), { once: true })
      callStarted.resolve(undefined)
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return 'stopped'
    }
    const runEntered = deferred<void>()
    harness.runtime.currentClient.behavior.runTurn = (options) => {
      runEntered.resolve(undefined)
      return new Promise<'completed' | 'cancelled'>((resolve) => {
        options.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
      })
    }
    const controller = new AbortController()
    const turnPromise = harness.agent.runTurn(
      makeTurn(harness, controller, { callTool, userKeys: ['u1'] })
    )
    await runEntered.promise
    const mcpClient = new Client({ name: 'kt-agent-test', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(harness.canvas.url), {
      requestInit: { headers: { Authorization: `Bearer ${harness.canvasToken}` } }
    })
    await mcpClient.connect(transport)
    const body = JSON.stringify({
      conversation: 'creature-1',
      tool: 'canvas.status',
      args: {},
      nonce: randomUUID().replace(/-/g, '')
    })
    const mac = createHmac('sha256', harness.ticketKey).update(body, 'utf8').digest('hex')
    const callPromise = mcpClient.callTool({
      name: 'canvas.status',
      arguments: { body, mac }
    })
    await callStarted.promise
    controller.abort()
    const captured = callSignal.value
    expect(captured).not.toBeNull()
    if (captured === null) throw new Error('missing canvas call signal')
    expect(captured.aborted).toBe(true)
    await callAborted.promise
    await expect(turnPromise).resolves.toBe('cancelled')
    await callPromise.catch(() => undefined)
    await mcpClient.close()
  })

  it('cuts the real upstream request after stopGraceMs and waits for late onAccepted delivered on the next turn', async () => {
    const upstreamStarted = deferred<void>()
    const upstreamAborted = deferred<void>()
    const hangingFetch: typeof fetch = (_input, init) => {
      upstreamStarted.resolve(undefined)
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal === null || signal === undefined) {
          reject(new Error('missing upstream signal'))
          return
        }
        if (signal.aborted) {
          upstreamAborted.resolve(undefined)
          reject(new Error('upstream aborted'))
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            upstreamAborted.resolve(undefined)
            reject(new Error('upstream aborted'))
          },
          { once: true }
        )
      })
    }
    const harness = await createHarness({ stopGraceMs: 20, fetchImpl: hangingFetch })
    const oldRun = deferred<'completed' | 'cancelled'>()
    const runEntered = deferred<void>()
    const lateAccepted: { value: (() => void) | null } = { value: null }
    harness.runtime.currentClient.behavior.runTurn = (options) => {
      lateAccepted.value = options.onAccepted ?? null
      runEntered.resolve(undefined)
      void modelRequestStatus(harness, options.conversation.creatureId).catch(() => undefined)
      return oldRun.promise
    }
    const firstController = new AbortController()
    const first = harness.agent.runTurn(makeTurn(harness, firstController, { userKeys: ['u1'] }))
    await runEntered.promise
    await upstreamStarted.promise
    firstController.abort()
    await expect(first).resolves.toBe('cancelled')
    await upstreamAborted.promise
    expect(harness.log).toContain('relay:setRoute:creature-1:null')

    harness.runtime.currentClient.behavior.runTurn = undefined
    const nextMissed: number[] = []
    const next = harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2'],
        missedSeen: nextMissed
      })
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(
      harness.log.filter((entry) => entry === 'conversations:plan:conversation-1')
    ).toHaveLength(1)
    const onAccepted = lateAccepted.value
    if (onAccepted === null) throw new Error('missing late onAccepted')
    onAccepted()
    expect(harness.log).toContain('conversations:delivered:creature-1')
    harness.log.push('release-old-turn')
    oldRun.reject(new Error('late cleanup error'))
    await expect(next).resolves.toBe('completed')
    expect(nextMissed).toEqual([0])
    const deliveredIndex = harness.log.indexOf('conversations:delivered:creature-1')
    const releaseIndex = harness.log.indexOf('release-old-turn')
    const nextPlanIndex = harness.log.lastIndexOf('conversations:plan:conversation-1')
    expect(nextPlanIndex).toBeGreaterThan(releaseIndex)
    expect(nextPlanIndex).toBeGreaterThan(deliveredIndex)
  })

  it('reports missed=1 after stop when KtClient never called onAccepted', async () => {
    const harness = await createHarness()
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const runEntered = deferred<void>()
    harness.runtime.currentClient.behavior.runTurn = (options) => {
      runEntered.resolve(undefined)
      return new Promise<'completed' | 'cancelled'>((resolve) => {
        options.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
      })
    }
    const controller = new AbortController()
    const first = harness.agent.runTurn(makeTurn(harness, controller, { userKeys: ['u1', 'u2'] }))
    await runEntered.promise
    controller.abort()
    await expect(first).resolves.toBe('cancelled')

    harness.runtime.currentClient.behavior.runTurn = undefined
    const missed: number[] = []
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2', 'u3'],
        missedSeen: missed
      })
    )
    expect(missed).toEqual([1])
  })

  it('reports missed=0 after stop when onAccepted ran before the stop', async () => {
    const harness = await createHarness()
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const runEntered = deferred<void>()
    harness.runtime.currentClient.behavior.runTurn = (options) => {
      if (options.onAccepted !== undefined) options.onAccepted()
      runEntered.resolve(undefined)
      return new Promise<'completed' | 'cancelled'>((resolve) => {
        options.signal.addEventListener('abort', () => resolve('cancelled'), { once: true })
      })
    }
    const controller = new AbortController()
    const first = harness.agent.runTurn(makeTurn(harness, controller, { userKeys: ['u1', 'u2'] }))
    await runEntered.promise
    controller.abort()
    await expect(first).resolves.toBe('cancelled')
    expect((await readConversationRecord(harness.userDataDir, 'conversation-1')).sent).toHaveLength(
      2
    )

    harness.runtime.currentClient.behavior.runTurn = undefined
    const missed: number[] = []
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2', 'u3'],
        missedSeen: missed
      })
    )
    expect(missed).toEqual([0])
  })

  it('keeps the model route after normal completion, clears it after an error, and restores it on the next turn', async () => {
    const harness = await createHarness()
    const firstMissed: number[] = []
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1'],
        missedSeen: firstMissed
      })
    )
    expect(firstMissed).toEqual([0])
    expect(await modelRequestStatus(harness, 'creature-1')).toBe(200)

    const boom = new Error('model request failed')
    harness.runtime.currentClient.behavior.runTurn = () => Promise.reject(boom)
    const error = await failureOf(
      harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2'] }))
    )
    expect(error).toBe(boom)
    expect(await modelRequestStatus(harness, 'creature-1')).toBe(403)

    let statusDuringNextTurn = 0
    const thirdMissed: number[] = []
    harness.runtime.currentClient.behavior.runTurn = async (options) => {
      if (options.onAccepted !== undefined) options.onAccepted()
      statusDuringNextTurn = await modelRequestStatus(harness, 'creature-1')
      return 'completed'
    }
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        userKeys: ['u1', 'u2', 'u3'],
        missedSeen: thirdMissed
      })
    )
    expect(thirdMissed).toEqual([1])
    expect(statusDuringNextTurn).toBe(200)
    expect(await modelRequestStatus(harness, 'creature-1')).toBe(200)
  })

  it('does not let an old grace timer cut the route of an immediately following turn', async () => {
    vi.useFakeTimers()
    const harness = await createHarness({ stopGraceMs: 50 })
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const firstRunEntered = deferred<void>()
    harness.runtime.currentClient.behavior.runTurn = (options) => {
      firstRunEntered.resolve(undefined)
      return new Promise<'completed' | 'cancelled'>((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('stopped promptly')), {
          once: true
        })
      })
    }
    const firstController = new AbortController()
    const first = harness.agent.runTurn(
      makeTurn(harness, firstController, { userKeys: ['u1', 'u2'] })
    )
    await firstRunEntered.promise
    firstController.abort()
    await expect(first).resolves.toBe('cancelled')

    const secondEntered = deferred<void>()
    const secondGate = deferred<'completed' | 'cancelled'>()
    harness.runtime.currentClient.behavior.runTurn = () => {
      secondEntered.resolve(undefined)
      return secondGate.promise
    }
    const second = harness.agent.runTurn(
      makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2', 'u3'] })
    )
    await secondEntered.promise
    await vi.advanceTimersByTimeAsync(200)
    expect(harness.log.filter((entry) => entry === 'relay:setRoute:creature-1:null')).toHaveLength(
      1
    )
    vi.useRealTimers()
    expect(await modelRequestStatus(harness, 'creature-1')).toBe(200)
    secondGate.resolve('completed')
    await expect(second).resolves.toBe('completed')
  })

  it('keeps two concurrent conversations independent when one is stopped', async () => {
    const harness = await createHarness({ stopGraceMs: 20 })
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        conversationId: 'conversation-a',
        userKeys: ['a1']
      })
    )
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), {
        conversationId: 'conversation-b',
        userKeys: ['b1']
      })
    )
    const aGate = deferred<'completed' | 'cancelled'>()
    const bGate = deferred<'completed' | 'cancelled'>()
    const bEntered = deferred<void>()
    const bSignal: { value: AbortSignal | null } = { value: null }
    harness.runtime.currentClient.behavior.runTurn = (options) => {
      if (options.conversation.creatureId === 'creature-1') return aGate.promise
      bSignal.value = options.signal
      bEntered.resolve(undefined)
      return bGate.promise
    }
    const aController = new AbortController()
    const bController = new AbortController()
    const aTurn = harness.agent.runTurn(
      makeTurn(harness, aController, {
        conversationId: 'conversation-a',
        userKeys: ['a1', 'a2']
      })
    )
    const bTurn = harness.agent.runTurn(
      makeTurn(harness, bController, {
        conversationId: 'conversation-b',
        userKeys: ['b1', 'b2']
      })
    )
    await bEntered.promise
    aController.abort()
    await expect(aTurn).resolves.toBe('cancelled')
    expect(bController.signal.aborted).toBe(false)
    expect(bSignal.value?.aborted).toBe(false)
    expect(await modelRequestStatus(harness, 'creature-2')).toBe(200)
    bGate.resolve('completed')
    await expect(bTurn).resolves.toBe('completed')
  })

  it('rejects a second turn for the same conversation before touching KtConversations', async () => {
    const harness = await createHarness()
    const firstRun = deferred<'completed' | 'cancelled'>()
    const firstEntered = deferred<void>()
    harness.runtime.currentClient.behavior.runTurn = () => {
      firstEntered.resolve(undefined)
      return firstRun.promise
    }
    const firstController = new AbortController()
    const first = harness.agent.runTurn(makeTurn(harness, firstController, { userKeys: ['u1'] }))
    const secondError = await failureOf(
      harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2'] }))
    )
    expect(secondError instanceof Error ? secondError.message : '').toBe(
      'This conversation is already running.'
    )
    await firstEntered.promise
    expect(
      harness.log.filter((entry) => entry === 'conversations:plan:conversation-1')
    ).toHaveLength(1)
    expect(harness.log).not.toContain('conversations:delivered:creature-1')
    firstController.abort()
    await expect(first).resolves.toBe('cancelled')
    firstRun.resolve('cancelled')
  })

  it('throws the delivered error after a completed turn when saving delivered fails', async () => {
    const harness = await createHarness()
    await seedDelivered(harness, 'conversation-1', 'creature-1', ['u1'])
    const filePath = conversationsPath(harness.userDataDir)
    harness.runtime.currentClient.behavior.runTurn = async (options) => {
      await fs.rm(filePath, { force: true })
      await fs.mkdir(filePath)
      if (options.onAccepted !== undefined) options.onAccepted()
      return 'completed'
    }
    const error = await failureOf(
      harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2'] }))
    )
    expect(error instanceof Error ? error.message : '').toBe(
      `Unable to save conversation file: ${filePath}`
    )
  })

  it('stops active turns before runtime.close and rejects later runTurn calls after close', async () => {
    const harness = await createHarness()
    const runEntered = deferred<void>()
    const runGate = deferred<'completed' | 'cancelled'>()
    harness.runtime.currentClient.behavior.runTurn = (options) => {
      runEntered.resolve(undefined)
      options.signal.addEventListener('abort', () => runGate.resolve('cancelled'), {
        once: true
      })
      return runGate.promise
    }
    const active = harness.agent.runTurn(
      makeTurn(harness, new AbortController(), { userKeys: ['u1'] })
    )
    await runEntered.promise
    const closing = harness.agent.close()
    await expect(active).resolves.toBe('cancelled')
    await closing
    await harness.agent.close()
    expect(harness.runtime.closeCalls).toBe(1)
    const endIndex = harness.log.indexOf('canvas:endTurn:creature-1')
    const closeIndex = harness.log.indexOf('runtime:close')
    expect(endIndex).toBeGreaterThanOrEqual(0)
    expect(closeIndex).toBeGreaterThan(endIndex)

    const error = await failureOf(
      harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2'] }))
    )
    expect(error instanceof Error ? error.message : '').toBe('KT agent is closed.')
  })
})

describe("KtAgent and a changed agent's folder", () => {
  const CHANGED = 'the files were changed, restart MagicPot'
  const first = (harness: Harness) =>
    harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1'] }))
  const second = (harness: Harness) =>
    harness.agent.runTurn(makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2'] }))
  /** Nothing that would reach the canvas or the model. */
  const reached = (log: string[]): string[] =>
    log.filter((entry) => /^(canvas:openTurn|relay:setRoute|client:g\d:runTurn)/.test(entry))
  const messageOf = async (action: Promise<unknown>): Promise<string> => {
    const error = await failureOf(action)
    return error instanceof Error ? error.message : String(error)
  }

  it('restores before a conversation is made or continued, and looks before every turn', async () => {
    const harness = await createHarness()
    harness.runtime.logCreature = true
    const steps = (): string[] =>
      harness.log.filter((entry) =>
        /^(runtime:(restore|creature)|client:g\d:(create|resume|runTurn)|canvas:openTurn)/.test(
          entry
        )
      )

    await first(harness)
    expect(steps()).toEqual([
      'runtime:restoreCreature',
      'runtime:creatureTrouble',
      'client:g1:create',
      'runtime:creatureTrouble',
      'canvas:openTurn:creature-1',
      'client:g1:runTurn:creature-1'
    ])

    harness.log.length = 0
    await second(harness)
    expect(steps()).toEqual([
      'runtime:creatureTrouble',
      'canvas:openTurn:creature-1',
      'client:g1:runTurn:creature-1'
    ])

    harness.runtime.setGeneration(2)
    harness.log.length = 0
    await harness.agent.runTurn(
      makeTurn(harness, new AbortController(), { userKeys: ['u1', 'u2', 'u3'] })
    )
    expect(steps()).toEqual([
      'runtime:restoreCreature',
      'runtime:creatureTrouble',
      'client:g2:resume:creature-1',
      'runtime:creatureTrouble',
      'canvas:openTurn:creature-1',
      'client:g2:runTurn:creature-1'
    ])
  })

  it('makes no conversation and asks no model when the folder was changed', async () => {
    const harness = await createHarness()
    harness.runtime.troubleImpl = async () => CHANGED
    expect(await messageOf(first(harness))).toBe(CHANGED)
    expect(harness.log.filter((entry) => entry.startsWith('client:'))).toEqual([])
    expect(reached(harness.log)).toEqual([])
  })

  it('refuses the next turn of an open conversation before the canvas and the model', async () => {
    const harness = await createHarness()
    await first(harness)
    harness.log.length = 0
    harness.runtime.troubleImpl = async () => CHANGED
    expect(await messageOf(second(harness))).toBe(CHANGED)
    expect(reached(harness.log)).toEqual([])
    expect(harness.log).not.toContain('conversations:delivered:creature-1')
  })

  it('does not continue a conversation when the folder cannot be put back', async () => {
    const harness = await createHarness()
    await first(harness)
    harness.runtime.setGeneration(2)
    harness.log.length = 0
    harness.runtime.restoreImpl = async () => {
      throw new Error('could not be restored')
    }
    expect(await messageOf(second(harness))).toBe('could not be restored')
    expect(harness.log.filter((entry) => entry.startsWith('client:'))).toEqual([])
    expect(reached(harness.log)).toEqual([])
  })

  it('is cancelled, not refused, when it is stopped during the look', async () => {
    const harness = await createHarness()
    await first(harness)
    harness.log.length = 0
    const answer = deferred<string | null>()
    let asked = false
    harness.runtime.troubleImpl = () => {
      asked = true
      return answer.promise
    }
    const controller = new AbortController()
    const turn = harness.agent.runTurn(makeTurn(harness, controller, { userKeys: ['u1', 'u2'] }))
    await vi.waitFor(() => expect(asked).toBe(true))
    controller.abort()
    expect(await turn).toBe('cancelled')
    answer.resolve(CHANGED)
    expect(reached(harness.log)).toEqual([])
  })
})
