import fs from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import iconv from 'iconv-lite'
import type { BuildEnv } from '@shared/config/buildEnv'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import {
  DEFAULT_CONFIG,
  DEFAULT_IMAGE_INTERROGATION_PROMPT,
  DEFAULT_IMAGE_INTERROGATION_SYSTEM_PROMPT,
  DEFAULT_IMAGE_INTERROGATION_USER_PROMPT,
  type Config
} from '@shared/config/config'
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

// File names in call logs, with the random temp-file part folded: config.json.<uuid>.tmp -> .tmp
const fsCalls = vi.hoisted(() => ({
  log: null as string[] | null,
  label: (filePath: string): string =>
    (filePath.split(/[\\/]/).pop() ?? filePath).replace(/\.[0-9a-f-]{36}\.tmp$/, '.tmp')
}))

// The same in-memory fs as the shared setup, with renameSync recorded for commit-order checks.
vi.mock('node:fs', async () => {
  const { fs: memfs } = await import('memfs')
  const renameSync = (from: string, to: string): void => {
    fsCalls.log?.push(`renameSync ${fsCalls.label(from)} -> ${fsCalls.label(to)}`)
    memfs.renameSync(from, to)
  }
  const mocked = { ...memfs, renameSync }
  return { ...mocked, default: mocked }
})

type ConfigFileHandle = Awaited<ReturnType<typeof fs.open>>

/** Wraps a FileHandle so each method call is reported after it completes. */
function observeHandle(
  handle: ConfigFileHandle,
  afterCall: (method: string) => void | Promise<void>
): ConfigFileHandle {
  return new Proxy(handle, {
    get(target, property) {
      const value = Reflect.get(target, property)
      if (typeof value !== 'function') return value
      return async (...args: unknown[]) => {
        const result = await value.apply(target, args)
        await afterCall(String(property))
        return result
      }
    }
  })
}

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

