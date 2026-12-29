import http from 'node:http'
import path from 'node:path'
import {
  failedCallFrame,
  interruptFrame as stopFrame,
  interruptRecord as stopRecord,
  promotedFrame,
  stoppedCallFrame
} from './ktPanelStopSamples'
import { lstat, realpath, stat } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { KtClient } from './ktClient'
import { startKtModelRelay, type KtModelRelay } from './ktModelRelay'
import {
  startKtPanelGateway,
  type KtPanelGateway,
  type KtPanelModel,
  type KtPanelOptions,
  type KtPanelTurn
} from './ktPanelGateway'
import { createKtPanelStops, type KtPanelStops } from './ktPanelStops'
import type { KtRunning } from './ktRuntime'
import { startOnGoodPort } from './ktTestPorts'

// The file system in memory, with what is looked at written down.
vi.mock('node:fs/promises', async () => {
  const { fs } = await import('memfs')
  const promises = {
    ...fs.promises,
    lstat: vi.fn(fs.promises.lstat.bind(fs.promises)),
    realpath: vi.fn(fs.promises.realpath.bind(fs.promises)),
    stat: vi.fn(fs.promises.stat.bind(fs.promises))
  }
  return { ...promises, default: promises }
})

// Where the folders of these cases begin: a drive on Windows, the root elsewhere, so that they are
// absolute wherever the cases run.
const DRIVE = process.platform === 'win32' ? 'C:' : ''
const WORK_DIR = `${DRIVE}/trusted/work`
// What the notes of this project are kept under: its folder, in small letters on Windows alone.
const PROJECT_KEY =
  process.platform === 'win32' ? path.resolve(WORK_DIR).toLowerCase() : path.resolve(WORK_DIR)
const CONFIG_PATH = `${DRIVE}/trusted/creature`
const NAME = 'VS Code Session'
const SESSION = 's1'
const CREATURE = 'general_1234abcd'
const OTHER_SESSION = 's2'
const OTHER_CREATURE = 'general_deadbeef'
const KT_TOKEN = 'real-kt-secret'
const RELAY_TOKEN = 'relay-secret'
const FAILED = 'KohakuTerrarium could not do this.'
const ACTIVE = `/api/sessions/active/${SESSION}`
const ROOT = `/api/sessions/${SESSION}/creatures/${CREATURE}`
const CHAT = `/ws/sessions/${SESSION}/creatures/${CREATURE}/chat`
// A complete 1x1 PNG, including valid IHDR, IDAT and IEND CRCs (not UTF-8 text).
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  const failures: unknown[] = []
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close()
    } catch (error) {
      failures.push(error)
    }
  }
  vi.restoreAllMocks()
  if (failures.length > 0) throw new AggregateError(failures, 'Test service cleanup failed.')
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const deferred = <T>() => {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve: (value: T) => resolve(value) }
}

type HttpRecord = {
  method: string
  path: string
  token: string | undefined
  body: unknown
  range?: string
}
type Reply = {
  status?: number
  value?: unknown
  bytes?: Buffer
  text?: string
  headers?: Record<string, string>
  wait?: Promise<void>
  /** The connection breaks instead of an answer. */
  drop?: boolean
}
type Session = {
  session_id: string
  pwd: string
  config_path?: string
  creatures: Array<{
    creature_id: string
    name: string
    is_processing: boolean
    model: string
    config_ref?: string
    pwd?: string
    llm_name?: string
    former_ids?: string[]
  }>
}

const sessionValue = (sessionId = SESSION, creatureId = CREATURE, pwd = WORK_DIR): Session => ({
  session_id: sessionId,
  pwd,
  config_path: CONFIG_PATH,
  creatures: [
    {
      creature_id: creatureId,
      name: NAME,
      is_processing: false,
      model: creatureId,
      config_ref: CONFIG_PATH
    }
  ]
})

const closeServer = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeAllConnections()
  })

async function startFakeKt() {
  const requests: HttpRecord[] = []
  const replies = new Map<string, Reply>()
  /** Answers that are written piece by piece. */
  const streams = new Map<string, (response: http.ServerResponse) => void>()
  /** What happens when something is asked for, before it is answered. */
  const hooks = new Map<string, (body: unknown) => void>()
  const wsRequests: Array<{ path: string; protocol: string | undefined }> = []
  /** The gateway's own socket that tells of all agents, which no page asked for. */
  const graphs = new Set<WebSocket>()
  let graphOpened = false
  const wsMessages: Array<{ path: string; value: unknown }> = []
  const sockets = new Map<WebSocket, string>()
  const completed: string[] = []
  const disconnected: string[] = []
  const hang = { gets: false }
  const sessions = new Map([
    [SESSION, sessionValue()],
    [OTHER_SESSION, sessionValue(OTHER_SESSION, OTHER_CREATURE, `${DRIVE}/another/project`)]
  ])
  const openRows: Record<string, unknown>[] = [
    { session_id: SESSION, saved_name: CREATURE, pwd: WORK_DIR },
    { session_id: OTHER_SESSION, saved_name: OTHER_CREATURE, pwd: `${DRIVE}/another/project` }
  ]
  /**
   * Who is cut off when an agent is removed: they go on in a session of another id, which says
   * nothing of where it works; only the list of the open ones does.
   */
  const splits = new Map<string, { to: string; ids: string[] }>()
  const removeMember = (sessionId: string, creatureId: string): boolean => {
    const session = sessions.get(sessionId)
    if (!session?.creatures.some((item) => item.creature_id === creatureId)) return false
    session.creatures = session.creatures.filter((item) => item.creature_id !== creatureId)
    const split = splits.get(creatureId)
    if (split !== undefined) {
      const moved = session.creatures.filter((item) => split.ids.includes(item.creature_id))
      session.creatures = session.creatures.filter((item) => !moved.includes(item))
      sessions.set(split.to, { session_id: split.to, pwd: '', config_path: '', creatures: moved })
      openRows.push({ runtime_id: split.to, saved_name: split.to, pwd: session.pwd || WORK_DIR })
    }
    // The last one takes the conversation with it, which stays in the list, paused and empty.
    if (session.creatures.length === 0) {
      sessions.delete(sessionId)
      openRows.push({ runtime_id: null, saved_name: sessionId, pwd: WORK_DIR, status: 'paused' })
    }
    return true
  }
  /** The ended ones, by the names they are saved under: they stay until they are deleted. */
  const history = new Set<string>()
  const endSession = (sessionId: string): boolean => {
    if (!sessions.delete(sessionId)) return false
    for (let at = openRows.length - 1; at >= 0; at--)
      if (openRows[at]!.runtime_id === sessionId) {
        history.add(String(openRows[at]!.saved_name))
        openRows.splice(at, 1)
      }
    return true
  }
  const wss = new WebSocketServer({ noServer: true })
  const started = await startOnGoodPort(
    async () => {
      const server = http.createServer((request, response) => {
        void (async () => {
          const chunks: Buffer[] = []
          for await (const chunk of request) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          }
          const text = Buffer.concat(chunks).toString('utf8')
          const record: HttpRecord = {
            method: request.method ?? '',
            path: request.url ?? '',
            token:
              typeof request.headers['x-kt-host-token'] === 'string'
                ? request.headers['x-kt-host-token']
                : undefined,
            body: text === '' ? undefined : JSON.parse(text),
            ...(request.headers.range === undefined ? {} : { range: request.headers.range })
          }
          requests.push(record)
          response.once('close', () => {
            if (!response.writableEnded) disconnected.push(record.path)
          })
          response.once('finish', () => completed.push(record.path))
          if (record.token !== KT_TOKEN) {
            response.writeHead(401)
            response.end()
            return
          }
          if (hang.gets && record.method === 'GET') return
          const stream = streams.get(`${record.method} ${record.path}`)
          if (typeof stream === 'function') return stream(response)
          const hook = hooks.get(`${record.method} ${record.path}`)
          if (typeof hook === 'function') hook(record.body)
          const reply = replies.get(`${record.method} ${record.path}`)
          if (reply !== undefined) {
            await reply.wait
            if (reply.drop) return void response.destroy()
            if (response.destroyed) return
            response.writeHead(reply.status ?? 200, {
              'content-type': 'application/json',
              ...reply.headers
            })
            response.end(reply.bytes ?? reply.text ?? JSON.stringify(reply.value ?? {}))
            return
          }
          let value: unknown
          const active = /^\/api\/sessions\/active\/([^/]+)$/.exec(record.path)
          const one = /^\/api\/sessions\/active\/agents\/([^/?]+)$/.exec(record.path)
          const removed = /^\/api\/sessions\/active\/([^/]+)\/creatures\/([^/?]+)$/.exec(
            record.path
          )
          const ended = /^\/api\/sessions\/active\/([^/]+)\/end$/.exec(record.path)
          const model = /^\/api\/sessions\/([^/]+)\/creatures\/([^/]+)\/model$/.exec(record.path)
          if (record.path === '/api/sessions/open') value = openRows
          else if (record.method === 'GET' && record.path === '/api/sessions/active') {
            value = [...sessions.keys()].map((session_id) => ({ session_id }))
          } else if (record.method === 'DELETE' && one !== null) {
            // By one of its agents, KohakuTerrarium stops the whole conversation.
            const id = decodeURIComponent(one[1] ?? '')
            const home = [...sessions.values()].find(({ creatures }) =>
              creatures.some((item) => item.creature_id === id)
            )
            if (home !== undefined) {
              sessions.delete(home.session_id)
              value = { status: 'stopped', waiting: [] }
            }
          } else if (record.method === 'DELETE' && removed !== null) {
            const [, session, id] = removed
            if (removeMember(decodeURIComponent(session ?? ''), decodeURIComponent(id ?? '')))
              value = { status: 'removed', waiting: [] }
          } else if (record.method === 'POST' && ended !== null) {
            if (endSession(decodeURIComponent(ended[1] ?? '')))
              value = { status: 'ended', waiting: [] }
          } else if (record.method === 'DELETE' && /^\/api\/sessions\/[^/]+$/.test(record.path)) {
            if (history.delete(record.path.slice('/api/sessions/'.length)))
              value = { status: 'deleted' }
          } else if (record.method === 'GET' && active !== null) {
            value = sessions.get(decodeURIComponent(active[1] ?? ''))
          } else if (record.method === 'DELETE' && active !== null) {
            sessions.delete(decodeURIComponent(active[1] ?? ''))
            value = { status: 'closed' }
          } else if (record.path === '/api/sessions/active/creature') {
            const session = sessionValue()
            sessions.set(SESSION, session)
            value = session
          } else if (record.method === 'GET' && record.path.endsWith('/triggers')) {
            value = []
          } else if (record.method === 'POST' && record.path.endsWith('/resume/preflight')) {
            const members = (sessions.get(SESSION)?.creatures ?? []).map((item) => ({
              creature_id: item.creature_id
            }))
            value = { legacy: false, ready: true, members, gaps: [] }
          } else if (
            record.method === 'GET' &&
            /^\/api\/sessions\/[^/]+\/history$/.test(record.path)
          ) {
            // What is saved of a conversation names each member that a preflight lists.
            const creatures = (sessions.get(SESSION)?.creatures ?? []).map((item) => ({
              creature_id: item.creature_id,
              name: item.name,
              config_snapshot: { llm_profile: '' }
            }))
            value = { meta: { live_graph_manifest: { creatures } } }
          } else if (record.path.endsWith('/resume')) {
            value = { session: sessions.get(SESSION) }
          } else if (model !== null) {
            const selector = isRecord(record.body) ? record.body.model : undefined
            const creature = sessions
              .get(model[1] ?? '')
              ?.creatures.find((item) => item.creature_id === model[2])
            if (creature !== undefined && typeof selector === 'string') creature.model = selector
            value = { status: 'switched', model: selector }
          } else if (record.method === 'GET' && record.path.endsWith('/asking')) {
            value = { asks: true, whose: 'settings', settings: true }
          } else if (record.method === 'GET' && record.path.endsWith('/modules')) {
            value = { modules: [{ type: 'plugin', name: 'permgate', options: {} }] }
          } else if (record.path === '/api/settings/module-defaults') {
            value = { modules: [] }
          } else if (record.path.endsWith('/plugins')) {
            value = [{ name: 'magicpot_gate', enabled: true }]
          } else if (record.path.endsWith('/history')) {
            value = { messages: [{ content: 'ollama is running' }] }
          } else if (record.path.endsWith('/command-inventory')) {
            value = {
              commands: [
                { name: 'compact', source: 'builtin' },
                { name: 'clear', source: 'builtin' }
              ],
              skills: []
            }
          } else if (record.path.endsWith('/interrupt')) value = { status: 'interrupted' }
          if (value === undefined) {
            response.writeHead(404, { 'content-type': 'application/json' })
            response.end('{"detail":"Fake KT has no such route."}')
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(value))
        })().catch(() => response.destroy())
      })
      server.on('upgrade', (request, socket, head) => {
        socket.on('error', () => undefined)
        const protocol = request.headers['sec-websocket-protocol']
        const record = {
          path: request.url ?? '',
          protocol: typeof protocol === 'string' ? protocol : undefined
        }
        // The first socket of the graph is the one that the gateway opens for itself.
        const forAll = !graphOpened && record.path === '/ws/runtime/graph'
        if (forAll) graphOpened = true
        else wsRequests.push(record)
        if (record.protocol !== `kt-token.${KT_TOKEN}`) {
          socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
          return
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          if (forAll) {
            graphs.add(ws)
            ws.on('error', () => undefined)
            ws.once('close', () => {
              graphs.delete(ws)
              graphOpened = false
            })
            return
          }
          sockets.set(ws, record.path)
          ws.on('error', () => undefined)
          ws.once('close', () => sockets.delete(ws))
          ws.on('message', (raw) => {
            wsMessages.push({ path: record.path, value: JSON.parse(raw.toString()) })
          })
          ws.send(
            JSON.stringify({
              type: 'activity',
              activity_type: 'session_info',
              source: NAME,
              model: `magicpot/${CREATURE}`,
              llm_name: `magicpot/${CREATURE}`
            })
          )
        })
      })
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          const address = server.address()
          if (address === null || typeof address === 'string') reject(new Error('No test address.'))
          else resolve(address.port)
        })
      })
      return { server, port }
    },
    (value) => value.port,
    (value) => closeServer(value.server)
  )
  const close = async (): Promise<void> => {
    for (const ws of graphs) ws.terminate()
    for (const ws of sockets.keys()) ws.terminate()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    await closeServer(started.server)
  }
  cleanup.push(close)
  return {
    baseUrl: `http://127.0.0.1:${started.port}`,
    requests,
    replies,
    streams,
    hooks,
    wsRequests,
    wsMessages,
    sockets,
    sessions,
    openRows,
    history,
    splits,
    completed,
    disconnected,
    hang,
    setBusy: (busy: boolean, sessionId = SESSION) => {
      for (const creature of sessions.get(sessionId)?.creatures ?? []) creature.is_processing = busy
    },
    graphs,
    /** What the socket of all agents tells about the turn of one of them. */
    turn: (busy: boolean, creatureId = CREATURE, sessionId = SESSION) => {
      for (const ws of graphs)
        ws.send(
          JSON.stringify({
            type: 'creature_turn',
            graph_id: sessionId,
            creature_id: creatureId,
            payload: { is_processing: busy }
          })
        )
    },
    tell: (frame: unknown) => {
      for (const ws of graphs) ws.send(JSON.stringify(frame))
    },
    send: (frame: unknown, path = CHAT) => {
      for (const [ws, socketPath] of sockets) {
        if (socketPath === path && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame))
      }
    }
  }
}

/** `stopGraceMs` is short, so that the tests of a stop do not wait. */
async function fixture({
  stopGraceMs = 25,
  language,
  stops
}: { stopGraceMs?: number; language?: string; stops?: KtPanelStops } = {}) {
  const kt = await startFakeKt()
  const canvasCalls = new Map<string, KtPanelTurn['callTool']>()
  /** What the canvas was asked to cancel, and what it says of the jobs that it knows. */
  const cancels: string[] = []
  const cancelSays = new Map<string, string>()
  const finished: string[] = []
  const startedTools: string[] = []
  const begins: string[] = []
  const profiles = { set: vi.fn(async (_id: string, _tokens: number) => undefined) }
  const onProblem = vi.fn<(error: unknown) => void>()
  const upstream = vi.fn<typeof fetch>(async () => new Response('{"ok":true}', { status: 200 }))
  const newRun = async (fake: Awaited<ReturnType<typeof startFakeKt>>, generation: number) => {
    const relay = await startOnGoodPort(
      () => startKtModelRelay({ token: RELAY_TOKEN, fetch: upstream }),
      (value) => Number(new URL(value.url).port),
      (value) => value.close()
    )
    cleanup.push(() => relay.close())
    const running: KtRunning = {
      generation,
      creaturePath: CONFIG_PATH,
      ownLibraries: true,
      turnEvents: true,
      spawnJoins: true,
      mergeByCreature: true,
      sourceVersion: '2.2.7',
      restoreCreature: async () => undefined,
      creatureTrouble: async () => null,
      client: new KtClient({ baseUrl: fake.baseUrl, hostToken: KT_TOKEN, stopTimeoutMs: 2000 }),
      relay,
      canvas: {
        url: `${fake.baseUrl}/canvas-not-contacted`,
        openTurn: (id, callTool) => {
          canvasCalls.set(id, callTool)
          return () => {
            canvasCalls.delete(id)
          }
        },
        cancelCall: (id, job) => {
          cancels.push(`${id} ${job}`)
          return cancelSays.get(job)
        },
        close: async () => undefined
      }
    }
    return running
  }
  let running = await newRun(kt, 1)
  const firstRun = running
  const ensure = vi.fn(async () => running)
  const models: KtPanelModel[] = [
    {
      id: 'profile-one',
      label: 'Local model',
      contextTokens: 8192,
      route: {
        endpoint: `${kt.baseUrl}/model-not-contacted`,
        apiKey: 'ollama',
        model: 'real-model'
      }
    }
  ]
  const chosen = new Map<string, string>()
  const beginTurn = vi.fn<KtPanelOptions['beginTurn']>(async (id) => {
    begins.push(id)
    return {
      callTool: async () => 'tool result',
      toolStarted: (jobId) => {
        startedTools.push(jobId)
      },
      finish: () => {
        finished.push(id)
      }
    }
  })
  const options: KtPanelOptions = {
    ...(language === undefined ? {} : { language }),
    models: () => models,
    workDir: async () => WORK_DIR,
    beginTurn,
    onProblem
  }
  const gateway = await startKtPanelGateway({
    ensure,
    profiles,
    chosen,
    options,
    stopGraceMs,
    ...(stops === undefined ? {} : { stops })
  })
  cleanup.push(() => gateway.close())
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set('x-kt-host-token', gateway.token)
    return fetch(`${gateway.endpoint}${path}`, { ...init, headers })
  }
  const post = (path: string, body: unknown = {}) =>
    request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  return {
    kt,
    gateway,
    request,
    post,
    profiles,
    models,
    chosen,
    ensure,
    onProblem,
    beginTurn,
    options,
    begins,
    canvasCalls,
    cancels,
    cancelSays,
    finished,
    startedTools,
    upstream,
    firstRun,
    restart: async () => {
      const next = await startFakeKt()
      running = await newRun(next, running.generation + 1)
      return { kt: next, running }
    }
  }
}

function pageFor(gateway: KtPanelGateway, path = CHAT, token: string | null = gateway.token) {
  const frames: unknown[] = []
  const opened = deferred<void>()
  const closed = deferred<void>()
  let status: number | undefined
  const socket = new WebSocket(
    `${gateway.endpoint.replace(/^http:/, 'ws:')}${path}`,
    token === null ? [] : [`kt-token.${token}`],
    { handshakeTimeout: 2000 }
  )
  socket.on('error', () => undefined)
  socket.on('open', () => opened.resolve())
  socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())))
  socket.on('unexpected-response', (_request, response) => {
    status = response.statusCode
    response.resume()
    socket.terminate()
  })
  socket.on('close', () => closed.resolve())
  cleanup.push(async () => {
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate()
    await closed.promise
  })
  return {
    socket,
    frames,
    opened: opened.promise,
    closed: closed.promise,
    status: () => status,
    send: (frame: unknown) => socket.send(JSON.stringify(frame))
  }
}

