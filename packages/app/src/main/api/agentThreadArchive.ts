import { validateAgentArchiveSearch } from '@shared/api/agentThreadMemorySearch'
import { getStrictAjv, lazyValidator } from '../utils/lazyAjvValidator'
import { randomBytes, randomUUID } from 'node:crypto'
import { getAgentSessionKey, normalizeAgentRoute } from '@shared/agent'
import type { AgentThreadInteractionScope } from '@shared/api/agentThreadInteraction'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import {
  AGENT_THREAD_MEMORY_LIMITS as LIMITS,
  type AgentArchiveContextRequest,
  type AgentArchiveContextResult,
  type AgentArchiveQuery,
  type AgentArchiveResponse,
  type AgentArchiveSearch,
  type AgentArchiveSearchResult,
  type AgentArchiveTarget,
  type ResolveAgentArchiveQueryReq
} from '@shared/api/agentThreadMemory'
import type { AgentThreadInteractionChannel } from './agentThreadInteractions'
import { authorizeAgentThreadScope } from './agentThreadScope'

const key = (scope: AgentThreadInteractionScope) =>
  JSON.stringify([getAgentSessionKey(normalizeAgentRoute(scope.route)), scope.conversationId])
const anchorAsker = (senderId: number, scopeKey: string) => JSON.stringify([senderId, scopeKey])
const ANCHOR_UNKNOWN = 'The anchor is unknown or expired; search again for fresh anchors.'
// eslint-disable-next-line no-control-regex -- Reject control characters in untrusted archive targets.
const hasControl = (value: string) => /[\u0000-\u001f\u007f]/.test(value)
const validate = lazyValidator(() =>
  getStrictAjv().compile({
    type: 'object',
    additionalProperties: false,
    required: [
      'source',
      'mode',
      'matches',
      'scannedMessages',
      'scannedCharacters',
      'totalMessages',
      'truncated',
      'untrustedData'
    ],
    properties: {
      source: { const: 'session_archive' },
      mode: { enum: ['literal', 'lexical', 'bm25'] },
      agent: { type: 'string', minLength: 1, maxLength: LIMITS.agentCharacters },
      untrustedData: { const: true },
      truncated: { type: 'boolean' },
      priorCompactionUnavailable: { type: 'boolean' },
      searchSource: { enum: ['messages', 'tools', 'all'] },
      engine: { enum: ['unicode-token-scan', 'unicode-bm25-scan'] },
      ranking: { enum: ['page-local-token-coverage', 'scan-window-bm25'] },
      corpus: {
        type: 'object',
        additionalProperties: false,
        required: [
          'documents',
          'tokens',
          'matchingDocuments',
          'omittedMatches',
          'scanComplete',
          'documentUnit',
          'k1',
          'b'
        ],
        properties: {
          documents: { type: 'integer', minimum: 0, maximum: LIMITS.bm25Documents },
          tokens: { type: 'integer', minimum: 0, maximum: LIMITS.bm25Tokens },
          matchingDocuments: { type: 'integer', minimum: 0, maximum: LIMITS.bm25Documents },
          omittedMatches: { type: 'integer', minimum: 0, maximum: LIMITS.bm25Documents },
          scanComplete: { type: 'boolean' },
          documentUnit: { const: '8192-character-chunks' },
          k1: { const: 1.2 },
          b: { const: 0.75 }
        }
      },
      scannedEvents: { type: 'integer', minimum: 0, maximum: LIMITS.scannedEvents },
      nextBeforeEvent: { type: 'integer', minimum: 0, maximum: 20000001 },
      scannedMessages: { type: 'integer', minimum: 0, maximum: LIMITS.scannedMessages },
      scannedCharacters: { type: 'integer', minimum: 0, maximum: LIMITS.scannedCharacters },
      totalMessages: { type: 'integer', minimum: 0, maximum: 10000000 },
      nextBeforeMessage: { type: 'integer', minimum: 0, maximum: 10000000 },
      nextBeforeCharacter: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      matches: {
        type: 'array',
        maxItems: LIMITS.matches,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['messageIndex', 'role', 'excerpt'],
          properties: {
            messageIndex: { type: 'integer', minimum: 0, maximum: 10000000 },
            role: { enum: ['user', 'assistant'] },
            excerpt: { type: 'string', maxLength: LIMITS.excerptCharacters },
            agent: { type: 'string', minLength: 1, maxLength: LIMITS.agentCharacters },
            kind: { enum: ['message', 'tool_result', 'tool_error'] },
            eventIndex: { type: 'integer', minimum: 0, maximum: 20000000 },
            toolIndex: { type: 'integer', minimum: 0, maximum: 9999999 },
            toolName: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
            toolStatus: { enum: ['completed', 'failed', 'cancelled', 'unknown'] },
            score: { type: 'number', minimum: 0, maximum: 300 },
            chunkStart: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            excerptOmitted: { const: true }
          }
        }
      }
    }
  })
)
const validateContext = lazyValidator(() =>
  getStrictAjv().compile({
    type: 'object',
    additionalProperties: false,
    required: [
      'source',
      'kind',
      'messageIndex',
      'messages',
      'anchoredCharacters',
      'remaining',
      'totalMessages',
      'untrustedData'
    ],
    properties: {
      source: { const: 'session_archive' },
      kind: { const: 'context' },
      agent: { type: 'string', minLength: 1, maxLength: LIMITS.agentCharacters },
      untrustedData: { const: true },
      messageIndex: { type: 'integer', minimum: 0, maximum: 10000000 },
      totalMessages: { type: 'integer', minimum: 0, maximum: 10000000 },
      anchoredCharacters: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      remaining: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      nextOffset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      messages: {
        type: 'array',
        maxItems: 1 + 2 * LIMITS.anchorWindowSide,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['messageIndex', 'role', 'content', 'characters'],
          properties: {
            messageIndex: { type: 'integer', minimum: 0, maximum: 10000000 },
            role: { enum: ['user', 'assistant'] },
            content: { type: 'string', maxLength: LIMITS.windowMessageCharacters },
            characters: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            clipped: { const: true },
            agent: { type: 'string', minLength: 1, maxLength: LIMITS.agentCharacters }
          }
        }
      }
    }
  })
)
/** One minted anchor: what the asker may open with it. Only references, never message text. */
export type AgentArchiveAnchor = Readonly<{
  target: AgentArchiveTarget
  message: { messageIndex: number; role: 'user' | 'assistant' }
}>
type AnchorEntry = AgentArchiveAnchor & { asker: string }
type QueryBody =
  | { kind?: 'search'; search: AgentArchiveSearch; target?: AgentArchiveTarget }
  | { kind: 'context'; context: AgentArchiveContextRequest; target?: AgentArchiveTarget }
