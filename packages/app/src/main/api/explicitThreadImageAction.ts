import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { getAgentSessionKey } from '@shared/agent'
import type { LLMGenerateThreadImageReq } from '@shared/api/svcLLMProxy'
import type { AgentThreadInteractionScope } from '@shared/api/agentThreadInteraction'
import { getBuildEnv } from '../config/buildEnv'
import { getConfig } from '../config/config'
import {
  createAgentThreadImageTools,
  type AgentThreadImageGenerator
} from './agentThreadImageTools'

function exact(value: unknown, keys: string[]) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => keys.includes(k))
  )
}
export function captureExplicitImageRequest(
  req: LLMGenerateThreadImageReq
): LLMGenerateThreadImageReq {
  if (
    !exact(req, [
      'scope',
      'profileId',
      'prompt',
      'referenceCount',
      'cancellationId',
      'threadImageHistory'
    ]) ||
    !exact(req.scope, ['route', 'conversationId']) ||
    !exact(req.scope.route, ['channel', 'scopeType', 'scopeId', 'threadId']) ||
    typeof req.prompt !== 'string' ||
    !req.prompt.trim() ||
    req.prompt.length > 16000 ||
    typeof req.profileId !== 'string' ||
    !req.profileId ||
    req.profileId !== req.profileId.trim() ||
    req.profileId.length > 512 ||
    typeof req.cancellationId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$(?![\s\S])/.test(req.cancellationId) ||
    (req.referenceCount !== undefined &&
      (!Number.isInteger(req.referenceCount) ||
        req.referenceCount < 1 ||
        req.referenceCount > 5)) ||
    (req.threadImageHistory !== undefined &&
      (!Array.isArray(req.threadImageHistory) ||
        req.threadImageHistory.length > 5 ||
        Array.from(req.threadImageHistory).some(
          (e) =>
            e !== null &&
            (!exact(e, ['sha256', 'mimeType', 'sizeBytes']) ||
              typeof e.sha256 !== 'string' ||
              !/^[0-9a-f]{64}$(?![\s\S])/.test(e.sha256) ||
              !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(e.mimeType) ||
              !Number.isSafeInteger(e.sizeBytes) ||
              e.sizeBytes <= 0)
        )))
  )
    throw Error('Invalid image action or managed image reference.')
  return structuredClone(req)
}

export const imagePaneKey = (scope: AgentThreadInteractionScope) =>
  JSON.stringify([getAgentSessionKey(scope.route), scope.conversationId])

/** One explicit click, one image_gen invocation. Use the existing tool journal and approval
 * coordinator, but no general runtime, chat client, workspace preparation or global MCP sync.
 * The click owns its own journal (no reads of chat history; no eviction by other turns). */
const activeClicks = new Set<string>()

export async function executeExplicitImage(
  req: LLMGenerateThreadImageReq,
  generator: AgentThreadImageGenerator,
  signal: AbortSignal,
  assertLive: () => void
) {
  const click = createHash('sha256')
    .update(JSON.stringify([imagePaneKey(req.scope), req.cancellationId]))
    .digest('hex')
  if (activeClicks.has(click)) throw Error('This image action is already in progress.')
  activeClicks.add(click)
  try {
    return await run(click, req, generator, signal, assertLive)
  } finally {
    activeClicks.delete(click)
  }
}

async function run(
  click: string,
  req: LLMGenerateThreadImageReq,
  generator: AgentThreadImageGenerator,
  signal: AbortSignal,
  assertLive: () => void
) {
  const [{ AssistantExecutionAdapter }, { AssistantSessionStore }, { AssistantToolRegistry }] =
    await Promise.all([
      import('../assistantRuntime/executionAdapter'),
      import('../assistantRuntime/sessionStore'),
      import('../assistantRuntime/toolRegistry')
    ])
  assertLive()
  const { conversationId } = req.scope
  const route = { ...req.scope.route, scopeType: 'thread' as const }
  const intent = createHash('sha256')
    .update(
      JSON.stringify([click, req.profileId, req.prompt, req.referenceCount, req.threadImageHistory])
    )
    .digest('hex')
  const runId = `image:${intent}`
  const args = {
    prompt: req.prompt.trim(),
    ...(req.referenceCount === undefined ? {} : { num_last_images_to_include: req.referenceCount })
  }
  const assertInvocation = (name: string) => {
    assertLive()
    if (name !== 'image_gen') throw Error('Unexpected image action.')
  }
  const image = createAgentThreadImageTools({
    route,
    conversationId,
    signal,
    generator,
    threadImageHistory: req.threadImageHistory,
    singleStill: true,
    assertLive,
    assertInvocation
  })
  const store = new AssistantSessionStore(
    join(getBuildEnv().pathMap.data, 'explicit-image-actions', `${click}.json`)
  )
  // A changed selection under the same click ID must never become another paid action.
  const previous = await store.getSession(route)
  if (previous?.eventLog.some((e) => e.metadata?.agentAction && e.runId !== runId))
    throw Error('Image action identity was already used.')
  assertLive()
  const adapter = new AssistantExecutionAdapter({
    toolRegistry: new AssistantToolRegistry(null),
    chatService: {
      chat: async () => {
        throw Error('Image actions cannot call chat.')
      }
    }
  })
  const receipt = await adapter.callTool(
    'image_gen',
    args,
    {
      route,
      config: getConfig(),
      signal,
      sessionStore: store,
      toolProvider: image,
      taskState: {
        sessionKey: getAgentSessionKey(route),
        running: true,
        queuedCount: 0,
        updatedAt: Date.now()
      }
    },
    { allowedToolNames: ['image_gen'], runId, toolCallId: 'image', signal }
  )
  assertLive()
  await image.acceptCompletedResult(receipt, signal)
  assertLive()
  return { content: '', attachments: image.completedAttachments(), finishReason: 'stop' as const }
}
