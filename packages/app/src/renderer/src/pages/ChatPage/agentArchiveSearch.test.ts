import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/api/svcLLMProxy'
import { readAgentArchiveContextWindow, searchAgentSessionArchive } from './agentArchiveSearch'

describe('archive text search over saved raw messages', () => {
  it('finds a message absent from the compacted request without exposing hidden fields', async () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'SECRET_SYSTEM' }, { role: 'user', content: 'Old BLUE specification', hiddenContext: 'SECRET_HIDDEN', attachments: [{ type: 'file', url: 'SECRET_ATTACHMENT' }] }, { role: 'assistant', content: 'Later answer', toolHistory: [{ runId: 'r', toolCallId: 'c', toolName: 'read', args: {}, status: 'completed', content: 'SECRET_TOOL' }] }]
    expect(await searchAgentSessionArchive(messages, { query: 'blue' })).toMatchObject({ source: 'session_archive', mode: 'literal', matches: [{ messageIndex: 1, role: 'user', excerpt: 'Old BLUE specification' }], truncated: false })
    expect((await searchAgentSessionArchive(messages, { query: 'SECRET' })).matches).toEqual([])
    expect(messages[1].hiddenContext).toBe('SECRET_HIDDEN')
  })
  it('pages from recent to older message indexes without regex semantics', async () => {
    const messages: ChatMessage[] = Array.from({ length: 5 }, (_, index) => ({ role: 'user', content: `Literal .* marker-${index}` }))
    const first = await searchAgentSessionArchive(messages, { query: '.*', limit: 2 })
    expect(first.matches.map((match) => match.messageIndex)).toEqual([4, 3])
    expect(first.nextBeforeMessage).toBe(3)
    const second = await searchAgentSessionArchive(messages, { query: '.*', limit: 2, beforeMessage: first.nextBeforeMessage })
    expect(second.matches.map((match) => match.messageIndex)).toEqual([2, 1])
    const third = await searchAgentSessionArchive(messages, { query: '.*', limit: 2, beforeMessage: second.nextBeforeMessage })
    expect(third.matches.map((match) => match.messageIndex)).toEqual([0])
    expect(third.nextBeforeMessage).toBeUndefined()
    expect(third.truncated).toBe(false)
  })
  it('bounds excerpts and scanning and truthfully reports skipped long tails', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'x'.repeat(300000) + 'TAIL_ONLY' }, { role: 'assistant', content: 'keyword ' + 'x'.repeat(2000) }]
    const result = await searchAgentSessionArchive(messages, { query: 'keyword' })
    expect(result.matches[0].excerpt.length).toBeLessThanOrEqual(500)
    expect(result.truncated).toBe(false)
    expect((await searchAgentSessionArchive(messages, { query: 'TAIL_ONLY' })).matches[0].excerpt).toContain('TAIL_ONLY')
  })
  it('continues within a long message when a scan budget is reached and covers chunk-boundary matches', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'OLD_HEAD_TOKEN' + 'x'.repeat(9 * 1024 * 1024) + 'NEW_TAIL_TOKEN' }]
    const first = await searchAgentSessionArchive(messages, { query: 'OLD_HEAD_TOKEN' })
    expect(first.matches).toEqual([])
    expect(first.nextBeforeMessage).toBe(1)
    expect(first.nextBeforeCharacter).toBeGreaterThan(0)
    const second = await searchAgentSessionArchive(messages, { query: 'OLD_HEAD_TOKEN', beforeMessage: first.nextBeforeMessage, beforeCharacter: first.nextBeforeCharacter })
    expect(second.matches[0].excerpt).toContain('OLD_HEAD_TOKEN')
    expect(second.truncated).toBe(false)
    const boundary: ChatMessage[] = [{ role: 'user', content: 'x'.repeat(500) + 'BOUNDARY_TOKEN' + 'x'.repeat(262140) }]
    expect((await searchAgentSessionArchive(boundary, { query: 'BOUNDARY_TOKEN' })).matches[0].excerpt).toContain('BOUNDARY_TOKEN')
  })
  it.each(['İx', 'İ'.repeat(600) + 'TARGET' + 'İ'.repeat(500), '𐐀 text'])('preserves original excerpt offsets for Unicode lowercase in %s', async (text) => {
    const query = text.includes('TARGET') ? 'target' : text.startsWith('İ') ? 'x' : '𐐨'
    const result = await searchAgentSessionArchive([{ role: 'user', content: text }], { query })
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0].excerpt).toContain(text.includes('TARGET') ? 'TARGET' : text.startsWith('İ') ? 'x' : '𐐀')
  })
  it('finds Greek sigma independently of chunk casing context', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'ΟΣ' + 'x'.repeat(262144) }]
    expect((await searchAgentSessionArchive(messages, { query: 'σ' })).matches[0].excerpt).toContain('ΟΣ')
    expect((await searchAgentSessionArchive([{ role: 'user', content: 'ος' }], { query: 'Σ' })).matches[0].excerpt).toContain('ος')
  })
  it('honors cancellation while yielding on long histories', async () => {
    const controller = new AbortController()
    const messages: ChatMessage[] = Array.from({ length: 1000 }, () => ({ role: 'user', content: 'note' }))
    const search = searchAgentSessionArchive(messages, { query: 'missing' }, controller.signal)
    controller.abort()
    await expect(search).rejects.toMatchObject({ name: 'AbortError' })
  })
  it('rejects blank, invalid cursor and unsupported mode-like inputs at the tool boundary', async () => {
    await expect(searchAgentSessionArchive([], { query: ' ' })).rejects.toThrow('Invalid')
    await expect(searchAgentSessionArchive([], { query: 'x', beforeMessage: -1 })).rejects.toThrow('Invalid')
    await expect(searchAgentSessionArchive([], { query: 'x', limit: 21 })).rejects.toThrow('Invalid')
  })
  it('labels the result and every match with the resolved target agent name', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'helper secret 7319' }, { role: 'assistant', content: 'later 7319' }]
    const literal = await searchAgentSessionArchive(messages, { query: '7319' }, undefined, undefined, 'helper')
    expect(literal.agent).toBe('helper')
    expect(literal.matches).toHaveLength(2)
    expect(literal.matches.every((match) => match.agent === 'helper')).toBe(true)
    const bm25 = await searchAgentSessionArchive(messages, { query: '7319', mode: 'bm25' }, undefined, undefined, 'helper')
    expect(bm25.agent).toBe('helper')
    expect(bm25.matches.length).toBeGreaterThan(0)
    expect(bm25.matches.every((match) => match.agent === 'helper')).toBe(true)
    const lexical = await searchAgentSessionArchive(messages, { query: '7319', mode: 'lexical' }, undefined, undefined, 'helper')
    expect(lexical.agent).toBe('helper')
    expect(lexical.matches.length).toBeGreaterThan(0)
    expect(lexical.matches.every((match) => match.agent === 'helper')).toBe(true)
    const plain = await searchAgentSessionArchive(messages, { query: '7319' })
    expect(plain.agent).toBeUndefined()
    expect(plain.matches.every((match) => match.agent === undefined)).toBe(true)
  })
  it('reads an anchored context window with chronological neighbours, clips, offsets and labels', () => {
    const long = 'long ' + 'x'.repeat(2500)
    const messages: ChatMessage[] = [
      { role: 'system', content: 'SECRET_SYSTEM' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: long },
      { role: 'user', content: 'anchored ' + 'y'.repeat(1200) },
      { role: 'assistant', content: 'fourth' },
      { role: 'user', content: 'fifth' }
    ]
    const window = readAgentArchiveContextWindow(messages, { messageIndex: 3, before: 1, after: 1, offset: 0 }, 'helper')
    expect(window).toMatchObject({ source: 'session_archive', kind: 'context', agent: 'helper', messageIndex: 3, totalMessages: 6, untrustedData: true })
    expect(window.messages.map((row) => row.messageIndex)).toEqual([2, 3, 4])
    expect(window.messages.every((row) => row.agent === 'helper')).toBe(true)
    const before = window.messages[0]
    expect(before).toMatchObject({ messageIndex: 2, role: 'assistant', clipped: true, characters: long.length })
    expect(before.content).toHaveLength(900)
    const anchored = window.messages[1]
    expect(anchored.content).toHaveLength(900)
    expect(anchored.characters).toBe(messages[3].content.length)
    expect(anchored.clipped).toBe(true)
    expect(window.anchoredCharacters).toBe(messages[3].content.length)
    expect(window.remaining).toBe(messages[3].content.length - 900)
    expect(window.nextOffset).toBe(900)
    expect(window.messages[2]).toMatchObject({ messageIndex: 4, content: 'fourth', characters: 6 })
    expect(window.messages[2].clipped).toBeUndefined()
    const rest = readAgentArchiveContextWindow(messages, { messageIndex: 3, before: 0, after: 0, offset: 900 })
    expect(rest.messages).toHaveLength(1)
    expect(rest.messages[0].content).toBe(messages[3].content.slice(900))
    expect(rest.remaining).toBe(0)
    expect(rest.nextOffset).toBeUndefined()
    expect(anchored.content + rest.messages[0].content).toBe(messages[3].content)
  })
  it('refuses an unavailable or system anchored message and an invalid window', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'secret' }, { role: 'user', content: 'kept' }]
    expect(() => readAgentArchiveContextWindow(messages, { messageIndex: 0, before: 0, after: 0, offset: 0 })).toThrow('unavailable')
    expect(() => readAgentArchiveContextWindow(messages, { messageIndex: 5, before: 0, after: 0, offset: 0 })).toThrow('unavailable')
    expect(() => readAgentArchiveContextWindow(messages, { messageIndex: 1, before: 11, after: 0, offset: 0 })).toThrow('Invalid archive context request')
    expect(() => readAgentArchiveContextWindow(messages, { messageIndex: 1, before: 0, after: 0, offset: -1 })).toThrow('Invalid archive context request')
    const window = readAgentArchiveContextWindow(messages, { messageIndex: 1, before: 1, after: 1, offset: 0 })
    expect(window.messages.map((row) => row.messageIndex)).toEqual([1])
    expect(window.agent).toBeUndefined()
    expect(window.messages[0].agent).toBeUndefined()
  })
  it('keeps a context window within the result character budget under heavy JSON escaping', () => {
    const messages: ChatMessage[] = Array.from({ length: 25 }, () => ({ role: 'user', content: '\u0001'.repeat(1000) }))
    const window = readAgentArchiveContextWindow(messages, { messageIndex: 12, before: 10, after: 10, offset: 0 })
    expect(window.messages.length).toBeGreaterThan(1)
    expect(JSON.stringify(window).length).toBeLessThanOrEqual(48000)
    expect(window.messages.every((row) => row.content.length <= 900)).toBe(true)
  })
})
