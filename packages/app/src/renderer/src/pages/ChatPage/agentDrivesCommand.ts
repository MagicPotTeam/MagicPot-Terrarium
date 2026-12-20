import type { AgentRouteLike } from '@shared/agent'

/** "/drives" is read-only over this conversation's thread goal records (the /goal panel's data). */
export type AgentDrivesCommand =
  { action: 'list' } | { action: 'show'; id: string } | { action: 'goal' }

export const isAgentDrivesCommand = (text: string): boolean =>
  /^\/drives(?:\s|$)/i.test(text.trimStart())

/** "list" (or nothing) and "show <id>" read; anything else that looks like a subcommand only points at /goal. */
export function parseAgentDrivesCommand(text: string): AgentDrivesCommand | undefined {
  if (!isAgentDrivesCommand(text)) return undefined
  const rest = text
    .trim()
    .replace(/^\/drives/i, '')
    .trim()
  if (!rest || /^list$/i.test(rest)) return { action: 'list' }
  if (/^show$/i.test(rest)) throw new Error('Use /drives show <goal id>.')
  const show = /^show\s+(\S+)$/i.exec(rest)
  if (show) {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(show[1])) throw new Error('Invalid goal id.')
    return { action: 'show', id: show[1] }
  }
  return { action: 'goal' }
}

export type AgentDriveGoal = {
  id: string
  title: string
  status: string
  objective?: string
  progress?: string
}
export type AgentDrivesTranslate = (key: string, options?: Record<string, unknown>) => string

const statusLabel = (goal: AgentDriveGoal, translate: AgentDrivesTranslate) =>
  translate(`chat.agent_goal.status_${goal.status}`, { defaultValue: goal.status })

/** One line per goal, in the order the goal view carries them. */
export function formatAgentDrivesList(
  goals: readonly AgentDriveGoal[],
  translate: AgentDrivesTranslate
): string {
  if (!goals.length) return translate('chat.agent_drives.empty')
  return [
    translate('chat.agent_drives.list_title'),
    ...goals.map(
      (goal) =>
        `  ${translate('chat.agent_drives.list_item', {
          title: goal.title,
          status: statusLabel(goal, translate),
          id: goal.id
        })}`
    )
  ].join('\n')
}

export function formatAgentDrivesShow(
  goal: AgentDriveGoal | undefined,
  id: string,
  translate: AgentDrivesTranslate
): string {
  if (!goal) return translate('chat.agent_drives.not_found', { id })
  const lines = [
    translate('chat.agent_drives.list_item', {
      title: goal.title,
      status: statusLabel(goal, translate),
      id: goal.id
    })
  ]
  if (goal.objective)
    lines.push(translate('chat.agent_drives.objective', { objective: goal.objective }))
  if (goal.progress) lines.push(translate('chat.agent_goal.progress', { summary: goal.progress }))
  return lines.join('\n')
}

export type AgentDrivesGoalSnapshot = {
  revision: number
  goals: Array<{
    id: string
    title: string
    status: string
    spec?: { objective?: string }
    progress?: { summary?: string }
  }>
}
export type AgentDrivesSnapshotService = {
  agentGoalSnapshot(req: {
    route: AgentRouteLike
    conversationId: string
  }): Promise<AgentDrivesGoalSnapshot>
}

/**
 * Read this conversation's thread goals with the one sender-authorized, read-only snapshot call.
 * It never reads, takes, bumps or releases the /goal document binding and never writes a goal, so
 * it works with the goal panel closed, after any panel history, while another conversation's
 * panel is open, and concurrently.
 */
export async function readAgentThreadGoals(
  service: AgentDrivesSnapshotService,
  route: AgentRouteLike,
  conversationId: string
): Promise<{ revision: number; goals: AgentDriveGoal[] }> {
  const view = await service.agentGoalSnapshot({ route, conversationId })
  return {
    revision: view.revision,
    goals: view.goals.map((goal) => ({
      id: goal.id,
      title: goal.title,
      status: goal.status,
      ...(goal.spec?.objective ? { objective: goal.spec.objective } : {}),
      ...(goal.progress?.summary ? { progress: goal.progress.summary } : {})
    }))
  }
}
