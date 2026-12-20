import { useEffect, useLayoutEffect, useRef } from 'react'
import { normalizeAgentRoute, type AgentRouteLike } from '@shared/agent'
import type { AgentThreadInteractionScope } from '@shared/api/agentThreadInteraction'
import type { AgentArchiveQuery } from '@shared/api/agentThreadMemory'
import type { LLMProxySvc } from '@shared/api/svcLLMProxy'
import type { ChatSession } from './chatStorage'
import { api } from '@renderer/utils/windowUtils'
import { readAgentArchiveContextWindow, searchAgentSessionArchive } from './agentArchiveSearch'

const safeId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(value)
/** Conversations one tick may poll: the displayed session first, then running ones of this pane. */
const MAX_ARCHIVE_CONVERSATIONS = 8
type Props = {
  route?: AgentRouteLike
  session?: ChatSession
  sessions?: readonly ChatSession[]
  /** Sessions of this pane that currently have a turn running; omitted = the displayed one only. */
  runningSessionIds?: ReadonlySet<string>
  storageScope: string
  active: boolean
}

/** This pane's storage scope only, no second store/index/history IPC. MAIN owns query
 * identity, target, scope and deadline; this renderer answers from the conversation the
 * query targets when that session is loaded in this pane, and returns bounded untrusted
 * excerpts; anything else is an explicit unavailable. No query can trigger a model turn
 * or a history mutation.
 * A turn can run in a conversation other than the displayed one (a team member, or a
 * lead woken by a report), so a tick polls the displayed session and the loaded sessions
 * of this pane with a running turn, bounded per tick. */
