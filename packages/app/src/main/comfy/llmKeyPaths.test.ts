/**
 * The two places where MagicPot gives ComfyUI a workflow. The quick app panel, the canvas and the
 * Photoshop live generation send through `ComfyHttpCli`, batches through `ComfyBatchHttpClient`.
 */
import http from 'node:http'
import os from 'node:os'
import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Workflow } from '@shared/comfy/types'

// Never a real key.
const KEY = 'sk-fake-0123456789abcdef'

// What this computer has set as its proxy is no part of the test.
const { systemProxy } = vi.hoisted(() => ({
  systemProxy: vi.fn(async (): Promise<string | undefined> => undefined)
}))
vi.mock('./systemProxy', () => ({ readSystemHttpProxy: systemProxy }))

vi.mock('ws', () => ({ WebSocket: vi.fn() }))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: vi.fn(() => ({})) }))
vi.mock('../config/config', () => ({
  getConfig: vi.fn(() => ({
    llm_config: { api_profiles: [{ api_key: 'sk-fake-0123456789abcdef' }] }
  }))
}))

import { ComfyBatchHttpClient } from './batchHttp'
import { ComfyHttpCli } from './http'
import { sameMachine } from './comfySameMachine'
import { ModelKeyComfyUnreachableError, ModelKeyConsentError, modelKeyGuard } from './llmKeyGuard'
import type { KeySendReason } from '@shared/api/svcModelKeyConsent'
import type { KeySendAllowance } from './llmKeyConsent'

/** A leave for whatever address the workflow names: these tests are about something else. */
const ANYWHERE = Object.assign([] as string[], { includes: () => true })

// Ports that `fetch` refuses, which this computer does hand out: a server of a test must not get one.
const REFUSED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080
])
const listen = async (server: http.Server): Promise<number> => {
  for (;;) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('no address')
    if (!REFUSED_PORTS.has(address.port)) return address.port
    await new Promise((resolve) => server.close(resolve))
  }
}

const servers: http.Server[] = []
const serve = async (handler: http.RequestListener): Promise<string> => {
  const server = http.createServer(handler)
  servers.push(server)
  return `http://127.0.0.1:${await listen(server)}`
}

const chunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(zlib.crc32(body), body.length + 4)
  return out
}
/** A 1×1 picture with the prompt that ComfyUI writes into it. */
const picture = (prompt: unknown): Buffer => {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('tEXt', Buffer.from(`prompt\0${JSON.stringify(prompt)}`, 'latin1')),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))),
    chunk('IEND', Buffer.alloc(0))
  ])
}

type Sent = { prompt: Record<string, { inputs: { base_url: string; api_key: string } }> }
let comfy = ''
let modelUrl = ''
const received: Sent[] = []
/** The memory that the fake ComfyUI reports, and the status it reports it with. */
let memory = os.totalmem()
let statsStatus = 200
const keys: string[] = []

beforeAll(async () => {
  comfy = await serve((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      const written = { '1': { class_type: 'LLM_api_loader', inputs: { api_key: KEY } } }
      if (request.url?.startsWith('/history/')) {
        response.end(JSON.stringify({ p: { prompt: [0, 'p', written], outputs: {} } }))
        return
      }
      // A LoRA preview: a picture that ComfyUI made and the user saved as one.
      if (request.url?.startsWith('/view?') || request.url?.startsWith('/pysssss/view/')) {
        response.setHeader('content-type', 'image/png')
        response.end(picture(written))
        return
      }
      if (request.url === '/system_stats') {
        response.statusCode = statsStatus
        response.end(JSON.stringify({ system: { os: process.platform, ram_total: memory } }))
        return
      }
      const sent = JSON.parse(body) as Sent & { prompt_id?: string }
      received.push(sent)
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ prompt_id: sent.prompt_id ?? 'given-by-comfy' }))
    })
  })
  modelUrl = await serve((request, response) => {
    keys.push(String(request.headers.authorization))
    response.end('ok')
  })
})

afterAll(async () => {
  await modelKeyGuard.close()
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
})

const workflow = (): Workflow =>
  ({
    '1': { class_type: 'LLM_api_loader', inputs: { base_url: `${modelUrl}/v1`, api_key: KEY } }
  }) as never

const call = (sent: Sent): Promise<number> => {
  const { base_url, api_key } = sent.prompt['1']!.inputs
  return new Promise((resolve) => {
    const request = http.request(
      new URL(`${base_url}/chat/completions`),
      { method: 'POST', headers: { authorization: `Bearer ${api_key}` }, agent: false },
      (response) => {
        response.resume()
        resolve(response.statusCode ?? 0)
      }
    )
    request.end('{}')
  })
}

const client = (): ComfyHttpCli =>
  new ComfyHttpCli(
    { use_remote_comfyui: false } as never,
    { env: {}, pathMap: {}, embeddedDefaults: {} } as never,
    { baseUrl: comfy }
  )

type Send = (given: Workflow, id?: string, keySend?: KeySendAllowance) => Promise<unknown>

