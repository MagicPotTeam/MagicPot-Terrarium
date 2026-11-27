import { createHash, randomUUID } from 'node:crypto'
import { buildCanvasThreadStorageScope, type AgentRouteLike } from '@shared/agent'
import { agentTeamRosterFromLegacy, type AgentTeamRoster } from '@shared/api/agentTeam'
import type { LLMTeamIdentity } from '@shared/api/svcLLMProxy'
import { AgentTeamStore, initializeAgentTeamStore } from '../api/agentTeamStore'
import { MagicAgentEventStore } from '../magicAgentPlatform2/persistence/eventStore'

/** Synthetic post-resume state; no production setter, user data directory or SQLite file. */
export function seedLiveTeam(db: MagicAgentEventStore, team: LLMTeamIdentity, ids: string[]): void {
  const kind = 'llm-team-roster-v1'
  const id = createHash('sha256')
    .update(JSON.stringify([team.scope, team.thread, team.lead]))
    .digest('hex')
  const roster: AgentTeamRoster = {
    ...agentTeamRosterFromLegacy(team, { lead: { id: team.lead }, members: [] }, 1),
    origin: 'main',
    members: ids.map((id) => ({
      id,
      name: id,
      role: 'fixture',
      state: 'live',
      profileId: null,
      createdAt: 1
    }))
  }
  db.mutateResource({
    operation: 'create',
    kind,
    id,
    state: roster,
    createdAt: 1,
    idempotencyKey: `fixture:${id}`,
    event: {
      protocolVersion: '2.0.0',
      id: randomUUID(),
      type: 'fixture-team-live',
      createdAt: 1,
      payload: {},
      envelopeKind: 'event',
      streamId: `fixture:${id}`,
      sequence: 0
    }
  })
}

/** Chat integration fixtures start after recovery, with a synthetic live team. Caller closes the singleton. */
export function openLiveTeamFixture(
  route: AgentRouteLike & { threadId: string },
  members: string[],
  lead = 'lead'
): string {
  const scope = buildCanvasThreadStorageScope(route.scopeId, route.threadId)
  const db = new MagicAgentEventStore(':memory:')
  initializeAgentTeamStore(() => new AgentTeamStore(db))
  seedLiveTeam(db, { scope, thread: route.threadId, lead }, members)
  return scope
}
