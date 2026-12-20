import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  AGENT_TEAM_MAX_MEMBERS,
  AGENT_TEAM_ROSTER_VERSION,
  agentTeamRosterFromLegacy,
  validateAgentTeamIdentity,
  validateAgentTeamRoster,
  type AgentTeamImportResp,
  type AgentTeamRoster,
  type AgentTeamRosterView
} from '@shared/api/agentTeam'
import type { LLMTeamIdentity } from '@shared/api/svcLLMProxy'
import { getBuildEnv } from '../config/buildEnv'
import {
  MagicAgentEventStore,
  MAX_RESOURCE_MUTATION_BATCH_SIZE,
  ResourceRevisionConflictError,
  type ResourceMutationInput
} from '../magicAgentPlatform2/persistence/eventStore'
import { activeInstanceLeasePids } from '../magicAgentPlatform2/persistence/writeLock'

const KIND = 'llm-team-roster-v1'
const key = (team: LLMTeamIdentity): string =>
  createHash('sha256')
    .update(JSON.stringify([team.scope, team.thread, team.lead]))
    .digest('hex')

type Row = { revision: number; roster: AgentTeamRoster }

/**
 * MAIN's team rosters (S6, KT's graph manifest). Data only: not an IPC identity, a permission or an
 * execution capability; callers establish provenance (authorizeAgentThreadScope). One resource per
 * team, every change a revisioned update. The renderer's chat storage team fields are never written
 * here: the one-time import reads them and leaves them as they are, so a rollback keeps its data.
 */
export class AgentTeamStore {
  constructor(
    private readonly store: MagicAgentEventStore,
    /** Rows per read page of the restart sweep (one row per team). */
    private readonly pageSize = 200
  ) {}

  private readonly boot = randomUUID()
  private writes = 0
  /** Changes with every roster write of this process: a reader with the same version is up to date. */
  get version(): string {
    return `${this.boot}:${this.writes}`
  }
  private panes?: { version: string; byPane: Map<string, AgentTeamRosterView[]> }

  /** Every valid roster of one pane (storage scope and thread). Treat the result as read-only. */
  listPane(scope: string, thread: string): readonly AgentTeamRosterView[] {
    if (this.panes?.version !== this.version) {
      const byPane = new Map<string, AgentTeamRosterView[]>()
      for (let offset = 0; ; offset += this.pageSize) {
        const rows = this.store.listResources({ kind: KIND, limit: this.pageSize, offset })
        for (const row of rows) {
          try {
            validateAgentTeamRoster(row.state)
            if (key(row.state.team) !== row.id) continue
          } catch {
            continue // Left as it is, and never shown or run.
          }
          const pane = JSON.stringify([row.state.team.scope, row.state.team.thread])
          byPane.set(pane, [
            ...(byPane.get(pane) ?? []),
            { roster: row.state, revision: row.revision }
          ])
        }
        if (rows.length < this.pageSize) break
      }
      this.panes = { version: this.version, byPane }
    }
    return this.panes.byPane.get(JSON.stringify([scope, thread])) ?? []
  }

  /** The team's roster, created empty when the lead builds its first team. */
  ensure(team: unknown, now = Date.now()): AgentTeamRosterView {
    validateAgentTeamIdentity(team)
    const existing = this.get(team)
    if (existing) return existing
    const roster: AgentTeamRoster = {
      version: AGENT_TEAM_ROSTER_VERSION,
      team: { scope: team.scope, thread: team.thread, lead: team.lead },
      generation: 0,
      ended: false,
      members: [],
      channels: [],
      wires: [],
      origin: 'main'
    }
    const id = key(team)
    try {
      this.store.mutateResource<AgentTeamRoster>({
        operation: 'create',
        kind: KIND,
        id,
        state: roster,
        createdAt: now,
        idempotencyKey: `team-roster-created:${id}`,
        event: this.event(id, 'team-roster-created', 0, now)
      })
    } catch (error) {
      if (!this.read(team)) throw error // Otherwise another create won: its roster stands.
    }
    this.writes += 1
    return this.get(team)!
  }

  /** One validated, revisioned change of an existing roster. `change` throws to change nothing. */
  mutate<T>(team: unknown, type: string, change: (roster: AgentTeamRoster) => T, now = Date.now()): T {
    validateAgentTeamIdentity(team)
    let result!: T
    const wrote = this.update(team, now, type, (roster) => {
      result = change(roster)
      return true
    })
    if (!wrote) throw new Error('Team roster is unavailable.')
    return result
  }

