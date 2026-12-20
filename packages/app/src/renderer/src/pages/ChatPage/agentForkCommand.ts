import { getAgentSessionKey, type AgentRouteLike } from '@shared/agent'
import type { ChatMessage } from '@shared/llm'
import type { ChatSession } from './chatStorage'
import { cloneChatSessionForReplay } from './cloneChatSessionForReplay'

/** Same bounded title length as a session title carried through chat storage. */
export const AGENT_FORK_TITLE_CHARACTERS = 120
export type AgentForkCommand = { upto?: number; title?: string }

/** "/fork [message number] [--name <title>]": copy this conversation up to a message into a new one. */
export const isAgentForkCommand = (text: string): boolean =>
  /^\/fork(?:\s|$)/i.test(text.trimStart())

/** User-composer grammar only. `upto` is the 1-based message number /edit also counts. */
export function parseAgentForkCommand(text: string): AgentForkCommand | undefined {
  if (!isAgentForkCommand(text)) return undefined
  const rest = text
    .trim()
    .replace(/^\/fork/i, '')
    .trim()
  if (!rest) return {}
  const named = /^(?:([1-9][0-9]*)\s+)?--name\s+([\s\S]+)$/i.exec(rest)
  if (named) {
    const upto = named[1] === undefined ? undefined : messageNumber(named[1])
    return { ...(upto !== undefined ? { upto } : {}), title: forkTitleText(named[2]) }
  }
  if (/^[1-9][0-9]*$/.test(rest)) return { upto: messageNumber(rest) }
  throw new Error('Use /fork [message number] [--name <title>].')
}

function messageNumber(value: string): number {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error('Use /fork [message number] [--name <title>].')
  return number
}

function forkTitleText(value: string): string {
  const title = value.trim()
  const hasControl = Array.from(title).some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })
  if (!title || title.length > AGENT_FORK_TITLE_CHARACTERS || hasControl)
    throw new Error('Fork title must be 1-120 characters without control characters.')
  return title
}

/** KT-like default: the conversation title plus " (fork)". */
export function defaultForkTitle(title: string): string {
  return `${title.trim() || 'Conversation'} (fork)`
}

/** Messages up to and including `upto` (1-based, as /edit counts); no number copies everything. */
export function forkMessages(messages: readonly ChatMessage[], upto?: number): ChatMessage[] {
  if (upto === undefined) return [...messages]
  if (!Number.isSafeInteger(upto) || upto < 1 || upto > messages.length)
    throw new Error('Choose an existing message number.')
  return messages.slice(0, upto)
}

/**
 * The new conversation: the same clone as /branch (`cloneChatSessionForReplay`, which also drops
 * report bindings from copied attachments) with the same field strip, and at least as strict:
 * team fields (incl. teamEnded and teamMessageReceipts), provider session bindings, the draft and
 * the archived flag are not copied. Goals, triggers, pending approvals and running jobs belong to
 * the old conversation id in MAIN and are never copied; the new id starts with none of them.
 */
export function buildForkedSession(source: ChatSession, command: AgentForkCommand): ChatSession {
  const copy = cloneChatSessionForReplay(source, forkMessages(source.messages, command.upto))
  const fork: ChatSession = {
    ...copy,
    id: crypto.randomUUID(),
    title: command.title ?? defaultForkTitle(source.title),
    messages: copy.messages,
    createdAt: Date.now()
  }
  delete fork.sessionUrl
  delete fork.teamLeadId
  delete fork.teamMemberName
  delete fork.memberModelChoice
  delete fork.teamMemberGeneration
  delete fork.teamLifecycleRevision
  delete fork.teamRole
  delete fork.teamGeneration
  delete fork.teamEnded
  delete fork.teamSettings
  delete fork.teamTasks
  delete fork.teamChannel
  delete fork.teamMessageReceipts
  delete fork.sessionProfileId
  delete fork.sessionRouteFingerprint
  delete fork.draft
  delete fork.archived
  return fork
}

/** Whether a pending approval request belongs to this conversation (same reading as
 * matchTeamApproval: policy request.sessionId + route, and the creative image conversation id). */
export function pendingApprovalForConversation(
  approvals: readonly unknown[],
  conversationId: string,
  route: AgentRouteLike
): boolean {
  const routeKey = getAgentSessionKey(route)
  return approvals.some((approval) => {
    const policy =
      approval && typeof approval === 'object'
        ? (approval as { request?: { request?: unknown } }).request?.request
        : undefined
    if (!policy || typeof policy !== 'object') return false
    const request = policy as {
      sessionId?: unknown
      route?: Record<string, unknown>
      action?: unknown
      target?: { id?: unknown }
      input?: { conversationId?: unknown }
    }
    if (typeof request.sessionId !== 'string' || !request.route) return false
    if (
      !(['channel', 'scopeType', 'scopeId', 'threadId'] as const).every(
        (key) => request.route?.[key] === (route as Record<string, unknown>)[key]
      )
    )
      return false
    if (
      request.action === 'creative.invoke' &&
      request.target?.id === 'image_gen' &&
      request.sessionId === routeKey
    )
      return request.input?.conversationId === conversationId
    return request.sessionId === conversationId
  })
}
