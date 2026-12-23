import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { AgentRouteLike } from '@shared/agent'
import type { ChatAttachment, ChatMessage } from '@shared/llm/types'
import { buildKtRequest, collectKtUserKeys, createKtUserKey, decideKtSend, isKtOn } from './ktSend'

const canvasRoute: AgentRouteLike = { channel: 'canvas', scopeType: 'thread', scopeId: 'p1' }
const otherRoute: AgentRouteLike = { channel: 'generic', scopeType: 'dm', scopeId: 's1' }

const ktConfig = (enabled: boolean | undefined): Config => ({
  ...DEFAULT_CONFIG,
  project_trace_config: {
    ...DEFAULT_CONFIG.project_trace_config,
    enable_agent_kohakuterrarium: enabled
  }
})

const imageAttachment = (name: string): ChatAttachment => ({
  type: 'image',
  url: `data:image/png;base64,${name}`
})

const userMessage = (
  content: string,
  options: { ktUserKey?: string; attachments?: ChatAttachment[] } = {}
): ChatMessage => ({
  role: 'user',
  content,
  ...(options.ktUserKey === undefined ? {} : { ktUserKey: options.ktUserKey }),
  ...(options.attachments === undefined ? {} : { attachments: options.attachments })
})

const assistantMessage = (content: string, ktReply = false): ChatMessage => ({
  role: 'assistant',
  content,
  ...(ktReply ? { ktReply: true } : {})
})

describe('isKtOn', () => {
  it('is on only for a canvas thread route with the flag exactly true', () => {
    expect(isKtOn(ktConfig(true), canvasRoute)).toBe(true)
    expect(isKtOn(ktConfig(false), canvasRoute)).toBe(false)
    expect(isKtOn(ktConfig(undefined), canvasRoute)).toBe(false)
    expect(isKtOn(ktConfig(true), otherRoute)).toBe(false)
    expect(isKtOn(ktConfig(true), undefined)).toBe(false)
    expect(isKtOn(ktConfig(true), { channel: 'canvas', scopeType: 'dm', scopeId: 'p1' })).toBe(
      false
    )
  })
})

describe('createKtUserKey and collectKtUserKeys', () => {
  it('namespaces each key by the session and matches its format', () => {
    const key = createKtUserKey('session-1')
    expect(key).toMatch(/^session-1:[0-9a-f-]{36,}$/)
    const other = createKtUserKey('session-1')
    expect(other).not.toBe(key)
    expect(createKtUserKey('session-2')).toMatch(/^session-2:/)
  })

  it('only counts user messages and treats a foreign or absent key as null', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa' }),
      assistantMessage('a1', true),
      userMessage('u2', { ktUserKey: 'other-session:bbb' }),
      assistantMessage('a2'),
      userMessage('u3'),
      userMessage('u4', { ktUserKey: 'session-1:ddd' })
    ]
    expect(collectKtUserKeys('session-1', messages)).toEqual([
      'session-1:aaa',
      null,
      null,
      'session-1:ddd'
    ])
    expect(collectKtUserKeys('other-session', messages)).toEqual([
      null,
      'other-session:bbb',
      null,
      null
    ])
    expect(collectKtUserKeys('session-1', [])).toEqual([])
  })
})

