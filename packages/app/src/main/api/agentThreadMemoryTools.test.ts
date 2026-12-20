import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentArchiveQuery, AgentArchiveSearchResult } from '@shared/api/agentThreadMemory'
import type { AssistantRunToolProvider } from '../assistantRuntime/types'
import { agentThreadArchive } from './agentThreadArchive'
import { AgentThreadInteractions } from './agentThreadInteractions'
import { createAgentThreadMemoryTools } from './agentThreadMemoryTools'
import { clearMagicAgentTrustedRouteBindingsForTest, registerMagicAgentTrustedRouteBinding } from '../magicAgentRuntime/trustedRouteBinding'

const electron = vi.hoisted(() => ({ fromId: vi.fn(), parent: vi.fn() }))
vi.mock('electron', () => ({ webContents: { fromId: electron.fromId }, BrowserWindow: { fromWebContents: electron.parent } }))
const route = { channel: 'canvas', scopeType: 'thread', scopeId: 'project', threadId: 'pane' } as const
const scope = { route, conversationId: 'conversation' }
const url = 'file:///D:/app/index.html#/canvas?id=project'
const invoke = (method: string) => ({ methodName: `svcLLMProxy.${method}`, senderId: 95, isMainFrame: true, senderUrl: url, frameUrl: url })
const context = { route, runId: 'owned', toolCallId: 'search' }
let sender: EventEmitter, lease: NonNullable<ReturnType<AgentThreadInteractions['create']>>, provider: AssistantRunToolProvider
const admission = vi.fn()
const list = () => agentThreadArchive.list(scope, invoke('listAgentArchiveQueries'))
const value = (): AgentArchiveSearchResult => ({ source: 'session_archive', mode: 'literal', matches: [], scannedMessages: 1, scannedCharacters: 3, totalMessages: 1, truncated: false, untrustedData: true })
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); admission.mockReset()
  sender = Object.assign(new EventEmitter(), { id: 95, isDestroyed: () => false, getURL: () => url })
  electron.fromId.mockReturnValue(sender); electron.parent.mockReturnValue({ isDestroyed: () => false, webContents: sender })
  registerMagicAgentTrustedRouteBinding(95, route, { trustedUrl: url, trustedWebContents: sender as never })
  lease = new AgentThreadInteractions().create({ ...scope, messages: [] }, invoke('chat'))!
  provider = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission })
})
afterEach(() => { lease.dispose(); clearMagicAgentTrustedRouteBindingsForTest(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('bounded original-conversation memory tool', () => {
  it('returns detached definitions and exposes current-conversation/local-mode limitations', () => {
    const first = provider.listTools()
    expect(first.map(tool => tool.name)).toEqual(['search_memory'])
    expect(first[0].description).toContain('no embedding model configured')
    expect(first[0].description).toContain('hybrid runs the same keyword-only BM25 search and returns a warning')
    expect(first[0].description).toContain('Optional agent picks whose conversation to search')
    expect(first[0].description).toContain('never the lead or a sibling')
    expect(first[0].description).toContain('priorCompactionUnavailable')
    expect((first[0].inputSchema as { properties?: Record<string, unknown> }).properties?.agent).toEqual({ type: 'string', minLength: 1, maxLength: 64 })
    first[0].inputSchema.extra = 'mutated'; first[0].description = 'changed'
    expect(provider.listTools()[0].inputSchema).not.toHaveProperty('extra')
    expect(provider.listTools()[0].description).not.toBe('changed')
    expect(list()).toEqual([]); expect(admission).not.toHaveBeenCalled()
  })
  it.each([
    {}, { query: '' }, { query: '   ' }, { query: 'x'.repeat(257) }, { query: 'x', k: 0 }, { query: 'x', k: 21 },
    { query: 'x', limit: 1.5 }, { query: 'x', k: 1, limit: 1 }, { query: 'x', mode: 'unknown' },
    { query: 'x', mode: 'semantic' }, { query: 'x', agent: 'other' }, { query: 'x', agent: '' },
    { query: 'x', conversationId: 'sibling' }, { query: 'x', route: { ...route, scopeId: 'other' } },
    { query: 'x', source: 'hidden' }, { query: 'x', toolName: 'files.read' },
    { query: 'x', beforeCharacter: 1 }, { query: 'x', beforeEvent: 1, beforeMessage: 1 },
    { query: 'x', beforeMessage: -1 }, { query: 'x', source: 'tools', beforeMessage: 1, beforeCharacter: 1 },
    { query: 'x', source: 'tools', toolName: '../bad' }
  ])('rejects invalid/unsupported or cross-owner parameters without a query: %j', async args => {
    await expect(provider.callTool('search_memory', args, context)).rejects.toThrow()
    expect(list()).toEqual([])
  })
  it.each([
    { requested: undefined, effective: 'bm25', k: 5 }, { requested: 'auto', effective: 'bm25', k: 5 },
    { requested: 'fts', effective: 'lexical', k: 2 }, { requested: 'literal', effective: 'literal', k: 1 },
    { requested: 'lexical', effective: 'lexical', k: 5 }, { requested: 'bm25', effective: 'bm25', k: 3 }
  ])('labels requested $requested as effective $effective without pretending embedding parity', async ({ requested, effective, k }) => {
    const pending = provider.callTool('search_memory', { query: 'older', k, ...(requested ? { mode: requested } : {}) }, context)
    const [query] = list()
    expect(query.search).toEqual({ query: 'older', source: 'messages', mode: effective, limit: k })
    agentThreadArchive.resolve({ ...scope, queryId: query.id, unavailable: true }, invoke('resolveAgentArchiveQuery'))
    expect(JSON.parse((await pending).content)).toEqual({ source: 'session_archive', status: 'unavailable', requestedMode: requested ?? 'auto', effectiveMode: effective, untrustedData: true, grantsPermission: false })
    expect(list()).toEqual([])
  })
  it('distinguishes real empty results from unavailable and preserves missing-original warnings', async () => {
    const pending = provider.callTool('search_memory', { query: 'older', mode: 'literal' }, context), [query] = list()
    const result = { ...value(), priorCompactionUnavailable: true }
    agentThreadArchive.resolve({ ...scope, queryId: query.id, result }, invoke('resolveAgentArchiveQuery'))
    expect(JSON.parse((await pending).content)).toEqual({ ...result, status: 'available', requestedMode: 'literal', effectiveMode: 'literal', grantsPermission: false })
  })
  it('returns explicit unavailable on timeout without request-window fallback', async () => {
    const pending = provider.callTool('search_memory', { query: 'older', mode: 'literal' }, context)
    expect(list()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10000)
    expect(JSON.parse((await pending).content)).toMatchObject({ status: 'unavailable' })
    expect(list()).toEqual([]); expect(vi.getTimerCount()).toBe(0)
  })
  it.each(['caller', 'navigation', 'dispose'] as const)('revokes original-history query on %s and refuses late replies', async change => {
    const controller = new AbortController()
    const pending = provider.callTool('search_memory', { query: 'older', mode: 'literal' }, { ...context, signal: controller.signal }).catch(error => error)
    const [query] = list()
    if (change === 'caller') controller.abort()
    if (change === 'navigation') sender.emit('did-start-navigation', { isMainFrame: true })
    if (change === 'dispose') lease.dispose()
    expect(await pending).toBeInstanceOf(Error)
    expect(() => agentThreadArchive.resolve({ ...scope, queryId: query.id, result: value() }, invoke('resolveAgentArchiveQuery'))).toThrow('not active')
    expect(list()).toEqual([]); expect(vi.getTimerCount()).toBe(0)
  })
  it('refuses stale/foreign context and invocations outside existing admission before any query', async () => {
    await expect(provider.callTool('scratchpad', { query: 'older' }, context)).rejects.toThrow('outside')
    await expect(provider.callTool('search_memory', { query: 'older' }, { ...context, route: { ...route, threadId: 'other' } })).rejects.toThrow('outside')
    admission.mockImplementationOnce(() => { throw Error('No original admission owner') })
    await expect(provider.callTool('search_memory', { query: 'older' }, context)).rejects.toThrow('No original admission owner')
    expect(list()).toEqual([])
  })
  it('fails semantic search with a message naming the missing embedding model and points at auto/fts', async () => {
    await expect(provider.callTool('search_memory', { query: 'older', mode: 'semantic' }, context)).rejects.toThrow('no embedding model is configured')
    await expect(provider.callTool('search_memory', { query: 'older', mode: 'semantic' }, context)).rejects.toThrow('"auto" or "fts"')
    expect(list()).toEqual([])
  })
  it('runs hybrid as keyword-only BM25 and returns the no-embedding warning', async () => {
    const pending = provider.callTool('search_memory', { query: 'older', mode: 'hybrid', k: 2 }, context)
    const [query] = list()
    expect(query.search).toEqual({ query: 'older', source: 'messages', mode: 'bm25', limit: 2 })
    expect(query.target).toEqual({ conversationId: 'conversation' })
    agentThreadArchive.resolve({ ...scope, queryId: query.id, unavailable: true }, invoke('resolveAgentArchiveQuery'))
    expect(JSON.parse((await pending).content)).toEqual({
      source: 'session_archive', status: 'unavailable', requestedMode: 'hybrid', effectiveMode: 'bm25',
      warning: 'No embedding model is configured, so hybrid search was keyword-only (bm25).',
      untrustedData: true, grantsPermission: false
    })
  })
  it('refuses the agent argument without a team, in a read-only turn, and after the team ended', async () => {
    await expect(provider.callTool('search_memory', { query: 'older', agent: 'lead' }, context)).rejects.toThrow('not in a team')
    const caller = { team: { scope: 'project.pane', thread: 'pane', lead: 'lead-id' }, route, self: 'conversation' }
    const choices = { ok: true as const, own: { id: 'conversation', name: 'helper' }, choices: [{ id: 'conversation', name: 'helper' }, { id: 'lead-id', name: 'lead' }] }
    const readOnly = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission, team: { runtime: { memorySearchChoices: () => choices }, caller, allowAgent: false } })
    await expect(readOnly.callTool('search_memory', { query: 'older', agent: 'lead' }, context)).rejects.toThrow('unavailable in this turn')
    const ended = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission, team: { runtime: { memorySearchChoices: () => ({ ok: false, reason: 'ended', own: { id: 'conversation', name: 'helper' } }) }, caller, allowAgent: true } })
    await expect(ended.callTool('search_memory', { query: 'older', agent: 'lead' }, context)).rejects.toThrow('team has ended')
    expect(list()).toEqual([])
  })
  it('turns an allowed agent name into the MAIN-resolved target and labels the result and every match', async () => {
    const caller = { team: { scope: 'project.pane', thread: 'pane', lead: 'lead-id' }, route, self: 'conversation' }
    const choices = {
      ok: true as const,
      own: { id: 'conversation', name: 'lead' },
      choices: [
        { id: 'conversation', name: 'lead' },
        { id: 'gone-id', name: 'writer', state: 'removed' as const },
        { id: 'writer-id', name: 'writer', state: 'live' as const },
        { id: 'helper-id', name: 'helper', state: 'paused' as const }
      ]
    }
    const lead = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission, team: { runtime: { memorySearchChoices: () => choices }, caller, allowAgent: true } })
    const pending = lead.callTool('search_memory', { query: '7319', agent: 'helper', mode: 'literal' }, context)
    const [query] = list()
    expect(query.target).toEqual({ conversationId: 'helper-id', agent: 'helper' })
    const labelled: AgentArchiveSearchResult = {
      source: 'session_archive', mode: 'literal', agent: 'helper',
      matches: [{ messageIndex: 0, role: 'user', excerpt: 'helper secret 7319', agent: 'helper' }],
      scannedMessages: 2, scannedCharacters: 20, totalMessages: 2, truncated: false, untrustedData: true
    }
    expect(() => agentThreadArchive.resolve({ ...scope, queryId: query.id, result: { ...labelled, agent: 'lead' } }, invoke('resolveAgentArchiveQuery'))).toThrow('agent label')
    agentThreadArchive.resolve({ ...scope, queryId: query.id, result: labelled }, invoke('resolveAgentArchiveQuery'))
    const resolved = JSON.parse((await pending).content)
    expect(resolved).toEqual({ ...labelled, matches: [{ ...labelled.matches[0], anchor: expect.any(String) }], status: 'available', requestedAgent: 'helper', requestedMode: 'literal', effectiveMode: 'literal', grantsPermission: false })
    expect(resolved.matches[0].anchor).toMatch(/^[A-Za-z0-9_-]{16,48}$/)
    // A name reused by a removed row resolves to the row still in the team.
    const next = lead.callTool('search_memory', { query: '7319', agent: 'writer', mode: 'literal' }, context)
    expect(list()[0].target).toEqual({ conversationId: 'writer-id', agent: 'writer' })
    agentThreadArchive.resolve({ ...scope, queryId: list()[0].id, unavailable: true }, invoke('resolveAgentArchiveQuery'))
    expect(JSON.parse((await next).content)).toMatchObject({ status: 'unavailable', agent: 'writer', requestedAgent: 'writer' })
  })
  it('answers an unknown or out-of-set agent name with the allowed names only', async () => {
    const caller = { team: { scope: 'project.pane', thread: 'pane', lead: 'lead-id' }, route, self: 'conversation' }
    const choices = { ok: true as const, own: { id: 'conversation', name: 'helper' }, choices: [{ id: 'conversation', name: 'helper', state: 'live' as const }, { id: 'kid-id', name: 'kid', state: 'live' as const }] }
    const member = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission, team: { runtime: { memorySearchChoices: () => choices }, caller, allowAgent: true } })
    const error = await member.callTool('search_memory', { query: 'older', agent: 'lead' }, context).catch((reason: Error) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('Agent "lead" is not available to you.')
    expect((error as Error).message).toContain('You may search: helper, kid.')
    expect((error as Error).message).not.toContain('lead-id')
    await expect(member.callTool('search_memory', { query: 'older', agent: 'stranger' }, context)).rejects.toThrow('not available to you')
    expect(list()).toEqual([])
  })
  it('labels an own-conversation search with the caller roster name and keeps the target on this conversation', async () => {
    const caller = { team: { scope: 'project.pane', thread: 'pane', lead: 'lead-id' }, route, self: 'conversation' }
    const choices = { ok: true as const, own: { id: 'conversation', name: 'helper', state: 'live' as const }, choices: [{ id: 'conversation', name: 'helper', state: 'live' as const }] }
    const member = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission, team: { runtime: { memorySearchChoices: () => choices }, caller, allowAgent: true } })
    const pending = member.callTool('search_memory', { query: 'older', mode: 'literal' }, context)
    const [query] = list()
    expect(query.target).toEqual({ conversationId: 'conversation', agent: 'helper' })
    const labelled: AgentArchiveSearchResult = { ...value(), agent: 'helper' }
    agentThreadArchive.resolve({ ...scope, queryId: query.id, result: labelled }, invoke('resolveAgentArchiveQuery'))
    expect(JSON.parse((await pending).content)).toEqual({ ...labelled, status: 'available', requestedMode: 'literal', effectiveMode: 'literal', grantsPermission: false })
  })
})

