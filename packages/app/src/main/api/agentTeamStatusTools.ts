import { getStrictAjv, lazyValidator } from '../utils/lazyAjvValidator'
import {
  canvasThreadStorageScopeOfRoute,
  getAgentSessionKey,
  normalizeAgentRoute,
  type AgentRouteLike
} from '@shared/agent'
import type { AgentTeamRosterView } from '@shared/api/agentTeam'
import type { LLMTeamIdentity, LLMTeamMember } from '@shared/api/svcLLMProxy'
import type { AssistantRunToolProvider } from '../assistantRuntime/types'

export type TeamStatusReader = Readonly<{
  hasTeam(team: LLMTeamIdentity): boolean
  readStatus(team: LLMTeamIdentity): AgentTeamRosterView | undefined
}>

const definition = {
  name: 'group_status',
  description:
    'Read the current team roster status and member states (live, paused, stopped) from the main process. Read-only.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {}
  }
} as const

const validate = lazyValidator(() => getStrictAjv().compile(definition.inputSchema))

/** Read-only team roster status inspection for team leads and members. */
export function createAgentTeamStatusTools(options: {
  route: AgentRouteLike
  conversationId: string
  teamMember?: LLMTeamMember
  lease: { assertLive(): void }
  assertInvocation(name: string): void
  reader: TeamStatusReader
}): AssistantRunToolProvider {
  const route = Object.freeze(normalizeAgentRoute(options.route))
  const routeKey = getAgentSessionKey(route)
  const routeScope =
    route.channel === 'canvas' && route.scopeType === 'thread' && route.threadId
      ? canvasThreadStorageScopeOfRoute(route)
      : undefined
  const team: LLMTeamIdentity | undefined = options.teamMember
    ? {
        scope: options.teamMember.scope,
        thread: options.teamMember.thread,
        lead: options.teamMember.lead
      }
    : routeScope && route.threadId
      ? {
          scope: routeScope,
          thread: route.threadId,
          lead: options.conversationId
        }
      : undefined
  const active = Boolean(options.teamMember) || Boolean(team && options.reader.hasTeam(team))
  return {
    listTools: () => (active ? [structuredClone(definition)] : []),
    async callTool(name, args, context) {
      if (name !== definition.name || !active || !team)
        throw new Error('Team status tool is unavailable.')
      if (getAgentSessionKey(normalizeAgentRoute(context.route)) !== routeKey)
        throw new Error('Team status tool is outside this Agent conversation.')
      context.signal?.throwIfAborted()
      options.lease.assertLive()
      options.assertInvocation(name)
      if (!validate(args)) throw new Error('Invalid group_status arguments.')
      const view = options.reader.readStatus(team)
      return {
        content: JSON.stringify(
          view
            ? {
                status: 'ok',
                revision: view.revision,
                generation: view.roster.generation,
                ended: view.roster.ended,
                caller: options.teamMember
                  ? { role: 'member', id: options.teamMember.member }
                  : { role: 'lead', id: options.conversationId },
                members: view.roster.members
                  .filter((member) => member.state !== 'removed')
                  .map(({ id, name: memberName, state, heldBy }) => ({
                    id,
                    name: memberName,
                    state,
                    ...(heldBy ? { heldBy } : {})
                  }))
              }
            : { status: 'unavailable' }
        )
      }
    }
  }
}
