/**
 * Cancelling one canvas call of the KohakuTerrarium panel: the canvas server, the ticket, the turn,
 * the runtime, the confirmation card and the approval are the real ones. What stands in is the work
 * itself (export, generate, import) and the window.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startKtCanvasServer } from '../../../../terrarium-core/src/ktCanvasServer'
import { getAssistantRuntime } from '../assistantRuntime/runtime'
import { startKtPanelTurn } from '../kt/ktPanelTurn'
import {
  closeAssistantTerminalPolicyRuntime,
  getAssistantTerminalPolicyRuntime
} from '../magicAgentPlatform2/productionRuntime'
import { prepareKtPanelCanvas } from './canvasAgentTools'

const work = vi.hoisted(() => ({
  canvasExport: vi.fn(),
  imageCreate: vi.fn(),
  videoCreate: vi.fn(),
  comfySubmitWorkflow: vi.fn(),
  assetImport: vi.fn()
}))
vi.mock('../magicAgentRuntime/productionCreativeDependencies', () => ({
  createProductionCreativeToolDependencies: () => work
}))
vi.mock('./agentThreadInteractions', () => ({
  agentThreadInteractions: {
    createScoped: () => ({
      signal: new AbortController().signal,
      assertLive: () => undefined,
      dispose: () => undefined
    })
  }
}))
vi.mock('electron', () => ({
  webContents: { fromId: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  app: {
    isPackaged: false,
    getPath: () => process.cwd(),
    getAppPath: () => process.cwd(),
    isReady: () => true
  }
}))
vi.mock('../config/config', () => ({ getConfig: () => ({}) }))

const CONVERSATION = 'general_1'
const KEY = 'ticket-key'
const TOKEN = 'canvas-token'
/** Every tool that changes something, with arguments that its schema takes. */
const TOOLS = [
  ['canvas.export', { path: 'a.json', outputPath: 'b.json' }, 'canvasExport'],
  ['image.create', {}, 'imageCreate'],
  ['video.create', {}, 'videoCreate'],
  ['comfyui.workflow.submit', {}, 'comfySubmitWorkflow'],
  ['asset.import', { path: 'a.png' }, 'assetImport']
] as const
const NOT_RUN = '你取消了本项，它没有执行。'
const BEGUN =
  '可能已经提交并扣费：你取消了本项，但它已经开始执行。请先查看结果，用户没有要求就不要重做。'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await closeAssistantTerminalPolicyRuntime()
  for (const effect of Object.values(work)) effect.mockReset()
})

const pending = () => getAssistantTerminalPolicyRuntime().listPendingTerminalApprovals()
const card = async () => {
  await vi.waitFor(() => expect(pending()).toHaveLength(1), { timeout: 3000 })
  return pending()[0]!
}
const allow = (approval: ReturnType<typeof pending>[number]) =>
  getAssistantTerminalPolicyRuntime().resolvePendingTerminalApproval({
    approvalId: approval.approvalId,
    expectedRevision: approval.revision,
    approved: true
  })
const settle = () => new Promise((resolve) => setTimeout(resolve, 150))

const held = () => {
  let done!: (value: unknown) => void
  let fail!: (error: Error) => void
  const promise = new Promise((resolve, reject) => {
    done = resolve
    fail = reject
  })
  return { promise, done, fail }
}

const panel = async () => {
  const server = await startKtCanvasServer({
    token: TOKEN,
    ticketKey: KEY,
    tools: TOOLS.map(([name]) => ({ name, description: name, inputSchema: {} }))
  })
  const lock = { held: () => false, failed: vi.fn() }
  const stop = vi.fn()
  const turn = startKtPanelTurn({
    projectId: 'project',
    conversationId: CONVERSATION,
    invocation: { methodName: 'svcKtPanel.post', senderId: 1 },
    stop,
    lock,
    language: 'zh',
    prepareCanvas: prepareKtPanelCanvas,
    getRuntime: getAssistantRuntime
  })
  const close = server.openTurn(CONVERSATION, turn.callTool, turn.cutOffSaid)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } }
    })
  )
  cleanups.push(
    () => server.close(),
    () => turn.finish(),
    close,
    () => client.close()
  )
  const call = (name: string, args: object, job: string) => {
    const body = JSON.stringify({
      conversation: CONVERSATION,
      tool: name,
      args,
      nonce: randomUUID(),
      job
    })
    const mac = createHmac('sha256', KEY).update(body).digest('hex')
    const answered = vi.fn()
    const answer = client.callTool({ name, arguments: { body, mac } }).then((result) => {
      const [first] = result.content as Array<{ text: string }>
      answered(first!.text)
      return first!.text
    })
    return { answer, answered }
  }
  const cancel = (job: string) => server.cancelCall(CONVERSATION, job)
  return { server, turn, lock, stop, call, cancel }
}