const modelRequest = (relay: KtModelRelay, hasTools = true, creatureId = CREATURE) =>
  fetch(`${relay.url}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: creatureId,
      messages: [{ role: 'user', content: 'test' }],
      ...(hasTools ? { tools: [{ type: 'function', function: { name: 'read' } }] } : {})
    })
  })

describe('KtPanelGateway authentication and forwarding', () => {
  it('requires the token on every HTTP request and advertises the requirement', async () => {
    const f = await fixture()
    expect(f.gateway.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    for (const token of [undefined, '', 'wrong-token']) {
      const reply = await fetch(`${f.gateway.endpoint}${ROOT}/history`, {
        headers: token === undefined ? {} : { 'x-kt-host-token': token }
      })
      expect(reply.status).toBe(401)
      expect(await reply.json()).toEqual({ detail: 'Not allowed.' })
    }
    const reply = await f.request('/api/auth/capabilities')
    expect(await reply.json()).toEqual({
      schema: 1,
      auth: {
        host_token: { enabled: true },
        admin_token: { enabled: false },
        multi_user: { enabled: false }
      }
    })
    expect(f.kt.requests).toEqual([])
    expect(f.kt.wsRequests).toEqual([])
  })

  it('rejects missing or wrong WebSocket tokens before contacting KT', async () => {
    const f = await fixture()
    for (const token of [null, 'wrong-token']) {
      const page = pageFor(f.gateway, CHAT, token)
      await page.closed
      expect(page.status()).toBe(401)
      expect(page.frames).toEqual([])
    }
    expect(f.kt.requests).toEqual([])
    expect(f.kt.wsRequests).toEqual([])
  })

  it('returns 404 for unlisted HTTP and WS routes without contacting KT', async () => {
    const f = await fixture()
    for (const path of [`/api/files/browse?path=${DRIVE}/`, '/api/configs', '/api/settings/keys']) {
      expect((await f.request(path)).status).toBe(404)
    }
    const page = pageFor(f.gateway, '/ws/not-allowed')
    await page.closed
    expect(page.status()).toBe(404)
    expect(page.frames).toEqual([])
    expect(f.kt.requests).toEqual([])
    expect(f.kt.wsRequests).toEqual([])
  })

  it('preserves history text when the model key is the ordinary word ollama', async () => {
    const f = await fixture()
    const reply = await f.request(`${ROOT}/history`)
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual({ messages: [{ content: 'ollama is running' }] })
    expect(f.kt.requests).toContainEqual(expect.objectContaining({ method: 'GET', path: ACTIVE }))
    expect(f.kt.requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: `${ROOT}/history` })
    )
    expect(f.kt.requests.every(({ method }) => method === 'GET')).toBe(true)
    expect(f.kt.requests.every(({ token }) => token === KT_TOKEN)).toBe(true)
    expect(f.kt.requests.some(({ token }) => token === f.gateway.token)).toBe(false)
  })

  it('returns a genuine PNG byte for byte and copies only the necessary media headers', async () => {
    const f = await fixture()
    const path = `/api/sessions/${SESSION}/artifacts/images/pixel.png`
    f.kt.replies.set(`GET ${path}`, {
      bytes: PNG,
      headers: {
        'content-type': 'image/png',
        'content-length': String(PNG.length),
        'set-cookie': 'do-not-copy=1',
        'x-private-path': `${DRIVE}/elsewhere/pixel.png`
      }
    })
    const reply = await f.request(path)
    expect(reply.status).toBe(200)
    expect(Buffer.from(await reply.arrayBuffer())).toEqual(PNG)
    expect(reply.headers.get('content-type')).toBe('image/png')
    expect(reply.headers.get('content-length')).toBe(String(PNG.length))
    expect(reply.headers.get('x-content-type-options')).toBe('nosniff')
    expect(reply.headers.get('cache-control')).toBe('no-store')
    expect(reply.headers.has('set-cookie')).toBe(false)
    expect(reply.headers.has('x-private-path')).toBe(false)
  })

  it('passes on what KohakuTerrarium says of a failure, without its token or anything else', async () => {
    const f = await fixture()
    f.kt.replies.set(`GET ${ROOT}/history`, {
      status: 500,
      value: {
        detail: `Cannot open C:\\elsewhere\\secrets.txt (${KT_TOKEN})`,
        trace: 'private traceback'
      }
    })
    const reply = await f.request(`${ROOT}/history`)
    expect(reply.status).toBe(500)
    expect(await reply.json()).toEqual({
      detail: 'Cannot open C:\\elsewhere\\secrets.txt ([REDACTED])'
    })
  })

  it('keeps the shape of a failure, which the page acts on, and takes the tokens out', async () => {
    const f = await fixture()
    Object.assign(f.firstRun, { redact: (text: string) => text.split('tok3n').join('[REDACTED]') })
    const detail = { code: 'images_missing', token: 'tok3n', names: ['a.png'], confirm: 'ab12' }
    f.kt.replies.set(`GET ${ROOT}/history`, { status: 409, value: { detail } })
    const reply = await f.request(`${ROOT}/history`)
    expect(reply.status).toBe(409)
    expect(await reply.json()).toEqual({ detail: { ...detail, token: '[REDACTED]' } })
  })

  it('reports an unexpected failure to onProblem while the page gets only fixed text', async () => {
    const f = await fixture()
    const error = new Error(`C:\\elsewhere\\runtime ${KT_TOKEN}`)
    f.ensure.mockRejectedValueOnce(error)
    const reply = await f.request('/api/sessions/open')
    expect(reply.status).toBe(502)
    expect(await reply.json()).toEqual({ detail: FAILED })
    expect(f.onProblem).toHaveBeenCalledExactlyOnceWith(error)
    expect(f.kt.requests).toEqual([])
  })
})

describe('KtPanelGateway session creation and project ownership', () => {
  it('creates with our config and folder, registers the model, and installs the route before returning', async () => {
    const f = await fixture()
    const reply = await f.post('/api/sessions/active/creature', {
      name: NAME,
      config_path: 'magicpot',
      model: 'untrusted/provider',
      plugins: []
    })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toMatchObject({
      session_id: SESSION,
      pwd: WORK_DIR,
      creatures: [{ creature_id: CREATURE, model: 'magicpot/Local model' }]
    })
    expect(f.kt.requests).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/sessions/active/creature',
        body: { config_path: CONFIG_PATH, pwd: WORK_DIR, name: NAME }
      })
    )
    expect(f.profiles.set).toHaveBeenCalledExactlyOnceWith(CREATURE, 8192)
    expect(f.kt.requests).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: `${ROOT}/model`,
        body: { model: `magicpot/${CREATURE}` }
      })
    )
    const compression = await modelRequest(f.firstRun.relay, false)
    expect(compression.status).toBe(200)
    await compression.text()
    expect(f.upstream).toHaveBeenCalledTimes(1)
    expect(f.beginTurn).not.toHaveBeenCalled()
    expect(f.canvasCalls.size).toBe(0)
  })

  it.each(['profile registration', 'session check', 'model switch'])(
    'closes a just-created session when %s fails',
    async (failure) => {
      const f = await fixture()
      if (failure === 'profile registration') {
        f.profiles.set.mockRejectedValueOnce(new Error(`${DRIVE}/elsewhere/model-profiles.yaml`))
      } else if (failure === 'session check') {
        f.kt.replies.set(`GET ${ACTIVE}`, {
          status: 500,
          value: { detail: `${DRIVE}/elsewhere/session.json` }
        })
      } else {
        f.kt.replies.set(`POST ${ROOT}/model`, {
          status: 500,
          value: { detail: `${DRIVE}/elsewhere/model.yaml` }
        })
      }
      const reply = await f.post('/api/sessions/active/creature')
      expect(reply.status).toBe(failure === 'session check' ? 500 : 502)
      // What KohakuTerrarium says of it is told; of our own steps only that it failed.
      expect(await reply.json()).toEqual({
        detail:
          failure === 'session check'
            ? `${DRIVE}/elsewhere/session.json`
            : failure === 'model switch'
              ? expect.any(String)
              : FAILED
      })
      expect(f.kt.requests).toContainEqual(
        expect.objectContaining({ method: 'DELETE', path: ACTIVE })
      )
      expect(f.kt.sessions.has(SESSION)).toBe(false)
      expect(f.kt.wsRequests).toEqual([])
      const noRoute = await modelRequest(f.firstRun.relay, false)
      expect(noRoute.status).toBe(403)
      await noRoute.text()
      expect(f.upstream).not.toHaveBeenCalled()
    }
  )

  it('does not list conversations of another project or rows without a folder', async () => {
    const f = await fixture()
    f.kt.openRows.push({ session_id: 'unknown', saved_name: 'unknown' })
    const reply = await f.request('/api/sessions/open')
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual([
      { session_id: SESSION, saved_name: CREATURE, pwd: WORK_DIR }
    ])
    expect(f.kt.requests.every(({ path }) => path === '/api/sessions/open')).toBe(true)
  })

  it.each([
    {
      operation: 'history',
      method: 'GET',
      path: `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/history`
    },
    {
      operation: 'switch model',
      method: 'POST',
      path: `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/model`,
      body: { model: 'magicpot/Local model' }
    },
    {
      operation: 'regenerate',
      method: 'POST',
      path: `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/regenerate`,
      body: {}
    },
    {
      operation: 'edit',
      method: 'POST',
      path: `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/messages/0/edit`,
      body: { content: 'new text' }
    },
    {
      operation: 'interrupt',
      method: 'POST',
      path: `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/interrupt`,
      body: {}
    },
    { operation: 'close', method: 'DELETE', path: `/api/sessions/active/${OTHER_SESSION}` }
  ])(
    'refuses $operation for another project before forwarding the operation',
    async (operation) => {
      const f = await fixture()
      const reply = await f.request(operation.path, {
        method: operation.method,
        ...(operation.body === undefined
          ? {}
          : {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(operation.body)
            })
      })
      expect(reply.status).toBe(404)
      expect(await reply.json()).toEqual({
        detail: 'This conversation is not open in this project.'
      })
      expect(f.kt.requests.length).toBeGreaterThan(0)
      expect(
        f.kt.requests.every(
          ({ method, path }) => method === 'GET' && path === `/api/sessions/active/${OTHER_SESSION}`
        )
      ).toBe(true)
      expect(f.kt.wsRequests).toEqual([])
      expect(f.profiles.set).not.toHaveBeenCalled()
      expect(f.beginTurn).not.toHaveBeenCalled()
    }
  )

  it('refuses resume of a saved conversation from another project before sending POST', async () => {
    const f = await fixture()
    const reply = await f.post(`/api/sessions/${OTHER_CREATURE}/resume`)
    expect(reply.status).toBe(404)
    expect(f.kt.requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/api/sessions/open' })
    )
    expect(f.kt.requests.every(({ method }) => method === 'GET')).toBe(true)
    expect(f.profiles.set).not.toHaveBeenCalled()
    expect(f.kt.wsRequests).toEqual([])
  })

  it('closes a foreign-project chat without sending content, frames, or a WS connection to KT', async () => {
    const f = await fixture()
    const page = pageFor(
      f.gateway,
      `/ws/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/chat`
    )
    await page.opened
    page.send({ type: 'input', target: NAME, content: 'must not leave this project' })
    await page.closed
    expect(page.frames).toEqual([])
    expect(f.kt.wsRequests).toEqual([])
    expect(f.kt.wsMessages).toEqual([])
    expect(
      f.kt.requests.every(
        ({ method, path }) => method === 'GET' && path === `/api/sessions/active/${OTHER_SESSION}`
      )
    ).toBe(true)
  })

  it.runIf(process.platform === 'win32')(
    'treats folder paths that differ only in case as the same project',
    async () => {
      const f = await fixture()
      f.kt.openRows.splice(0, f.kt.openRows.length, {
        session_id: SESSION,
        saved_name: CREATURE,
        pwd: WORK_DIR.toUpperCase()
      })
      f.kt.sessions.set(SESSION, sessionValue(SESSION, CREATURE, WORK_DIR.toUpperCase()))
      const listed = await f.request('/api/sessions/open')
      expect(await listed.json()).toEqual([
        { session_id: SESSION, saved_name: CREATURE, pwd: WORK_DIR.toUpperCase() }
      ])
      const history = await f.request(`${ROOT}/history`)
      expect(history.status).toBe(200)
      expect(await history.json()).toEqual({ messages: [{ content: 'ollama is running' }] })
      const switched = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
      expect(switched.status).toBe(200)
    }
  )
})

describe('KtPanelGateway names, saved media and graph', () => {
  it('resolves a name and its id to the same history and forwards only the id', async () => {
    const f = await fixture()
    const byName = `/api/sessions/${SESSION}/creatures/${encodeURIComponent(NAME)}/history?limit=4`
    const byId = `${ROOT}/history?limit=4`
    f.kt.replies.set(`GET ${byId}`, { value: { messages: [{ content: 'same history' }] } })
    const named = await f.request(byName)
    const numbered = await f.request(byId)
    expect(named.status).toBe(200)
    expect(numbered.status).toBe(200)
    expect(await named.json()).toEqual(await numbered.json())
    expect(f.kt.requests).toContainEqual(expect.objectContaining({ method: 'GET', path: byId }))
    expect(f.kt.requests.some(({ path }) => path.includes(encodeURIComponent(NAME)))).toBe(false)
    expect(f.kt.requests.every(({ method }) => method === 'GET')).toBe(true)
  })

  it('resolves name-based model changes and chat to the same id and model route', async () => {
    const f = await fixture()
    const nameRoot = `/api/sessions/${SESSION}/creatures/${encodeURIComponent(NAME)}`
    const byName = await f.post(`${nameRoot}/model`, { model: 'magicpot/Local model' })
    const byId = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(byName.status).toBe(200)
    expect(byId.status).toBe(200)
    expect(await byName.json()).toEqual(await byId.json())
    expect(f.chosen.get(CREATURE)).toBe('profile-one')
    expect(f.chosen.has(NAME)).toBe(false)
    const named = pageFor(
      f.gateway,
      `/ws/sessions/${SESSION}/creatures/${encodeURIComponent(NAME)}/chat`
    )
    const numbered = pageFor(f.gateway)
    await Promise.all([named.opened, numbered.opened])
    await expect.poll(() => named.frames.length > 0 && numbered.frames.length > 0).toBe(true)
    expect(named.frames).toEqual(numbered.frames)
    named.send({ type: 'input', target: NAME, content: 'by name' })
    numbered.send({ type: 'input', target: NAME, content: 'by id' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(2)
    expect(f.kt.wsMessages.map(({ path }) => path)).toEqual([CHAT, CHAT])
    expect(
      f.kt.wsRequests.every(
        ({ path, protocol }) => path === CHAT && protocol === `kt-token.${KT_TOKEN}`
      )
    ).toBe(true)
    expect(
      f.kt.requests
        .filter(({ path }) => path.includes('/creatures/'))
        .every(({ path }) => path.split('/')[5] === CREATURE)
    ).toBe(true)
  })

  it.each([
    { label: 'duplicate names', ref: NAME, duplicate: true },
    { label: 'unknown name', ref: 'Missing Session', duplicate: false }
  ])('refuses $label instead of guessing a creature', async ({ ref, duplicate }) => {
    const f = await fixture()
    const session = sessionValue()
    if (duplicate)
      session.creatures.push({
        creature_id: 'general_9876abcd',
        name: NAME,
        is_processing: false,
        model: 'unused'
      })
    f.kt.sessions.set(SESSION, session)
    const root = `/api/sessions/${SESSION}/creatures/${encodeURIComponent(ref)}`
    const history = await f.request(`${root}/history`)
    expect(history.status).toBe(404)
    expect((await f.post(`${root}/model`, { model: 'magicpot/Local model' })).status).toBe(404)
    const page = pageFor(
      f.gateway,
      `/ws/sessions/${SESSION}/creatures/${encodeURIComponent(ref)}/chat`
    )
    await page.closed
    expect(page.frames).toEqual([])
    expect(f.kt.wsRequests).toEqual([])
    expect(f.kt.requests.every(({ method, path }) => method === 'GET' && path === ACTIVE)).toBe(
      true
    )
  })

  it('prefers an exact id even when another creature has that id as its name', async () => {
    const f = await fixture()
    const session = sessionValue()
    session.creatures.push({
      creature_id: 'general_9876abcd',
      name: CREATURE,
      is_processing: false,
      model: 'unused'
    })
    f.kt.sessions.set(SESSION, session)
    const reply = await f.request(`${ROOT}/history`)
    expect(reply.status).toBe(200)
    expect(f.kt.requests).toContainEqual(expect.objectContaining({ path: `${ROOT}/history` }))
    expect(f.kt.requests.some(({ path }) => path.includes('general_9876abcd/history'))).toBe(false)
  })

  it('serves a project image under its saved name after active/<saved-name> returns 404', async () => {
    const f = await fixture()
    const path = `/api/sessions/${CREATURE}/artifacts/images/pixel.png`
    f.kt.replies.set(`GET ${path}`, {
      bytes: PNG,
      headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) }
    })
    const reply = await f.request(path)
    expect(reply.status).toBe(200)
    expect(Buffer.from(await reply.arrayBuffer())).toEqual(PNG)
    expect(f.kt.requests).toContainEqual(
      expect.objectContaining({
        method: 'GET',
        path: `/api/sessions/active/${CREATURE}`
      })
    )
    expect(f.kt.requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/api/sessions/open' })
    )
    expect(f.kt.requests).toContainEqual(expect.objectContaining({ method: 'GET', path }))
  })

  it('refuses a saved-name image of another project without requesting its bytes', async () => {
    const f = await fixture()
    const path = `/api/sessions/${OTHER_CREATURE}/artifacts/images/pixel.png`
    f.kt.replies.set(`GET ${path}`, { bytes: PNG, headers: { 'content-type': 'image/png' } })
    const reply = await f.request(path)
    expect(reply.status).toBe(404)
    expect(await reply.json()).toEqual({ detail: 'This conversation is not open in this project.' })
    expect(f.kt.requests).toContainEqual(expect.objectContaining({ path: '/api/sessions/open' }))
    expect(f.kt.requests.some((record) => record.path === path)).toBe(false)
  })

  it.each(['input', 'input_edit', 'edit'])(
    'sends a kept picture by %s only when it is of this project',
    async (way) => {
      const f = await fixture()
      const page = pageFor(f.gateway)
      await page.opened
      await expect.poll(() => page.frames.length).toBe(1)
      const send = async (sessionId: string): Promise<number | undefined> => {
        const url = `/api/sessions/${sessionId}/artifacts/images/pixel.png`
        const content = [{ type: 'image_url', image_url: { url } }]
        if (way === 'edit') {
          const answer = await f.post(`${ROOT}/messages/0/edit`, { content })
          await answer.text()
          return answer.status
        }
        page.send({ type: way, target: NAME, event_id: 'event-1', content })
        return undefined
      }
      const reached = () =>
        way === 'edit'
          ? f.kt.requests.filter(({ path }) => path.endsWith('/edit')).length
          : f.kt.wsMessages.length
      f.kt.replies.set(`POST ${ROOT}/messages/0/edit`, { value: { status: 'completed' } })
      for (const [index, foreign] of [OTHER_SESSION, OTHER_CREATURE].entries()) {
        const status = await send(foreign)
        if (way === 'edit') expect(status).toBe(404)
        else
          await expect
            .poll(() => page.frames.filter((frame) => isRecord(frame) && frame.type === 'error'))
            .toHaveLength(index + 1)
      }
      expect(reached()).toBe(0)
      // Of this project, by the id of the session and by the name it is saved under.
      for (const own of [SESSION, CREATURE]) await send(own)
      await expect.poll(reached).toBe(2)
    }
  )

  it('passes on from the graph only what belongs to the project', async () => {
    const f = await fixture()
    const graph = '/ws/runtime/graph'
    // The gateway opens one for itself when it first looks at KohakuTerrarium.
    await (await f.request(`${ROOT}/history`)).text()
    await expect.poll(() => f.kt.graphs.size).toBe(1)
    const page = pageFor(f.gateway, graph)
    await page.opened
    await expect.poll(() => f.kt.wsRequests.length).toBe(1)
    await expect.poll(() => f.kt.sockets.size).toBe(1)
    // What names no session of the project, such as the first frame of the fake, is not passed on.
    f.kt.send({ type: 'creature_started', graph_id: OTHER_SESSION, name: 'private' }, graph)
    f.kt.send(
      {
        type: 'snapshot',
        snapshot: {
          graphs: [
            { graph_id: OTHER_SESSION, pwd: `${DRIVE}/another/project` },
            { graph_id: SESSION, pwd: WORK_DIR }
          ]
        }
      },
      graph
    )
    f.kt.send({ type: 'topology_changed', graph_id: SESSION }, graph)
    await expect.poll(() => page.frames.length).toBe(2)
    expect(page.frames).toEqual([
      { type: 'snapshot', snapshot: { graphs: [{ graph_id: SESSION, pwd: WORK_DIR }] } },
      { type: 'topology_changed', graph_id: SESSION }
    ])
    expect(JSON.stringify(page.frames)).not.toContain('another')
  })
})

describe('KtPanelGateway turn admission and lifetime', () => {
  it.each([
    {
      label: 'absent',
      reply: { value: [] },
      content: 'KohakuTerrarium is not asking before it uses tools, so nothing was sent.'
    },
    {
      label: 'disabled',
      reply: { value: [{ name: 'magicpot_gate', enabled: false }] },
      content: 'KohakuTerrarium is not asking before it uses tools, so nothing was sent.'
    },
    {
      label: 'unavailable',
      reply: { status: 500, value: { detail: `${DRIVE}/elsewhere/plugin.json` } },
      content: FAILED
    },
    { label: 'invalid', reply: { text: 'not-json' }, content: FAILED }
  ])(
    'refuses input when the asking plugin is $label and includes the tab source in the error',
    async ({ reply, content }) => {
      const f = await fixture()
      f.kt.replies.set(`GET ${ROOT}/plugins`, reply)
      const page = pageFor(f.gateway)
      await page.opened
      await expect.poll(() => page.frames.length).toBe(1)
      page.send({ type: 'input', target: NAME, content: 'must not be sent' })
      await expect
        .poll(() => page.frames.filter((frame) => isRecord(frame) && frame.type === 'error'))
        .toEqual([
          expect.objectContaining({ type: 'error', source: NAME, content, ts: expect.any(Number) })
        ])
      expect(f.kt.requests).toContainEqual(
        expect.objectContaining({ method: 'GET', path: `${ROOT}/plugins` })
      )
      expect(f.kt.wsMessages).toEqual([])
      expect(f.beginTurn).not.toHaveBeenCalled()
      expect(f.canvasCalls.size).toBe(0)
      expect(f.upstream).not.toHaveBeenCalled()
      expect(f.onProblem).toHaveBeenCalledTimes(1)
    }
  )

  it('sends an unexpected WS failure to onProblem but only fixed text and source to the page', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway)
    await page.opened
    await expect.poll(() => page.frames.length).toBe(1)
    const error = new Error(`C:\\elsewhere\\runtime ${KT_TOKEN}`)
    f.ensure.mockRejectedValueOnce(error)
    page.send({ type: 'input', target: NAME, content: 'do not send' })
    await expect
      .poll(() => page.frames.filter((frame) => isRecord(frame) && frame.type === 'error'))
      .toEqual([expect.objectContaining({ type: 'error', source: NAME, content: FAILED })])
    expect(f.onProblem).toHaveBeenCalledExactlyOnceWith(error)
    expect(f.kt.wsMessages).toEqual([])
    expect(f.canvasCalls.size).toBe(0)
  })

  it('checks the asking plugin again at the model boundary even after the input was accepted', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway)
    await page.opened
    await expect.poll(() => page.frames.length).toBe(1)
    page.send({ type: 'input', target: NAME, content: 'accepted input' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
    f.kt.replies.set(`GET ${ROOT}/plugins`, { value: [] })
    const denied = await modelRequest(f.firstRun.relay)
    expect(denied.status).toBe(403)
    await denied.text()
    await expect
      .poll(() => page.frames.filter((frame) => isRecord(frame) && frame.type === 'error'))
      .toEqual([
        expect.objectContaining({
          type: 'error',
          source: NAME,
          content: 'KohakuTerrarium is not asking before it uses tools, so nothing was sent.'
        })
      ])
    expect(f.beginTurn).not.toHaveBeenCalled()
    expect(f.canvasCalls.size).toBe(0)
    expect(f.upstream).not.toHaveBeenCalled()
  })

  it('keeps the turn and independent watcher alive when the page disconnects', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway)
    await page.opened
    await expect.poll(() => page.frames.length).toBe(1)
    f.kt.setBusy(true)
    page.send({ type: 'input', target: NAME, content: 'continue after the tab closes' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
    expect(f.begins).toEqual([CREATURE])
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    page.socket.close()
    await page.closed
    await expect.poll(() => f.kt.sockets.size).toBe(1)
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    expect(f.finished).toEqual([])
    f.kt.send({ type: 'tool_start', source: NAME, job_id: 'job-after-close', name: 'read' })
    f.kt.send({ type: 'tool_start', source: NAME, job_id: 'job-after-close', name: 'read' })
    await expect.poll(() => f.startedTools).toEqual(['job-after-close'])
    expect(f.kt.requests.some(({ path }) => path.endsWith('/interrupt'))).toBe(false)
    f.kt.setBusy(false)
    f.kt.turn(false)
    await expect.poll(() => f.canvasCalls.size).toBe(0)
    expect(f.finished).toEqual([CREATURE])
  })

  it.each(['regenerate', 'edit'])(
    'continues %s and its model turn after the HTTP page disconnects',
    async (operation) => {
      const f = await fixture()
      const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
      expect(prepared.status).toBe(200)
      await prepared.text()
      const path = operation === 'edit' ? `${ROOT}/messages/0/edit` : `${ROOT}/regenerate`
      const body = operation === 'edit' ? { content: 'new message' } : { index: 0 }
      const release = deferred<void>()
      cleanup.push(async () => release.resolve())
      f.kt.replies.set(`POST ${path}`, { value: { status: 'completed' }, wait: release.promise })
      const controller = new AbortController()
      cleanup.push(async () => controller.abort())
      const pending = f
        .request(path, {
          method: 'POST',
          signal: controller.signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
        .then(
          () => 'unexpected response',
          (error: unknown) => (error instanceof Error ? error.name : 'unknown error')
        )
      await expect
        .poll(() =>
          f.kt.requests.some((record) => record.method === 'POST' && record.path === path)
        )
        .toBe(true)
      f.kt.setBusy(true)
      const accepted = await modelRequest(f.firstRun.relay)
      expect(accepted.status).toBe(200)
      await accepted.text()
      expect(f.canvasCalls.has(CREATURE)).toBe(true)
      controller.abort()
      expect(await pending).toBe('AbortError')
      expect(f.canvasCalls.has(CREATURE)).toBe(true)
      expect(f.finished).toEqual([])
      release.resolve()
      await expect.poll(() => f.kt.completed.includes(path)).toBe(true)
      expect(f.kt.disconnected).not.toContain(path)
      expect(f.kt.requests.some((record) => record.path.endsWith('/interrupt'))).toBe(false)
      f.kt.setBusy(false)
      f.kt.turn(false)
      await expect.poll(() => f.canvasCalls.size).toBe(0)
      expect(f.finished).toEqual([CREATURE])
    }
  )

  it('revokes canvas on interrupt without waiting for any GET when the conversation is prepared', async () => {
    const f = await fixture()
    const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(prepared.status).toBe(200)
    await prepared.text()
    f.kt.setBusy(true)
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    const beforeStop = f.kt.requests.length
    f.kt.hang.gets = true
    const controller = new AbortController()
    cleanup.push(async () => controller.abort())
    const stop = f
      .request(`/api/sessions/${SESSION}/creatures/${encodeURIComponent(NAME)}/interrupt`, {
        method: 'POST',
        signal: controller.signal
      })
      .then(
        async (response) => ({ status: response.status, body: await response.json() }),
        (error: unknown) => ({ error })
      )
    await expect.poll(() => f.canvasCalls.size, { timeout: 1000 }).toBe(0)
    expect(f.finished).toEqual([CREATURE])
    await expect
      .poll(() =>
        f.kt.requests
          .slice(beforeStop)
          .some(({ method, path }) => method === 'POST' && path === `${ROOT}/interrupt`)
      )
      .toBe(true)
    expect(f.kt.requests[beforeStop]).toMatchObject({ method: 'POST', path: `${ROOT}/interrupt` })
    expect(await stop).toEqual({ status: 200, body: { status: 'interrupted' } })
  })

  it('does not send what the user stopped while it was still being checked', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway)
    await page.opened
    await expect.poll(() => page.frames.length).toBe(1)
    const checked = deferred<void>()
    cleanup.push(async () => checked.resolve())
    f.kt.replies.set(`GET ${ROOT}/plugins`, {
      value: [{ name: 'magicpot_gate', enabled: true }],
      wait: checked.promise
    })
    // The second one still waits behind the first when the stop comes.
    page.send({ type: 'input', target: NAME, content: 'first' })
    page.send({ type: 'input', target: NAME, content: 'second' })
    await expect.poll(() => f.kt.requests.some(({ path }) => path === `${ROOT}/plugins`)).toBe(true)
    const stopped = await f.post(`${ROOT}/interrupt`)
    expect(stopped.status).toBe(200)
    await stopped.text()
    checked.resolve()
    await expect
      .poll(() => page.frames.filter((frame) => isRecord(frame) && frame.type === 'error'))
      .toEqual(
        Array.from({ length: 2 }, () =>
          expect.objectContaining({ source: NAME, content: 'Stopped before it was sent.' })
        )
      )
    expect(f.kt.wsMessages).toEqual([])
    page.send({ type: 'input', target: NAME, content: 'after the stop' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
    expect(f.kt.wsMessages[0]).toMatchObject({
      value: { content: [{ type: 'text', text: 'after the stop' }] }
    })
  })

  it.each(['regenerate', 'edit'])(
    'does not begin %s when the user stopped it while it was still being checked',
    async (operation) => {
      const f = await fixture()
      const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
      expect(prepared.status).toBe(200)
      await prepared.text()
      const checked = deferred<void>()
      cleanup.push(async () => checked.resolve())
      f.kt.replies.set(`GET ${ROOT}/plugins`, {
        value: [{ name: 'magicpot_gate', enabled: true }],
        wait: checked.promise
      })
      const path = operation === 'edit' ? `${ROOT}/messages/0/edit` : `${ROOT}/regenerate`
      const pending = f.post(path, operation === 'edit' ? { content: 'new' } : { index: 0 })
      await expect
        .poll(() => f.kt.requests.some((record) => record.path === `${ROOT}/plugins`))
        .toBe(true)
      const stopped = await f.post(`${ROOT}/interrupt`)
      expect(stopped.status).toBe(200)
      await stopped.text()
      checked.resolve()
      const answer = await pending
      expect(answer.status).toBe(400)
      expect(await answer.json()).toEqual({ detail: 'Stopped before it was sent.' })
      expect(f.kt.requests.some((record) => record.path === path)).toBe(false)
    }
  )

  it('stops a message that KohakuTerrarium has but has not begun yet', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway)
    await page.opened
    await expect.poll(() => page.frames.length).toBe(1)
    f.kt.setBusy(true)
    page.send({ type: 'input', target: NAME, content: 'just sent' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
    const stopped = f.post(`${ROOT}/interrupt`)
    await expect
      .poll(() => f.kt.requests.some(({ path }) => path === `${ROOT}/interrupt`))
      .toBe(true)
    f.kt.turn(true)
    // Asked while the stop is still being handled. The gateway refuses it, or cuts it off with
    // the sockets of the relay once it has waited for KohakuTerrarium; which comes first is a
    // matter of timing. Either way the model is given nothing.
    const during = await modelRequest(f.firstRun.relay).then(
      async (answer) => {
        await answer.text()
        return answer.status
      },
      (error: unknown) => (error as { cause?: { code?: string } }).cause?.code
    )
    expect([403, 'UND_ERR_SOCKET']).toContain(during)
    await (await stopped).text()
    expect(f.begins).toEqual([])
    expect(f.canvasCalls.size).toBe(0)
    expect(f.upstream).not.toHaveBeenCalled()
  })

  it('leaves the turns of others in the same session out of this conversation', async () => {
    const f = await fixture()
    const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(prepared.status).toBe(200)
    await prepared.text()
    const tool = (job_id: string, source: string) =>
      f.kt.send({ type: 'tool_start', source, job_id, name: 'read' })
    f.kt.setBusy(true)
    f.kt.turn(true, 'helper_00000000')
    f.kt.turn(true)
    await expect.poll(() => f.canvasCalls.has(CREATURE)).toBe(true)
    expect(f.begins).toEqual([CREATURE])
    tool('job-of-helper', 'helper')
    f.kt.turn(false, 'helper_00000000')
    f.kt.send({ type: 'idle', source: 'helper' })
    tool('job-of-its-own', NAME)
    // Frames come in order, so those of the helper have been heard by now.
    await expect.poll(() => f.startedTools).toEqual(['job-of-its-own'])
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    expect(f.finished).toEqual([])
    f.kt.setBusy(false)
    f.kt.turn(false)
    await expect.poll(() => f.canvasCalls.size).toBe(0)
    expect(f.finished).toEqual([CREATURE])
  })

  it('begins no turn when only another one of the session begins', async () => {
    const f = await fixture()
    const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(prepared.status).toBe(200)
    await prepared.text()
    f.kt.turn(true, 'helper_00000000')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(f.begins).toEqual([])
    expect(f.canvasCalls.size).toBe(0)
  })

  it('stops a turn that it can no longer follow, and allows the next one once it follows again', async () => {
    const f = await fixture()
    const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(prepared.status).toBe(200)
    await prepared.text()
    f.kt.setBusy(true)
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    // No page is open: the only connection is the one that counts the tools.
    expect(f.kt.sockets.size).toBe(1)
    for (const socket of f.kt.sockets.keys()) socket.terminate()
    await expect.poll(() => f.canvasCalls.size).toBe(0)
    expect(f.finished).toEqual([CREATURE])
    await expect
      .poll(() => f.kt.requests.some(({ path }) => path === `${ROOT}/interrupt`))
      .toBe(true)
    const refused = await modelRequest(f.firstRun.relay)
    expect(refused.status).toBe(403)
    await refused.text()
    expect(f.upstream).toHaveBeenCalledTimes(1)
    await expect.poll(() => f.kt.sockets.size, { timeout: 4000 }).toBe(1)
    f.kt.setBusy(false)
    f.kt.turn(false)
    await expect
      .poll(
        async () => {
          const next = await modelRequest(f.firstRun.relay)
          await next.text()
          return next.status
        },
        { timeout: 4000 }
      )
      .toBe(200)
    expect(f.begins).toEqual([CREATURE, CREATURE])
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
  })

  it('closes pages and watchers, removes model routes, and stops listening on close', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway)
    await page.opened
    await expect.poll(() => page.frames.length).toBe(1)
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    const closing = f.gateway.close()
    expect(f.gateway.close()).toBe(closing)
    await closing
    await page.closed
    expect(f.canvasCalls.size).toBe(0)
    expect(f.finished).toEqual([CREATURE])
    await expect.poll(() => f.kt.sockets.size).toBe(0)
    const noRoute = await modelRequest(f.firstRun.relay, false)
    expect(noRoute.status).toBe(403)
    await noRoute.text()
    expect(f.upstream).toHaveBeenCalledTimes(1)
    await expect(
      fetch(`${f.gateway.endpoint}/api/auth/capabilities`, {
        headers: { 'x-kt-host-token': f.gateway.token },
        signal: AbortSignal.timeout(1000)
      })
    ).rejects.toMatchObject({ cause: { code: 'ECONNREFUSED' } })
  })

  it('invalidates old model routes, watchers, turn permissions and ownership after generation changes', async () => {
    const f = await fixture()
    const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(prepared.status).toBe(200)
    await prepared.text()
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    const next = await f.restart()
    expect(next.running.generation).toBe(2)
    next.kt.sessions.set(SESSION, sessionValue(SESSION, CREATURE, `${DRIVE}/another/project`))
    next.kt.openRows.splice(0)
    const listed = await f.request('/api/sessions/open')
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual([])
    expect(f.canvasCalls.size).toBe(0)
    expect(f.finished).toEqual([CREATURE])
    await expect.poll(() => f.kt.sockets.size).toBe(0)
    for (const relay of [f.firstRun.relay, next.running.relay]) {
      const noRoute = await modelRequest(relay, false)
      expect(noRoute.status).toBe(403)
      await noRoute.text()
    }
    const history = await f.request(`${ROOT}/history`)
    expect(history.status).toBe(404)
    expect(next.kt.requests).toContainEqual(
      expect.objectContaining({ method: 'GET', path: ACTIVE })
    )
    expect(next.kt.requests.some(({ path }) => path === `${ROOT}/history`)).toBe(false)
    expect(f.profiles.set).toHaveBeenCalledTimes(1)
    next.kt.sessions.set(SESSION, sessionValue())
    next.kt.openRows.push({ session_id: SESSION, saved_name: CREATURE, pwd: WORK_DIR })
    const restarted = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(restarted.status).toBe(200)
    await restarted.text()
    expect(f.profiles.set).toHaveBeenCalledTimes(2)
    const newTurn = await modelRequest(next.running.relay)
    expect(newTurn.status).toBe(200)
    await newTurn.text()
    expect(f.begins).toEqual([CREATURE, CREATURE])
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    expect(next.kt.wsRequests).toEqual([{ path: CHAT, protocol: `kt-token.${KT_TOKEN}` }])
    await f.gateway.close()
  })
})

describe('KtPanelGateway what may be typed', () => {
  const inventory = (f: Awaited<ReturnType<typeof fixture>>): void => {
    f.kt.replies.set(`GET ${ROOT}/command-inventory`, {
      value: {
        commands: [
          { name: 'help', aliases: ['h'], source: 'builtin' },
          { name: 'workspace', aliases: ['pwd'], source: 'builtin' },
          { name: 'goal', aliases: [], source: 'plugin' }
        ],
        skills: [{ name: 'code-review' }]
      }
    })
  }
  const connected = async (f: Awaited<ReturnType<typeof fixture>>) => {
    inventory(f)
    const page = pageFor(f.gateway)
    await page.opened
    await vi.waitFor(() => expect(f.kt.wsRequests.length).toBeGreaterThanOrEqual(2))
    return page
  }
  const inputs = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.kt.wsMessages.filter(({ value }) => isRecord(value) && value.type !== 'ping')

  it('keeps back a command that leaves the project and answers as a failed command', async () => {
    const f = await fixture()
    const page = await connected(f)
    page.send({
      type: 'input',
      target: NAME,
      event_id: 'c_1',
      language: 'zh-CN',
      content: [{ type: 'text', text: `//PWD ${DRIVE}/another/project` }]
    })
    await vi.waitFor(() =>
      expect(page.frames).toContainEqual(
        expect.objectContaining({
          type: 'activity',
          activity_type: 'command_error',
          command: `//PWD ${DRIVE}/another/project`,
          detail: expect.stringContaining('MagicPot 里不能用 /pwd'),
          source: NAME,
          pending_id: 'c_1'
        })
      )
    )
    expect(inputs(f)).toEqual([])
  })

  it('sends a command that only reads, and counts a goal as a message', async () => {
    const f = await fixture()
    const page = await connected(f)
    page.send({ type: 'input', content: '/help' })
    await vi.waitFor(() => expect(inputs(f)).toHaveLength(1))
    expect(f.kt.requests.some(({ path }) => path.endsWith('/plugins'))).toBe(false)
    page.send({ type: 'input', content: '/goal write it' })
    await vi.waitFor(() => expect(inputs(f)).toHaveLength(2))
    // The gate was asked about before a turn could begin.
    expect(f.kt.requests.some(({ path }) => path.endsWith('/plugins'))).toBe(true)
    page.send({ type: 'input_edit', event_id: 'e', content: '/model other' })
    await vi.waitFor(() =>
      expect(page.frames).toContainEqual(
        expect.objectContaining({ activity_type: 'command_error', command: '/model other' })
      )
    )
    expect(inputs(f)).toHaveLength(2)
  })

  it('checks a message sent by a request and an edit the same way', async () => {
    const f = await fixture()
    inventory(f)
    for (const [url, body] of [
      [`${ROOT}/input`, { content: `/workspace ${DRIVE}/x` }],
      [`${ROOT}/messages/0/edit`, { content: `/workspace ${DRIVE}/x` }],
      [`${ROOT}/command`, { command: 'workspace', args: `${DRIVE}/x` }]
    ] as const) {
      const reply = await f.post(url, body)
      expect(reply.status).toBe(404)
    }
    expect(
      f.kt.requests.filter(({ method, path }) => method === 'POST' && !path.endsWith('/model'))
    ).toEqual([])
  })

  it('answers the heartbeat of the page', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway, '/ws/page')
    await page.opened
    page.send({ type: 'ping' })
    await vi.waitFor(() => expect(page.frames).toEqual([{ type: 'pong' }]))
    expect(f.kt.wsRequests).toEqual([])
  })
})

describe('KtPanelGateway what the page starts with', () => {
  it('offers only the agent of MagicPot and the folder of the project', async () => {
    const f = await fixture()
    f.kt.replies.set('GET /api/configs/creatures', { value: [] })
    const creatures = await (await f.request('/api/configs/creatures')).json()
    expect(creatures).toEqual([expect.objectContaining({ name: 'MagicPot Agent' })])
    expect(JSON.stringify(creatures)).not.toContain(`${DRIVE}/trusted`)
    expect(await (await f.request('/api/configs/server-info')).json()).toEqual(
      // The page starts a conversation in one of these, which must all be the project's.
      expect.objectContaining({ cwd: WORK_DIR, workdir: WORK_DIR, last_workdir: WORK_DIR })
    )
    expect(await (await f.request('/api/setup')).json()).toEqual(
      expect.objectContaining({ needed: false, fresh: false })
    )
  })

  it('lists and filters by the project', async () => {
    const f = await fixture()
    const other = { id: 'b', pwd: `${DRIVE}/another/project` }
    const own = { id: 'a', pwd: WORK_DIR, name: 'saved' }
    f.kt.replies.set('GET /api/sessions/active', {
      value: [{ session_id: SESSION }, { session_id: OTHER_SESSION }]
    })
    f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
      value: { sessions: [other, own], total: 2 }
    })
    f.kt.replies.set('GET /api/sidebar?recent=0', {
      value: {
        open: { mark: 'm', whole: true, rows: [own, other], gone: ['b', 'x'] },
        projects: {
          projects: [
            { id: '1', path: WORK_DIR },
            { id: '2', path: `${DRIVE}/another/project` }
          ],
          unassigned: { session_count: 9 }
        },
        recent: { sessions: [] }
      }
    })
    f.kt.replies.set('GET /api/sessions/rooms', {
      value: { [SESSION]: {}, [OTHER_SESSION]: {} }
    })
    f.kt.replies.set('GET /api/runtime/graph', {
      value: { version: 1, graphs: [{ graph_id: SESSION }, { graph_id: OTHER_SESSION }] }
    })
    expect(await (await f.request('/api/sessions/active')).json()).toEqual([
      { session_id: SESSION }
    ])
    expect(await (await f.request('/api/sidebar')).json()).toEqual({
      open: { mark: 'm', whole: true, rows: [own], gone: [] },
      projects: {
        projects: [{ id: '1', path: WORK_DIR }],
        unassigned: { session_count: 0, running_count: 0, last_active: null }
      },
      recent: { sessions: [own], total: 1, offset: 0, limit: 12, hidden: 0 }
    })
    expect(Object.keys((await (await f.request('/api/sessions/rooms')).json()) as object)).toEqual([
      SESSION
    ])
    expect(await (await f.request('/api/runtime/graph')).json()).toEqual({
      version: 1,
      graphs: [{ graph_id: SESSION }]
    })
  })

  it('starts an agent the newer way with its own configuration and folder', async () => {
    const f = await fixture()
    f.kt.replies.set('POST /api/sessions/active/agents', {
      value: { agent_id: CREATURE, session_id: SESSION, status: 'running' }
    })
    const reply = await f.post('/api/sessions/active/agents?wait=false', {
      config_path: 'magicpot',
      on_node: '_host',
      watched: true
    })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual(
      expect.objectContaining({ agent_id: CREATURE, session_id: SESSION })
    )
    expect(f.kt.requests).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: '/api/sessions/active/agents',
        body: { config_path: CONFIG_PATH, pwd: WORK_DIR, on_node: '_host', watched: true }
      })
    )
  })

  it('opens no file outside the folder of the project', async () => {
    const f = await fixture()
    for (const url of [
      `/api/files/raw?path=${DRIVE}/secret`,
      '/api/files/read?path=..%2F..%2Fsecret',
      `/api/files/tree?root=${DRIVE}/`
    ])
      expect((await f.request(url)).status).toBe(404)
    expect(f.kt.requests.filter(({ path }) => path.startsWith('/api/files'))).toEqual([])
  })
})

describe('KtPanelGateway what it keeps to itself', () => {
  const onWindows = process.platform === 'win32'
  const reset = (): void => {
    for (const call of [realpath, stat, lstat]) vi.mocked(call).mockReset()
  }
  beforeEach(reset)
  afterEach(reset)

  it.runIf(onWindows)('looks at no computer of the network that the page names', async () => {
    const f = await fixture()
    const share = '\\\\server\\share\\project'
    vi.mocked(realpath).mockImplementation(async (place) =>
      String(place) === path.resolve(WORK_DIR) || String(place) === WORK_DIR ? share : String(place)
    )
    const refused = [
      '\\\\evil\\share\\x',
      '//evil/share/x',
      '\\\\server\\other\\x',
      '\\\\?\\C:\\x',
      '\\\\.\\pipe\\x'
    ]
    for (const place of refused) {
      for (const url of [
        `/api/files/read?path=${encodeURIComponent(place)}`,
        `/api/files/raw?path=${encodeURIComponent(place)}`,
        `/api/files/tree?root=${encodeURIComponent(place)}`
      ])
        expect((await f.request(url)).status).toBe(404)
    }
    const looked = [
      ...vi.mocked(realpath).mock.calls,
      ...vi.mocked(stat).mock.calls,
      ...vi.mocked(lstat).mock.calls
    ].map((call) => String(call[0]))
    // Of the network only the share of the project was looked at, and that for the folder.
    expect(looked.filter((place) => /^[\\/]{2}/.test(place) && place !== share)).toEqual([])
    expect(f.kt.requests.filter(({ path: asked }) => asked.startsWith('/api/files'))).toEqual([])
  })

  it.runIf(onWindows)('opens the share behind a mapped drive of the project', async () => {
    const f = await fixture()
    const share = '\\\\server\\share\\project'
    const file = `${share}\\a.txt`
    vi.mocked(realpath).mockImplementation(async (place) =>
      String(place) === WORK_DIR ? share : String(place)
    )
    // The drive and the share are one folder.
    vi.mocked(stat).mockImplementation((async (place: unknown) => {
      if ([share, WORK_DIR].includes(String(place))) return { ino: 7n, dev: 1n }
      throw new Error('not there')
    }) as typeof stat)
    const asked = `/api/files/read?${new URLSearchParams({ path: file })}`
    f.kt.replies.set(`GET ${asked}`, { value: { content: 'from the share' } })
    const reply = await f.request(`/api/files/read?path=${encodeURIComponent(file)}`)
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual({ content: 'from the share' })
  })

  it('never answers 401 for KohakuTerrarium, which the page takes for a password', async () => {
    const f = await fixture()
    for (const [from, to] of [
      [401, 502],
      [403, 403]
    ] as const) {
      f.kt.replies.set(`GET ${ROOT}/history`, { status: from })
      expect((await f.request(`${ROOT}/history`)).status).toBe(to)
    }
  })

  it('reads every page of the saved conversations to find those of the project', async () => {
    const f = await fixture()
    const other = { name: 'other', pwd: `${DRIVE}/another/project` }
    const own = { name: 'old', pwd: WORK_DIR }
    f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
      value: { sessions: Array.from({ length: 500 }, () => other), total: 501 }
    })
    f.kt.replies.set('GET /api/sessions?offset=500&limit=500', {
      value: { sessions: [own], total: 501 }
    })
    expect(await (await f.request('/api/sessions')).json()).toEqual({
      sessions: [own],
      total: 1,
      offset: 0,
      limit: 20,
      hidden: 0
    })
  })

  // Twenty thousand rows are looked at one by one, each with the file system: slow on a full
  // machine, so this one is given longer.
  it('says that only the newest saved conversations were looked through', async () => {
    const f = await fixture({ language: 'zh-CN' })
    const other = { name: 'other', pwd: `${DRIVE}/another/project` }
    const full = { value: { sessions: Array.from({ length: 500 }, () => other) } }
    for (let offset = 0; offset < 20_000; offset += 500)
      f.kt.replies.set(`GET /api/sessions?offset=${offset}&limit=500`, full)
    f.kt.replies.set('GET /api/sessions/open', { value: [] })
    const reply = await f.post('/api/sessions/older_one/resume', {})
    expect([reply.status, await reply.json()]).toEqual([
      404,
      { detail: '这个对话没有在本项目里打开。（所有项目的已存对话只查了最新的 20000 条。）' }
    ])
  }, 30_000)
})

describe('KtPanelGateway buttons that change things', () => {
  const OWN = { id: 'a', saved_name: 'mine', runtime_id: SESSION, pwd: WORK_DIR }
  const prepared = (f: Awaited<ReturnType<typeof fixture>>): void => {
    f.kt.replies.set('GET /api/sessions/open', {
      value: [OWN, { id: 'b', saved_name: 'theirs', pwd: `${DRIVE}/another/project` }]
    })
    f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
      value: {
        sessions: [
          { name: 'old', pwd: WORK_DIR },
          { name: 'foreign', pwd: `${DRIVE}/another/project` }
        ]
      }
    })
  }
  const writes = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.kt.requests.filter(({ method }) => method !== 'GET')
  const send = (
    f: Awaited<ReturnType<typeof fixture>>,
    method: string,
    url: string,
    body?: unknown
  ) =>
    f.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })

  it('deletes only conversations of the project, and none of a list that names another', async () => {
    const f = await fixture()
    prepared(f)
    for (const [method, url, body] of [
      ['DELETE', '/api/sessions/theirs', undefined],
      ['DELETE', '/api/sessions/foreign?artifacts=true', undefined],
      ['POST', '/api/sessions/delete', { names: ['old', 'foreign'] }],
      ['POST', '/api/sessions/deletion', { names: ['theirs'] }],
      ['PUT', '/api/sessions/marks', { names: ['mine', 'theirs'], pinned: true }],
      ['PUT', '/api/sessions/foreign/title', { title: 'x' }]
    ] as const)
      expect((await send(f, method, url, body)).status).toBe(404)
    expect(writes(f)).toEqual([])
    f.kt.replies.set('POST /api/sessions/delete', { value: { deleted: ['old'] } })
    const reply = await send(f, 'POST', '/api/sessions/delete', {
      names: ['old', 'mine'],
      artifacts: true,
      x: 1
    })
    expect(reply.status).toBe(200)
    expect(writes(f).map(({ body }) => body)).toEqual([{ names: ['old', 'mine'], artifacts: true }])
  })

  it.each([
    ['one', 'DELETE', '/api/sessions/old', undefined, ['mine', 'other']],
    ['several', 'POST', '/api/sessions/delete', { names: ['old', 'mine'] }, ['other']]
  ] as const)(
    'forgets what it noted of its stops with %s deleted conversation',
    async (_what, method, url, body, left) => {
      const stops = createKtPanelStops()
      for (const [index, conversationId] of ['old', 'mine', 'other'].entries())
        await stops.add({ conversationId, eventId: index, ts: index, code: 'denied' })
      const f = await fixture({ stops })
      prepared(f)
      f.kt.replies.set(`${method} ${url}`, { value: { deleted: [] } })
      expect((await send(f, method, url, body)).status).toBe(200)
      expect((await stops.all()).map((stop) => stop.conversationId)).toEqual(left)
    }
  )

  it('asks about a saved canvas by its title, as KohakuTerrarium reads one', async () => {
    const f = await fixture()
    prepared(f)
    const url = '/api/pearls/old/general/p_2'
    f.kt.replies.set(`GET ${url}`, {
      value: {
        creature: 'general',
        pearl: { pearl_id: 'p_2', title: 'Saved plan', versions: [] },
        state: {},
        running: null,
        machine: '',
        away: false,
        session: { name: 'old' }
      }
    })
    f.kt.replies.set(`DELETE ${url}`, { value: {} })
    const asked: unknown[] = []
    f.options.confirm = async (question) => {
      asked.push(question)
      return true
    }
    expect((await send(f, 'DELETE', url)).status).toBe(200)
    expect(asked).toEqual([{ kind: 'delete-pearl', name: 'Saved plan' }])
  })

  it('shows only the marks and the canvases of the project', async () => {
    const f = await fixture()
    prepared(f)
    f.kt.replies.set('GET /api/sessions/marks', {
      value: { pinned: ['old', 'foreign'], hidden: ['theirs'] }
    })
    f.kt.replies.set('GET /api/pearls?offset=0&limit=500', {
      value: {
        pearls: [
          { pearl_id: 'p1', session: 'old', in_sessions: ['old', 'foreign'] },
          { pearl_id: 'p2', session: 'foreign' }
        ],
        sessions: { old: { name: 'old' }, foreign: { name: 'foreign' } },
        projects: [{ id: 'x' }]
      }
    })
    expect(await (await f.request('/api/sessions/marks')).json()).toEqual({
      pinned: ['old'],
      hidden: []
    })
    const listed = await (await f.request('/api/pearls')).text()
    expect(listed).not.toContain('foreign')
    expect(JSON.parse(listed)).toEqual(
      expect.objectContaining({ total: 1, sessions: { old: { name: 'old' } }, projects: [] })
    )
  })

  it('deletes a canvas only when the user says so in MagicPot', async () => {
    const f = await fixture()
    const url = `${ROOT}/pearls/p_1`
    f.kt.replies.set(`GET ${ROOT}/pearls`, {
      value: { pearls: [{ pearl_id: 'p_1', title: 'Plan' }] }
    })
    f.kt.replies.set(`DELETE ${url}`, { value: { pearls: [] } })
    const gone = (): number => writes(f).filter(({ method }) => method === 'DELETE').length
    // Without anybody to ask, nothing goes.
    expect((await send(f, 'DELETE', url)).status).toBe(404)
    const asked: unknown[] = []
    for (const answer of [
      async () => false,
      async () => {
        throw new Error('no window')
      }
    ]) {
      f.options.confirm = async (question) => {
        asked.push(question)
        return answer()
      }
      expect((await send(f, 'DELETE', url)).status).toBe(404)
    }
    expect(gone()).toBe(0)
    // The page goes away while the user is asked.
    const question = deferred<void>()
    const answered = deferred<boolean>()
    f.options.confirm = () => {
      question.resolve()
      return answered.promise
    }
    const abort = new AbortController()
    const left = f.request(url, { method: 'DELETE', signal: abort.signal }).catch(() => undefined)
    await question.promise
    abort.abort()
    await left
    await new Promise((resolve) => setTimeout(resolve, 50))
    answered.resolve(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(gone()).toBe(0)
    f.options.confirm = async () => true
    expect((await send(f, 'DELETE', url)).status).toBe(200)
    expect(gone()).toBe(1)
    expect(asked[0]).toEqual({ kind: 'delete-pearl', name: 'Plan' })
  })

  it('changes no file outside the folder of the project', async () => {
    const f = await fixture()
    for (const [url, body] of [
      ['/api/files/write', { path: `${DRIVE}/secret`, content: 'x' }],
      ['/api/files/write', { path: '../../secret', content: 'x' }],
      ['/api/files/mkdir', { path: `${DRIVE}/another/project/new` }],
      ['/api/files/rename', { old_path: 'a', new_path: `${DRIVE}/a` }],
      ['/api/files/delete', { path: '.' }],
      ['/api/files/upload?path=C%3A%2Fsecret', {}]
    ] as const)
      expect((await send(f, 'POST', url, body)).status).toBe(404)
    expect(writes(f)).toEqual([])
  })

  it('listens under the new name after a creature was renamed', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway)
    await page.opened
    await vi.waitFor(() => expect(f.kt.wsRequests.length).toBe(2))
    f.kt.replies.set(`POST ${ACTIVE}/creatures/${CREATURE}/rename`, { value: { status: 'ok' } })
    const session = f.kt.sessions.get(SESSION)!
    session.creatures[0]!.name = 'renamed'
    const reply = await send(f, 'POST', `${ACTIVE}/creatures/${CREATURE}/rename`, {
      name: 'renamed'
    })
    expect(reply.status).toBe(200)
    await vi.waitFor(() => expect(f.kt.wsRequests.length).toBe(3))
    await vi.waitFor(() => expect(f.kt.sockets.size).toBe(2))
    // A turn that is heard under the new name opens and closes its permission.
    f.kt.turn(true)
    await vi.waitFor(() => expect(f.begins).toEqual([CREATURE]))
    f.kt.turn(false)
    await vi.waitFor(() => expect(f.finished).toEqual([CREATURE]))
    expect(f.kt.requests.some(({ path: asked }) => asked.endsWith('/interrupt'))).toBe(false)
  })
})

