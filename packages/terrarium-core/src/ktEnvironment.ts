import path from 'node:path'
import { KT_PLUGIN_GUARD } from './ktPluginGuard'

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

/** The folders of the user's PATH that are on a drive; relative and network ones are left out. */
function readLocalPathFolders(parentEnv: NodeJS.ProcessEnv): string[] {
  const value = Object.entries(parentEnv).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? ''
  return value
    .split(path.win32.delimiter)
    .map((folder) => folder.trim().replace(/^"(.*)"$/, '$1'))
    .filter((folder) => /^[A-Za-z]:[\\/]/.test(folder))
}

/** A folder as it is compared with others: `C:\Tools\` and `C:\Tools` are the same one. */
function withoutTrailingSeparators(folder: string): string {
  let end = folder.length
  while (end > 0 && (folder[end - 1] === '\\' || folder[end - 1] === '/')) end -= 1
  return folder.slice(0, end)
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

/**
 * What runs before KohakuTerrarium.
 *
 * It hands its whole environment to the terminals and shells it opens. With the key that signs
 * canvas calls, whoever works there could pass for MagicPot's agent. So the key leaves the
 * environment before anything else, and stays in the memory of KohakuTerrarium, where
 * `magicpot_gate.py` finds it.
 *
 * The Python libraries of installed packages are in a folder of their own. KohakuTerrarium puts it
 * behind the last folder of its release, which would be in front of the libraries it runs on.
 * Naming the release once more at the end makes that the end: a package cannot replace them.
 *
 * It opens no browser by itself: MagicPot asks the user before an address is opened, and only what
 * comes through the panel is asked about.
 *
 * The address of MagicPot's canvas server is remembered as it was at the start: the gate signs a
 * canvas call only for a server that still has it, whatever KohakuTerrarium's settings say by then.
 *
 * The code of the agent's folder, its first argument, is compiled from the sources every time.
 * Bytecode put into the cache folder under the name of the gate would be loaded in its place, and
 * outlive a restart. MagicPot rewrites the agent's folder, not the cache folder.
 */
const START_SERVER = [
  'import importlib.machinery, os, runpy, sys, types',
  "kept = types.ModuleType('magicpot_ticket')",
  "kept.key = os.environ.pop('MAGICPOT_KT_TICKET_KEY', '')",
  "kept.canvas_url = os.environ.get('MAGICPOT_KT_CANVAS_URL', '')",
  "sys.modules['magicpot_ticket'] = kept",
  'own = sys.argv.pop(1)',
  'read_code = importlib.machinery.SourceFileLoader.get_code',
  'def get_code(self, name):',
  '    path = self.get_filename(name)',
  '    inside = os.path.normcase(os.path.realpath(own)) + os.sep',
  '    if os.path.normcase(os.path.realpath(path)).startswith(inside):',
  '        return self.source_to_code(self.get_data(path), path)',
  '    return read_code(self, name)',
  'importlib.machinery.SourceFileLoader.get_code = get_code',
  // `-c` looks in the current folder first, whichever that is at the time.
  'sys.path[:] = [folder for folder in sys.path if folder]',
  'import webbrowser',
  'webbrowser.open = webbrowser.open_new = webbrowser.open_new_tab = lambda *args, **options: False',
  "source = os.environ['PYTHONPATH'].split(os.pathsep)[0]",
  "sys.path.append(os.path.join(source, '.'))",
  'try:',
  '    from kohakuterrarium.launcher.interpreter_mode import activate_package_deps',
  '    activate_package_deps(source)',
  'except Exception as error:',
  "    print('The libraries of installed packages are left out:', error, file=sys.stderr)",
  KT_PLUGIN_GUARD,
  "runpy.run_module('kohakuterrarium.serving.desktop.server', run_name='__main__', alter_sys=True)"
].join('\n')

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
    '-c',
    START_SERVER,
    // Where `syncKtCreature` puts the agent; START_SERVER takes it off the arguments.
    getPlatformPath(platform).join(directories.root, 'creature'),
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
    // Agents run in the process that is started here. One of their own would not get the key that
    // `createKtStartArgs` takes out of the environment.
    KT_NODE_PROCESS: 'same',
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
  // Terminals and installs need the user's own programs, such as git and node. Windows' own come
  // first, so that nothing of the same name takes their place.
  const searched = new Map<string, string>()
  for (const folder of [
    pathImpl.join(systemRoot, 'System32'),
    systemRoot,
    ...readLocalPathFolders(input.parentEnv)
  ]) {
    const key = withoutTrailingSeparators(folder).toUpperCase()
    if (!searched.has(key)) searched.set(key, folder)
  }

  return {
    SYSTEMROOT: systemValues.SYSTEMROOT,
    SYSTEMDRIVE: systemValues.SYSTEMDRIVE,
    WINDIR: systemValues.WINDIR,
    COMSPEC: systemValues.COMSPEC,
    PATHEXT: systemValues.PATHEXT,
    NUMBER_OF_PROCESSORS: systemValues.NUMBER_OF_PROCESSORS,
    PATH: [...searched.values()].join(pathImpl.delimiter),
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
    // The first start of KT compiles its MCP client, which takes long on a slow computer. A
    // conversation whose agent did not get its canvas goes without it until it is opened again.
    '  connect_timeout: 120',
    '  headers:',
    '    Authorization: "Bearer ${MAGICPOT_KT_CANVAS_TOKEN}"',
    ''
  ].join('\n')
}

export function renderKtLlmProfilesYaml(): string {
  return [
    'version: 3',
    // For agents that name no model. The relay still turns down whoever it was not told of.
    'default_model: magicpot/agent',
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
    // The presets come last: `KtModelProfiles` writes those of the conversations behind them.
    ''
  ].join('\n')
}
