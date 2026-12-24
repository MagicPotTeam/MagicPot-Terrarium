import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '@shared/llm/types'
import { COMPOSER_COMMANDS } from './composerCommandCatalog'
import { isKtBlockedCommand, isKtConversation } from './ktCommands'
import { isReplayUserCommand } from './replayUserCommand'

const BLOCKED = [
  ...['goal', 'spawn', 'start', 'btw', 'tool'],
  ...['compact', 'branch', 'regen', 'edit', 'fork', 'repair-images'],
  ...['skill', 'scratchpad', 'system_prompt']
]
const KEPT = [
  ...['status', 'help', 'env', 'module', 'plugin'],
  ...['team', 'channels', 'jobs', 'triggers', 'drives', 'stop']
]

describe('isKtBlockedCommand', () => {
  it('has a decision for every command of the composer, so a new one must be sorted too', () => {
    expect(COMPOSER_COMMANDS.map((command) => command.name).sort()).toEqual(
      [...BLOCKED, ...KEPT].sort()
    )
  })

  it.each(
    COMPOSER_COMMANDS.flatMap((command) =>
      [command.name, ...(command.aliases ?? [])].map((spelling) => ({
        spelling,
        blocked: BLOCKED.includes(command.name)
      }))
    )
  )('/$spelling is blocked: $blocked', ({ spelling, blocked }) => {
    for (const input of [
      `/${spelling}`,
      `  /${spelling} text`,
      `/${spelling}\ntext`,
      `/${spelling.toUpperCase()}`
    ]) {
      expect(isKtBlockedCommand(input), input).toBe(blocked)
    }
  })

  it.each(['', '/', '/ regen', 'regen', 'say /regen', '/regenerate', '/nothing'])(
    'leaves the plain text %j alone',
    (input) => {
      expect(isKtBlockedCommand(input)).toBe(false)
    }
  )

  it('recognises a command exactly where the page does', () => {
    for (const input of [
      '/edit 1 a',
      '/EDIT',
      ' /edit',
      '/edit\t1',
      '/edit你好',
      '/edit-1',
      '/edit/'
    ]) {
      expect(isKtBlockedCommand(input), input).toBe(isReplayUserCommand(input))
    }
  })
})

describe('isKtConversation', () => {
  const user = (ktUserKey?: string): ChatMessage => ({
    role: 'user',
    content: 'question',
    ...(ktUserKey === undefined ? {} : { ktUserKey })
  })
  const answer: ChatMessage = { role: 'assistant', content: 'answer' }

  it.each<[string, ChatMessage[], boolean]>([
    ['no message yet', [], true],
    ['only messages sent with KohakuTerrarium', [user('one:a'), answer, user('one:b')], true],
    ['an older message without a key', [user(), answer, user('one:b')], false],
    ['a message copied from another conversation', [user('one:a'), answer, user('two:b')], false]
  ])('%s', (_label, messages, expected) => {
    expect(isKtConversation(true, 'one', messages)).toBe(expected)
    expect(isKtConversation(false, 'one', messages)).toBe(false)
  })
})