describe('decideKtSend decision table', () => {
  const baseInput = {
    on: true,
    remote: false,
    sessionId: 'session-1',
    messages: [userMessage('u1', { ktUserKey: 'session-1:aaa' })],
    automatic: false,
    replacesMessages: false,
    hasSkill: false,
    isToolCommand: false,
    attachments: []
  }

  it('answers current for every input when off', () => {
    expect(decideKtSend({ ...baseInput, on: false, remote: true })).toEqual({ kind: 'current' })
    expect(decideKtSend({ ...baseInput, on: false, replacesMessages: true })).toEqual({
      kind: 'current'
    })
    expect(decideKtSend({ ...baseInput, on: false, messages: [userMessage('plain')] })).toEqual({
      kind: 'current'
    })
  })

  it('holds an automatic send when the conversation has KT messages and uses the current agent otherwise', () => {
    expect(decideKtSend({ ...baseInput, automatic: true })).toEqual({ kind: 'hold' })
    const fresh: ChatMessage[] = [userMessage('u1'), assistantMessage('a1')]
    expect(decideKtSend({ ...baseInput, automatic: true, messages: fresh })).toEqual({
      kind: 'current'
    })
    // A foreign key does not count as this conversation's KT history.
    expect(
      decideKtSend({
        ...baseInput,
        automatic: true,
        messages: [userMessage('u1', { ktUserKey: 'other:aaa' })]
      })
    ).toEqual({ kind: 'current' })
  })

  it('refuses in this order: remote, edit, skill, tool_command, attachment, other_agent', () => {
    expect(decideKtSend({ ...baseInput, remote: true })).toEqual({
      kind: 'refuse',
      reason: 'remote'
    })
    expect(decideKtSend({ ...baseInput, remote: true, replacesMessages: true })).toEqual({
      kind: 'refuse',
      reason: 'remote'
    })
    expect(decideKtSend({ ...baseInput, replacesMessages: true })).toEqual({
      kind: 'refuse',
      reason: 'edit'
    })
    expect(decideKtSend({ ...baseInput, hasSkill: true })).toEqual({
      kind: 'refuse',
      reason: 'skill'
    })
    expect(decideKtSend({ ...baseInput, isToolCommand: true })).toEqual({
      kind: 'refuse',
      reason: 'tool_command'
    })
    expect(
      decideKtSend({
        ...baseInput,
        attachments: [{ type: 'file', url: 'data:application/pdf;base64,Q' }]
      })
    ).toEqual({ kind: 'refuse', reason: 'attachment' })
    expect(decideKtSend({ ...baseInput, messages: [userMessage('plain')] })).toEqual({
      kind: 'refuse',
      reason: 'other_agent'
    })
  })

  it('goes to kt for a fresh plain turn with only image attachments', () => {
    expect(decideKtSend({ ...baseInput, attachments: [imageAttachment('QQ')] })).toEqual({
      kind: 'kt'
    })
    expect(decideKtSend(baseInput)).toEqual({ kind: 'kt' })
  })

  it('refuses other_agent even when a later user message has the right key', () => {
    const mixed: ChatMessage[] = [
      userMessage('u1'),
      assistantMessage('a1', true),
      userMessage('u2', { ktUserKey: 'session-1:bbb' })
    ]
    expect(decideKtSend({ ...baseInput, messages: mixed })).toEqual({
      kind: 'refuse',
      reason: 'other_agent'
    })
  })
})