describe('KtPanelGateway agents that are not the one of MagicPot', () => {
  const OTHER = 'worker_0badcafe'
  const otherRoot = `/api/sessions/${SESSION}/creatures/${OTHER}`
  /** A second creature of the same session, made from another configuration. */
  const joined = (
    f: Awaited<ReturnType<typeof fixture>>,
    made: string | undefined = `${DRIVE}/another/creature`
  ) => {
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: OTHER,
      name: 'worker',
      is_processing: false,
      model: OTHER,
      ...(made === undefined ? {} : { config_ref: made })
    })
  }
  const otherChat = `/ws/sessions/${SESSION}/creatures/${OTHER}/chat`
  const opened = async (f: Awaited<ReturnType<typeof fixture>>, chat = otherChat) => {
    const page = pageFor(f.gateway, chat)
    await page.opened
    await vi.waitFor(() => expect(f.kt.wsRequests.length).toBeGreaterThanOrEqual(2))
    return page
  }

  it.each([
    ['another configuration', `${DRIVE}/another/creature`],
    ['a configuration that KT does not tell', '']
  ])('gets a model and no turn of MagicPot, with %s', async (_what, made) => {
    const f = await fixture()
    joined(f, made)
    f.kt.replies.set(`GET ${otherRoot}/plugins`, { value: [] })
    const page = await opened(f)
    page.send({ type: 'input', content: 'hello' })
    await vi.waitFor(() =>
      expect(f.kt.wsMessages.some(({ value }) => isRecord(value) && value.type === 'input')).toBe(
        true
      )
    )
    const answer = await modelRequest(f.firstRun.relay, true, OTHER)
    expect(answer.status).toBe(200)
    f.kt.turn(true, OTHER)
    f.kt.send({ type: 'tool_start', source: 'worker', job_id: 'j' }, otherChat)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(f.begins).toEqual([])
    expect(f.canvasCalls.size).toBe(0)
    expect(f.startedTools).toEqual([])
    expect(f.kt.requests.some(({ path: asked }) => asked === `${otherRoot}/plugins`)).toBe(false)
    expect(f.profiles.set).toHaveBeenCalledWith(OTHER, 8192)
  })

  it('can be stopped, and asks for no model until KT lets go', async () => {
    const f = await fixture()
    joined(f)
    await opened(f)
    f.kt.setBusy(true)
    f.kt.turn(true, OTHER)
    f.kt.replies.set(`POST ${otherRoot}/interrupt`, { value: { status: 'interrupted' } })
    const stopped = f.post(`${otherRoot}/interrupt`)
    await vi.waitFor(() =>
      expect(f.kt.requests.some(({ path: asked }) => asked === `${otherRoot}/interrupt`)).toBe(true)
    )
    await stopped
    expect((await modelRequest(f.firstRun.relay, true, OTHER)).status).toBe(403)
    f.kt.setBusy(false)
    f.kt.turn(false, OTHER)
    await vi.waitFor(async () =>
      expect((await modelRequest(f.firstRun.relay, true, OTHER)).status).toBe(200)
    )
  })

  it('is told apart from the agent of MagicPot in the same session', async () => {
    const f = await fixture()
    joined(f)
    await opened(f, CHAT)
    // Hearing of it readies it: it has its own model before it asks for one.
    f.kt.send({ type: 'activity', activity_type: 'session_info', source: 'worker' })
    await vi.waitFor(() => expect(f.profiles.set).toHaveBeenCalledWith(OTHER, 8192))
    await vi.waitFor(() =>
      expect(f.kt.wsRequests.some(({ path: at }) => at === otherChat)).toBe(true)
    )
    expect((await modelRequest(f.firstRun.relay, true, OTHER)).status).toBe(200)
    expect(f.begins).toEqual([])
    f.kt.setBusy(true)
    expect((await modelRequest(f.firstRun.relay)).status).toBe(200)
    expect(f.begins).toEqual([CREATURE])
    expect([...f.canvasCalls.keys()]).toEqual([CREATURE])
    // What the other one does is not counted as a tool of MagicPot, nor ends its turn.
    f.kt.send({ type: 'tool_start', source: 'worker', job_id: 'theirs' })
    f.kt.turn(false, OTHER)
    f.kt.send({ type: 'tool_start', source: NAME, job_id: 'ours' })
    await vi.waitFor(() => expect(f.startedTools).toEqual(['ours']))
    expect(f.finished).toEqual([])
  })

  it('keeps refusing the agent of MagicPot without its gate', async () => {
    const f = await fixture()
    f.kt.replies.set(`GET ${ROOT}/plugins`, { value: [] })
    const page = await opened(f, CHAT)
    page.send({ type: 'input', content: 'hello' })
    await vi.waitFor(() =>
      expect(page.frames.some((x) => isRecord(x) && x.type === 'error')).toBe(true)
    )
    expect(f.begins).toEqual([])
  })
})

describe('KtPanelGateway terminal', () => {
  const pty = (creature: string, session = SESSION): string =>
    `/ws/sessions/${session}/creatures/${encodeURIComponent(creature)}/pty`
  /** The folders of the project and of another one, in the file system in memory. */
  const folders = async (): Promise<void> => {
    const { vol } = await import('memfs')
    for (const folder of [`${WORK_DIR}/sub`, `${DRIVE}/another/project`]) {
      vol.mkdirSync(folder, { recursive: true })
    }
  }
  const worksIn = (
    f: Awaited<ReturnType<typeof fixture>>,
    pwd: string,
    session = SESSION
  ): void => {
    f.kt.sessions.get(session)!.creatures[0]!.pwd = pwd
  }

  it('joins the page to a shell of the creature, by its id, and ends it with the page', async () => {
    await folders()
    const f = await fixture()
    worksIn(f, `${WORK_DIR}/sub`)
    const page = pageFor(f.gateway, pty(NAME))
    await page.opened
    await vi.waitFor(() =>
      expect(f.kt.wsRequests.map(({ path: at }) => at)).toEqual([pty(CREATURE)])
    )
    page.send({ type: 'input', data: 'dir\r', cwd: `${DRIVE}/` })
    page.send({ type: 'resize', rows: 30, cols: 100 })
    for (const other of [
      { type: 'kill' },
      { type: 'input', data: 1 },
      { type: 'resize', rows: 0, cols: 1 }
    ])
      page.send(other)
    page.send({ type: 'input', data: 'end' })
    await vi.waitFor(() =>
      expect(f.kt.wsMessages.map(({ value }) => value)).toEqual([
        { type: 'input', data: 'dir\r' },
        { type: 'resize', rows: 30, cols: 100 },
        { type: 'input', data: 'end' }
      ])
    )
    f.kt.send(
      { type: 'output', data: `token ${KT_TOKEN} magicpot/${CREATURE}`, extra: 1 },
      pty(CREATURE)
    )
    await vi.waitFor(() => expect(page.frames).toHaveLength(1))
    // What the terminal writes is not rewritten, but the token of KT never reaches the page.
    const [frame] = page.frames as { type: string; data: string }[]
    expect(frame!.data).toContain(`magicpot/${CREATURE}`)
    expect(frame!.data).not.toContain(KT_TOKEN)
    expect(Object.keys(frame!)).toEqual(['type', 'data'])
    // Neither a model nor a turn belongs to it.
    expect(f.profiles.set).not.toHaveBeenCalled()
    expect(f.begins).toEqual([])
    page.socket.close()
    await vi.waitFor(() => expect(f.kt.sockets.size).toBe(0))
  })

  it.each([
    ['a conversation of another project', OTHER_SESSION, `${DRIVE}/another/project`],
    ['a creature that works outside the project', SESSION, `${DRIVE}/another/project`],
    ['a creature whose folder KT does not tell', SESSION, '']
  ])('is refused for %s', async (_what, session, pwd) => {
    await folders()
    const f = await fixture()
    worksIn(f, pwd, session)
    const creature = session === SESSION ? CREATURE : OTHER_CREATURE
    const page = pageFor(f.gateway, pty(creature, session))
    await page.closed
    expect(f.kt.wsRequests).toEqual([])
  })

  it('is refused when the name is not of one creature only', async () => {
    await folders()
    const f = await fixture()
    worksIn(f, WORK_DIR)
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: 'twin_0badcafe',
      name: NAME,
      is_processing: false,
      model: 'x',
      pwd: WORK_DIR
    })
    const page = pageFor(f.gateway, pty(NAME))
    await page.closed
    expect(f.kt.wsRequests).toEqual([])
  })

  it('needs the token', async () => {
    const f = await fixture()
    const page = pageFor(f.gateway, pty(CREATURE), 'wrong-token')
    await page.closed
    expect(page.status()).toBe(401)
  })
})

describe('KtPanelGateway working by itself', () => {
  const triggers = `${ROOT}/triggers`
  const send = (
    f: Awaited<ReturnType<typeof fixture>>,
    method: string,
    url: string,
    body: unknown
  ) =>
    f.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })

  it('lays the way to a model for a timed check, and keeps only its known fields', async () => {
    const f = await fixture()
    f.kt.replies.set(`POST ${triggers}`, { value: { trigger_id: 't_1' } })
    f.kt.replies.set(`PUT ${triggers}/t_1`, { value: {} })
    f.kt.replies.set(`DELETE ${triggers}/t_1`, { value: {} })
    for (const [method, url] of [
      ['POST', triggers],
      ['PUT', `${triggers}/t_1`]
    ] as const)
      expect(
        (await send(f, method, url, { prompt: 'go', every_minutes: 5, model: 'x' })).status
      ).toBe(200)
    expect((await f.request(`${triggers}/t_1`, { method: 'DELETE' })).status).toBe(200)
    expect(
      f.kt.requests.filter(({ path: at }) => at.startsWith(triggers)).map((r) => r.body)
    ).toEqual([{ prompt: 'go', every_minutes: 5 }, { prompt: 'go', every_minutes: 5 }, undefined])
    // A turn that begins by itself finds its conversation ready.
    expect((await modelRequest(f.firstRun.relay)).status).toBe(200)
    expect(f.begins).toEqual([CREATURE])
  })

  it('sets none in a conversation of another project', async () => {
    const f = await fixture()
    const url = `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/triggers`
    expect((await send(f, 'POST', url, { prompt: 'go', every_minutes: 1 })).status).toBe(404)
    expect(f.kt.requests.filter(({ method }) => method !== 'GET')).toEqual([])
  })

  it('tells KohakuTerrarium of a stop also while nothing runs', async () => {
    const f = await fixture()
    expect((await f.post(`${ROOT}/interrupt`)).status).toBe(200)
    await vi.waitFor(() =>
      expect(f.kt.requests.some(({ path: at }) => at === `${ROOT}/interrupt`)).toBe(true)
    )
  })
})

describe('KtPanelGateway MCP servers', () => {
  const M = '/api/settings/mcp'
  const send = (
    f: Awaited<ReturnType<typeof fixture>>,
    method: string,
    url: string,
    body?: unknown
  ) =>
    f.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })

  it('passes on what the user adds, and nothing about the server of MagicPot', async () => {
    const f = await fixture()
    f.kt.replies.set(`GET ${M}`, {
      value: { servers: [{ name: 'magicpot', env: { T: 'secret' } }, { name: 'a' }] }
    })
    f.kt.replies.set(`POST ${M}`, { value: { status: 'saved' } })
    f.kt.replies.set(`PATCH ${M}/a`, { value: { status: 'saved' } })
    f.kt.replies.set(`DELETE ${M}/a`, { value: { status: 'removed' } })
    f.kt.replies.set(`POST ${M}/a/test`, { value: { ok: true } })
    expect(await (await f.request(M)).json()).toEqual({ servers: [{ name: 'a' }] })
    expect((await send(f, 'POST', M, { name: 'a', command: 'x', extra: 1 })).status).toBe(200)
    expect((await send(f, 'PATCH', `${M}/a?node=other`, { command: 'y' })).status).toBe(404)
    expect((await send(f, 'PATCH', `${M}/a?node=_host`, { command: 'y' })).status).toBe(200)
    expect((await send(f, 'POST', `${M}/a/test`, { args: ['z'] })).status).toBe(200)
    expect((await send(f, 'DELETE', `${M}/a`)).status).toBe(200)
    for (const [method, url, body] of [
      ['POST', M, { name: 'MagicPot', command: 'x' }],
      ['PATCH', `${M}/magicpot`, { command: 'x' }],
      ['DELETE', `${M}/magicpot`, undefined],
      ['POST', `${M}/magicpot/test`, {}],
      ['POST', M, { name: 'b', env: { A: '${KT_AUTH_HOST_TOKEN}' } }]
    ] as const)
      expect((await send(f, method, url, body)).status).toBe(404)
    expect(f.kt.requests.filter(({ method }) => method !== 'GET').map((r) => r.body)).toEqual([
      { name: 'a', command: 'x' },
      { command: 'y' },
      { args: ['z'] },
      undefined
    ])
  })
})

describe('KtPanelGateway a team of agents', () => {
  const OTHER = 'worker_0badcafe'
  const TOPOLOGY = `/api/sessions/topology/${SESSION}`
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const joins = (f: Fixture, over: Record<string, unknown> = {}, session = SESSION) => {
    f.kt.sessions.get(session)!.creatures.push({
      creature_id: OTHER,
      name: 'worker',
      is_processing: false,
      model: OTHER,
      config_ref: `${DRIVE}/another/creature`,
      ...over
    })
  }
  const send = (f: Fixture, method: string, url: string, body?: unknown) =>
    f.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  const writes = (f: Fixture) =>
    f.kt.requests.filter(({ method, path: at }) => method !== 'GET' && !at.endsWith('/model'))
  const ready = async (f: Fixture): Promise<void> => {
    expect((await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
    await vi.waitFor(() => expect(f.kt.graphs.size).toBe(1))
  }

  it('gives one that joins its own model, told by the socket of all agents', async () => {
    const f = await fixture()
    await ready(f)
    joins(f)
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: OTHER })
    await vi.waitFor(() => expect(f.profiles.set).toHaveBeenCalledWith(OTHER, 8192))
    f.kt.turn(true, OTHER)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(f.begins).toEqual([])
  })

  it('reads the note file again, once it can be, before it readies a newcomer', async () => {
    const { vol } = await import('memfs')
    const file = `${DRIVE}/trusted/panel-programs.json`
    const kept = JSON.stringify({ [PROJECT_KEY]: { programs: [OTHER] } })
    const was = vol.existsSync(file) ? vol.readFileSync(file) : undefined
    vol.mkdirSync(`${DRIVE}/trusted`, { recursive: true })
    vol.writeFileSync(file, kept)
    // A folder in its place: it cannot be read while the run begins.
    vol.rmSync(file)
    vol.mkdirSync(file)
    try {
      const f = await fixture()
      await ready(f)
      vol.rmdirSync(file)
      vol.writeFileSync(file, kept)
      joins(f)
      f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: OTHER })
      await vi.waitFor(() =>
        expect([...f.kt.sockets.values()]).toContain(
          `/ws/sessions/${SESSION}/creatures/${OTHER}/chat`
        )
      )
      // Known again as on the account of a program: it is given no model of MagicPot.
      expect(f.profiles.set).not.toHaveBeenCalledWith(OTHER, expect.anything())
    } finally {
      // What the other tests had is left as it was.
      if (was === undefined) vol.rmSync(file, { force: true })
      else vol.writeFileSync(file, was)
    }
  })

  it('leaves alone what joins a conversation of another project', async () => {
    const f = await fixture()
    await ready(f)
    joins(f, {}, OTHER_SESSION)
    f.kt.tell({ type: 'creature_added', graph_id: OTHER_SESSION, creature_id: OTHER })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(f.profiles.set).not.toHaveBeenCalledWith(OTHER, 8192)
  })

  it('opens no turn for another that names the conversation of MagicPot as its model', async () => {
    const f = await fixture()
    await ready(f)
    joins(f)
    // It asks before it has its own model, while MagicPot's agent is at rest.
    const early = await modelRequest(f.firstRun.relay, true, CREATURE)
    expect(early.status).toBe(200)
    await early.text()
    expect(f.begins).toEqual([])
    expect(f.canvasCalls.size).toBe(0)
    f.kt.sessions.get(SESSION)!.creatures[0]!.is_processing = true
    expect((await modelRequest(f.firstRun.relay, true, CREATURE)).status).toBe(200)
    expect(f.begins).toEqual([CREATURE])
  })

  it('gives an agent its own model again when it has that of another', async () => {
    const f = await fixture()
    await ready(f)
    joins(f, { llm_name: `magicpot/${OTHER}` })
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: OTHER })
    await vi.waitFor(() => expect(f.profiles.set).toHaveBeenCalledWith(OTHER, 8192))
    const switched = () =>
      f.kt.requests.filter(
        ({ path: at }) => at === `/api/sessions/${SESSION}/creatures/${OTHER}/model`
      ).length
    await vi.waitFor(() => expect(switched()).toBe(1))
    f.kt.sessions.get(SESSION)!.creatures[1]!.llm_name = `magicpot/${CREATURE}`
    f.kt.tell({ type: 'creature_started', graph_id: SESSION, creature_id: OTHER })
    await vi.waitFor(() => expect(switched()).toBe(2))
    // The same wrong name is not chased again and again.
    f.kt.tell({ type: 'creature_started', graph_id: SESSION, creature_id: OTHER })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(switched()).toBe(2)
    expect(f.onProblem).toHaveBeenCalled()
  })

  it('gives a second MagicPot agent no turn, and deletes nothing', async () => {
    const f = await fixture()
    await ready(f)
    joins(f, { config_ref: CONFIG_PATH })
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: OTHER })
    await vi.waitFor(() => expect(f.profiles.set).toHaveBeenCalledWith(OTHER, 8192))
    f.kt.turn(true, OTHER)
    expect((await modelRequest(f.firstRun.relay, true, OTHER)).status).toBe(200)
    expect(f.begins).toEqual([])
    expect(f.kt.requests.some((r) => r.method === 'DELETE')).toBe(false)
  })

  it('waits until KohakuTerrarium says what a session that is being put together was made of', async () => {
    const f = await fixture()
    const session = f.kt.sessions.get(SESSION)!
    delete session.config_path
    const answered = f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    await new Promise((resolve) => setTimeout(resolve, 400))
    session.config_path = CONFIG_PATH
    expect((await answered).status).toBe(200)
    f.kt.setBusy(true)
    expect((await modelRequest(f.firstRun.relay)).status).toBe(200)
    expect(f.begins).toEqual([CREATURE])
    expect(f.kt.requests.some((r) => r.method === 'DELETE')).toBe(false)
  })

  /** A team is added that asks nothing before it acts, while somebody else adds an agent too. */
  const teamAdded = async (reply: object) => {
    const THEIRS = 'theirs_0badbeef'
    const f = await fixture()
    f.options.confirm = vi.fn(async () => false)
    await ready(f)
    for (const id of [OTHER, THEIRS])
      f.kt.replies.set(`GET /api/sessions/${SESSION}/creatures/${id}/asking`, {
        value: { asks: false, whose: 'start', settings: true }
      })
    f.kt.replies.set(`POST ${ACTIVE}/recipes`, { value: reply })
    f.kt.hooks.set(`POST ${ACTIVE}/recipes`, () => {
      joins(f)
      joins(f, { creature_id: THEIRS, name: 'theirs', model: THEIRS })
    })
    const answer = await send(f, 'POST', `${ACTIVE}/recipes`, { config_path: '@pkg/terrariums/t' })
    const removed = f.kt.requests.filter((r) => r.method === 'DELETE').map((r) => r.path)
    return { status: answer.status, removed }
  }

  it('removes at a no only what KohakuTerrarium says that the team brought', async () => {
    expect(await teamAdded({ creature_ids: [OTHER] })).toEqual({
      status: 403,
      removed: [`${ACTIVE}/creatures/${OTHER}`]
    })
  })

  it.each([
    ['does not say whom it made', {}],
    ['names them in no list', { creature_ids: 'worker_0badcafe' }]
  ])('removes nobody where KohakuTerrarium %s', async (_, reply) => {
    expect(await teamAdded(reply)).toEqual({ status: 200, removed: [] })
  })

  const THIRD = 'helper_0badf00d'
  const HUB = 'hub_0badd00d'
  const LAST = 'last_0badfeed'
  const TEAM = 's3'
  const PART = 's4'
  const MAKE_TEAM = 'POST /api/sessions/active/terrarium'
  const agent = (id: string, name = id) => ({
    creature_id: id,
    name,
    is_processing: false,
    model: id,
    config_ref: `${DRIVE}/another/creature`
  })
  const asksNothing = (f: Fixture, id: string, session = SESSION): void => {
    f.kt.replies.set(`GET /api/sessions/${session}/creatures/${id}/asking`, {
      value: { asks: false, whose: 'start', settings: true }
    })
  }
  const refusing = async (language?: string): Promise<Fixture> => {
    const f = await fixture(language === undefined ? {} : { language })
    f.options.confirm = vi.fn(async () => false)
    await ready(f)
    return f
  }
  /** A new team of these, of which those named ask nothing before they act. */
  const newTeam = async (ids: string[], silent: string[]) => {
    const f = await refusing()
    f.kt.replies.set(MAKE_TEAM, { value: { terrarium_id: TEAM } })
    f.kt.hooks.set(MAKE_TEAM, () => {
      f.kt.sessions.set(TEAM, {
        session_id: TEAM,
        pwd: WORK_DIR,
        config_path: `${DRIVE}/another/team`,
        creatures: ids.map((id) => agent(id))
      })
    })
    for (const id of silent) asksNothing(f, id, TEAM)
    return f
  }
  const createTeam = (f: Fixture) =>
    send(f, 'POST', '/api/sessions/active/terrarium', { config_path: '@pkg/terrariums/t' })
  /** What took an agent or a conversation away. */
  const removals = (f: Fixture) =>
    writes(f)
      .filter((r) => r.method === 'DELETE' || r.path.endsWith('/end'))
      .map((r) => `${r.method} ${r.path}`)
  const members = (f: Fixture, session: string) =>
    f.kt.sessions.get(session)?.creatures.map((item) => item.creature_id)
  const stopOf = (session: string, id: string) => `/api/sessions/${session}/creatures/${id}/stop`
  const STOPPED = { value: { status: 'stopped', waiting: [] } }
  /** Whether the gateway still follows the agent, which it does until it lets go of it. */
  const followed = (f: Fixture, id: string): boolean =>
    [...f.kt.sockets.values()].some((at) => at.includes(`/creatures/${id}/`))
  const letGo = (f: Fixture, id: string) => vi.waitFor(() => expect(followed(f, id)).toBe(false))
  /** A newcomer of this session, which is refused. */
  const addRefused = async (language?: string) => {
    const f = await refusing(language)
    joins(f, { creature_id: THIRD, name: 'helper', model: THIRD })
    f.kt.replies.set(`POST ${ACTIVE}/creatures`, { value: { creature_id: OTHER } })
    f.kt.hooks.set(`POST ${ACTIVE}/creatures`, () => joins(f))
    asksNothing(f, OTHER)
    const add = () =>
      send(f, 'POST', `${ACTIVE}/creatures`, {
        name: 'worker',
        config_path: `${DRIVE}/another/creature`
      })
    return { f, add }
  }

  it('takes away only the newcomer that is refused, and the conversation goes on', async () => {
    const { f, add } = await addRefused()
    expect((await add()).status).toBe(403)
    expect(removals(f)).toEqual([`DELETE ${ACTIVE}/creatures/${OTHER}`])
    expect(members(f, SESSION)).toEqual([CREATURE, THIRD])
    await letGo(f, OTHER)
    // Its work is stopped before it is removed.
    const paths = writes(f).map((r) => r.path)
    const stopped = paths.indexOf(`/api/sessions/${SESSION}/creatures/${OTHER}/interrupt`)
    expect(stopped).toBeGreaterThan(-1)
    expect(stopped).toBeLessThan(paths.indexOf(`${ACTIVE}/creatures/${OTHER}`))
  })

  it('asks about nothing when the newcomer is gone again between being listed and being looked into', async () => {
    const { f, add } = await addRefused()
    // The helper is looked into first, so that nothing else reads the conversation meanwhile.
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: THIRD })
    await vi.waitFor(() =>
      expect([...f.kt.sockets.values()]).toContain(
        `/ws/sessions/${SESSION}/creatures/${THIRD}/chat`
      )
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Not there while the conversation is read after it was made, so it is not looked into yet;
    // listed where the newcomer is looked for, and gone again when it is read once more.
    const session = f.kt.sessions.get(SESSION)!
    const without = (): void => {
      session.creatures = session.creatures.filter((item) => item.creature_id !== OTHER)
    }
    f.kt.hooks.set(`POST ${ACTIVE}/creatures`, () => without())
    let phase = 0
    f.kt.hooks.set('GET /api/sessions/active', () => {
      phase = 1
    })
    f.kt.hooks.set(`GET /api/sessions/active/${SESSION}`, () => {
      if (phase === 1) {
        phase = 2
        joins(f)
      } else without()
    })
    const reply = await add()
    expect(phase).toBe(2)
    expect(reply.status).toBe(200)
    expect(f.options.confirm).not.toHaveBeenCalled()
    expect(removals(f)).toEqual([])
  })
  it('looks again where the newcomer is once the user has answered', async () => {
    const { f, add } = await addRefused()
    f.options.confirm = vi.fn(async () => {
      const session = f.kt.sessions.get(SESSION)!
      const moved = session.creatures.filter((item) => item.creature_id !== CREATURE)
      session.creatures = session.creatures.filter((item) => !moved.includes(item))
      f.kt.sessions.set(PART, { session_id: PART, pwd: '', creatures: moved })
      f.kt.openRows.push({ runtime_id: PART, saved_name: PART, pwd: WORK_DIR })
      return false
    })
    expect((await add()).status).toBe(403)
    expect(removals(f)).toEqual([`DELETE /api/sessions/active/${PART}/creatures/${OTHER}`])
  })

  it('keeps the member of a new team that is not refused', async () => {
    const f = await newTeam([OTHER, THIRD], [OTHER])
    expect((await createTeam(f)).status).toBe(403)
    expect(removals(f)).toEqual([`DELETE /api/sessions/active/${TEAM}/creatures/${OTHER}`])
    expect(members(f, TEAM)).toEqual([THIRD])
  })

  it('asks about those that go on under another id once the team has fallen apart', async () => {
    const f = await newTeam([THIRD, OTHER, HUB, LAST], [HUB])
    f.kt.splits.set(HUB, { to: PART, ids: [OTHER, LAST] })
    asksNothing(f, LAST, PART)
    expect((await createTeam(f)).status).toBe(403)
    expect(removals(f)).toEqual([
      `DELETE /api/sessions/active/${TEAM}/creatures/${HUB}`,
      `DELETE /api/sessions/active/${PART}/creatures/${LAST}`
    ])
    expect(members(f, TEAM)).toEqual([THIRD])
    expect(members(f, PART)).toEqual([OTHER])
    // The one that was asked about before it moved is followed to where it is now.
    expect(f.kt.requests.map((r) => r.path)).toContain(
      `/api/sessions/${PART}/creatures/${OTHER}/model`
    )
    // And the page can open the part that says nothing of where it works.
    expect((await f.request(`/api/sessions/active/${PART}`)).status).toBe(200)
  })

  it('keeps the yes to a member that is moved by taking another one away', async () => {
    const f = await newTeam([OTHER, HUB], [OTHER, HUB])
    f.kt.splits.set(HUB, { to: PART, ids: [OTHER] })
    asksNothing(f, OTHER, PART)
    const confirm = vi.fn(async (request: { name: string }) => request.name === OTHER)
    f.options.confirm = confirm
    expect((await createTeam(f)).status).toBe(403)
    expect(members(f, PART)).toEqual([OTHER])
    const answer = await modelRequest(f.firstRun.relay, true, OTHER)
    await answer.text()
    expect(answer.status).toBe(200)
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('asks about a newcomer also where another session cannot be read', async () => {
    const { f, add } = await addRefused()
    f.kt.sessions.set('s5', { session_id: 's5', pwd: WORK_DIR, creatures: [] })
    f.kt.sessions.delete(SESSION)
    f.kt.sessions.set(SESSION, {
      session_id: SESSION,
      pwd: WORK_DIR,
      config_path: CONFIG_PATH,
      creatures: [agent(CREATURE)]
    })
    f.kt.replies.set('GET /api/sessions/active/s5', { status: 500 })
    expect((await add()).status).toBe(403)
    expect(removals(f)).toEqual([`DELETE ${ACTIVE}/creatures/${OTHER}`])
  })

  it('takes one for still there where its removal waits for a machine', async () => {
    const { f, add } = await addRefused()
    f.kt.replies.set(`DELETE ${ACTIVE}/creatures/${OTHER}`, {
      value: { status: 'removed', waiting: ['elsewhere'] }
    })
    f.kt.replies.set(`POST ${stopOf(SESSION, OTHER)}`, STOPPED)
    const answer = await add()
    expect(JSON.stringify(await answer.json())).toContain('没能删掉它')
    expect(followed(f, OTHER)).toBe(true)
  })

  it.each([
    ['of this project', WORK_DIR, 200],
    ['of another project', `${DRIVE}/another/project`, 404]
  ])('goes by the list of open ones for a part %s', async (_, pwd, status) => {
    const f = await fixture()
    f.kt.sessions.set(PART, { session_id: PART, pwd: '', creatures: [agent(OTHER)] })
    f.kt.openRows.push({ runtime_id: PART, saved_name: PART, pwd })
    expect((await f.request(`/api/sessions/active/${PART}`)).status).toBe(status)
  })

  it.each([
    ['two', [OTHER, THIRD], undefined],
    ['three, of which one is cut off', [HUB, THIRD, OTHER], [OTHER]]
  ])('leaves no empty conversation where all of %s are refused', async (_, ids, cut) => {
    const f = await newTeam(ids, ids)
    if (cut !== undefined) {
      f.kt.splits.set(HUB, { to: PART, ids: cut })
      asksNothing(f, OTHER, PART)
    }
    expect((await createTeam(f)).status).toBe(403)
    expect(f.kt.sessions.has(TEAM)).toBe(false)
    expect(f.kt.sessions.has(PART)).toBe(false)
    expect(f.kt.openRows.filter((row) => [TEAM, PART].includes(String(row.saved_name)))).toEqual([])
  })

  it('keeps the conversation that was there when the newcomer is the last one of it', async () => {
    const { f, add } = await addRefused()
    // The others have left it meanwhile.
    f.kt.hooks.set(`POST ${ACTIVE}/creatures`, () => {
      f.kt.sessions.get(SESSION)!.creatures = [agent(OTHER, 'worker')]
    })
    expect((await add()).status).toBe(403)
    expect(removals(f)).toEqual([`DELETE ${ACTIVE}/creatures/${OTHER}`])
  })

  it.each([
    ['zh', '没有使用智能体 worker，但没能删掉它，已经把它停住了。可以在面板里手动删掉它。'],
    [
      'en',
      'The agent worker was not used, but it could not be removed. It is stopped: you can remove it by hand in this panel.'
    ]
  ])('stops a newcomer that cannot be removed, and says so (%s)', async (language, said) => {
    const { f, add } = await addRefused(language)
    f.kt.replies.set(`DELETE ${ACTIVE}/creatures/${OTHER}`, { status: 500 })
    f.kt.replies.set(`POST ${stopOf(SESSION, OTHER)}`, STOPPED)
    const answer = await add()
    expect(answer.status).toBe(403)
    expect(await answer.json()).toEqual({ detail: said })
    expect(writes(f).map((r) => r.path)).toContain(stopOf(SESSION, OTHER))
    // Still there, so it is not let go of.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(followed(f, OTHER)).toBe(true)
  })

  it.each([
    ['fails', { status: 500 }],
    ['waits for a machine', { value: { waiting: ['elsewhere'] } }]
  ])('says where the stop of one that cannot be removed %s', async (_, stop) => {
    const { f, add } = await addRefused()
    f.kt.replies.set(`DELETE ${ACTIVE}/creatures/${OTHER}`, { status: 500 })
    f.kt.replies.set(`POST ${stopOf(SESSION, OTHER)}`, stop)
    const answer = await add()
    expect(answer.status).toBe(403)
    expect(await answer.json()).toEqual({
      detail: '没能停住智能体 worker，它可能还在干活。你还没有同意用它，请关掉这个对话。'
    })
  })

  it('takes it for removed where KohakuTerrarium no longer has it', async () => {
    const { f, add } = await addRefused()
    f.kt.replies.set(`DELETE ${ACTIVE}/creatures/${OTHER}`, { status: 404 })
    const answer = await add()
    expect(answer.status).toBe(403)
    expect(JSON.stringify(await answer.json())).not.toContain('删掉')
    expect(writes(f).map((r) => r.path)).not.toContain(stopOf(SESSION, OTHER))
    await letGo(f, OTHER)
  })

  it('says of one that cannot be removed also where a later one is', async () => {
    const f = await newTeam([OTHER, THIRD], [OTHER, THIRD])
    f.kt.replies.set(`DELETE /api/sessions/active/${TEAM}/creatures/${OTHER}`, { status: 500 })
    f.kt.replies.set(`POST ${stopOf(TEAM, OTHER)}`, STOPPED)
    const answer = await createTeam(f)
    expect(JSON.stringify(await answer.json())).toContain(`${OTHER}，但没能删掉它`)
    expect(members(f, TEAM)).toEqual([OTHER])
  })

  /** A new agent of someone else, started by itself, which is refused. */
  const createRefused = async () => {
    const f = await refusing()
    const MAKE = 'POST /api/sessions/active/creature'
    const made = {
      session_id: TEAM,
      pwd: WORK_DIR,
      config_path: `${DRIVE}/another/creature`,
      creatures: [agent(OTHER, 'worker')]
    }
    f.kt.replies.set(MAKE, { value: made })
    f.kt.hooks.set(MAKE, () => {
      f.kt.sessions.set(TEAM, structuredClone(made))
    })
    asksNothing(f, OTHER, TEAM)
    const create = () =>
      send(f, 'POST', '/api/sessions/active/creature', { config_path: '@pkg/creatures/x' })
    return { f, create }
  }

  it('leaves nothing of a new agent that is refused, and says how to have it again', async () => {
    const { f, create } = await createRefused()
    const answer = await create()
    expect(answer.status).toBe(403)
    expect(await answer.json()).toEqual({
      detail:
        '没有用智能体 worker：它写文件、运行命令前不会问你（配置文件夹 creature）。想用的话再添加一次，会重新问你。'
    })
    expect(removals(f)).toEqual([`POST /api/sessions/active/${TEAM}/end`])
    expect(f.kt.sessions.has(TEAM)).toBe(false)
  })

  /** A refused new agent, with the name it is saved under. */
  const refusedSaved = async (...rows: { runtime_id: string | null; saved_name: string }[]) => {
    const t = await createRefused()
    const make = 'POST /api/sessions/active/creature'
    const begin = t.f.kt.hooks.get(make)!
    t.f.kt.hooks.set(make, (...args) => {
      begin(...args)
      t.f.kt.openRows.push(...rows.map((row) => ({ ...row, pwd: WORK_DIR })))
    })
    return t
  }
  const deletedSaved = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.kt.requests.filter((r) => r.method === 'DELETE').map((r) => r.path)

  it('takes also the empty record of a refused new agent out of the history', async () => {
    const { f, create } = await refusedSaved({ runtime_id: TEAM, saved_name: 'worker_saved' })
    expect((await create()).status).toBe(403)
    expect(removals(f)).toEqual([
      `POST /api/sessions/active/${TEAM}/end`,
      'DELETE /api/sessions/worker_saved'
    ])
    expect([...f.kt.history]).toEqual([])
  })

  it.each([
    ['no name is told', []],
    [
      'another conversation has the name too',
      [
        { runtime_id: TEAM, saved_name: 'twice' },
        { runtime_id: null, saved_name: 'twice' }
      ]
    ],
    ['the name is none to be put in an address', [{ runtime_id: TEAM, saved_name: '../old' }]]
  ])('leaves the history as it is where %s', async (_, rows) => {
    const { f, create } = await refusedSaved(...rows)
    expect((await create()).status).toBe(403)
    expect(deletedSaved(f)).toEqual([])
  })

  it('keeps the history of one that another was joined to meanwhile', async () => {
    const { f, create } = await refusedSaved({ runtime_id: TEAM, saved_name: 'worker_saved' })
    f.options.confirm = async () => {
      const session = f.kt.sessions.get(TEAM)!
      session.creatures.push({ ...session.creatures[0]!, creature_id: THIRD, name: 'joined' })
      return false
    }
    expect((await create()).status).toBe(403)
    expect(deletedSaved(f)).toEqual([])
  })

  it('deletes nothing that a machine which is away has yet to end', async () => {
    const { f, create } = await refusedSaved({ runtime_id: TEAM, saved_name: 'worker_saved' })
    f.kt.replies.set(`POST /api/sessions/active/${TEAM}/end`, {
      value: { status: 'ended', waiting: ['far'] }
    })
    await create()
    expect(deletedSaved(f)).toEqual([])
  })

  it('says the same where the record could not be deleted', async () => {
    const { f, create } = await refusedSaved({ runtime_id: TEAM, saved_name: 'worker_saved' })
    f.kt.replies.set('DELETE /api/sessions/worker_saved', { status: 500 })
    const answer = await create()
    expect(answer.status).toBe(403)
    expect(JSON.stringify(await answer.json())).toContain('没有用智能体 worker')
  })

  it('deletes no history of one that was cut off an existing conversation', async () => {
    const { f, add } = await addRefused()
    asksNothing(f, OTHER, PART)
    // Taken for alone where it is, as after a removal cut it off what it was added to.
    const begin = f.kt.hooks.get(`POST ${ACTIVE}/creatures`)!
    f.kt.hooks.set(`POST ${ACTIVE}/creatures`, (...args) => {
      begin(...args)
      const home = f.kt.sessions.get(SESSION)!
      const made = home.creatures.filter((item) => item.creature_id === OTHER)
      home.creatures = home.creatures.filter((item) => item.creature_id !== OTHER)
      f.kt.sessions.set(PART, { ...home, session_id: PART, creatures: made })
      f.kt.openRows.push({ runtime_id: PART, saved_name: PART, pwd: WORK_DIR })
    })
    expect((await add()).status).toBe(403)
    expect(removals(f)).toEqual([`POST /api/sessions/active/${PART}/end`])
    expect([...f.kt.history]).toEqual([PART])
  })

  it('says of a newcomer that is taken away how to have it again', async () => {
    const { add } = await addRefused()
    expect(await (await add()).json()).toEqual({
      detail:
        '没有用智能体 worker：它写文件、运行命令前不会问你（配置文件夹 creature）。想用的话再添加一次，会重新问你。'
    })
  })

  it.each([
    ['is stopped', STOPPED, '没有使用智能体 worker，但没能删掉它'],
    ['cannot be stopped either', { status: 500 }, '没能停住智能体 worker']
  ])('says of a new agent that cannot be removed and %s', async (_, stop, said) => {
    const { f, create } = await createRefused()
    f.kt.replies.set(`POST /api/sessions/active/${TEAM}/end`, { status: 500 })
    f.kt.replies.set(`POST ${stopOf(TEAM, OTHER)}`, stop)
    const answer = await create()
    expect(answer.status).toBe(403)
    expect(JSON.stringify(await answer.json())).toContain(said)
  })

  it('stops also one that could not be readied and cannot be removed', async () => {
    const { f, create } = await createRefused()
    f.kt.replies.set(`POST /api/sessions/${TEAM}/creatures/${OTHER}/model`, { status: 500 })
    f.kt.replies.set(`DELETE /api/sessions/active/${TEAM}`, { status: 500 })
    f.kt.replies.set(`POST ${stopOf(TEAM, OTHER)}`, STOPPED)
    const answer = await create()
    expect(JSON.stringify(await answer.json())).toContain('没能删掉它，已经把它停住了')
    expect(writes(f).map((r) => r.path)).toContain(stopOf(TEAM, OTHER))
  })

  it('closes the whole conversation when one of its agents is closed, and ends the work of all', async () => {
    const f = await fixture()
    await ready(f)
    joins(f)
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: OTHER })
    await vi.waitFor(() => expect(f.profiles.set).toHaveBeenCalledWith(OTHER, 8192))
    await vi.waitFor(() =>
      expect(f.kt.wsRequests.some(({ path: at }) => at.includes(OTHER))).toBe(true)
    )
    f.kt.setBusy(true)
    expect((await modelRequest(f.firstRun.relay)).status).toBe(200)
    expect(f.begins).toEqual([CREATURE])
    const closed = await send(f, 'DELETE', `/api/sessions/active/agents/${OTHER}`)
    expect(closed.status).toBe(200)
    expect(await closed.json()).toEqual({ status: 'stopped', waiting: [] })
    expect(f.finished).toEqual([CREATURE])
    for (const id of [CREATURE, OTHER]) await letGo(f, id)
  })

  it('adds other agents and teams with MagicPot’s model, never a second MagicPot agent', async () => {
    const f = await fixture()
    await ready(f)
    f.kt.replies.set(`POST ${ACTIVE}/creatures`, { value: { creature_id: OTHER } })
    f.kt.replies.set(`POST ${ACTIVE}/recipes`, { value: {} })
    for (const [url, body] of [
      [`${ACTIVE}/creatures`, { name: 'a', config_path: 'magicpot' }],
      [`${ACTIVE}/creatures`, { name: 'a', config_path: CONFIG_PATH }],
      [`${ACTIVE}/creatures`, { name: 'a', config_path: `${CONFIG_PATH}/config.yaml` }],
      [`${ACTIVE}/creatures`, { name: 'a', config_path: '../kt/creature' }],
      [`${ACTIVE}/creatures`, { name: 'a', config_path: '\\\\evil\\share\\x' }],
      [`${ACTIVE}/creatures`, { name: 'a', config_yaml: 'base_config: x' }],
      [
        `${ACTIVE}/creatures`,
        { name: 'a', config_path: `${DRIVE}/x`, more: [{ config_yaml: 'y' }] }
      ],
      [`${ACTIVE}/recipes`, { config_path: CONFIG_PATH }],
      [`${ACTIVE}/creatures`, { name: NAME, config_path: `${DRIVE}/another/creature` }]
    ] as const)
      expect((await send(f, 'POST', url, body)).status).toBe(404)
    expect(writes(f)).toEqual([])
    expect(
      (
        await send(f, 'POST', `${ACTIVE}/creatures?wait=false`, {
          name: 'worker',
          config_path: `${DRIVE}/another/creature`,
          on_node: '_host'
        })
      ).status
    ).toBe(200)
    expect(
      (await send(f, 'POST', `${ACTIVE}/recipes`, { config_path: '@pkg/terrariums/t' })).status
    ).toBe(200)
    expect(writes(f).map(({ body }) => body)).toEqual([
      {
        name: 'worker',
        on_node: '_host',
        config_path: `${DRIVE}/another/creature`,
        listen_channels: [],
        send_channels: [],
        llm: 'magicpot/agent'
      },
      { config_path: '@pkg/terrariums/t' }
    ])
  })

  it('wires only what belongs to the project', async () => {
    const f = await fixture()
    await ready(f)
    joins(f)
    f.kt.replies.set('GET /api/sessions/active', {
      value: [{ session_id: SESSION }, { session_id: OTHER_SESSION }]
    })
    f.kt.replies.set(`POST ${TOPOLOGY}/connect`, { value: {} })
    const wiring = `/api/sessions/wiring/${SESSION}/creatures/${CREATURE}/outputs`
    f.kt.replies.set(`POST ${wiring}`, { value: {} })
    for (const [url, body] of [
      [`${TOPOLOGY}/connect`, { sender: NAME, receiver: OTHER_CREATURE }],
      [`/api/sessions/topology/${OTHER_SESSION}/connect`, { sender: NAME, receiver: NAME }],
      [`/api/sessions/topology/${SESSION}/merge/${OTHER_SESSION}`, {}],
      [`/api/sessions/topology/${OTHER_SESSION}/merge/${SESSION}`, {}],
      [wiring, { to: OTHER_CREATURE }],
      [`/api/sessions/topology/${OTHER_SESSION}/channels/c/send`, { content: 'x' }]
    ] as const)
      expect((await send(f, 'POST', url, body)).status).toBe(404)
    expect(writes(f)).toEqual([])
    expect(
      (await send(f, 'POST', `${TOPOLOGY}/connect`, { sender: NAME, receiver: 'worker' })).status
    ).toBe(200)
    expect((await send(f, 'POST', wiring, { to: 'root', x: 1 })).status).toBe(200)
    expect(writes(f).map(({ body }) => body)).toEqual([
      { sender: CREATURE, receiver: OTHER },
      { to: 'root' }
    ])
  })

  it('refuses a name that another agent of the conversation has', async () => {
    const f = await fixture()
    await ready(f)
    joins(f)
    const reply = await send(f, 'POST', `${ACTIVE}/creatures/${CREATURE}/rename`, {
      name: 'worker'
    })
    expect(reply.status).toBe(404)
    expect(await reply.json()).toEqual({
      detail: 'An agent of this conversation already has this name.'
    })
    expect(writes(f)).toEqual([])
  })

  it('stops one agent and leaves the other', async () => {
    const f = await fixture()
    await ready(f)
    joins(f)
    f.kt.setBusy(true)
    expect((await modelRequest(f.firstRun.relay)).status).toBe(200)
    const theirs = `/api/sessions/${SESSION}/creatures/${OTHER}/stop`
    f.kt.replies.set(`POST ${theirs}`, { value: {} })
    expect((await send(f, 'POST', theirs)).status).toBe(200)
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    expect(f.finished).toEqual([])
  })
})

