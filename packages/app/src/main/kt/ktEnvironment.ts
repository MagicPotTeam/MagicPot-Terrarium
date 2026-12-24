import path from 'node:path'

export type KtDirectories = Readonly<{
  root: string
  config: string
  home: string
  temp: string
  logs: string
  work: string
  pycache: string
}>

export type KtStartArgsInput = Readonly<{
  directories: KtDirectories
  port: number
  parentPid: number
  platform?: NodeJS.Platform
}>

export type KtEnvironmentInput = Readonly<{
  userDataDir: string
  ktSourceRoot: string
  parentEnv: NodeJS.ProcessEnv
  hostToken: string
  modelUrl: string
  modelToken: string
  canvasUrl: string
  canvasToken: string
  ticketKey: string
  platform?: NodeJS.Platform
}>

const KT_STATE_FILE_NAME = 'state.json'

const REQUIRED_WINDOWS_PARENT_VARIABLES: readonly string[] = [
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS'
]

function getPlatformPath(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix
}

function requireText(value: string, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${name} is required.`)
  }
  return value
}

function readParentVariable(parentEnv: NodeJS.ProcessEnv, name: string): string {
  const direct = parentEnv[name]
  if (typeof direct === 'string' && direct.trim() !== '') {
    return direct
  }
  const wanted = name.toUpperCase()
  for (const [key, value] of Object.entries(parentEnv)) {
    if (typeof value === 'string' && value.trim() !== '' && key.toUpperCase() === wanted) {
      return value
    }
  }
  throw new Error(`Parent environment variable ${name} is required.`)
}

export function createKtDirectories(
  userDataDir: string,
  platform: NodeJS.Platform = process.platform
): KtDirectories {
  const pathImpl = getPlatformPath(platform)
  const rootUserData = requireText(userDataDir, 'userDataDir')
  const root = pathImpl.join(rootUserData, 'kt')
  return {
    root,
    config: pathImpl.join(root, 'config'),
    home: pathImpl.join(root, 'home'),
    temp: pathImpl.join(root, 'temp'),
    logs: pathImpl.join(root, 'logs'),
    work: pathImpl.join(root, 'work'),
    pycache: pathImpl.join(root, 'pycache')
  }
}

export function getKtStatePath(
  directories: KtDirectories,
  platform: NodeJS.Platform = process.platform
): string {
  const pathImpl = getPlatformPath(platform)
  return pathImpl.join(requireText(directories.config, 'directories.config'), KT_STATE_FILE_NAME)
}

export function createKtStartArgs(input: KtStartArgsInput): string[] {
  const platform = input.platform ?? process.platform
  const directories = input.directories
  const port = input.port
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('port must be an integer between 1 and 65535.')
  }
  const parentPid = input.parentPid
  if (!Number.isInteger(parentPid) || parentPid < 1) {
    throw new Error('parentPid must be a positive integer.')
  }
  return [
    '-m',
    'kohakuterrarium.serving.desktop.server',
    '--source',
    '--port',
    String(port),
    '--state-path',
    getKtStatePath(directories, platform),
    '--parent-pid',
    String(parentPid)
  ]
}

export function createKtEnvironment(input: KtEnvironmentInput): Record<string, string> {
  const platform = input.platform ?? process.platform
  const pathImpl = getPlatformPath(platform)
  const directories = createKtDirectories(input.userDataDir, platform)
  const ktSourceRoot = requireText(input.ktSourceRoot, 'ktSourceRoot')
  if (input.parentEnv === null || typeof input.parentEnv !== 'object') {
    throw new Error('parentEnv is required.')
  }

  const hostToken = requireText(input.hostToken, 'hostToken')
  const modelUrl = requireText(input.modelUrl, 'modelUrl')
  const modelToken = requireText(input.modelToken, 'modelToken')
  const canvasUrl = requireText(input.canvasUrl, 'canvasUrl')
  const canvasToken = requireText(input.canvasToken, 'canvasToken')
  const ticketKey = requireText(input.ticketKey, 'ticketKey')

  const appData = pathImpl.join(directories.home, 'AppData', 'Roaming')
  const localAppData = pathImpl.join(directories.home, 'AppData', 'Local')
  const common: Record<string, string> = {
    PYTHONPATH: pathImpl.join(ktSourceRoot, 'src'),
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONPYCACHEPREFIX: directories.pycache,
    USERPROFILE: directories.home,
    HOME: directories.home,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    TEMP: directories.temp,
    TMP: directories.temp,
    KT_CONFIG_DIR: directories.config,
    KT_AUTH_HOST_TOKEN: hostToken,
    KT_AUTH_LOOPBACK_BYPASS: 'false',
    KT_AUTO_RESUME: '0',
    KT_SESSION_SUMMARY_SOURCE: 'heuristic',
    KT_LOG_STDERR: '1',
    MAGICPOT_KT_MODEL_URL: modelUrl,
    MAGICPOT_KT_MODEL_TOKEN: modelToken,
    MAGICPOT_KT_CANVAS_URL: canvasUrl,
    MAGICPOT_KT_CANVAS_TOKEN: canvasToken,
    MAGICPOT_KT_TICKET_KEY: ticketKey
  }

  if (platform !== 'win32') {
    return {
      PATH: '/usr/bin:/bin',
      ...common
    }
  }

  const systemValues: Record<string, string> = {}
  for (const name of REQUIRED_WINDOWS_PARENT_VARIABLES) {
    systemValues[name] = readParentVariable(input.parentEnv, name)
  }
  const systemRoot = systemValues.SYSTEMROOT
  const homeRoot = pathImpl.parse(directories.home).root
  const homeDrive = homeRoot.endsWith(pathImpl.sep) ? homeRoot.slice(0, -1) : homeRoot
  const homePath = directories.home.startsWith(homeDrive)
    ? directories.home.slice(homeDrive.length)
    : directories.home
  const systemPath = [pathImpl.join(systemRoot, 'System32'), systemRoot].join(pathImpl.delimiter)

  return {
    SYSTEMROOT: systemValues.SYSTEMROOT,
    SYSTEMDRIVE: systemValues.SYSTEMDRIVE,
    WINDIR: systemValues.WINDIR,
    COMSPEC: systemValues.COMSPEC,
    PATHEXT: systemValues.PATHEXT,
    NUMBER_OF_PROCESSORS: systemValues.NUMBER_OF_PROCESSORS,
    PATH: systemPath,
    ...common,
    HOMEDRIVE: homeDrive,
    HOMEPATH: homePath
  }
}

export function renderKtMcpServersYaml(): string {
  return [
    '- name: magicpot',
    '  transport: streamable_http',
    '  url: ${MAGICPOT_KT_CANVAS_URL}',
    '  connect_timeout: 20',
    '  headers:',
    '    Authorization: "Bearer ${MAGICPOT_KT_CANVAS_TOKEN}"',
    ''
  ].join('\n')
}

export function renderKtLlmProfilesYaml(): string {
  return [
    'version: 3',
    'backends:',
    '  magicpot:',
    '    backend_type: openai',
    '    base_url: ${MAGICPOT_KT_MODEL_URL}',
    '    api_key_env: MAGICPOT_KT_MODEL_TOKEN',
    '    api_dialect: generic',
    'presets:',
    '  magicpot:',
    '    agent:',
    '      model: magicpot-agent',
    ''
  ].join('\n')
}
