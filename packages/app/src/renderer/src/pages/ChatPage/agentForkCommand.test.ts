import { describe, expect, it } from 'vitest'
import { getAgentSessionKey } from '@shared/agent'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import type { ChatSession } from './chatStorage'
import {
  AGENT_FORK_TITLE_CHARACTERS,
  buildForkedSession,
  defaultForkTitle,
  forkMessages,
  isAgentForkCommand,
  parseAgentForkCommand,
  pendingApprovalForConversation
} from './agentForkCommand'

const route = { channel: 'canvas', scopeType: 'thread', scopeId: 'scope', threadId: 'pane' }

const sourceSession = (): ChatSession =>
  ({
    id: 'source-id',
    title: 'Lead',
    createdAt: 1,
    messages: [
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'three' }
    ],
    compactedMessages: [{ role: 'user', content: 'old' }],
    teamLeadId: 'lead-id',
    teamMemberName: 'helper',
    memberModelChoice: 'profile-1',
    teamMemberGeneration: 2,
    teamLifecycleRevision: 3,
    teamRole: 'helper role',
    teamGeneration: 4,
    teamEnded: true,
    teamSettings: { model: 'x' },
    teamTasks: [{ id: 't1' }],
    teamChannel: [{ id: 'c1' }],
    teamMessageReceipts: [{ id: 'r1' }],
    sessionUrl: 'https://example.invalid/session',
    sessionProfileId: 'profile-1',
    sessionRouteFingerprint: 'fingerprint',
    draft: { inputValue: 'draft', pendingAttachments: [], pendingHiddenContext: '', savedAt: 1 },
    archived: true,
    pinned: true,
    assistantPreset: 'general',
    attachments: undefined
  }) as unknown as ChatSession

