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

/** What initConfig makes of a config file holding `stored`. */
const loadWith = async (stored: unknown) => {
  await fs.writeFile(path.join(tempDir, 'config.json'), JSON.stringify(stored), 'utf8')
  const configModule = await loadConfigModule()
  await configModule.initConfig()
  return configModule
}

describe('rust_host_config', () => {
  beforeEach(async () => {
    tempDir = await createNodeTestArtifactDir('config-rust-host')
    delete process.env['MAGICPOT_USER_DATA_DIR']
    delete process.env['MAGICPOT_STORAGE_ROOT']
  })

  afterEach(async () => {
    delete process.env['MAGICPOT_USER_DATA_DIR']
    delete process.env['MAGICPOT_STORAGE_ROOT']
    await fs.rm(tempDir, { recursive: true, force: true })
    tempDir = ''
    vi.clearAllMocks()
  })

  it('defaults to the TypeScript implementation for every service', () => {
    const defaults = DEFAULT_CONFIG.rust_host_config ?? {}
    expect(Object.values(defaults)).not.toHaveLength(0)
    for (const engine of Object.values(defaults)) expect(engine).toBe('ts')
  })

  it('backfills the whole section when loading an older config file', async () => {
    const configModule = await loadWith({ use_remote_llm: true, llm_config: { api_profiles: [] } })
    expect(configModule.getConfig().rust_host_config).toEqual(DEFAULT_CONFIG.rust_host_config)
  })

  it('keeps what a file holds and backfills the services it does not mention', async () => {
    const configModule = await loadWith({
      rust_host_config: { target_scheme: 'rust', custom_skill: 'shadow' }
    })
    expect(configModule.getConfig().rust_host_config).toEqual({
      ...DEFAULT_CONFIG.rust_host_config,
      target_scheme: 'rust',
      custom_skill: 'shadow'
    })
  })

  it('loads with values of the wrong shape, leaving them for the main process to read defensively', async () => {
    const configModule = await loadWith({
      rust_host_config: { target_scheme: 'fast', custom_skill: 2, qapp: null }
    })
    // deepMerge keeps the default for a field that is null; other wrong values pass as they are.
    expect(configModule.getConfig().rust_host_config).toEqual({
      ...DEFAULT_CONFIG.rust_host_config,
      target_scheme: 'fast',
      custom_skill: 2
    })
    const odd = await loadWith({ rust_host_config: 'rust' })
    expect(odd.getConfig().rust_host_config).toBe('rust')
  })

  it('saves the section with the file, as any other field', async () => {
    const configModule = await loadWith({})
    await configModule.saveConfig({
      ...configModule.getConfig(),
      rust_host_config: { ...DEFAULT_CONFIG.rust_host_config, target_scheme: 'rust' }
    })
    const onDisk = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
    expect(onDisk.rust_host_config).toEqual({
      ...DEFAULT_CONFIG.rust_host_config,
      target_scheme: 'rust'
    })
  })
})
