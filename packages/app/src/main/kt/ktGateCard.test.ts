import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('fs')

const gate = readFileSync(
  path.resolve('packages/runtime-assets/resources/kt/creature/magicpot_gate.py'),
  'utf8'
).replace(/\r\n/g, '\n')
const ask = gate.slice(gate.indexOf('    async def _ask('))

describe('the confirm card of the MagicPot agent', () => {
  // KohakuTerrarium takes a card without them for a plain question, which a Gem may answer.
  it('names the tool and its arguments, so that KohakuTerrarium knows an approval', () => {
    const payload = ask.slice(ask.indexOf('payload={'), ask.indexOf('reply = await'))
    expect(payload).toContain('"tool": tool,')
    expect(payload).toContain('"args": [')
    expect(payload).toContain('for name, value in args.items()')
  })

  it('refuses an answer that another agent or program signed, before it looks for a yes', () => {
    const signed = ask.indexOf(
      'if getattr(reply, "user", None):\n            raise PluginBlockError('
    )
    const yes = ask.indexOf(
      'if reply.action_id != "allow_once":\n            raise PluginBlockError('
    )
    expect(signed).toBeGreaterThan(ask.indexOf('reply = await'))
    expect(yes).toBeGreaterThan(signed)
  })
})
