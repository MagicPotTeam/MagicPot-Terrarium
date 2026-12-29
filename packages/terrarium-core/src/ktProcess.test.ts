import { createServer, type Server } from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const killControl = vi.hoisted(() => ({ skipPid: 0 }))
const spawnCalls = vi.hoisted(() => ({ args: [] as unknown[] }))
vi.mock('./subprocess', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./subprocess')>()
  return {
    ...actual,
    spawnSubProcess: (name: string, args: Parameters<typeof actual.spawnSubProcess>[1]) => {
      spawnCalls.args.push(args)
      return actual.spawnSubProcess(name, args)
    },
    killSubProcess: async (pid: number, gracePeriod?: number): Promise<void> => {
      if (pid === killControl.skipPid) return
      return actual.killSubProcess(pid, gracePeriod)
    }
  }
})

import { createKtDirectories } from './ktEnvironment'
import {
  KtProcess,
  pickKtLoopbackPort,
  type KtLaunchCommand,
  type KtProcessOptions,
  type KtProcessState
} from './ktProcess'

type FakeEvidence = Readonly<{
  pid: number
  argv: readonly string[]
  env: Readonly<Record<string, string>>
  cwd: string
}>

type OutputRecord = { stream: 'stdout' | 'stderr'; text: string }

type StrangerRequest = Readonly<{ url: string; headers: Readonly<Record<string, string>> }>

const FAKE_SCRIPT = String.raw`const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const argv = process.argv.slice(2)
const arg = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : ''
}
const port = Number(arg('--port'))
const statePath = arg('--state-path')
const work = process.cwd()
let mode = 'serve'
try {
  mode = fs.readFileSync(path.join(work, 'fake-kt-mode.txt'), 'utf8').trim() || mode
} catch {}

fs.appendFileSync(path.join(work, 'fake-kt-starts.jsonl'), JSON.stringify({
  pid: process.pid,
  argv,
  env: process.env,
  cwd: work
}) + '\n')

const tokens = [
  process.env.KT_AUTH_HOST_TOKEN || '',
  process.env.MAGICPOT_KT_MODEL_TOKEN || '',
  process.env.MAGICPOT_KT_CANVAS_TOKEN || '',
  process.env.MAGICPOT_KT_TICKET_KEY || ''
].join(' ')

if (mode === 'split-token') {
  const line = 'fake-kt tokens ' + tokens + '\n'
  const tokenStart = line.indexOf(tokens)
  const cut = tokenStart + Math.floor(tokens.length / 2)
  fs.writeSync(1, line.slice(0, cut))
  setTimeout(() => {
    fs.writeSync(1, line.slice(cut))
  }, 40)
} else {
  fs.writeSync(1, 'fake-kt tokens ' + tokens + '\n')
}

if (mode === 'crash-startup') {
  fs.writeSync(1, 'fake-kt crashing ' + tokens + '\n')
  fs.writeSync(2, 'fake-kt startup error ' + tokens + '\n')
  process.exit(7)
}

if (mode === 'crash-lines') {
  for (let i = 1; i <= 20; i += 1) {
    fs.writeSync(2, 'stderr line ' + i + (i === 20 ? ' ' + tokens : '') + '\n')
  }
  process.exit(6)
}

if (mode === 'state-error') {
  fs.writeFileSync(statePath, JSON.stringify({
    status: 'error',
    error: 'state failure ' + tokens
  }), 'utf8')
  process.exit(8)
}

if (mode === 'fail-first-port') {
  const counterPath = path.join(work, 'fake-kt-attempts.txt')
  let count = 0
  try {
    count = Number(fs.readFileSync(counterPath, 'utf8')) || 0
  } catch {}
  fs.writeFileSync(counterPath, String(count + 1))
  if (count === 0) {
    fs.writeSync(2, 'EADDRINUSE port ' + port + '\n')
    process.exit(5)
  }
}

let skipServer = false

if (mode === 'state-error-port-once') {
  const counterPath = path.join(work, 'fake-kt-error-port-attempts.txt')
  let count = 0
  try {
    count = Number(fs.readFileSync(counterPath, 'utf8')) || 0
  } catch {}
  fs.writeFileSync(counterPath, String(count + 1))
  if (count === 0) {
    fs.writeFileSync(statePath, JSON.stringify({
      status: 'error',
      error: 'failed to bind any port in [' + port + ', ' + (port + 1) + ')'
    }), 'utf8')
    skipServer = true
    setTimeout(() => process.exit(6), 1000)
  }
}

if (mode === 'state-error-other') {
  fs.writeFileSync(statePath, JSON.stringify({
    status: 'error',
    error: 'model catalog exploded ' + tokens
  }), 'utf8')
  skipServer = true
  setTimeout(() => process.exit(9), 1000)
}

if (mode === 'ready-no-server') {
  fs.writeFileSync(statePath, JSON.stringify({ status: 'ready', port }), 'utf8')
  skipServer = true
  setInterval(() => {}, 1000)
}

if (mode === 'sleeper') {
  setInterval(() => {}, 1000)
} else if (!skipServer) {
  const server = http.createServer((req, res) => {
    if (req.url === '/readyz') {
      if (mode === 'wrong-port-ready') {
        fs.appendFileSync(path.join(work, 'fake-kt-readyz-requests.log'), '1\n')
      }
      if (mode === 'slow-ready') {
        res.statusCode = 503
        res.end('{"status":"not_ready"}')
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end('{"status":"ready"}')
      return
    }
    res.statusCode = 404
    res.end()
  })

  server.on('error', (error) => {
    const code = error && error.code ? error.code : ''
    if (code === 'EADDRINUSE') {
      fs.writeSync(2, '[Errno 10048] address already in use\n')
      process.exit(5)
    }
    fs.writeSync(2, 'fake-kt server error ' + String(code) + '\n')
    process.exit(10)
  })

  server.listen(port, '127.0.0.1', () => {
    const readyPort = mode === 'wrong-port-ready' ? port + 1 : port
    fs.writeFileSync(statePath, JSON.stringify({ status: 'ready', port: readyPort }), 'utf8')
    if (mode === 'slow-ready') return
    if (mode === 'exit-after-ready') {
      setTimeout(() => process.exit(9), 120)
      return
    }
    if (mode !== 'ignore-shutdown') {
      const timer = setInterval(() => {
        try {
          const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
          if (state && state.status === 'shutdown') {
            clearInterval(timer)
            fs.writeFileSync(path.join(work, 'fake-kt-shutdown.txt'), 'graceful')
            process.exit(0)
          }
        } catch {}
      }, 20)
      timer.unref()
    }
  })
}
`

