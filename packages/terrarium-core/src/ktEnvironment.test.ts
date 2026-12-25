import { describe, expect, it } from 'vitest'
import {
  createKtDirectories,
  createKtEnvironment,
  createKtStartArgs,
  getKtStatePath,
  renderKtLlmProfilesYaml,
  renderKtMcpServersYaml,
  type KtEnvironmentInput
} from './ktEnvironment'

const WINDOWS_PARENT_ENV: NodeJS.ProcessEnv = {
  SYSTEMROOT: 'C:\\TestWindows',
  SYSTEMDRIVE: 'C:',
  WINDIR: 'C:\\TestWindows',
  COMSPEC: 'C:\\TestWindows\\System32\\cmd.exe',
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  NUMBER_OF_PROCESSORS: '12',
  PYTHONPATH: 'C:\\leak\\pythonpath',
  PYTHONHOME: 'C:\\leak\\pythonhome',
  PYTHONPYCACHEPREFIX: 'C:\\leak\\pycache',
  KT_CONFIG_DIR: 'C:\\leak\\kt-config',
  KT_AUTH_HOST_TOKEN: 'leaked-host-token',
  KT_AUTH_LOOPBACK_BYPASS: 'true',
  KT_AUTO_RESUME: '1',
  OPENAI_API_KEY: 'sk-leaked',
  HOMEDRIVE: 'Z:',
  HOMEPATH: '\\real-user-home',
  HTTP_PROXY: 'http://leak-proxy:8080',
  HTTPS_PROXY: 'http://leak-proxy:8443'
}

const LINUX_PARENT_ENV: NodeJS.ProcessEnv = {
  SYSTEMROOT: '/should-not-be-used',
  SYSTEMDRIVE: '/should-not-be-used',
  WINDIR: '/should-not-be-used',
  COMSPEC: '/bin/sh',
  PATHEXT: '.X',
  NUMBER_OF_PROCESSORS: '4',
  HOMEDRIVE: 'Z:',
  HOMEPATH: '/real-user-home',
  PYTHONPATH: '/leak/pythonpath',
  PYTHONHOME: '/leak/pythonhome',
  PYTHONPYCACHEPREFIX: '/leak/pycache',
  KT_CONFIG_DIR: '/leak/kt-config',
  KT_AUTH_HOST_TOKEN: 'leaked-host-token',
  KT_AUTH_LOOPBACK_BYPASS: 'true',
  KT_AUTO_RESUME: '1',
  OPENAI_API_KEY: 'sk-leaked',
  HTTP_PROXY: 'http://leak-proxy:8080',
  HTTPS_PROXY: 'http://leak-proxy:8443'
}

const COMMON_KEYS = [
  'PATH',
  'PYTHONPATH',
  'PYTHONUTF8',
  'PYTHONNOUSERSITE',
  'PYTHONPYCACHEPREFIX',
  'USERPROFILE',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'KT_CONFIG_DIR',
  'KT_AUTH_HOST_TOKEN',
  'KT_AUTH_LOOPBACK_BYPASS',
  'KT_AUTO_RESUME',
  'KT_SESSION_SUMMARY_SOURCE',
  'KT_LOG_STDERR',
  'MAGICPOT_KT_MODEL_URL',
  'MAGICPOT_KT_MODEL_TOKEN',
  'MAGICPOT_KT_CANVAS_URL',
  'MAGICPOT_KT_CANVAS_TOKEN',
  'MAGICPOT_KT_TICKET_KEY'
]

const WINDOWS_ONLY_KEYS = [
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'HOMEDRIVE',
  'HOMEPATH'
]