describe('KtPanelGateway Gems', () => {
  const G = '/api/gems'
  const send = (
    f: Awaited<ReturnType<typeof fixture>>,
    method: string,
    url: string,
    body?: unknown
  ) =>
    f.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  const prepared = async (f: Awaited<ReturnType<typeof fixture>>): Promise<void> => {
    const { vol } = await import('memfs')
    for (const folder of [WORK_DIR, `${DRIVE}/another/project`])
      vol.mkdirSync(folder, { recursive: true })
    const own = { id: 'mine', looks_after: [WORK_DIR] }
    const theirs = { id: 'theirs', looks_after: [`${DRIVE}/another/project`] }
    const wide = { id: 'wide', looks_after: [] }
    f.kt.replies.set(`GET ${G}`, { value: [own, theirs, wide] })
    for (const gem of [own, theirs, wide]) f.kt.replies.set(`GET ${G}/${gem.id}`, { value: gem })
    f.kt.replies.set('GET /api/configs/creatures', {
      value: [{ name: 'helper', path: '@pkg/creatures/helper' }]
    })
  }
  const writes = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.kt.requests.filter(({ method }) => method !== 'GET')

  it('shows and changes only those of the project', async () => {
    const f = await fixture()
    await prepared(f)
    expect(await (await f.request(G)).json()).toEqual([{ id: 'mine', looks_after: [WORK_DIR] }])
    for (const id of ['theirs', 'wide'])
      for (const [method, rest] of [
        ['GET', ''],
        ['DELETE', ''],
        ['PATCH', ''],
        ['POST', '/wake'],
        ['GET', '/diary']
      ] as const)
        expect(
          (await send(f, method, `${G}/${id}${rest}`, method === 'PATCH' ? {} : undefined)).status
        ).toBe(404)
    expect(writes(f)).toEqual([])
  })

  it('makes them look after the project, with an agent that is not MagicPot’s', async () => {
    const f = await fixture()
    await prepared(f)
    for (const creature of ['magicpot', CONFIG_PATH, 'creature', '../creature', 'unknown'])
      expect((await send(f, 'POST', G, { name: 'g', creature })).status).toBe(404)
    expect(writes(f)).toEqual([])
    f.kt.replies.set(`POST ${G}`, { value: { id: 'new' } })
    for (const looks_after of [[`${DRIVE}/`], [WORK_DIR, `${DRIVE}/another/project`], ['work']])
      expect(
        (await send(f, 'POST', G, { name: 'g', creature: 'helper', looks_after })).status
      ).not.toBe(200)
    expect(writes(f)).toEqual([])
    const { vol } = await import('memfs')
    vol.mkdirSync(`${WORK_DIR}/part`, { recursive: true })
    const made = await send(f, 'POST', G, {
      name: 'g',
      creature: 'helper',
      looks_after: [`${WORK_DIR}/part`]
    })
    expect(made.status).toBe(200)
    expect(writes(f).map(({ body }) => body)).toEqual([
      {
        name: 'g',
        creature: 'helper',
        model: 'magicpot/agent',
        looks_after: [`${WORK_DIR}/part`]
      }
    ])
  })

  /** What the page of KohakuTerrarium sends when the user picks nothing (`model/draft.js`). */
  const draft = {
    name: 'Opal',
    creature: '',
    model: '',
    look: '',
    purpose: 'Keep an eye on things.',
    looks_after: [] as string[],
    settings: {
      rhythm: 'day',
      slots: [],
      own_ideas: 'branch',
      steady_minutes: 60,
      app_notices: true,
      stickers: true,
      compact_at: 200_000,
      quiet_from: '22:00',
      quiet_to: '08:00'
    },
    page_zone: 'Asia/Shanghai'
  }

  it('makes one as the page sends it by default, looking after the project', async () => {
    const f = await fixture()
    await prepared(f)
    f.kt.replies.set(`POST ${G}`, { value: { id: 'new' } })
    const { looks_after: _unpicked, ...without } = draft
    for (const sent of [draft, { ...draft, looks_after: null }, without])
      expect((await send(f, 'POST', G, sent)).status).toBe(200)
    const expected = { ...draft, model: 'magicpot/agent', looks_after: [WORK_DIR] }
    expect(writes(f).map(({ body }) => body)).toEqual([expected, expected, expected])
  })

  it('does not take the last folder from one that is there', async () => {
    const f = await fixture()
    await prepared(f)
    const reply = await send(f, 'PATCH', `${G}/mine`, { looks_after: [] })
    expect([reply.status, await reply.json()]).toEqual([
      400,
      { detail: 'Choose at least one folder.' }
    ])
    expect(writes(f)).toEqual([])
  })

  it('speaks the language of MagicPot until the page has said its own', async () => {
    const f = await fixture({ language: 'zh-CN' })
    await prepared(f)
    const asked = () => send(f, 'PATCH', `${G}/mine`, { looks_after: [] })
    expect(await (await asked()).json()).toEqual({ detail: '至少选一个文件夹。' })
    await f.post(`${ROOT}/input`, { content: 'HELLO', language: 'en' })
    expect(await (await asked()).json()).toEqual({ detail: 'Choose at least one folder.' })
  })

  it('does not hand the page the codes of chat links', async () => {
    const f = await fixture()
    await prepared(f)
    f.kt.replies.set(`GET ${G}/mine/chat`, { value: { links: [{ code: 'secret' }], on: true } })
    expect(await (await f.request(`${G}/mine/chat`)).json()).toEqual({ links: [], on: true })
  })
})

describe('KtPanelGateway extension packages', () => {
  const send = (
    f: Awaited<ReturnType<typeof fixture>>,
    method: string,
    url: string,
    body?: unknown
  ) =>
    f.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
  const writes = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.kt.requests.filter(({ method }) => method !== 'GET')
  const PLUGINS = `${ROOT}/plugins`

  it('installs only from a web address or the market, and says why an install failed', async () => {
    const f = await fixture()
    f.kt.replies.set('POST /api/registry/install', {
      status: 400,
      value: { detail: `Install failed: no such thing ${'k'.repeat(64)}` }
    })
    const failed = await send(f, 'POST', '/api/registry/install', { url: 'https://x/a.git' })
    expect(failed.status).toBe(400)
    expect(await failed.json()).toEqual({ detail: 'Install failed: no such thing …' })
    for (const url of [`${DRIVE}/x`, 'file:///x', 'git@h:a'])
      expect((await send(f, 'POST', '/api/registry/install', { url })).status).toBe(404)
    expect(writes(f).map(({ body }) => body)).toEqual([{ url: 'https://x/a.git' }])
  })

  it('takes the tokens of this run out of every answer about an install', async () => {
    const f = await fixture()
    Object.assign(f.firstRun, {
      redact: (text: string) => text.split('tok3n').join('[REDACTED]')
    })
    const line = 'KT_SESSION_TOKEN=tok3n'
    const calls = [
      ['/api/registry/install', { url: 'https://x/a.git' }],
      ['/api/catalog/marketplace/install', { spec: '@a' }],
      ['/api/catalog/marketplace/install-file?filename=a.zip', {}],
      ['/api/registry/a/update', {}]
    ] as const
    for (const status of [200, 400])
      for (const [url, body] of calls) {
        f.kt.replies.set(`POST ${url}`, {
          status,
          value: status === 200 ? { notes: [line, 'tok3n'] } : { detail: line }
        })
        const text = await (await send(f, 'POST', url, body)).text()
        expect(text).toContain('[REDACTED]')
        expect(text).not.toContain('tok3n')
      }
  })

  it('runs one install of a picked file at a time in a project', async () => {
    const f = await fixture()
    const gate = deferred<void>()
    const url = '/api/catalog/marketplace/install-file?filename=a.zip'
    f.kt.replies.set(`POST ${url}`, { value: {}, wait: gate.promise })
    const first = send(f, 'POST', url, {})
    await vi.waitFor(() => expect(writes(f)).toHaveLength(1))
    const second = await send(f, 'POST', url, {})
    expect(second.status).toBe(400)
    expect(await second.json()).toEqual({
      detail: 'An install is running. Wait until it has finished.'
    })
    gate.resolve()
    expect((await first).status).toBe(200)
    expect((await send(f, 'POST', url, {})).status).toBe(200)
    expect(writes(f)).toHaveLength(2)
  })

  it('installs nothing where the libraries would reach the Python of KohakuTerrarium', async () => {
    const f = await fixture()
    Object.assign(f.firstRun, { ownLibraries: false })
    f.kt.replies.set('GET /api/registry/extensions', { value: [] })
    f.kt.replies.set('POST /api/registry/uninstall', { value: {} })
    for (const [url, body] of [
      ['/api/registry/install', { url: 'https://x/a.git' }],
      ['/api/catalog/marketplace/install', { spec: '@a' }],
      ['/api/catalog/marketplace/install-file?filename=a.zip', {}],
      ['/api/registry/a/update', {}],
      ['/api/registry/update-all', {}]
    ] as const)
      expect((await send(f, 'POST', url, body)).status).toBe(403)
    expect(writes(f)).toEqual([])
    expect((await f.request('/api/registry/extensions')).status).toBe(200)
    expect((await send(f, 'POST', '/api/registry/uninstall', { name: 'a' })).status).toBe(200)
  })

  it('switches only what a package brought, in a conversation of this project', async () => {
    const f = await fixture()
    f.kt.replies.set('GET /api/registry/extensions', {
      value: [
        { kind: 'plugin', name: 'note' },
        { kind: 'plugin', name: 'permgate' }
      ]
    })
    f.kt.replies.set(`POST ${PLUGINS}/note/toggle`, { value: { enabled: true } })
    expect((await send(f, 'POST', `${PLUGINS}/note/toggle`, { enabled: true })).status).toBe(200)
    for (const name of ['permgate', 'magicpot_gate', 'browser', 'unknown'])
      expect((await send(f, 'POST', `${PLUGINS}/${name}/toggle`, { enabled: false })).status).toBe(
        404
      )
    const theirs = `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/plugins/note/toggle`
    expect((await send(f, 'POST', theirs, { enabled: true })).status).toBe(404)
    expect(writes(f).map(({ path: at }) => at)).toEqual([`${PLUGINS}/note/toggle`])
  })
})

describe('KtPanelGateway a package that would take the place of a plugin of KohakuTerrarium', () => {
  const PACKAGES = 'GET /api/studio/packages'
  const UNINSTALL = 'POST /api/registry/uninstall'
  const listed = (name: string, ...plugins: string[]) => ({
    name,
    path: 'C:\\secret\\packages\\' + name,
    plugins: plugins.map((plugin) => ({ name: plugin, listed: false }))
  })
  const installs = [
    ['/api/registry/install', { url: 'https://x/a.git' }],
    ['/api/catalog/marketplace/install', { spec: '@a' }],
    ['/api/catalog/marketplace/install-file?filename=a.zip', {}]
  ] as const
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const post = (f: Fixture, url: string, body: unknown) =>
    f.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  const written = (f: Fixture) =>
    f.kt.requests.filter(({ method }) => method !== 'GET').map(({ path: at }) => at)
  /** The packages before an install, and those that are there once it has run. */
  const brings = (f: Fixture, url: string, before: unknown[], after: unknown[]) => {
    f.kt.replies.set(PACKAGES, { value: before })
    f.kt.replies.set(`POST ${url}`, { value: { status: 'installed' } })
    f.kt.hooks.set(`POST ${url}`, () => f.kt.replies.set(PACKAGES, { value: after }))
  }

  it.each(installs)('takes back what %s brought', async (url, body) => {
    const f = await fixture()
    brings(f, url, [listed('mine')], [listed('mine'), listed('taker', 'note', 'permgate')])
    f.kt.replies.set(UNINSTALL, { value: {} })
    const reply = await post(f, url, body)
    const text = await reply.text()
    expect(reply.status).toBe(400)
    expect(text).toContain('The package taker (permgate) brings a plugin')
    expect(text).toContain('It was uninstalled again.')
    expect(text).not.toContain('secret')
    expect(written(f)).toEqual([url, '/api/registry/uninstall'])
    expect(f.kt.requests.find(({ path: at }) => at === '/api/registry/uninstall')?.body).toEqual({
      name: 'taker'
    })
  })

  it('says in Chinese what to do where the package could not be taken back', async () => {
    const f = await fixture({ language: 'zh-CN' })
    const [url, body] = installs[0]
    brings(f, url, [], [listed('taker', 'sandbox')])
    f.kt.replies.set(UNINSTALL, { status: 500, value: { detail: 'in use' } })
    const reply = await post(f, url, body)
    expect(reply.status).toBe(400)
    expect(await reply.json()).toEqual({
      detail:
        '扩展包 taker（插件 sandbox） 带有和 KohakuTerrarium 自带插件同名的插件，会顶替自带的那个。没能自动卸掉：请在资源库里卸载 taker。装着它时智能体启动不了。'
    })
  })

  it.each([
    ['a package with names of its own', [], [listed('other', 'cost_tracker')]],
    ['one that was there before', [listed('taker', 'permgate')], [listed('taker', 'permgate')]],
    ['a list that cannot be read', [], [{ name: 'taker' }]]
  ])('leaves %s as it is', async (_what, before, after) => {
    const f = await fixture()
    const [url, body] = installs[0]
    brings(f, url, before, after)
    const reply = await post(f, url, body)
    expect([reply.status, await reply.json()]).toEqual([200, { status: 'installed' }])
    expect(written(f)).toEqual([url])
  })

  it.each([
    ['a new agent', '/api/sessions/active/creature', '/api/sessions/active/creature'],
    ['a saved conversation', '/api/sessions/mine/resume', '/api/sessions/mine/resume']
  ])('tells the page why %s was refused, in its language', async (_what, url, asked) => {
    const f = await fixture({ language: 'zh-CN' })
    f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
      value: { sessions: [{ name: 'mine', pwd: WORK_DIR }], total: 1 }
    })
    f.kt.replies.set(`POST ${asked}`, {
      status: 400,
      value: {
        detail:
          'MagicPot 没有启动这个智能体：原因。 / MagicPot did not start this agent: the reason.'
      }
    })
    const reply = await f.post(url, {})
    expect([reply.status, await reply.json()]).toEqual([
      400,
      { detail: 'MagicPot 没有启动这个智能体：原因。' }
    ])
  })

  const DEFAULTS = '/api/settings/module-defaults'
  const failed = { status: 500, value: 'Internal Server Error' }

  it('says why the module defaults cannot be read where a package is why', async () => {
    const f = await fixture({ language: 'zh-CN' })
    f.kt.replies.set(`GET ${DEFAULTS}`, failed)
    f.kt.replies.set(PACKAGES, { value: [listed('mine'), listed('taker', 'permgate')] })
    const reply = await f.request(DEFAULTS)
    expect([reply.status, await reply.json()]).toEqual([
      400,
      {
        detail:
          '这里现在读不出来：扩展包 taker（插件 permgate） 带有和 KohakuTerrarium 自带插件同名的插件。请在资源库里卸载，再试一次。'
      }
    ])
  })

  it('leaves another failure of the module defaults as it is', async () => {
    const f = await fixture()
    f.kt.replies.set(`GET ${DEFAULTS}`, failed)
    f.kt.replies.set(PACKAGES, { value: [listed('mine', 'cost_tracker')] })
    const reply = await f.request(DEFAULTS)
    expect(reply.status).toBe(500)
    expect(await reply.text()).not.toContain('package')
  })

  it('tells the page one of the two languages of a refusal of KohakuTerrarium', async () => {
    const f = await fixture({ language: 'zh-CN' })
    f.kt.replies.set(`GET ${ROOT}/history`, {
      status: 400,
      value: {
        detail:
          'MagicPot 没有启动这个智能体：原因。 / MagicPot did not start this agent: the reason.'
      }
    })
    const reply = await f.request(`${ROOT}/history`)
    expect(await reply.json()).toEqual({ detail: 'MagicPot 没有启动这个智能体：原因。' })
  })
})

describe('KtPanelGateway the budget page', () => {
  const STATE = '/api/extensions/owner/state'
  const PACKAGES = 'GET /api/studio/packages'
  const asked = { owner: 'plugin:budget', session_id: SESSION, creature_id: CREATURE }
  const limited = { configured: true, axes: { turn: { used: 1, hard: 5 } }, hard_walled: false }
  const unlimited = { configured: false, axes: {}, hard_walled: false }
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const answers = async (state: unknown, packages: unknown = []): Promise<Fixture> => {
    const f = await fixture()
    f.kt.replies.set(PACKAGES, { value: packages })
    f.kt.replies.set(`POST ${STATE}`, { value: { owner: 'plugin:budget', state } })
    return f
  }
  const asks = (f: Fixture) => f.kt.requests.filter(({ path }) => path === STATE)

  it.each([
    ['with limits', limited],
    ['without limits', unlimited]
  ])('reads the state of an agent %s, asking with the id of the agent', async (_what, state) => {
    const f = await answers(state, [{ name: 'other', plugins: [{ name: 'cost_tracker' }] }])
    const reply = await f.post(STATE, { ...asked, creature_id: NAME })
    expect([reply.status, await reply.json()]).toEqual([200, { owner: 'plugin:budget', state }])
    expect(asks(f).map(({ method, body }) => [method, body])).toEqual([['POST', asked]])
  })

  it('hands on what KohakuTerrarium says of an agent that has no limit', async () => {
    const f = await answers(unlimited)
    const detail = { error: 'owner_not_loaded', message: 'plugin:budget is not loaded' }
    f.kt.replies.set(`POST ${STATE}`, { status: 404, value: { detail } })
    const reply = await f.post(STATE, asked)
    expect([reply.status, await reply.json()]).toEqual([404, { detail }])
  })

  it.each([
    ['another project', { ...asked, session_id: OTHER_SESSION, creature_id: OTHER_CREATURE }],
    ['an agent of another conversation', { ...asked, creature_id: OTHER_CREATURE }],
    ['the owner of a package', { ...asked, owner: 'package:budget' }],
    ['another plugin', { ...asked, owner: 'plugin:permgate' }],
    ['a longer name', { ...asked, owner: 'plugin:budget_more' }],
    ['one field more', { ...asked, action: 'reset' }],
    ['no conversation', { owner: 'plugin:budget', creature_id: CREATURE }],
    ['no agent', { owner: 'plugin:budget', session_id: SESSION }],
    ['no object', [asked]]
  ])('asks nothing for %s', async (_what, body) => {
    const f = await answers(limited)
    const reply = await f.post(STATE, body)
    expect(reply.status).toBe(404)
    await reply.text()
    expect(asks(f)).toEqual([])
  })

  it('has no way to call an owner', async () => {
    const f = await answers(limited)
    const reply = await f.post('/api/extensions/owner/call', { ...asked, action: 'more', args: {} })
    expect(reply.status).toBe(404)
    await reply.text()
    expect(f.kt.requests.some(({ path }) => path.startsWith('/api/extensions/'))).toBe(false)
  })

  it.each([
    ['a package has a plugin of that name', [{ name: 'taker', plugins: [{ name: 'budget' }] }]],
    ['it is a hidden one', [{ name: 'taker', plugins: [{ name: 'budget', listed: false }] }]],
    ['the list of packages is no list', { detail: 'broken' }],
    ['the list of packages says too little', [{ plugins: [] }]]
  ])('asks nothing where %s', async (_what, packages) => {
    const f = await answers(limited, packages)
    const reply = await f.post(STATE, asked)
    expect(reply.status).toBe(404)
    await reply.text()
    expect(asks(f)).toEqual([])
  })

  it('asks nothing where the list of packages cannot be had', async () => {
    const f = await answers(limited)
    f.kt.replies.set(PACKAGES, { status: 500, value: [] })
    const reply = await f.post(STATE, asked)
    expect(reply.status).toBe(404)
    await reply.text()
    expect(asks(f)).toEqual([])
  })
})

describe('KtPanelGateway after a canvas call has failed', () => {
  const why = 'the provider answered 500, it may have been submitted'
  const started = async (turn: Partial<KtPanelTurn> = {}) => {
    const f = await fixture()
    Object.assign(f.firstRun, { turnEvents: false })
    f.kt.replies.set(`POST ${ROOT}/input`, { value: { status: 'sent' } })
    f.kt.replies.set(`POST ${ROOT}/regenerate`, { value: { status: 'completed' } })
    f.kt.replies.set(`POST ${ROOT}/messages/0/edit`, { value: { status: 'completed' } })
    let returns!: () => void
    const running = new Promise<void>((resolve) => (returns = resolve))
    f.beginTurn.mockImplementationOnce(async () => ({
      callTool: async () => {
        await running
        return 'done'
      },
      toolStarted: () => undefined,
      finish: () => undefined,
      ...turn
    }))
    const page = pageFor(f.gateway)
    await page.opened
    page.send({ type: 'input', content: 'HELLO', event_id: 'e1' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
    const lock = f.beginTurn.mock.calls[0]![2]
    const call = f.canvasCalls.get(CREATURE)!('canvas.export', {}, new AbortController().signal)
    const interrupts = (): number =>
      f.kt.requests.filter(({ path }) => path === `${ROOT}/interrupt`).length
    return { f, page, lock, call, returns, interrupts }
  }
  /** A frame as KohakuTerrarium writes it, of the agent of these tests. */
  const real = (frame: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
    ...frame,
    source: NAME,
    ...more
  })
  const told = (activity: string, more: Record<string, unknown> = {}) =>
    real(
      activity === 'interrupt'
        ? stopFrame
        : activity === 'task_promoted'
          ? promotedFrame
          : failedCallFrame,
      { activity_type: activity, ...more }
    )

  it('interrupts as soon as KohakuTerrarium tells that the tool ended', async () => {
    const { f, lock, interrupts } = await started()
    lock.failed(new Error(why))
    f.kt.send(told('tool_error', { detail: `ERROR: ${why}`, error: why }))
    await expect.poll(interrupts, { timeout: 400, interval: 20 }).toBe(1)
  })

  it('does not interrupt a call that KohakuTerrarium moved to the background', async () => {
    const { f, lock, interrupts } = await started()
    f.kt.send(told('task_promoted'))
    await new Promise((resolve) => setTimeout(resolve, 200))
    lock.failed(new Error(why))
    await new Promise((resolve) => setTimeout(resolve, 900))
    expect(interrupts()).toBe(0)
    expect(lock.held()).toBe(true)
  })

  const interruptFrameOf = async (
    f: Awaited<ReturnType<typeof started>>['f'],
    page: Awaited<ReturnType<typeof started>>['page']
  ) => {
    f.kt.send(told('interrupt', { stopped_by: 'user', detail: 'Processing interrupted' }))
    const found = () =>
      (page.frames as Array<Record<string, unknown>>).find((frame) =>
        ['interrupt', 'command_error'].includes(String(frame.activity_type))
      )
    await expect.poll(found).toBeDefined()
    return found()
  }

  it('tells the page why the turn was stopped, where MagicPot stopped it', async () => {
    const { f, page, lock, interrupts } = await started()
    lock.failed(Object.assign(new Error(why), { ktFailure: 'denied' }))
    await expect.poll(interrupts).toBe(1)
    expect(await interruptFrameOf(f, page)).toMatchObject({ activity_type: 'command_error' })
  })

  it('leaves the stop of the user as the user made it', async () => {
    const { f, page, lock, interrupts } = await started()
    lock.failed(new Error(why))
    await (await f.post(`${ROOT}/interrupt`, {})).text()
    await expect.poll(interrupts).toBeGreaterThan(0)
    expect(await interruptFrameOf(f, page)).toMatchObject({
      activity_type: 'interrupt',
      stopped_by: 'user'
    })
  })

  const stopLines = (page: Awaited<ReturnType<typeof started>>['page']) =>
    (page.frames as Array<Record<string, unknown>>)
      .map((frame) => String(frame.activity_type))
      .filter((kind) => kind === 'interrupt' || kind === 'command_error')

  it('tells one interruption as its own, and not the next', async () => {
    const { f, page, lock, interrupts } = await started()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    f.kt.send(told('interrupt', { stopped_by: 'user' }))
    f.kt.send(told('interrupt', { stopped_by: 'user' }))
    await expect.poll(() => stopLines(page)).toEqual(['command_error', 'interrupt'])
  })

  it('leaves a stop of the user that comes before KohakuTerrarium tells of its own', async () => {
    const { f, page, lock, interrupts } = await started()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    await (await f.post(`${ROOT}/interrupt`, {})).text()
    f.kt.send(told('interrupt', { stopped_by: 'user' }))
    await expect.poll(() => stopLines(page)).toEqual(['interrupt'])
  })

  it('leaves a stop of the user that comes while the history is still being read', async () => {
    const { f, page, lock, interrupts } = await started()
    const history = `${ROOT}/history`
    let read!: () => void
    const wait = new Promise<void>((resolve) => (read = resolve))
    f.kt.replies.set(`GET ${history}?limit=5`, { value: { events: [] }, wait })
    lock.failed(new Error(why))
    const asked = (): number =>
      f.kt.requests.filter(({ path }) => path === `${history}?limit=5`).length
    await expect.poll(asked).toBe(1)
    // Until MagicPot's own stop is over, which takes some 50 ms here: before that, the user's
    // joins it, and KohakuTerrarium is interrupted once for both.
    await new Promise((resolve) => setTimeout(resolve, 150))
    await (await f.post(`${ROOT}/interrupt`, {})).text()
    read()
    // The user's own, and that of MagicPot after it.
    await expect.poll(interrupts).toBe(2)
    f.kt.send(told('interrupt', { stopped_by: 'user' }))
    await expect.poll(() => stopLines(page)).toEqual(['interrupt'])
  })

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  it('stays locked for a request that arrived before the failure and is read after it', async () => {
    const { f, lock } = await started()
    const body = JSON.stringify({ content: 'AGAIN' })
    let request!: http.ClientRequest
    const answered = new Promise<number | undefined>((resolve, reject) => {
      request = http.request(
        `${f.gateway.endpoint}${ROOT}/input`,
        {
          method: 'POST',
          headers: {
            'x-kt-host-token': f.gateway.token,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body)
          }
        },
        (response) => {
          response.resume()
          response.on('end', () => resolve(response.statusCode))
        }
      )
      request.on('error', reject)
      request.write(body.slice(0, 5))
    })
    await pause(200)
    lock.failed(new Error(why))
    await pause(900)
    request.end(body.slice(5))
    expect(await answered).toBe(200)
    expect(lock.held()).toBe(true)
  })

  it('stays locked for a message of the page that was still being checked at the failure', async () => {
    const { f, page, lock } = await started()
    let checked!: () => void
    const wait = new Promise<void>((resolve) => (checked = resolve))
    f.kt.replies.set(`GET ${ROOT}/plugins`, {
      value: [{ name: 'magicpot_gate', enabled: true }],
      wait
    })
    page.send({ type: 'input', content: 'AGAIN', event_id: 'e2' })
    await pause(200)
    lock.failed(new Error(why))
    await pause(900)
    expect(f.kt.wsMessages.length).toBe(1)
    checked()
    await expect.poll(() => f.kt.wsMessages.length).toBe(2)
    expect(lock.held()).toBe(true)
  })

  it('tells nothing of one conversation in another whose agent has the same name', async () => {
    const { f, lock, interrupts } = await started()
    const other = 'general_0000aaaa'
    f.kt.sessions.set('s3', sessionValue('s3', other))
    f.kt.openRows.push({ session_id: 's3', saved_name: other, pwd: WORK_DIR })
    const path = `/ws/sessions/s3/creatures/${other}/chat`
    const second = pageFor(f.gateway, path)
    await second.opened
    await expect.poll(() => [...f.kt.sockets.values()]).toContain(path)
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    f.kt.send(told('interrupt', { stopped_by: 'user' }), path)
    f.kt.send(real(stoppedCallFrame), path)
    const frames = () => second.frames as Array<Record<string, unknown>>
    await expect.poll(() => frames().some((one) => one.activity_type === 'tool_error')).toBe(true)
    expect(frames().find((one) => one.activity_type === 'interrupt')).toMatchObject({
      stopped_by: 'user'
    })
    expect(frames().find((one) => one.activity_type === 'tool_error')).toEqual(
      real(stoppedCallFrame)
    )
    expect(frames().some((one) => one.activity_type === 'command_error')).toBe(false)
  })

  it('says that a running operation may have been submitted when it loses its watch', async () => {
    const { f, page, interrupts } = await started({ acting: () => true })
    // The first connection to the chat is the one that MagicPot watches with.
    ;[...f.kt.sockets.keys()][0].terminate()
    await expect.poll(interrupts).toBe(1)
    f.kt.send(real(stoppedCallFrame))
    expect(await interruptFrameOf(f, page)).toMatchObject({
      activity_type: 'command_error',
      detail: expect.stringMatching(/监看连接断了.*可能已经提交并扣费/)
    })
    expect(page.frames).toContainEqual(
      expect.objectContaining({
        error: 'MagicPot 停下了这一轮，本项没有完成。',
        detail: 'INTERRUPTED: MagicPot 停下了这一轮，本项没有完成。'
      })
    )
  })

  const callsOf = (page: Awaited<ReturnType<typeof started>>['page']) =>
    (page.frames as Array<Record<string, unknown>>).filter(
      (frame) => frame.job_id === stoppedCallFrame.job_id
    )
  const both = () => [real(stoppedCallFrame), real(stoppedCallFrame, { type: 'tool_error' })]

  it('tells a call that it stopped along, in both frames that KohakuTerrarium sends of it', async () => {
    const { f, page, lock, interrupts } = await started()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    for (const frame of both()) f.kt.send(frame)
    await expect.poll(() => callsOf(page).length).toBe(2)
    for (const frame of callsOf(page)) {
      expect(frame.error).toContain('另一项操作失败')
      expect(frame.detail).toContain('INTERRUPTED: 另一项操作失败')
    }
  })

  it.each([
    ['the user has stopped', true],
    ['its interruption has been told', false]
  ])('leaves a stopped call as it is once %s', async (_what, user) => {
    const { f, page, lock, interrupts } = await started()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    if (user) await (await f.post(`${ROOT}/interrupt`, {})).text()
    else await interruptFrameOf(f, page)
    for (const frame of both()) f.kt.send(frame)
    await expect.poll(() => callsOf(page).length).toBe(2)
    expect(callsOf(page)).toEqual(both())
  })

  it.each([
    ['over the connection of the page', true],
    ['by request', false]
  ])('stays locked when a message from before is sent again %s', async (_how, socket) => {
    const { f, page, lock } = await started()
    const send = async (event_id: string): Promise<void> => {
      const before = f.kt.wsMessages.length + f.kt.requests.length
      if (socket) page.send({ type: 'input', content: 'AGAIN', event_id })
      else await (await f.post(`${ROOT}/input`, { content: 'AGAIN', event_id })).text()
      await expect.poll(() => f.kt.wsMessages.length + f.kt.requests.length).toBeGreaterThan(before)
      await pause(100)
    }
    await send('e2')
    lock.failed(new Error(why))
    await pause(900)
    await send('e2')
    expect(lock.held()).toBe(true)
    await send('e3')
    await expect.poll(lock.held).toBe(false)
  })

  // (2) notes when a message first arrived, and (4) looks at who joins: both once were `arrived`.
  it('looks at who joins and still knows a message that is sent again', async () => {
    const { f, lock } = await started()
    const send = async (): Promise<void> => {
      await (await f.post(`${ROOT}/input`, { content: 'AGAIN', event_id: 'e2' })).text()
    }
    await send()
    lock.failed(new Error(why))
    await vi.waitFor(() => expect(f.kt.graphs.size).toBe(1))
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: 'worker_0badcafe',
      name: 'worker',
      is_processing: false,
      model: 'worker_0badcafe',
      config_ref: `${DRIVE}/another/creature`
    })
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: 'worker_0badcafe' })
    await vi.waitFor(() =>
      expect(f.profiles.set).toHaveBeenCalledWith('worker_0badcafe', expect.any(Number))
    )
    await send()
    expect(lock.held()).toBe(true)
  })

  it('goes on looking for its record when the history cannot be read once', async () => {
    const { f, lock, interrupts } = await started()
    const history = `GET ${ROOT}/history`
    const record = {
      type: 'activity:interrupt',
      stopped_by: 'user',
      event_id: 4,
      ts: 4,
      turn_index: 1,
      branch_id: 1
    }
    f.kt.replies.set(`${history}?limit=5`, { value: { events: [] } })
    f.kt.hooks.set(`POST ${ROOT}/interrupt`, () =>
      f.kt.replies.set(`${history}?limit=50`, { status: 500, value: {} })
    )
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    await pause(350)
    f.kt.replies.set(`${history}?limit=50`, { value: { events: [record] } })
    await pause(600)
    f.kt.replies.set(history, { value: { events: [record] } })
    const reply = (await (await f.request(`${ROOT}/history`)).json()) as {
      events: Array<{ type: string }>
    }
    expect(reply.events.map((event) => event.type)).toEqual(['activity:command_error'])
  })

  it('asks for no more of the history than it needs: before it stops, and after', async () => {
    const { f, lock } = await started()
    const asked = (): string[] =>
      f.kt.requests.map(({ path }) => path).filter((path) => path.startsWith(`${ROOT}/history`))
    f.kt.replies.set(`GET ${ROOT}/history?limit=5`, { value: { events: [] } })
    lock.failed(new Error(why))
    await expect
      .poll(() => asked().slice(0, 2))
      .toEqual([`${ROOT}/history?limit=5`, `${ROOT}/history?limit=50`])
  })

  it('claims no interruption that KohakuTerrarium did not take', async () => {
    const { f, page, lock, interrupts } = await started()
    f.kt.replies.set(`POST ${ROOT}/interrupt`, { status: 500, value: {} })
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBeGreaterThan(0)
    f.kt.send(told('interrupt', { stopped_by: 'user' }))
    await expect.poll(() => stopLines(page)).toEqual(['interrupt'])
  })

  it.each([
    ['one new record', 1, 'activity:command_error'],
    ['two new records', 2, 'activity:interrupt']
  ])('tells the history of %s after a restart of the page', async (_what, count, type) => {
    const { f, lock, interrupts } = await started()
    const record = (event_id: number) => ({
      type: 'activity:interrupt',
      stopped_by: 'user',
      event_id,
      ts: event_id,
      turn_index: 1,
      branch_id: 1
    })
    const history = `GET ${ROOT}/history`
    f.kt.replies.set(`${history}?limit=5`, { value: { events: [record(3)] } })
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    const added = Array.from({ length: count }, (_, index) => record(4 + index))
    const after = { value: { events: [record(3), ...added] } }
    f.kt.replies.set(`${history}?limit=50`, after)
    f.kt.replies.set(history, after)
    await new Promise((resolve) => setTimeout(resolve, 600))
    const reply = (await (await f.request(`${ROOT}/history`)).json()) as {
      events: Array<{ type: string }>
    }
    expect(reply.events.map((event) => event.type)).toEqual([
      'activity:interrupt',
      ...added.map(() => type)
    ])
  })

  /** A page of history with the interruption of this stop, noted or not. */
  const historyOfStop = async (more: { record?: Record<string, unknown> } = {}) => {
    const t = await started()
    const history = `GET ${ROOT}/history`
    const record = { ...stopRecord, event_id: 4, ...more.record }
    const after = { value: { events: [record] } }
    t.f.kt.replies.set(`${history}?limit=5`, { value: { events: [] } })
    t.f.kt.hooks.set(`POST ${ROOT}/interrupt`, () => {
      t.f.kt.replies.set(`${history}?limit=50`, after)
      t.f.kt.replies.set(history, after)
    })
    const read = async (): Promise<Array<Record<string, unknown>>> =>
      ((await (await t.f.request(`${ROOT}/history`)).json()) as { events: [] }).events
    return { ...t, read, record }
  }

  it('gives a page the history only when its interruption is noted', async () => {
    const { lock, interrupts, read } = await historyOfStop()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    expect((await read()).map((event) => event.type)).toEqual(['activity:command_error'])
  })

  it('does not keep a page waiting for a note that does not come', async () => {
    const { f, lock, interrupts, read } = await historyOfStop()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    f.kt.replies.set(`GET ${ROOT}/history?limit=50`, {
      value: {},
      wait: new Promise<void>(() => undefined)
    })
    const asked = Date.now()
    const events = await Promise.race([read(), pause(3000).then(() => 'still waiting' as const)])
    expect(events).not.toBe('still waiting')
    expect((events as Array<{ type: string }>).map((event) => event.type)).toEqual([
      'activity:interrupt'
    ])
    expect(Date.now() - asked).toBeGreaterThan(900)
  })

  it('does not keep a page waiting once the user has stopped', async () => {
    const { f, lock, interrupts, read } = await historyOfStop()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    f.kt.replies.set(`GET ${ROOT}/history?limit=50`, {
      value: {},
      wait: new Promise<void>(() => undefined)
    })
    await (await f.post(`${ROOT}/interrupt`, {})).text()
    const asked = Date.now()
    await read()
    expect(Date.now() - asked).toBeLessThan(700)
  })

  it('does not keep a page waiting for a note of its own once the user has stopped', async () => {
    const { f, lock, interrupts, read } = await historyOfStop()
    // The answer to MagicPot's interruption is held back, so that its note cannot be written yet.
    const held = deferred<void>()
    f.kt.replies.set(`POST ${ROOT}/interrupt`, {
      value: { status: 'interrupted' },
      wait: held.promise
    })
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    // The user stops while that interruption is still on its way.
    const theirs = await f.post(`${ROOT}/interrupt`, {})
    await theirs.text()
    // MagicPot's own stop may still be under way: one stop is made of both, and KohakuTerrarium
    // is asked once. Either way the page is answered at once, while the note is held back.
    expect([1, 2]).toContain(interrupts())
    const asked = Date.now()
    const events = await read()
    expect(Date.now() - asked).toBeLessThan(700)
    // Stopped by the user: no word of MagicPot, and nothing of "may have been submitted".
    expect(events.map((event) => event.type)).toEqual(['activity:interrupt'])
    held.resolve()
  })

  it('numbers the live line and that of the history alike, on every page', async () => {
    const { f, page, lock, interrupts, read, record } = await historyOfStop()
    const second = pageFor(f.gateway)
    await second.opened
    await expect.poll(() => f.kt.sockets.size).toBeGreaterThanOrEqual(3)
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    const live = (await interruptFrameOf(f, page))!
    const other = () =>
      (second.frames as Array<Record<string, unknown>>).find(
        (frame) => frame.activity_type === 'command_error'
      )
    await expect.poll(other).toBeDefined()
    expect(live.answer_id).toMatch(/^magicpot-stop-[0-9a-f-]{36}$/)
    expect(other()!.answer_id).toBe(live.answer_id)
    expect((await read())[0]).toMatchObject({
      answer_id: live.answer_id,
      event_id: record.event_id
    })
  })

  it('gives two stops two numbers', async () => {
    const numbers: unknown[] = []
    for (let turn = 0; turn < 2; turn++) {
      const { f, page, lock, interrupts } = await started()
      lock.failed(new Error(why))
      await expect.poll(interrupts).toBe(1)
      numbers.push((await interruptFrameOf(f, page))!.answer_id)
    }
    expect(new Set(numbers).size).toBe(2)
  })

  it.each([
    ['typed in the page', false],
    ['sent by request', false],
    ['an edited one', false],
    ['asked for again', true],
    ['a command', true]
  ])('after a message %s the lock is %s', async (how, held) => {
    const { f, page, lock, interrupts } = await started()
    lock.failed(new Error(why))
    await expect.poll(interrupts).toBe(1)
    const sent = f.kt.wsMessages.length
    if (how === 'typed in the page') {
      page.send({ type: 'input', content: 'try again', event_id: 'e2' })
      await expect.poll(() => f.kt.wsMessages.length).toBe(sent + 1)
    } else if (how === 'sent by request')
      await (await f.post(`${ROOT}/input`, { content: 'try again' })).text()
    else if (how === 'an edited one')
      await (await f.post(`${ROOT}/messages/0/edit`, { content: 'try this' })).text()
    else if (how === 'asked for again') await (await f.post(`${ROOT}/regenerate`, {})).text()
    else await (await f.post(`${ROOT}/input`, { content: '/status' })).text()
    await expect.poll(() => lock.held(), { timeout: 500 }).toBe(held)
  })
})

