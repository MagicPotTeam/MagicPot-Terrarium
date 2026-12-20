import type { AgentThreadInteractionScope } from './agentThreadInteraction'

export const AGENT_THREAD_MEMORY_LIMITS = {
  queryCharacters: 256, matches: 20, excerptCharacters: 500, agentCharacters: 64,
  scannedMessages: 50000, scannedCharacters: 8 * 1024 * 1024,
  messageCharacters: 256 * 1024, queryTimeoutMs: 10000,
  scannedEvents: 50000, lexicalTerms: 16,
  bm25Documents: 4096, bm25Tokens: 500000, bm25ChunkCharacters: 8192,
  noteKeys: 32, noteKeyCharacters: 64, noteCharacters: 4000, noteBytes: 64 * 1024,
  anchorCharacters: 48, anchorsPerConversation: 512, anchorWindowSide: 10,
  windowMessageCharacters: 900, contextResultCharacters: 48000
} as const
export type AgentArchiveSource = 'messages' | 'tools' | 'all'
export type AgentArchiveSearch = {
  query: string; limit?: number; beforeMessage?: number; beforeCharacter?: number
  source?: AgentArchiveSource; mode?: 'literal' | 'lexical' | 'bm25'; beforeEvent?: number; toolName?: string
}
export type AgentArchiveMatch = {
  messageIndex: number; role: 'user' | 'assistant'; excerpt: string
  /** The agent whose conversation the match came from, named by MAIN's resolved target. */
  agent?: string
  kind?: 'message' | 'tool_result' | 'tool_error'; eventIndex?: number; toolIndex?: number
  toolName?: string; toolStatus?: 'completed' | 'failed' | 'cancelled' | 'unknown'; score?: number; excerptOmitted?: true; chunkStart?: number
}
export type AgentArchiveSearchResult = {
  source: 'session_archive'
  mode: 'literal' | 'lexical' | 'bm25'
  /** Set with every match's `agent` when MAIN resolved the query to a named agent. */
  agent?: string
  searchSource?: AgentArchiveSource
  ranking?: 'page-local-token-coverage' | 'scan-window-bm25'
  engine?: 'unicode-token-scan' | 'unicode-bm25-scan'
  corpus?: { documents: number; tokens: number; matchingDocuments: number; omittedMatches: number; scanComplete: boolean; documentUnit: '8192-character-chunks'; k1: 1.2; b: 0.75 }
  scannedEvents?: number
  matches: AgentArchiveMatch[]
  scannedMessages: number
  scannedCharacters: number
  totalMessages: number
  truncated: boolean
  nextBeforeMessage?: number
  nextBeforeCharacter?: number
  nextBeforeEvent?: number
  untrustedData: true
  /** Old compaction discarded some originals before retention existed. A miss
   * cannot establish absence from that unavailable historical prefix. */
  priorCompactionUnavailable?: boolean
}
/** The conversation a query is answered from; MAIN resolves it from the caller's authority, never the renderer. */
export type AgentArchiveTarget = { conversationId: string; agent?: string }
/** One anchor context request: the anchored message's index in the merged
 * retained+live messages array, the neighbours wanted each side and a character offset
 * into the anchored message (UTF-16 code units, the same units messageIndex counts). */
export type AgentArchiveContextRequest = {
  messageIndex: number
  before: number
  after: number
  offset: number
}
export type AgentArchiveWindowMessage = {
  messageIndex: number
  role: 'user' | 'assistant'
  content: string
  /** Full character length of the message before clipping. */
  characters: number
  clipped?: true
  /** Set when MAIN named the target agent: every message claims that agent. */
  agent?: string
}
export type AgentArchiveContextResult = {
  source: 'session_archive'
  kind: 'context'
  agent?: string
  /** The anchored message's index; it must be one of messages. */
  messageIndex: number
  /** Ascending messageIndex order, clipped per message; includes the anchored message. */
  messages: AgentArchiveWindowMessage[]
  /** Full character length of the anchored message. */
  anchoredCharacters: number
  /** Characters of the anchored message after this slice. */
  remaining: number
  /** The offset to pass next when remaining > 0. */
  nextOffset?: number
  totalMessages: number
  untrustedData: true
}
export type AgentArchiveResponse = AgentArchiveSearchResult | AgentArchiveContextResult
export type AgentArchiveQuery = { id: string; expiresAt: number; target?: AgentArchiveTarget } & (
  | { kind?: 'search'; search: AgentArchiveSearch }
  | { kind: 'context'; context: AgentArchiveContextRequest; search?: never }
)
export type ResolveAgentArchiveQueryReq = AgentThreadInteractionScope & {
  queryId: string
  result?: AgentArchiveResponse
  unavailable?: boolean
}
export type AgentThreadNote = { key: string; value: string; updatedAt: number }
export type AgentThreadNotes = { revision: number; notes: AgentThreadNote[] }
export type AgentThreadNoteMutation = {
  expectedRevision: number
  operationId: string
} & ({ action: 'set' | 'delete'; key: string; value?: string } | { action: 'clear'; key?: never; value?: never })
export type MutateAgentThreadNoteReq = AgentThreadInteractionScope & AgentThreadNoteMutation
