import type {
  AgentTeamListResp,
  AgentTeamMember,
  AgentTeamRoster,
  AgentTeamRosterView
} from '@shared/api/agentTeam'
import { createTeamMember, readMemberModelChoice } from './agentTeam'
import type { ChatSession } from './chatStorage'

/** A member conversation that could not be stored yet is tried again after this long. */
export const TEAM_SYNC_RETRY_MS = 2_000

export type AgentTeamSyncHost = Readonly<{
  /** The page, its storage scope and its loaded session list are still the ones this began with. */
  isCurrent(): boolean
  /** Every team of the pane; no `teams` when nothing changed since that version (MAIN). */
  list(since: string | undefined): Promise<AgentTeamListResp>
  session(id: string): ChatSession | undefined
  /** The user deleted this conversation: it is never created again. */
  isDeleted(id: string): boolean
  isBusy(id: string): boolean
  /** Stores the member's conversation and shows it. */
  create(member: ChatSession, profileId: string | null): Promise<void>
  /** Keeps the conversation and its history, outside the team. */
  archive(member: ChatSession): Promise<void>
}>

/**
 * MAIN owns the team roster; member conversations live in this page's chat storage. Each sync reads
 * the roster and brings the conversations in line: a spawned member gets its conversation,
 * a removed one is archived. Nothing here starts a turn or decides who may run.
 */
export class AgentTeamSync {
  private version: string | undefined
  private teams: readonly AgentTeamRosterView[] = []
  private retryAt: number | undefined
  private running: Promise<void> | undefined

  constructor(
    private readonly host: AgentTeamSyncHost,
    private readonly now: () => number = Date.now
  ) {}

  /** MAIN answered at least once: before that, an unknown conversation may be a new member's. */
  get known(): boolean {
    return this.version !== undefined
  }

  /** The current member with this conversation id, and its team. */
  find(id: string): { roster: AgentTeamRoster; member: AgentTeamMember } | undefined {
    for (const { roster } of this.teams) {
      const member = roster.members.find((row) => row.id === id && row.state !== 'removed')
      if (member) return { roster, member }
    }
    return undefined
  }

  roster(leadId: string): AgentTeamRoster | undefined {
    return this.teams.find(({ roster }) => roster.team.lead === leadId)?.roster
  }

  /** Never throws: an unanswered request or a failed write is tried again by a later sync. */
  sync(): Promise<void> {
    this.running ??= this.run()
      .catch(() => {
        this.retryAt = this.now() + TEAM_SYNC_RETRY_MS
      })
      .finally(() => {
        this.running = undefined
      })
    return this.running
  }

  private async run(): Promise<void> {
    const { version, teams } = await this.host.list(this.version)
    if (!this.host.isCurrent()) return
    this.version = version
    if (teams) this.teams = teams
    else if (this.retryAt === undefined || this.now() < this.retryAt) return
    this.retryAt = undefined
    let complete = true
    for (const { roster } of this.teams) complete = (await this.align(roster)) && complete
    if (!complete) this.retryAt = this.now() + TEAM_SYNC_RETRY_MS
  }

  private async align(roster: AgentTeamRoster): Promise<boolean> {
    const lead = this.host.session(roster.team.lead)
    if (
      !lead ||
      lead.teamLeadId ||
      lead.archived ||
      lead.teamEnded ||
      roster.ended ||
      roster.generation !== (lead.teamGeneration ?? 0)
    )
      return true
    let complete = true
    // Removed ones first: they free their place and their name for a new member.
    for (const { id, state } of roster.members) {
      const session = state === 'removed' ? this.host.session(id) : undefined
      if (!session || session.archived || session.teamLeadId !== lead.id) continue
      // Its turn is being stopped: the reply it keeps is saved first.
      if (this.host.isBusy(id)) complete = false
      else complete = (await this.attempt(() => this.host.archive(session))) && complete
      if (!this.host.isCurrent()) return complete
    }
    for (const member of roster.members) {
      if (
        member.state === 'removed' ||
        this.host.session(member.id) ||
        this.host.isDeleted(member.id)
      )
        continue
      complete =
        (await this.attempt(() =>
          this.host.create(
            createTeamMember(lead, member.name, member.role, member.id, member.createdAt),
            member.profileId ?? this.parentModel(member)
          )
        )) && complete
      if (!this.host.isCurrent()) return complete
    }
    return complete
  }

  /** Added without a model of its own: it starts on the one its parent uses now. */
  private parentModel(member: AgentTeamMember): string | null {
    const parent = member.parent ? this.host.session(member.parent) : undefined
    return parent?.teamLeadId ? readMemberModelChoice(parent) : null
  }

  /** One conversation that cannot be written now never keeps the others back. */
  private async attempt(write: () => Promise<void>): Promise<boolean> {
    try {
      await write()
      return true
    } catch {
      return false
    }
  }
}