describe('KtPanelGateway an agent of someone else that acts without asking', () => {
  const ELSE = `${DRIVE}/another/creature`
  const off = { asks: false, whose: 'start', settings: true }
  const started = async (asking: unknown, yes: boolean) => {
    const f = await fixture({ language: 'zh-CN' })
    const session = sessionValue()
    session.config_path = ELSE
    session.creatures[0]!.config_ref = ELSE
    f.kt.sessions.set(SESSION, session)
    f.kt.replies.set(`GET ${ROOT}/asking`, { value: asking })
    f.kt.replies.set(`POST ${ROOT}/input`, { value: { status: 'sent' } })
    const confirm = vi.fn(async (_question: unknown) => yes)
    f.options.confirm = confirm
    const sent = () => f.kt.requests.filter(({ path }) => path === `${ROOT}/input`).length
    const write = () => f.post(`${ROOT}/input`, { content: 'hello' })
    return { f, confirm, sent, write }
  }

  it('asks before the first message, and sends nothing without a yes', async () => {
    const t = await started(off, false)
    const reply = await t.write()
    expect(reply.status).toBe(403)
    expect(await reply.text()).toContain('不会问你')
    expect(t.sent()).toBe(0)
    expect(t.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: 'unasked-agent',
        why: 'does-not',
        from: '配置文件夹 creature'
      })
    )
  })

  it('sends it with a yes, and does not ask again', async () => {
    const t = await started(off, true)
    expect((await t.write()).status).toBe(200)
    expect((await t.write()).status).toBe(200)
    expect(t.sent()).toBe(2)
    expect(t.confirm).toHaveBeenCalledTimes(1)
  })

  const goOns = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.kt.requests.filter(({ path }) => path.endsWith('/go-on')).map(({ body }) => body)

  it('asks before a go-on, and sends nothing without a yes', async () => {
    const t = await started(off, false)
    t.f.kt.replies.set(`POST ${ROOT}/go-on`, { value: { status: 'completed' } })
    const reply = await t.f.post(`${ROOT}/go-on`, {})
    expect(reply.status).toBe(403)
    expect(await reply.text()).toContain('不会问你')
    expect(goOns(t.f)).toEqual([])
    expect(t.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: 'unasked-agent',
        why: 'does-not',
        from: '配置文件夹 creature'
      })
    )
  })

  it('sends the go-on with a yes, built again as it was allowed, and does not ask again', async () => {
    const t = await started(off, true)
    t.f.kt.replies.set(`POST ${ROOT}/go-on`, { value: { status: 'completed' } })
    expect((await t.f.post(`${ROOT}/go-on`, {})).status).toBe(200)
    expect((await t.f.post(`${ROOT}/go-on`, { more: true })).status).toBe(200)
    expect(t.confirm).toHaveBeenCalledTimes(1)
    expect(goOns(t.f)).toEqual([{}, { more: true }])
  })

  it.each([
    ['one that asks', { asks: true, whose: 'settings', settings: true }],
    ['one that the user let go ahead', { asks: false, whose: 'here', settings: true }],
    ['one where the user said never to ask', { asks: false, whose: 'settings', settings: false }]
  ])('asks nothing of %s', async (_what, asking) => {
    const t = await started(asking, false)
    expect((await t.write()).status).toBe(200)
    expect(t.confirm).not.toHaveBeenCalled()
  })

  it('names the tools that the agent does without asking', async () => {
    const t = await started({ asks: true, whose: 'settings', settings: true }, false)
    t.f.kt.replies.set(`GET ${ROOT}/modules`, {
      value: {
        modules: [{ type: 'plugin', name: 'permgate', options: { allowlist: ['bash'] } }]
      }
    })
    expect((await t.write()).status).toBe(403)
    expect(t.confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ why: 'partly', tools: 'bash' })
    )
  })

  it('gives no model to one that woke by itself, and opens no window', async () => {
    const t = await started(off, true)
    const page = pageFor(t.f.gateway)
    await page.opened
    const reply = await modelRequest(t.f.firstRun.relay)
    expect(reply.status).not.toBe(200)
    await reply.text()
    expect(t.confirm).not.toHaveBeenCalled()
  })

  it('refuses one that stopped asking after it was let through, and says so once', async () => {
    const t = await started({ asks: true, whose: 'settings', settings: true }, false)
    expect((await t.write()).status).toBe(200)
    const page = pageFor(t.f.gateway)
    await page.opened
    t.f.kt.replies.set(`GET ${ROOT}/asking`, { value: off })
    const errors = () => page.frames.filter((frame) => isRecord(frame) && frame.type === 'error')
    for (let i = 0; i < 3; i += 1) {
      const reply = await modelRequest(t.f.firstRun.relay)
      expect(reply.status).not.toBe(200)
      await reply.text()
    }
    await vi.waitFor(() => expect(errors()).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(errors()).toHaveLength(1)
    expect(t.confirm).not.toHaveBeenCalled()
    // Writing to it asks, and what it does by itself after that is said anew.
    expect((await t.write()).status).toBe(403)
    expect(t.confirm).toHaveBeenCalledTimes(1)
    const reply = await modelRequest(t.f.firstRun.relay)
    await reply.text()
    await vi.waitFor(() => expect(errors()).toHaveLength(2))
  })

  it('asks before a command that sets it to work, and not before one that does not', async () => {
    const t = await started(off, false)
    t.f.kt.replies.set(`POST ${ROOT}/command`, { value: { output: 'done' } })
    const commands = () => t.f.kt.requests.filter(({ path }) => path === `${ROOT}/command`).length
    const press = (command: string, args = '') => t.f.post(`${ROOT}/command`, { command, args })
    expect((await press('status')).status).toBe(200)
    expect((await press('triggers')).status).toBe(200)
    expect(t.confirm).not.toHaveBeenCalled()
    const before = commands()
    expect((await press('triggers', 'every 30m go')).status).toBe(403)
    expect((await t.f.post(`${ROOT}/input`, { content: '/triggers every 30m go' })).status).toBe(
      403
    )
    expect(commands()).toBe(before)
    expect(t.sent()).toBe(0)
    expect(t.confirm).toHaveBeenCalledTimes(2)
  })

  it('looks also at a request that is only told by its cache key', async () => {
    const t = await started({ asks: true, whose: 'settings', settings: true }, false)
    expect((await t.write()).status).toBe(200)
    const byKey = () =>
      fetch(`${t.f.firstRun.relay.url}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${RELAY_TOKEN}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'other', prompt_cache_key: CREATURE, messages: [] })
      })
    expect((await byKey()).status).toBe(200)
    t.f.kt.replies.set(`GET ${ROOT}/asking`, { value: off })
    expect((await byKey()).status).toBe(403)
  })

  it("leaves MagicPot's own agent to MagicPot's own gate", async () => {
    const f = await fixture()
    f.kt.replies.set(`POST ${ROOT}/input`, { value: { status: 'sent' } })
    f.kt.replies.set(`GET ${ROOT}/asking`, { value: off })
    const confirm = vi.fn(async () => false)
    f.options.confirm = confirm
    expect((await f.post(`${ROOT}/input`, { content: 'hello' })).status).toBe(200)
    expect(confirm).not.toHaveBeenCalled()
  })
})

describe('KtPanelGateway agents of other programs', () => {
  const PREPARE = '/api/programs/codex/prepare'
  const CODEX = '@kt-biome/creatures/general'
  const NEW = 'helper_00c0dec5'
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const send = (f: Fixture, url: string, body: unknown) =>
    f.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  const models = (f: Fixture, id: string) =>
    f.kt.requests.filter(
      ({ path: at, method }) =>
        method === 'POST' && at === `/api/sessions/${SESSION}/creatures/${id}/model`
    )
  /** KohakuTerrarium prepares Codex, and adds an agent with the model it is asked for. */
  const prepared = async (f: Fixture): Promise<void> => {
    // The user agrees to use the account, as each new agent of it asks.
    f.options.confirm = async () => true
    f.kt.replies.set(`POST ${PREPARE}`, {
      value: {
        creature: CODEX,
        models: [{ id: 'codex/one', name: 'One' }, { id: 'codex/two' }],
        model: 'codex/one'
      }
    })
    f.kt.replies.set(`POST ${ACTIVE}/creatures`, { value: { creature_id: NEW } })
    f.kt.hooks.set(`POST ${ACTIVE}/creatures`, (body) => {
      f.kt.sessions.get(SESSION)!.creatures.push({
        creature_id: NEW,
        name: 'helper',
        is_processing: false,
        model: 'x',
        llm_name: String((body as { llm: string }).llm),
        config_ref: `${DRIVE}/another/creature`
      })
    })
    expect((await send(f, PREPARE, {})).status).toBe(200)
  }
  const add = (f: Fixture, llm: string, config_path = CODEX) =>
    send(f, `${ACTIVE}/creatures`, { name: 'helper', config_path, llm })
  const added = (f: Fixture) =>
    f.kt.requests.filter(({ path: at }) => at === `${ACTIVE}/creatures`).map((r) => r.body)

  it('keeps the model of an agent that was prepared, and asks nothing of its own for it', async () => {
    const f = await fixture()
    await prepared(f)
    expect((await add(f, 'codex/two')).status).toBe(200)
    expect(added(f)).toEqual([expect.objectContaining({ llm: 'codex/two', config_path: CODEX })])
    f.kt.turn(true, NEW)
    expect((await f.post(`/api/sessions/${SESSION}/creatures/${NEW}/interrupt`)).status).toBe(200)
    await vi.waitFor(() =>
      expect(
        f.kt.requests.some(
          ({ path: at }) => at === `/api/sessions/${SESSION}/creatures/${NEW}/interrupt`
        )
      ).toBe(true)
    )
    expect(models(f, NEW)).toEqual([])
    expect(f.begins).toEqual([])
    const switched = await send(f, `/api/sessions/${SESSION}/creatures/${NEW}/model`, {
      model: 'magicpot/Local model'
    })
    expect(switched.status).toBe(400)
    expect(models(f, NEW)).toEqual([])
  })

  it.each([
    ['a model that was not offered', 'codex/three', CODEX],
    ['another creature', 'codex/one', `${DRIVE}/another/creature`],
    ['another program', 'agy/one', CODEX]
  ])('refuses %s, and puts no other model in its place', async (_what, llm, config) => {
    const f = await fixture()
    await prepared(f)
    const reply = await add(f, llm, config)
    expect(reply.status).toBe(400)
    expect(await reply.json()).toEqual({ detail: 'This model is not set up in MagicPot.' })
    expect(added(f)).toEqual([])
  })

  describe('without a yes for the account', () => {
    const AT = `/api/sessions/${SESSION}/creatures/${NEW}`
    const member = (over: Record<string, unknown> = {}) => ({
      creature_id: NEW,
      name: 'helper',
      is_processing: false,
      model: 'x',
      llm_name: 'codex/one',
      config_ref: `${DRIVE}/another/creature`,
      ...over
    })
    /** MagicPot is opened again: it knows the agent as one of Codex, and has no yes for it. */
    const reopened = async (yes: boolean) => {
      // What an earlier test has written down about these ids is not this one's.
      const { vol } = await import('memfs')
      vol.rmSync(`${DRIVE}/trusted/panel-programs.json`, { force: true })
      const before = await fixture()
      await prepared(before)
      expect((await add(before, 'codex/one')).status).toBe(200)
      const f = await fixture({ language: 'zh-CN' })
      f.kt.sessions.get(SESSION)!.creatures.push(member())
      const state = { yes }
      const confirm = vi.fn(async (_question: unknown) => state.yes)
      f.options.confirm = confirm
      f.kt.replies.set(`POST ${AT}/input`, { value: { status: 'sent' } })
      f.kt.replies.set(`POST ${AT}/stop`, { value: { status: 'stopped', waiting: [] } })
      f.kt.replies.set(`POST ${AT}/start`, { value: { status: 'started' } })
      f.kt.replies.set(`POST ${AT}/command`, { value: { output: 'done' } })
      const did = () =>
        f.kt.requests
          .filter(({ method, path: at }) => method === 'POST' && at.startsWith(`${AT}/`))
          .map(({ path: at }) => at.slice(AT.length + 1))
      const write = (content = 'hello') => f.post(`${AT}/input`, { content })
      return { f, confirm, state, did, write }
    }
    const errors = (page: ReturnType<typeof pageFor>) =>
      page.frames.filter((frame) => isRecord(frame) && frame.type === 'error')
    const listed = (f: Fixture) =>
      f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
        value: { sessions: [{ name: 'old', pwd: WORK_DIR }], total: 1 }
      })
    /**
     * Opens a conversation whose saved list does not name the agent of Codex, so that it is found,
     * and asked about, only once the conversation is open.
     */
    const resume = (f: Fixture) => {
      listed(f)
      f.kt.replies.set('POST /api/sessions/old/resume/preflight', {
        value: { legacy: false, ready: true, members: [{ creature_id: CREATURE }], gaps: [] }
      })
      const creatures = [{ creature_id: CREATURE, config_snapshot: { llm_profile: '' } }]
      f.kt.replies.set('GET /api/sessions/old/history', {
        value: { meta: { live_graph_manifest: { creatures } } }
      })
      return f.post('/api/sessions/old/resume', {})
    }

    it('is stopped at a no, kept, and started before what follows a yes', async () => {
      const t = await reopened(false)
      const refused = await t.write()
      expect(refused.status).toBe(403)
      expect(await refused.text()).toContain('已停住')
      expect(t.did()).toEqual(['stop'])
      expect(t.f.kt.requests.some((r) => r.method === 'DELETE')).toBe(false)
      t.state.yes = true
      expect((await t.write()).status).toBe(200)
      expect(t.did()).toEqual(['stop', 'start', 'input'])
      expect((await t.write()).status).toBe(200)
      expect(t.did()).toEqual(['stop', 'start', 'input', 'input'])
    })

    const timed = [{ trigger_type: 'ChannelTrigger' }, { trigger_type: 'TimerTrigger' }]
    const channels = [{ trigger_type: 'ChannelTrigger' }]
    const LATER = '定时任务要关掉这个对话再打开才会恢复'
    type Reopened = Awaited<ReturnType<typeof reopened>>
    /** Said no to while it was open, and yes to afterwards, with these to wake it. */
    const stoppedWith = async (reply: { value?: unknown; status?: number }) => {
      const t = await reopened(false)
      t.f.kt.replies.set(`GET ${AT}/triggers`, reply)
      t.f.kt.replies.set(`POST ${AT}/triggers`, { value: { trigger_id: 't_1' } })
      expect((await t.write()).status).toBe(403)
      t.state.yes = true
      return t
    }
    const addTask = (t: Reopened) => t.f.post(`${AT}/triggers`, { prompt: 'go', every_minutes: 5 })
    /** The member as KohakuTerrarium says that it is. */
    const says = (t: Reopened, running: boolean | undefined) =>
      Object.assign(
        t.f.kt.sessions.get(SESSION)!.creatures.find((item) => item.creature_id === NEW)!,
        { running }
      )

    it.each([
      ['has a scheduled task', { value: timed }],
      ['does not say what wakes it', { status: 500, value: { detail: 'no' } }]
    ])('starts one that %s after a yes, and lets nothing be added', async (_, reply) => {
      const t = await stoppedWith(reply)
      const page = pageFor(t.f.gateway)
      await page.opened
      expect((await t.write()).status).toBe(200)
      expect(t.did()).toEqual(['stop', 'start', 'input'])
      await vi.waitFor(() => expect(JSON.stringify(errors(page))).toContain(LATER))
      // A task added now would be saved over those that the stop took out.
      for (const refused of [
        await addTask(t),
        await t.write('/triggers every 30m go'),
        await t.f.post(`${AT}/command`, { command: 'triggers', args: 'every 30m go' })
      ]) {
        expect(refused.status).toBe(403)
        expect(await refused.text()).toContain(LATER)
      }
      expect(t.did()).toEqual(['stop', 'start', 'input'])
      // Looking at them and writing go on.
      expect((await t.write('/triggers')).status).toBe(200)
      expect((await t.write()).status).toBe(200)
    })

    it.each([
      ['only channels wake', channels],
      ['nothing wakes', []]
    ])('starts one that %s after a yes, with no more to say', async (_, value) => {
      const t = await stoppedWith({ value })
      const page = pageFor(t.f.gateway)
      await page.opened
      expect((await t.write()).status).toBe(200)
      expect(t.did()).toEqual(['stop', 'start', 'input'])
      expect((await addTask(t)).status).toBe(200)
      expect(JSON.stringify(errors(page))).not.toContain(LATER)
      const at = t.f.kt.requests.findIndex((r) => r.path === `${AT}/triggers`)
      expect(at).toBeGreaterThanOrEqual(0)
      expect(at).toBeLessThan(t.f.kt.requests.findIndex((r) => r.path === `${AT}/stop`))
    })

    it('still knows after a restart of MagicPot that the tasks are away', async () => {
      await stoppedWith({ value: timed })
      const f = await fixture({ language: 'zh-CN' })
      f.kt.sessions.get(SESSION)!.creatures.push(member())
      f.options.confirm = vi.fn(async () => true)
      f.kt.replies.set(`POST ${AT}/triggers`, { value: { trigger_id: 't_1' } })
      const refused = await f.post(`${AT}/triggers`, { prompt: 'go', every_minutes: 5 })
      expect(refused.status).toBe(403)
      expect(await refused.text()).toContain(LATER)
    })

    it.each([
      ['loaded and running', { running: true, already: false }, 200],
      ['loaded and still stopped', { running: false, already: false }, 403],
      ['loaded, of which it is not said', { running: undefined, already: false }, 403],
      ['that was open already', { running: true, already: true }, 403]
    ])('says of one %s whether its tasks are back', async (_, now, status) => {
      const t = await stoppedWith({ value: timed })
      says(t, now.running)
      t.f.kt.replies.set('POST /api/sessions/old/resume', {
        value: { session: t.f.kt.sessions.get(SESSION), already_running: now.already }
      })
      expect((await resume(t.f)).status).toBe(200)
      expect((await addTask(t)).status).toBe(status)
    })

    it('starts one that KohakuTerrarium keeps stopped, though nothing here has stopped it', async () => {
      const t = await reopened(true)
      expect((await t.write()).status).toBe(200)
      expect(t.did()).toEqual(['input'])
      says(t, false)
      expect((await t.write()).status).toBe(200)
      expect(t.did()).toEqual(['input', 'start', 'input'])
    })

    it('starts one that is opened stopped as soon as the user says yes', async () => {
      const t = await reopened(true)
      says(t, false)
      expect((await resume(t.f)).status).toBe(200)
      expect(t.did()).toEqual(['start'])
    })

    it.each([
      ['has a scheduled task', { value: timed }],
      ['does not say what wakes it', { status: 500, value: { detail: 'no' } }]
    ])('closes, and stops nobody, at a no to one that %s', async (_, reply) => {
      const t = await reopened(false)
      const second = `${NEW.slice(0, -1)}f`
      t.f.kt.sessions.get(SESSION)!.creatures.push(member({ creature_id: second, name: 'other' }))
      const written = `${DRIVE}/trusted/panel-programs.json`
      const { vol } = await import('memfs')
      const kept = JSON.parse(String(vol.readFileSync(written, 'utf8'))) as Record<
        string,
        { programs: string[] }
      >
      for (const project of Object.values(kept)) project.programs.push(second)
      vol.writeFileSync(written, JSON.stringify(kept))
      const other = `/api/sessions/${SESSION}/creatures/${second}`
      t.f.kt.replies.set(`GET ${other}/triggers`, { value: channels })
      t.f.kt.replies.set(`GET ${AT}/triggers`, reply)
      const answer = await resume(t.f)
      expect(answer.status).toBe(403)
      const said = await answer.text()
      expect(said).toContain('没有打开这个对话')
      expect(said).toContain('helper')
      expect(said).toContain('Codex')
      // Nobody after it is asked about.
      expect(t.confirm).toHaveBeenCalledTimes(1)
      expect(t.confirm.mock.calls[0]![0]).toMatchObject({
        name: 'helper',
        closes: true,
        // Its own, so that an open question that says nothing of closing does not answer it.
        key: expect.stringMatching(/\nclose$/)
      })
      expect(t.f.kt.requests.filter((r) => r.path.endsWith('/stop'))).toEqual([])
      expect(t.f.kt.requests.filter((r) => r.method === 'DELETE').map((r) => r.path)).toEqual([
        `/api/sessions/active/${SESSION}`
      ])
    })

    it('asks about one with scheduled tasks before others, and opens the conversation at a yes', async () => {
      const t = await reopened(true)
      const second = `${NEW.slice(0, -1)}f`
      const creatures = t.f.kt.sessions.get(SESSION)!.creatures
      creatures.splice(1, 0, member({ creature_id: second, name: 'other' }))
      const { vol } = await import('memfs')
      const written = `${DRIVE}/trusted/panel-programs.json`
      const kept = JSON.parse(String(vol.readFileSync(written, 'utf8'))) as Record<
        string,
        { programs: string[] }
      >
      for (const project of Object.values(kept)) project.programs.push(second)
      vol.writeFileSync(written, JSON.stringify(kept))
      t.f.kt.replies.set(`GET ${AT}/triggers`, { value: timed })
      expect((await resume(t.f)).status).toBe(200)
      expect(t.confirm.mock.calls[0]![0]).toMatchObject({ name: 'helper', closes: true })
      expect(t.f.kt.requests.filter((r) => r.path.endsWith('/stop'))).toEqual([])
    })

    it('stops, and does not close, at a no to one without scheduled tasks', async () => {
      const t = await reopened(false)
      expect((await resume(t.f)).status).toBe(200)
      expect(t.confirm.mock.calls[0]![0]).not.toHaveProperty('closes')
      expect(t.did()).toEqual(['stop'])
      expect(t.f.kt.requests.filter((r) => r.method === 'DELETE')).toEqual([])
    })

    describe('before a saved conversation is opened', () => {
      const OPEN = '/api/sessions/old/resume'
      const INDEX = 'GET /api/sessions/old/history'
      const PREFLIGHT = 'POST /api/sessions/old/resume/preflight'
      const NOTED = `${DRIVE}/trusted/panel-programs.json`
      const SECOND = 'second_00c0dec5'
      const THIRD = 'third_00c0dec5'
      /** The list of members as it is saved, with the model each was made with. */
      const savedAs = (...members: [id: string, name: string, llm: string][]) => ({
        value: {
          meta: {
            live_graph_manifest: {
              // The one the conversation began with is saved with it, with a model of MagicPot.
              creatures: [[CREATURE, 'main', ''] as const, ...members].map(
                ([creature_id, name, llm]) => ({
                  creature_id,
                  name,
                  config_ref: `${DRIVE}/another/creature`,
                  config_snapshot: { llm_profile: llm }
                })
              )
            }
          }
        }
      })
      /** What was asked of KohakuTerrarium about the saved conversation itself. */
      const sent = (f: Fixture) =>
        f.kt.requests
          .filter(({ path: at }) => at.startsWith('/api/sessions/old/'))
          .map(({ method, path: at }) => `${method} ${at.slice('/api/sessions/old/'.length)}`)
      const touched = (f: Fixture) =>
        f.kt.requests.filter(
          (r) => r.method === 'DELETE' || /\/(resume|stop|start|end|model|input)$/.test(r.path)
        )
      const saved = async (yes: boolean, llm = 'codex/one') => {
        const t = await reopened(yes)
        listed(t.f)
        t.f.kt.replies.set(INDEX, savedAs([NEW, 'helper', llm]))
        return t
      }
      /** Adds an agent of a program, as one that MagicPot has written down as such. */
      const another = async (f: Fixture, id: string, llm: string) => {
        f.kt.sessions
          .get(SESSION)!
          .creatures.push(member({ creature_id: id, name: id, llm_name: llm }))
        const { vol } = await import('memfs')
        const kept = JSON.parse(String(vol.readFileSync(NOTED, 'utf8'))) as Record<
          string,
          { programs: string[] }
        >
        for (const project of Object.values(kept)) project.programs.push(id)
        vol.writeFileSync(NOTED, JSON.stringify(kept))
      }
      const names = (t: Reopened) =>
        t.confirm.mock.calls.map(([question]) => (question as { program?: string }).program)

      it('asks while nothing is opened, opens it at a yes and does not ask again', async () => {
        const t = await saved(true)
        const answer = deferred<boolean>()
        t.confirm.mockImplementation(() => answer.promise)
        const opened = t.f.post(OPEN, {})
        await vi.waitFor(() => expect(t.confirm).toHaveBeenCalledTimes(1))
        await new Promise((resolve) => setTimeout(resolve, 100))
        // It would work by itself from the moment it is opened.
        expect(sent(t.f)).toEqual(['POST resume/preflight', 'GET history'])
        expect(t.confirm.mock.calls[0]![0]).toMatchObject({
          why: 'program',
          program: 'Codex',
          name: 'helper',
          closes: true,
          key: expect.stringMatching(/\nclose$/)
        })
        answer.resolve(true)
        expect((await opened).status).toBe(200)
        expect((await t.f.post(OPEN, {})).status).toBe(200)
        expect((await t.write()).status).toBe(200)
        expect(t.confirm).toHaveBeenCalledTimes(1)
        expect(t.did()).toEqual(['input'])
      })

      it.each([
        ['has a scheduled task', timed],
        ['has none', []]
      ])('sends no resume at a no to one that %s, and touches nothing', async (_, triggers) => {
        const t = await saved(false)
        t.f.kt.replies.set(`GET ${AT}/triggers`, { value: triggers })
        const { vol } = await import('memfs')
        const noted = String(vol.readFileSync(NOTED, 'utf8'))
        const answer = await t.f.post(OPEN, {})
        expect(answer.status).toBe(403)
        const said = await answer.text()
        for (const part of ['没有打开这个对话', 'helper', 'Codex', '再打开时会重新问你'])
          expect(said).toContain(part)
        expect(sent(t.f)).toEqual(['POST resume/preflight', 'GET history'])
        expect(touched(t.f)).toEqual([])
        expect(String(vol.readFileSync(NOTED, 'utf8'))).toBe(noted)
        expect((await t.f.post(OPEN, {})).status).toBe(403)
        expect(t.confirm).toHaveBeenCalledTimes(2)
      })

      it('asks once for each program', async () => {
        const t = await saved(true)
        await another(t.f, SECOND, 'claude-code/x')
        await another(t.f, THIRD, 'codex/two')
        t.f.kt.replies.set(
          INDEX,
          savedAs(
            [NEW, 'helper', 'codex/one'],
            [SECOND, 'second', 'claude-code/x'],
            [THIRD, 'third', 'codex/two']
          )
        )
        expect((await t.f.post(OPEN, {})).status).toBe(200)
        expect(names(t)).toEqual(['Codex', 'Claude Code'])
      })

      it('does not open it at a no to the second program', async () => {
        const t = await saved(true)
        await another(t.f, SECOND, 'claude-code/x')
        t.f.kt.replies.set(
          INDEX,
          savedAs([NEW, 'helper', 'codex/one'], [SECOND, 'second', 'claude-code/x'])
        )
        t.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
        const answer = await t.f.post(OPEN, {})
        expect(answer.status).toBe(403)
        expect(await answer.text()).toContain('Claude Code')
        expect(touched(t.f)).toEqual([])
      })

      it.each([
        ['the saved list cannot be read', { status: 500, value: { detail: 'no' } }, NEW],
        ['the saved list names no model', savedAs([NEW, 'helper', '']), 'helper']
      ])('still asks where %s, and once only', async (_, index, name) => {
        const t = await saved(true)
        t.f.kt.replies.set(INDEX, index)
        // All that is opened is noted by MagicPot, so it can be judged without the list.
        t.f.kt.replies.set(PREFLIGHT, {
          value: { legacy: false, ready: true, members: [{ creature_id: NEW }], gaps: [] }
        })
        expect((await t.f.post(OPEN, {})).status).toBe(200)
        expect((await t.write()).status).toBe(200)
        expect(t.confirm).toHaveBeenCalledTimes(1)
        expect(t.confirm.mock.calls[0]![0]).toMatchObject({ why: 'unknown', name, closes: true })
      })

      it('does not open it where the saved list cannot be read and a member is not noted', async () => {
        const t = await saved(true)
        t.f.kt.replies.set(INDEX, { status: 500, value: { detail: 'no' } })
        const answer = await t.f.post(OPEN, {})
        expect(answer.status).toBe(403)
        expect(await answer.text()).toContain('没能查清')
        expect(t.confirm).not.toHaveBeenCalled()
        expect(touched(t.f)).toEqual([])
      })

      it('asks again where one it did not know of turns to another program later', async () => {
        const t = await saved(true, '')
        expect((await t.f.post(OPEN, {})).status).toBe(200)
        expect((await t.write()).status).toBe(200)
        expect(t.confirm).toHaveBeenCalledTimes(1)
        const helper = t.f.kt.sessions.get(SESSION)!.creatures.find((c) => c.creature_id === NEW)!
        Object.assign(helper, { llm_name: 'claude-code/one' })
        t.confirm.mockResolvedValue(false)
        expect((await t.write()).status).toBe(403)
        expect(t.confirm.mock.lastCall![0]).toMatchObject({ program: 'Claude Code' })
      })

      it('says that nothing tells what it is at a no to such a one', async () => {
        const t = await saved(false, '')
        const answer = await t.f.post(OPEN, {})
        expect(answer.status).toBe(403)
        const said = await answer.text()
        expect(said).toContain('没有打开这个对话')
        expect(said).toContain('没法确认智能体 helper')
        expect(touched(t.f)).toEqual([])
      })

      it.each([
        ['KohakuTerrarium fails to look', { status: 500, value: { detail: `${DRIVE}/private` } }],
        ['it finds no such conversation', { status: 404, value: { detail: 'no' } }],
        ['it lists no members', { value: { legacy: true, ready: true, members: [], gaps: [] } }]
      ])('does not open it where %s', async (_, reply) => {
        const t = await saved(true)
        t.f.kt.replies.set(PREFLIGHT, reply)
        const answer = await t.f.post(OPEN, {})
        expect(answer.status).toBe(403)
        const said = await answer.text()
        expect(said).toContain('没能查清')
        expect(said).not.toContain('private')
        expect(t.confirm).not.toHaveBeenCalled()
        expect(touched(t.f)).toEqual([])
      })

      it('looks into the parts of a team that the list keeps apart', async () => {
        const t = await saved(false)
        t.f.kt.replies.set(PREFLIGHT, {
          value: {
            legacy: false,
            ready: true,
            members: [{ sid: 'old', on_node: '_host', members: [{ creature_id: NEW }] }],
            gaps: []
          }
        })
        expect((await t.f.post(OPEN, {})).status).toBe(403)
        expect(t.confirm).toHaveBeenCalledTimes(1)
        expect(touched(t.f)).toEqual([])
      })

      it('does not open a team in several files of which a member is not told of', async () => {
        // KohakuTerrarium gives the history of such a team with what one of its files notes.
        const t = await saved(false)
        t.f.kt.replies.set(INDEX, savedAs(['plain_1', 'plain', `magicpot/plain_1`]))
        t.f.kt.replies.set(PREFLIGHT, {
          value: {
            legacy: false,
            ready: true,
            members: [
              { sid: 'old', on_node: '_host', members: [{ creature_id: 'plain_1' }] },
              { sid: 'part', on_node: '_host', members: [{ creature_id: 'far_1' }] }
            ],
            gaps: []
          }
        })
        const reply = await t.f.post(OPEN, {})
        expect(reply.status).toBe(403)
        expect(await reply.text()).toContain('没能查清')
        expect(touched(t.f)).toEqual([])
      })

      it('looks at the same conversations that it is asked to open', async () => {
        const t = await saved(false)
        t.f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
          value: {
            sessions: [
              { name: 'old', pwd: WORK_DIR },
              { name: 'other', pwd: WORK_DIR }
            ],
            total: 2
          }
        })
        t.f.kt.replies.set(INDEX, savedAs(['plain_1', 'plain', `magicpot/plain_1`]))
        t.f.kt.replies.set(
          'GET /api/sessions/other/history',
          savedAs(['far_1', 'far', 'codex/one'])
        )
        t.f.kt.replies.set(PREFLIGHT, {
          value: { legacy: false, ready: true, members: [{ creature_id: 'plain_1' }], gaps: [] }
        })
        const members = [{ sid: 'old' }, { sid: 'other' }]
        expect((await t.f.post(OPEN, { members, on_node: '_host' })).status).toBe(403)
        expect(t.f.kt.requests.find((r) => r.path.endsWith('/preflight'))?.body).toEqual({
          members,
          on_node: '_host'
        })
        expect(t.confirm.mock.calls[0]![0]).toMatchObject({ name: 'far', program: 'Codex' })
      })

      it('does not open it while the file that names such agents cannot be read', async () => {
        const t = await saved(true)
        const { vol } = await import('memfs')
        vol.rmSync(NOTED)
        vol.mkdirSync(NOTED)
        try {
          const answer = await t.f.post(OPEN, {})
          expect(answer.status).toBe(403)
          expect(await answer.text()).toContain('没能查清')
          expect(t.confirm).not.toHaveBeenCalled()
          expect(sent(t.f)).toEqual([])
        } finally {
          vol.rmdirSync(NOTED)
        }
      })

      it('reads the file again where it could not be read when the run began', async () => {
        const t = await saved(false)
        const { vol } = await import('memfs')
        const kept = String(vol.readFileSync(NOTED, 'utf8'))
        vol.rmSync(NOTED)
        vol.mkdirSync(NOTED)
        // It can be read again only once the run has begun.
        t.f.kt.hooks.set('GET /api/sessions/open', () => {
          t.f.kt.hooks.delete('GET /api/sessions/open')
          vol.rmdirSync(NOTED)
          vol.writeFileSync(NOTED, kept)
        })
        expect((await t.f.post(OPEN, {})).status).toBe(403)
        expect(t.confirm.mock.calls[0]![0]).toMatchObject({ name: 'helper', closes: true })
        expect(touched(t.f)).toEqual([])
      })

      it('leaves one that runs already to what asks once it is open', async () => {
        const t = await saved(false)
        t.f.kt.openRows.push({
          runtime_id: SESSION,
          saved_name: 'old',
          pwd: WORK_DIR,
          status: 'running'
        } as never)
        t.f.kt.replies.set('POST /api/sessions/old/resume', {
          value: { session: t.f.kt.sessions.get(SESSION), already_running: true }
        })
        expect((await t.f.post(OPEN, {})).status).toBe(200)
        expect(sent(t.f)).toEqual(['POST resume/preflight', 'GET history', 'POST resume'])
        expect(t.confirm).toHaveBeenCalledTimes(1)
        expect(t.confirm.mock.calls[0]![0]).not.toHaveProperty('closes')
      })

      it('asks about what is not loaded yet of a conversation that runs in part', async () => {
        const t = await saved(false)
        const running = { runtime_id: SESSION, saved_name: 'old', pwd: WORK_DIR, status: 'running' }
        t.f.kt.openRows.push(running as never)
        const far: [string, string, string] = ['far_1', 'far', 'claude-code/one']
        t.f.kt.replies.set(INDEX, savedAs([NEW, 'helper', 'codex/one'], far))
        const members = [{ creature_id: NEW }, { creature_id: 'far_1' }]
        t.f.kt.replies.set(PREFLIGHT, {
          value: { legacy: false, ready: true, members, gaps: [] }
        })
        expect((await t.f.post(OPEN, {})).status).toBe(403)
        expect(t.confirm).toHaveBeenCalledTimes(1)
        expect(t.confirm.mock.calls[0]![0]).toMatchObject({ name: 'far', closes: true })
        expect(touched(t.f)).toEqual([])
      })

      it('still searches what was said in it, without asking or opening it', async () => {
        const t = await saved(false)
        t.f.kt.replies.set('GET /api/sessions/old/search?q=hello&mode=fts', {
          value: { results: [] }
        })
        expect((await t.f.request('/api/sessions/old/search?q=hello')).status).toBe(200)
        expect(t.confirm).not.toHaveBeenCalled()
        expect(sent(t.f).map((line) => line.split('?')[0])).toEqual(['GET search'])
      })

      it('asks of one that MagicPot did not note, where its model is of a program', async () => {
        const t = await saved(false)
        const { vol } = await import('memfs')
        vol.rmSync(NOTED, { force: true })
        const f = await fixture({ language: 'zh-CN' })
        f.options.confirm = t.confirm
        listed(f)
        f.kt.replies.set(INDEX, savedAs([NEW, 'helper', 'codex/one']))
        expect((await f.post(OPEN, {})).status).toBe(403)
        expect(t.confirm.mock.calls[0]![0]).toMatchObject({ program: 'Codex', closes: true })
        expect(touched(f)).toEqual([])
      })

      it('does not ask of one with a model of MagicPot, though an id like it is noted', async () => {
        const t = await saved(false, `magicpot/${NEW}`)
        t.f.kt.sessions.get(SESSION)!.creatures.pop()
        expect((await t.f.post(OPEN, {})).status).toBe(200)
        expect(t.confirm).not.toHaveBeenCalled()
      })

      it('opens without a question where the project has no agent of a program', async () => {
        const { vol } = await import('memfs')
        vol.rmSync(NOTED, { force: true })
        const f = await fixture({ language: 'zh-CN' })
        f.options.confirm = vi.fn(async () => false)
        listed(f)
        // Also where KohakuTerrarium cannot look into it first.
        f.kt.replies.set(PREFLIGHT, { status: 500, value: { detail: 'no' } })
        expect((await f.post(OPEN, {})).status).toBe(200)
        expect(f.options.confirm).not.toHaveBeenCalled()
        expect(sent(f)).toEqual(['POST resume/preflight', 'GET history', 'POST resume'])
      })
    })

    it('holds the agent where the conversation could not be closed', async () => {
      const t = await reopened(false)
      t.f.kt.replies.set(`GET ${AT}/triggers`, { value: timed })
      t.f.kt.replies.set(`DELETE /api/sessions/active/${SESSION}`, {
        status: 500,
        value: { detail: 'no' }
      })
      const second = `${NEW.slice(0, -1)}f`
      t.f.kt.sessions.get(SESSION)!.creatures.push(member({ creature_id: second, name: 'other' }))
      const { vol } = await import('memfs')
      const written = `${DRIVE}/trusted/panel-programs.json`
      const kept = JSON.parse(String(vol.readFileSync(written, 'utf8'))) as Record<
        string,
        { programs: string[] }
      >
      for (const project of Object.values(kept)) project.programs.push(second)
      vol.writeFileSync(written, JSON.stringify(kept))
      const other = `/api/sessions/${SESSION}/creatures/${second}`
      t.f.kt.replies.set(`POST ${other}/stop`, { value: { status: 'stopped', waiting: [] } })
      const answer = await resume(t.f)
      expect(answer.status).toBe(403)
      expect(await answer.text()).toContain('没能关上')
      expect(t.f.kt.requests.filter((r) => r.path.endsWith('/stop')).map((r) => r.path)).toEqual([
        `${AT}/stop`,
        `${other}/stop`
      ])
    })

    it('does not rename a channel while the tasks of an agent are away', async () => {
      const t = await stoppedWith({ value: timed })
      const rename = () =>
        send(t.f, `/api/sessions/topology/${SESSION}/channels/room/rename`, { name: 'hall' })
      const answer = await rename()
      expect(answer.status).toBe(403)
      expect(await answer.text()).toContain(LATER)
      expect(t.f.kt.requests.filter((r) => r.path.endsWith('/rename'))).toEqual([])
    })

    it('renames a channel where no tasks are away', async () => {
      const t = await stoppedWith({ value: channels })
      const answer = await send(t.f, `/api/sessions/topology/${SESSION}/channels/room/rename`, {
        name: 'hall'
      })
      expect(answer.status).not.toBe(403)
      expect(t.f.kt.requests.filter((r) => r.path.endsWith('/rename'))).toHaveLength(1)
    })

    const READS = {
      asking: `GET ${AT}/asking`,
      modules: `GET ${AT}/modules`,
      usual: 'GET /api/settings/module-defaults',
      session: `GET ${ACTIVE}`
    }
    const BROKEN = { status: 500, value: { detail: 'no' } }
    /** The first `times` answers of this read are `reply`, and what follows is as it was. */
    const failing = (t: Reopened, key: string, reply: object, times: number) => {
      const before = t.f.kt.replies.get(key)
      let asked = 0
      t.f.kt.hooks.set(key, () => {
        asked += 1
        if (asked <= times) t.f.kt.replies.set(key, reply)
        else if (before === undefined) t.f.kt.replies.delete(key)
        else t.f.kt.replies.set(key, before)
      })
      return () => asked
    }
    const lost = (t: Reopened) => t.f.kt.replies.set(READS.session, BROKEN)
    const asked = (t: Reopened) => t.confirm.mock.lastCall?.[0]

    it.each([
      ['cannot be read', (t: Reopened) => lost(t)],
      ['does not list it', (t: Reopened) => void t.f.kt.sessions.get(SESSION)!.creatures.pop()],
      ['says no model of it', (t: Reopened) => void (says(t, true).llm_name = '')]
    ])('still asks for the account where the conversation %s', async (_, change) => {
      const t = await reopened(false)
      expect((await t.write()).status).toBe(403)
      change(t)
      expect((await t.write()).status).toBe(403)
      expect(asked(t)).toMatchObject({ why: 'program', program: 'Codex' })
      expect(t.did()).not.toContain('input')
      expect(t.did()).not.toContain('start')
    })

    it('knows the account of one that was only readied, where it cannot be read later', async () => {
      const t = await reopened(false)
      expect((await t.f.post(`${AT}/command`, { command: 'status' })).status).toBeLessThan(500)
      expect(t.confirm).not.toHaveBeenCalled()
      lost(t)
      expect((await t.write()).status).toBe(403)
      expect(asked(t)).toMatchObject({ why: 'program', program: 'Codex' })
    })

    it('never takes one whose account nothing has told for an agent that asks', async () => {
      const t = await reopened(false)
      says(t, true).llm_name = ''
      expect((await t.write()).status).toBe(403)
      expect(asked(t)).toMatchObject({ why: 'unknown' })
      expect(t.did()).toEqual(['stop'])
    })

    it('judges by the model that was read, and then forgets the account', async () => {
      const t = await reopened(false)
      expect((await t.write()).status).toBe(403)
      t.state.yes = false
      says(t, true).llm_name = 'magicpot/Local model'
      t.confirm.mockClear()
      expect((await t.write()).status).toBe(200)
      expect(t.confirm).not.toHaveBeenCalled()
      lost(t)
      expect((await t.write()).status).toBe(403)
      expect(asked(t)).toMatchObject({ why: 'unknown' })
    })

    it('stops one that wakes by itself while the conversation cannot be read', async () => {
      const t = await reopened(false)
      expect((await t.f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
      await vi.waitFor(() => expect(t.f.kt.graphs.size).toBe(1))
      expect((await t.write()).status).toBe(403)
      for (const wake of [
        () => t.f.kt.turn(true, NEW),
        () => t.f.kt.tell({ type: 'creature_started', graph_id: SESSION, creature_id: NEW })
      ]) {
        const stops = t.did().filter((what) => what === 'stop').length
        lost(t)
        wake()
        await vi.waitFor(() =>
          expect(t.did().filter((what) => what === 'stop').length).toBeGreaterThan(stops)
        )
      }
      expect(t.confirm).toHaveBeenCalledTimes(1)
    })

    it('keeps the account of the latest listing, whatever it was read for', async () => {
      const t = await reopened(true)
      expect((await t.write()).status).toBe(200)
      t.state.yes = false
      says(t, true).llm_name = 'claude-code/one'
      // Reads the conversation, and asks nothing.
      await send(t.f, `/api/sessions/topology/${SESSION}/channels/room/rename`, { name: 'hall' })
      lost(t)
      expect((await t.write()).status).toBe(403)
      expect(asked(t)).toMatchObject({ why: 'program', program: 'Claude Code' })
    })

    it('takes no yes to another doubt for one to an account that nothing tells', async () => {
      const t = await reopened(true)
      says(t, true).llm_name = 'magicpot/Local model'
      t.f.kt.replies.set(`GET ${AT}/asking`, BROKEN)
      expect((await t.write()).status).toBe(200)
      expect(asked(t)).toMatchObject({ why: 'unknown' })
      t.state.yes = false
      says(t, true).llm_name = ''
      lost(t)
      expect((await t.write()).status).toBe(403)
      expect(t.confirm).toHaveBeenCalledTimes(2)
    })

    it('writes a note that could not be written with the next stop', async () => {
      const t = await reopened(false)
      t.f.kt.replies.set(`GET ${AT}/triggers`, { value: timed })
      expect((await t.f.post(`${AT}/command`, { command: 'status' })).status).toBeLessThan(500)
      const { vol } = await import('memfs')
      const file = `${DRIVE}/trusted/panel-programs.json`
      const kept = String(vol.readFileSync(file, 'utf8'))
      vol.rmSync(file)
      vol.mkdirSync(file)
      expect((await t.write()).status).toBe(403)
      vol.rmdirSync(file)
      vol.writeFileSync(file, kept)
      expect((await t.write()).status).toBe(403)
      expect(String(vol.readFileSync(file, 'utf8'))).toContain('tasksAway')
    })

    it('reads the note file again, once it can be, before a task is added', async () => {
      const t = await reopened(false)
      const { vol } = await import('memfs')
      const file = `${DRIVE}/trusted/panel-programs.json`
      const kept = String(vol.readFileSync(file, 'utf8'))
      vol.rmSync(file)
      vol.mkdirSync(file)
      t.f.kt.replies.set(`POST ${AT}/triggers`, { value: { trigger_id: 't_1' } })
      const add = () => t.f.post(`${AT}/triggers`, { prompt: 'go', every_minutes: 5 })
      expect((await add()).status).toBe(403)
      vol.rmdirSync(file)
      vol.writeFileSync(file, kept)
      expect((await add()).status).toBe(200)
    })

    it('reads the note file again before it asks whose account an agent is on', async () => {
      const t = await reopened(false)
      const { vol } = await import('memfs')
      const file = `${DRIVE}/trusted/panel-programs.json`
      const kept = String(vol.readFileSync(file, 'utf8'))
      vol.rmSync(file)
      vol.mkdirSync(file)
      // Loaded while it cannot be read.
      expect((await t.f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
      vol.rmdirSync(file)
      vol.writeFileSync(file, kept)
      expect((await t.write()).status).toBe(403)
      expect(asked(t)).toMatchObject({ why: 'program', program: 'Codex' })
      const model = `/api/sessions/${SESSION}/creatures/${NEW}/model`
      expect(t.f.kt.requests.filter((r) => r.path === model)).toEqual([])
    })

    /** An agent whose model is read, and that asks before it acts. */
    const ordinary = async () => {
      const t = await reopened(false)
      says(t, true).llm_name = 'magicpot/Local model'
      expect((await t.write()).status).toBe(200)
      expect(t.confirm).not.toHaveBeenCalled()
      return t
    }

    it.each(Object.entries(READS))('reads %s once more after a failure', async (_, key) => {
      for (const reply of [BROKEN, { drop: true }]) {
        const t = await ordinary()
        const times = failing(t, key, reply, 1)
        expect((await t.write()).status).toBe(200)
        expect(times()).toBeGreaterThan(1)
        expect(t.confirm).not.toHaveBeenCalled()
      }
    })

    it.each([401, 403])('does not ask KohakuTerrarium again after a %s', async (status) => {
      const t = await ordinary()
      const times = failing(t, READS.asking, { status, value: { detail: 'no' } }, 9)
      expect((await t.write()).status).toBe(403)
      expect(times()).toBe(1)
      expect(asked(t)).toMatchObject({ why: 'unknown' })
    })

    it('reads no scheduled tasks before the resume is answered, whatever is heard', async () => {
      const t = await reopened(false)
      expect((await t.f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
      await vi.waitFor(() => expect(t.f.kt.graphs.size).toBe(1))
      // KohakuTerrarium answers with no task while it is still loading them.
      t.f.kt.replies.set(`GET ${AT}/triggers`, { value: [] })
      const loaded = deferred<void>()
      t.f.kt.replies.set('POST /api/sessions/old/resume', {
        value: { session: t.f.kt.sessions.get(SESSION) },
        wait: loaded.promise
      })
      const resumed = resume(t.f)
      await vi.waitFor(() =>
        expect(t.f.kt.requests.some((r) => r.path === '/api/sessions/old/resume')).toBe(true)
      )
      t.f.kt.tell({ type: 'creature_started', graph_id: SESSION, creature_id: NEW })
      t.f.kt.turn(true, NEW)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(t.f.kt.requests.filter((r) => r.path === `${AT}/triggers`)).toEqual([])
      expect(t.did()).toEqual([])
      t.f.kt.replies.set(`GET ${AT}/triggers`, { value: timed })
      loaded.resolve()
      expect((await resumed).status).toBe(403)
      expect(t.did()).not.toContain('stop')
    })

    it('asks about the members that the resume names where the conversation cannot be read', async () => {
      const t = await reopened(false)
      t.f.kt.hooks.set('POST /api/sessions/old/resume', () => {
        failing(t, READS.session, BROKEN, 2)
      })
      t.f.kt.replies.set('POST /api/sessions/old/resume', {
        value: { session: t.f.kt.sessions.get(SESSION) }
      })
      expect((await resume(t.f)).status).toBe(200)
      expect(t.confirm).toHaveBeenCalledTimes(1)
      expect(t.did()).toEqual(['stop'])
    })

    it('does not rename a channel where it cannot be told who is in the conversation', async () => {
      const t = await reopened(false)
      expect((await t.write()).status).toBe(403)
      t.f.kt.replies.set(READS.session, { value: { session_id: SESSION, pwd: WORK_DIR } })
      const answer = await send(t.f, `/api/sessions/topology/${SESSION}/channels/room/rename`, {
        name: 'hall'
      })
      expect(answer.status).toBe(404)
      expect(t.f.kt.requests.filter((r) => r.path.endsWith('/rename'))).toEqual([])
    })

    it('adds no scheduled task where the file that keeps track of them cannot be read', async () => {
      const t = await reopened(false)
      const { vol } = await import('memfs')
      vol.rmSync(`${DRIVE}/trusted/panel-programs.json`, { force: true })
      vol.mkdirSync(`${DRIVE}/trusted/panel-programs.json`, { recursive: true })
      try {
        t.f.kt.replies.set(`POST ${AT}/triggers`, { value: { trigger_id: 't_1' } })
        const answer = await t.f.post(`${AT}/triggers`, { prompt: 'go', every_minutes: 5 })
        expect(answer.status).toBe(403)
        expect(await answer.text()).toContain('读不了')
        expect(
          t.f.kt.requests.filter((r) => r.method === 'POST' && r.path === `${AT}/triggers`)
        ).toEqual([])
      } finally {
        vol.rmdirSync(`${DRIVE}/trusted/panel-programs.json`)
      }
    })

    it('asks before the start button, and does not start it at a no', async () => {
      const t = await reopened(false)
      expect((await t.f.post(`${AT}/start`)).status).toBe(403)
      expect(t.did()).toEqual(['stop'])
      expect(t.confirm).toHaveBeenCalledTimes(1)
      t.state.yes = true
      expect((await t.f.post(`${AT}/start`)).status).toBe(200)
      expect(t.did()).toEqual(['stop', 'start'])
    })

    it('asks before a typed /start and before the same as a button', async () => {
      const t = await reopened(false)
      const typed = await t.write('/start')
      expect(typed.status).toBe(403)
      expect((await t.f.post(`${AT}/command`, { command: 'start' })).status).toBe(403)
      expect(t.did()).toEqual(['stop', 'stop'])
      expect(t.confirm).toHaveBeenCalledTimes(2)
    })

    it('says that it could not be stopped where KohakuTerrarium does not stop it', async () => {
      const t = await reopened(false)
      t.f.kt.replies.set(`POST ${AT}/stop`, { status: 500, value: { detail: `${DRIVE}/private` } })
      expect(await (await t.write()).text()).toContain('没能停住')
      t.f.kt.replies.set(`POST ${AT}/stop`, { value: { waiting: ['elsewhere'] } })
      expect(await (await t.write()).text()).toContain('没能停住')
      // Nor one that does not say whether anything waits.
      t.f.kt.replies.set(`POST ${AT}/stop`, { value: { status: 'stopped' } })
      expect(await (await t.write()).text()).toContain('没能停住')
    })

    it('is stopped again when it is started from elsewhere, without a window', async () => {
      const t = await reopened(false)
      expect((await t.f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
      await vi.waitFor(() => expect(t.f.kt.graphs.size).toBe(1))
      const page = pageFor(t.f.gateway)
      await page.opened
      t.f.kt.tell({ type: 'creature_started', graph_id: SESSION, creature_id: NEW })
      await vi.waitFor(() => expect(t.did()).toContain('stop'))
      await vi.waitFor(() => expect(errors(page)).toHaveLength(1))
      const stops = t.did().length
      t.f.kt.turn(true, NEW)
      await vi.waitFor(() => expect(t.did().length).toBeGreaterThan(stops))
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(errors(page)).toHaveLength(1)
      expect(t.confirm).not.toHaveBeenCalled()
    })

    it('asks about the others of a resumed team where the first cannot be readied', async () => {
      const t = await reopened(false)
      const model = `POST /api/sessions/${SESSION}/creatures/${CREATURE}/model`
      t.f.kt.replies.set(model, { status: 500, value: { detail: 'no' } })
      expect((await resume(t.f)).status).not.toBe(200)
      expect(t.confirm).toHaveBeenCalledTimes(1)
      expect(t.did()).toEqual(['stop'])
    })

    it('starts it only after a stop that was on its way', async () => {
      const t = await reopened(false)
      // Prepared, and stopped once.
      expect((await t.write()).status).toBe(403)
      expect((await t.f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
      await vi.waitFor(() => expect(t.f.kt.graphs.size).toBe(1))
      const release = deferred<void>()
      t.f.kt.replies.set(`POST ${AT}/stop`, {
        value: { status: 'stopped', waiting: [] },
        wait: release.promise
      })
      t.f.kt.tell({ type: 'creature_started', graph_id: SESSION, creature_id: NEW })
      await vi.waitFor(() => expect(t.did()).toEqual(['stop', 'stop']))
      t.state.yes = true
      const sent = t.write()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(t.did()).toEqual(['stop', 'stop'])
      release.resolve()
      expect((await sent).status).toBe(200)
      expect(t.did()).toEqual(['stop', 'stop', 'start', 'input'])
    })

    it('stops one whose turn begins while it is being readied', async () => {
      const t = await reopened(false)
      expect((await t.f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
      await vi.waitFor(() => expect(t.f.kt.graphs.size).toBe(1))
      // While an agent is being added, one that is readied waits: the page has named it already.
      // This one appears only then, or adding would ready it first.
      const creatures = t.f.kt.sessions.get(SESSION)!.creatures
      const helper = creatures.pop()!
      const release = deferred<void>()
      t.f.kt.replies.set(`POST ${ACTIVE}/creatures`, {
        value: { creature_id: 'extra_00c0dec5' },
        wait: release.promise
      })
      const adding = send(t.f, `${ACTIVE}/creatures`, {
        name: 'extra',
        config_path: `${DRIVE}/another/creature`
      })
      await vi.waitFor(() =>
        expect(t.f.kt.requests.some(({ path: at }) => at === `${ACTIVE}/creatures`)).toBe(true)
      )
      creatures.push(helper)
      const command = t.f.post(`${AT}/command`, { command: 'status' })
      await new Promise((resolve) => setTimeout(resolve, 100))
      t.f.kt.turn(true, NEW)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(t.did()).toEqual([])
      release.resolve()
      await (await command).text()
      await (await adding).text()
      await vi.waitFor(() => expect(t.did()).toContain('stop'))
      expect(t.confirm).not.toHaveBeenCalled()
    })

    it('asks about every member of a resumed team, and tells the page once it is there', async () => {
      const t = await reopened(false)
      t.f.kt.sessions
        .get(SESSION)!
        .creatures.push(
          member({ creature_id: 'second_00c0dec5', name: 'second', llm_name: 'magicpot/x' })
        )
      t.f.kt.replies.set(`GET /api/sessions/${SESSION}/creatures/second_00c0dec5/asking`, {
        value: { asks: false, whose: 'start', settings: true }
      })
      expect((await resume(t.f)).status).toBe(200)
      expect(t.confirm.mock.calls.map(([question]) => (question as { name: string }).name)).toEqual(
        ['helper', 'second']
      )
      expect(t.did()).toEqual(['stop'])
      const page = pageFor(t.f.gateway)
      await expect.poll(() => errors(page).length).toBe(2)
      expect(JSON.stringify(errors(page))).toContain('已停住')
    })
  })

  it('stops one that another agent made on the account of a program, and asks nothing', async () => {
    const STRAY = 'made_0badc0de'
    const f = await fixture({ language: 'zh-CN' })
    const confirm = vi.fn(async () => true)
    f.options.confirm = confirm
    expect((await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
    await vi.waitFor(() => expect(f.kt.graphs.size).toBe(1))
    const page = pageFor(f.gateway)
    await page.opened
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: STRAY,
      name: 'stray',
      is_processing: false,
      model: 'x',
      llm_name: 'codex/one',
      config_ref: `${DRIVE}/another/creature`
    })
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: STRAY })
    const stop = `/api/sessions/${SESSION}/creatures/${STRAY}/stop`
    f.kt.replies.set(`POST ${stop}`, { value: { status: 'stopped', waiting: [] } })
    await vi.waitFor(() => expect(f.kt.requests.some((r) => r.path === stop)).toBe(true), {
      timeout: 5000
    })
    await vi.waitFor(() => expect(JSON.stringify(page.frames)).toContain('还没有同意过'))
    expect(confirm).not.toHaveBeenCalled()
  })

  it('takes back the account of a program from one that was not prepared', async () => {
    // Not an id that another test here has written down.
    const STRAY = 'stray_0badc0de'
    const f = await fixture()
    expect((await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })).status).toBe(200)
    await vi.waitFor(() => expect(f.kt.graphs.size).toBe(1))
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: STRAY,
      name: 'helper',
      is_processing: false,
      model: 'x',
      llm_name: 'codex/one',
      config_ref: `${DRIVE}/another/creature`
    })
    f.kt.tell({ type: 'creature_added', graph_id: SESSION, creature_id: STRAY })
    // Asked again when the fake still tells the old name; KohakuTerrarium would tell the new one.
    await vi.waitFor(() => expect(models(f, STRAY).length).toBeGreaterThan(0), { timeout: 5000 })
    expect(models(f, STRAY)[0]!.body).toEqual({ model: `magicpot/${STRAY}` })
    expect(f.onProblem).toHaveBeenCalled()
  })

  it('still knows them after MagicPot is started again, and only in this project', async () => {
    const f = await fixture()
    await prepared(f)
    expect((await add(f, 'codex/one')).status).toBe(200)
    const { vol } = await import('memfs')
    const written = JSON.parse(
      String(vol.readFileSync(`${DRIVE}/trusted/panel-programs.json`, 'utf8'))
    ) as Record<string, { programs: string[] }>
    expect(Object.values(written).flatMap(({ programs }) => programs)).toContain(NEW)
    // KohakuTerrarium runs again and still has the agent with its model.
    const next = await f.restart()
    const agent = {
      creature_id: NEW,
      name: 'helper',
      is_processing: false,
      model: 'x',
      llm_name: 'codex/one',
      config_ref: `${DRIVE}/another/creature`
    }
    next.kt.sessions.get(SESSION)!.creatures.push(agent)
    const at = `/api/sessions/${SESSION}/creatures/${NEW}`
    expect((await f.post(`${at}/interrupt`)).status).toBe(200)
    await vi.waitFor(() =>
      expect(next.kt.requests.some((r) => r.path === `${at}/interrupt`)).toBe(true)
    )
    expect(next.kt.requests.filter((r) => r.path === `${at}/model`)).toEqual([])
  })

  it('passes on the steps of a sign-in as they come, and ends it when the page goes', async () => {
    const f = await fixture()
    let closed = false
    let finish!: () => void
    f.kt.streams.set('POST /api/settings/codex-login-stream?way=code', (response) => {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' })
      response.write('{"type":"device_code"}\n')
      response.once('close', () => (closed = true))
      finish = () => response.end('{"type":"completed"}\n')
    })
    const leaving = new AbortController()
    const reply = await f.request('/api/settings/codex-login-stream?way=code', {
      method: 'POST',
      signal: leaving.signal
    })
    const reader = reply.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toBe('{"type":"device_code"}\n')
    expect(finish).toBeTypeOf('function')
    leaving.abort()
    await vi.waitFor(() => expect(closed).toBe(true))
  })
})

describe('KtPanelGateway one connection for a whole session', () => {
  const HELPER = 'helper_0badcafe'
  type Fixture = Awaited<ReturnType<typeof fixture>>
  /** The page's one connection, bound to MagicPot's agent, with another agent in the session. */
  const team = async (f: Fixture) => {
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: HELPER,
      name: 'trial-helper',
      is_processing: false,
      model: 'x',
      config_ref: `${DRIVE}/another/creature`
    })
    const page = pageFor(f.gateway)
    await page.opened
    await vi.waitFor(() => expect(page.frames.length).toBeGreaterThan(0))
    return page
  }
  const sent = (f: Fixture) =>
    f.kt.wsMessages
      .filter(({ path: at }) => at === CHAT)
      .map(({ value }) => value as Record<string, unknown>)
      .filter(({ type }) => type !== 'ping')
  const errors = (page: Awaited<ReturnType<typeof pageFor>>) =>
    page.frames.filter((frame) => (frame as { type?: string }).type === 'error') as Array<
      Record<string, unknown>
    >

  it('readies the one a message is for, not the one of the connection', async () => {
    const f = await fixture()
    const page = await team(f)
    f.kt.setBusy(true)
    page.send({ type: 'input', target: 'trial-helper', content: 'x', event_id: 'c_1' })
    await vi.waitFor(() => expect(sent(f)).toHaveLength(1))
    expect(sent(f)[0]).toMatchObject({ type: 'input', target: 'trial-helper' })
    // Its own way to the model, and no turn or canvas of MagicPot for it.
    expect(f.profiles.set).toHaveBeenCalledWith(HELPER, 8192)
    const asked = await modelRequest(f.firstRun.relay, true, HELPER)
    expect(asked.status).toBe(200)
    await asked.text()
    expect(f.begins).toEqual([])
    expect(f.canvasCalls.size).toBe(0)
    page.send({ type: 'input', target: NAME, content: 'y', event_id: 'c_2' })
    await vi.waitFor(() => expect(sent(f)).toHaveLength(2))
    expect((await modelRequest(f.firstRun.relay)).status).toBe(200)
    expect(f.begins).toEqual([CREATURE])
  })

  it.each([
    { type: 'input', content: 'x', event_id: 'c_1' },
    { type: 'input_edit', event_id: 'e', content: 'x' },
    { type: 'input_cancel', event_id: 'e' },
    { type: 'input_send', event_id: 'e' },
    { type: 'ui_reply', event_id: 'e', action_id: 'allow' },
    { type: 'widget_msg', event_id: 'e', name: 'allow_once' },
    { type: 'widget_state', event_id: 'e', state: {} }
  ])('refuses $type for one that cannot be told, and sends nothing', async (frame) => {
    const f = await fixture()
    const page = await team(f)
    page.send({ ...frame, target: 'gone' })
    await vi.waitFor(() => expect(errors(page)).toHaveLength(1))
    expect(errors(page)[0]).toMatchObject({
      source: 'gone',
      content: expect.stringContaining('cannot be told apart')
    })
    expect(sent(f)).toEqual([])
    expect(f.begins).toEqual([])
    // The same for a known one goes through.
    page.send({ ...frame, target: 'trial-helper' })
    await vi.waitFor(() => expect(sent(f)).toHaveLength(1))
    expect(sent(f)[0]).toMatchObject({ type: frame.type, target: 'trial-helper' })
  })

  it('refuses a name that two have, and an answer for nobody that goes with a message', async () => {
    const f = await fixture()
    const page = await team(f)
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: 'twin_0badc0de',
      name: 'trial-helper',
      is_processing: false,
      model: 'x'
    })
    page.send({ type: 'input', target: 'trial-helper', content: 'x' })
    page.send({
      type: 'input',
      target: NAME,
      content: 'x',
      answers: [{ type: 'ui_reply', target: 'gone', event_id: 'e', action_id: 'allow' }]
    })
    await vi.waitFor(() => expect(errors(page)).toHaveLength(2))
    expect(sent(f)).toEqual([])
  })

  it('renames only a creature of the session that the request names', async () => {
    const f = await fixture()
    await team(f)
    f.kt.replies.set(`POST ${ACTIVE}/creatures/${HELPER}/rename`, { value: { status: 'ok' } })
    const rename = (creature: string) =>
      f.request(`${ACTIVE}/creatures/${creature}/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x' })
      })
    expect((await rename(OTHER_CREATURE)).status).toBe(404)
    expect(f.kt.requests.filter(({ path: at }) => at.endsWith('/rename'))).toEqual([])
    // By its name or its id, KohakuTerrarium is asked by id.
    expect((await rename('trial-helper')).status).toBe(200)
    expect(f.kt.requests.filter(({ path: at }) => at.endsWith('/rename'))).toHaveLength(1)
  })

  it('still finds one by the name it gave up', async () => {
    const f = await fixture()
    const page = await team(f)
    page.send({ type: 'widget_state', target: 'trial-helper', event_id: 'e', state: {} })
    await vi.waitFor(() => expect(sent(f)).toHaveLength(1))
    f.kt.sessions.get(SESSION)!.creatures[1]!.name = 'renamed'
    page.send({ type: 'input', target: 'trial-helper', content: 'x', event_id: 'c_1' })
    await vi.waitFor(() => expect(sent(f)).toHaveLength(2))
    expect(sent(f)[1]).toMatchObject({ target: 'trial-helper' })
    expect(f.begins).toEqual([])
    expect(errors(page)).toEqual([])
  })

  it('gives back all that a waiting message held', async () => {
    const f = await fixture()
    const page = await team(f)
    page.send({ type: 'input_cancel', target: 'trial-helper', event_id: 'e', give_back: true })
    await vi.waitFor(() => expect(sent(f)).toHaveLength(1))
    expect(sent(f)[0]).toEqual({
      type: 'input_cancel',
      target: 'trial-helper',
      event_id: 'e',
      give_back: true
    })
    const ack = {
      type: 'input_cancel_ack',
      event_id: 'e',
      status: 'cancelled',
      source: 'trial-helper',
      content: [
        { type: 'text', text: 'look' },
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${'iVBORw0KGgo/'.repeat(200000)}` }
        }
      ]
    }
    f.kt.send(ack)
    await vi.waitFor(() =>
      expect(page.frames).toContainEqual(expect.objectContaining({ type: 'input_cancel_ack' }))
    )
    expect(page.frames.at(-1)).toEqual(ack)
  })
})

describe('KtPanelGateway the model the user chose', () => {
  const FILE = `${DRIVE}/trusted/panel-programs.json`
  const SECOND = 'magicpot/Second model'
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const send = (f: Fixture, method: string, url: string, body: unknown) =>
    f.request(url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  /** A second model in MagicPot, and nothing written down yet. */
  const two = async (): Promise<Fixture> => {
    const { vol } = await import('memfs')
    if (vol.existsSync(FILE)) vol.unlinkSync(FILE)
    const f = await fixture()
    f.models.push({ ...f.models[0]!, id: 'profile-two', label: 'Second model', contextTokens: 999 })
    f.kt.replies.set('POST /api/sessions/active/agents', {
      value: { agent_id: CREATURE, session_id: SESSION, status: 'running' }
    })
    return f
  }
  const create = (f: Fixture, llm?: string) =>
    send(f, 'POST', '/api/sessions/active/agents', {
      config_path: 'magicpot',
      ...(llm === undefined ? {} : { llm })
    })
  const written = async (): Promise<Array<{ models: Record<string, string> }>> => {
    const { vol } = await import('memfs')
    return Object.values(JSON.parse(String(vol.readFileSync(FILE, 'utf8'))))
  }

  it('readies a new agent with the model the page picked, and writes it down', async () => {
    const f = await two()
    expect((await create(f, SECOND)).status).toBe(200)
    expect(f.profiles.set).toHaveBeenCalledExactlyOnceWith(CREATURE, 999)
    expect((await written())[0]!.models).toEqual({ [CREATURE]: 'profile-two' })
  })

  it.each([undefined, '', 'magicpot/agent'])('takes the first model for %j', async (llm) => {
    const f = await two()
    expect((await create(f, llm)).status).toBe(200)
    expect(f.profiles.set).toHaveBeenCalledExactlyOnceWith(CREATURE, 8192)
  })

  it('refuses a model that is not set up, and makes nothing', async () => {
    const f = await two()
    const reply = await create(f, 'magicpot/No such model')
    expect(reply.status).toBe(400)
    expect(await reply.json()).toEqual({ detail: 'This model is not set up in MagicPot.' })
    expect(f.kt.requests.filter(({ method }) => method === 'POST')).toEqual([])
  })

  it('still asks it after KohakuTerrarium is started again, also a fork of the agent', async () => {
    const f = await two()
    expect((await create(f, SECOND)).status).toBe(200)
    const next = await f.restart()
    const fork = 'general_0badf00d'
    next.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: fork,
      name: 'forked',
      is_processing: false,
      model: 'x',
      former_ids: [CREATURE]
    })
    for (const id of [CREATURE, fork]) {
      const at = `/api/sessions/${SESSION}/creatures/${id}/interrupt`
      expect((await f.post(at)).status).toBe(200)
      expect(f.profiles.set).toHaveBeenLastCalledWith(id, 999)
    }
    expect((await written())[0]!.models).toEqual({
      [CREATURE]: 'profile-two',
      [fork]: 'profile-two'
    })
  })

  it('takes the first when the chosen one is gone, and says so in the page', async () => {
    const f = await two()
    expect((await create(f, SECOND)).status).toBe(200)
    f.models.pop()
    const next = await f.restart()
    const page = pageFor(f.gateway)
    await page.opened
    await vi.waitFor(() =>
      expect(page.frames).toContainEqual(
        expect.objectContaining({
          type: 'error',
          content: 'The model chosen here is no longer set up in MagicPot; “Local model” is used.'
        })
      )
    )
    expect(next.kt.requests.length).toBeGreaterThan(0)
    expect(f.profiles.set).toHaveBeenLastCalledWith(CREATURE, 8192)
  })

  it('lays the way for a Gem that asks before anything has readied it', async () => {
    const f = await two()
    const { vol } = await import('memfs')
    vol.mkdirSync(WORK_DIR, { recursive: true })
    vol.mkdirSync(`${DRIVE}/trusted`, { recursive: true })
    vol.writeFileSync(
      FILE,
      JSON.stringify({
        [PROJECT_KEY]: { models: { 'gem:keeper': 'profile-two' } }
      })
    )
    const agent = 'gem_0badf00d'
    f.kt.replies.set('GET /api/gems', {
      value: [
        { id: 'keeper', creature_id: agent, looks_after: [WORK_DIR] },
        { id: 'theirs', creature_id: 'gem_00000000', looks_after: [`${DRIVE}/another/project`] }
      ]
    })
    // The panel is open: the gateway has looked at KohakuTerrarium once.
    expect((await f.request(`${ROOT}/history`)).status).toBe(200)
    expect(f.profiles.set).not.toHaveBeenCalled()
    // KohakuTerrarium still names the model it made the Gem with; its session is the Gem's own.
    const ask = (key: string) =>
      fetch(`${f.firstRun.relay.url}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${RELAY_TOKEN}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify({ model: 'agent', prompt_cache_key: key, messages: [] })
      })
    expect((await ask(agent)).status).toBe(200)
    // One whose configuration has its gate off is not woken on a way that nobody was asked about.
    const asking = `GET /api/sessions/undefined/creatures/${agent}/asking`
    f.kt.replies.set(asking, { value: { asks: false, whose: 'start', settings: true } })
    const sent = f.upstream.mock.calls.length
    expect((await ask(agent)).status).toBe(403)
    expect(f.upstream.mock.calls.length).toBe(sent)
    f.kt.replies.delete(asking)
    expect(f.profiles.set).toHaveBeenCalledExactlyOnceWith(agent, 999)
    expect(f.upstream.mock.lastCall![1]!.body).toContain('"model":"real-model"')
    expect((await ask('gem_00000000')).status).toBe(403)
    await f.gateway.close()
    expect((await ask(agent)).status).toBe(403)
    expect(f.begins).toEqual([])
  })

  /** A Gem made in the panel, whose agent has no gate and comes after it is made. */
  const madeGem = async (
    yes: boolean,
    body: Record<string, unknown> = {},
    agent = 'gem_0badf00d'
  ) => {
    const f = await two()
    const { vol } = await import('memfs')
    vol.mkdirSync(WORK_DIR, { recursive: true })
    const confirm = vi.fn(async (_question: unknown) => yes)
    f.options.confirm = confirm
    const gem = { id: 'keeper', model: 'magicpot/agent', looks_after: [WORK_DIR] }
    const before: string[] = []
    confirm.mockImplementation(async () => {
      before.push(...f.kt.requests.map((r) => `${r.method} ${r.path}`))
      return yes
    })
    f.kt.replies.set('POST /api/gems', { value: gem })
    f.kt.replies.set('GET /api/gems/keeper', { value: gem })
    f.kt.replies.set('PATCH /api/gems/keeper', { value: gem })
    const made = await send(f, 'POST', '/api/gems', { name: 'keeper', ...body })
    f.kt.replies.set('GET /api/gems', {
      value: [{ ...gem, creature_id: agent, session_id: SESSION }]
    })
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: agent,
      name: 'keeper',
      is_processing: false,
      model: 'x'
    })
    f.kt.replies.set(`GET /api/sessions/${SESSION}/creatures/${agent}/asking`, {
      value: { asks: false, whose: 'start', settings: true }
    })
    const wakes = async (): Promise<number> =>
      (
        await fetch(`${f.firstRun.relay.url}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${RELAY_TOKEN}`,
            'content-type': 'application/json'
          },
          body: JSON.stringify({ model: 'agent', prompt_cache_key: agent, messages: [] })
        })
      ).status
    f.kt.replies.set(`POST /api/sessions/${SESSION}/creatures/${agent}/input`, {
      value: { status: 'sent' }
    })
    const write = () =>
      f.post(`/api/sessions/${SESSION}/creatures/${agent}/input`, { content: 'hello' })
    return { f, confirm, made, before, wakes, write }
  }

  it('asks as a Gem is made, before it is there, and lets it work by itself at a yes', async () => {
    const t = await madeGem(true)
    expect(t.made.status).toBe(200)
    expect(t.before).not.toContain('POST /api/gems')
    expect(t.confirm.mock.calls[0]![0]).toMatchObject({
      kind: 'unasked-agent',
      gem: true,
      name: 'keeper',
      from: 'KohakuTerrarium 自带的 Gem',
      why: 'does-not'
    })
    expect(await t.wakes()).toBe(200)
    expect((await t.write()).status).toBe(200)
    expect(t.confirm).toHaveBeenCalledTimes(1)
  })

  it('knows the yes to a Gem whose agent is named after another configuration', async () => {
    const t = await madeGem(true, {}, 'general_0badf00d')
    expect(await t.wakes()).toBe(200)
    expect(t.confirm).toHaveBeenCalledTimes(1)
  })

  it('keeps a Gem at a no, and does not run it or ask again when it wakes', async () => {
    const t = await madeGem(false)
    expect(t.made.status).toBe(200)
    expect(t.f.kt.requests.some((r) => r.method === 'POST' && r.path === '/api/gems')).toBe(true)
    expect(t.f.kt.requests.some((r) => r.method === 'DELETE')).toBe(false)
    expect(await t.wakes()).toBe(403)
    expect(await t.wakes()).toBe(403)
    expect(t.confirm).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['another configuration', { creature: '' }, 403],
    ['another name only', { name: 'keeper' }, 200]
  ])('holds the yes to a Gem only for what it was made with: %s', async (_, change, woken) => {
    const t = await madeGem(true)
    if ('creature' in change) {
      const listed = [{ name: 'general', path: `${DRIVE}/kt/creatures/general` }]
      t.f.kt.replies.set('GET /api/configs/creatures', { value: listed })
      change = { creature: 'general' } as never
    }
    // KohakuTerrarium takes the name of a Gem for its id, in any case.
    t.f.kt.replies.set('GET /api/gems/Keeper', t.f.kt.replies.get('GET /api/gems/keeper')!)
    t.f.kt.replies.set('PATCH /api/gems/Keeper', t.f.kt.replies.get('PATCH /api/gems/keeper')!)
    const changed = await t.f.request('/api/gems/Keeper', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(change)
    })
    expect(changed.status).toBe(200)
    expect(await t.wakes()).toBe(woken)
  })

  it('cannot tell of a Gem made from another configuration, and says so', async () => {
    const f = await two()
    const { vol } = await import('memfs')
    vol.mkdirSync(WORK_DIR, { recursive: true })
    const confirm = vi.fn(async (_question: unknown) => false)
    f.options.confirm = confirm
    const listed = [{ name: 'general', path: `${DRIVE}/kt/creatures/general` }]
    f.kt.replies.set('GET /api/configs/creatures', { value: listed })
    f.kt.replies.set('POST /api/gems', { value: { id: 'other', looks_after: [WORK_DIR] } })
    await send(f, 'POST', '/api/gems', { name: 'other', creature: 'general' })
    expect(confirm.mock.calls[0]![0]).toMatchObject({
      why: 'unknown',
      from: '配置文件夹 general'
    })
  })

  it('keeps the model of a Gem by the Gem, and for the agent it gets', async () => {
    const f = await two()
    const { vol } = await import('memfs')
    vol.mkdirSync(WORK_DIR, { recursive: true })
    const gem = { id: 'keeper', model: 'magicpot/agent', looks_after: [WORK_DIR] }
    f.kt.replies.set('POST /api/gems', { value: gem })
    const made = await send(f, 'POST', '/api/gems', { name: 'keeper', model: SECOND })
    expect(made.status).toBe(200)
    expect(await made.json()).toEqual({ ...gem, model: SECOND })
    expect((await written())[0]!.models).toEqual({ 'gem:keeper': 'profile-two' })
    const agent = 'gem_0badf00d'
    f.kt.replies.set('GET /api/gems', { value: [{ ...gem, creature_id: agent }] })
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: agent,
      name: 'keeper',
      is_processing: false,
      model: 'x'
    })
    expect((await f.post(`/api/sessions/${SESSION}/creatures/${agent}/interrupt`)).status).toBe(200)
    expect(f.profiles.set).toHaveBeenLastCalledWith(agent, 999)
    expect(await (await f.request('/api/gems')).json()).toEqual([
      expect.objectContaining({ id: 'keeper', model: SECOND })
    ])
  })
})