function makeWindowsInput(): KtEnvironmentInput {
  return {
    userDataDir: 'C:\\Users\\tester\\AppData\\Roaming\\MagicPot',
    ktSourceRoot: 'C:\\src\\kohakuterrarium',
    parentEnv: WINDOWS_PARENT_ENV,
    hostToken: 'host-token-value',
    modelUrl: 'http://127.0.0.1:19101/v1',
    modelToken: 'model-token-value',
    canvasUrl: 'http://127.0.0.1:19102/mcp',
    canvasToken: 'canvas-token-value',
    ticketKey: 'ticket-key-value',
    platform: 'win32'
  }
}

function makeLinuxInput(): KtEnvironmentInput {
  return {
    userDataDir: '/home/tester/.config/MagicPot',
    ktSourceRoot: '/opt/kohakuterrarium',
    parentEnv: LINUX_PARENT_ENV,
    hostToken: 'host-token-value',
    modelUrl: 'http://127.0.0.1:19101/v1',
    modelToken: 'model-token-value',
    canvasUrl: 'http://127.0.0.1:19102/mcp',
    canvasToken: 'canvas-token-value',
    ticketKey: 'ticket-key-value',
    platform: 'linux'
  }
}

describe('ktEnvironment (win32)', () => {
  it('computes Windows directories and state path', () => {
    const directories = createKtDirectories('C:\\Users\\tester\\MagicPot', 'win32')
    expect(directories).toEqual({
      root: 'C:\\Users\\tester\\MagicPot\\kt',
      config: 'C:\\Users\\tester\\MagicPot\\kt\\config',
      home: 'C:\\Users\\tester\\MagicPot\\kt\\home',
      temp: 'C:\\Users\\tester\\MagicPot\\kt\\temp',
      logs: 'C:\\Users\\tester\\MagicPot\\kt\\logs',
      work: 'C:\\Users\\tester\\MagicPot\\kt\\work',
      pycache: 'C:\\Users\\tester\\MagicPot\\kt\\pycache'
    })
    expect(getKtStatePath(directories, 'win32')).toBe(
      'C:\\Users\\tester\\MagicPot\\kt\\config\\state.json'
    )
  })

  it('creates Windows desktop server arguments', () => {
    const directories = createKtDirectories('C:\\Users\\tester\\MagicPot', 'win32')
    const args = createKtStartArgs({
      directories,
      port: 23456,
      parentPid: 7890,
      platform: 'win32'
    })
    expect(args).toEqual([
      '-m',
      'kohakuterrarium.serving.desktop.server',
      '--source',
      '--port',
      '23456',
      '--state-path',
      'C:\\Users\\tester\\MagicPot\\kt\\config\\state.json',
      '--parent-pid',
      '7890'
    ])
    expect(() => createKtStartArgs({ directories, port: 0, parentPid: 1 })).toThrow(/port/)
    expect(() => createKtStartArgs({ directories, port: 70000, parentPid: 1 })).toThrow(/port/)
    expect(() => createKtStartArgs({ directories, port: 1234, parentPid: 0 })).toThrow(/parentPid/)
  })

  it('builds the Windows whitelist with case-insensitive parent variables and one canonical key', () => {
    const input = makeWindowsInput()
    const parentEnv: NodeJS.ProcessEnv = { ...WINDOWS_PARENT_ENV }
    delete parentEnv.SYSTEMROOT
    delete parentEnv.WINDIR
    parentEnv.systemroot = 'C:\\TestWindows'
    parentEnv.WinDir = 'C:\\TestWindows'
    const env = createKtEnvironment({ ...input, parentEnv })
    const keys = Object.keys(env)

    expect(new Set(keys)).toEqual(new Set([...COMMON_KEYS, ...WINDOWS_ONLY_KEYS]))
    expect(keys).toHaveLength(COMMON_KEYS.length + WINDOWS_ONLY_KEYS.length)
    expect(keys.filter((key) => key.toUpperCase() === 'SYSTEMROOT')).toEqual(['SYSTEMROOT'])
    expect(keys).not.toContain('systemroot')
    expect(keys).not.toContain('SystemRoot')
    expect(keys).not.toContain('WinDir')

    const home = 'C:\\Users\\tester\\AppData\\Roaming\\MagicPot\\kt\\home'
    expect(env.SYSTEMROOT).toBe('C:\\TestWindows')
    expect(env.PATH).toBe('C:\\TestWindows\\System32;C:\\TestWindows')
    expect(env.PYTHONPATH).toBe('C:\\src\\kohakuterrarium\\src')
    expect(env.PYTHONPYCACHEPREFIX).toBe(
      'C:\\Users\\tester\\AppData\\Roaming\\MagicPot\\kt\\pycache'
    )
    expect(env.PYTHONUTF8).toBe('1')
    expect(env.PYTHONNOUSERSITE).toBe('1')
    expect(env.USERPROFILE).toBe(home)
    expect(env.HOME).toBe(home)
    expect(env.HOMEDRIVE).toBe('C:')
    expect(env.HOMEPATH).toBe('\\Users\\tester\\AppData\\Roaming\\MagicPot\\kt\\home')
    expect(`${env.HOMEDRIVE}${env.HOMEPATH}`).toBe(home)
    expect(env.APPDATA).toBe(`${home}\\AppData\\Roaming`)
    expect(env.LOCALAPPDATA).toBe(`${home}\\AppData\\Local`)
    expect(env.TEMP).toBe('C:\\Users\\tester\\AppData\\Roaming\\MagicPot\\kt\\temp')
    expect(env.TMP).toBe('C:\\Users\\tester\\AppData\\Roaming\\MagicPot\\kt\\temp')
    expect(env.KT_CONFIG_DIR).toBe('C:\\Users\\tester\\AppData\\Roaming\\MagicPot\\kt\\config')
    expect(env.KT_AUTH_HOST_TOKEN).toBe(input.hostToken)
    expect(env.KT_AUTH_LOOPBACK_BYPASS).toBe('false')
    expect(env.KT_AUTO_RESUME).toBe('0')
    expect(env.KT_SESSION_SUMMARY_SOURCE).toBe('heuristic')
    expect(env.KT_LOG_STDERR).toBe('1')
    expect(env.MAGICPOT_KT_MODEL_URL).toBe(input.modelUrl)
    expect(env.MAGICPOT_KT_MODEL_TOKEN).toBe(input.modelToken)
    expect(env.MAGICPOT_KT_CANVAS_URL).toBe(input.canvasUrl)
    expect(env.MAGICPOT_KT_CANVAS_TOKEN).toBe(input.canvasToken)
    expect(env.MAGICPOT_KT_TICKET_KEY).toBe(input.ticketKey)

    expect(keys).not.toContain('PYTHONHOME')
    expect(keys).not.toContain('PYTHONDONTWRITEBYTECODE')
    expect(keys).not.toContain('OPENAI_API_KEY')
    expect(keys).not.toContain('HTTP_PROXY')
    expect(keys).not.toContain('HTTPS_PROXY')
    expect(env.PYTHONPATH).not.toBe('C:\\leak\\pythonpath')
    expect(env.PYTHONPYCACHEPREFIX).not.toBe('C:\\leak\\pycache')
    expect(env.KT_AUTH_HOST_TOKEN).not.toBe('leaked-host-token')
    expect(env.KT_AUTO_RESUME).not.toBe('1')
  })

  it('requires all Windows parent variables', () => {
    const base = makeWindowsInput()
    const requiredKeys = [
      'SYSTEMROOT',
      'SYSTEMDRIVE',
      'WINDIR',
      'COMSPEC',
      'PATHEXT',
      'NUMBER_OF_PROCESSORS'
    ]
    for (const requiredKey of requiredKeys) {
      const parentEnv: NodeJS.ProcessEnv = {}
      for (const [key, value] of Object.entries(WINDOWS_PARENT_ENV)) {
        if (key.toUpperCase() !== requiredKey) parentEnv[key] = value
      }
      expect(() => createKtEnvironment({ ...base, parentEnv })).toThrow(requiredKey)
    }
    expect(() =>
      createKtEnvironment({
        ...base,
        parentEnv: { ...WINDOWS_PARENT_ENV, SYSTEMROOT: '' }
      })
    ).toThrow(/SYSTEMROOT/)
  })
})