let root = ''
let fakeScriptPath = ''
let processes: KtProcess[] = []
let tempRoots: string[] = []

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEvidence(raw: string): FakeEvidence {
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) throw new Error('invalid fake-kt evidence')
  if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid)) {
    throw new Error('invalid fake-kt pid')
  }
  if (!Array.isArray(parsed.argv)) throw new Error('invalid fake-kt argv')
  const argv: string[] = []
  for (const item of parsed.argv) {
    if (typeof item !== 'string') throw new Error('invalid fake-kt argv item')
    argv.push(item)
  }
  if (!isRecord(parsed.env)) throw new Error('invalid fake-kt env')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed.env)) {
    if (typeof value !== 'string') throw new Error('invalid fake-kt env value')
    env[key] = value
  }
  if (typeof parsed.cwd !== 'string') throw new Error('invalid fake-kt cwd')
  return { pid: parsed.pid, argv, env, cwd: parsed.cwd }
}

async function readEvidence(rootDir: string): Promise<FakeEvidence[]> {
  const evidencePath = path.join(
    createKtDirectories(path.join(rootDir, 'user-data')).work,
    'fake-kt-starts.jsonl'
  )
  const raw = await fs.readFile(evidencePath, 'utf8')
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map(parseEvidence)
}

async function tryReadEvidence(rootDir: string): Promise<FakeEvidence[]> {
  try {
    return await readEvidence(rootDir)
  } catch {
    return []
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await delay(25)
  }
  throw new Error(message)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForProcessGone(pid: number): Promise<void> {
  await waitFor(() => !isProcessAlive(pid), `process ${pid} is still alive`)
}

async function tryListenOnPort(port: number): Promise<Server | null> {
  return new Promise((resolve) => {
    const server = createServer()
    let settled = false
    server.once('error', () => {
      if (settled) return
      settled = true
      resolve(null)
    })
    server.listen(port, '127.0.0.1', () => {
      if (settled) return
      settled = true
      resolve(server)
    })
  })
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

async function prepareMode(rootDir: string, mode: string): Promise<void> {
  const directories = createKtDirectories(path.join(rootDir, 'user-data'))
  await fs.mkdir(directories.work, { recursive: true })
  await fs.writeFile(path.join(directories.work, 'fake-kt-mode.txt'), mode, 'utf8')
}

async function extractMessage(action: () => Promise<unknown>): Promise<string> {
  try {
    await action()
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function makeOptions(
  rootDir: string,
  overrides: Partial<KtProcessOptions>,
  output?: OutputRecord[]
): KtProcessOptions {
  const base: KtProcessOptions = {
    userDataDir: path.join(rootDir, 'user-data'),
    pythonPath: path.join(rootDir, 'fake-python.exe'),
    ktSourceRoot: path.join(rootDir, 'kt-source'),
    modelUrl: 'http://127.0.0.1:19901/v1',
    modelToken: 'model-token-secret',
    canvasUrl: 'http://127.0.0.1:19902/mcp',
    canvasToken: 'canvas-token-secret',
    ticketKey: 'ticket-secret-key',
    parentPid: 12345,
    pollIntervalMs: 40,
    stopGraceMs: 150,
    resolveLaunch: (launch: KtLaunchCommand): KtLaunchCommand => ({
      command: process.execPath,
      args: [fakeScriptPath, ...launch.args]
    }),
    onOutput:
      output === undefined
        ? undefined
        : (stream: 'stdout' | 'stderr', text: string) => {
            output.push({ stream, text })
          }
  }
  return { ...base, ...overrides }
}

function createProcess(options: KtProcessOptions): KtProcess {
  const processInstance = new KtProcess(options)
  processes.push(processInstance)
  return processInstance
}

function snapshotEnv(keys: readonly string[]): Map<string, string | undefined> {
  const snapshot = new Map<string, string | undefined>()
  for (const key of keys) snapshot.set(key, process.env[key])
  return snapshot
}

function restoreEnv(snapshot: Map<string, string | undefined>): void {
  for (const [key, value] of snapshot) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'magicpot-kt-process-'))
  tempRoots.push(root)
  fakeScriptPath = path.join(root, 'fake-kt.cjs')
  await fs.writeFile(fakeScriptPath, FAKE_SCRIPT, 'utf8')
  killControl.skipPid = 0
  spawnCalls.args.length = 0
})

afterEach(async () => {
  for (const processInstance of processes) {
    try {
      await processInstance.stop()
    } catch {
      // Best-effort cleanup between tests.
    }
  }
  processes = []
  const roots = tempRoots
  tempRoots = []
  for (const rootDir of roots) {
    await fs.rm(rootDir, { recursive: true, force: true })
  }
})

// These tests start real child processes and one waits out the five-second shutdown grace, so the
// default five-second limit is too short for them.
describe('KtProcess', { timeout: 30_000 }, () => {
  it('picks ports from 20000-59999 and skips an occupied first candidate', async () => {
    for (const firstSample of [0, 0.25, 0.5, 0.75, 0.999999999]) {
      let calls = 0
      const port = await pickKtLoopbackPort({
        random: () => {
          calls += 1
          if (calls === 1) return firstSample
          return (calls * 0.137) % 1
        },
        maxAttempts: 50
      })
      expect(port).toBeGreaterThanOrEqual(20000)
      expect(port).toBeLessThanOrEqual(59999)
    }

    let occupiedServer: Server | null = null
    let occupiedPort = 0
    for (let candidate = 30000; candidate < 30100; candidate += 1) {
      const first = await tryListenOnPort(candidate)
      if (first === null) continue
      const second = await tryListenOnPort(candidate + 1)
      if (second !== null) {
        await closeServer(second)
        occupiedServer = first
        occupiedPort = candidate
        break
      }
      await closeServer(first)
    }
    if (occupiedServer === null || occupiedPort === 0) {
      throw new Error('could not find adjacent ports for the picker test')
    }
    try {
      const candidates = [occupiedPort, occupiedPort + 1, occupiedPort + 2]
      let index = 0
      const port = await pickKtLoopbackPort({
        random: () => {
          const position = index % candidates.length
          index += 1
          const candidate = candidates[position]
          if (candidate === undefined) return 0.5
          return (candidate - 20000 + 0.5) / 40000
        },
        maxAttempts: 10
      })
      expect(port).toBe(occupiedPort + 1)
    } finally {
      await closeServer(occupiedServer)
    }
  })

  it('starts one process for concurrent start calls and returns the same result', async () => {
    await prepareMode(root, 'serve')
    const processInstance = createProcess(makeOptions(root, {}, []))
    const results = await Promise.all([
      processInstance.start(),
      processInstance.start(),
      processInstance.start()
    ])

    expect(results).toHaveLength(3)
    const first = results[0]
    if (first === undefined) throw new Error('missing start result')
    expect(first).toEqual(results[1])
    expect(first).toEqual(results[2])
    expect(first.baseUrl.startsWith('http://127.0.0.1:')).toBe(true)
    expect(first.hostToken.length).toBeGreaterThan(20)
    expect(processInstance.getState().status).toBe('running')
    expect((await readEvidence(root)).length).toBe(1)
  })

  it('copies the personal skills into the home of KT before it starts, and starts without them', async () => {
    await prepareMode(root, 'serve')
    const skills = path.join(root, 'my-skills')
    await fs.mkdir(path.join(skills, 'deploy'), { recursive: true })
    await fs.writeFile(path.join(skills, 'deploy', 'SKILL.md'), 'v1')
    const options = makeOptions(root, { personalSkillsDir: skills }, [])
    const copy = path.join(
      createKtDirectories(options.userDataDir, process.platform).home,
      '.kohakuterrarium',
      'skills',
      'deploy',
      'SKILL.md'
    )
    const processInstance = createProcess(options)
    await processInstance.start()
    expect(await fs.readFile(copy, 'utf8')).toBe('v1')

    // Every start makes the copy anew.
    await processInstance.stop()
    await fs.writeFile(path.join(skills, 'deploy', 'SKILL.md'), 'v2')
    await processInstance.start()
    expect(await fs.readFile(copy, 'utf8')).toBe('v2')

    // A folder that is none, and one that is gone, stop nothing.
    await processInstance.stop()
    await fs.rm(skills, { recursive: true })
    await fs.writeFile(skills, 'a file')
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(processInstance.start()).resolves.toBeDefined()
    expect(warned).toHaveBeenCalledWith(expect.stringContaining('[KT] Personal skills were not'))
    warned.mockRestore()
    await expect(fs.stat(copy)).rejects.toThrow()
  })

  it("keeps the user's MCP servers from one start to the next", async () => {
    await prepareMode(root, 'serve')
    const options = makeOptions(root, {}, [])
    const file = path.join(
      createKtDirectories(options.userDataDir, process.platform).config,
      'mcp_servers.yaml'
    )
    const processInstance = createProcess(options)
    await processInstance.start()
    await processInstance.stop()
    await fs.appendFile(file, '- name: mine\n  url: http://mine.test\n')

    await processInstance.start()
    const content = await fs.readFile(file, 'utf8')
    expect(content).toContain('${MAGICPOT_KT_CANVAS_URL}')
    expect(content).toContain('- name: mine\n  url: http://mine.test\n')
  })

  it('hides the console window when starting KT', async () => {
    await prepareMode(root, 'serve')
    const processInstance = createProcess(makeOptions(root, {}, []))
    await processInstance.start()
    expect(spawnCalls.args.length).toBe(1)
    const spawnArgs = spawnCalls.args[0]
    if (spawnArgs === undefined) throw new Error('missing spawn call')
    if (typeof spawnArgs !== 'object' || spawnArgs === null) {
      throw new Error('unexpected spawn args')
    }
    expect(spawnArgs).toMatchObject({
      command: process.execPath,
      cwd: expect.any(String),
      env: expect.any(Object),
      windowsHide: true
    })
  })

  it('does not accept a stranger answering /readyz 200 without our own ready state', async () => {
    await prepareMode(root, 'sleeper')
    const strangerRequests: StrangerRequest[] = []
    const stranger: { server: Server | null } = { server: null }

    const options = makeOptions(
      root,
      {
        timeoutMs: 700,
        pollIntervalMs: 40,
        maxPortAttempts: 1,
        resolveLaunch: (launch: KtLaunchCommand): KtLaunchCommand => {
          const portIndex = launch.args.indexOf('--port')
          const portValue = portIndex >= 0 ? Number(launch.args[portIndex + 1]) : NaN
          if (Number.isInteger(portValue)) {
            const server = createServer((req, res) => {
              const headers: Record<string, string> = {}
              for (const [key, value] of Object.entries(req.headers)) {
                if (typeof value === 'string') headers[key] = value
                else if (Array.isArray(value)) headers[key] = value.join(', ')
              }
              strangerRequests.push({ url: req.url ?? '', headers })
              res.statusCode = 200
              res.setHeader('content-type', 'application/json')
              res.end('{"status":"ready"}')
            })
            stranger.server = server
            server.listen(portValue, '127.0.0.1')
          }
          return { command: process.execPath, args: [fakeScriptPath, ...launch.args] }
        }
      },
      []
    )
    const processInstance = createProcess(options)
    try {
      const message = await extractMessage(() => processInstance.start())
      expect(message).toMatch(/timed out|did not become ready/)
      expect(processInstance.getState()).toMatchObject({
        status: 'stopped',
        reason: 'startup-failed'
      })
      const serverAfterStart = stranger.server
      if (serverAfterStart !== null) {
        expect(serverAfterStart.listening).toBe(true)
      }
      const evidence = await readEvidence(root)
      const first = evidence[0]
      if (first === undefined) throw new Error('missing fake-kt evidence')
      const hostToken = first.env.KT_AUTH_HOST_TOKEN ?? ''
      expect(hostToken.length).toBeGreaterThan(20)
      const requestsText = JSON.stringify(strangerRequests)
      expect(requestsText).not.toContain(hostToken)
      for (const request of strangerRequests) {
        for (const [key, value] of Object.entries(request.headers)) {
          expect(key.toLowerCase()).not.toContain('authorization')
          expect(key.toLowerCase()).not.toContain('kt-host-token')
          expect(value).not.toContain(hostToken)
        }
      }
    } finally {
      const serverToClose = stranger.server
      if (serverToClose !== null) {
        await new Promise<void>((resolve) => serverToClose.close(() => resolve()))
      }
    }
  })

  it('keeps parent PYTHONPATH, KT_* and credentials out of the child and redacts output', async () => {
    await prepareMode(root, 'serve')
    const output: OutputRecord[] = []
    const keys = [
      'PYTHONPATH',
      'PYTHONHOME',
      'PYTHONPYCACHEPREFIX',
      'KT_CONFIG_DIR',
      'KT_AUTH_HOST_TOKEN',
      'KT_AUTH_LOOPBACK_BYPASS',
      'KT_AUTO_RESUME',
      'KT_NODE_PROCESS',
      'OPENAI_API_KEY',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'TRIAL_LLM_KEY'
    ]
    const saved = snapshotEnv(keys)
    try {
      process.env.PYTHONPATH = 'C:\\leak\\pythonpath'
      process.env.PYTHONHOME = 'C:\\leak\\pythonhome'
      process.env.PYTHONPYCACHEPREFIX = 'C:\\leak\\pycache'
      process.env.KT_CONFIG_DIR = 'C:\\leak\\kt-config'
      process.env.KT_AUTH_HOST_TOKEN = 'leaked-host-token'
      process.env.KT_AUTH_LOOPBACK_BYPASS = 'true'
      process.env.KT_AUTO_RESUME = '1'
      process.env.OPENAI_API_KEY = 'sk-leaked'
      process.env.HTTP_PROXY = 'http://leak-proxy:8080'
      process.env.HTTPS_PROXY = 'http://leak-proxy:8443'
      process.env.TRIAL_LLM_KEY = 'trial-leak'

      const options = makeOptions(root, {}, output)
      const processInstance = createProcess(options)
      const result = await processInstance.start()
      const evidence = await readEvidence(root)
      const first = evidence[0]
      if (first === undefined) throw new Error('missing fake-kt evidence')
      const childEnv = first.env
      const directories = createKtDirectories(options.userDataDir)

      expect(childEnv.PYTHONPATH).toBe(path.join(options.ktSourceRoot, 'src'))
      expect(childEnv.PYTHONPYCACHEPREFIX).toBe(directories.pycache)
      if (process.platform === 'win32') {
        expect(childEnv.HOMEDRIVE).toBeDefined()
        expect(childEnv.HOMEPATH).toBeDefined()
        expect(`${childEnv.HOMEDRIVE ?? ''}${childEnv.HOMEPATH ?? ''}`).toBe(directories.home)
        expect(childEnv.HOMEPATH).not.toBe(process.env.HOMEPATH)
      } else {
        expect(childEnv.HOMEDRIVE).toBeUndefined()
        expect(childEnv.HOMEPATH).toBeUndefined()
        expect(childEnv.SYSTEMROOT).toBeUndefined()
        expect(childEnv.PATH).toBe('/usr/bin:/bin')
      }
      expect(childEnv.KT_CONFIG_DIR).toBe(directories.config)
      expect(childEnv.KT_AUTH_HOST_TOKEN).toBe(result.hostToken)
      expect(childEnv.KT_AUTH_LOOPBACK_BYPASS).toBe('false')
      expect(childEnv.KT_AUTO_RESUME).toBe('0')
      expect(childEnv.KT_SESSION_SUMMARY_SOURCE).toBe('heuristic')
      expect(childEnv.KT_LOG_STDERR).toBe('1')
      expect(childEnv.MAGICPOT_KT_MODEL_URL).toBe(options.modelUrl)
      expect(childEnv.MAGICPOT_KT_MODEL_TOKEN).toBe(options.modelToken)
      expect(childEnv.MAGICPOT_KT_CANVAS_URL).toBe(options.canvasUrl)
      expect(childEnv.MAGICPOT_KT_CANVAS_TOKEN).toBe(options.canvasToken)
      expect(childEnv.MAGICPOT_KT_TICKET_KEY).toBe(options.ticketKey)
      expect(childEnv.PYTHONHOME).toBeUndefined()
      expect(childEnv.PYTHONDONTWRITEBYTECODE).toBeUndefined()
      expect(childEnv.OPENAI_API_KEY).toBeUndefined()
      expect(childEnv.HTTP_PROXY).toBeUndefined()
      expect(childEnv.HTTPS_PROXY).toBeUndefined()
      expect(childEnv.TRIAL_LLM_KEY).toBeUndefined()
      expect(childEnv.PYTHONPATH).not.toBe('C:\\leak\\pythonpath')
      expect(childEnv.PYTHONPYCACHEPREFIX).not.toBe('C:\\leak\\pycache')
      expect(childEnv.KT_CONFIG_DIR).not.toBe('C:\\leak\\kt-config')
      expect(childEnv.KT_AUTH_HOST_TOKEN).not.toBe('leaked-host-token')
      expect(childEnv.KT_AUTH_LOOPBACK_BYPASS).not.toBe('true')
      expect(childEnv.KT_AUTO_RESUME).not.toBe('1')

      const allowedKeys = new Set([
        'SYSTEMROOT',
        'SYSTEMDRIVE',
        'WINDIR',
        'COMSPEC',
        'PATHEXT',
        'NUMBER_OF_PROCESSORS',
        'PATH',
        'PYTHONPATH',
        'PYTHONUTF8',
        'PYTHONNOUSERSITE',
        'PYTHONPYCACHEPREFIX',
        'USERPROFILE',
        'HOME',
        'HOMEDRIVE',
        'HOMEPATH',
        'APPDATA',
        'LOCALAPPDATA',
        'TEMP',
        'TMP',
        'KT_CONFIG_DIR',
        'KT_AUTH_HOST_TOKEN',
        'KT_AUTH_LOOPBACK_BYPASS',
        'KT_AUTO_RESUME',
        'KT_NODE_PROCESS',
        'KT_SESSION_SUMMARY_SOURCE',
        'KT_LOG_STDERR',
        'MAGICPOT_KT_MODEL_URL',
        'MAGICPOT_KT_MODEL_TOKEN',
        'MAGICPOT_KT_CANVAS_URL',
        'MAGICPOT_KT_CANVAS_TOKEN',
        'MAGICPOT_KT_TICKET_KEY'
      ])
      // Windows/Node injects these OS defaults even when they are absent from the child env block.
      const osInjectedKeys = new Set(['LOGONSERVER', 'USERDOMAIN', 'USERNAME'])
      for (const key of Object.keys(childEnv)) {
        expect(allowedKeys.has(key) || osInjectedKeys.has(key)).toBe(true)
      }

      for (const directory of [
        directories.pycache,
        path.join(directories.home, 'AppData', 'Roaming'),
        path.join(directories.home, 'AppData', 'Local')
      ]) {
        const stats = await fs.stat(directory)
        expect(stats.isDirectory()).toBe(true)
      }

      const mcpPath = path.join(directories.config, 'mcp_servers.yaml')
      const profilesPath = path.join(directories.config, 'llm_profiles.yaml')
      const mcpContent = await fs.readFile(mcpPath, 'utf8')
      const profilesContent = await fs.readFile(profilesPath, 'utf8')
      expect(mcpContent).toContain('${MAGICPOT_KT_CANVAS_URL}')
      expect(mcpContent).toContain('${MAGICPOT_KT_CANVAS_TOKEN}')
      expect(profilesContent).toContain('${MAGICPOT_KT_MODEL_URL}')
      expect(profilesContent).toContain('api_key_env: MAGICPOT_KT_MODEL_TOKEN')
      expect(profilesContent).toContain('api_dialect: generic')
      expect(profilesContent).toContain('model: magicpot-agent')
      const secrets = [result.hostToken, options.modelToken, options.canvasToken, options.ticketKey]
      for (const secret of secrets) {
        expect(mcpContent).not.toContain(secret)
        expect(profilesContent).not.toContain(secret)
      }

      const outputText = output.map((entry) => entry.text).join('\n')
      expect(outputText).toContain('[REDACTED]')
      for (const secret of secrets) {
        expect(outputText).not.toContain(secret)
      }
    } finally {
      restoreEnv(saved)
    }
  })

  it('redacts a token split across two output chunks on one line', async () => {
    await prepareMode(root, 'split-token')
    const output: OutputRecord[] = []
    const processInstance = createProcess(makeOptions(root, {}, output))
    const result = await processInstance.start()
    await waitFor(
      () =>
        output
          .map((entry) => entry.text)
          .join('')
          .includes('fake-kt tokens'),
      'split token line was not emitted'
    )
    await delay(120)
    const outputText = output.map((entry) => entry.text).join('')
    expect(outputText).toContain('[REDACTED]')
    expect(outputText).not.toContain(result.hostToken)
    expect(outputText).not.toContain('model-token-secret')
    expect(outputText).not.toContain('canvas-token-secret')
    expect(outputText).not.toContain('ticket-secret-key')
  })

  it('cancels a start queued behind a stop when another stop arrives last', async () => {
    await prepareMode(root, 'serve')
    const processInstance = createProcess(makeOptions(root, {}, []))
    const first = await processInstance.start()
    expect(first.baseUrl.startsWith('http://127.0.0.1:')).toBe(true)
    const evidenceBefore = await readEvidence(root)
    const startedPid = evidenceBefore[0]?.pid
    if (startedPid === undefined) throw new Error('missing initial fake-kt pid')

    const firstStop = processInstance.stop()
    const queuedStart = processInstance.start().then(
      () => 'resolved',
      () => 'rejected'
    )
    const lastStop = processInstance.stop()
    await Promise.all([firstStop, lastStop])
    expect(await queuedStart).toBe('rejected')
    expect(processInstance.getState()).toEqual(
      expect.objectContaining({ status: 'stopped', reason: 'requested' })
    )
    await waitForProcessGone(startedPid)
    expect((await readEvidence(root)).length).toBe(1)
  })

  it('reports the executable path when Python cannot be launched', async () => {
    await prepareMode(root, 'serve')
    const missingPython = path.join(root, 'missing-python.exe')
    const processInstance = createProcess(
      makeOptions(
        root,
        {
          pythonPath: missingPython,
          resolveLaunch: (launch: KtLaunchCommand): KtLaunchCommand => ({
            command: missingPython,
            args: launch.args
          })
        },
        []
      )
    )
    const message = await extractMessage(() => processInstance.start())
    expect(message).toContain(missingPython)
    expect(message).toMatch(/Python/i)
    expect(message).not.toContain('model-token-secret')
    expect(processInstance.getState()).toMatchObject({
      status: 'stopped',
      reason: 'startup-failed'
    })
  })

  it('reports exit code and the last redacted stderr lines when KT exits during startup', async () => {
    await prepareMode(root, 'crash-lines')
    const processInstance = createProcess(makeOptions(root, {}, []))
    const message = await extractMessage(() => processInstance.start())
    expect(message).toMatch(/code=6/)
    expect(message).toContain('stderr line 20')
    expect(message).toContain('[REDACTED]')
    expect(message).not.toMatch(/stderr line 1(\r?\n|$)/)
    expect(message.length).toBeLessThan(3000)
    const evidence = await readEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    for (const secret of [
      first.env.KT_AUTH_HOST_TOKEN ?? '',
      first.env.MAGICPOT_KT_MODEL_TOKEN ?? '',
      first.env.MAGICPOT_KT_CANVAS_TOKEN ?? '',
      first.env.MAGICPOT_KT_TICKET_KEY ?? ''
    ]) {
      if (secret !== '') expect(message).not.toContain(secret)
    }
  })

  it('prefers the state file error text over the exit code', async () => {
    await prepareMode(root, 'state-error')
    const processInstance = createProcess(makeOptions(root, {}, []))
    const message = await extractMessage(() => processInstance.start())
    expect(message).toContain('state failure')
    expect(message).toContain('[REDACTED]')
    expect(message).not.toMatch(/code=8/)
    const evidence = await readEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    for (const secret of [
      first.env.KT_AUTH_HOST_TOKEN ?? '',
      first.env.MAGICPOT_KT_MODEL_TOKEN ?? '',
      first.env.MAGICPOT_KT_CANVAS_TOKEN ?? '',
      first.env.MAGICPOT_KT_TICKET_KEY ?? ''
    ]) {
      if (secret !== '') expect(message).not.toContain(secret)
    }
  })

  it('rejects with a clean error when KT exits during startup, then allows a later start', async () => {
    await prepareMode(root, 'crash-startup')
    const output: OutputRecord[] = []
    const processInstance = createProcess(makeOptions(root, {}, output))
    const message = await extractMessage(() => processInstance.start())
    expect(message).toMatch(/exited during startup/)
    expect(processInstance.getState()).toMatchObject({
      status: 'stopped',
      reason: 'startup-failed'
    })
    const evidence = await readEvidence(root)
    expect(evidence).toHaveLength(1)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    const secrets = [
      first.env.KT_AUTH_HOST_TOKEN ?? '',
      first.env.MAGICPOT_KT_MODEL_TOKEN ?? '',
      first.env.MAGICPOT_KT_CANVAS_TOKEN ?? '',
      first.env.MAGICPOT_KT_TICKET_KEY ?? ''
    ]
    for (const secret of secrets) {
      if (secret !== '') expect(message).not.toContain(secret)
    }
    const outputText = output.map((entry) => entry.text).join('\n')
    for (const secret of secrets) {
      if (secret !== '') expect(outputText).not.toContain(secret)
    }

    await prepareMode(root, 'serve')
    const result = await processInstance.start()
    expect(result.baseUrl.startsWith('http://127.0.0.1:')).toBe(true)
    expect((await readEvidence(root)).length).toBe(2)
  })

  it('stops through the state-file shutdown request and lets KT exit by itself', async () => {
    await prepareMode(root, 'serve')
    const processInstance = createProcess(makeOptions(root, {}, []))
    await processInstance.start()
    const evidence = await readEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    const markerPath = path.join(
      createKtDirectories(path.join(root, 'user-data')).work,
      'fake-kt-shutdown.txt'
    )
    const startedAt = Date.now()
    await processInstance.stop()
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeLessThan(3000)
    const marker = await fs.readFile(markerPath, 'utf8')
    expect(marker).toBe('graceful')
    expect(processInstance.getState()).toEqual(
      expect.objectContaining({ status: 'stopped', reason: 'requested' })
    )
    await waitForProcessGone(first.pid)
  })

  it('waits up to five seconds for shutdown and then force-kills a KT that ignores it', async () => {
    await prepareMode(root, 'ignore-shutdown')
    const processInstance = createProcess(makeOptions(root, {}, []))
    await processInstance.start()
    const evidence = await readEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    const startedAt = Date.now()
    await processInstance.stop()
    const elapsed = Date.now() - startedAt
    expect(elapsed).toBeGreaterThanOrEqual(4000)
    expect(elapsed).toBeLessThan(9000)
    expect(processInstance.getState()).toEqual(
      expect.objectContaining({ status: 'stopped', reason: 'requested' })
    )
    await waitForProcessGone(first.pid)
  })

  it('rejects stop when the process is still alive and blocks start until a retry succeeds', async () => {
    await prepareMode(root, 'serve')
    const processInstance = createProcess(makeOptions(root, {}, []))
    await processInstance.start()
    const evidence = await readEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    const pid = first.pid
    const statePath = path.join(
      createKtDirectories(path.join(root, 'user-data')).config,
      'state.json'
    )
    await fs.rm(statePath, { force: true })
    await fs.mkdir(statePath)

    killControl.skipPid = pid
    const firstStopMessage = await extractMessage(() => processInstance.stop())
    expect(firstStopMessage).toMatch(/still running/)
    expect(processInstance.getState().status).not.toBe('stopped')
    expect(isProcessAlive(pid)).toBe(true)
    const startMessage = await extractMessage(() => processInstance.start())
    expect(startMessage).not.toBe('')
    expect(isProcessAlive(pid)).toBe(true)
    expect((await readEvidence(root)).length).toBe(1)

    killControl.skipPid = 0
    await processInstance.stop()
    expect(processInstance.getState()).toEqual(
      expect.objectContaining({ status: 'stopped', reason: 'requested' })
    )
    await waitForProcessGone(pid)
  })

  it('reports the /readyz fetch failure reason on timeout without leaking tokens', async () => {
    await prepareMode(root, 'ready-no-server')
    const processInstance = createProcess(
      makeOptions(root, { timeoutMs: 2000, pollIntervalMs: 40 }, [])
    )
    const message = await extractMessage(() => processInstance.start())
    expect(message).toContain('GET /readyz failed')
    expect(message).toMatch(/fetch failed|ECONNREFUSED|connect/i)
    const evidence = await readEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    await waitForProcessGone(first.pid)
    for (const secret of [
      first.env.KT_AUTH_HOST_TOKEN ?? '',
      first.env.MAGICPOT_KT_MODEL_TOKEN ?? '',
      first.env.MAGICPOT_KT_CANVAS_TOKEN ?? '',
      first.env.MAGICPOT_KT_TICKET_KEY ?? ''
    ]) {
      if (secret !== '') expect(message).not.toContain(secret)
    }
  })

  it('does not probe /readyz or accept a ready state written for another port', async () => {
    await prepareMode(root, 'wrong-port-ready')
    const processInstance = createProcess(
      makeOptions(root, { timeoutMs: 2000, pollIntervalMs: 40 }, [])
    )
    const message = await extractMessage(() => processInstance.start())
    expect(message).toMatch(/did not write a ready state file/)
    expect(processInstance.getState()).toMatchObject({
      status: 'stopped',
      reason: 'startup-failed'
    })
    const evidence = await readEvidence(root)
    expect(evidence).toHaveLength(1)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    await waitForProcessGone(first.pid)
    const requestLogPath = path.join(
      createKtDirectories(path.join(root, 'user-data')).work,
      'fake-kt-readyz-requests.log'
    )
    let requestLog = ''
    try {
      requestLog = await fs.readFile(requestLogPath, 'utf8')
    } catch {
      requestLog = ''
    }
    expect(requestLog).toBe('')
  })

  it('reports an error when the old state file cannot be removed before startup', async () => {
    await prepareMode(root, 'serve')
    const directories = createKtDirectories(path.join(root, 'user-data'))
    await fs.mkdir(path.join(directories.config, 'state.json'), { recursive: true })
    const processInstance = createProcess(makeOptions(root, {}, []))
    const message = await extractMessage(() => processInstance.start())
    expect(message).toMatch(/Failed to remove the KT state file/)
    expect(await tryReadEvidence(root)).toHaveLength(0)
    expect(processInstance.getState()).toMatchObject({
      status: 'stopped',
      reason: 'startup-failed'
    })
  })

  it('notifies subscribers when a running KT exits unexpectedly and does not restart', async () => {
    await prepareMode(root, 'exit-after-ready')
    const processInstance = createProcess(makeOptions(root, {}, []))
    const states: KtProcessState[] = []
    processInstance.subscribe((state) => states.push(state))
    const result = await processInstance.start()
    expect(result.hostToken.length).toBeGreaterThan(20)
    await waitFor(
      () => processInstance.getState().status === 'stopped',
      'KT exit state was not published'
    )
    const stopped = processInstance.getState()
    expect(stopped.status).toBe('stopped')
    if (stopped.status === 'stopped') {
      expect(stopped.reason).toBe('exited')
      expect(stopped.exitCode).toBe(9)
    }
    expect(states.some((state) => state.status === 'stopped')).toBe(true)
    await delay(300)
    expect((await readEvidence(root)).length).toBe(1)
    expect(processInstance.getState().status).toBe('stopped')
  })

  it('stops cleanly when stop is called during startup', async () => {
    await prepareMode(root, 'slow-ready')
    const processInstance = createProcess(makeOptions(root, { timeoutMs: 10_000 }, []))
    const startOutcome = processInstance.start().then(
      () => 'resolved',
      () => 'rejected'
    )
    await waitFor(async () => (await tryReadEvidence(root)).length > 0, 'fake KT did not start')
    const evidence = await tryReadEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    await processInstance.stop()
    expect(await startOutcome).toBe('rejected')
    expect(processInstance.getState()).toEqual(
      expect.objectContaining({ status: 'stopped', reason: 'requested' })
    )
    await waitForProcessGone(first.pid)
    await processInstance.stop()
    expect(processInstance.getState().status).toBe('stopped')
  })

  it('times out startup, kills the process tree and can be started again', async () => {
    await prepareMode(root, 'slow-ready')
    const processInstance = createProcess(
      makeOptions(root, { timeoutMs: 2000, pollIntervalMs: 40, stopGraceMs: 150 }, [])
    )
    const message = await extractMessage(() => processInstance.start())
    expect(message).toMatch(/timed out|did not become ready/)
    expect(message).toContain('HTTP 503')
    expect(processInstance.getState()).toMatchObject({
      status: 'stopped',
      reason: 'startup-failed'
    })
    const evidence = await readEvidence(root)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    await waitForProcessGone(first.pid)

    await prepareMode(root, 'serve')
    const result = await processInstance.start()
    expect(result.baseUrl.startsWith('http://127.0.0.1:')).toBe(true)
    await processInstance.stop()
  })

  it('retries on a state-file bind error even while the old process is still alive', async () => {
    await prepareMode(root, 'state-error-port-once')
    const processInstance = createProcess(makeOptions(root, { maxPortAttempts: 3 }, []))
    const result = await processInstance.start()
    const evidence = await readEvidence(root)
    expect(evidence).toHaveLength(2)
    const first = evidence[0]
    const second = evidence[1]
    if (first === undefined || second === undefined) throw new Error('missing retry evidence')
    const firstPortIndex = first.argv.indexOf('--port')
    const secondPortIndex = second.argv.indexOf('--port')
    const firstPort = first.argv[firstPortIndex + 1]
    const secondPort = second.argv[secondPortIndex + 1]
    expect(firstPort).toBeDefined()
    expect(secondPort).toBeDefined()
    expect(firstPort).not.toBe(secondPort)
    expect(result.baseUrl).toBe(`http://127.0.0.1:${String(secondPort)}`)
    expect(isProcessAlive(first.pid)).toBe(false)
    await waitForProcessGone(first.pid)
    await processInstance.stop()
  })

  it('does not retry when the state file reports a non-port error', async () => {
    await prepareMode(root, 'state-error-other')
    const processInstance = createProcess(makeOptions(root, { maxPortAttempts: 3 }, []))
    const message = await extractMessage(() => processInstance.start())
    expect(message).toContain('model catalog exploded')
    expect(message).toContain('[REDACTED]')
    expect(message).not.toMatch(/code=9/)
    const evidence = await readEvidence(root)
    expect(evidence).toHaveLength(1)
    const first = evidence[0]
    if (first === undefined) throw new Error('missing fake-kt evidence')
    await waitForProcessGone(first.pid)
    for (const secret of [
      first.env.KT_AUTH_HOST_TOKEN ?? '',
      first.env.MAGICPOT_KT_MODEL_TOKEN ?? '',
      first.env.MAGICPOT_KT_CANVAS_TOKEN ?? '',
      first.env.MAGICPOT_KT_TICKET_KEY ?? ''
    ]) {
      if (secret !== '') expect(message).not.toContain(secret)
    }
  })

  it('retries with another port after a port conflict and stops the tree on stop', async () => {
    await prepareMode(root, 'fail-first-port')
    const processInstance = createProcess(makeOptions(root, { maxPortAttempts: 3 }, []))
    const result = await processInstance.start()
    const evidence = await readEvidence(root)
    expect(evidence).toHaveLength(2)
    const first = evidence[0]
    const second = evidence[1]
    if (first === undefined || second === undefined) throw new Error('missing retry evidence')
    const firstPortIndex = first.argv.indexOf('--port')
    const secondPortIndex = second.argv.indexOf('--port')
    expect(firstPortIndex).toBeGreaterThanOrEqual(0)
    expect(secondPortIndex).toBeGreaterThanOrEqual(0)
    const firstPort = first.argv[firstPortIndex + 1]
    const secondPort = second.argv[secondPortIndex + 1]
    expect(firstPort).toBeDefined()
    expect(secondPort).toBeDefined()
    expect(firstPort).not.toBe(secondPort)
    expect(result.baseUrl).toBe(`http://127.0.0.1:${String(secondPort)}`)

    const state = processInstance.getState()
    expect(state.status).toBe('running')
    if (state.status !== 'running') throw new Error('process not running')
    expect(state.pid).toBe(second.pid)
    const pid = state.pid
    await processInstance.stop()
    expect(processInstance.getState()).toEqual(
      expect.objectContaining({ status: 'stopped', reason: 'requested' })
    )
    await waitForProcessGone(pid)
  })

  it('makes stop idempotent after a completed stop', async () => {
    await prepareMode(root, 'serve')
    const processInstance = createProcess(makeOptions(root, {}, []))
    await processInstance.start()
    await processInstance.stop()
    await processInstance.stop()
    expect(processInstance.getState()).toEqual(
      expect.objectContaining({ status: 'stopped', reason: 'requested' })
    )
  })
})
