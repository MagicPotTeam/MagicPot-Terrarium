import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readKtPanelAgents, writeKtPanelAgents } from './ktPanelPrograms'

vi.mock('node:fs/promises', async () => {
  const { fs } = await import('memfs')
  const promises = { ...fs.promises, readFile: vi.fn(fs.promises.readFile.bind(fs.promises)) }
  return { ...promises, default: promises }
})

const FILE = '/kt/panel-programs.json'
const AGENTS = { programs: ['helper_1'], models: { main_1: 'profile-two' } }

const add = (id: string): Promise<void> =>
  writeKtPanelAgents(FILE, 'project', (agents) => {
    agents.programs.push(id)
  })

beforeEach(async () => {
  const { vol } = await import('memfs')
  vol.reset()
})

describe('what is written down about the agents of a project', () => {
  it('is nothing while there is no file, and apart for each project', async () => {
    expect(await readKtPanelAgents(FILE, 'project')).toEqual({ programs: [], models: {} })
    await add('helper_1')
    await writeKtPanelAgents(FILE, 'project', (agents) => {
      agents.models.main_1 = 'profile-two'
    })
    expect(await readKtPanelAgents(FILE, 'project')).toEqual(AGENTS)
    expect(await readKtPanelAgents(FILE, 'another')).toEqual({ programs: [], models: {} })
  })

  it('keeps which agents are without their scheduled tasks, while there are any', async () => {
    await writeKtPanelAgents(FILE, 'project', (agents) => {
      agents.tasksAway = ['helper_1', 'helper_1']
    })
    await add('helper_2')
    expect((await readKtPanelAgents(FILE, 'project')).tasksAway).toEqual(['helper_1'])
    await writeKtPanelAgents(FILE, 'project', (agents) => {
      agents.tasksAway = []
    })
    expect(await readKtPanelAgents(FILE, 'project')).toEqual({
      programs: ['helper_2'],
      models: {}
    })
  })

  it('is not written over after a read that failed', async () => {
    const { vol } = await import('memfs')
    const { readFile } = await import('node:fs/promises')
    await add('helper_1')
    const before = vol.readFileSync(FILE, 'utf8')
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' })
    for (let i = 0; i < 4; i += 1) vi.mocked(readFile).mockRejectedValueOnce(busy)
    await expect(add('helper_2')).rejects.toThrow('busy')
    expect(vol.readFileSync(FILE, 'utf8')).toBe(before)
    // Held only for a moment: asked again and read.
    for (let i = 0; i < 2; i += 1) vi.mocked(readFile).mockRejectedValueOnce(busy)
    await add('helper_2')
    expect((await readKtPanelAgents(FILE, 'project')).programs).toEqual(['helper_1', 'helper_2'])
  })

  it.each(['{"project":', '[1]', '"x"'])(
    'puts broken content %j aside and keeps it',
    async (text) => {
      const { vol } = await import('memfs')
      vol.mkdirSync('/kt', { recursive: true })
      vol.writeFileSync(FILE, text)
      expect(await readKtPanelAgents(FILE, 'project')).toEqual({ programs: [], models: {} })
      const aside = vol.readdirSync('/kt').map(String)
      expect(aside).toHaveLength(1)
      expect(aside[0]).toMatch(/^panel-programs\.json\.broken-\d+$/)
      expect(vol.readFileSync(`/kt/${aside[0]!}`, 'utf8')).toBe(text)
    }
  )

  it('does not grow for ever', async () => {
    await writeKtPanelAgents(FILE, 'project', (agents) => {
      for (let i = 0; i < 2100; i += 1) agents.models[`a_${i}`] = 'm'
    })
    const kept = Object.keys((await readKtPanelAgents(FILE, 'project')).models)
    expect(kept).toHaveLength(2000)
    expect(kept[0]).toBe('a_100')
  })
})