type Pending = {
  senderId: number
  scope: AgentThreadInteractionScope
  lease: AgentThreadInteractionChannel
  view: AgentArchiveQuery
  resolve(value?: AgentArchiveResponse): void
  reject(error: unknown): void
}

const validateTarget = (target: AgentArchiveTarget | undefined): void => {
  if (
    target !== undefined &&
    (typeof target.conversationId !== 'string' ||
      target.conversationId.length < 1 ||
      target.conversationId.length > 256 ||
      hasControl(target.conversationId) ||
      (target.agent !== undefined &&
        (typeof target.agent !== 'string' ||
          target.agent.length < 1 ||
          target.agent.length > LIMITS.agentCharacters ||
          hasControl(target.agent))))
  )
    throw new Error('Invalid archive search target.')
}

/** Query rendezvous, never a history mirror. Only excerpts cross back to main/model.
 * Anchors are opaque random ids minted here, bound to the asking conversation and the
 * target reference; the bounded in-memory table stores no message text and nothing on disk. */
export class AgentThreadArchive {
  private readonly pending = new Map<string, Pending>()
  private readonly anchors = new Map<string, AnchorEntry>()
  async search(
    scope: AgentThreadInteractionScope,
    senderId: number,
    lease: AgentThreadInteractionChannel,
    search: AgentArchiveSearch,
    signal?: AbortSignal,
    target?: AgentArchiveTarget
  ): Promise<AgentArchiveSearchResult | undefined> {
    lease.assertLive()
    signal?.throwIfAborted()
    validateAgentArchiveSearch(search)
    validateTarget(target)
    const body: QueryBody = {
      search: structuredClone(search),
      ...(target ? { target: structuredClone(target) } : {})
    }
    return (await this.request(scope, senderId, lease, body, signal)) as
      AgentArchiveSearchResult | undefined
  }
  /** Read the anchored message and its neighbours from the anchor's own target conversation. */
  async context(
    scope: AgentThreadInteractionScope,
    senderId: number,
    lease: AgentThreadInteractionChannel,
    anchor: string,
    request: { before: number; after: number; offset: number },
    signal?: AbortSignal
  ): Promise<AgentArchiveContextResult | undefined> {
    lease.assertLive()
    signal?.throwIfAborted()
    const entry = this.anchorFor(scope, senderId, anchor)
    if (
      !Number.isInteger(request.before) ||
      request.before < 0 ||
      request.before > LIMITS.anchorWindowSide ||
      !Number.isInteger(request.after) ||
      request.after < 0 ||
      request.after > LIMITS.anchorWindowSide ||
      !Number.isSafeInteger(request.offset) ||
      request.offset < 0
    )
      throw new Error('Invalid archive context request.')
    const body: QueryBody = {
      kind: 'context',
      context: {
        messageIndex: entry.message.messageIndex,
        before: request.before,
        after: request.after,
        offset: request.offset
      },
      target: structuredClone(entry.target)
    }
    return (await this.request(scope, senderId, lease, body, signal)) as
      AgentArchiveContextResult | undefined
  }
  /** Mint random opaque anchors for message references of one search or window. Oldest anchors
   * of the asking conversation are dropped past LIMITS.anchorsPerConversation. */
  mintAnchors(
    scope: AgentThreadInteractionScope,
    senderId: number,
    target: AgentArchiveTarget,
    refs: ReadonlyArray<{ messageIndex: number; role: 'user' | 'assistant' }>
  ): string[] {
    const conversation = key(scope)
    const asker = anchorAsker(senderId, conversation)
    const tokens: string[] = []
    for (const ref of refs) {
      if (!Number.isSafeInteger(ref.messageIndex) || ref.messageIndex < 0)
        throw new Error('Invalid anchor reference.')
      let token = ''
      do token = randomBytes(18).toString('base64url')
      while (this.anchors.has(token))
      this.anchors.set(token, {
        asker,
        target: structuredClone(target),
        message: { messageIndex: ref.messageIndex, role: ref.role }
      })
      tokens.push(token)
    }
    let count = 0
    for (const entry of this.anchors.values()) if (entry.asker === asker) count += 1
    let drop = count - LIMITS.anchorsPerConversation
    if (drop > 0) {
      for (const [token, entry] of this.anchors) {
        if (drop === 0) break
        if (entry.asker === asker) {
          this.anchors.delete(token)
          drop -= 1
        }
      }
    }
    return tokens
  }
  /** Look up an anchor for this asker; another asker's anchor reads as unknown, never as forbidden. */
  anchorFor(
    scope: AgentThreadInteractionScope,
    senderId: number,
    anchor: string
  ): AgentArchiveAnchor {
    const entry = typeof anchor === 'string' ? this.anchors.get(anchor) : undefined
    if (!entry || entry.asker !== anchorAsker(senderId, key(scope))) throw new Error(ANCHOR_UNKNOWN)
    return { target: structuredClone(entry.target), message: { ...entry.message } }
  }
  private request(
    scope: AgentThreadInteractionScope,
    senderId: number,
    lease: AgentThreadInteractionChannel,
    body: QueryBody,
    signal?: AbortSignal
  ): Promise<AgentArchiveResponse | undefined> {
    if (
      this.pending.size >= 32 ||
      [...this.pending.values()].some(
        (entry) => entry.senderId === senderId && key(entry.scope) === key(scope)
      )
    )
      throw new Error('An archive query is already pending or the query limit was reached.')
    const id = randomUUID()
    const combined = AbortSignal.any([lease.signal, ...(signal ? [signal] : [])])
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (result?: AgentArchiveResponse, error?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        combined.removeEventListener('abort', abort)
        this.pending.delete(id)
        if (error) reject(error)
        else resolve(result)
      }
      const abort = () =>
        finish(undefined, combined.reason || new Error('Archive query cancelled.'))
      // A missing/old renderer is an explicit unavailable fallback, not an empty archive.
      const timer = setTimeout(() => finish(), LIMITS.queryTimeoutMs)
      this.pending.set(id, {
        senderId,
        scope: structuredClone(scope),
        lease,
        view: { id, expiresAt: Date.now() + LIMITS.queryTimeoutMs, ...structuredClone(body) },
        resolve: (value) => finish(value),
        reject: (error) => finish(undefined, error)
      })
      combined.addEventListener('abort', abort, { once: true })
      if (combined.aborted) abort()
    })
  }
  list(
    scope: AgentThreadInteractionScope,
    invocation?: ServiceInvocationContext
  ): AgentArchiveQuery[] {
    const senderId = authorizeAgentThreadScope(scope, invocation, 'listAgentArchiveQueries')
    const queries: AgentArchiveQuery[] = []
    for (const entry of this.pending.values()) {
      if (entry.senderId !== senderId || key(entry.scope) !== key(scope)) continue
      try {
        entry.lease.assertLive()
        if (Date.now() >= entry.view.expiresAt) entry.resolve()
        else queries.push(structuredClone(entry.view))
      } catch (error) {
        entry.reject(error)
      }
    }
    return queries
  }
  resolve(req: ResolveAgentArchiveQueryReq, invocation?: ServiceInvocationContext): void {
    const senderId = authorizeAgentThreadScope(req, invocation, 'resolveAgentArchiveQuery')
    const entry = this.pending.get(req.queryId)
    if (!entry || entry.senderId !== senderId || key(entry.scope) !== key(req))
      throw new Error('Archive query is not active in this conversation.')
    entry.lease.assertLive()
    if (Date.now() >= entry.view.expiresAt) {
      entry.resolve()
      throw new Error('Archive query expired.')
    }
    if (req.unavailable === true && req.result === undefined) {
      entry.resolve()
      return
    }
    const view = entry.view
    if (view.kind === 'context') {
      const candidate = structuredClone(req.result)
      if (
        !validateContext(candidate) ||
        !candidate ||
        JSON.stringify(candidate).length > LIMITS.contextResultCharacters
      )
        throw new Error('Invalid archive query result.')
      const result = candidate as AgentArchiveContextResult
      const request = view.context
      const targetAgent = view.target?.agent
      if (
        targetAgent === undefined
          ? result.agent !== undefined ||
            result.messages.some((message) => message.agent !== undefined)
          : result.agent !== targetAgent ||
            result.messages.some((message) => message.agent !== targetAgent)
      )
        throw new Error('Invalid archive agent label.')
      // Every message must belong to the anchor target: the anchored message is in the reply, the
      // window never reaches past the requested sides and never leaves the target's message array.
      if (result.messageIndex !== request.messageIndex)
        throw new Error('Invalid archive context index.')
      let last = -1
      for (const message of result.messages) {
        if (
          message.messageIndex <= last ||
          message.messageIndex < request.messageIndex - request.before ||
          message.messageIndex > request.messageIndex + request.after ||
          message.messageIndex >= result.totalMessages
        )
          throw new Error('Invalid archive context index.')
        last = message.messageIndex
        if (
          message.characters < message.content.length ||
          (message.clipped === true) !== message.characters > message.content.length
        )
          throw new Error('Invalid archive context length.')
      }
      const anchored = result.messages.find(
        (message) => message.messageIndex === request.messageIndex
      )
      if (!anchored) throw new Error('Invalid archive context index.')
      if (anchored.characters !== result.anchoredCharacters)
        throw new Error('Invalid archive context length.')
      const remaining = Math.max(
        0,
        result.anchoredCharacters - (request.offset + anchored.content.length)
      )
      if (
        result.remaining !== remaining ||
        (result.nextOffset === undefined
          ? remaining > 0
          : remaining === 0 || result.nextOffset !== request.offset + anchored.content.length)
      )
        throw new Error('Invalid archive context length.')
      entry.resolve(result)
      return
    }
    const result = structuredClone(req.result) as AgentArchiveSearchResult | undefined
    if (
      !validate(result) ||
      !result ||
      JSON.stringify(result).length > 64000 ||
      result.matches.length > (view.search.limit ?? 5)
    )
      throw new Error('Invalid archive query result.')
    const targetAgent = view.target?.agent
    if (
      targetAgent === undefined
        ? result.agent !== undefined || result.matches.some((match) => match.agent !== undefined)
        : result.agent !== targetAgent ||
          result.matches.some((match) => match.agent !== targetAgent)
    )
      throw new Error('Invalid archive agent label.')
    const requested = view.search,
      source = requested.source ?? 'messages',
      mode = requested.mode ?? 'literal'
    if (
      result.mode !== mode ||
      (result.searchSource ?? 'messages') !== source ||
      (mode === 'lexical' &&
        (result.ranking !== 'page-local-token-coverage' ||
          result.engine !== 'unicode-token-scan')) ||
      (mode === 'literal' && (result.ranking !== undefined || result.engine !== undefined)) ||
      (source === 'messages' && result.nextBeforeEvent !== undefined)
    )
      throw new Error('Invalid archive result mode/source.')
    if (mode === 'bm25') {
      const corpus = result.corpus
      if (
        result.ranking !== 'scan-window-bm25' ||
        result.engine !== 'unicode-bm25-scan' ||
        !corpus ||
        corpus.scanComplete === result.truncated ||
        corpus.documents > corpus.tokens ||
        corpus.tokens > result.scannedCharacters ||
        corpus.documents > result.scannedCharacters ||
        corpus.matchingDocuments > corpus.documents ||
        corpus.matchingDocuments !== result.matches.length + corpus.omittedMatches ||
        result.matches.length !== Math.min(corpus.matchingDocuments, requested.limit ?? 5) ||
        result.scannedEvents === undefined
      )
        throw new Error('Invalid archive BM25 corpus/ranking.')
      if (
        new Set(
          result.matches.map((match) =>
            JSON.stringify([match.messageIndex, match.eventIndex, match.chunkStart])
          )
        ).size !== result.matches.length
      )
        throw new Error('Invalid archive BM25 duplicate chunk.')
      if (
        result.matches.some(
          (match, index) =>
            match.score === undefined ||
            match.score <= 0 ||
            match.chunkStart === undefined ||
            (index > 0 && result.matches[index - 1].score! < match.score!)
        )
      )
        throw new Error('Invalid archive BM25 score/order.')
    } else if (
      result.corpus !== undefined ||
      result.matches.some(
        (match) =>
          match.chunkStart !== undefined ||
          (mode === 'lexical' && match.score !== undefined && match.score > 1)
      )
    )
      throw new Error('Invalid archive ranking fields.')
    for (const match of result.matches) {
      const tool = match.kind === 'tool_result' || match.kind === 'tool_error'
      if (
        (source === 'messages' && tool) ||
        (source === 'tools' && !tool) ||
        ((mode === 'lexical' || mode === 'bm25') && match.score === undefined) ||
        (mode === 'literal' && match.score !== undefined)
      )
        throw new Error('Invalid archive match source/score.')
      if (tool) {
        if (
          match.role !== 'assistant' ||
          match.toolIndex === undefined ||
          !match.toolName ||
          !match.toolStatus ||
          match.eventIndex !== 1 + 2 * match.toolIndex + (match.kind === 'tool_error' ? 1 : 0) ||
          (requested.toolName && match.toolName !== requested.toolName)
        )
          throw new Error('Invalid archive tool provenance.')
      } else if (
        match.excerptOmitted ||
        requested.toolName ||
        match.toolIndex !== undefined ||
        match.toolName !== undefined ||
        match.toolStatus !== undefined ||
        (match.eventIndex !== undefined && match.eventIndex !== 0)
      )
        throw new Error('Invalid archive message provenance.')
    }
    if (
      source !== 'messages' &&
      result.nextBeforeCharacter !== undefined &&
      result.nextBeforeEvent === undefined
    )
      throw new Error('Invalid archive event cursor.')
    const before = Math.min(requested.beforeMessage ?? result.totalMessages, result.totalMessages)
    const sameMessageCursor =
      mode !== 'bm25' ||
      requested.beforeMessage === undefined ||
      requested.beforeMessage <= result.totalMessages
    if (
      result.matches.some(
        (match) =>
          match.messageIndex >= before ||
          (sameMessageCursor &&
            match.messageIndex === before - 1 &&
            requested.beforeEvent !== undefined &&
            (match.eventIndex === undefined || match.eventIndex >= requested.beforeEvent))
      )
    )
      throw new Error('Invalid archive result cursor.')
    if (
      mode === 'bm25' &&
      sameMessageCursor &&
      requested.beforeCharacter !== undefined &&
      result.matches.some(
        (match) =>
          match.messageIndex === before - 1 &&
          (source === 'messages' || match.eventIndex === requested.beforeEvent! - 1) &&
          match.chunkStart! >= requested.beforeCharacter!
      )
    )
      throw new Error('Invalid archive BM25 chunk cursor.')
    const cursorEvent = sameMessageCursor ? requested.beforeEvent : undefined
    const cursorCharacter = sameMessageCursor ? requested.beforeCharacter : undefined
    if (result.nextBeforeMessage !== undefined) {
      const next = result.nextBeforeMessage
      if (
        !result.truncated ||
        next > before ||
        (next === before &&
          !(
            (source !== 'messages' &&
              result.nextBeforeEvent !== undefined &&
              (cursorEvent === undefined || result.nextBeforeEvent < cursorEvent)) ||
            (result.nextBeforeCharacter !== undefined &&
              (source === 'messages' ||
                (result.nextBeforeEvent !== undefined && result.nextBeforeEvent === cursorEvent)) &&
              (cursorCharacter === undefined || result.nextBeforeCharacter < cursorCharacter))
          ))
      )
        throw new Error('Invalid archive result cursor.')
    } else if (
      result.nextBeforeEvent !== undefined ||
      result.nextBeforeCharacter !== undefined ||
      result.truncated
    )
      throw new Error('Invalid archive result cursor.')
    // Shape and origin are checked, not truth of renderer text. It remains untrusted.
    entry.resolve(result)
  }
}
export const agentThreadArchive = new AgentThreadArchive()