  private read(team: LLMTeamIdentity): Row | undefined {
    const row = this.store.getResource<unknown>(KIND, key(team), { includeDeleted: true })
    if (!row) return undefined
    if (row.deleted) throw new Error('Invalid team roster state.')
    try {
      validateAgentTeamRoster(row.state)
    } catch {
      throw new Error('Invalid team roster state.')
    }
    const roster = row.state
    if (
      roster.team.scope !== team.scope ||
      roster.team.thread !== team.thread ||
      roster.team.lead !== team.lead
    )
      throw new Error('Invalid team roster state.')
    return { revision: row.revision, roster }
  }

  close(): void {
    this.store.close()
  }

  get(team: unknown): AgentTeamRosterView | undefined {
    validateAgentTeamIdentity(team)
    const row = this.read(team)
    return row && { roster: structuredClone(row.roster), revision: row.revision }
  }

  /**
   * Idempotent and non-destructive: the first import of a team creates its roster from the
   * renderer's legacy fields; once a roster exists, any later import (same or different snapshot)
   * changes nothing and returns the roster as it is. An invalid snapshot creates nothing.
   * One exception: a roster the lead started in MAIN before the import ran takes in the stored
   * members it does not know yet (stopped, like every imported member), so none of them is lost.
   */
  importLegacy(team: unknown, snapshot: unknown, now = Date.now()): AgentTeamImportResp {
    validateAgentTeamIdentity(team)
    let existing = this.read(team)
    if (existing?.roster.origin === 'main' && !existing.roster.ended) {
      const known = existing.roster
      const legacy = agentTeamRosterFromLegacy(team, snapshot, now)
      const missing = legacy.members.filter(
        (member) =>
          legacy.generation === known.generation &&
          !known.members.some(
            (row) => row.id === member.id || (row.state !== 'removed' && row.name === member.name)
          )
      )
      const room =
        AGENT_TEAM_MAX_MEMBERS - known.members.filter((row) => row.state !== 'removed').length
      if (missing.length && room > 0) {
        this.mutate(
          team,
          'team-roster-legacy-joined',
          (roster) => void roster.members.push(...missing.slice(0, room)),
          now
        )
        existing = this.read(team)
      }
    }
    if (existing)
      return {
        roster: structuredClone(existing.roster),
        revision: existing.revision,
        imported: false
      }
    const roster = agentTeamRosterFromLegacy(team, snapshot, now)
    const id = key(team)
    try {
      const result = this.store.mutateResource<AgentTeamRoster>({
        operation: 'create',
        kind: KIND,
        id,
        state: roster,
        createdAt: now,
        idempotencyKey: `team-roster-import:${id}`,
        event: this.event(id, 'team-roster-imported', 0, now)
      })
      this.writes += 1
      return {
        roster: structuredClone(result.resource.state),
        revision: result.resource.revision,
        imported: result.inserted
      }
    } catch (error) {
      // Another import won the create: the roster it wrote stands.
      const raced = this.read(team)
      if (raced)
        return { roster: structuredClone(raced.roster), revision: raced.revision, imported: false }
      throw error
    }
  }

  /** The team ended (End team and archive): no member of it runs again. No roster: nothing to change. */
  markEnded(team: unknown, now = Date.now()): void {
    validateAgentTeamIdentity(team)
    this.update(team, now, 'team-roster-ended', (roster) => {
      if (roster.ended) return false
      roster.ended = true
      for (const member of roster.members)
        if (member.state !== 'removed') {
          member.state = 'stopped'
          member.heldBy = 'user'
        }
      return true
    })
  }

