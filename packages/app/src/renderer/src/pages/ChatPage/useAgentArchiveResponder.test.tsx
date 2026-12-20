import React from 'react'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentArchiveContextResult, AgentArchiveQuery, AgentArchiveSearchResult } from '@shared/api/agentThreadMemory'
import type { ChatSession } from './chatStorage'
import { useAgentArchiveResponder } from './useAgentArchiveResponder'

const h = vi.hoisted(() => ({ list: vi.fn(), resolve: vi.fn(), scan: vi.fn(), window: vi.fn() }))
vi.mock('@renderer/utils/windowUtils', () => ({ api: () => ({ svcLLMProxy: { listAgentArchiveQueries: h.list, resolveAgentArchiveQuery: h.resolve } }) }))
vi.mock('./agentArchiveSearch', () => ({ searchAgentSessionArchive: h.scan, readAgentArchiveContextWindow: h.window }))
const route = { channel: 'canvas', scopeType: 'thread', scopeId: 'project', threadId: 'pane' } as const
const session: ChatSession = { id: 'conversation', title: 'Owned', messages: [{ role: 'user', content: 'live text' }], compactedMessages: [{ role: 'assistant', content: 'older retained text' }] }
const query = (): AgentArchiveQuery => ({ id: 'owned-query', expiresAt: Date.now() + 10000, search: { query: 'retained', mode: 'literal' } })
const result = (): AgentArchiveSearchResult => ({ source: 'session_archive', mode: 'literal', matches: [{ messageIndex: 0, role: 'assistant', excerpt: 'older retained text' }], scannedMessages: 2, scannedCharacters: 28, totalMessages: 2, truncated: false, untrustedData: true })
type Props = Parameters<typeof useAgentArchiveResponder>[0]
const props = (): Props => ({ route, session: structuredClone(session), storageScope: 'original-storage', active: true })
function View(input: Props) { useAgentArchiveResponder(input); return <output>Archive responder</output> }
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(accept => { resolve = accept }); return { promise, resolve } }
beforeEach(() => {
  vi.clearAllMocks(); h.list.mockReset().mockResolvedValue({ queries: [query()] }); h.resolve.mockReset().mockResolvedValue({ ok: true }); h.scan.mockReset().mockResolvedValue(result()); h.window.mockReset()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('selected current-conversation original archive responder', () => {
  it('scans only canonical retained+live objects, publishes one bounded result and changes no source', async () => {
    const input = props(), before = structuredClone(input.session)
    const page = render(<View {...input} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledOnce())
    expect(h.list).toHaveBeenCalledWith({ route, conversationId: session.id })
    expect(h.scan).toHaveBeenCalledWith([...(input.session!.compactedMessages || []), ...input.session!.messages], expect.objectContaining({ query: 'retained' }), expect.any(AbortSignal), expect.any(Number))
    expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: session.id, queryId: 'owned-query', result: result() })
    expect(input.session).toEqual(before)
    page.unmount()
  })
  it.each(['inactive', 'ordinary', 'unsafe-conversation', 'missing-session'] as const)('does not request an ineligible %s source', async mode => {
    const input = props()
    if (mode === 'inactive') input.active = false
    if (mode === 'ordinary') input.route = { ...route, channel: 'generic' }
    if (mode === 'unsafe-conversation') input.session = { ...session, id: '../other' }
    if (mode === 'missing-session') input.session = undefined
    render(<View {...input} />); await act(async () => {})
    expect(h.list).not.toHaveBeenCalled(); expect(h.scan).not.toHaveBeenCalled(); expect(h.resolve).not.toHaveBeenCalled()
  })
  it.each(['inactive', 'conversation', 'storage', 'unmount'] as const)('drops a delayed original query after %s without scanning another scope', async change => {
    const pending = deferred<{ queries: AgentArchiveQuery[] }>()
    h.list.mockImplementationOnce(() => pending.promise).mockResolvedValue({ queries: [] })
    const input = props(), page = render(<View {...input} />)
    await waitFor(() => expect(h.list).toHaveBeenCalledOnce())
    if (change === 'unmount') page.unmount()
    else page.rerender(<View {...input} active={change !== 'inactive'} storageScope={change === 'storage' ? 'new-storage' : input.storageScope} session={change === 'conversation' ? { ...session, id: 'sibling' } : input.session} />)
    await act(async () => { pending.resolve({ queries: [query()] }) })
    expect(h.scan).not.toHaveBeenCalled(); expect(h.resolve).not.toHaveBeenCalled()
  })
  it('aborts pending scan on Stop/inactivation and never publishes its late result or unavailable fallback', async () => {
    const pending = deferred<AgentArchiveSearchResult>(); h.scan.mockImplementationOnce(() => pending.promise)
    const input = props(), page = render(<View {...input} />)
    await waitFor(() => expect(h.scan).toHaveBeenCalledOnce())
    const signal: AbortSignal = h.scan.mock.calls[0][2]
    page.rerender(<View {...input} active={false} />)
    expect(signal.aborted).toBe(true)
    await act(async () => { pending.resolve(result()) })
    expect(h.resolve).not.toHaveBeenCalled()
  })
  it('never publishes a discarded live suffix if the same conversation is edited while scanning', async () => {
    const pending = deferred<AgentArchiveSearchResult>(); h.scan.mockImplementationOnce(() => pending.promise)
    const input = props(), page = render(<View {...input} />)
    await waitFor(() => expect(h.scan).toHaveBeenCalledOnce())
    page.rerender(<View {...input} session={{ ...session, messages: [{ role: 'user', content: 'edited current branch; old suffix discarded' }] }} />)
    await act(async () => { pending.resolve(result()) })
    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: session.id, queryId: 'owned-query', unavailable: true }))
    expect(h.resolve).toHaveBeenCalledOnce()
  })

  it('marks old discarded compacted history as unavailable without fabricating original messages', async () => {
    const input = props()
    input.session = { ...session, compactedMessages: undefined, contextCompression: { summary: 'Old summary, not original evidence', coveredMessageCount: 9, sourceHash: 'old', estimatedSourceTokens: 100, estimatedSummaryTokens: 10, updatedAt: 1 } }
    h.scan.mockResolvedValue({ ...result(), matches: [], totalMessages: 1 })
    render(<View {...input} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledOnce())
    expect(h.scan.mock.calls[0][0]).toEqual(session.messages)
    expect(h.resolve.mock.calls[0][0].result).toMatchObject({ matches: [], priorCompactionUnavailable: true, untrustedData: true })
  })
  it('reports scan failure as unavailable rather than a successful empty match set', async () => {
    h.scan.mockRejectedValueOnce(Error('scan deadline'))
    render(<View {...props()} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: session.id, queryId: 'owned-query', unavailable: true }))
    expect(h.resolve).toHaveBeenCalledOnce()
  })
  it('does not scan an invalid multi-query response or create a model/history fallback on IPC denial', async () => {
    h.list.mockResolvedValueOnce({ queries: [query(), { ...query(), id: 'other' }] })
    const page = render(<View {...props()} />); await act(async () => {})
    expect(h.scan).not.toHaveBeenCalled(); expect(h.resolve).not.toHaveBeenCalled(); page.unmount()
    h.list.mockRejectedValueOnce(Error('Denied'))
    render(<View {...props()} />); await act(async () => {})
    expect(h.scan).not.toHaveBeenCalled(); expect(h.resolve).not.toHaveBeenCalled()
  })
  it('answers a MAIN-resolved target session loaded in this pane and labels matches with its agent name', async () => {
    const other: ChatSession = { id: 'member-session', title: 'helper', messages: [{ role: 'user', content: 'helper secret 7319' }], teamLeadId: 'conversation' }
    const targetQuery: AgentArchiveQuery = { ...query(), target: { conversationId: 'member-session', agent: 'helper' } }
    h.list.mockReset().mockResolvedValue({ queries: [targetQuery] })
    h.scan.mockReset().mockResolvedValue({ ...result(), agent: 'helper', matches: [{ messageIndex: 0, role: 'user', excerpt: 'helper secret 7319', agent: 'helper' }] })
    render(<View {...props()} sessions={[structuredClone(session), other]} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledOnce())
    expect(h.scan).toHaveBeenCalledWith(other.messages, targetQuery.search, expect.any(AbortSignal), expect.any(Number), 'helper')
    expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: session.id, queryId: 'owned-query', result: expect.objectContaining({ agent: 'helper', matches: [expect.objectContaining({ agent: 'helper' })] }) })
  })
  it('answers unavailable when the target conversation is not loaded in this pane or storage scope', async () => {
    const targetQuery: AgentArchiveQuery = { ...query(), target: { conversationId: 'other-pane-session', agent: 'helper' } }
    h.list.mockReset().mockResolvedValue({ queries: [targetQuery] })
    render(<View {...props()} sessions={[structuredClone(session)]} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: session.id, queryId: 'owned-query', unavailable: true }))
    expect(h.scan).not.toHaveBeenCalled()
  })
  it('refuses an unsafe target conversation id without scanning', async () => {
    const targetQuery: AgentArchiveQuery = { ...query(), target: { conversationId: '../escape', agent: 'helper' } }
    h.list.mockReset().mockResolvedValue({ queries: [targetQuery] })
    render(<View {...props()} sessions={[structuredClone(session)]} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: session.id, queryId: 'owned-query', unavailable: true }))
    expect(h.scan).not.toHaveBeenCalled()
  })
  it('answers a running conversation that is not the displayed one, under its own scope', async () => {
    const other: ChatSession = { id: 'member-session', title: 'helper', messages: [{ role: 'user', content: 'helper secret 7319' }], teamLeadId: 'conversation' }
    const otherQuery: AgentArchiveQuery = { id: 'other-query', expiresAt: Date.now() + 10000, search: { query: '7319', mode: 'literal' }, target: { conversationId: 'member-session', agent: 'helper' } }
    h.list.mockReset().mockImplementation(async (scope: { conversationId: string }) => ({ queries: scope.conversationId === 'member-session' ? [otherQuery] : [] }))
    h.scan.mockReset().mockResolvedValue({ ...result(), agent: 'helper', matches: [{ messageIndex: 0, role: 'user', excerpt: 'helper secret 7319', agent: 'helper' }] })
    render(<View {...props()} sessions={[structuredClone(session), other]} runningSessionIds={new Set(['member-session'])} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledOnce())
    expect(h.list).toHaveBeenCalledWith({ route, conversationId: 'conversation' })
    expect(h.list).toHaveBeenCalledWith({ route, conversationId: 'member-session' })
    expect(h.scan).toHaveBeenCalledWith(other.messages, otherQuery.search, expect.any(AbortSignal), expect.any(Number), 'helper')
    expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: 'member-session', queryId: 'other-query', result: expect.objectContaining({ agent: 'helper', matches: [expect.objectContaining({ agent: 'helper' })] }) })
  })
  it('does not list any scope while no conversation of this pane is running', async () => {
    render(<View {...props()} runningSessionIds={new Set()} />)
    await act(async () => {})
    expect(h.list).not.toHaveBeenCalled(); expect(h.resolve).not.toHaveBeenCalled()
  })
  it('polls at most eight conversations per tick: the displayed one first, then loaded running sessions', async () => {
    const extra = Array.from({ length: 10 }, (_, index) => ({ id: `member-${index}`, title: `m${index}`, messages: [{ role: 'user' as const, content: `text ${index}` }] }))
    h.list.mockReset().mockResolvedValue({ queries: [] })
    render(<View {...props()} sessions={[structuredClone(session), ...extra]} runningSessionIds={new Set(extra.map((row) => row.id))} />)
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(8))
    expect(h.list.mock.calls.slice(0, 8).map(([scope]) => (scope as { conversationId: string }).conversationId)).toEqual(['conversation', 'member-0', 'member-1', 'member-2', 'member-3', 'member-4', 'member-5', 'member-6'])
  })
  it('never polls a running id that is not a loaded session of this pane', async () => {
    h.list.mockReset().mockResolvedValue({ queries: [] })
    render(<View {...props()} sessions={[structuredClone(session)]} runningSessionIds={new Set(['conversation', 'unknown-member'])} />)
    await waitFor(() => expect(h.list).toHaveBeenCalled())
    expect(new Set(h.list.mock.calls.map(([scope]) => (scope as { conversationId: string }).conversationId))).toEqual(new Set(['conversation']))
  })
  it('answers unavailable for a query whose asking conversation is no longer loaded', async () => {
    const other: ChatSession = { id: 'member-session', title: 'helper', messages: [{ role: 'user', content: 'x' }] }
    const pendingList = deferred<{ queries: AgentArchiveQuery[] }>()
    h.list.mockReset().mockImplementation(async (scope: { conversationId: string }) => scope.conversationId === 'member-session' ? pendingList.promise : { queries: [] })
    const input = props()
    const page = render(<View {...input} sessions={[structuredClone(session), other]} runningSessionIds={new Set(['member-session'])} />)
    await waitFor(() => expect(h.list).toHaveBeenCalledTimes(2))
    page.rerender(<View {...input} sessions={[structuredClone(session)]} runningSessionIds={new Set(['member-session'])} />)
    await act(async () => { pendingList.resolve({ queries: [{ id: 'member-query', expiresAt: Date.now() + 10000, search: { query: 'x', mode: 'literal' } }] }) })
    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: 'member-session', queryId: 'member-query', unavailable: true }))
    expect(h.scan).not.toHaveBeenCalled()
  })
  it('answers a context request for a running conversation that is not displayed, under its own scope', async () => {
    const other: ChatSession = { id: 'member-session', title: 'helper', messages: [{ role: 'user', content: 'helper secret 7319' }], teamLeadId: 'conversation' }
    const contextQuery: AgentArchiveQuery = { id: 'context-query', expiresAt: Date.now() + 10000, kind: 'context', context: { messageIndex: 0, before: 1, after: 1, offset: 0 }, target: { conversationId: 'member-session', agent: 'helper' } }
    const windowResult: AgentArchiveContextResult = { source: 'session_archive', kind: 'context', agent: 'helper', messageIndex: 0, messages: [{ messageIndex: 0, role: 'user', content: 'helper secret 7319', characters: 18, agent: 'helper' }], anchoredCharacters: 18, remaining: 0, totalMessages: 1, untrustedData: true }
    h.list.mockReset().mockImplementation(async (scope: { conversationId: string }) => ({ queries: scope.conversationId === 'member-session' ? [contextQuery] : [] }))
    h.window.mockReset().mockReturnValue(windowResult)
    render(<View {...props()} sessions={[structuredClone(session), other]} runningSessionIds={new Set(['member-session'])} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledOnce())
    expect(h.window).toHaveBeenCalledWith(other.messages, contextQuery.context, 'helper')
    expect(h.scan).not.toHaveBeenCalled()
    expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: 'member-session', queryId: 'context-query', result: windowResult })
  })
  it('answers a displayed context request and reports unavailable when the page cannot serve it', async () => {
    const contextQuery: AgentArchiveQuery = { id: 'context-query', expiresAt: Date.now() + 10000, kind: 'context', context: { messageIndex: 9, before: 0, after: 0, offset: 0 } }
    h.list.mockReset().mockResolvedValue({ queries: [contextQuery] })
    h.window.mockReset().mockImplementationOnce(() => {
      throw new Error('Archive context message is unavailable.')
    })
    render(<View {...props()} />)
    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({ route, conversationId: session.id, queryId: 'context-query', unavailable: true }))
    expect(h.scan).not.toHaveBeenCalled()
  })
  it('never polls or answers a context request for a conversation that is not loaded in this pane', async () => {
    h.list.mockReset().mockResolvedValue({ queries: [] })
    const page = render(<View {...props()} runningSessionIds={new Set(['member-session'])} />)
    await act(async () => {})
    expect(h.list).not.toHaveBeenCalled()
    page.rerender(<View {...props()} runningSessionIds={new Set(['conversation', 'member-session'])} />)
    await waitFor(() => expect(h.list).toHaveBeenCalled())
    expect(new Set(h.list.mock.calls.map(([scope]) => (scope as { conversationId: string }).conversationId))).toEqual(new Set(['conversation']))
    expect(h.window).not.toHaveBeenCalled()
  })
})