describe('KtPanelGateway folders and lists that the page names', () => {
  const send = (f: Awaited<ReturnType<typeof fixture>>, url: string, body: unknown) =>
    f.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  const folders = async (): Promise<void> => {
    const { vol } = await import('memfs')
    for (const folder of [`${WORK_DIR}/part`, `${DRIVE}/another/project`])
      vol.mkdirSync(folder, { recursive: true })
  }
  const posted = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.kt.requests.filter(({ method }) => method === 'POST')

  it('starts a conversation in a folder of the project, and in no other', async () => {
    const f = await fixture()
    await folders()
    f.kt.replies.set('POST /api/sessions/active/agents', {
      value: { agent_id: CREATURE, session_id: SESSION, status: 'running' }
    })
    const create = (body: Record<string, unknown>) =>
      send(f, '/api/sessions/active/agents', { config_path: 'magicpot', ...body })
    for (const body of [{ pwd: `${DRIVE}/another/project` }, { pwd: 'part' }, { on_node: 'other' }])
      expect((await create(body)).status).toBe(404)
    expect(posted(f)).toEqual([])
    expect((await create({ pwd: `${WORK_DIR}/part` })).status).toBe(200)
    expect(posted(f)[0]!.body).toEqual({ config_path: CONFIG_PATH, pwd: `${WORK_DIR}/part` })
  })

  it('counts a conversation in a folder of the project as its own, and no other', async () => {
    const f = await fixture()
    await folders()
    const { vol } = await import('memfs')
    // A link in the project that leads out of it.
    vol.symlinkSync(`${DRIVE}/another/project`, `${WORK_DIR}/out`)
    const at = `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/history`
    const other = f.kt.sessions.get(OTHER_SESSION)!
    vol.mkdirSync(`${DRIVE}/another/project/deeper`, { recursive: true })
    for (const pwd of [
      `${DRIVE}/another/project`,
      `${WORK_DIR}-more`,
      `${WORK_DIR}2`,
      `${WORK_DIR}/out`,
      `${WORK_DIR}/out/deeper`,
      `${WORK_DIR}/part/../../another/project`,
      // Written for a device: refused rather than looked at.
      `\\\\?\\${path.resolve(WORK_DIR, 'part')}`,
      'part'
    ]) {
      vol.mkdirSync(`${WORK_DIR}2`, { recursive: true })
      other.pwd = pwd
      expect([pwd, (await f.request(at)).status]).toEqual([pwd, 404])
    }
    // A folder of the project whose name only starts like a step up.
    vol.mkdirSync(`${WORK_DIR}/..drafts`, { recursive: true })
    for (const pwd of [`${WORK_DIR}/part`, `${WORK_DIR}/part/../part`, `${WORK_DIR}/..drafts`]) {
      other.pwd = pwd
      expect([pwd, (await f.request(at)).status]).toEqual([pwd, 200])
    }
  })

  it('takes no folder that a link in the project leads out to', async () => {
    const f = await fixture()
    await folders()
    const { vol } = await import('memfs')
    vol.symlinkSync(`${DRIVE}/another/project`, `${WORK_DIR}/away`)
    const create = await send(f, '/api/sessions/active/agents', {
      config_path: 'magicpot',
      pwd: `${WORK_DIR}/away`
    })
    expect(create.status).toBe(404)
    const gem = await send(f, '/api/gems', { name: 'g', looks_after: [`${WORK_DIR}/away`] })
    expect(gem.status).toBe(404)
    expect(posted(f)).toEqual([])
  })

  it('opens a saved conversation with the folders the user chose in the project', async () => {
    const f = await fixture()
    await folders()
    f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
      value: { sessions: [{ name: 'old', pwd: WORK_DIR }], total: 1 }
    })
    const url = '/api/sessions/old/resume/preflight'
    f.kt.replies.set(`POST ${url}`, { value: { ready: true } })
    for (const body of [
      { pwd: `${DRIVE}/another/project` },
      { workspace_overrides: { g: `${DRIVE}/another/project` } },
      { member_workspace_overrides: { s: { g: `${DRIVE}/another/project` } } },
      { member_pwd_overrides: { s: `${DRIVE}/another/project` } },
      { on_node: 'other' },
      { members: [{ sid: 's', on_node: 'other' }] },
      { pwd: `${WORK_DIR}/\${KT_AUTH_HOST_TOKEN}` },
      { unknown: 1 }
    ])
      expect((await send(f, url, body)).status).toBe(404)
    expect(posted(f)).toEqual([])
    const body = {
      workspace_overrides: { g: `${WORK_DIR}/part` },
      image_repair_confirmation: 'ab12',
      on_node: '_host'
    }
    expect((await send(f, url, body)).status).toBe(200)
    expect(posted(f).map((r) => r.body)).toEqual([body])
  })

  it('brings in no other conversation that is not of this project', async () => {
    const f = await fixture()
    await folders()
    f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
      value: {
        sessions: [
          { name: 'old', pwd: WORK_DIR },
          { name: 'second', pwd: WORK_DIR },
          { name: 'theirs_1234', pwd: `${DRIVE}/another/project` }
        ],
        total: 3
      }
    })
    const at = (sid: string, more = {}) => ({ sid, on_node: '_host', ...more })
    const members = (...rest: object[]) => ({ members: [at('old'), ...rest] })
    for (const url of ['/api/sessions/old/resume/preflight', '/api/sessions/old/resume']) {
      f.kt.replies.set(`POST ${url}`, { value: { ready: true } })
      for (const body of [
        members(at('theirs_1234')),
        // A part of the name, which KohakuTerrarium would take for the file.
        members(at('theirs_12')),
        members(at('second', { file: 'theirs_1234' })),
        { ...members(at('theirs_1234')), member_pwd_overrides: { theirs_1234: WORK_DIR } },
        // Tables that name what is not among the members.
        { member_pwd_overrides: { theirs_1234: WORK_DIR } },
        { ...members(), member_workspace_overrides: { second: { g: WORK_DIR } } },
        { ...members(), member_image_repair_confirmations: { second: 'ab12' } },
        members(at('second', { extra: 1 })),
        members({ on_node: '_host' }),
        members(at('second', { on_node: 'other' }))
      ])
        expect([body, (await send(f, url, body)).status]).toEqual([body, 404])
    }
    expect(posted(f)).toEqual([])
    const body = {
      ...members(at('second', { file: '' })),
      member_pwd_overrides: { second: WORK_DIR }
    }
    expect((await send(f, '/api/sessions/old/resume/preflight', body)).status).toBe(200)
    expect(posted(f).map((r) => r.body)).toEqual([body])
  })

  it('tells why a file or a picture cannot be had', async () => {
    const f = await fixture()
    for (const url of [`/api/sessions/${SESSION}/artifacts/a.png`, '/api/looks/kt/body.webp']) {
      f.kt.replies.set(`GET ${url}`, { status: 404, value: { detail: 'No such picture.' } })
      const reply = await f.request(url)
      expect(reply.status).toBe(404)
      expect(await reply.json()).toEqual({ detail: 'No such picture.' })
    }
  })

  it('tells of a list that cannot be had, instead of showing none', async () => {
    const f = await fixture()
    for (const url of ['/api/configs/creatures', '/api/configs/terrariums']) {
      f.kt.replies.set(`GET ${url}`, { status: 500, value: { detail: 'broken recipe' } })
      const reply = await f.request(url)
      expect(reply.status).toBe(500)
      expect(await reply.json()).toEqual({ detail: 'broken recipe' })
    }
  })

  it('passes on only your own word in a channel', async () => {
    const f = await fixture()
    const url = `/api/sessions/topology/${SESSION}/channels/c/send`
    f.kt.replies.set(`POST ${url}`, { value: {} })
    expect((await send(f, url, { content: 'x', sender: 'root' })).status).toBe(404)
    expect((await send(f, url, { content: 'x', sender: 'human' })).status).toBe(200)
    expect((await send(f, url, { content: 'x' })).status).toBe(200)
  })
})

