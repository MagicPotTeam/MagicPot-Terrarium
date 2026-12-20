import { describe, expect, it } from 'vitest'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import {
  findAgentHelpEntry,
  formatAgentHelp,
  formatAgentHelpCommand,
  isAgentHelpCommand,
  parseAgentHelpCommand,
  type AgentHelpEntry
} from './agentHelpCommand'

const entries: AgentHelpEntry[] = [
  { name: 'goal', description: 'Open the goals' },
  { name: 'team', aliases: ['graph'], argumentHint: '[status]', description: 'Show the team' },
  { name: 'help', aliases: ['h', '?'], argumentHint: '[command]', description: 'List commands' }
]

describe('/help', () => {
  it('recognizes /help and its h and ? aliases, and nothing longer', () => {
    expect(isAgentHelpCommand('/help')).toBe(true)
    expect(isAgentHelpCommand('/HELP status')).toBe(true)
    expect(isAgentHelpCommand('/h')).toBe(true)
    expect(isAgentHelpCommand('/? fork')).toBe(true)
    expect(isAgentHelpCommand('/helper')).toBe(false)
    expect(isAgentHelpCommand('/helpx')).toBe(false)
    expect(isAgentHelpCommand('/status')).toBe(false)
    expect(isAgentHelpCommand('help')).toBe(false)
  })

  it('parses the list form and one command name', () => {
    expect(parseAgentHelpCommand('/help')).toEqual({})
    expect(parseAgentHelpCommand('/help /status')).toEqual({ name: 'status' })
    expect(parseAgentHelpCommand('/help FORK')).toEqual({ name: 'fork' })
    expect(parseAgentHelpCommand('/h team')).toEqual({ name: 'team' })
    expect(parseAgentHelpCommand('/?')).toEqual({})
    expect(parseAgentHelpCommand('/help ?')).toEqual({ name: '?' })
    expect(parseAgentHelpCommand('/help /?')).toEqual({ name: '?' })
    expect(parseAgentHelpCommand('/status')).toBeUndefined()
  })

  it('rejects extra words and names that are not command names', () => {
    expect(() => parseAgentHelpCommand('/help status extra')).toThrow(
      'Use /help or /help <command>.'
    )
    expect(() => parseAgentHelpCommand('/help bad!name')).toThrow('Use /help or /help <command>.')
    expect(() => parseAgentHelpCommand(`/help ${'a'.repeat(40)}`)).toThrow(
      'Use /help or /help <command>.'
    )
  })

  it('formats every command in order with its argument hint and aliases', () => {
    const text = formatAgentHelp(entries, {
      commands: 'Commands',
      aliases: 'aliases',
      none: 'none'
    })
    expect(text.split('\n')).toEqual([
      'Commands',
      '  /goal — Open the goals',
      '  /team [status] (aliases: /graph) — Show the team',
      '  /help [command] (aliases: /h, /?) — List commands'
    ])
    expect(formatAgentHelp([], { commands: 'Commands', aliases: 'aliases', none: 'nothing' })).toBe(
      'nothing'
    )
    expect(formatAgentHelpCommand(entries[0], 'aliases')).toBe('/goal — Open the goals')
  })

  it('finds a command by its name or any alias', () => {
    expect(findAgentHelpEntry(entries, 'team')?.name).toBe('team')
    expect(findAgentHelpEntry(entries, 'graph')?.name).toBe('team')
    expect(findAgentHelpEntry(entries, 'h')?.name).toBe('help')
    expect(findAgentHelpEntry(entries, '?')?.name).toBe('help')
    expect(findAgentHelpEntry(entries, 'nope')).toBeUndefined()
    expect(parseAgentHelpCommand('/help ?')).toEqual({ name: '?' })
    expect(findAgentHelpEntry(entries, parseAgentHelpCommand('/help ?')!.name!)?.name).toBe('help')
    expect(findAgentHelpEntry(entries, parseAgentHelpCommand('/help /?')!.name!)?.name).toBe('help')
  })

  it('has every /help word in both locales', () => {
    for (const locale of [en, zh]) {
      expect(locale.chat.agent_help.list_title).toBeTruthy()
      expect(locale.chat.agent_help.aliases).toBeTruthy()
      expect(locale.chat.agent_help.empty).toBeTruthy()
      expect(locale.chat.agent_help.unknown).toBeTruthy()
      expect(locale.chat.agent_help.usage).toBeTruthy()
      expect(locale.chat.composer_suggestions.command_help).toBeTruthy()
      expect(locale.chat.composer_suggestions.hint_help).toBeTruthy()
    }
  })
})
