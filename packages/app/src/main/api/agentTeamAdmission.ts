import { canvasThreadStorageScopeOfRoute } from '@shared/agent'
import { validateAgentTeamIdentity, type AgentTeamScope } from '@shared/api/agentTeam'
import type { AgentThreadInteractionScope } from '@shared/api/agentThreadInteraction'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import type { LLMChatReq, LLMTeamIdentity } from '@shared/api/svcLLMProxy'
import { getAgentTeamStore } from './agentTeamStore'
import { authorizeAgentThreadScope } from './agentThreadScope'

export const TEAM_MESSAGE_UNAVAILABLE = 'Team message is no longer available.'
const ACCESS_DENIED = 'Agent interaction access denied.'

/** The trusted document supplies the project; a renderer-supplied storage scope cannot select another. */
export function authorizeAgentTeamPane(
  scope: AgentThreadInteractionScope,
  storageScope: string,
  invocation: ServiceInvocationContext | undefined,
  method: string
): number {
  const sender = authorizeAgentThreadScope(scope, invocation, method)
  if (storageScope !== canvasThreadStorageScopeOfRoute(scope.route)) throw new Error(ACCESS_DENIED)
  return sender
}

/** Only the lead's conversation may read or import this pane's roster. */
export function authorizeAgentTeamScope(
  req: AgentTeamScope,
  invocation: ServiceInvocationContext | undefined,
  method: string
): LLMTeamIdentity {
  authorizeAgentTeamPane(req, req.team?.scope, invocation, method)
  validateAgentTeamIdentity(req.team)
  if (req.team.thread !== req.route.threadId || req.team.lead !== req.conversationId)
    throw new Error(ACCESS_DENIED)
  return { ...req.team }
}

/** Common to unary and streaming, *before* an event or delivery is consumed. No internal-call exemption. */
export function admitAgentTeamMember(
  req: LLMChatReq,
  invocation: ServiceInvocationContext | undefined,
  method: 'chat' | 'chatStream'
): void {
  const delivery = Object.hasOwn(req, 'teamMessageDelivery')
  if (!Object.hasOwn(req, 'teamMember')) {
    if (delivery || req.teamMessageHop !== undefined) throw new Error(TEAM_MESSAGE_UNAVAILABLE)
    return // Ordinary conversations neither open nor depend on the team store.
  }
  const member = req.teamMember
  let team: LLMTeamIdentity
  try {
    if (!req.route || !req.conversationId || !member) throw new Error(ACCESS_DENIED)
    authorizeAgentTeamPane(
      { route: req.route, conversationId: req.conversationId },
      member.scope,
      invocation,
      method
    )
    const { member: id, ...identity } = member
    validateAgentTeamIdentity(identity)
    if (id !== req.conversationId || id === identity.lead || identity.thread !== req.route.threadId)
      throw new Error(ACCESS_DENIED)
    team = identity
  } catch (error) {
    if (delivery) throw new Error(TEAM_MESSAGE_UNAVAILABLE)
    throw error
  }
  // Only startup publishes this store, after the entire sweep. A missing roster is not a live team.
  const roster = getAgentTeamStore().get(team)?.roster
  if (roster?.ended) throw new Error('Team has ended.')
  if (!roster?.members.some((row) => row.id === member.member && row.state === 'live'))
    throw new Error(delivery ? TEAM_MESSAGE_UNAVAILABLE : 'Team member is not live.')
}