export function useAgentArchiveResponder({ route, session, sessions, runningSessionIds, storageScope, active }: Props): void {
  const scopeKey = active && route?.channel === 'canvas' && route.scopeType === 'thread' && safeId(route.scopeId) && safeId(route.threadId) && safeId(session?.id)
    ? JSON.stringify({ route: normalizeAgentRoute(route), conversationId: session.id }) : undefined
  const current = useRef({ scopeKey, storageScope, session, sessions, runningSessionIds })
  useLayoutEffect(() => { current.current = { scopeKey, storageScope, session, sessions, runningSessionIds } })
  useEffect(() => {
    if (!scopeKey) return
    const scope: AgentThreadInteractionScope = JSON.parse(scopeKey)
    let service: Pick<LLMProxySvc, 'listAgentArchiveQueries' | 'resolveAgentArchiveQuery'>
    try {
      service = api().svcLLMProxy
      if (typeof service?.listAgentArchiveQueries !== 'function' || typeof service.resolveAgentArchiveQuery !== 'function') return
    } catch { return } // An old/missing desktop API is unavailable, never an empty archive success.
    const controller = new AbortController()
    let disposed = false, busy = false, timer: ReturnType<typeof setTimeout> | undefined
    let handled = new Set<string>()
    const live = () => !disposed && !controller.signal.aborted && current.current.scopeKey === scopeKey && current.current.storageScope === storageScope && current.current.session?.id === scope.conversationId
    const sessionOf = (id: string) => {
      if (current.current.session?.id === id) return current.current.session
      return current.current.sessions?.find((candidate) => candidate.id === id)
    }
    // A tick polls the displayed session plus the loaded sessions of this pane with a running
    // turn, at most MAX_ARCHIVE_CONVERSATIONS scopes. Nothing running anywhere = no list IPC.
    const pollScopes = (): AgentThreadInteractionScope[] => {
      const running = current.current.runningSessionIds
      const ids: string[] = [scope.conversationId]
      // No running set (a caller that does not track runs) keeps the displayed-only behaviour.
      let anyRunning = running === undefined || running.has(scope.conversationId)
      if (running) {
        for (const id of running) {
          if (ids.length >= MAX_ARCHIVE_CONVERSATIONS) break
          if (id === scope.conversationId || !safeId(id) || !sessionOf(id)) continue
          ids.push(id)
          anyRunning = true
        }
      }
      return anyRunning ? ids.map((conversationId) => ({ route: scope.route, conversationId })) : []
    }
    const tick = async () => {
      if (!live() || busy) return
      busy = true
      try {
        const scopes = pollScopes()
        if (!scopes.length) return
        const listed: Array<{ scope: AgentThreadInteractionScope; queries: unknown }> = []
        for (const askedScope of scopes) {
          const { queries } = await service.listAgentArchiveQueries(askedScope)
          if (!live()) return
          listed.push({ scope: askedScope, queries })
        }
        // MAIN admits at most one query per sender/scope. Do not retain a growing ID ledger or
        // accept an unbounded renderer-bridge response as work.
        const pending: Array<{ scope: AgentThreadInteractionScope; query: AgentArchiveQuery }> = []
        for (const entry of listed)
          if (Array.isArray(entry.queries) && entry.queries.length <= 1)
            for (const query of entry.queries as AgentArchiveQuery[]) pending.push({ scope: entry.scope, query })
        handled = new Set([...handled].filter(id => pending.some(({ query }) => query.id === id)))
        for (const { scope: askedScope, query } of pending) {
          if (!live()) return
          if (handled.has(query.id)) continue
          handled.add(query.id)
          const asked = sessionOf(askedScope.conversationId)
          const targetId = query.target?.conversationId ?? askedScope.conversationId
          const target = safeId(targetId) ? sessionOf(targetId) : undefined
          // The asking conversation must be a loaded session of this pane, and the target must be
          // loaded in this pane too (the same storage scope); anything else is unavailable.
          if (!asked || !safeId(askedScope.conversationId) || !target || !Array.isArray(target.messages) || target.compactedMessages !== undefined && !Array.isArray(target.compactedMessages)) {
            if (live()) await service.resolveAgentArchiveQuery({ ...askedScope, queryId: query.id, unavailable: true })
            continue
          }
          try {
            const retained = target.compactedMessages ?? []
            const messages = [...retained, ...target.messages]
            if (query.kind === 'context') {
              // The anchored message and its neighbours come from this one target conversation only.
              const window = readAgentArchiveContextWindow(messages, query.context, query.target?.agent)
              if (!live() || Date.now() >= query.expiresAt - 50) return
              if (sessionOf(targetId)?.messages !== target.messages || sessionOf(targetId)?.compactedMessages !== target.compactedMessages) {
                await service.resolveAgentArchiveQuery({ ...askedScope, queryId: query.id, unavailable: true })
                continue
              }
              await service.resolveAgentArchiveQuery({ ...askedScope, queryId: query.id, result: window })
              continue
            }
            const result = query.target?.agent === undefined
              ? await searchAgentSessionArchive(messages, query.search, controller.signal, query.expiresAt)
              : await searchAgentSessionArchive(messages, query.search, controller.signal, query.expiresAt, query.target.agent)
            if (!live() || Date.now() >= query.expiresAt - 50) return
            // Session helpers replace arrays on edit/regen/compact. Do not publish
            // a snapshot of a discarded live suffix after an in-scope branch edit.
            if (sessionOf(targetId)?.messages !== target.messages || sessionOf(targetId)?.compactedMessages !== target.compactedMessages) {
              await service.resolveAgentArchiveQuery({ ...askedScope, queryId: query.id, unavailable: true })
              continue
            }
            // Absence of old originals is not disguised as a complete no-match.
            if ((target.contextCompression?.coveredMessageCount ?? 0) > retained.length) result.priorCompactionUnavailable = true
            await service.resolveAgentArchiveQuery({ ...askedScope, queryId: query.id, result })
          } catch {
            if (!live()) return
            // Stop/scope change never publishes even an unavailable reply into
            // another pane. Scan/expiry/format failure is not "zero matches".
            if (Date.now() < query.expiresAt) await service.resolveAgentArchiveQuery({ ...askedScope, queryId: query.id, unavailable: true })
          }
        }
      } catch { /* Renderer query IPC denial is not permission or an empty-history receipt. */ }
      finally {
        busy = false
        if (live()) timer = setTimeout(() => { void tick() }, 500)
      }
    }
    void tick()
    return () => { disposed = true; controller.abort(new Error('Archive pane retired.')); if (timer) clearTimeout(timer); handled.clear() }
  }, [scopeKey, storageScope])
}
