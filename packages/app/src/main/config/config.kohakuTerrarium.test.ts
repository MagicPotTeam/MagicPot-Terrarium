import fs from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BuildEnv } from '@shared/config/buildEnv'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'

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

describe('config: agent KohakuTerrarium switch', () => {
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
