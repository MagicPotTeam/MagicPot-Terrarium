import type { AgentRouteLike } from '@shared/agent'
import type { Config } from '@shared/config/config'
import type { ChatAttachment, ChatMessage } from '@shared/llm/types'
import { generateUUID } from './chatPageShared'

export type KtRefusal = 'remote' | 'edit' | 'skill' | 'tool_command' | 'attachment' | 'other_agent'

export type KtSendDecision =
  { kind: 'current' } | { kind: 'kt' } | { kind: 'hold' } | { kind: 'refuse'; reason: KtRefusal }

/** The switch is on only for canvas Agent threads with the flag explicitly true. */
export function isKtOn(config: Config, route: AgentRouteLike | undefined): boolean {
  if (config.project_trace_config?.enable_agent_kohakuterrarium !== true) return false
  if (route === undefined) return false
  return route.channel === 'canvas' && route.scopeType === 'thread'
}

/** One stable key per user message, namespaced by the conversation that owns it. */
export function createKtUserKey(sessionId: string): string {
  return `${sessionId}:${generateUUID()}`
}

/** Only user messages count; no key or a foreign key (another conversation, branch or copy) is null. */
export function collectKtUserKeys(
  sessionId: string,
  messages: readonly ChatMessage[]
): (string | null)[] {
  const prefix = `${sessionId}:`
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => {
      const key = message.ktUserKey
      return typeof key === 'string' && key.startsWith(prefix) ? key : null
    })
}

const isPlainImageAttachment = (attachment: ChatAttachment): boolean => attachment.type === 'image'

/** The checks run in the order written here; `on: false` always answers `current`. */
export function decideKtSend(input: {
  on: boolean
  remote: boolean
  sessionId: string
  messages: readonly ChatMessage[]
  automatic: boolean
  replacesMessages: boolean
  hasSkill: boolean
  isToolCommand: boolean
  attachments: readonly ChatAttachment[]
}): KtSendDecision {
  if (!input.on) return { kind: 'current' }

  if (input.automatic) {
    const userKeys = collectKtUserKeys(input.sessionId, input.messages)
    return userKeys.some((key) => key !== null) ? { kind: 'hold' } : { kind: 'current' }
  }

  if (input.remote) return { kind: 'refuse', reason: 'remote' }
  if (input.replacesMessages) return { kind: 'refuse', reason: 'edit' }
  if (input.hasSkill) return { kind: 'refuse', reason: 'skill' }
  if (input.isToolCommand) return { kind: 'refuse', reason: 'tool_command' }
  if (input.attachments.some((attachment) => !isPlainImageAttachment(attachment))) {
    return { kind: 'refuse', reason: 'attachment' }
  }

  const userKeys = collectKtUserKeys(input.sessionId, input.messages)
  if (userKeys.some((key) => key === null)) return { kind: 'refuse', reason: 'other_agent' }

  return { kind: 'kt' }
}

/**
 * The user messages to hand to MAIN, one per key and in order, ending with the new one. Answers stay
 * out: KohakuTerrarium has its own copy, and their pictures would count towards the size limit of a
 * request. For the same reason a message before the last KohakuTerrarium answer, which it already
 * received, goes without its attachments.
 */
export function buildKtRequest(input: {
  sessionId: string
  messages: readonly ChatMessage[]
  newMessage: ChatMessage
}): { messages: ChatMessage[]; userKeys: (string | null)[] } {
  const { sessionId, newMessage } = input
  if (typeof collectKtUserKeys(sessionId, [newMessage])[0] !== 'string') {
    throw new Error('The new message must be a user message with a key of this conversation.')
  }
  const lastKtReply = input.messages
    .map((message) => message.role === 'assistant' && message.ktReply === true)
    .lastIndexOf(true)
  const messages = input.messages.flatMap((message, index) => {
    if (message.role !== 'user') return []
    const copy = { ...message }
    if (index < lastKtReply) delete copy.attachments
    return [copy]
  })
  messages.push({ ...newMessage })
  return { messages, userKeys: collectKtUserKeys(sessionId, messages) }
}