describe('/fork', () => {
  it('recognizes /fork words and nothing longer', () => {
    expect(isAgentForkCommand('/fork')).toBe(true)
    expect(isAgentForkCommand('/FORK 2')).toBe(true)
    expect(isAgentForkCommand('/fork --name copy')).toBe(true)
    expect(isAgentForkCommand('/forked')).toBe(false)
    expect(isAgentForkCommand('/for')).toBe(false)
    expect(isAgentForkCommand('fork')).toBe(false)
  })

  it('parses the whole conversation, a message number and --name', () => {
    expect(parseAgentForkCommand('/fork')).toEqual({})
    expect(parseAgentForkCommand('/fork 2')).toEqual({ upto: 2 })
    expect(parseAgentForkCommand('/fork 3 --name Custom title')).toEqual({
      upto: 3,
      title: 'Custom title'
    })
    expect(parseAgentForkCommand('/fork --name  Trimmed title  ')).toEqual({
      title: 'Trimmed title'
    })
    expect(parseAgentForkCommand('/fork --NAME x')).toEqual({ title: 'x' })
    expect(parseAgentForkCommand('/status')).toBeUndefined()
  })

  it('rejects a bad message number, a bad title and stray words', () => {
    expect(() => parseAgentForkCommand('/fork zero')).toThrow(
      'Use /fork [message number] [--name <title>].'
    )
    expect(() => parseAgentForkCommand('/fork 0')).toThrow(
      'Use /fork [message number] [--name <title>].'
    )
    expect(() => parseAgentForkCommand('/fork 1 2')).toThrow(
      'Use /fork [message number] [--name <title>].'
    )
    expect(() => parseAgentForkCommand('/fork --name')).toThrow(
      'Use /fork [message number] [--name <title>].'
    )
    expect(() => parseAgentForkCommand('/fork 1 --name')).toThrow(
      'Use /fork [message number] [--name <title>].'
    )
    expect(() => parseAgentForkCommand('/fork --name    ')).toThrow(
      'Use /fork [message number] [--name <title>].'
    )
    expect(() =>
      parseAgentForkCommand(`/fork --name ${'x'.repeat(AGENT_FORK_TITLE_CHARACTERS + 1)}`)
    ).toThrow('Fork title must be 1-120 characters without control characters.')
    expect(() => parseAgentForkCommand('/fork --name bad\u0001title')).toThrow(
      'Fork title must be 1-120 characters without control characters.'
    )
  })

  it('copies up to and including the message number, or everything', () => {
    const messages = sourceSession().messages
    expect(forkMessages(messages)).toHaveLength(3)
    expect(forkMessages(messages, 1).map((message) => message.content)).toEqual(['one'])
    expect(forkMessages(messages, 3).map((message) => message.content)).toEqual([
      'one',
      'two',
      'three'
    ])
    expect(() => forkMessages(messages, 0)).toThrow('Choose an existing message number.')
    expect(() => forkMessages(messages, 4)).toThrow('Choose an existing message number.')
  })

  it('names the copy from the old title with (fork), or takes the requested title', () => {
    expect(defaultForkTitle('Lead')).toBe('Lead (fork)')
    expect(defaultForkTitle('  ')).toBe('Conversation (fork)')
  })

  it('builds a new conversation without switching and strips what /branch strips, plus teamEnded, receipts and archived', () => {
    const source = sourceSession()
    const snapshot = structuredClone(source)
    const fork = buildForkedSession(source, {})
    expect(fork.id).not.toBe(source.id)
    expect(fork.title).toBe('Lead (fork)')
    expect(fork.messages.map((message) => message.content)).toEqual(['one', 'two', 'three'])
    expect(fork.compactedMessages).toEqual(source.compactedMessages)
    expect(fork.createdAt).toBeGreaterThan(source.createdAt ?? 0)
    for (const field of [
      'sessionUrl',
      'teamLeadId',
      'teamMemberName',
      'memberModelChoice',
      'teamMemberGeneration',
      'teamLifecycleRevision',
      'teamRole',
      'teamGeneration',
      'teamEnded',
      'teamSettings',
      'teamTasks',
      'teamChannel',
      'teamMessageReceipts',
      'sessionProfileId',
      'sessionRouteFingerprint',
      'draft',
      'archived'
    ])
      expect(fork).not.toHaveProperty(field)
    // The source keeps everything and is not modified.
    expect(source).toEqual(snapshot)
    // Fields /branch keeps (profile, preset, pin) stay.
    expect(fork.pinned).toBe(true)
    expect(fork.assistantPreset).toBe('general')
  })

  it('honours the message number and a custom title, and keeps the source messages intact', () => {
    const source = sourceSession()
    const fork = buildForkedSession(source, { upto: 2, title: 'First two' })
    expect(fork.title).toBe('First two')
    expect(fork.messages.map((message) => message.content)).toEqual(['one', 'two'])
    expect(source.messages).toHaveLength(3)
  })

  it('matches a pending approval only for this conversation and route', () => {
    const approval = (sessionId: string, overrides: Record<string, unknown> = {}) => ({
      request: { request: { sessionId, route, ...overrides } }
    })
    expect(pendingApprovalForConversation([approval('lead')], 'lead', route)).toBe(true)
    expect(pendingApprovalForConversation([approval('other')], 'lead', route)).toBe(false)
    expect(
      pendingApprovalForConversation(
        [approval('lead', { route: { ...route, threadId: 'other-pane' } })],
        'lead',
        route
      )
    ).toBe(false)
    expect(pendingApprovalForConversation([], 'lead', route)).toBe(false)
    expect(pendingApprovalForConversation([{ request: null }, null, 'x'], 'lead', route)).toBe(
      false
    )
    expect(
      pendingApprovalForConversation(
        [
          {
            request: {
              request: {
                sessionId: getAgentSessionKey(route),
                route,
                action: 'creative.invoke',
                target: { id: 'image_gen' },
                input: { conversationId: 'lead' }
              }
            }
          }
        ],
        'lead',
        route
      )
    ).toBe(true)
  })

  it('has every /fork word in both locales', () => {
    for (const locale of [en, zh]) {
      expect(locale.chat.agent_fork.forked).toBeTruthy()
      expect(locale.chat.agent_fork.busy).toBeTruthy()
      expect(locale.chat.agent_fork.approval_pending).toBeTruthy()
      expect(locale.chat.agent_fork.failed).toBeTruthy()
      expect(locale.chat.agent_fork.invalid_message).toBeTruthy()
      expect(locale.chat.agent_fork.usage).toBeTruthy()
      expect(locale.chat.composer_suggestions.command_fork).toBeTruthy()
      expect(locale.chat.composer_suggestions.hint_fork).toBeTruthy()
    }
  })
})