describe('cancelling one canvas call', () => {
  it.each(TOOLS)(
    'takes away the card of %s, and an "allow" that comes later runs nothing',
    async (name, args, effect) => {
      const t = await panel()
      const first = t.call(name, args, 'job_1')
      const asked = await card()

      expect(t.cancel('job_1')).toBe(NOT_RUN)
      await expect(first.answer).resolves.toBe(NOT_RUN)
      expect(pending()).toHaveLength(0)
      await Promise.resolve()
        .then(() => allow(asked))
        .catch(() => undefined)
      await settle()
      expect(work[effect]).not.toHaveBeenCalled()
      expect(t.lock.failed).not.toHaveBeenCalled()
      expect(t.stop).not.toHaveBeenCalled()

      // The turn goes on: the next one is asked about and runs.
      work[effect].mockResolvedValue({ status: 'submitted' })
      const next = t.call(name, args, 'job_2')
      await allow(await card())
      await expect(next.answer).resolves.toContain('submitted')
      expect(work[effect]).toHaveBeenCalledTimes(1)
    }
  )

  it('cancels the second of two calls that are the same, and not the first', async () => {
    const running = held()
    work.canvasExport.mockReturnValue(running.promise)
    const t = await panel()
    const [name, args] = TOOLS[0]
    const first = t.call(name, args, 'job_1')
    await allow(await card())
    await vi.waitFor(() => expect(work.canvasExport).toHaveBeenCalledTimes(1))
    const second = t.call(name, args, 'job_2')
    await settle()

    expect(t.cancel('job_2')).toBe(NOT_RUN)
    await expect(second.answer).resolves.toBe(NOT_RUN)
    expect(first.answered).not.toHaveBeenCalled()
    running.done({ status: 'exported' })
    await expect(first.answer).resolves.toContain('exported')
    await settle()
    expect(work.canvasExport).toHaveBeenCalledTimes(1)
    expect(pending()).toHaveLength(0)
    expect(t.lock.failed).not.toHaveBeenCalled()
  })

  it.each(['returns', 'fails'] as const)(
    'answers at once for one that runs, and starts the next only when the work itself %s',
    async (how) => {
      const running = held()
      work.imageCreate.mockReturnValueOnce(running.promise).mockResolvedValue({ status: 'next' })
      const t = await panel()
      const first = t.call('image.create', {}, 'job_1')
      await allow(await card())
      await vi.waitFor(() => expect(work.imageCreate).toHaveBeenCalledTimes(1))

      expect(t.cancel('job_1')).toBe(BEGUN)
      await expect(first.answer).resolves.toBe(BEGUN)
      const next = t.call('image.create', {}, 'job_2')
      await settle()
      expect(pending()).toHaveLength(0)
      expect(t.turn.acting()).toBe(true)

      if (how === 'returns') running.done({ status: 'late' })
      else running.fail(new Error('the provider answered 500'))
      await allow(await card())
      await expect(next.answer).resolves.toContain('next')
      expect(t.lock.failed).not.toHaveBeenCalled()
      expect(t.stop).not.toHaveBeenCalled()
    }
  )

  it('has nothing to cancel once a call has been answered, or under an id it was never told', async () => {
    work.imageCreate.mockResolvedValue({ status: 'submitted' })
    const t = await panel()
    const first = t.call('image.create', {}, 'job_1')
    await card()
    expect(t.cancel('job_9')).toBeUndefined()
    expect(t.server.cancelCall('another', 'job_1')).toBeUndefined()
    await allow(await card())
    await first.answer
    expect(t.cancel('job_1')).toBeUndefined()
  })
})