describe('config', () => {
  beforeEach(async () => {
    tempDir = await createNodeTestArtifactDir('config')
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

  it.each([false, true])(
    'purges retired credentials from an existing recovery copy (active migrated: %s)',
    async (alreadyMigrated) => {
      const retired = {
        ...DEFAULT_CONFIG,
        download_dir: 'keep-previous-projects',
        figma_config: { access_token: 'removed-figma-secret' },
        aigc3d_config: { api_key: 'removed-3d-secret' },
        llm_config: {
          ...DEFAULT_CONFIG.llm_config,
          api_profiles: [
            { id: 'removed', call_type: 'tripo', api_key: 'removed-tripo-secret' },
            { id: 'kept', api_key: 'keep-api-key', api_secret: 'removed-legacy-secret' }
          ]
        }
      }
      const configPath = path.join(tempDir, 'config.json')
      const backupPath = `${configPath}.broken-fixture.bak`
      const original = JSON.stringify(retired)
      await fs.writeFile(configPath, alreadyMigrated ? JSON.stringify(DEFAULT_CONFIG) : original)
      await fs.writeFile(`${configPath}.prev`, original)
      await fs.writeFile(backupPath, original)
      const configModule = await loadConfigModule()
      await configModule.initConfig()
      const previous = JSON.parse(await fs.readFile(`${configPath}.prev`, 'utf8'))
      expect(previous).not.toHaveProperty('figma_config')
      expect(previous).not.toHaveProperty('aigc3d_config')
      expect(previous.download_dir).toBe('keep-previous-projects')
      expect(previous.llm_config.api_profiles).toEqual([{ id: 'kept', api_key: 'keep-api-key' }])
      expect(await fs.readFile(backupPath, 'utf8')).toBe(original)
      await configModule.initConfig()
      expect(JSON.parse(await fs.readFile(`${configPath}.prev`, 'utf8'))).toEqual(previous)
    }
  )

  it('persists and explicitly clears the Agent image profile link without migrating an implicit backend', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const text = {
      id: 'text-only',
      model_name: 'fixture-text',
      base_url: 'https://text.fixture/v1',
      api_key: 'fixture-text-key'
    }
    const image = {
      id: 'image-backend',
      model_name: 'fixture-image-backend',
      call_type: 'cliproxyapi',
      base_url: 'https://image.fixture/codex',
      api_key: 'fixture-image-key'
    }
    await configModule.saveConfig({ llm_config: { api_profiles: [text, image] } })
    expect(
      configModule.getConfig().llm_config.api_profiles[0].codex_image_profile_id
    ).toBeUndefined()
    await configModule.saveConfig({
      llm_config: { api_profiles: [{ ...text, codex_image_profile_id: image.id }, image] }
    })
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.api_profiles[0]).toMatchObject({
      id: text.id,
      codex_image_profile_id: image.id,
      api_key: text.api_key
    })
    await configModule.saveConfig({
      llm_config: { api_profiles: [{ ...text, codex_image_profile_id: undefined }, image] }
    })
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.api_profiles[0]).not.toHaveProperty(
      'codex_image_profile_id'
    )
    expect(
      JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8')).llm_config
        .api_profiles[0]
    ).not.toHaveProperty('codex_image_profile_id')
  })

  it('derives the project root for a fresh explicitly unified Data directory', async () => {
    const storageRoot = tempDir
    tempDir = path.join(storageRoot, 'Data')
    process.env['MAGICPOT_STORAGE_ROOT'] = storageRoot
    await fs.mkdir(tempDir, { recursive: true })
    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().download_dir).toBe(path.join(path.dirname(tempDir), 'Projects'))
  })

  it('repairs a stale non-empty project root in an explicitly unified target config', async () => {
    const storageRoot = tempDir
    tempDir = path.join(storageRoot, 'Data')
    process.env['MAGICPOT_STORAGE_ROOT'] = storageRoot
    await fs.mkdir(tempDir, { recursive: true })
    await fs.writeFile(
      path.join(tempDir, 'config.json'),
      JSON.stringify({ ...DEFAULT_CONFIG, download_dir: path.join(tempDir, 'old-projects') }),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const expected = path.join(path.dirname(tempDir), 'Projects')
    expect(configModule.getConfig().download_dir).toBe(expected)
    expect(
      JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8')).download_dir
    ).toBe(expected)
  })

  it('preserves download_dir for a legacy user-data layout', async () => {
    const legacyProjects = path.join(tempDir, 'legacy-projects')
    await fs.writeFile(
      path.join(tempDir, 'config.json'),
      JSON.stringify({ ...DEFAULT_CONFIG, download_dir: legacyProjects }),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().download_dir).toBe(legacyProjects)
  })

  it('does not infer a unified layout from an otherwise unknown Data basename', async () => {
    tempDir = path.join(tempDir, 'Data')
    const legacyProjects = path.join(tempDir, 'legacy-projects')
    await fs.mkdir(tempDir, { recursive: true })
    await fs.writeFile(
      path.join(tempDir, 'config.json'),
      JSON.stringify({ ...DEFAULT_CONFIG, download_dir: legacyProjects }),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().download_dir).toBe(legacyProjects)
  })

  it('preserves download_dir when the legacy exact user-data override is named Data', async () => {
    tempDir = path.join(tempDir, 'Data')
    const legacyProjects = path.join(tempDir, 'legacy-projects')
    process.env['MAGICPOT_USER_DATA_DIR'] = tempDir
    await fs.mkdir(tempDir, { recursive: true })
    await fs.writeFile(
      path.join(tempDir, 'config.json'),
      JSON.stringify({ ...DEFAULT_CONFIG, download_dir: legacyProjects }),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().download_dir).toBe(legacyProjects)
  })

  it('creates new configs with the local LLM proxy and MCP server disabled', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().magic_agent_sdk_server_config).toEqual({
      enable_server: false,
      port: 0,
      access_token: '',
      actor_kind: '',
      actor_id: ''
    })
    expect(configModule.getConfig().local_llm_server_config.enable_server).toBe(false)
    expect(configModule.getConfig().mcp_config.server.enabled).toBe(false)
    expect(configModule.getConfig().mcp_config.server.expose_resources).toBe(false)
    const savedConfig = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
    expect(savedConfig.local_llm_server_config.enable_server).toBe(false)
    expect(savedConfig.mcp_config.server.enabled).toBe(false)
    expect(savedConfig.mcp_config.server.expose_resources).toBe(false)
  })

  it('persists scoped skill deny lists and hash receipts without default registrations or bodies', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillSessions).toBeUndefined()
    const records = [
      {
        owner: 'a'.repeat(64),
        revision: 1,
        disabledIds: ['skill-one'],
        receipts: [{ operationId: 'disable-one', digest: 'b'.repeat(64) }]
      }
    ]
    await configModule.saveConfig({ llm_config: { proceduralSkillSessions: records } })
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillSessions).toEqual(records)
    expect(configModule.getConfig().llm_config.proceduralSkillPackages).toBeUndefined()
  })
  it('persists skill-context disclosure opt-ins independently with no implicit defaults', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillContext).toBeUndefined()
    await configModule.saveConfig({
      llm_config: { proceduralSkillContext: { index: true, paths: false } }
    })
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillContext).toEqual({
      index: true,
      paths: false
    })
    expect(configModule.getConfig().llm_config.proceduralSkillPackages).toBeUndefined()
    await configModule.saveConfig({
      llm_config: { proceduralSkillContext: { index: false, paths: true } }
    })
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillContext).toEqual({
      index: false,
      paths: true
    })
  })
  it('persists only explicit Markdown directory registration and never populates a default package list', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillPackages).toBeUndefined()
    const entries = [
      { id: 'explicit', directory: 'D:/user/skills', enabled: true, projectId: 'project-one' },
      {
        id: 'manifest',
        directory: 'D:/user/selected-package',
        source: 'manifest' as const,
        enabled: false
      }
    ]
    await configModule.saveConfig({ llm_config: { proceduralSkillPackages: entries } })
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillPackages).toEqual(entries)
    await configModule.saveConfig({ llm_config: { proceduralSkillPackages: [] } })
    await configModule.initConfig()
    expect(configModule.getConfig().llm_config.proceduralSkillPackages).toEqual([])
  })
  it('persists custom skills and reloads them from disk', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const customSkill = {
      id: 'skill-1',
      category: 'Ops',
      skillName: 'Render Assistant',
      prompt: 'Help with render tasks',
      type: 'agent' as const,
      apiKey: 'secret-key',
      apiAddress: 'https://example.com/api/chat'
    }

    await configModule.saveConfig({
      use_remote_llm: true,
      mcp_config: {
        client: {
          servers: [
            {
              id: 'echo',
              enabled: true,
              transport: 'stdio',
              command: 'node',
              args: ['scripts/mcp/echoServer.cjs'],
              toolPrefix: 'mcp.echo'
            }
          ]
        },
        server: {
          enabled: true,
          path: '/api/mcp',
          auth_token: 'mcp-secret',
          expose_resources: true
        }
      },
      llm_config: {
        api_profiles: [
          {
            id: 'profile-1',
            model_name: 'Model A',
            base_url: 'https://example.com',
            api_key: 'api-key',
            is_ollama: false
          }
        ],
        customSkills: [customSkill]
      }
    })

    const savedConfig = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
    expect(savedConfig.llm_config.customSkills).toEqual([customSkill])
    expect(savedConfig.llm_config.api_profiles).toHaveLength(1)
    expect(savedConfig.use_remote_llm).toBe(true)
    expect(savedConfig.mcp_config.client.servers).toEqual([
      {
        id: 'echo',
        enabled: true,
        transport: 'stdio',
        command: 'node',
        args: ['scripts/mcp/echoServer.cjs'],
        toolPrefix: 'mcp.echo'
      }
    ])
    expect(savedConfig.mcp_config.server).toEqual({
      enabled: true,
      path: '/api/mcp',
      auth_token: 'mcp-secret',
      expose_resources: true
    })

    const reloadedModule = await loadConfigModule()
    await reloadedModule.initConfig()
    const reloadedConfig = reloadedModule.getConfig()

    expect(reloadedConfig.llm_config.customSkills).toEqual([customSkill])
    expect(reloadedConfig.llm_config.api_profiles).toHaveLength(1)
    expect(reloadedConfig.use_remote_llm).toBe(true)
    expect(reloadedConfig.mcp_config.client.servers).toEqual([
      {
        id: 'echo',
        enabled: true,
        transport: 'stdio',
        command: 'node',
        args: ['scripts/mcp/echoServer.cjs'],
        toolPrefix: 'mcp.echo'
      }
    ])
    expect(reloadedConfig.mcp_config.server).toEqual({
      enabled: true,
      path: '/api/mcp',
      auth_token: 'mcp-secret',
      expose_resources: true
    })
    expect(reloadedConfig.llm_config.usePromptOptimization).toBe(
      DEFAULT_CONFIG.llm_config.usePromptOptimization
    )
  })

  it('notifies main-only subscribers after a committed snapshot and before fallible legacy listeners', async () => {
    const configModule = await loadConfigModule()
    const observed: boolean[] = []
    const failed = vi.fn(() => {
      throw new Error('private listener failure')
    })
    const stopFailed = configModule.onConfigCommitted(failed)
    const stop = configModule.onConfigCommitted(() => {
      observed.push(configModule.getConfig().use_remote_llm)
    })
    await configModule.initConfig()
    expect(observed).toEqual([DEFAULT_CONFIG.use_remote_llm])
    configModule.listenConfig({
      id: 'legacy-failure',
      onEnd: vi.fn(),
      onEvent() {
        throw new Error('legacy listener failed after commit')
      }
    })
    await expect(
      configModule.saveConfig({ use_remote_llm: !DEFAULT_CONFIG.use_remote_llm })
    ).rejects.toThrow('legacy listener failed after commit')
    expect(observed).toEqual([DEFAULT_CONFIG.use_remote_llm, !DEFAULT_CONFIG.use_remote_llm])
    expect(configModule.getConfig().use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
    expect(failed).toHaveBeenCalledTimes(2)
    stopFailed()
    stop()
    stop()
    await expect(
      configModule.saveConfig({ use_remote_llm: DEFAULT_CONFIG.use_remote_llm })
    ).rejects.toThrow('legacy listener failed after commit')
    expect(observed).toHaveLength(2)
    expect(failed).toHaveBeenCalledTimes(2)
  })

  it('does not notify invalidation before rename or after a failed configuration commit', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const onCommit = vi.fn()
    const stop = configModule.onConfigCommitted(onCommit)
    const gate = Promise.withResolvers<void>()
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async () => {
      await gate.promise
      throw new Error('synthetic rename denied')
    })
    try {
      const saving = configModule.saveConfig({ use_remote_llm: !DEFAULT_CONFIG.use_remote_llm })
      const rejected = expect(saving).rejects.toThrow('synthetic rename denied')
      await vi.waitFor(() => expect(rename).toHaveBeenCalledTimes(1))
      expect(onCommit).not.toHaveBeenCalled()
      expect(configModule.getConfig().use_remote_llm).toBe(DEFAULT_CONFIG.use_remote_llm)
      gate.resolve()
      await rejected
      expect(onCommit).not.toHaveBeenCalled()
      expect(configModule.getConfig().use_remote_llm).toBe(DEFAULT_CONFIG.use_remote_llm)
    } finally {
      gate.resolve()
      stop()
      rename.mockRestore()
    }
  })

  it('rechecks guarded main-only commits after the flushed temp write and never persists a revoked scope', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const configPath = path.join(tempDir, 'config.json')
    const originalOpen = fs.open.bind(fs),
      gate = Promise.withResolvers<void>()
    let active = true
    const guard = () => {
      if (!active) throw new Error('scope revoked before commit')
    }
    const before = await fs.readFile(configPath, 'utf8'),
      notify = vi.fn(),
      stop = configModule.onConfigCommitted(notify)
    const flushed: string[] = []
    // The first temp file is written and flushed, then held before the guarded commit.
    const opening = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await originalOpen(...args)
      return observeHandle(handle, async (method) => {
        if (method !== 'sync') return
        flushed.push(String(args[0]))
        await gate.promise
      })
    })
    try {
      const saving = configModule.saveConfig(
        {
          project_trace_config: { agent_html_storage_epoch: '11111111-1111-4111-8111-111111111111' }
        },
        guard
      )
      const rejected = expect(saving).rejects.toThrow('scope revoked')
      await vi.waitFor(() => expect(flushed).toHaveLength(1))
      expect(flushed[0]).toMatch(/config\.json\.[0-9a-f-]+\.tmp$/)
      expect(await fs.readFile(configPath, 'utf8')).toBe(before)
      active = false
      gate.resolve()
      await rejected
      expect(opening).toHaveBeenCalledOnce()
      expect(await fs.readFile(configPath, 'utf8')).toBe(before)
      expect(configModule.getConfig().project_trace_config.agent_html_storage_epoch).toBe(
        DEFAULT_CONFIG.project_trace_config.agent_html_storage_epoch
      )
      expect(notify).not.toHaveBeenCalled()
      expect((await fs.readdir(tempDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      active = true
      await configModule.saveConfig(
        {
          project_trace_config: { agent_html_storage_epoch: '11111111-1111-4111-8111-111111111111' }
        },
        guard
      )
      const savedText = await fs.readFile(configPath, 'utf8')
      expect(JSON.parse(savedText).project_trace_config.agent_html_storage_epoch).toBe(
        '11111111-1111-4111-8111-111111111111'
      )
      expect(await fs.readFile(`${configPath}.prev`, 'utf8')).toBe(savedText)
      expect(notify).toHaveBeenCalledOnce()
      expect((await fs.readdir(tempDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      gate.resolve()
      opening.mockRestore()
      stop()
    }
  })
  it('writes config atomically through a flushed temp file and rename', async () => {
    const configPath = path.join(tempDir, 'config.json')
    await fs.writeFile(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8')

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const openSpy = vi.spyOn(fs, 'open')
    const writeFileSpy = vi.spyOn(fs, 'writeFile')
    const renameSpy = vi.spyOn(fs, 'rename')

    try {
      await configModule.saveConfig({
        use_remote_llm: !DEFAULT_CONFIG.use_remote_llm
      })

      expect(openSpy).toHaveBeenCalledTimes(2)
      expect(openSpy).toHaveBeenNthCalledWith(
        1,
        expect.stringMatching(/^.*config\.json\.[0-9a-f-]+\.tmp$/),
        'w'
      )
      expect(openSpy).toHaveBeenNthCalledWith(
        2,
        expect.stringMatching(/^.*config\.json\.prev\.[0-9a-f-]+\.tmp$/),
        'w'
      )
      const tempPath = String(openSpy.mock.calls[0][0])
      const previousTempPath = String(openSpy.mock.calls[1][0])
      // Each temp file is written through the handle that is then synced, never by path.
      const handles = await Promise.all(openSpy.mock.results.map((result) => result.value))
      expect(writeFileSpy).toHaveBeenCalledTimes(2)
      expect(writeFileSpy).toHaveBeenNthCalledWith(
        1,
        handles[0],
        expect.stringContaining('"use_remote_llm"'),
        'utf-8'
      )
      expect(writeFileSpy).toHaveBeenNthCalledWith(
        2,
        handles[1],
        writeFileSpy.mock.calls[0][1],
        'utf-8'
      )
      expect(renameSpy).toHaveBeenCalledTimes(2)
      expect(renameSpy).toHaveBeenNthCalledWith(1, tempPath, configPath)
      expect(renameSpy).toHaveBeenNthCalledWith(2, previousTempPath, `${configPath}.prev`)

      const savedText = await fs.readFile(configPath, 'utf8')
      expect(JSON.parse(savedText).use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
      expect(await fs.readFile(`${configPath}.prev`, 'utf8')).toBe(savedText)
    } finally {
      openSpy.mockRestore()
      writeFileSpy.mockRestore()
      renameSpy.mockRestore()
    }
  })

  it('flushes each temp file before its rename and runs the guard right before renameSync', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const log: string[] = []
    const originalOpen = fs.open.bind(fs)
    const originalWriteFile = fs.writeFile.bind(fs)
    const originalRename = fs.rename.bind(fs)
    const handleLabels = new WeakMap<object, string>()
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const label = fsCalls.label(String(args[0]))
      log.push(`open ${label}`)
      const handle = observeHandle(await originalOpen(...args), (method) => {
        log.push(`${method} ${label}`)
      })
      handleLabels.set(handle, label)
      return handle
    })
    const writeFileSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, ...rest) => {
      const label =
        typeof file === 'object' && file !== null ? handleLabels.get(file) : String(file)
      log.push(`writeFile ${label ?? 'unknown'}`)
      await originalWriteFile(file, ...rest)
    })
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      log.push(`rename ${fsCalls.label(String(from))} -> ${fsCalls.label(String(to))}`)
      await originalRename(from, to)
    })
    const flushedPrevious = [
      'open config.json.prev.tmp',
      'writeFile config.json.prev.tmp',
      'sync config.json.prev.tmp',
      'close config.json.prev.tmp',
      'rename config.json.prev.tmp -> config.json.prev'
    ]
    fsCalls.log = log

    try {
      await configModule.saveConfig({ use_remote_llm: !DEFAULT_CONFIG.use_remote_llm }, () => {
        log.push('assertCommit')
      })
      expect(log).toEqual([
        // The queued save checks its guard once before any work.
        'assertCommit',
        'open config.json.tmp',
        'writeFile config.json.tmp',
        'sync config.json.tmp',
        'close config.json.tmp',
        'assertCommit',
        'renameSync config.json.tmp -> config.json',
        ...flushedPrevious
      ])

      log.length = 0
      await configModule.saveConfig({ use_remote_llm: DEFAULT_CONFIG.use_remote_llm })
      expect(log).toEqual([
        'open config.json.tmp',
        'writeFile config.json.tmp',
        'sync config.json.tmp',
        'close config.json.tmp',
        'rename config.json.tmp -> config.json',
        ...flushedPrevious
      ])
    } finally {
      fsCalls.log = null
      openSpy.mockRestore()
      writeFileSpy.mockRestore()
      renameSpy.mockRestore()
    }
  })

  it('serializes concurrent saves and merges them in call order', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const originalRename = fs.rename.bind(fs)
    const renameGate = Promise.withResolvers<void>()
    let firstRename = true
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (firstRename) {
        firstRename = false
        await renameGate.promise
      }
      await originalRename(oldPath, newPath)
    })

    try {
      const firstSave = configModule.saveConfig({
        remote_llm_server_config: { server_origin: 'https://first.example' }
      })
      const secondSave = configModule.saveConfig({
        remote_llm_server_config: { access_token: 'second-token' }
      })
      const thirdSave = configModule.saveConfig({
        remote_llm_server_config: { server_origin: 'https://latest.example' }
      })

      await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledTimes(1))
      expect(configModule.getConfig().remote_llm_server_config).toEqual(
        DEFAULT_CONFIG.remote_llm_server_config
      )

      renameGate.resolve()
      await Promise.all([firstSave, secondSave, thirdSave])

      const expectedRemoteConfig = {
        server_origin: 'https://latest.example',
        access_token: 'second-token'
      }
      expect(configModule.getConfig().remote_llm_server_config).toEqual(expectedRemoteConfig)
      // Each save also refreshes config.json.prev with its own rename.
      const configPath = path.join(tempDir, 'config.json')
      const configRenames = renameSpy.mock.calls.filter(([, target]) => target === configPath)
      expect(configRenames).toHaveLength(3)
      expect(new Set(configRenames.map(([tempPath]) => tempPath)).size).toBe(3)
      expect(renameSpy).toHaveBeenCalledTimes(6)
      const savedConfig = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
      expect(savedConfig.remote_llm_server_config).toEqual(expectedRemoteConfig)
    } finally {
      renameGate.resolve()
      renameSpy.mockRestore()
    }
  })

  it('continues processing queued saves after a save fails', async () => {
    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const originalRename = fs.rename.bind(fs)
    let shouldFail = true
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (shouldFail) {
        shouldFail = false
        throw new Error('simulated rename failure')
      }
      await originalRename(oldPath, newPath)
    })

    try {
      const failedSave = configModule.saveConfig({
        remote_llm_server_config: { server_origin: 'https://failed.example' }
      })
      const nextSave = configModule.saveConfig({
        remote_llm_server_config: { access_token: 'survived-token' }
      })

      await expect(failedSave).rejects.toThrow('simulated rename failure')
      await expect(nextSave).resolves.toBeUndefined()

      const expectedRemoteConfig = {
        ...DEFAULT_CONFIG.remote_llm_server_config,
        access_token: 'survived-token'
      }
      expect(configModule.getConfig().remote_llm_server_config).toEqual(expectedRemoteConfig)
      const savedConfig = JSON.parse(await fs.readFile(path.join(tempDir, 'config.json'), 'utf8'))
      expect(savedConfig.remote_llm_server_config).toEqual(expectedRemoteConfig)
    } finally {
      renameSpy.mockRestore()
    }
  })

  it('preserves proxy access tokens and legacy proxy token fields when reloading config', async () => {
    const configPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          ...DEFAULT_CONFIG,
          local_llm_server_config: {
            ...DEFAULT_CONFIG.local_llm_server_config,
            access_token: 'legacy-token',
            access_tokens: [
              {
                id: 'alice',
                label: 'Alice',
                token: 'alice-secret',
                resource_scope: 'alice'
              },
              {
                id: 'bob',
                label: 'Bob',
                token: 'bob-secret',
                resource_scope: 'bob'
              }
            ]
          },
          remote_llm_server_config: {
            ...DEFAULT_CONFIG.remote_llm_server_config,
            access_token: 'remote-secret'
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().local_llm_server_config.access_token).toBe('legacy-token')
    expect(configModule.getConfig().local_llm_server_config.access_tokens).toEqual([
      {
        id: 'alice',
        label: 'Alice',
        token: 'alice-secret',
        resource_scope: 'alice'
      },
      {
        id: 'bob',
        label: 'Bob',
        token: 'bob-secret',
        resource_scope: 'bob'
      }
    ])
    expect(configModule.getConfig().remote_llm_server_config.access_token).toBe('remote-secret')
  })

  it('normalizes the proxy CORS allowlist to exact origins and drops wildcard entries', async () => {
    const configPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      configPath,
      JSON.stringify({
        ...DEFAULT_CONFIG,
        local_llm_server_config: {
          ...DEFAULT_CONFIG.local_llm_server_config,
          cors_allowed_origins: [
            ' https://CLIENT.example/ ',
            'http://localhost:5173',
            '*',
            'https://user:secret@example.com',
            'not-an-origin',
            'https://client.example/path'
          ]
        }
      }),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().local_llm_server_config.cors_allowed_origins).toEqual([
      'http://localhost:5173',
      'https://client.example'
    ])
  })

  it('backfills project trace config when loading an older config file', async () => {
    const configPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          use_remote_llm: true,
          llm_config: {
            api_profiles: []
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().project_trace_config).toEqual({
      enable_agent_reranker: false,
      enable_agent_terminal: false,
      enable_agent_python_notebook: false,
      enable_agent_shell: false,
      agent_shell_kind: 'powershell',
      agent_shell_executable: '',
      enable_agent_html_apps: false,
      enable_agent_html_save: false
    })
    const savedConfig = JSON.parse(await fs.readFile(configPath, 'utf8'))
    expect(savedConfig.project_trace_config).toEqual({
      enable_agent_reranker: false,
      enable_agent_terminal: false,
      enable_agent_python_notebook: false,
      enable_agent_shell: false,
      agent_shell_kind: 'powershell',
      agent_shell_executable: '',
      enable_agent_html_apps: false,
      enable_agent_html_save: false
    })
  })

  it('repairs legacy mojibake proxy access token labels when reloading config', async () => {
    const configPath = path.join(tempDir, 'config.json')
    const mojibakeLabel = iconv.decode(Buffer.from('用户 1', 'utf8'), 'gbk')
    await fs.writeFile(
      configPath,
      JSON.stringify(
        {
          ...DEFAULT_CONFIG,
          local_llm_server_config: {
            ...DEFAULT_CONFIG.local_llm_server_config,
            access_tokens: [
              {
                id: 'alice',
                label: mojibakeLabel,
                token: 'alice-secret',
                resource_scope: 'user-1'
              }
            ]
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().local_llm_server_config.access_tokens).toEqual([
      {
        id: 'alice',
        label: '用户 1',
        token: 'alice-secret',
        resource_scope: 'user-1'
      }
    ])

    const savedConfig = JSON.parse(await fs.readFile(configPath, 'utf8'))
    expect(savedConfig.local_llm_server_config.access_tokens).toEqual([
      {
        id: 'alice',
        label: '用户 1',
        token: 'alice-secret',
        resource_scope: 'user-1'
      }
    ])
  })

  it('loads configs with a bom and embedded nul bytes when they are otherwise valid', async () => {
    const configPath = path.join(tempDir, 'config.json')
    const bomAndNulConfig = `\uFEFF{
  "use_remote_llm": true,
  "llm_config": {
    "api_profiles": [
      {
        "id": "profile-1",
        "model_name": "BOM Model",
        "base_url": "https://example.com",
        "api_key": "api-key",
        "is_ollama": false
      }
    ]
  }\u0000
}`
    await fs.writeFile(configPath, bomAndNulConfig, 'utf8')

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const loadedConfig = configModule.getConfig()
    expect(loadedConfig.use_remote_llm).toBe(true)
    expect(loadedConfig.llm_config.api_profiles).toEqual([
      {
        id: 'profile-1',
        model_name: 'BOM Model',
        base_url: 'https://example.com',
        api_key: 'api-key',
        is_ollama: false
      }
    ])
    const persistedConfig = await fs.readFile(configPath, 'utf8')
    expect(persistedConfig).not.toContain('\u0000')
    expect(persistedConfig).not.toContain('\uFEFF')
  })

  it('backs up a broken config but does not overwrite it with defaults during init', async () => {
    const configPath = path.join(tempDir, 'config.json')
    const brokenConfig = '{"use_remote_llm": true,\n'
    await fs.writeFile(configPath, brokenConfig, 'utf8')

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    expect(configModule.getConfig().use_remote_llm).toBe(DEFAULT_CONFIG.use_remote_llm)
    expect(configModule.getConfig().llm_config.api_profiles).toEqual(
      DEFAULT_CONFIG.llm_config.api_profiles
    )
    expect(configModule.getConfig().plugin_config?.api_profiles).toEqual(
      DEFAULT_CONFIG.plugin_config?.api_profiles
    )
    expect(await fs.readFile(configPath, 'utf8')).toBe(brokenConfig)

    const entries = await fs.readdir(tempDir)
    expect(
      entries.some((entry) => entry.startsWith('config.json.broken-') && entry.endsWith('.bak'))
    ).toBe(true)
    expect(configModule.consumeConfigRecoveryNotice()).toMatchObject({
      kind: 'reset-to-defaults',
      configPath
    })
  })

  describe('recovery from config.json.prev', () => {
    const savedProfile = {
      id: 'saved-profile',
      model_name: 'Saved Model',
      base_url: 'https://saved.example/v1',
      api_key: 'saved-key',
      is_ollama: false
    }
    const savedConfigText = () =>
      JSON.stringify(
        {
          ...DEFAULT_CONFIG,
          use_remote_llm: !DEFAULT_CONFIG.use_remote_llm,
          llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles: [savedProfile] }
        },
        null,
        2
      )
    const configFile = () => path.join(tempDir, 'config.json')
    const previousFile = () => path.join(tempDir, 'config.json.prev')
    const backupFiles = async () =>
      (await fs.readdir(tempDir))
        .filter((name) => name.startsWith('config.json.broken-') && name.endsWith('.bak'))
        .map((name) => path.join(tempDir, name))

    it.each([
      ['truncated', '{\n  "use_remote_llm": tr'],
      ['zero-filled', '\0'.repeat(512)],
      ['empty', '']
    ])('restores a broken config.json (%s) from the previous copy once', async (_, text) => {
      await fs.writeFile(configFile(), text, 'utf8')
      await fs.writeFile(previousFile(), savedConfigText(), 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()

      expect(configModule.getConfig().use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
      expect(configModule.getConfig().llm_config.api_profiles).toEqual([savedProfile])
      const [backupPath] = await backupFiles()
      expect(await fs.readFile(backupPath, 'utf8')).toBe(text)
      expect(configModule.consumeConfigRecoveryNotice()).toEqual({
        kind: 'restored-previous',
        configPath: configFile(),
        backupPath
      })
      expect(configModule.consumeConfigRecoveryNotice()).toBeNull()
      // A copy of the broken file is kept, so the restored settings replace it now.
      const restored = JSON.parse(await fs.readFile(configFile(), 'utf8'))
      expect(restored.llm_config.api_profiles).toEqual([savedProfile])
      expect(restored.use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
    })

    it('falls back to defaults and keeps both files when the previous copy is unusable too', async () => {
      const broken = '{"use_remote_llm": true,\n'
      const brokenPrevious = '\0'.repeat(64)
      await fs.writeFile(configFile(), broken, 'utf8')
      await fs.writeFile(previousFile(), brokenPrevious, 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()

      expect(configModule.getConfig().use_remote_llm).toBe(DEFAULT_CONFIG.use_remote_llm)
      expect(configModule.getConfig().llm_config.api_profiles).toEqual(
        DEFAULT_CONFIG.llm_config.api_profiles
      )
      expect(await fs.readFile(configFile(), 'utf8')).toBe(broken)
      expect(await fs.readFile(previousFile(), 'utf8')).toBe(brokenPrevious)
      const backups = await backupFiles()
      expect(backups).toHaveLength(1)
      expect(await fs.readFile(backups[0], 'utf8')).toBe(broken)
      expect(configModule.consumeConfigRecoveryNotice()).toEqual({
        kind: 'reset-to-defaults',
        configPath: configFile(),
        backupPath: backups[0]
      })
      expect(configModule.consumeConfigRecoveryNotice()).toBeNull()
    })

    it('ignores the previous copy and reports nothing when config.json is missing', async () => {
      await fs.writeFile(previousFile(), savedConfigText(), 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()

      expect(configModule.getConfig().use_remote_llm).toBe(DEFAULT_CONFIG.use_remote_llm)
      expect(configModule.getConfig().llm_config.api_profiles).toEqual(
        DEFAULT_CONFIG.llm_config.api_profiles
      )
      expect(configModule.consumeConfigRecoveryNotice()).toBeNull()
      expect(await backupFiles()).toEqual([])
      // The discarded settings do not stay behind in the copy.
      expect(await fs.readFile(previousFile(), 'utf8')).toBe(
        await fs.readFile(configFile(), 'utf8')
      )
    })

    it('keeps a valid previous copy and saves the restored settings plus the change', async () => {
      await fs.writeFile(configFile(), '{"use_remote_llm": tr', 'utf8')
      await fs.writeFile(previousFile(), savedConfigText(), 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()
      await configModule.saveConfig({
        remote_llm_server_config: { server_origin: 'https://after-restore.example' }
      })

      const saved = JSON.parse(await fs.readFile(configFile(), 'utf8'))
      expect(saved.llm_config.api_profiles).toEqual([savedProfile])
      expect(saved.use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
      expect(saved.remote_llm_server_config.server_origin).toBe('https://after-restore.example')
      expect(JSON.parse(await fs.readFile(previousFile(), 'utf8'))).toEqual(saved)
    })

    it('uses the previous copy but leaves the broken file in place when it cannot be backed up', async () => {
      const broken = '{"use_remote_llm": tr'
      await fs.writeFile(configFile(), broken, 'utf8')
      await fs.writeFile(previousFile(), savedConfigText(), 'utf8')
      const copyFile = vi
        .spyOn(fs, 'copyFile')
        .mockRejectedValueOnce(new Error('synthetic copy failure'))

      try {
        const configModule = await loadConfigModule()
        await configModule.initConfig()

        expect(configModule.getConfig().llm_config.api_profiles).toEqual([savedProfile])
        expect(await fs.readFile(configFile(), 'utf8')).toBe(broken)
        expect(await backupFiles()).toEqual([])
        expect(configModule.consumeConfigRecoveryNotice()).toEqual({
          kind: 'restored-previous',
          configPath: configFile()
        })

        // The next save replaces the broken file with the restored settings plus the change.
        await configModule.saveConfig({ use_remote_llm: DEFAULT_CONFIG.use_remote_llm })
        const saved = JSON.parse(await fs.readFile(configFile(), 'utf8'))
        expect(saved.llm_config.api_profiles).toEqual([savedProfile])
        expect(saved.use_remote_llm).toBe(DEFAULT_CONFIG.use_remote_llm)
      } finally {
        copyFile.mockRestore()
      }
    })

    it('does not fail a save when the previous copy cannot be written', async () => {
      const configModule = await loadConfigModule()
      await configModule.initConfig()
      const previousBefore = await fs.readFile(previousFile(), 'utf8')
      const originalRename = fs.rename.bind(fs)
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (String(to).endsWith('.prev')) throw new Error('synthetic previous copy failure')
        await originalRename(from, to)
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      try {
        await expect(
          configModule.saveConfig({ use_remote_llm: !DEFAULT_CONFIG.use_remote_llm })
        ).resolves.toBeUndefined()

        expect(configModule.getConfig().use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
        expect(JSON.parse(await fs.readFile(configFile(), 'utf8')).use_remote_llm).toBe(
          !DEFAULT_CONFIG.use_remote_llm
        )
        expect(await fs.readFile(previousFile(), 'utf8')).toBe(previousBefore)
        expect((await fs.readdir(tempDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
        expect(warn).toHaveBeenCalledWith(
          '[Config] Failed to refresh the previous config copy:',
          expect.objectContaining({ message: 'synthetic previous copy failure' })
        )
      } finally {
        renameSpy.mockRestore()
        warn.mockRestore()
      }
    })

    const busyError = () =>
      Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    /** config.json as earlier starts left it: normalised, so the next start leaves it as it is.
     * (The second start still adds a few quick app fields.) */
    const writeNormalizedConfig = async () => {
      await (await loadConfigModule()).initConfig()
      await (await loadConfigModule()).initConfig()
      return fs.readFile(configFile(), 'utf8')
    }

    it('seeds a missing previous copy from a config.json that loads as it is', async () => {
      const savedText = await writeNormalizedConfig()
      await fs.rm(previousFile())

      const configModule = await loadConfigModule()
      await configModule.initConfig()

      expect(await fs.readFile(configFile(), 'utf8')).toBe(savedText)
      expect(await fs.readFile(previousFile(), 'utf8')).toBe(savedText)
      expect((await fs.readdir(tempDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      expect(configModule.consumeConfigRecoveryNotice()).toBeNull()
    })

    it('does not rewrite an existing previous copy at startup', async () => {
      const savedText = await writeNormalizedConfig()
      // An older copy, one a crash right after a save did not refresh.
      await fs.writeFile(previousFile(), savedConfigText(), 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()

      expect(await fs.readFile(configFile(), 'utf8')).toBe(savedText)
      expect(await fs.readFile(previousFile(), 'utf8')).toBe(savedConfigText())
    })

    it('keeps an existing previous copy when it normalises config.json at startup', async () => {
      // config.json still parses but lost the saved settings.
      await fs.writeFile(configFile(), '{}', 'utf8')
      await fs.writeFile(previousFile(), savedConfigText(), 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()

      const normalized = await fs.readFile(configFile(), 'utf8')
      expect(normalized).not.toBe('{}')
      expect(JSON.parse(normalized).llm_config.api_profiles).toEqual(
        DEFAULT_CONFIG.llm_config.api_profiles
      )
      expect(await fs.readFile(previousFile(), 'utf8')).toBe(savedConfigText())
      expect((await fs.readdir(tempDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      expect(configModule.consumeConfigRecoveryNotice()).toBeNull()
    })

    it('seeds a missing previous copy with the config.json it normalised at startup', async () => {
      await fs.writeFile(configFile(), '{}', 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()

      const normalized = await fs.readFile(configFile(), 'utf8')
      expect(normalized).not.toBe('{}')
      expect(await fs.readFile(previousFile(), 'utf8')).toBe(normalized)
    })

    it('does not seed the previous copy when it cannot tell whether one exists', async () => {
      await writeNormalizedConfig()
      await fs.rm(previousFile())
      const originalStat = fs.stat.bind(fs)
      const stat = vi
        .spyOn(fs, 'stat')
        .mockImplementation(((...args: Parameters<typeof fs.stat>) =>
          String(args[0]) === previousFile()
            ? Promise.reject(busyError())
            : originalStat(...args)) as typeof fs.stat)

      try {
        const configModule = await loadConfigModule()
        await configModule.initConfig()
      } finally {
        stat.mockRestore()
      }

      await expect(fs.stat(previousFile())).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('keeps a previous copy it could not read out of every save that session', async () => {
      await fs.writeFile(configFile(), '{"use_remote_llm": tr', 'utf8')
      await fs.writeFile(previousFile(), savedConfigText(), 'utf8')
      // An antivirus scan holds config.json.prev while the app starts.
      const originalReadFile = fs.readFile.bind(fs)
      const readFile = vi
        .spyOn(fs, 'readFile')
        .mockImplementation(((...args: Parameters<typeof fs.readFile>) =>
          String(args[0]) === previousFile()
            ? Promise.reject(busyError())
            : originalReadFile(...args)) as typeof fs.readFile)
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

      try {
        const configModule = await loadConfigModule()
        await configModule.initConfig()
        expect(configModule.consumeConfigRecoveryNotice()).toMatchObject({
          kind: 'reset-to-defaults',
          configPath: configFile()
        })
        expect(configModule.getConfig().llm_config.api_profiles).toEqual(
          DEFAULT_CONFIG.llm_config.api_profiles
        )

        // The scan is over, but the copy may hold the last good settings: saves leave it alone.
        readFile.mockRestore()
        await configModule.saveConfig({
          remote_llm_server_config: { server_origin: 'https://after-reset.example' }
        })
        await configModule.saveConfig({ use_remote_llm: !DEFAULT_CONFIG.use_remote_llm })

        const saved = JSON.parse(await fs.readFile(configFile(), 'utf8'))
        expect(saved.remote_llm_server_config.server_origin).toBe('https://after-reset.example')
        expect(saved.use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
        expect(await fs.readFile(previousFile(), 'utf8')).toBe(savedConfigText())
        expect((await fs.readdir(tempDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
      } finally {
        readFile.mockRestore()
        error.mockRestore()
      }
    })

    it('refreshes a previous copy that was read but could not be parsed at the next save', async () => {
      await fs.writeFile(configFile(), '{"use_remote_llm": tr', 'utf8')
      await fs.writeFile(previousFile(), '\0'.repeat(64), 'utf8')

      const configModule = await loadConfigModule()
      await configModule.initConfig()
      expect(configModule.consumeConfigRecoveryNotice()).toMatchObject({
        kind: 'reset-to-defaults'
      })
      await configModule.saveConfig({ use_remote_llm: !DEFAULT_CONFIG.use_remote_llm })

      const savedText = await fs.readFile(configFile(), 'utf8')
      expect(JSON.parse(savedText).use_remote_llm).toBe(!DEFAULT_CONFIG.use_remote_llm)
      expect(await fs.readFile(previousFile(), 'utf8')).toBe(savedText)
    })
  })

  it('keeps one copy of the agent profiles when loading a legacy config without plugin api profiles', async () => {
    const legacyConfigPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      legacyConfigPath,
      JSON.stringify(
        {
          use_remote_llm: true,
          llm_config: {
            api_profiles: [
              {
                id: 'agent-profile',
                model_name: 'Agent Model',
                base_url: 'https://agent.example/v1',
                api_key: 'agent-key',
                is_ollama: false
              }
            ]
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const loadedConfig = configModule.getConfig()
    const savedConfig = JSON.parse(await fs.readFile(legacyConfigPath, 'utf8'))
    // Quick Apps use the agent profiles, so a second list would only go stale.
    expect(loadedConfig.plugin_config!.api_profiles).toEqual([])
    expect(savedConfig.plugin_config.api_profiles).toEqual([])
    expect(loadedConfig.llm_config.api_profiles).toHaveLength(1)
    expect(savedConfig.llm_config.api_profiles).toEqual([
      {
        id: 'agent-profile',
        model_name: 'Agent Model',
        base_url: 'https://agent.example/v1',
        api_key: 'agent-key',
        is_ollama: false
      }
    ])
  })

  it('moves quick app profiles into the agent list once and leaves the file alone afterwards', async () => {
    const configPath = path.join(tempDir, 'config.json')
    const agent = {
      id: 'shared',
      model_name: 'gpt-5',
      base_url: 'https://agent.example/v1',
      api_key: 'agent-key'
    }
    const edited = { ...agent, base_url: 'https://quick.example/v1', api_key: 'quick-key' }
    const own = { ...agent, id: 'own', model_name: 'qwen', api_key: 'own-key' }
    await fs.writeFile(
      configPath,
      JSON.stringify({
        use_remote_llm: false,
        llm_config: { api_profiles: [agent] },
        plugin_config: { api_profiles: [edited, own], promptTranslationProfileId: 'shared' }
      }),
      'utf8'
    )
    const moved = [agent, { ...edited, id: 'shared-qapp' }, own]

    await (await loadConfigModule()).initConfig()
    const firstStart = await fs.readFile(configPath, 'utf8')
    expect(JSON.parse(firstStart).llm_config.api_profiles).toEqual(moved)
    expect(JSON.parse(firstStart).plugin_config).toMatchObject({
      api_profiles: [],
      promptTranslationProfileId: 'shared-qapp'
    })

    const secondStart = await loadConfigModule()
    await secondStart.initConfig()
    expect(await fs.readFile(configPath, 'utf8')).toBe(firstStart)

    // A partial save and a deletion must not bring the old list back.
    await secondStart.saveConfig({ plugin_config: { usePromptTranslation: true } } as never)
    await secondStart.saveConfig({ llm_config: { api_profiles: [agent] } } as never)
    const thirdStart = await loadConfigModule()
    await thirdStart.initConfig()
    expect(thirdStart.getConfig().llm_config.api_profiles).toEqual([agent])
  })

  it('keeps an explicitly empty quick app api list empty after reload', async () => {
    const legacyConfigPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      legacyConfigPath,
      JSON.stringify(
        {
          use_remote_llm: true,
          llm_config: {
            api_profiles: [
              {
                id: 'agent-profile',
                model_name: 'Agent Model',
                base_url: 'https://agent.example/v1',
                api_key: 'agent-key',
                is_ollama: false
              }
            ]
          },
          plugin_config: {
            api_profiles: []
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const loadedConfig = configModule.getConfig()
    const savedConfig = JSON.parse(await fs.readFile(legacyConfigPath, 'utf8'))
    expect(loadedConfig.plugin_config).toBeDefined()

    expect(loadedConfig.plugin_config!.api_profiles).toEqual([])
    expect(savedConfig.plugin_config.api_profiles).toEqual([])
  })

  it('preserves existing quick app plugin settings during legacy LLM migration', async () => {
    const legacyConfigPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      legacyConfigPath,
      JSON.stringify(
        {
          use_remote_llm: true,
          llm_config: {
            api_profiles: []
          },
          plugin_config: {
            api_profiles: [],
            promptTranslationSystemPrompt: 'custom translation system',
            promptTranslationUserPrompt: 'custom translation user',
            imageInterrogationSystemPrompt: 'custom image system',
            imageInterrogationUserPrompt: 'custom image user',
            duplicateCheck: {
              ...DEFAULT_CONFIG.plugin_config!.duplicateCheck!,
              enabled: false,
              defaultPreset: 'strict'
            }
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()
    const loadedConfig = configModule.getConfig()
    const savedConfig = JSON.parse(await fs.readFile(legacyConfigPath, 'utf8'))

    expect(loadedConfig.plugin_config?.promptTranslationSystemPrompt).toBe(
      'custom translation system'
    )
    expect(loadedConfig.plugin_config?.promptTranslationUserPrompt).toBe('custom translation user')
    expect(loadedConfig.plugin_config?.imageInterrogationSystemPrompt).toBe('custom image system')
    expect(loadedConfig.plugin_config?.imageInterrogationUserPrompt).toBe('custom image user')
    expect(loadedConfig.plugin_config?.duplicateCheck).toEqual({
      ...DEFAULT_CONFIG.plugin_config!.duplicateCheck!,
      enabled: false,
      defaultPreset: 'strict'
    })
    expect(savedConfig.plugin_config.promptTranslationSystemPrompt).toBe(
      'custom translation system'
    )
    expect(savedConfig.plugin_config.promptTranslationUserPrompt).toBe('custom translation user')
    expect(savedConfig.plugin_config.imageInterrogationSystemPrompt).toBe('custom image system')
    expect(savedConfig.plugin_config.imageInterrogationUserPrompt).toBe('custom image user')
    expect(savedConfig.plugin_config.duplicateCheck).toEqual({
      ...DEFAULT_CONFIG.plugin_config!.duplicateCheck!,
      enabled: false,
      defaultPreset: 'strict'
    })
  })

  it('persists migrated quick app image interrogation system and user prompts', async () => {
    const legacyConfigPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      legacyConfigPath,
      JSON.stringify(
        {
          llm_config: {
            ...DEFAULT_CONFIG.llm_config,
            imageInterrogationPrompt: 'legacy agent interrogation prompt'
          },
          plugin_config: {
            api_profiles: [],
            light_adjustment_prompt: DEFAULT_CONFIG.plugin_config!.light_adjustment_prompt
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const loadedConfig = configModule.getConfig()
    const savedConfig = JSON.parse(await fs.readFile(legacyConfigPath, 'utf8'))

    expect(loadedConfig.plugin_config?.imageInterrogationSystemPrompt).toBe(
      'legacy agent interrogation prompt'
    )
    expect(loadedConfig.plugin_config?.imageInterrogationUserPrompt).toBe(
      DEFAULT_IMAGE_INTERROGATION_USER_PROMPT
    )
    expect(savedConfig.plugin_config.imageInterrogationSystemPrompt).toBe(
      'legacy agent interrogation prompt'
    )
    expect(savedConfig.plugin_config.imageInterrogationUserPrompt).toBe(
      DEFAULT_IMAGE_INTERROGATION_USER_PROMPT
    )
  })

  it('replaces the historical default quick app image interrogation system prompt on reload', async () => {
    const legacyConfigPath = path.join(tempDir, 'config.json')
    await fs.writeFile(
      legacyConfigPath,
      JSON.stringify(
        {
          ...DEFAULT_CONFIG,
          plugin_config: {
            ...DEFAULT_CONFIG.plugin_config!,
            imageInterrogationPrompt: DEFAULT_IMAGE_INTERROGATION_PROMPT,
            imageInterrogationSystemPrompt: DEFAULT_IMAGE_INTERROGATION_PROMPT,
            imageInterrogationUserPrompt: DEFAULT_IMAGE_INTERROGATION_USER_PROMPT
          }
        },
        null,
        2
      ),
      'utf8'
    )

    const configModule = await loadConfigModule()
    await configModule.initConfig()

    const loadedConfig = configModule.getConfig()
    const savedConfig = JSON.parse(await fs.readFile(legacyConfigPath, 'utf8'))

    expect(loadedConfig.plugin_config?.imageInterrogationSystemPrompt).toBe(
      DEFAULT_IMAGE_INTERROGATION_SYSTEM_PROMPT
    )
    expect(loadedConfig.plugin_config?.imageInterrogationUserPrompt).toBe(
      DEFAULT_IMAGE_INTERROGATION_USER_PROMPT
    )
    expect(savedConfig.plugin_config.imageInterrogationSystemPrompt).toBe(
      DEFAULT_IMAGE_INTERROGATION_SYSTEM_PROMPT
    )
    expect(savedConfig.plugin_config.imageInterrogationUserPrompt).toBe(
      DEFAULT_IMAGE_INTERROGATION_USER_PROMPT
    )
  })
})