describe('buildKtRequest', () => {
  it('keeps one user key per user message in order and appends the new message', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa' }),
      assistantMessage('a1', true),
      { role: 'system', content: 'sys' },
      userMessage('u2', { ktUserKey: 'session-1:bbb', attachments: [imageAttachment('QQ')] }),
      assistantMessage('a2')
    ]
    const newMessage = userMessage('u3', { ktUserKey: 'session-1:ccc' })
    const built = buildKtRequest({ sessionId: 'session-1', messages, newMessage })
    expect(built.userKeys).toEqual(['session-1:aaa', 'session-1:bbb', 'session-1:ccc'])
    expect(built.messages.map((message) => message.content)).toEqual(['u1', 'u2', 'u3'])
    expect(built.messages.at(-1)).toEqual(newMessage)
  })

  it('strips attachments from user messages before the last kt reply and keeps the rest', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa', attachments: [imageAttachment('A1')] }),
      assistantMessage('a1', true),
      userMessage('u2', { ktUserKey: 'session-1:bbb', attachments: [imageAttachment('A2')] }),
      userMessage('u3', { ktUserKey: 'session-1:ccc', attachments: [imageAttachment('A3')] })
    ]
    const newMessage = userMessage('u4', { ktUserKey: 'session-1:ddd' })
    const built = buildKtRequest({ sessionId: 'session-1', messages, newMessage })
    expect(built.messages[0]?.attachments).toBeUndefined()
    expect(built.messages[1]?.attachments).toEqual([imageAttachment('A2')])
    expect(built.messages[2]?.attachments).toEqual([imageAttachment('A3')])
  })

  it('keeps all attachments when no message carries ktReply', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa', attachments: [imageAttachment('A1')] }),
      assistantMessage('a1'),
      userMessage('u2', { ktUserKey: 'session-1:bbb', attachments: [imageAttachment('A2')] })
    ]
    const newMessage = userMessage('u3', { ktUserKey: 'session-1:ccc' })
    const built = buildKtRequest({ sessionId: 'session-1', messages, newMessage })
    expect(built.messages[0]?.attachments).toEqual([imageAttachment('A1')])
    expect(built.messages[1]?.attachments).toEqual([imageAttachment('A2')])
  })

  it('keeps attachments on user messages after the last kt reply only', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa', attachments: [imageAttachment('A1')] }),
      assistantMessage('a1', true),
      userMessage('u2', { ktUserKey: 'session-1:bbb', attachments: [imageAttachment('A2')] }),
      assistantMessage('a2', true),
      userMessage('u3', { ktUserKey: 'session-1:ccc', attachments: [imageAttachment('A3')] })
    ]
    const newMessage = userMessage('u4', { ktUserKey: 'session-1:ddd' })
    const built = buildKtRequest({ sessionId: 'session-1', messages, newMessage })
    expect(built.messages[0]?.attachments).toBeUndefined()
    expect(built.messages[1]?.attachments).toBeUndefined()
    expect(built.messages[2]?.attachments).toEqual([imageAttachment('A3')])
  })

  it('uses the last kt reply, so a later plain assistant message does not strip', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa', attachments: [imageAttachment('A1')] }),
      assistantMessage('a1', true),
      assistantMessage('plain agent answer'),
      userMessage('u2', { ktUserKey: 'session-1:bbb', attachments: [imageAttachment('A2')] })
    ]
    const newMessage = userMessage('u3', { ktUserKey: 'session-1:ccc' })
    const built = buildKtRequest({ sessionId: 'session-1', messages, newMessage })
    expect(built.messages[0]?.attachments).toBeUndefined()
    expect(built.messages[1]?.attachments).toEqual([imageAttachment('A2')])
  })

  it('sends user messages only, so a picture in an answer never counts', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa' }),
      { ...assistantMessage('a1', true), attachments: [imageAttachment('ANSWER')] },
      { role: 'system', content: 'sys' },
      { ...assistantMessage('a2'), attachments: [imageAttachment('ANSWER')] }
    ]
    const newMessage = userMessage('u2', { ktUserKey: 'session-1:bbb' })
    const built = buildKtRequest({ sessionId: 'session-1', messages, newMessage })
    expect(built.messages.every((message) => message.role === 'user')).toBe(true)
    expect(built.messages).toHaveLength(built.userKeys.length)
    expect(JSON.stringify(built)).not.toContain('ANSWER')
  })

  it.each([
    ['an answer', assistantMessage('a1', true)],
    ['a message without a key', userMessage('u1')],
    [
      'a message with the key of another conversation',
      userMessage('u1', { ktUserKey: 'other:aaa' })
    ]
  ])('refuses %s as the new message', (_label, newMessage) => {
    expect(() => buildKtRequest({ sessionId: 'session-1', messages: [], newMessage })).toThrow(
      'The new message must be a user message with a key of this conversation.'
    )
  })

  it('handles an empty conversation and an empty-attachment new message', () => {
    const newMessage = userMessage('u1', { ktUserKey: 'session-1:aaa' })
    const built = buildKtRequest({ sessionId: 'session-1', messages: [], newMessage })
    expect(built.messages).toEqual([newMessage])
    expect(built.userKeys).toEqual(['session-1:aaa'])
  })

  it('does not modify the passed messages or the new message', () => {
    const messages: ChatMessage[] = [
      userMessage('u1', { ktUserKey: 'session-1:aaa', attachments: [imageAttachment('A1')] }),
      assistantMessage('a1', true)
    ]
    const newMessage = userMessage('u2', { ktUserKey: 'session-1:bbb' })
    const messagesSnapshot = JSON.stringify(messages)
    const newMessageSnapshot = JSON.stringify(newMessage)
    const built = buildKtRequest({ sessionId: 'session-1', messages, newMessage })
    const first = built.messages[0]
    if (first !== undefined && first.role === 'user') first.content = 'mutated'
    const last = built.messages.at(-1)
    if (last !== undefined && last.role === 'user') last.content = 'mutated too'
    expect(JSON.stringify(messages)).toBe(messagesSnapshot)
    expect(JSON.stringify(newMessage)).toBe(newMessageSnapshot)
  })
})
