import { describe, expect, it } from 'vitest'
import type { AgentTeamRoster } from '@shared/api/agentTeam'
import {
  formatAgentTeamChannels,
  parseAgentTeamCommand,
  resolveAgentTeamCommandTarget
} from './agentTeamCommand'

const member = (id: string, name: string, state: 'live' | 'removed' = 'live') => ({
  id,
  name,
  role: 'worker',
  profileId: null,
  state,
  createdAt: 1
})
const roster: AgentTeamRoster = {
  version: 1,
  team: { scope: 's', thread: 't', lead: 'lead-id' },
  generation: 0,
  ended: false,
  members: [member('m1', 'writer'), member('m2', 'm1'), member('m3', 'gone', 'removed')],
  channels: [
    { name: 'tasks', kind: 'broadcast', description: '', listeners: ['m1'], senders: ['lead-id'] },
    { name: 'results', kind: 'broadcast', description: '', senders: ['m1'] }
  ],
  wires: [],
  origin: 'main'
}

describe('team commands', () => {
  it('parses the commands and their one argument', () => {
    expect(parseAgentTeamCommand('/spawn  @kt-biome/creatures/swe ')).toEqual({
      kind: 'spawn',
      recipe: '@kt-biome/creatures/swe'
    })
    expect(parseAgentTeamCommand('/START @writer')).toEqual({ kind: 'start', target: 'writer' })
    expect(parseAgentTeamCommand('/stop')).toEqual({ kind: 'stop' })
    expect(parseAgentTeamCommand('/channels writer')).toEqual({
      kind: 'channels',
      target: 'writer'
    })
    for (const text of ['/stopwatch', 'stop', '/starts', 'say /stop'])
      expect(parseAgentTeamCommand(text)).toBeUndefined()
    expect(() => parseAgentTeamCommand('/spawn')).toThrow('usage: /spawn <recipe>')
    expect(() => parseAgentTeamCommand('/stop one two')).toThrow('usage: /stop [name]')
  })

  it('finds a target by id, then by name, then the open conversation', () => {
    const find = (target?: string, current = 'lead-id') =>
      resolveAgentTeamCommandTarget(target, current, 'lead-id', roster)
    expect(find()).toEqual({ id: 'lead-id', name: 'lead', lead: true })
    expect(find('root')?.lead).toBe(true)
    expect(find(undefined, 'm1')).toEqual({ id: 'm1', name: 'writer', lead: false })
    expect(find('writer')?.id).toBe('m1')
    // An id wins over another member that carries it as its name.
    expect(find('m1')?.name).toBe('writer')
    expect(find('gone')).toBeUndefined()
    expect(resolveAgentTeamCommandTarget('writer', 'lead-id', 'lead-id', undefined)).toBeUndefined()
  })

  it('lists the channels one creature is wired to', () => {
    const show = (id: string, name: string) =>
      formatAgentTeamChannels({ id, name, lead: false }, roster)
    expect(show('m1', 'writer')).toBe(
      'Channels for writer:\n  listen: tasks\n  send:   results'
    )
    expect(show('lead-id', 'lead')).toBe('Channels for lead:\n  send:   tasks')
    expect(show('m2', 'm1')).toBe('m1: no channels (single-creature setup?)')
  })
})
