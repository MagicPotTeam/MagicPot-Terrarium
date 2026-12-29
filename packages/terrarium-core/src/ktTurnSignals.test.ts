import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ktHasTurnEvents } from './ktTurnSignals'

vi.mock('node:fs/promises', async () => {
  const { fs } = await import('memfs')
  return { ...fs.promises, default: fs.promises }
})

const FILE = '/kt/src/kohakuterrarium/terrarium/events.py'

beforeEach(async () => {
  const { vol } = await import('memfs')
  vol.reset()
  vol.mkdirSync('/kt/src/kohakuterrarium/terrarium', { recursive: true })
})

describe('ktHasTurnEvents', () => {
  it.each([
    ['class EventKind(str, Enum):\n    CREATURE_TURN = "creature_turn"\n', true],
    ["class EventKind:\r\n    CREATURE_TURN = 'creature_turn'\r\n", true],
    ['class EventKind:\n    CREATURE_STARTED = "creature_started"\n', false],
    ['# There is no CREATURE_TURN = "creature_turn" here.\n', false],
    ['', false]
  ])('reads %j as %s', async (source, has) => {
    const { vol } = await import('memfs')
    vol.writeFileSync(FILE, source)
    expect(await ktHasTurnEvents('/kt')).toBe(has)
  })

  it('says no when the file is not there or cannot be read', async () => {
    expect(await ktHasTurnEvents('/kt')).toBe(false)
    expect(await ktHasTurnEvents('/moved')).toBe(false)
    const { vol } = await import('memfs')
    vol.mkdirSync(FILE)
    expect(await ktHasTurnEvents('/kt')).toBe(false)
  })
})
