import fs from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BuildEnv } from '@shared/config/buildEnv'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'
import { ktPanelDefaultPatch } from '../kt/ktPanelDefault'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn()
  }
}))

vi.mock(import('./buildEnv'), () => ({
  getBuildEnv: vi.fn()
}))

// The same in-memory fs as the shared setup: the config file lives in memfs, the
// artifact directory stays on the real disk, so no user config is ever read.
vi.mock('node:fs', async () => {
  const { fs: memfs } = await import('memfs')
  return { ...memfs, default: memfs }
})

let tempDir = ''

const createBuildEnv = (): BuildEnv => ({
  ...DEFAULT_BUILD_ENV,
  pathMap: {
    ...DEFAULT_BUILD_ENV.pathMap,
    data: tempDir
  }
})

const loadConfigModule = async () => {
  vi.resetModules()
  const buildEnvModule = await import('./buildEnv')
  vi.mocked(buildEnvModule.getBuildEnv).mockReturnValue(createBuildEnv())
  return import('./config')
}

/** The rule the hook beforeShow hands to initConfig decides by, with the lookup of the panel
 * injected (counted: the panel is looked for at most once per start). */
const withPanel = (found: string | null) => {
  const deps = { findExtension: vi.fn(async () => found) }
  return { deps, hook: (config: Config) => ktPanelDefaultPatch(config, deps) }
}
const installed = () => path.join(tempDir, 'kohakuterrarium', 'extensions', 'vscode')
const configFile = () => path.join(tempDir, 'config.json')

/** The switch and the record beside it, as a config holds them (absent reads as undefined). */
const traceOf = (trace: Record<string, unknown> | undefined) => ({
  enable: trace?.enable_agent_kohakuterrarium,
  record: trace?.agent_kohakuterrarium_default
})
const ON = { enable: true, record: true }
const OFF = { enable: false, record: false }
/** What the user's turn of the switch in settings writes. */
const chosen = (enable: boolean) => ({ enable, record: !enable })
const storedTrace = async () =>
  traceOf(JSON.parse(await fs.readFile(configFile(), 'utf8')).project_trace_config)
const writeConfig = (config: Record<string, unknown>) =>
  fs.writeFile(configFile(), JSON.stringify(config, null, 2), 'utf8')
/** Lets a config file settle in its normalised form, as earlier starts left it. */
const settle = async () => {
  await (await loadConfigModule()).initConfig()
  return fs.readFile(configFile(), 'utf8')
}

beforeEach(async () => {
  tempDir = await createNodeTestArtifactDir('config-kohaku-terrarium')
  delete process.env['MAGICPOT_USER_DATA_DIR']
  delete process.env['MAGICPOT_STORAGE_ROOT']
  const buildEnvModule = await import('./buildEnv')
  vi.mocked(buildEnvModule.getBuildEnv).mockReturnValue(createBuildEnv())
})

afterEach(async () => {
  delete process.env['MAGICPOT_USER_DATA_DIR']
  delete process.env['MAGICPOT_STORAGE_ROOT']
  await fs.rm(tempDir, { recursive: true, force: true })
  tempDir = ''
  vi.clearAllMocks()
})

describe('config: agent KohakuTerrarium switch', () => {
  it('keeps a saved true switch after a fresh read', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    await configModule.saveConfig({
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_kohakuterrarium: true
      }
    })
    expect(configModule.getConfig().project_trace_config.enable_agent_kohakuterrarium).toBe(true)

    const reloaded = await loadConfigModule()
    await reloaded.initConfig()
    expect(reloaded.getConfig().project_trace_config.enable_agent_kohakuterrarium).toBe(true)
    const stored = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
    expect(stored).toMatchObject({
      project_trace_config: { enable_agent_kohakuterrarium: true }
    })
  })

  it('reads back no such field when it was never set', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const trace = configModule.getConfig().project_trace_config
    expect('enable_agent_kohakuterrarium' in trace).toBe(false)
    const reloaded = await loadConfigModule()
    await reloaded.initConfig()
    expect('enable_agent_kohakuterrarium' in reloaded.getConfig().project_trace_config).toBe(false)
  })
})

