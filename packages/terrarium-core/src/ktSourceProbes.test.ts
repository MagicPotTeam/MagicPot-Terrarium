import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

import { ktMergeTakesCreature, ktSourceVersion, ktSpawnJoins } from './ktSourceProbes'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-probe-test-'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

const copy = (name: string, files: Record<string, string>): string => {
  for (const [file, text] of Object.entries(files)) {
    const at = path.join(root, name, 'src', 'kohakuterrarium', ...file.split('/'))
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.writeFileSync(at, text)
  }
  return path.join(root, name)
}

describe('what is read from the source of a copy of KohakuTerrarium', () => {
  const SPAWN = 'terrarium/commands/spawn.py'
  const TOPOLOGY = 'api/routes/sessions_v2/topology.py'

  it('is read from the newer source', async () => {
    const newer = copy('newer', {
      [SPAWN]:
        'spawned = await engine.add_creature(\r\n    recipe,\r\n    graph=focus.graph_id,\r\n)',
      [TOPOLOGY]:
        'async def merge_sessions(\r\n    channel: str | None = None,\r\n    creature: str | None = None,\r\n):'
    })
    expect([await ktSpawnJoins(newer), await ktMergeTakesCreature(newer)]).toEqual([true, true])
  })

  it('gives the version that the source says', async () => {
    const at = copy('versioned', { '__init__.py': 'import x\r\n__version__ = "2.2.7"\r\n' })
    expect(await ktSourceVersion(at)).toBe('2.2.7')
    expect(await ktSourceVersion(path.join(root, 'nothing'))).toBeUndefined()
  })

  it('is a no for the older source, and where there is none', async () => {
    const older = copy('older', {
      'builtins/user_commands/spawn.py': 'spawned = await engine.add_creature(recipe, io="none")',
      [TOPOLOGY]: 'async def merge_sessions(\n    channel: str | None = None,\n):'
    })
    for (const at of [older, path.join(root, 'nothing')])
      expect([await ktSpawnJoins(at), await ktMergeTakesCreature(at)]).toEqual([false, false])
  })
})