const paths: Array<[string, Send]> = [
  [
    'the task queue (quick app panel and canvas)',
    (given, id, keySend) =>
      client().prompt({ prompt: given, client_id: 'c', prompt_id: id, keySend })
  ],
  [
    'Photoshop live generation',
    (given, _id, keySend) => client().prompt({ prompt: given, client_id: 'c', keySend })
  ],
  [
    'a batch',
    (given, id, keySend) =>
      new ComfyBatchHttpClient(comfy).prompt(given, 'c', id ?? 'batch-id', undefined, keySend)
  ]
]

/** What the user allowed for one run at the fake ComfyUI. */
const leave = (reason: KeySendReason): KeySendAllowance => ({
  standing: false,
  once: [{ comfyBaseUrl: comfy, reasons: [reason], modelConfigIds: [], destinations: ANYWHERE }]
})

describe('what comes back through the clients', () => {
  const file = { filename: 'a.png', subfolder: '', type: 'output' }

  it.each([
    ['ComfyHttpCli view', async () => Buffer.from(await client().view(file as never))],
    [
      'ComfyHttpCli viewResponse',
      async () => Buffer.from(await (await client().viewResponse(file as never)).arrayBuffer())
    ],
    [
      'ComfyHttpCli viewImage (LoRA preview)',
      async () => Buffer.from(await client().viewImage('loras/a.png'))
    ],
    ['ComfyHttpCli history', async () => Buffer.from(JSON.stringify(await client().history('p')))],
    [
      'batch view',
      async () => Buffer.from(await new ComfyBatchHttpClient(comfy).view(file as never))
    ],
    [
      'batch history',
      async () => Buffer.from(JSON.stringify(await new ComfyBatchHttpClient(comfy).history('p')))
    ]
  ])('holds no key: %s', async (_name, fetched) => {
    const bytes = await fetched()
    expect(bytes.length).toBeGreaterThan(20)
    expect(bytes.includes(KEY)).toBe(false)
  })
})

describe.each(paths)('the workflow that %s gives ComfyUI', (name, send) => {
  it('gives a ComfyUI that is not on this computer after all the key only with leave', async () => {
    memory = 1
    sameMachine.forget()
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const before = received.length
      await expect(send(workflow(), `elsewhere-${name}`)).rejects.toBeInstanceOf(
        ModelKeyConsentError
      )
      expect(received).toHaveLength(before)
      await send(workflow(), `elsewhere-${name}`, leave('remote'))
      expect(received.at(-1)!.prompt['1']!.inputs.api_key).toBe(KEY)
      warn.mockRestore()
    } finally {
      memory = os.totalmem()
      sameMachine.forget()
    }
  })

  it('sends nothing to a ComfyUI that does not say where it runs', async () => {
    statsStatus = 500
    sameMachine.forget()
    try {
      const before = received.length
      await expect(send(workflow(), `silent-${name}`)).rejects.toBeInstanceOf(
        ModelKeyComfyUnreachableError
      )
      expect(received).toHaveLength(before)
    } finally {
      statsStatus = 200
      sameMachine.forget()
    }
  })

  it('sends nothing to a ComfyUI that refuses to say where it runs', async () => {
    statsStatus = 401
    sameMachine.forget()
    try {
      const before = received.length
      await expect(send(workflow(), `untold-${name}`)).rejects.toBeInstanceOf(ModelKeyConsentError)
      expect(received).toHaveLength(before)
    } finally {
      statsStatus = 200
      sameMachine.forget()
    }
  })

  it('holds a passphrase that works until the task is over', async () => {
    const id = name.startsWith('Photoshop') ? undefined : `id-${name}`
    const given = workflow()
    const before = JSON.stringify(given)
    const submit = vi.spyOn(modelKeyGuard, 'submit')
    await send(given, id)
    // Judged by the instance that gets it, which after a failover is not the configured one.
    expect(submit.mock.calls.at(-1)![0].comfyBaseUrl.replace(/\/$/, '')).toBe(comfy)
    submit.mockRestore()
    const sent = received.at(-1)!
    expect(JSON.stringify(sent)).not.toContain(KEY)
    expect(sent.prompt['1']!.inputs.api_key).toMatch(/^mp-relay-/)
    expect(JSON.stringify(given)).toBe(before)
    keys.length = 0
    expect(await call(sent)).toBe(200)
    expect(keys).toEqual([`Bearer ${KEY}`])
    modelKeyGuard.end(id ?? 'given-by-comfy', true)
    expect(await call(sent)).toBe(401)
  })
})

describe('where the proxy of the system keeps ComfyUI from the relay', () => {
  it('is found by the guard that the application uses, which then sends nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // Nothing listens there, so that nothing gets through.
    systemProxy
      .mockResolvedValueOnce('http://127.0.0.1:1')
      .mockResolvedValueOnce('http://127.0.0.1:1')
    const send = (id: string, keySend?: KeySendAllowance) =>
      client().prompt({ prompt: workflow(), client_id: 'c', prompt_id: id, keySend })
    const before = received.length
    await expect(send('proxy-kept')).rejects.toThrow('system proxy')
    expect(received).toHaveLength(before)
    // Leave for this very reason is what lets it go.
    await send('proxy-allowed', leave('proxy'))
    expect(received.at(-1)!.prompt['1']!.inputs.api_key).toBe(KEY)
    warn.mockRestore()
  })
})