  /**
   * The app (re)started: a member that was live or held by the agent comes back stopped, held by
   * 'restart' (a dormant row the user resumes). A member the user held stays held by the user.
   * Running it again changes nothing.
   */
  settleRestart(now = Date.now(), requireComplete = false): number {
    // Our SQLite handle already advertises its lease. A second process opening the same profile
    // is not a restart of the first: never sweep its live members (also covers racing opens).
    const file = this.store.getStorageInfo().path
    if (file !== ':memory:' && activeInstanceLeasePids(file).some((pid) => pid !== process.pid))
      throw new Error('Another running instance holds the team roster.')
    // Every team first, then the updates: rows are listed in updated_at order, so updating while
    // paging would move rows behind the offset and skip others.
    const teams: LLMTeamIdentity[] = []
    const seenIds = new Set<string>()
    for (let offset = 0; ; offset += this.pageSize) {
      const rows = this.store.listResources({ kind: KIND, limit: this.pageSize, offset })
      for (const row of rows) {
        try {
          validateAgentTeamRoster(row.state)
          if (key(row.state.team) !== row.id) throw new Error('Invalid team roster key.')
          if (!seenIds.has(row.id)) {
            seenIds.add(row.id)
            teams.push(row.state.team)
          }
        } catch {
          if (requireComplete) throw new Error('Team roster restart validation failed.')
          console.warn('[TeamRoster] A roster that does not validate is left as it is.')
        }
      }
      if (rows.length < this.pageSize) break
    }
    let changed = 0
    const settle = (roster: AgentTeamRoster): boolean => {
      let dirty = false
      for (const member of roster.members)
        if (
          member.state === 'live' ||
          ((member.state === 'paused' || member.state === 'stopped') && member.heldBy === 'agent')
        ) {
          member.state = 'stopped'
          member.heldBy = 'restart'
          dirty = true
        }
      return dirty
    }
    for (let offset = 0; offset < teams.length; offset += MAX_RESOURCE_MUTATION_BATCH_SIZE) {
      const batch = teams.slice(offset, offset + MAX_RESOURCE_MUTATION_BATCH_SIZE)
      let ranSingleMutation = false
      try {
        for (let attempt = 0; ; attempt++) {
          ranSingleMutation = false
          const mutations: ResourceMutationInput[] = []
          for (const team of batch) {
            const row = this.read(team)
            if (!row) continue
            const roster = structuredClone(row.roster)
            if (!settle(roster)) continue
            validateAgentTeamRoster(roster)
            const id = key(team)
            mutations.push({
              operation: 'update',
              kind: KIND,
              id,
              state: roster,
              expectedRevision: row.revision,
              createdAt: now,
              idempotencyKey: `team-roster-restarted:${id}:${row.revision}`,
              event: this.event(id, 'team-roster-restarted', row.revision + 1, now)
            })
          }
          try {
            if (mutations.length === 1) {
              ranSingleMutation = true
              this.store.mutateResource(mutations[0])
            } else if (mutations.length > 1) {
              this.store.mutateResourcesBatch(mutations)
            }
            changed += mutations.length
            this.writes += 1
            break
          } catch (error) {
            if (!(error instanceof ResourceRevisionConflictError) || attempt >= 2) throw error
          }
        }
      } catch {
        // Startup (requireComplete) must fail closed on any failure; never run best-effort fallback.
        if (requireComplete) throw new Error('Team roster restart update failed.')
        if (ranSingleMutation || batch.length === 1) {
          console.warn('[TeamRoster] A team could not be settled after the restart.')
          continue
        }
        // Best-effort mode: a failed multi-team batch rolled back; settle remaining teams one by one.
        for (const team of batch) {
          try {
            if (this.update(team, now, 'team-roster-restarted', settle)) changed++
          } catch {
            console.warn('[TeamRoster] A team could not be settled after the restart.')
          }
        }
      }
    }
    return changed
  }

  /** Applies `change` to a copy; writes only when it returns true, as one update at the read revision. */
  private update(
    team: LLMTeamIdentity,
    now: number,
    type: string,
    change: (roster: AgentTeamRoster) => boolean
  ): boolean {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = this.read(team)
      if (!row) return false
      const roster = structuredClone(row.roster)
      if (!change(roster)) return false
      validateAgentTeamRoster(roster)
      const id = key(team)
      try {
        this.store.mutateResource({
          operation: 'update',
          kind: KIND,
          id,
          state: roster,
          expectedRevision: row.revision,
          createdAt: now,
          idempotencyKey: `${type}:${id}:${row.revision}`,
          event: this.event(id, type, row.revision + 1, now)
        })
        this.writes += 1
        return true
      } catch (error) {
        if (!(error instanceof ResourceRevisionConflictError)) throw error
      }
    }
    throw new Error('Team roster changed; try again.')
  }

  private event(id: string, type: string, revision: number, createdAt: number) {
    return {
      protocolVersion: '2.0.0',
      id: randomUUID(),
      type,
      createdAt,
      payload: {},
      envelopeKind: 'event' as const,
      streamId: `team-roster:${id}`,
      sequence: revision,
      resource: { kind: KIND, id },
      revision
    }
  }
}

let singleton: AgentTeamStore | undefined
let initializing = false
/** Unpublish before closing. Only a fresh initialization can re-enable admission. */
export function closeAgentTeamStore(): void {
  const store = singleton
  singleton = undefined
  store?.close()
}
/** Only app startup may publish the runtime store. Reentrant admission during recovery fails closed. */
export function initializeAgentTeamStore(open = openProductionStore): void {
  if (singleton) return
  if (initializing) throw new Error('Team runtime is starting.')
  initializing = true
  let store: AgentTeamStore | undefined
  try {
    store = open()
    store.settleRestart(Date.now(), true)
    singleton = store
  } catch (error) {
    store?.close()
    throw error
  } finally {
    initializing = false
  }
}

function openProductionStore(): AgentTeamStore {
  const dir = join(getBuildEnv().pathMap.data, 'team-roster')
  mkdirSync(dir, { recursive: true })
  return new AgentTeamStore(new MagicAgentEventStore(join(dir, 'roster.sqlite')))
}

export function getAgentTeamStore(): AgentTeamStore {
  if (!singleton) throw new Error('Team runtime is not ready.')
  return singleton
}
