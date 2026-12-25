import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { buildAgentTerminalEnvironment, prepareAgentTerminalCommand } from './agentTerminal'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

describe('buildAgentTerminalEnvironment', () => {
  it('retains the host executable path while excluding secret-like variables', () => {
    const environment = buildAgentTerminalEnvironment(
      {
        PATH: '/usr/bin',
        HOME: '/home/agent',
        LANG: 'en_US.UTF-8',
        OPENAI_API_KEY: 'secret',
        AWS_SECRET_ACCESS_KEY: 'secret',
        GITHUB_TOKEN: 'secret'
      },
      'linux'
    )

    expect(environment).toMatchObject({
      PATH: '/usr/bin',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_PAGER: 'cat',
      PAGER: 'cat'
    })
    expect(environment).not.toHaveProperty('HOME')
    expect(environment).not.toHaveProperty('LANG')
    expect(environment).not.toHaveProperty('OPENAI_API_KEY')
    expect(environment).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
    expect(environment).not.toHaveProperty('GITHUB_TOKEN')
  })

  it('retains the Windows host variables needed to launch node and git', () => {
    const environment = buildAgentTerminalEnvironment(
      {
        path: 'C:\\tools',
        sYsTeMrOoT: 'C:\\Windows',
        WiNdIr: 'C:\\Windows',
        cOmSpEc: 'C:\\Windows\\System32\\cmd.exe',
        pAtHeXt: '.COM;.EXE',
        tEmP: 'C:\\Temp',
        TMP: 'C:\\Temp',
        NODE_AUTH_TOKEN: 'synthetic-token'
      },
      'win32'
    )

    expect(environment).toMatchObject({
      PATH: 'C:\\tools',
      SystemRoot: 'C:\\Windows',
      WINDIR: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE',
      TEMP: 'C:\\Temp',
      TMP: 'C:\\Temp'
    })
    expect(environment).not.toHaveProperty('path')
    expect(environment).not.toHaveProperty('sYsTeMrOoT')
    expect(environment).not.toHaveProperty('cOmSpEc')
    expect(environment).not.toHaveProperty('NODE_AUTH_TOKEN')
  })

  it('retains exact standard locale variables without accepting prefixed credentials', () => {
    const environment = buildAgentTerminalEnvironment(
      {
        PATH: '/usr/bin',
        LC_ALL: 'C',
        LC_CTYPE: 'C.UTF-8',
        LC_MESSAGES: 'C',
        LC_TIME: 'C',
        LANGUAGE: 'en_US:zh_CN',
        LC_API_KEY: 'synthetic-lc-value',
        LANGUAGE_SECRET: 'synthetic-language-value',
        LC_TIME_ZONE: 'synthetic-locale-value',
        NODE_OPTIONS: 'synthetic-node-options'
      },
      'linux'
    )

    expect(environment).toMatchObject({
      PATH: '/usr/bin',
      LC_ALL: 'C',
      LC_CTYPE: 'C.UTF-8',
      LC_MESSAGES: 'C',
      LC_TIME: 'C',
      LANGUAGE: 'en_US:zh_CN'
    })
    expect(environment).not.toHaveProperty('LC_API_KEY')
    expect(environment).not.toHaveProperty('LANGUAGE_SECRET')
    expect(environment).not.toHaveProperty('LC_TIME_ZONE')
    expect(environment).not.toHaveProperty('NODE_OPTIONS')
  })

  it('forces pager and optional-lock settings over host values', () => {
    const environment = buildAgentTerminalEnvironment({
      PATH: '/usr/bin',
      GIT_OPTIONAL_LOCKS: '1',
      GIT_PAGER: 'less',
      PAGER: 'more'
    })

    expect(environment).toMatchObject({
      GIT_OPTIONAL_LOCKS: '0',
      GIT_PAGER: 'cat',
      PAGER: 'cat'
    })
  })
})

describe.runIf(process.platform === 'win32')('agent.terminal.run on a mapped network drive', () => {
  // Windows reports the real path of C:\a as \\nas\Desktop\a; the share name leads to the same files.
  const drive = path.parse(os.tmpdir()).root
  const share = '\\\\nas\\Desktop\\'
  const onDisk = (file: unknown) =>
    String(file).startsWith(share) ? drive + String(file).slice(share.length) : String(file)
  const byShare = (file: string) => share + file.slice(drive.length)
  const actualRealpath = fs.realpath.bind(fs)
  const actualStat = fs.stat.bind(fs)
  // An entry of `moved` stands for a link that leads that one path somewhere else.
  const mapDrive = (moved: Record<string, string> = {}) => {
    vi.spyOn(fs, 'realpath').mockImplementation(async (file) => {
      const real = moved[String(file)] ?? String(await actualRealpath(onDisk(file)))
      return real.startsWith(share) ? real : byShare(real)
    })
    vi.spyOn(fs, 'stat').mockImplementation(async (file) => actualStat(onDisk(file)))
  }

  let root = ''
  let workspace = ''
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-terminal-')))
    workspace = path.join(root, 'workspace')
    await fs.mkdir(workspace)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await fs.rm(root, { recursive: true, force: true })
  })

  const prepare = (command: 'node' | 'git', args: string[], cwd: string) =>
    prepareAgentTerminalCommand(
      { command, args, cwd },
      {
        config: {
          ...DEFAULT_CONFIG,
          project_trace_config: {
            ...DEFAULT_CONFIG.project_trace_config,
            enable_agent_terminal: true
          }
        },
        workspaceRoots: [workspace],
        restrictToWorkspaceRoots: true
      }
    )

  it('accepts a working directory in the workspace and keeps the drive letter', async () => {
    mapDrive()
    expect(await prepare('node', ['--version'], workspace)).toMatchObject({
      cwd: workspace,
      allowedRoots: [workspace]
    })
  })

  it('still refuses a working directory whose real path leads outside the workspace', async () => {
    const link = path.join(workspace, 'link')
    await fs.mkdir(link)
    mapDrive({ [link]: path.join(root, 'outside') })
    await expect(prepare('node', ['--version'], link)).rejects.toThrow('outside the allowed roots')
  })

  it('does not take git from inside the workspace when PATH names that folder by the share', async () => {
    const inside = path.join(workspace, 'bin')
    const tools = path.join(root, 'tools')
    for (const folder of [inside, tools]) {
      await fs.mkdir(folder, { recursive: true })
      await fs.writeFile(path.join(folder, 'git.exe'), '')
    }
    vi.stubEnv('PATH', [byShare(inside), tools].join(path.delimiter))
    mapDrive()
    const prepared = await prepare('git', ['status'], workspace)
    expect(prepared.executable).toBe(byShare(path.join(tools, 'git.exe')))
  })
})
