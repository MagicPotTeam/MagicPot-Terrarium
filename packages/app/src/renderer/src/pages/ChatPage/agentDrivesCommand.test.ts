import { describe, expect, it, vi } from 'vitest'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import {
  formatAgentDrivesList,
  formatAgentDrivesShow,
  isAgentDrivesCommand,
  parseAgentDrivesCommand,
  readAgentThreadGoals,
  type AgentDrivesSnapshotService
} from './agentDrivesCommand'

const lookup = (locale: unknown, key: string): unknown =>
  key
    .split('.')
    .reduce<unknown>(
      (value, part) => (value as Record<string, unknown> | undefined)?.[part],
      locale
    )
const translator = (locale: unknown) => (key: string, options?: Record<string, unknown>) => {
  const text = lookup(locale, key)
  if (typeof text !== 'string') return String(options?.defaultValue ?? key)
  let filled = text
  for (const [name, value] of Object.entries(options ?? {}))
    filled = filled.replaceAll(`{{${name}}}`, String(value))
  return filled
}
const route = { channel: 'canvas', scopeType: 'thread', scopeId: 'scope', threadId: 'pane' }
const goals = [
  { id: 'goal-1', title: 'Ship it', status: 'active', objective: 'Finish the release' },
  { id: 'goal-2', title: 'Clean up', status: 'paused' }
]

describe('/drives', () => {
  it('recognizes /drives words and nothing longer', () => {
    expect(isAgentDrivesCommand('/drives')).toBe(true)
    expect(isAgentDrivesCommand('/DRIVES list')).toBe(true)
    expect(isAgentDrivesCommand('/drives show goal-1')).toBe(true)
    expect(isAgentDrivesCommand('/drivesx')).toBe(false)
    expect(isAgentDrivesCommand('/drive')).toBe(false)
    expect(isAgentDrivesCommand('drives')).toBe(false)
  })

  it('parses list, show <id> and sends every mutation subcommand to /goal', () => {
    expect(parseAgentDrivesCommand('/drives')).toEqual({ action: 'list' })
    expect(parseAgentDrivesCommand('/drives list')).toEqual({ action: 'list' })
    expect(parseAgentDrivesCommand('/drives show goal-1')).toEqual({ action: 'show', id: 'goal-1' })
    for (const text of [
      '/drives create --title x',
      '/drives pause goal-1',
      '/drives resume goal-1',
      '/drives cancel goal-1',
      '/drives wake goal-1',
      '/drives progress goal-1 done',
      '/drives anything else'
    ])
      expect(parseAgentDrivesCommand(text)).toEqual({ action: 'goal' })
    expect(parseAgentDrivesCommand('/goal')).toBeUndefined()
  })

  it('rejects show without an id or with an unsafe id', () => {
    expect(() => parseAgentDrivesCommand('/drives show')).toThrow('Use /drives show <goal id>.')
    expect(() => parseAgentDrivesCommand('/drives show bad/id')).toThrow('Invalid goal id.')
    expect(parseAgentDrivesCommand('/drives show a b')).toEqual({ action: 'goal' })
  })

  it('formats the goal list and one goal in both locales', () => {
    const english = translator(en)
    expect(formatAgentDrivesList([], english)).toBe(en.chat.agent_drives.empty)
    const list = formatAgentDrivesList(goals, english)
    const lines = list.split('\n')
    expect(lines[0]).toBe(en.chat.agent_drives.list_title)
    expect(lines[1]).toContain('Ship it')
    expect(lines[1]).toContain('goal-1')
    expect(lines[1]).toContain(en.chat.agent_goal.status_active)
    expect(lines[2]).toContain('Clean up')
    expect(lines[2]).toContain(en.chat.agent_goal.status_paused)
    const shown = formatAgentDrivesShow(goals[0], 'goal-1', english)
    expect(shown).toContain('Finish the release')
    expect(shown).toContain('Ship it')
    expect(formatAgentDrivesShow(undefined, 'nope', english)).toBe(
      en.chat.agent_drives.not_found.replace('{{id}}', 'nope')
    )
    expect(formatAgentDrivesList(goals, translator(zh))).toContain(zh.chat.agent_drives.list_title)
  })

  const goalsView = {
    revision: 7,
    goals: [
      {
        id: 'goal-1',
        title: 'Ship it',
        status: 'active',
        spec: { objective: 'Finish the release' },
        progress: { summary: 'two of three' }
      }
    ]
  }
  const snapshotService = (
    view: {
      revision: number
      goals: Array<{
        id: string
        title: string
        status: string
        spec?: { objective?: string }
        progress?: { summary?: string }
      }>
    } = goalsView
  ): { agentGoalSnapshot: ReturnType<typeof vi.fn>; service: AgentDrivesSnapshotService } => {
    const agentGoalSnapshot = vi.fn(async () => view)
    return { agentGoalSnapshot, service: { agentGoalSnapshot } }
  }

  it('reads this conversation’s goals with one snapshot call and maps them for display', async () => {
    const { agentGoalSnapshot, service } = snapshotService()
    const view = await readAgentThreadGoals(service, route, 'lead')
    expect(agentGoalSnapshot).toHaveBeenCalledTimes(1)
    expect(agentGoalSnapshot).toHaveBeenCalledWith({ route, conversationId: 'lead' })
    expect(view).toEqual({
      revision: 7,
      goals: [
        {
          id: 'goal-1',
          title: 'Ship it',
          status: 'active',
          objective: 'Finish the release',
          progress: 'two of three'
        }
      ]
    })
  })

  it('keeps a goal without objective or progress minimal and maps an empty list', async () => {
    const minimal = snapshotService({
      revision: 2,
      goals: [{ id: 'g', title: 'T', status: 'paused' }]
    })
    expect(await readAgentThreadGoals(minimal.service, route, 'lead')).toEqual({
      revision: 2,
      goals: [{ id: 'g', title: 'T', status: 'paused' }]
    })
    const empty = snapshotService({ revision: 0, goals: [] })
    expect(await readAgentThreadGoals(empty.service, route, 'lead')).toEqual({
      revision: 0,
      goals: []
    })
  })

  it('surfaces a snapshot failure to the caller', async () => {
    const service: AgentDrivesSnapshotService = {
      agentGoalSnapshot: vi.fn(async () => {
        throw new Error('Access denied.')
      })
    }
    await expect(readAgentThreadGoals(service, route, 'lead')).rejects.toThrow('Access denied.')
  })

  it('has every /drives word in both locales', () => {
    for (const locale of [en, zh]) {
      expect(locale.chat.agent_drives.list_title).toBeTruthy()
      expect(locale.chat.agent_drives.list_item).toBeTruthy()
      expect(locale.chat.agent_drives.objective).toBeTruthy()
      expect(locale.chat.agent_drives.empty).toBeTruthy()
      expect(locale.chat.agent_drives.not_found).toBeTruthy()
      expect(locale.chat.agent_drives.use_goal).toBeTruthy()
      expect(locale.chat.agent_drives.unavailable).toBeTruthy()
      expect(locale.chat.agent_drives.usage).toBeTruthy()
      expect(locale.chat.composer_suggestions.command_drives).toBeTruthy()
      expect(locale.chat.composer_suggestions.hint_drives).toBeTruthy()
    }
  })
})