describe('KtPanelGateway a member whose id is only a name', () => {
  const FILE = `${DRIVE}/trusted/panel-programs.json`
  const project = (): string => PROJECT_KEY
  const written = async (models: Record<string, string>): Promise<void> => {
    const { vol } = await import('memfs')
    vol.mkdirSync(`${DRIVE}/trusted`, { recursive: true })
    // A case before may have left a folder in its place.
    if (vol.existsSync(FILE) && vol.statSync(FILE).isDirectory()) vol.rmdirSync(FILE)
    vol.writeFileSync(FILE, JSON.stringify({ [project()]: { models } }))
  }
  /** The session holds a member `alpha`; MagicPot has a second model. */
  const team = async () => {
    const f = await fixture()
    f.models.push({ ...f.models[0]!, id: 'profile-two', label: 'Second model', contextTokens: 999 })
    f.kt.replies.set('GET /api/sessions/open', {
      value: [{ runtime_id: SESSION, saved_name: 'mine-fork-0a1b', pwd: WORK_DIR }]
    })
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: 'alpha',
      name: 'alpha',
      is_processing: false,
      model: 'x'
    })
    return f
  }
  const ready = async (f: Awaited<ReturnType<typeof fixture>>) =>
    f.post(`/api/sessions/${SESSION}/creatures/alpha/interrupt`)

  it.each([
    ['its own conversation', { 'mine-fork-0a1b/alpha': 'profile-two' }, 999],
    ['what it is a fork of', { 'mine/alpha': 'profile-two' }, 999],
    ['another team with a member of that name', { 'theirs/alpha': 'profile-two' }, 8192],
    ['the name alone', { alpha: 'profile-one', 'mine/alpha': 'profile-two' }, 999]
  ])('takes what was chosen in %s', async (_what, models, tokens) => {
    await written(models)
    const f = await team()
    expect((await ready(f)).status).toBe(200)
    expect(f.profiles.set).toHaveBeenLastCalledWith('alpha', tokens)
  })

  it('writes a choice under the conversation too', async () => {
    await written({})
    const f = await team()
    const url = `/api/sessions/${SESSION}/creatures/alpha/model`
    const reply = await f.post(url, { model: 'magicpot/Second model' })
    expect(reply.status).toBe(200)
    const { vol } = await import('memfs')
    expect(JSON.parse(String(vol.readFileSync(FILE, 'utf8')))[project()].models).toEqual({
      'mine-fork-0a1b/alpha': 'profile-two'
    })
  })

  it.each([
    ['says that a choice could not be written down', false],
    ['says nothing of it once a later one is written down', true]
  ])(
    '%s',
    async (_what, again) => {
      await written({})
      const f = await team()
      const { vol } = await import('memfs')
      // A folder in the place of the file can be neither read nor written.
      vol.unlinkSync(FILE)
      vol.mkdirSync(FILE)
      const url = `/api/sessions/${SESSION}/creatures/${CREATURE}/model`
      const choose = async () =>
        expect((await f.post(url, { model: 'magicpot/Second model' })).status).toBe(200)
      await choose()
      if (again) {
        vol.rmdirSync(FILE)
        await choose()
      }
      const page = pageFor(f.gateway)
      await page.opened
      await new Promise((resolve) => setTimeout(resolve, 500))
      const said = expect.objectContaining({
        type: 'error',
        content: 'The chosen model could not be written down; after a restart the first is used.'
      })
      if (again) expect(page.frames).not.toContainEqual(said)
      else await vi.waitFor(() => expect(page.frames).toContainEqual(said), { timeout: 5000 })
      // The reading is tried again for about a second each time it fails.
    },
    20_000
  )

  it('says so when the choices cannot be read, and reads them when it can again', async () => {
    await written({ [CREATURE]: 'profile-two' })
    const { vol } = await import('memfs')
    const kept = String(vol.readFileSync(FILE, 'utf8'))
    vol.unlinkSync(FILE)
    // A folder in its place cannot be read as a file.
    vol.mkdirSync(FILE)
    const f = await team()
    const page = pageFor(f.gateway)
    await page.opened
    await vi.waitFor(
      () =>
        expect(page.frames).toContainEqual(
          expect.objectContaining({
            type: 'error',
            content:
              'The file with your choice of models cannot be read; the first model may be used.'
          })
        ),
      { timeout: 5000 }
    )
    vol.rmdirSync(FILE)
    vol.writeFileSync(FILE, kept)
    expect((await ready(f)).status).toBe(200)
    expect((await f.post(`${ROOT}/interrupt`)).status).toBe(200)
  })
})