describe('config: the KohakuTerrarium default decided at startup', () => {
  it('is on in memory and in the file for who never chose, and stays on at the next start', async () => {
    const first = withPanel(installed())
    const configModule = await loadConfigModule()
    await configModule.initConfig(first.hook)
    expect(traceOf(configModule.getConfig().project_trace_config)).toEqual(ON)
    // Decided once per start, from the config as it was loaded.
    expect(first.deps.findExtension).toHaveBeenCalledOnce()
    expect(await storedTrace()).toEqual(ON)

    const next = withPanel(installed())
    const again = await loadConfigModule()
    await again.initConfig(next.hook)
    expect(traceOf(again.getConfig().project_trace_config)).toEqual(ON)
    // Still following the default: looked for again, and the answer changes nothing.
    expect(next.deps.findExtension).toHaveBeenCalledOnce()
    expect(await storedTrace()).toEqual(ON)
  })

  it('writes once, and leaves the file as it is at the next start', async () => {
    // A fresh file is still normalised by the start after it writes it (a few quick app fields,
    // see config.test.ts), whoever decides the default: settled first, so that only the default
    // is left to write.
    await settle()
    const { hook } = withPanel(installed())
    const configModule = await loadConfigModule()
    await configModule.initConfig(hook)
    const written = await fs.readFile(configFile(), 'utf8')
    expect(await storedTrace()).toEqual(ON)

    const next = withPanel(installed())
    const again = await loadConfigModule()
    await again.initConfig(next.hook)
    expect(await fs.readFile(configFile(), 'utf8')).toBe(written)
    expect(traceOf(again.getConfig().project_trace_config)).toEqual(ON)
    expect(next.deps.findExtension).toHaveBeenCalledOnce()
  })

  it('reads back no such field for who has no panel installed', async () => {
    const { hook, deps } = withPanel(null)
    const configModule = await loadConfigModule()
    await configModule.initConfig(hook)
    expect(traceOf(configModule.getConfig().project_trace_config)).toEqual({
      enable: undefined,
      record: undefined
    })
    expect(await storedTrace()).toEqual({ enable: undefined, record: undefined })
    expect(deps.findExtension).toHaveBeenCalledOnce()
  })

  it('follows the panel: on, off once it is gone, on again once it is back', async () => {
    const on = withPanel(installed())
    const first = await loadConfigModule()
    await first.initConfig(on.hook)
    expect(traceOf(first.getConfig().project_trace_config)).toEqual(ON)
    expect(await storedTrace()).toEqual(ON)

    const gone = withPanel(null)
    const second = await loadConfigModule()
    await second.initConfig(gone.hook)
    expect(gone.deps.findExtension).toHaveBeenCalledOnce()
    expect(traceOf(second.getConfig().project_trace_config)).toEqual(OFF)
    expect(await storedTrace()).toEqual(OFF)

    const back = withPanel(installed())
    const third = await loadConfigModule()
    await third.initConfig(back.hook)
    expect(traceOf(third.getConfig().project_trace_config)).toEqual(ON)
    expect(await storedTrace()).toEqual(ON)
  })

  it('turns it off at the next start once a remote model is on, without looking for the panel', async () => {
    const on = withPanel(installed())
    const first = await loadConfigModule()
    await first.initConfig(on.hook)
    await first.saveConfig({ use_remote_llm: true })

    const next = withPanel(installed())
    const configModule = await loadConfigModule()
    await configModule.initConfig(next.hook)
    expect(next.deps.findExtension).not.toHaveBeenCalled()
    expect(configModule.getConfig().use_remote_llm).toBe(true)
    expect(traceOf(configModule.getConfig().project_trace_config)).toEqual(OFF)
    expect(await storedTrace()).toEqual(OFF)
  })

  describe.each([
    ['chosen on in settings', chosen(true)],
    ['chosen off in settings', chosen(false)],
    ['a true stored by a version without the record', { enable: true, record: undefined }],
    ['a false stored by a version without the record', { enable: false, record: undefined }]
  ])('never changes a switch %s', (_name, kept) => {
    const withRecord = (trace: Record<string, unknown>) => {
      const stored: Record<string, unknown> = {
        enable_agent_kohakuterrarium: trace.enable
      }
      if (trace.record !== undefined) stored['agent_kohakuterrarium_default'] = trace.record
      return stored
    }
    it.each([
      ['with the panel installed', false, installed()],
      ['without the panel', false, null],
      ['with a remote model on', true, installed()]
    ])('%s', async (_case, remote, found) => {
      await writeConfig({
        ...DEFAULT_CONFIG,
        use_remote_llm: remote,
        project_trace_config: {
          ...DEFAULT_CONFIG.project_trace_config,
          ...withRecord(kept)
        }
      })
      const before = await settle()
      const { hook, deps } = withPanel(found)
      const configModule = await loadConfigModule()
      await configModule.initConfig(hook)
      expect(deps.findExtension).not.toHaveBeenCalled()
      expect(traceOf(configModule.getConfig().project_trace_config)).toEqual(kept)
      expect(await fs.readFile(configFile(), 'utf8')).toBe(before)
    })
  })

  it('takes a switch stored as null as never chosen', async () => {
    await writeConfig({
      ...DEFAULT_CONFIG,
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_kohakuterrarium: null
      }
    })
    const { hook, deps } = withPanel(installed())
    const configModule = await loadConfigModule()
    await configModule.initConfig(hook)
    expect(deps.findExtension).toHaveBeenCalledOnce()
    expect(traceOf(configModule.getConfig().project_trace_config)).toEqual(ON)
    expect(await storedTrace()).toEqual(ON)
  })

  it('adds the default to the settings restored from the previous copy, and writes both', async () => {
    const savedProfile = {
      id: 'saved-profile',
      model_name: 'Saved Model',
      base_url: 'https://saved.example/v1',
      api_key: 'saved-key',
      is_ollama: false
    }
    await fs.writeFile(configFile(), '{"use_remote_llm": tr', 'utf8')
    await fs.writeFile(
      `${configFile()}.prev`,
      JSON.stringify(
        {
          ...DEFAULT_CONFIG,
          llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles: [savedProfile] }
        },
        null,
        2
      ),
      'utf8'
    )
    const { hook, deps } = withPanel(installed())
    const configModule = await loadConfigModule()
    await configModule.initConfig(hook)
    expect(deps.findExtension).toHaveBeenCalledOnce()
    expect(configModule.getConfig().llm_config.api_profiles).toEqual([savedProfile])
    expect(traceOf(configModule.getConfig().project_trace_config)).toEqual(ON)
    expect(configModule.consumeConfigRecoveryNotice()).toMatchObject({ kind: 'restored-previous' })
    const restored = JSON.parse(await fs.readFile(configFile(), 'utf8'))
    expect(restored.llm_config.api_profiles).toEqual([savedProfile])
    expect(traceOf(restored.project_trace_config)).toEqual(ON)
    expect(JSON.parse(await fs.readFile(`${configFile()}.prev`, 'utf8'))).toEqual(restored)
  })

  it('is on in memory only while a broken config is kept as it is, until the next save', async () => {
    const broken = '{"use_remote_llm": tr'
    await fs.writeFile(configFile(), broken, 'utf8')

    const { hook, deps } = withPanel(installed())
    const configModule = await loadConfigModule()
    await configModule.initConfig(hook)
    expect(traceOf(configModule.getConfig().project_trace_config)).toEqual(ON)
    expect(deps.findExtension).toHaveBeenCalledOnce()
    expect(await fs.readFile(configFile(), 'utf8')).toBe(broken)
    expect(configModule.consumeConfigRecoveryNotice()).toMatchObject({ kind: 'reset-to-defaults' })

    // The next save writes the settings in use, the default among them.
    await configModule.saveConfig({ use_remote_llm: false })
    expect(await storedTrace()).toEqual(ON)
  })

  it('goes on as without a hook when the hook rejects: same config, written and notified', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const configModule = await loadConfigModule()
    const committed = vi.fn()
    const stop = configModule.onConfigCommitted(committed)
    const emitted = vi.fn()
    configModule.listenConfig({ id: 'listener', onEnd: vi.fn(), onEvent: emitted })
    try {
      await configModule.initConfig()
      const withoutHook = {
        config: structuredClone(configModule.getConfig()),
        text: await fs.readFile(configFile(), 'utf8')
      }
      committed.mockClear()
      emitted.mockClear()
      await fs.rm(configFile(), { force: true })
      await fs.rm(`${configFile()}.prev`, { force: true })

      const failing = vi.fn(async () => {
        throw new Error('no module')
      })
      await expect(configModule.initConfig(failing)).resolves.toBeUndefined()
      expect(failing).toHaveBeenCalledOnce()
      expect(configModule.getConfig()).toEqual(withoutHook.config)
      expect(await fs.readFile(configFile(), 'utf8')).toBe(withoutHook.text)
      expect(committed).toHaveBeenCalledOnce()
      expect(emitted).toHaveBeenCalledOnce()
      expect(configModule.consumeConfigRecoveryNotice()).toBeNull()
      expect(error).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledWith(
        '[Config] Failed to decide the startup config defaults:',
        expect.objectContaining({ message: 'no module' })
      )
    } finally {
      stop()
      error.mockRestore()
    }
  })
})
