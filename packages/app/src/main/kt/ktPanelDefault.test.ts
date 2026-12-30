import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import { deepMerge } from '@shared/utils/utilTypes'
import { ktPanelDefaultPatch } from './ktPanelDefault'

const ON = {
  project_trace_config: { enable_agent_kohakuterrarium: true, agent_kohakuterrarium_default: true }
}
const OFF = {
  project_trace_config: {
    enable_agent_kohakuterrarium: false,
    agent_kohakuterrarium_default: false
  }
}
/** What the config holds of the switch and of the record beside it, as it was stored. */
const trace = (enable: unknown, record?: unknown) => {
  const stored: Record<string, unknown> = { enable_agent_kohakuterrarium: enable }
  if (record !== undefined) stored['agent_kohakuterrarium_default'] = record
  return { project_trace_config: stored }
}

/** The config as initConfig hands it to the hook: the defaults merged over what was stored. */
const loaded = (stored: Record<string, unknown>): Config =>
  deepMerge(DEFAULT_CONFIG as never, stored as never) as Config

const look = (found: string | null) => ({ findExtension: vi.fn(async () => found) })
const installed = () => look('/app/kohakuterrarium/extensions/vscode')
const missing = () => look(null)

describe('the KohakuTerrarium panel default decided at startup', () => {
  it('turns the panel on for who never chose, with it installed and no remote model', async () => {
    const deps = installed()
    expect(await ktPanelDefaultPatch(loaded({}), deps)).toEqual(ON)
    expect(deps.findExtension).toHaveBeenCalledOnce()
  })

  it('leaves it to who has no panel installed', async () => {
    const deps = missing()
    expect(await ktPanelDefaultPatch(loaded({}), deps)).toBeNull()
    expect(deps.findExtension).toHaveBeenCalledOnce()
  })

  it('leaves it to who uses a remote model service, without looking for the panel', async () => {
    const deps = installed()
    expect(await ktPanelDefaultPatch(loaded({ use_remote_llm: true }), deps)).toBeNull()
    expect(deps.findExtension).not.toHaveBeenCalled()
  })

  it.each(['true', 1, null])('takes a switch stored as %j as never chosen', async (value) => {
    expect(await ktPanelDefaultPatch(loaded(trace(value)), installed())).toEqual(ON)
    expect(await ktPanelDefaultPatch(loaded(trace(value)), missing())).toBeNull()
  })

  it('leaves a switch that already equals the default, panel or not', async () => {
    expect(await ktPanelDefaultPatch(loaded(ON), installed())).toBeNull()
    expect(await ktPanelDefaultPatch(loaded(OFF), missing())).toBeNull()
  })

  it('turns it off at the next start once the panel is gone', async () => {
    const deps = missing()
    expect(await ktPanelDefaultPatch(loaded(ON), deps)).toEqual(OFF)
    expect(deps.findExtension).toHaveBeenCalledOnce()
  })

  it('turns it off at the next start once a remote model is on, without looking for the panel', async () => {
    const deps = installed()
    expect(await ktPanelDefaultPatch(loaded({ ...ON, use_remote_llm: true }), deps)).toEqual(OFF)
    expect(deps.findExtension).not.toHaveBeenCalled()
  })

  it('turns it on again once the panel is back', async () => {
    expect(await ktPanelDefaultPatch(loaded(OFF), installed())).toEqual(ON)
  })

  describe.each([
    ['chosen on in settings', trace(true, false)],
    ['chosen off in settings', trace(false, true)],
    ['a true stored by a version without the record', trace(true)],
    ['a false stored by a version without the record', trace(false)],
    ['a true beside a record that is not a boolean', trace(true, 'yes')],
    ['a false beside a record that is null', trace(false, null)]
  ])('leaves %s alone for good', (_name, stored) => {
    it.each([
      ['with the panel installed', installed()],
      ['without the panel', missing()]
    ])('%s, without looking for it', async (_case, deps) => {
      expect(await ktPanelDefaultPatch(loaded(stored), deps)).toBeNull()
      expect(deps.findExtension).not.toHaveBeenCalled()
    })
  })

  it('leaves the config alone when the panel cannot be looked for', async () => {
    const deps = {
      findExtension: vi.fn(async () => {
        throw new Error('no disk')
      })
    }
    expect(await ktPanelDefaultPatch(loaded({}), deps)).toBeNull()
  })
})