describe('KtPanelGateway where KohakuTerrarium tells when a turn begins and ends', () => {
  /** A turn that runs: asked, begun and with the canvas. */
  const running = async (turnEvents: boolean, stopGraceMs?: number) => {
    const f = await fixture({ stopGraceMs })
    Object.assign(f.firstRun, { turnEvents })
    const page = pageFor(f.gateway)
    await page.opened
    page.send({ type: 'input', content: 'HELLO', event_id: 'e1' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    return f
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

  it('reads it from the conversation where the agents are not told of by id', async () => {
    const f = await running(false)
    // Of another agent of the session, and the word of all agents, which is not followed then.
    f.kt.send({ type: 'processing_end', source: 'someone else' })
    f.kt.turn(false)
    await settle()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    // Taken back at once, not when it is next asked about.
    f.kt.send({ type: 'processing_end', source: NAME })
    await expect.poll(() => f.canvasCalls.size, { timeout: 2000 }).toBe(0)
    expect(f.finished).toEqual([CREATURE])
    // The next turn, which KohakuTerrarium begins by itself.
    f.kt.send({ type: 'processing_start', source: NAME })
    await expect.poll(() => f.canvasCalls.has(CREATURE)).toBe(true)
    expect(f.begins).toEqual([CREATURE, CREATURE])
  })

  it('follows only the word of all agents where there is one', async () => {
    const f = await running(true)
    f.kt.send({ type: 'processing_end', source: NAME })
    await settle()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    f.kt.setBusy(false)
    f.kt.turn(false)
    await expect.poll(() => f.canvasCalls.size).toBe(0)
  })

  it('answers what waits behind a stop as the next turn', async () => {
    const f = await running(false, 5000)
    f.kt.setBusy(true)
    f.kt.send({ type: 'processing_start', source: NAME })
    const stopping = f.post(`${ROOT}/interrupt`)
    await expect.poll(() => f.canvasCalls.size).toBe(0)
    // KohakuTerrarium already asks for the waiting message; word of the end comes after.
    const asked = modelRequest(f.firstRun.relay)
    await settle()
    f.kt.send({ type: 'processing_end', source: NAME })
    f.kt.send({ type: 'processing_start', source: NAME })
    const answered = await asked
    expect(answered.status).toBe(200)
    await answered.text()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    expect((await stopping).status).toBe(200)
  })
})

describe('KtPanelGateway when the files of the MagicPot agent were changed', () => {
  const REASON = 'The files of the agent were changed. Restart MagicPot before you continue.'
  const OTHER = 'helper_0badcafe'
  type Fixture = Awaited<ReturnType<typeof fixture>>
  /** `changed` is flipped by the test, as another program changing the folder would. */
  const watched = async () => {
    const f = await fixture()
    const state = { changed: false, fails: false, restored: [] as number[] }
    Object.assign(f.firstRun, {
      creatureTrouble: async () => (state.changed ? REASON : null),
      restoreCreature: async () => {
        // How many requests KohakuTerrarium had when the folder was put back.
        state.restored.push(f.kt.requests.length)
        if (state.fails) throw new Error(REASON)
      }
    })
    for (const at of [`${ROOT}/input`, `/api/sessions/${SESSION}/creatures/${OTHER}/input`])
      f.kt.replies.set(`POST ${at}`, { value: { status: 'sent' } })
    return { f, state }
  }
  const say = (f: Fixture, content: string, creature = CREATURE) =>
    f.post(`/api/sessions/${SESSION}/creatures/${creature}/input`, { content })
  const forwarded = (f: Fixture) =>
    f.kt.requests.filter(
      ({ method, path }) => method === 'POST' && /\/(input|regenerate)$|\/edit$/.test(path)
    )
  const told = (page: ReturnType<typeof pageFor>) =>
    page.frames.filter((frame) => JSON.stringify(frame).includes(REASON)).length

  it('sends nothing of a new turn, and says why each time', async () => {
    const { f, state } = await watched()
    expect((await say(f, 'HELLO')).status).toBe(200)
    state.changed = true
    const before = forwarded(f).length
    for (const [url, body] of [
      [`${ROOT}/input`, { content: 'HELLO' }],
      [`${ROOT}/input`, { content: 'HELLO again' }],
      [`${ROOT}/regenerate`, {}],
      [`${ROOT}/messages/1/edit`, { content: 'HELLO' }]
    ] as const) {
      const reply = await f.post(url, body)
      expect([url, reply.status, await reply.json()]).toEqual([url, 403, { detail: REASON }])
    }
    expect(forwarded(f)).toHaveLength(before)
    // What starts no turn goes on, so that nothing is locked away.
    expect((await f.request(`${ROOT}/history`)).status).toBe(200)
    expect((await f.post(`${ROOT}/interrupt`)).status).toBe(200)
  })

  it('refuses every model request, with or without tools, and takes the canvas back', async () => {
    const { f, state } = await watched()
    const page = pageFor(f.gateway)
    await page.opened
    page.send({ type: 'input', content: 'HELLO', event_id: 'e1' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
    const first = await modelRequest(f.firstRun.relay)
    expect(first.status).toBe(200)
    await first.text()
    expect(f.canvasCalls.has(CREATURE)).toBe(true)
    const asked = f.upstream.mock.calls.length
    state.changed = true
    expect((await modelRequest(f.firstRun.relay)).status).toBe(403)
    expect(f.canvasCalls.has(CREATURE)).toBe(false)
    expect((await modelRequest(f.firstRun.relay, false)).status).toBe(403)
    // One found by its cache key only, as before the agent has its own model name.
    const borrowed = await fetch(`${f.firstRun.relay.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${RELAY_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'agent', prompt_cache_key: CREATURE, messages: [] })
    })
    expect(borrowed.status).toBe(403)
    expect(f.upstream.mock.calls).toHaveLength(asked)
    await expect.poll(() => told(page)).toBeGreaterThanOrEqual(3)
  })

  it('leaves another agent as it is', async () => {
    const { f, state } = await watched()
    f.kt.sessions.get(SESSION)!.creatures.push({
      creature_id: OTHER,
      name: 'helper',
      is_processing: false,
      model: OTHER,
      config_ref: `${DRIVE}/another/creature`
    })
    state.changed = true
    expect((await say(f, 'HELLO', OTHER)).status).toBe(200)
    expect((await modelRequest(f.firstRun.relay, true, OTHER)).status).toBe(200)
  })

  it('puts the folder back before KohakuTerrarium loads the agent', async () => {
    const { f, state } = await watched()
    f.kt.replies.set('POST /api/sessions/active/agents', {
      value: { agent_id: CREATURE, session_id: SESSION, status: 'running' }
    })
    f.kt.replies.set('GET /api/sessions?offset=0&limit=500', {
      value: { sessions: [{ name: 'old', pwd: WORK_DIR }], total: 1 }
    })
    f.kt.replies.set('POST /api/sessions/old/resume', {
      value: { instance_id: SESSION, session: { session_id: SESSION, creatures: [] } }
    })
    f.kt.replies.set(`POST ${ACTIVE}/recipes`, { value: {} })
    const loads: Array<[string, unknown]> = [
      ['/api/sessions/active/agents', { config_path: 'magicpot' }],
      ['/api/sessions/old/resume', {}],
      [`${ACTIVE}/recipes`, { config_path: '@pkg/terrariums/t' }],
      [`${ROOT}/command`, { command: 'fork' }],
      [`${ROOT}/input`, { content: '/fork' }]
    ]
    for (const [url, body] of loads) {
      const [restored, requests] = [state.restored.length, f.kt.requests.length]
      await f.post(url, body)
      expect([url, state.restored.length > restored]).toEqual([url, true])
      // A preflight only reads what is saved.
      const post = f.kt.requests.findIndex(
        (request, index) =>
          index >= requests && request.method === 'POST' && !request.path.endsWith('/preflight')
      )
      expect([url, state.restored.at(-1)! <= post]).toEqual([url, true])
    }
  })

  it('makes nothing when the folder cannot be put back, and says so', async () => {
    const { f, state } = await watched()
    state.fails = true
    const reply = await f.post('/api/sessions/active/agents', { config_path: 'magicpot' })
    expect([reply.status, await reply.json()]).toEqual([403, { detail: REASON }])
    expect(f.kt.requests.filter(({ method }) => method === 'POST')).toEqual([])
  })
})

describe('KtPanelGateway and the default model', () => {
  const AT = '/api/settings/default-model'

  it('answers the first model of MagicPot, under the name the list gives it', async () => {
    const f = await fixture()
    const reply = await f.request(AT)
    expect(reply.status).toBe(200)
    const listed = (await (await f.request('/api/configs/models')).json()) as Array<{
      name: string
      provider: string
    }>
    expect(await reply.json()).toEqual({
      default_model: `${listed[0]!.provider}/${listed[0]!.name}`,
      unknown_option: false
    })
    f.models.splice(0)
    expect(await (await f.request(AT)).json()).toEqual({
      default_model: '',
      unknown_option: false
    })
    expect(f.kt.requests.filter(({ path: at }) => at === AT)).toEqual([])
  })

  it('is not changed here, and says where it is', async () => {
    const f = await fixture({ language: 'zh-CN' })
    for (const method of ['POST', 'PUT']) {
      const reply = await f.request(AT, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'magicpot/Local model' })
      })
      expect([method, reply.status, await reply.json()]).toEqual([
        method,
        403,
        { detail: '模型在 MagicPot 设置里填。' }
      ])
    }
    expect((await f.request(AT, { method: 'DELETE' })).status).toBe(403)
    expect((await f.request('/api/settings/profiles')).status).toBe(404)
    expect(f.kt.requests.filter(({ path: at }) => at.startsWith('/api/settings/'))).toEqual([])
  })
})

describe('KtPanelGateway and the files of an agent', () => {
  const FOLDER = `${WORK_DIR}/attachments`
  type Fixture = Awaited<ReturnType<typeof fixture>>
  /** `pwd` is where the agent of the conversation works. */
  const prepared = async (pwd = WORK_DIR, language?: string): Promise<Fixture> => {
    const f = await fixture(language === undefined ? {} : { language })
    const { vol } = await import('memfs')
    // The files of an earlier case stay, and a link of one would be met again.
    for (const place of [FOLDER, `${WORK_DIR}/part`, `${DRIVE}/elsewhere`])
      vol.rmSync(place, { recursive: true, force: true })
    for (const place of [FOLDER, `${WORK_DIR}/part/attachments`, `${DRIVE}/elsewhere`])
      vol.mkdirSync(place, { recursive: true })
    for (const file of [
      `${FOLDER}/big.bin`,
      `${WORK_DIR}/part/attachments/sub.bin`,
      `${WORK_DIR}/secret.txt`,
      `${DRIVE}/elsewhere/other.bin`
    ])
      vol.writeFileSync(file, 'x')
    vol.symlinkSync(`${DRIVE}/elsewhere/other.bin`, `${FOLDER}/link.bin`)
    Object.assign(f.kt.sessions.get(SESSION)!.creatures[0]!, { pwd })
    f.kt.replies.set(`POST ${ROOT}/input`, { value: { status: 'sent' } })
    return f
  }
  const named = (file: string) => [
    { type: 'file', file: { name: 'n.bin', mime: 'application/zip', path: file, size: 1 } }
  ]
  const posted = (f: Fixture) => f.kt.requests.filter(({ method }) => method === 'POST')

  type Sent = { content: { file: { path: string } }[] }
  const sentPaths = (f: Fixture): string[] =>
    posted(f)
      .filter(({ path: at }) => at === `${ROOT}/input` || at.endsWith('/edit'))
      .map(({ body }) => (body as Sent).content[0]!.file.path)
  const COPY = new RegExp(
    `^${DRIVE}[\\\\/]trusted[\\\\/]sent-files[\\\\/][0-9a-f]{16}[\\\\/][0-9a-f]{32}[\\\\/]big\\.bin$`
  )

  it('passes on a copy of a file of the attachments folder, which MagicPot keeps', async () => {
    const f = await prepared()
    const reply = await f.post(`${ROOT}/input`, { content: named(`${FOLDER}/big.bin`) })
    expect(reply.status).toBe(200)
    const [copy] = sentPaths(f)
    expect(copy).toMatch(COPY)
    const { vol } = await import('memfs')
    vol.rmSync(FOLDER, { recursive: true, force: true })
    vol.symlinkSync(`${DRIVE}/elsewhere`, FOLDER)
    expect(vol.readFileSync(copy!, 'utf8')).toBe('x')
  })

  // The older one reads with its tool for reading, which refuses a file outside the agent's folder.
  it('names the file where it lies to the older KohakuTerrarium, inside the folder', async () => {
    const f = await prepared()
    Object.assign(f.firstRun, { turnEvents: false })
    const { vol } = await import('memfs')
    // Those of the cases before stay.
    vol.rmSync(`${DRIVE}/trusted/sent-files`, { recursive: true, force: true })
    const reply = await f.post(`${ROOT}/input`, { content: named(`${FOLDER}/big.bin`) })
    expect(reply.status).toBe(200)
    expect(sentPaths(f)).toEqual([`${FOLDER}/big.bin`])
    expect(sentPaths(f)[0]!.startsWith(`${WORK_DIR}/`)).toBe(true)
    // Checked the same way all the same.
    const refused = await f.post(`${ROOT}/input`, { content: named(`${FOLDER}/link.bin`) })
    expect(refused.status).toBe(404)
    expect(vol.existsSync(`${DRIVE}/trusted/sent-files`)).toBe(false)
  })

  it('takes the copy again when an edited message names it', async () => {
    const f = await prepared()
    await f.post(`${ROOT}/input`, { content: named(`${FOLDER}/big.bin`) })
    const [copy] = sentPaths(f)
    f.kt.replies.set(`POST ${ROOT}/messages/1/edit`, { value: { status: 'completed' } })
    const reply = await f.post(`${ROOT}/messages/1/edit`, { content: named(copy!) })
    expect(reply.status).toBe(200)
    expect(sentPaths(f)).toEqual([copy, copy])
  })

  it('reads a copy for the page, and none of another project', async () => {
    const f = await prepared()
    await f.post(`${ROOT}/input`, { content: named(`${FOLDER}/big.bin`) })
    const [copy] = sentPaths(f)
    const read = (file: string) =>
      f.request(`/api/files/read?${new URLSearchParams({ path: file })}`)
    const { vol } = await import('memfs')
    const theirs = copy!.replace(/sent-files([\\/])[0-9a-f]{16}/, 'sent-files$1ffffffffffffffff')
    vol.mkdirSync(theirs.replace(/[\\/][^\\/]+$/, ''), { recursive: true })
    vol.writeFileSync(theirs, 'y')
    const before = f.kt.requests.length
    expect((await read(theirs)).status).toBe(404)
    expect((await read(`${DRIVE}/trusted/panel-programs.json`)).status).toBe(404)
    expect(f.kt.requests).toHaveLength(before)
    await read(copy!)
    expect(f.kt.requests.at(-1)!.path.startsWith('/api/files/read?path=')).toBe(true)
  })

  it('takes the folder of an agent that works in a folder of the project', async () => {
    const f = await prepared(`${WORK_DIR}/part`)
    const reply = await f.post(`${ROOT}/input`, {
      content: named(`${WORK_DIR}/part/attachments/sub.bin`)
    })
    expect(reply.status).toBe(200)
  })

  it.each([
    `${WORK_DIR}/secret.txt`,
    `${FOLDER}/../secret.txt`,
    `${DRIVE}/elsewhere/other.bin`,
    `${FOLDER}/link.bin`,
    'attachments/big.bin',
    '//other-server/share/attachments/big.bin',
    FOLDER,
    // Another stream of a file. Only Windows has those: elsewhere the colon is a letter of a name.
    ...(process.platform === 'win32'
      ? [`${FOLDER}/big.bin:hidden`, `${FOLDER}/big.bin::$DATA`]
      : [])
  ])('sends nothing that names %s', async (file) => {
    const f = await prepared()
    for (const [url, body] of [
      [`${ROOT}/input`, { content: named(file) }],
      [`${ROOT}/messages/1/edit`, { content: named(file) }]
    ] as const) {
      const reply = await f.post(url, body)
      expect([url, reply.status, await reply.json()]).toEqual([
        url,
        404,
        { detail: 'Files must be attached, not named by a path.' }
      ])
    }
    expect(posted(f)).toEqual([])
  })

  it('takes nothing from an attachments folder that leads out of the project', async () => {
    const f = await prepared()
    const { vol } = await import('memfs')
    vol.rmSync(FOLDER, { recursive: true, force: true })
    vol.symlinkSync(`${DRIVE}/elsewhere`, FOLDER)
    const reply = await f.post(`${ROOT}/input`, { content: named(`${FOLDER}/other.bin`) })
    expect(reply.status).toBe(404)
    expect(posted(f)).toEqual([])
  })

  it('says which attachment is not there', async () => {
    const f = await prepared(WORK_DIR, 'zh-CN')
    const reply = await f.post(`${ROOT}/input`, { content: named(`${FOLDER}/gone.bin`) })
    expect([reply.status, await reply.json()]).toEqual([
      404,
      { detail: '附件里找不到这个文件：gone.bin。请重新添加。' }
    ])
    expect(posted(f)).toEqual([])
  })

  it('looks at the files of a message on the socket too', async () => {
    const f = await prepared()
    const page = pageFor(f.gateway)
    await page.opened
    page.send({ type: 'input', content: named(`${WORK_DIR}/secret.txt`), event_id: 'e1' })
    await expect.poll(() => JSON.stringify(page.frames)).toContain('not named by a path')
    page.send({ type: 'input', content: named(`${FOLDER}/big.bin`), event_id: 'e2' })
    await expect.poll(() => f.kt.wsMessages.length).toBe(1)
  })

  const save = (f: Fixture, name: string, folder: string) =>
    f.request(
      `/api/files/upload?${new URLSearchParams({ path: name, session: SESSION, creature: CREATURE, folder })}`,
      // The double of KohakuTerrarium reads every body as JSON.
      { method: 'POST', body: '"x"' }
    )
  const sentTo = (name: string, folder: string) =>
    `/api/files/upload?${new URLSearchParams({ path: name, session: SESSION, creature: CREATURE, folder })}`

  it('saves a canvas as a file in the folder the agent works in', async () => {
    const f = await prepared()
    f.kt.replies.set(`POST ${sentTo('plan.md', '.')}`, { value: { success: true, path: 'p' } })
    expect((await save(f, 'plan.md', '.')).status).toBe(200)
    expect(posted(f).map(({ path: at }) => at)).toEqual([sentTo('plan.md', '.')])
  })

  it.each(['AGENTS.md', 'claude.md', 'Gemini.MD', ' agents.md '])(
    'saves no canvas as %s, which agents read as instructions',
    async (name) => {
      const f = await prepared(WORK_DIR, 'zh-CN')
      const reply = await save(f, name, '.')
      expect([reply.status, await reply.json()]).toEqual([
        404,
        { detail: '这个名字会被智能体当成指令来读，请先改画布标题再存。' }
      ])
      expect(posted(f)).toEqual([])
    }
  )

  it('takes a file of such a name that the user attaches', async () => {
    const f = await prepared()
    f.kt.replies.set(`POST ${sentTo('AGENTS.md', 'attachments')}`, { value: { success: true } })
    expect((await save(f, 'AGENTS.md', 'attachments')).status).toBe(200)
  })

  it.each(['.mcp.json', 'nul.md', 'a.'])('saves nothing under the name %s', async (name) => {
    const f = await prepared(WORK_DIR, 'zh-CN')
    const reply = await save(f, name, '.')
    expect(reply.status).toBe(404)
    expect((await reply.json()) as { detail: string }).toEqual({
      detail: expect.stringContaining('不能用这个文件名存')
    })
    expect(posted(f)).toEqual([])
  })

  it('saves no file of an agent that works outside the project, in either folder', async () => {
    const f = await prepared(`${DRIVE}/elsewhere`)
    for (const folder of ['.', 'attachments']) {
      const reply = await save(f, 'a.md', folder)
      expect([folder, reply.status, await reply.json()]).toEqual([
        folder,
        404,
        {
          detail:
            'This agent does not work in the folder of this project, so no file is saved there.'
        }
      ])
    }
    expect(posted(f)).toEqual([])
  })

  it('saves no file of an agent that works in a folder of the project whose attachments lead out', async () => {
    const f = await prepared(`${WORK_DIR}/part`)
    const { vol } = await import('memfs')
    vol.rmSync(`${WORK_DIR}/part/attachments`, { recursive: true, force: true })
    vol.symlinkSync(`${DRIVE}/elsewhere`, `${WORK_DIR}/part/attachments`)
    const reply = await save(f, 'a.md', 'attachments')
    expect([reply.status, await reply.json()]).toEqual([
      404,
      { detail: 'The attachments folder leads out of this project.' }
    ])
    expect(posted(f)).toEqual([])
  })

  it('saves a file in the attachments of an agent that works in a folder of the project', async () => {
    const f = await prepared(`${WORK_DIR}/part`)
    f.kt.replies.set(`POST ${sentTo('a.md', 'attachments')}`, { value: { success: true } })
    expect((await save(f, 'a.md', 'attachments')).status).toBe(200)
    expect(posted(f).map(({ path: at }) => at)).toEqual([sentTo('a.md', 'attachments')])
  })

  it('says in Chinese why the agent of MagicPot is not added twice', async () => {
    const f = await prepared(WORK_DIR, 'zh-CN')
    const reply = await f.post(`${ACTIVE}/creatures`, { name: 'two', config_path: 'magicpot' })
    expect([reply.status, await reply.json()]).toEqual([
      404,
      {
        detail:
          '一个对话里只能有一个 MagicPot 智能体。想再开一个，请新建对话；想加别的智能体，先安装带智能体的扩展包。'
      }
    ])
    expect(posted(f)).toEqual([])
  })

  it('translates what the policy refuses, and leaves it for another language', async () => {
    for (const [language, detail] of [
      ['zh-CN', '消息是空的。'],
      ['en', 'The message is empty.']
    ] as const) {
      const f = await prepared(WORK_DIR, language)
      const reply = await f.post(`${ROOT}/input`, { content: ' ' })
      expect(await reply.json()).toEqual({ detail })
    }
  })
})

describe('KtPanelGateway and what the tools of an agent show', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const NOTES = `${ROOT}/memory`
  const FORMER = { name: 'other-project', folder: `${DRIVE}/elsewhere/other-project`, notes: 3 }
  const notes = (former: unknown) => ({ notes: [], gone: [], team: false, kept: { former } })
  const prepared = async (memory: unknown, language = 'zh-CN'): Promise<Fixture> => {
    const f = await fixture({ language })
    const { vol } = await import('memfs')
    vol.mkdirSync(WORK_DIR, { recursive: true })
    Object.assign(f.kt.sessions.get(SESSION)!.creatures[0]!, { pwd: WORK_DIR })
    f.kt.replies.set(`GET ${NOTES}`, { value: memory })
    f.kt.replies.set(`GET ${ROOT}/command-inventory`, {
      value: {
        commands: [{ name: 'memory', aliases: ['scratchpad', 'pad'], source: 'builtin' }],
        skills: []
      }
    })
    f.kt.replies.set(`POST ${ROOT}/command`, { value: { output: 'the list' } })
    f.kt.replies.set(`POST ${ROOT}/input`, { value: { status: 'sent' } })
    return f
  }
  const ran = (f: Fixture) =>
    f.kt.requests.filter(
      ({ method, path: at }) => method === 'POST' && /\/(command|input)$/.test(at)
    )
  const REFUSED =
    '这个项目还没有自己的笔记。KohakuTerrarium 会连同其他已经不在的项目留下的笔记一起列出来，所以这里不显示；等本项目有了自己的笔记就能看。'

  it('shows the notes when they name no other project', async () => {
    const f = await prepared(notes([]))
    const reply = await f.request(NOTES)
    expect([reply.status, await reply.json()]).toEqual([200, notes([])])
  })

  it.each([
    ['a project that is gone', notes([FORMER])],
    ['no such field', { notes: [], kept: {} }],
    ['another kind of thing', notes('x')],
    ['no answer it knows', { entries: [] }]
  ])('refuses them whole with %s, and names nothing of it', async (_what, memory) => {
    const f = await prepared(memory)
    const reply = await f.request(NOTES)
    const text = await reply.text()
    expect([reply.status, JSON.parse(text)]).toEqual([403, { detail: REFUSED }])
    expect(text).not.toContain('other-project')
  })

  it('refuses the list of a command the same way, typed or asked for', async () => {
    const f = await prepared(notes([FORMER]))
    for (const [url, body] of [
      [`${ROOT}/command`, { command: 'memory', args: '' }],
      [`${ROOT}/input`, { content: '/memory' }],
      [`${ROOT}/input`, { content: '/pad ""' }]
    ] as const) {
      const reply = await f.post(url, body)
      expect([url, reply.status, await reply.json()]).toEqual([url, 403, { detail: REFUSED }])
    }
    expect(ran(f)).toEqual([])
    // A note by its name lists no other project.
    expect((await f.post(`${ROOT}/command`, { command: 'memory', args: 'show' })).status).toBe(200)
  })

  it('runs the list when it names no other project', async () => {
    const f = await prepared(notes([]))
    expect((await f.post(`${ROOT}/command`, { command: 'memory', args: '' })).status).toBe(200)
    expect(ran(f)).toHaveLength(1)
  })

  it.each(['memory', 'working-dir', 'env', 'summary'])(
    'reads nothing of another project: %s',
    async (what) => {
      const f = await prepared(notes([]))
      const at =
        what === 'summary'
          ? `/api/sessions/${OTHER_SESSION}/summary`
          : `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/${what}`
      const reply = await f.request(at)
      expect(reply.status).toBe(404)
      expect(f.kt.requests.filter(({ path: asked }) => asked.startsWith(at))).toEqual([])
    }
  )

  it('shows no notes of an agent that works outside the project', async () => {
    const f = await prepared(notes([]))
    Object.assign(f.kt.sessions.get(SESSION)!.creatures[0]!, { pwd: `${DRIVE}/another/project` })
    const reply = await f.request(NOTES)
    expect(reply.status).toBe(404)
    expect(f.kt.requests.filter(({ path: at }) => at === NOTES)).toEqual([])
  })

  it('shows the variables of an agent only when no password of MagicPot is among them', async () => {
    const f = await prepared(notes([]))
    const password = 'aaaabbbbccccdddd'
    Object.assign(f.firstRun, {
      redact: (text: string) => text.split(password).join('[REDACTED]')
    })
    const at = `GET ${ROOT}/env`
    const plain = { pwd: WORK_DIR, env: { PATH: 'x', MAGICPOT_KT_MODEL_URL: 'http://127.0.0.1:1' } }
    f.kt.replies.set(at, { value: plain })
    const shown = await f.request(`${ROOT}/env`)
    expect([shown.status, await shown.json()]).toEqual([200, plain])
    // Under a name that says nothing, as a filter by names would let through.
    f.kt.replies.set(at, { value: { pwd: WORK_DIR, env: { HARMLESS: `x=${password}` } } })
    const held = await f.request(`${ROOT}/env`)
    const text = await held.text()
    expect([held.status, JSON.parse(text)]).toEqual([
      403,
      { detail: '这个智能体的环境变量里带着 MagicPot 的口令，所以这里不显示。' }
    ])
    expect(text).not.toContain(password)
  })

  it('passes what is read of the whole installation as it is', async () => {
    const f = await prepared(notes([]))
    for (const at of [
      '/api/studio/packages?with_missing=true',
      '/api/settings/module-defaults',
      '/api/settings/compact-model',
      '/api/settings/codex-usage',
      '/api/settings/prices?model=a'
    ]) {
      f.kt.replies.set(`GET ${at}`, { value: { said: at } })
      const reply = await f.request(at)
      expect([at, reply.status, await reply.json()]).toEqual([at, 200, { said: at }])
    }
  })

  it('says why, in the language of the page, and asks KohakuTerrarium nothing', async () => {
    const f = await prepared(notes([]))
    const asked = f.kt.requests.length
    const reply = await f.request('/api/audit')
    expect([reply.status, await reply.json()]).toEqual([
      404,
      { detail: 'MagicPot 里不提供安全检查。这里什么都没有检查过，不代表没有问题。' }
    ])
    expect(f.kt.requests).toHaveLength(asked)
  })
})

describe('KtPanelGateway and the tab of a channel', () => {
  const prepared = async (language?: string) => {
    const f = await fixture(language === undefined ? {} : { language })
    Object.assign(f.kt.sessions.get(SESSION)!, { channels: [{ name: 'team', type: 'broadcast' }] })
    Object.assign(f.kt.sessions.get(OTHER_SESSION)!, { channels: [{ name: 'team' }] })
    return f
  }
  const tab = (session: string, channel: string, rest = '') =>
    `/api/sessions/${session}/creatures/${encodeURIComponent(`ch:${channel}`)}/history${rest}`

  it('passes on the history of a channel of the conversation', async () => {
    const f = await prepared()
    for (const rest of ['?stream=channel&limit=2', '/detail?stream=channel&ref=1&history_id=h']) {
      const at = tab(SESSION, 'team', rest)
      f.kt.replies.set(`GET ${at}`, { value: { messages: [rest] } })
      const reply = await f.request(at)
      expect([reply.status, await reply.json()]).toEqual([200, { messages: [rest] }])
    }
  })

  it('reads no channel that the conversation does not have', async () => {
    const f = await prepared('zh-CN')
    const reply = await f.request(tab(SESSION, 'other'))
    expect([reply.status, await reply.json()]).toEqual([
      404,
      { detail: '这个对话里没有这个频道。' }
    ])
    expect(f.kt.requests.filter(({ path: at }) => at.includes('history'))).toEqual([])
  })

  it('reads no channel of a conversation of another project', async () => {
    const f = await prepared()
    expect((await f.request(tab(OTHER_SESSION, 'team'))).status).toBe(404)
    expect(f.kt.requests.filter(({ path: at }) => at.includes('history'))).toEqual([])
  })
})

describe('KtPanelGateway and what is told of the files of the computer', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const prepared = async (): Promise<Fixture> => {
    const f = await fixture({ language: 'zh-CN' })
    const { vol } = await import('memfs')
    for (const place of [`${WORK_DIR}/src`, `${DRIVE}/elsewhere`])
      vol.mkdirSync(place, { recursive: true })
    vol.writeFileSync(`${WORK_DIR}/src/a.ts`, 'x')
    vol.writeFileSync(`${DRIVE}/elsewhere/other.txt`, 'x')
    Object.assign(f.kt.sessions.get(SESSION)!.creatures[0]!, { pwd: WORK_DIR })
    f.kt.replies.set(`POST ${ROOT}/input`, { value: { status: 'sent' } })
    return f
  }

  it('tells of an open file of the project, and of no other', async () => {
    const f = await prepared()
    const page = pageFor(f.gateway)
    await page.opened
    const send = async (viewing: unknown, event_id: string) => {
      const before = f.kt.wsMessages.length
      page.send({ type: 'input', content: 'hi', viewing, event_id })
      await expect.poll(() => f.kt.wsMessages.length).toBe(before + 1)
      return f.kt.wsMessages.at(-1)!.value as { viewing?: unknown }
    }
    for (const [at, path_] of ['src/a.ts', 'src/gone.ts', `${WORK_DIR}/src/a.ts`].entries())
      expect((await send({ path: path_, lines: [1, 1], text: 'x' }, `in${at}`)).viewing).toEqual({
        path: path_,
        lines: [1, 1],
        text: 'x'
      })
    expect((await send({}, 'none')).viewing).toEqual({})
    for (const [at, viewing] of [
      { path: `${DRIVE}/elsewhere/other.txt`, text: 'secret' },
      { path: '../../elsewhere/other.txt' },
      { path: 'src/a.ts', machine: 'other' }
    ].entries()) {
      const sent = await send(viewing, `out${at}`)
      expect('viewing' in sent).toBe(false)
      expect(JSON.stringify(sent)).not.toContain('secret')
    }
    const notices = page.frames.filter((frame) => JSON.stringify(frame).includes('不在本项目里'))
    // The first two name one file: it is said once for it, and once for that of the other computer.
    expect(notices).toHaveLength(2)
    // Once for one file.
    await send({ path: `${DRIVE}/elsewhere/other.txt` }, 'again')
    expect(
      page.frames.filter((frame) => JSON.stringify(frame).includes('不在本项目里'))
    ).toHaveLength(2)
  })

  it('gives the users of a server their files only inside the project and MagicPot’s own', async () => {
    const f = await prepared()
    const { vol } = await import('memfs')
    vol.mkdirSync(`${DRIVE}/trusted/packages/p`, { recursive: true })
    vol.writeFileSync(`${DRIVE}/trusted/packages/p/config.yaml`, 'x')
    vol.writeFileSync(`${WORK_DIR}/config.yaml`, 'x')
    const user = (path_: string) => ({ name: 'c', kind: 'creature', path: path_ })
    f.kt.replies.set('GET /api/settings/mcp/mine/usage', {
      value: [
        user(`${WORK_DIR}/config.yaml`),
        user(`${DRIVE}/trusted/packages/p/config.yaml`),
        user(`${DRIVE}/elsewhere/other.txt`),
        user('D:/another/config.yaml')
      ]
    })
    const shown = (await (await f.request('/api/settings/mcp/mine/usage')).json()) as {
      path: string
    }[]
    expect(shown.map((one) => one.path)).toEqual([
      `${WORK_DIR}/config.yaml`,
      `${DRIVE}/trusted/packages/p/config.yaml`,
      'other.txt #1',
      'config.yaml #2'
    ])
  })
})

describe('KtPanelGateway and what of a preference or a team it cannot pass on', () => {
  const PREFS = '/api/settings/ui-prefs'
  const LIST = '/api/extensions/ui'
  const said = (page: ReturnType<typeof pageFor>): string => JSON.stringify(page.frames)

  it('keeps the clean preferences, saves them, and says nothing of those it does not keep', async () => {
    const f = await fixture({ language: 'zh-CN' })
    f.kt.replies.set(`POST ${PREFS}`, { value: { values: { theme: 'dark', zoom: 1.5 } } })
    const save = (values: Record<string, unknown>) => f.post(PREFS, { values })
    // Nothing that names a folder reaches KohakuTerrarium, whatever it is nested in.
    const saved = await save({
      theme: 'dark',
      zoom: 1.5,
      recent: 'D:/other',
      'C:/a/key': 1,
      inside: JSON.stringify({ recent: ['E:\\x'] }),
      list: [{ at: '/home/someone/x' }],
      'kt.newSession.workdir._same_origin._anonymous': { here: 'D:/other' }
    })
    expect(saved.status).toBe(200)
    expect(f.kt.requests.at(-1)!.body).toEqual({ values: { theme: 'dark', zoom: 1.5 } })
    // What KohakuTerrarium kept comes back as the page gets it.
    expect(await saved.json()).toEqual({ values: { theme: 'dark', zoom: 1.5 } })
    // The page is told nothing of what was left out, before or after a conversation is shown.
    const page = pageFor(f.gateway)
    await page.opened
    await save({ recent: 'D:/other', theme: 'light' })
    await save({ 'C:/a/key': 1 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(said(page)).not.toMatch(/没有保存|Not saved/)
    // What is worth a word is still said: an extension left out of the list.
    f.kt.replies.set(`GET ${LIST}`, {
      value: {
        packages: [
          {
            package: 'away',
            dev_url: 'https://example.com/a.js',
            enabled: true,
            error: null,
            contributes: []
          }
        ]
      }
    })
    expect((await f.request(LIST)).status).toBe(200)
    await expect.poll(() => said(page)).toContain('扩展包 away 指向本机以外的开发地址，没有显示。')
  })

  it('wires one agent to a channel where KohakuTerrarium can, and says so where not', async () => {
    const f = await fixture({ language: 'zh-CN' })
    const at = `/api/sessions/topology/${SESSION}/merge/${SESSION}`
    const asked = `${at}?channel=team&creature=${CREATURE}&direction=listen`
    f.kt.replies.set(`POST ${asked}`, { value: { session_id: SESSION, merged: true } })
    expect((await f.post(asked, {})).status).toBe(200)
    expect(f.kt.requests.some((one) => one.path === asked)).toBe(true)
    for (const [query, status] of [
      ['channel=team&creature=nobody&direction=listen', 404],
      [`channel=team&creature=${CREATURE}&direction=both`, 400],
      [`creature=${CREATURE}&direction=listen`, 400],
      ['channel=$%7BX%7D', 400]
    ] as const) {
      const before = f.kt.requests.filter(({ method }) => method === 'POST').length
      expect([query, (await f.post(`${at}?${query}`, {})).status]).toEqual([query, status])
      expect(f.kt.requests.filter(({ method }) => method === 'POST')).toHaveLength(before)
    }
    Object.assign(f.firstRun, { mergeByCreature: false })
    const refused = await f.post(asked, {})
    expect([refused.status, await refused.json()]).toEqual([
      404,
      { detail: '当前版本的 KohakuTerrarium 不能把另一个对话里的某一个智能体单独接进频道。' }
    ])
  })

  it('offers no /spawn where it would make an agent that nobody sees', async () => {
    const f = await fixture({ language: 'zh-CN' })
    Object.assign(f.firstRun, { spawnJoins: false })
    f.kt.replies.set(`GET ${ROOT}/command-inventory`, {
      value: {
        commands: [
          { name: 'spawn', source: 'builtin', aliases: [] },
          { name: 'status', source: 'builtin', aliases: [] }
        ],
        skills: []
      }
    })
    const listed = (await (await f.request(`${ROOT}/command-inventory`)).json()) as {
      commands: { name: string }[]
    }
    expect(listed.commands.map((one) => one.name)).toEqual(['status'])
    const WHY =
      '当前版本的 KohakuTerrarium 里，/spawn 建出的智能体会落在看不见、停不掉的单独会话里，这里不可用。'
    const run = await f.post(`${ROOT}/command`, { command: 'spawn', args: 'x' })
    expect([run.status, await run.json()]).toEqual([404, { detail: WHY }])
    const typed = await f.post(`${ROOT}/input`, { content: '/spawn x' })
    expect([typed.status, await typed.json()]).toEqual([404, { detail: WHY }])
    expect(f.kt.requests.filter(({ path: asked }) => /\/(command|input)$/.test(asked))).toEqual([])
  })
})

describe('KtPanelGateway and a part of a file', () => {
  const FILE = `${WORK_DIR}/sound.mp3`
  const AT = `/api/files/raw?${new URLSearchParams({ path: path.resolve(WORK_DIR, FILE) })}`
  const prepared = async () => {
    const f = await fixture()
    const { vol } = await import('memfs')
    vol.mkdirSync(WORK_DIR, { recursive: true })
    vol.writeFileSync(FILE, 'x')
    return f
  }
  const read = (f: Awaited<ReturnType<typeof fixture>>, range?: string) =>
    f.request(`/api/files/raw?${new URLSearchParams({ path: FILE })}`, {
      headers: range === undefined ? {} : { range }
    })

  it('asks KohakuTerrarium for the part that the page asks for, and hands it on', async () => {
    const f = await prepared()
    f.kt.replies.set(`GET ${AT}`, {
      status: 206,
      bytes: PNG,
      headers: {
        'content-type': 'audio/mpeg',
        'content-range': 'bytes 0-3/9',
        'accept-ranges': 'bytes',
        'content-disposition': 'attachment; filename="sound.mp3"'
      }
    })
    const reply = await read(f, 'bytes=0-3')
    expect(f.kt.requests.at(-1)).toEqual(expect.objectContaining({ range: 'bytes=0-3' }))
    expect([
      reply.status,
      reply.headers.get('content-range'),
      reply.headers.get('accept-ranges'),
      reply.headers.get('content-disposition')
    ]).toEqual([206, 'bytes 0-3/9', 'bytes', 'attachment; filename="sound.mp3"'])
  })

  it('hands on that there is no such part, and asks for none that it cannot read', async () => {
    const f = await prepared()
    f.kt.replies.set(`GET ${AT}`, { status: 416, headers: { 'content-range': 'bytes */1' } })
    const beyond = await read(f, 'bytes=5-')
    expect([beyond.status, beyond.headers.get('content-range')]).toEqual([416, 'bytes */1'])
    const before = f.kt.requests.length
    for (const wrong of ['bytes=a-b', 'items=0-1', `bytes=${'0-1,'.repeat(80)}0-1`])
      expect((await read(f, wrong)).status).toBe(400)
    expect(f.kt.requests).toHaveLength(before)
  })
})

describe('KtPanelGateway and the version of KohakuTerrarium', () => {
  it('says the version of the source where KohakuTerrarium finds none', async () => {
    const f = await fixture()
    const at = '/api/catalog/server-info/diagnostics'
    for (const [theirs, shown] of [
      ['unknown', '2.2.7'],
      ['9.9.9', '9.9.9']
    ] as const) {
      f.kt.replies.set(`GET ${at}`, { value: { version: theirs } })
      expect(await (await f.request(at)).json()).toEqual(
        expect.objectContaining({ version: shown })
      )
    }
  })
})

describe('KtPanelGateway and the screens of extension packages', () => {
  const LIST = '/api/extensions/ui'
  const near = { package: 'near', sdk: '^1', enabled: true, error: null, contributes: [] }
  const away = { ...near, package: 'away', dev_url: 'https://example.com/a.js' }
  const prepared = async () => {
    const f = await fixture({ language: 'zh-CN' })
    f.kt.replies.set(`GET ${LIST}`, { value: { packages: [{ ...near, entry: 'x' }, away] } })
    return f
  }
  const put = (f: Awaited<ReturnType<typeof fixture>>, name: string, body: unknown) =>
    f.request(`${LIST}/${name}`, { method: 'PUT', body: JSON.stringify(body) })

  it('lists them, and says once which one it leaves out, without its address', async () => {
    const f = await prepared()
    for (let time = 0; time < 2; time += 1)
      expect(await (await f.request(LIST)).json()).toEqual({ packages: [near] })
    const page = pageFor(f.gateway)
    await page.opened
    const notes = () =>
      page.frames.filter((frame) => JSON.stringify(frame).includes('指向本机以外的开发地址'))
    await expect.poll(() => notes().length).toBe(1)
    expect(JSON.stringify(notes())).toContain('扩展包 away')
    expect(JSON.stringify(page.frames)).not.toContain('example.com')
    await f.request(LIST)
    expect(notes()).toHaveLength(1)
  })

  it('switches one that it lists, and no other', async () => {
    const f = await prepared()
    f.kt.replies.set(`PUT ${LIST}/near`, {
      value: { packages: [{ ...near, enabled: false }, away] }
    })
    const reply = await put(f, 'near', { enabled: false })
    expect([reply.status, await reply.json()]).toEqual([
      200,
      { packages: [{ ...near, enabled: false }] }
    ])
    const writes = () => f.kt.requests.filter(({ method }) => method === 'PUT')
    expect(writes().map(({ body }) => body)).toEqual([{ enabled: false }])
    for (const [name, body, status] of [
      ['away', { enabled: true }, 404],
      ['nobody', { enabled: true }, 404],
      ['near', { enabled: 'yes' }, 400],
      ['near', { enabled: true, more: 1 }, 400],
      ['near', {}, 400]
    ] as const)
      expect([name, (await put(f, name, body)).status]).toEqual([name, status])
    expect(writes()).toHaveLength(1)
  })
})

describe('KtPanelGateway stopping one task', () => {
  const STOP = `${ROOT}/tasks/mcp_call_1/stop`
  const PROMOTE = `${ROOT}/promote/mcp_call_1`
  const SAID = 'CANCELLED-BY-THE-USER'
  const started = async (answer: { value: unknown; status?: number } | undefined = undefined) => {
    const f = await fixture()
    Object.assign(f.firstRun, { turnEvents: false })
    f.kt.replies.set(`POST ${ROOT}/input`, { value: { status: 'sent' } })
    f.kt.replies.set(
      `POST ${STOP}`,
      answer ?? { value: { status: 'cancelled', job_id: 'mcp_call_1' } }
    )
    f.kt.replies.set(`POST ${PROMOTE}`, { value: { status: 'promoted' } })
    await (await f.post(`${ROOT}/input`, { message: 'go' })).text()
    f.kt.send({ type: 'activity', activity_type: 'processing_start', source: NAME })
    await vi.waitFor(() => expect(f.canvasCalls.has(CREATURE)).toBe(true))
    const stops = (): number => f.kt.requests.filter(({ path }) => path === STOP).length
    return { f, stops }
  }
  const heard = {
    type: 'activity',
    activity_type: 'tool_error',
    source: NAME,
    job_id: 'mcp_call_1',
    detail: `ERROR: ${SAID}`,
    final_state: 'error'
  }

  it('cancels the canvas call first, and passes the stop on once that was heard', async () => {
    const { f, stops } = await started()
    f.cancelSays.set('mcp_call_1', SAID)
    const reply = f.post(STOP)
    await vi.waitFor(() => expect(f.cancels).toEqual([`${CREATURE} mcp_call_1`]))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(stops()).toBe(0)
    f.kt.send(heard)
    expect(await (await reply).json()).toEqual({ status: 'cancelled', job_id: 'mcp_call_1' })
    expect(stops()).toBe(1)
  })

  it('passes the stop on after a short while where nothing is heard', async () => {
    const { f, stops } = await started()
    f.cancelSays.set('mcp_call_1', SAID)
    const reply = await f.post(STOP)
    expect(reply.status).toBe(200)
    await reply.text()
    expect(stops()).toBe(1)
  })

  it('answers as cancelled where KohakuTerrarium holds the task for ended already', async () => {
    const { f } = await started({
      status: 404,
      value: { detail: 'Task not found or already completed: mcp_call_1' }
    })
    f.cancelSays.set('mcp_call_1', SAID)
    const reply = await f.post(STOP)
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual({ status: 'cancelled', job_id: 'mcp_call_1' })
  })

  it('tells any other failure of KohakuTerrarium as it is', async () => {
    const { f } = await started({ status: 500, value: { detail: 'broken' } })
    f.cancelSays.set('mcp_call_1', SAID)
    const reply = await f.post(STOP)
    expect(reply.status).toBe(500)
    await reply.text()
  })

  it('only passes on the stop of a task that is no canvas call, also its failure', async () => {
    const { f, stops } = await started({
      status: 404,
      value: { detail: 'Task not found or already completed: mcp_call_1' }
    })
    const reply = await f.post(STOP)
    expect(reply.status).toBe(404)
    await reply.text()
    expect(stops()).toBe(1)
  })

  it('cancels nothing where a task is only moved to the background', async () => {
    const { f } = await started()
    f.cancelSays.set('mcp_call_1', SAID)
    const reply = await f.post(PROMOTE)
    expect(reply.status).toBe(200)
    await reply.text()
    expect(f.cancels).toEqual([])
  })

  it('cancels the canvas call of a task that was cancelled by another way', async () => {
    const { f } = await started()
    f.kt.send({ ...heard, job_id: 'mcp_call_2' })
    f.kt.send({ ...heard, final_state: 'interrupted' })
    f.kt.send({ ...heard, final_state: 'cancelled' })
    await vi.waitFor(() => expect(f.cancels).toEqual([`${CREATURE} mcp_call_1`]))
  })
})

describe('KtPanelGateway and the viewer of a saved conversation', () => {
  const OLD = '/api/sessions/old'
  const LIST = 'GET /api/sessions?offset=0&limit=500'
  type F = Awaited<ReturnType<typeof fixture>>
  const list = (f: F, pwd = WORK_DIR): void => {
    f.kt.replies.set(LIST, { value: { sessions: [{ name: 'old', pwd }], total: 1 } })
  }
  /** What the viewer of a conversation asks for, as the page sends it. */
  const READS = [
    '/history',
    '/history/main?paged=true&limit=400',
    '/history/main/detail?turn_index=3',
    '/summary',
    '/exchanges?limit=1',
    '/turns?limit=200',
    '/events?limit=200&types=a',
    '/timeline'
  ]
  const asked = (f: F): string[] => f.kt.requests.map(({ method, path }) => `${method} ${path}`)

  it('lets the page read a saved conversation of this project, closed as it is, and nothing else', async () => {
    const f = await fixture({ language: 'zh-CN' })
    f.options.confirm = vi.fn(async () => true)
    list(f)
    for (const read of READS) f.kt.replies.set(`GET ${OLD}${read}`, { value: { said: read } })
    for (const read of READS) {
      const reply = await f.request(`${OLD}${read}`)
      expect(reply.status, read).toBe(200)
      expect(await reply.json(), read).toEqual({ said: read })
    }
    // Each read is let through as it came, after the project was made sure of; nothing else went.
    const lookups = [
      'GET /api/sessions/active/old',
      'GET /api/sessions/open',
      'GET /api/sessions/open',
      LIST
    ]
    expect(asked(f)).toEqual(READS.flatMap((read) => [...lookups, `GET ${OLD}${read}`]))
    expect(f.profiles.set).not.toHaveBeenCalled()
    expect(f.options.confirm).not.toHaveBeenCalled()
    expect(f.kt.wsRequests).toEqual([])
  })

  it('reads none of a saved conversation of another project, and sends nothing of it', async () => {
    const f = await fixture({ language: 'zh-CN' })
    f.options.confirm = vi.fn(async () => true)
    list(f, `${DRIVE}/another/project`)
    for (const read of READS) f.kt.replies.set(`GET ${OLD}${read}`, { value: { said: read } })
    for (const read of READS) {
      const reply = await f.request(`${OLD}${read}`)
      expect(reply.status, read).toBe(404)
    }
    expect(
      asked(f).filter(
        (line) =>
          line.includes('/history') || /\/(summary|exchanges|turns|events|timeline)/.test(line)
      )
    ).toEqual([])
    expect(f.kt.requests.every(({ method }) => method === 'GET')).toBe(true)
    expect(f.profiles.set).not.toHaveBeenCalled()
  })

  it.each([
    ['GET', '/tree'],
    ['GET', '/diff?other=another'],
    ['GET', '/export'],
    ['GET', '/file?path=a'],
    ['GET', '/search/prepare'],
    ['POST', '/history'],
    ['POST', '/turns'],
    ['GET', '/history/main/other'],
    ['GET', '/history/main/detail/x'],
    ['GET', '/summary?node=other']
  ])(
    'still answers %s %s of a saved conversation of this project with nothing, sending nothing',
    async (method, read) => {
      const f = await fixture({ language: 'zh-CN' })
      list(f)
      const reply = await f.request(`${OLD}${read}`, { method })
      expect(reply.status).toBe(404)
      expect(await reply.json()).toEqual({ detail: 'MagicPot 里不提供这个功能。' })
      expect(asked(f)).toEqual([])
    }
  )

  it.each([
    '/api/sessions/old%2F..%2Fanother/history',
    '/api/sessions/old%5Canother/history',
    '/api/sessions/old/history/..%2F..%2Fanother',
    '/api/sessions/old/history/..%2F..%2Fanother/detail',
    '/api/sessions/old/history%2Fmain'
  ])(
    'answers nothing where a name or a target has an encoded slash or dot in it: %s',
    async (path) => {
      const f = await fixture({ language: 'zh-CN' })
      list(f)
      const reply = await f.request(path)
      expect(reply.status).toBe(404)
      expect(asked(f)).toEqual([])
    }
  )
})

describe('KtPanelGateway and go-on of a conversation that was cut off', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const GO_ON = `${ROOT}/go-on`
  const goOns = (f: Fixture): unknown[] =>
    f.kt.requests.filter(({ path }) => path.endsWith('/go-on')).map(({ body }) => body)
  /** A conversation ready for a turn, as the page has it when it shows the question of going on. */
  const ready = async (): Promise<Fixture> => {
    const f = await fixture()
    const prepared = await f.post(`${ROOT}/model`, { model: 'magicpot/Local model' })
    expect(prepared.status).toBe(200)
    await prepared.text()
    f.kt.replies.set(`POST ${GO_ON}`, { value: { status: 'completed' } })
    return f
  }

  it('passes go-on to KohakuTerrarium with the way to a model laid', async () => {
    const f = await ready()
    const reply = await f.post(GO_ON, { more: true })
    expect(reply.status).toBe(200)
    expect(goOns(f)).toEqual([{ more: true }])
    const accepted = await modelRequest(f.firstRun.relay)
    expect(accepted.status).toBe(200)
    await accepted.text()
  })

  it.each([
    ['nothing', {}],
    ['more: false', { more: false }],
    ['more: true', { more: true }]
  ])('forwards a body of %s as it was, and nothing of its own', async (_, body) => {
    const f = await ready()
    expect((await f.post(GO_ON, body)).status).toBe(200)
    expect(goOns(f)).toEqual([body])
  })

  it.each([
    ['a field it does not know', { more: true, model: 'x' }],
    ['more as text', { more: 'true' }],
    ['more as a number', { more: 1 }],
    ['a target of a turn', { target: { event_id: 'e' } }],
    ['text', 'more'],
    ['a list', [true]]
  ])('refuses a body of %s, and sends KohakuTerrarium nothing', async (_, body) => {
    const f = await ready()
    const reply =
      typeof body === 'string'
        ? f.request(GO_ON, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body
          })
        : f.post(GO_ON, body)
    expect((await reply).status).toBe(400)
    expect(goOns(f)).toEqual([])
  })

  it('refuses go-on of a conversation of another project, and sends KohakuTerrarium nothing', async () => {
    const f = await ready()
    const reply = await f.post(
      `/api/sessions/${OTHER_SESSION}/creatures/${OTHER_CREATURE}/go-on`,
      {}
    )
    expect(reply.status).toBe(404)
    expect(goOns(f)).toEqual([])
  })

  it('knows nothing of GET go-on', async () => {
    const f = await ready()
    expect((await f.request(GO_ON, { method: 'GET' })).status).toBe(404)
    expect(goOns(f)).toEqual([])
  })
})

describe('KtPanelGateway and the go-on of all that one restart cut off', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const ALL = `/api/sessions/${SESSION}/go-on`
  const SECOND = 'general_0000bbbb'
  const RESTART = '9f3a1c0d7e5b2a48'
  const ID = `cut_off:${RESTART}`
  const ELSEWHERE = `${DRIVE}/another/creature`
  type Member = Session['creatures'][number] & {
    turn: { cut_off: boolean; restart: { id: string; at: number; crashed: boolean } }
  }
  const goOns = (f: Fixture): unknown[] =>
    f.kt.requests.filter(({ path }) => path === ALL).map(({ body }) => body)
  /** Two members of the conversation, both cut off by one restart, both asking before a turn. */
  const cutOff = async (answers: boolean[]): Promise<Fixture> => {
    const f = await fixture({ language: 'zh-CN' })
    const session = sessionValue()
    session.config_path = ELSEWHERE
    const turn = { cut_off: true, restart: { id: RESTART, at: 1, crashed: false } }
    session.creatures[0] = { ...session.creatures[0]!, config_ref: ELSEWHERE, turn } as Member
    session.creatures.push({
      creature_id: SECOND,
      name: 'second',
      is_processing: false,
      model: SECOND,
      config_ref: ELSEWHERE,
      turn
    } as Member)
    f.kt.sessions.set(SESSION, session)
    const asking = { asks: false, whose: 'start', settings: true }
    f.kt.replies.set(`GET ${ROOT}/asking`, { value: asking })
    f.kt.replies.set(`GET /api/sessions/${SESSION}/creatures/${SECOND}/asking`, { value: asking })
    f.kt.replies.set(`POST ${ALL}`, { value: { going: ['alice', 'second'] } })
    f.options.confirm = vi.fn(async () => answers.shift() ?? false)
    return f
  }

  it('asks of each member that was cut off, and sends the one go-on for all of them', async () => {
    const f = await cutOff([true, true])
    const reply = await f.post(ALL, { id: ID })
    expect(reply.status).toBe(200)
    expect(await reply.json()).toEqual({ going: ['alice', 'second'] })
    expect(f.options.confirm).toHaveBeenCalledTimes(2)
    expect(goOns(f)).toEqual([{ id: ID }])
  })

  it('sends nothing when one of them is not agreed with', async () => {
    const f = await cutOff([true, false])
    const reply = await f.post(ALL, { id: ID })
    expect(reply.status).toBe(403)
    expect(await reply.text()).toContain('不会问你')
    expect(f.options.confirm).toHaveBeenCalledTimes(2)
    expect(goOns(f)).toEqual([])
  })

  it('goes only with the members of that one restart, and asks nothing of the others', async () => {
    const f = await cutOff([true])
    const second = f.kt.sessions.get(SESSION)!.creatures[1]! as Member
    second.turn = { ...second.turn, restart: { id: '0000000000000000', at: 1, crashed: false } }
    expect((await f.post(ALL, { id: ID })).status).toBe(200)
    expect(f.options.confirm).toHaveBeenCalledTimes(1)
    expect(goOns(f)).toEqual([{ id: ID }])
  })

  it('refuses the id of no member, asking nothing and sending nothing', async () => {
    const f = await cutOff([true, true])
    expect((await f.post(ALL, { id: 'cut_off:1111111111111111' })).status).toBe(404)
    expect(f.options.confirm).not.toHaveBeenCalled()
    expect(goOns(f)).toEqual([])
  })

  it('refuses a body that is not that one id, and sends nothing', async () => {
    const f = await cutOff([true, true])
    expect((await f.post(ALL, { id: 'abc' })).status).toBe(400)
    expect((await f.post(ALL, { id: ID, more: true })).status).toBe(400)
    expect(f.options.confirm).not.toHaveBeenCalled()
    expect(goOns(f)).toEqual([])
  })

  it('refuses the whole conversation of another project, and sends nothing', async () => {
    const f = await cutOff([true, true])
    expect((await f.post(`/api/sessions/${OTHER_SESSION}/go-on`, { id: ID })).status).toBe(404)
    expect(f.options.confirm).not.toHaveBeenCalled()
    expect(goOns(f)).toEqual([])
  })

  it('knows nothing of GET of it', async () => {
    const f = await cutOff([true, true])
    expect((await f.request(ALL, { method: 'GET' })).status).toBe(404)
    expect(goOns(f)).toEqual([])
  })
})