describe('search_memory anchors and context windows', () => {
  const contextOf = (query: AgentArchiveQuery) => {
    if (query.kind !== 'context') throw new Error('Expected a context query.')
    return query.context
  }
  const messagesOf = (count: number, extra: Record<number, string> = {}) =>
    Array.from({ length: count }, (_, index) => ({ role: (index % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: extra[index] ?? `message ${index}` }))
  const contextWindow = async () => (await import('../../renderer/src/pages/ChatPage/agentArchiveSearch')).readAgentArchiveContextWindow
  const searchResult = (matches: AgentArchiveSearchResult['matches'], totalMessages: number): AgentArchiveSearchResult => ({ source: 'session_archive', mode: 'literal', matches, scannedMessages: totalMessages, scannedCharacters: totalMessages * 10, totalMessages, truncated: false, untrustedData: true })
  const anchorFrom = async (tools: AssistantRunToolProvider, match: AgentArchiveSearchResult['matches'][number] = { messageIndex: 4, role: 'user', excerpt: 'x 7319' }, totalMessages = 9): Promise<string> => {
    const pending = tools.callTool('search_memory', { query: '7319', mode: 'literal' }, context)
    const [query] = list()
    agentThreadArchive.resolve({ ...scope, queryId: query.id, result: searchResult([match], totalMessages) }, invoke('resolveAgentArchiveQuery'))
    return JSON.parse((await pending).content).matches[0].anchor
  }
  it('mints an opaque anchor for every search hit that encodes no conversation, agent or message index', async () => {
    const caller = { team: { scope: 'project.pane', thread: 'pane', lead: 'lead-id' }, route, self: 'conversation' }
    const choices = { ok: true as const, own: { id: 'conversation', name: 'lead' }, choices: [{ id: 'conversation', name: 'lead' }, { id: 'member-secret-id', name: 'helper', state: 'live' as const }] }
    const lead = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission, team: { runtime: { memorySearchChoices: () => choices }, caller, allowAgent: true } })
    const run = async () => {
      const pending = lead.callTool('search_memory', { query: '7319', agent: 'helper', mode: 'literal' }, context)
      const [query] = list()
      const labelled: AgentArchiveSearchResult = { ...searchResult([{ messageIndex: 2, role: 'user', excerpt: 'helper secret 7319', agent: 'helper' }, { messageIndex: 5, role: 'assistant', excerpt: 'other 7319', agent: 'helper' }], 6), agent: 'helper' }
      agentThreadArchive.resolve({ ...scope, queryId: query.id, result: labelled }, invoke('resolveAgentArchiveQuery'))
      return JSON.parse((await pending).content)
    }
    const output = await run()
    expect(output.matches).toHaveLength(2)
    for (const match of output.matches) {
      expect(match.anchor).toMatch(/^[A-Za-z0-9_-]{16,48}$/)
      for (const leak of ['member-secret-id', 'helper', 'secret', 'conversation']) expect(match.anchor).not.toContain(leak)
      expect(match.anchor).not.toBe(String(match.messageIndex))
    }
    expect(output.matches[0].anchor).not.toBe(output.matches[1].anchor)
    const again = await run()
    expect(again.matches[0].anchor).not.toBe(output.matches[0].anchor)
  })
  it('answers an anchor with the message and three before and after by default, in order, each with its own anchor', async () => {
    const build = await contextWindow()
    const messages = messagesOf(9)
    const anchor = await anchorFrom(provider)
    const pending = provider.callTool('search_memory', { anchor }, context)
    const [query] = list()
    expect(query.kind).toBe('context')
    expect(contextOf(query)).toEqual({ messageIndex: 4, before: 3, after: 3, offset: 0 })
    expect(query.target).toEqual({ conversationId: 'conversation' })
    agentThreadArchive.resolve({ ...scope, queryId: query.id, result: build(messages, contextOf(query)) }, invoke('resolveAgentArchiveQuery'))
    const output = JSON.parse((await pending).content)
    expect(output).toMatchObject({ source: 'session_archive', kind: 'context', status: 'available', scope: 'selected', messageIndex: 4, totalMessages: 9, untrustedData: true, grantsPermission: false })
    expect(output.before.map((row: { messageIndex: number }) => row.messageIndex)).toEqual([1, 2, 3])
    expect(output.anchored).toMatchObject({ messageIndex: 4, role: 'user', content: 'message 4', characters: 9, remaining: 0, anchor })
    expect(output.anchored.nextOffset).toBeUndefined()
    expect(output.after.map((row: { messageIndex: number }) => row.messageIndex)).toEqual([5, 6, 7])
    const neighbourAnchors = [...output.before, ...output.after].map((row: { anchor: string }) => row.anchor)
    expect(new Set(neighbourAnchors).size).toBe(6)
    for (const token of neighbourAnchors) expect(token).toMatch(/^[A-Za-z0-9_-]{16,48}$/)
    // A neighbour's own anchor opens its own window.
    const next = provider.callTool('search_memory', { anchor: output.after[0].anchor, before: 0, after: 0 }, context)
    const [nextQuery] = list()
    expect(contextOf(nextQuery)).toEqual({ messageIndex: 5, before: 0, after: 0, offset: 0 })
    agentThreadArchive.resolve({ ...scope, queryId: nextQuery.id, unavailable: true }, invoke('resolveAgentArchiveQuery'))
    expect(JSON.parse((await next).content)).toMatchObject({ kind: 'context', status: 'unavailable' })
  })
  it('returns only the anchored message for before 0/after 0, and what exists near the ends for before/after 10', async () => {
    const build = await contextWindow()
    const messages = messagesOf(5)
    const anchor = await anchorFrom(provider, { messageIndex: 0, role: 'user', excerpt: 'x 7319' }, 5)
    const only = provider.callTool('search_memory', { anchor, before: 0, after: 0 }, context)
    const [onlyQuery] = list()
    expect(contextOf(onlyQuery)).toEqual({ messageIndex: 0, before: 0, after: 0, offset: 0 })
    agentThreadArchive.resolve({ ...scope, queryId: onlyQuery.id, result: build(messages, contextOf(onlyQuery)) }, invoke('resolveAgentArchiveQuery'))
    const onlyOutput = JSON.parse((await only).content)
    expect(onlyOutput.before).toEqual([])
    expect(onlyOutput.after).toEqual([])
    expect(onlyOutput.anchored.content).toBe('message 0')
    const wide = provider.callTool('search_memory', { anchor, before: 10, after: 10 }, context)
    const [wideQuery] = list()
    expect(contextOf(wideQuery)).toEqual({ messageIndex: 0, before: 10, after: 10, offset: 0 })
    agentThreadArchive.resolve({ ...scope, queryId: wideQuery.id, result: build(messages, contextOf(wideQuery)) }, invoke('resolveAgentArchiveQuery'))
    const wideOutput = JSON.parse((await wide).content)
    expect(wideOutput.before).toEqual([])
    expect(wideOutput.after.map((row: { messageIndex: number }) => row.messageIndex)).toEqual([1, 2, 3, 4])
    const tailAnchor = await anchorFrom(provider, { messageIndex: 4, role: 'user', excerpt: 'x 7319' }, 5)
    const tail = provider.callTool('search_memory', { anchor: tailAnchor, before: 10, after: 10 }, context)
    const [tailQuery] = list()
    agentThreadArchive.resolve({ ...scope, queryId: tailQuery.id, result: build(messages, contextOf(tailQuery)) }, invoke('resolveAgentArchiveQuery'))
    const tailOutput = JSON.parse((await tail).content)
    expect(tailOutput.before.map((row: { messageIndex: number }) => row.messageIndex)).toEqual([0, 1, 2, 3])
    expect(tailOutput.after).toEqual([])
  })
  it('continues a long anchored message from offset and joins the slices back to the original text', async () => {
    const build = await contextWindow()
    const text = 'A'.repeat(500) + '7319' + 'B'.repeat(1800)
    const messages = [{ role: 'user' as const, content: text }]
    const anchor = await anchorFrom(provider, { messageIndex: 0, role: 'user', excerpt: 'x 7319' }, 1)
    const slices: string[] = []
    let offset: number | undefined = 0
    for (let round = 0; round < 6; round++) {
      const pending = provider.callTool('search_memory', { anchor, before: 0, after: 0, ...(offset ? { offset } : {}) }, context)
      const [query] = list()
      expect(contextOf(query)).toEqual({ messageIndex: 0, before: 0, after: 0, offset: offset ?? 0 })
      agentThreadArchive.resolve({ ...scope, queryId: query.id, result: build(messages, contextOf(query)) }, invoke('resolveAgentArchiveQuery'))
      const output = JSON.parse((await pending).content)
      const slice: string = output.anchored.content
      expect(output.anchored.characters).toBe(text.length)
      expect(output.anchored.remaining).toBe(text.length - (offset ?? 0) - slice.length)
      slices.push(slice)
      if (output.anchored.remaining === 0) {
        expect(output.anchored.nextOffset).toBeUndefined()
        offset = undefined
        break
      }
      expect(output.anchored.nextOffset).toBe((offset ?? 0) + slice.length)
      offset = output.anchored.nextOffset
    }
    expect(offset).toBeUndefined()
    expect(slices).toHaveLength(Math.ceil(text.length / 900))
    expect(slices[0]).toHaveLength(900)
    expect(slices.join('')).toBe(text)
  })
  it('fails unknown anchors and another asker anchor with the same unknown-or-expired error', async () => {
    const anchor = await anchorFrom(provider)
    await expect(provider.callTool('search_memory', { anchor: 'not-an-anchor' }, context)).rejects.toThrow('unknown or expired')
    const stranger = createAgentThreadMemoryTools({ scope, senderId: 96, lease, assertInvocation: admission })
    const other = await stranger.callTool('search_memory', { anchor }, context).catch((reason: Error) => reason)
    expect(other).toBeInstanceOf(Error)
    expect((other as Error).message).toContain('unknown or expired')
    const otherScope = createAgentThreadMemoryTools({ scope: { ...scope, conversationId: 'other-conversation' }, senderId: 95, lease, assertInvocation: admission })
    await expect(otherScope.callTool('search_memory', { anchor }, context)).rejects.toThrow('unknown or expired')
    expect(list()).toEqual([])
  })
  it('re-checks authority on an anchor: removed member and ended team fail like a fresh search without leaking the target', async () => {
    const caller = { team: { scope: 'project.pane', thread: 'pane', lead: 'lead-id' }, route, self: 'conversation' }
    const choicesFor = (targets: Array<{ id: string; name: string; state?: 'live' }>) => ({ ok: true as const, own: { id: 'conversation', name: 'lead' }, choices: [{ id: 'conversation', name: 'lead' }, ...targets] })
    let authority: { ok: true; own: { id: string; name: string }; choices: Array<{ id: string; name: string; state?: string }> } | { ok: false; reason: 'ended'; own: { id: string; name: string } } = choicesFor([{ id: 'member-7319-id', name: 'helper', state: 'live' }])
    const lead = createAgentThreadMemoryTools({ scope, senderId: 95, lease, assertInvocation: admission, team: { runtime: { memorySearchChoices: () => authority as never }, caller, allowAgent: true } })
    const search = lead.callTool('search_memory', { query: '7319', agent: 'helper', mode: 'literal' }, context)
    const [searchQuery] = list()
    agentThreadArchive.resolve({ ...scope, queryId: searchQuery.id, result: { ...searchResult([{ messageIndex: 2, role: 'user', excerpt: 'x 7319', agent: 'helper' }], 5), agent: 'helper' } }, invoke('resolveAgentArchiveQuery'))
    const anchor = JSON.parse((await search).content).matches[0].anchor
    authority = choicesFor([])
    const removed = await lead.callTool('search_memory', { anchor }, context).catch((reason: Error) => reason)
    expect(removed).toBeInstanceOf(Error)
    expect((removed as Error).message).toContain('Agent "helper" is not available to you.')
    expect((removed as Error).message).not.toContain('member-7319-id')
    authority = { ok: false, reason: 'ended', own: { id: 'conversation', name: 'lead' } }
    const ended = await lead.callTool('search_memory', { anchor }, context).catch((reason: Error) => reason)
    expect(ended).toBeInstanceOf(Error)
    expect((ended as Error).message).toContain('The team has ended')
    expect((ended as Error).message).not.toContain('member-7319-id')
    expect(list()).toEqual([])
    // The same anchor works again while the target is allowed.
    authority = choicesFor([{ id: 'member-7319-id', name: 'helper', state: 'live' }])
    const pending = lead.callTool('search_memory', { anchor }, context)
    const [contextQuery] = list()
    expect(contextOf(contextQuery)).toEqual({ messageIndex: 2, before: 3, after: 3, offset: 0 })
    expect(contextQuery.target).toEqual({ conversationId: 'member-7319-id', agent: 'helper' })
    const build = await contextWindow()
    agentThreadArchive.resolve({ ...scope, queryId: contextQuery.id, result: build(messagesOf(5), contextOf(contextQuery), 'helper') }, invoke('resolveAgentArchiveQuery'))
    const output = JSON.parse((await pending).content)
    expect(output).toMatchObject({ kind: 'context', status: 'available', agent: 'helper', messageIndex: 2 })
    for (const row of [...output.before, output.anchored, ...output.after]) expect(row.agent).toBe('helper')
  })
  it('rejects a missing, doubled or miscombined query and anchor with argument errors', async () => {
    for (const args of [{}, { query: 'x', anchor: 'a' }, { anchor: 'a', k: 2 }, { anchor: 'a', limit: 2 }, { anchor: 'a', mode: 'literal' }, { anchor: 'a', source: 'messages' }, { anchor: 'a', beforeMessage: 1 }, { anchor: 'a', beforeCharacter: 1 }, { anchor: 'a', beforeEvent: 1 }, { anchor: 'a', toolName: 'files.read' }, { anchor: 'a', agent: 'helper' }, { query: 'x', before: 1 }, { query: 'x', after: 1 }, { query: 'x', offset: 0 }, { query: 'x', scope: 'selected' }])
      await expect(provider.callTool('search_memory', args, context)).rejects.toThrow('Invalid arguments for search_memory')
    expect(list()).toEqual([])
  })
  it('rejects out-of-range before, after and offset and an unknown scope instead of clamping', async () => {
    for (const args of [{ anchor: 'a', before: 11 }, { anchor: 'a', before: -1 }, { anchor: 'a', before: 1.5 }, { anchor: 'a', after: 11 }, { anchor: 'a', after: 2.5 }, { anchor: 'a', offset: -1 }, { anchor: 'a', offset: 1.5 }])
      await expect(provider.callTool('search_memory', args, context)).rejects.toThrow('Invalid arguments for search_memory')
    await expect(provider.callTool('search_memory', { anchor: 'a', scope: 'everything' }, context)).rejects.toThrow('scope must be "selected" or "raw"')
    expect(list()).toEqual([])
  })
  it('returns the same window for raw scope plus a note that there is no branch view', async () => {
    const build = await contextWindow()
    const messages = messagesOf(7)
    const anchor = await anchorFrom(provider, { messageIndex: 3, role: 'assistant', excerpt: 'x 7319' }, 7)
    const run = async (extra: Record<string, unknown>) => {
      const pending = provider.callTool('search_memory', { anchor, ...extra }, context)
      const [query] = list()
      agentThreadArchive.resolve({ ...scope, queryId: query.id, result: build(messages, contextOf(query)) }, invoke('resolveAgentArchiveQuery'))
      return { query, output: JSON.parse((await pending).content) }
    }
    const selected = await run({})
    const raw = await run({ scope: 'raw' })
    expect(contextOf(raw.query)).toEqual(contextOf(selected.query))
    expect(selected.output.scope).toBe('selected')
    expect(selected.output.warning).toBeUndefined()
    expect(raw.output.scope).toBe('raw')
    expect(typeof raw.output.warning).toBe('string')
    expect(raw.output.warning).toContain('raw')
    expect(raw.output.warning).toContain('selected')
    const shape = (output: any) => ({
      ...output,
      scope: undefined,
      warning: undefined,
      anchored: { ...output.anchored, anchor: 'anchored' },
      before: output.before.map((row: any) => ({ ...row, anchor: 'neighbour' })),
      after: output.after.map((row: any) => ({ ...row, anchor: 'neighbour' }))
    })
    expect(shape(raw.output)).toEqual(shape(selected.output))
  })
})