describe('ktEnvironment (linux)', () => {
  it('computes POSIX directories and state path', () => {
    const directories = createKtDirectories('/home/tester/.config/MagicPot', 'linux')
    expect(directories).toEqual({
      root: '/home/tester/.config/MagicPot/kt',
      config: '/home/tester/.config/MagicPot/kt/config',
      home: '/home/tester/.config/MagicPot/kt/home',
      temp: '/home/tester/.config/MagicPot/kt/temp',
      logs: '/home/tester/.config/MagicPot/kt/logs',
      work: '/home/tester/.config/MagicPot/kt/work',
      pycache: '/home/tester/.config/MagicPot/kt/pycache'
    })
    expect(getKtStatePath(directories, 'linux')).toBe(
      '/home/tester/.config/MagicPot/kt/config/state.json'
    )
  })

  it('creates Linux desktop server arguments with POSIX state path', () => {
    const directories = createKtDirectories('/home/tester/.config/MagicPot', 'linux')
    const args = createKtStartArgs({
      directories,
      port: 23456,
      parentPid: 7890,
      platform: 'linux'
    })
    expect(args).toContain('--state-path')
    const stateIndex = args.indexOf('--state-path')
    expect(args[stateIndex + 1]).toBe('/home/tester/.config/MagicPot/kt/config/state.json')
  })

  it('omits Windows-only variables and uses POSIX PATH on linux', () => {
    const input = makeLinuxInput()
    const env = createKtEnvironment(input)
    const keys = Object.keys(env)

    expect(new Set(keys)).toEqual(new Set(COMMON_KEYS))
    expect(keys).toHaveLength(COMMON_KEYS.length)
    for (const windowsKey of WINDOWS_ONLY_KEYS) {
      expect(keys).not.toContain(windowsKey)
    }
    expect(env.PATH).toBe('/usr/bin:/bin')
    expect(env.PYTHONPATH).toBe('/opt/kohakuterrarium/src')
    expect(env.PYTHONPYCACHEPREFIX).toBe('/home/tester/.config/MagicPot/kt/pycache')
    expect(env.PYTHONUTF8).toBe('1')
    expect(env.PYTHONNOUSERSITE).toBe('1')
    expect(env.USERPROFILE).toBe('/home/tester/.config/MagicPot/kt/home')
    expect(env.HOME).toBe('/home/tester/.config/MagicPot/kt/home')
    expect(env.APPDATA).toBe('/home/tester/.config/MagicPot/kt/home/AppData/Roaming')
    expect(env.LOCALAPPDATA).toBe('/home/tester/.config/MagicPot/kt/home/AppData/Local')
    expect(env.TEMP).toBe('/home/tester/.config/MagicPot/kt/temp')
    expect(env.TMP).toBe('/home/tester/.config/MagicPot/kt/temp')
    expect(env.KT_CONFIG_DIR).toBe('/home/tester/.config/MagicPot/kt/config')
    expect(env.KT_AUTH_HOST_TOKEN).toBe(input.hostToken)
    expect(env.KT_AUTH_LOOPBACK_BYPASS).toBe('false')
    expect(env.KT_AUTO_RESUME).toBe('0')
    expect(env.KT_SESSION_SUMMARY_SOURCE).toBe('heuristic')
    expect(env.KT_LOG_STDERR).toBe('1')
    expect(env.MAGICPOT_KT_MODEL_URL).toBe(input.modelUrl)
    expect(env.MAGICPOT_KT_MODEL_TOKEN).toBe(input.modelToken)
    expect(env.MAGICPOT_KT_CANVAS_URL).toBe(input.canvasUrl)
    expect(env.MAGICPOT_KT_CANVAS_TOKEN).toBe(input.canvasToken)
    expect(env.MAGICPOT_KT_TICKET_KEY).toBe(input.ticketKey)

    expect(keys).not.toContain('PYTHONHOME')
    expect(keys).not.toContain('PYTHONDONTWRITEBYTECODE')
    expect(keys).not.toContain('OPENAI_API_KEY')
    expect(keys).not.toContain('HTTP_PROXY')
    expect(keys).not.toContain('HTTPS_PROXY')
    expect(env.PYTHONPATH).not.toBe('/leak/pythonpath')
    expect(env.PYTHONPYCACHEPREFIX).not.toBe('/leak/pycache')
    expect(env.KT_AUTH_HOST_TOKEN).not.toBe('leaked-host-token')
    expect(env.KT_AUTO_RESUME).not.toBe('1')
  })

  it('does not require Windows variables on linux', () => {
    const input = makeLinuxInput()
    const env = createKtEnvironment({ ...input, parentEnv: {} })
    expect(new Set(Object.keys(env))).toEqual(new Set(COMMON_KEYS))
    expect(env.PATH).toBe('/usr/bin:/bin')
  })
})

