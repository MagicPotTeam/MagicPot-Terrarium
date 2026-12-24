import { stat } from 'node:fs/promises'
import path from 'node:path'
import { app } from 'electron'
import type { KtAgent } from './ktAgent'
import { getBuildEnv, isDev } from '../config/buildEnv'

export type KtInstallation = Readonly<{
  pythonPath: string
  ktSourceRoot: string
  creatureSourceDir: string
}>

type KtInstallationLookup = Readonly<{
  development?: boolean
  env?: Readonly<Record<string, string | undefined>>
  /** The repository in development, the app's own folder in a packaged build. */
  projectRoot?: string
  resourceRoot?: string
  platform?: NodeJS.Platform
}>

const NOT_INSTALLED_ERROR = 'KohakuTerrarium is not installed.'
const STOPPED_ERROR = 'KohakuTerrarium was stopped.'
const TOOLS_INCOMPLETE_ERROR = 'KohakuTerrarium canvas tools are incomplete.'

let agent: KtAgent | null = null
let creating: Promise<KtAgent> | null = null
let stopped = false
let stopping: Promise<void> | null = null

async function isFile(filePath: string): Promise<boolean> {
  try {
    const stats = await stat(filePath)
    return stats.isFile()
  } catch {
    return false
  }
}

/** 找不到就抛错 `KohakuTerrarium is not installed.` */
export async function findKtInstallation(
  lookup: KtInstallationLookup = {}
): Promise<KtInstallation> {
  const development = lookup.development ?? isDev()
  let buildEnv: ReturnType<typeof getBuildEnv> | null = null
  const readBuildEnv = (): ReturnType<typeof getBuildEnv> => {
    if (buildEnv === null) buildEnv = getBuildEnv()
    return buildEnv
  }
  const projectRoot = lookup.projectRoot ?? readBuildEnv().pathMap.file
  const resourceRoot = lookup.resourceRoot ?? readBuildEnv().pathMap.resources

  let pythonPath: string
  let ktSourceRoot: string
  if (development) {
    const configured = (lookup.env ?? process.env).MAGICPOT_KT_PYTHON
    if (typeof configured !== 'string' || !path.isAbsolute(configured)) {
      throw new Error(NOT_INSTALLED_ERROR)
    }
    pythonPath = configured
    ktSourceRoot = path.join(projectRoot, 'vendor', 'kohakuterrarium')
  } else {
    // A packaged build runs only what ships with it; the environment cannot swap the program.
    const pythonParts =
      (lookup.platform ?? process.platform) === 'win32' ? ['python.exe'] : ['bin', 'python3']
    pythonPath = path.join(projectRoot, 'kt_python', ...pythonParts)
    ktSourceRoot = path.join(projectRoot, 'kohakuterrarium')
  }
  const creatureSourceDir = path.join(resourceRoot, 'kt', 'creature')
  const present =
    (await isFile(pythonPath)) &&
    (await isFile(
      path.join(ktSourceRoot, 'src', 'kohakuterrarium', 'serving', 'desktop', 'server.py')
    )) &&
    (await isFile(path.join(creatureSourceDir, 'config.yaml'))) &&
    (await isFile(path.join(creatureSourceDir, 'magicpot_gate.py')))
  if (!present) throw new Error(NOT_INSTALLED_ERROR)

  return Object.freeze({ pythonPath, ktSourceRoot, creatureSourceDir })
}

async function createKtAgent(): Promise<KtAgent> {
  const installation = await findKtInstallation()
  const userDataDir = app.getPath('userData')
  const [agentModule, runtimeModule, toolsModule, fetchModule] = await Promise.all([
    import('./ktAgent'),
    import('./ktRuntime'),
    import('../api/canvasCreativeTools'),
    import('../llmProxy/electronRequestFetch')
  ])
  // The same network as the current agent, so that the system proxy applies here too.
  const modelFetch = fetchModule.createMainProcessElectronFetch()
  if (modelFetch === null)
    throw new Error('Electron network APIs are unavailable in the main process runtime.')

  const provider = toolsModule.createCanvasCreativeToolProvider({
    route: {
      channel: 'canvas',
      scopeType: 'thread',
      scopeId: 'magicpot',
      threadId: 'kohaku-terrarium'
    },
    assertInvocation: () => {
      throw new Error('KohakuTerrarium canvas tool provider is list-only.')
    }
  })
  const listed = provider.listTools()
  const expectedNames = toolsModule.CANVAS_CREATIVE_TOOL_NAMES
  if (listed.length !== expectedNames.length) throw new Error(TOOLS_INCOMPLETE_ERROR)
  const byName = new Map(listed.map((tool) => [tool.name, tool]))
  const tools = expectedNames.map((name) => {
    const tool = byName.get(name)
    if (
      tool === undefined ||
      typeof tool.description !== 'string' ||
      tool.description.trim().length === 0 ||
      tool.inputSchema === null ||
      typeof tool.inputSchema !== 'object' ||
      Array.isArray(tool.inputSchema)
    ) {
      throw new Error(TOOLS_INCOMPLETE_ERROR)
    }
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema)
    }
  })

  const runtime = new runtimeModule.KtRuntime({
    userDataDir,
    pythonPath: installation.pythonPath,
    ktSourceRoot: installation.ktSourceRoot,
    creatureSourceDir: installation.creatureSourceDir,
    tools,
    fetch: modelFetch
  })
  return new agentModule.KtAgent({ userDataDir, runtime })
}

/** 第一次调用时创建，之后都是同一个。 */
export function getKtAgent(): Promise<KtAgent> {
  if (stopped) return Promise.reject(new Error(STOPPED_ERROR))
  if (agent !== null) return Promise.resolve(agent)
  if (creating !== null) return creating
  const task = (async () => {
    const created = await createKtAgent()
    agent = created
    return created
  })()
  creating = task
  task.then(
    () => {
      if (creating === task) creating = null
    },
    () => {
      if (creating === task) creating = null
    }
  )
  return task
}

/** 没创建过就什么都不做。之后 getKtAgent 抛错。 */
export function stopKtAgent(): Promise<void> {
  if (stopping !== null) return stopping
  stopped = true
  const task = (async () => {
    const pendingCreation = creating
    if (pendingCreation !== null) {
      try {
        await pendingCreation
      } catch {
        // Creation failed; there is nothing to close.
      }
    }
    const currentAgent = agent
    agent = null
    creating = null
    if (currentAgent !== null) await currentAgent.close()
  })()
  stopping = task
  return task
}