describe('ktEnvironment (shared validation)', () => {
  it('throws when a required directory input is empty', () => {
    expect(() => createKtDirectories('')).toThrow(/userDataDir/)
    expect(() => createKtDirectories('   ')).toThrow(/userDataDir/)
    expect(() => createKtDirectories('', 'linux')).toThrow(/userDataDir/)
  })

  it('throws when a required value is empty or missing on either platform', () => {
    const windows = makeWindowsInput()
    const linux = makeLinuxInput()
    const cases: ReadonlyArray<{ name: string; override: Partial<KtEnvironmentInput> }> = [
      { name: 'userDataDir', override: { userDataDir: '' } },
      { name: 'ktSourceRoot', override: { ktSourceRoot: ' ' } },
      { name: 'hostToken', override: { hostToken: '' } },
      { name: 'modelUrl', override: { modelUrl: '' } },
      { name: 'modelToken', override: { modelToken: ' ' } },
      { name: 'canvasUrl', override: { canvasUrl: '' } },
      { name: 'canvasToken', override: { canvasToken: '' } },
      { name: 'ticketKey', override: { ticketKey: '' } }
    ]
    for (const item of cases) {
      expect(() => createKtEnvironment({ ...windows, ...item.override })).toThrow(item.name)
      expect(() => createKtEnvironment({ ...linux, ...item.override })).toThrow(item.name)
    }
  })

  it('renders KT configuration files with variable placeholders only', () => {
    const mcp = renderKtMcpServersYaml()
    const profiles = renderKtLlmProfilesYaml()

    expect(mcp).toContain('- name: magicpot')
    expect(mcp).toContain('transport: streamable_http')
    expect(mcp).toContain('url: ${MAGICPOT_KT_CANVAS_URL}')
    expect(mcp).toContain('Authorization: "Bearer ${MAGICPOT_KT_CANVAS_TOKEN}"')
    expect(mcp).not.toContain('model-token-value')
    expect(mcp).not.toContain('canvas-token-value')

    expect(profiles).toContain('version: 3')
    expect(profiles).toContain('backend_type: openai')
    expect(profiles).toContain('base_url: ${MAGICPOT_KT_MODEL_URL}')
    expect(profiles).toContain('api_key_env: MAGICPOT_KT_MODEL_TOKEN')
    expect(profiles).toContain('api_dialect: generic')
    expect(profiles).toContain('model: magicpot-agent')
    expect(profiles).not.toContain('model: magicpot/agent')
    expect(profiles).not.toContain('model-token-value')
    expect(profiles).not.toContain('host-token-value')
  })
})
