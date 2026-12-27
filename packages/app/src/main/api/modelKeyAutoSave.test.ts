/**
 * From a result that ComfyUI made with a model key in it to the file that the automatic save of the
 * result list writes: fetched as the page fetches it, saved by the handler that the page calls.
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// Never a real key.
const KEY = 'sk-fake-0123456789abcdef'

const at = vi.hoisted(() => ({ comfy: '', memory: 0, root: '' }))

vi.unmock('fs')
vi.unmock('fs/promises')
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.mock('ws', () => ({ WebSocket: vi.fn() }))
vi.mock('electron', () => ({ app: { getPath: () => at.root }, dialog: {}, net: globalThis }))
// What this computer has set as its proxy is no part of the test.
vi.mock('../comfy/systemProxy', () => ({ readSystemHttpProxy: async () => undefined }))
vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => ({ env: {}, pathMap: { data: at.root }, embeddedDefaults: {} })
}))
vi.mock('../config/config', () => ({
  getConfig: () => ({
    llm_config: {
      api_profiles: [
        { api_key: 'sk-fake-0123456789abcdef', base_url: 'https://model.example.test/v1' }
      ]
    }
  })
}))
vi.mock('../comfy/comfyInstancePool', async (importOriginal) => {
  const { ComfyHttpCli } = await import('../comfy/http')
  const client = () =>
    new ComfyHttpCli(
      { use_remote_comfyui: false } as never,
      { env: {}, pathMap: {}, embeddedDefaults: {} } as never,
      { baseUrl: at.comfy }
    )
  const orderedAvailableInstances = async () => [
    { client: client(), profile: { baseUrl: at.comfy } }
  ]
  return {
    ...(await importOriginal<typeof import('../comfy/comfyInstancePool')>()),
    getComfyInstancePool: () => ({ orderedAvailableInstances, invalidate: () => undefined })
  }
})

import { ComfySvcImpl } from './svcComfyImpl'
import { HyperSvcImpl } from './svcHyperImpl'
import { ComfyHttpCli } from '../comfy/http'
import { sameMachine } from '../comfy/comfySameMachine'
import { modelKeyGuard } from '../comfy/llmKeyGuard'
import { forgetKeysForTests, onKeyWarning } from '../comfy/llmKeyOutput'
import type { KeySendAllowance } from '../comfy/llmKeyConsent'

const chunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(zlib.crc32(body), body.length + 4)
  return out
}
const picture = (prompt: string): Buffer =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
    chunk('tEXt', Buffer.from(`prompt\0${prompt}`, 'latin1')),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))),
    chunk('IEND', Buffer.alloc(0))
  ])
const video = (prompt: string): Buffer =>
  Buffer.concat([
    Buffer.from('\0\0\0\x18ftypmp42', 'latin1'),
    Buffer.from(JSON.stringify({ comment: prompt }), 'latin1')
  ])

/** The workflow that ComfyUI was given last, which it writes into what it makes. */
let written = ''
let server: http.Server

beforeAll(async () => {
  at.root = fs.mkdtempSync(path.join(os.tmpdir(), 'key-autosave-'))
  server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      if (request.url?.startsWith('/view?')) {
        const moving = request.url.includes('.mp4')
        response.setHeader('content-type', moving ? 'video/mp4' : 'image/png')
        response.end(moving ? video(written) : picture(written))
        return
      }
      if (request.url === '/system_stats') {
        const ram_total = at.memory
        response.end(JSON.stringify({ system: { os: process.platform, ram_total } }))
        return
      }
      const sent = JSON.parse(body) as { prompt: unknown; prompt_id: string }
      written = JSON.stringify(sent.prompt)
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ prompt_id: sent.prompt_id }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no address')
  at.comfy = `http://127.0.0.1:${address.port}`
})

const stops: Array<() => void> = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
  forgetKeysForTests()
  sameMachine.forget()
})

afterAll(async () => {
  await modelKeyGuard.close()
  server.closeAllConnections()
  server.close()
  fs.rmSync(at.root, { recursive: true, force: true })
})

/** Submits a workflow that holds the key, to a ComfyUI on this computer or, `away`, elsewhere. */
const submit = async (away: boolean): Promise<string[]> => {
  at.memory = away ? 1 : os.totalmem()
  const told: string[] = []
  stops.push(onKeyWarning(({ fileName }) => told.push(fileName)))
  const keySend: KeySendAllowance | undefined = away
    ? {
        standing: false,
        once: [
          {
            comfyBaseUrl: at.comfy,
            reasons: ['remote'],
            modelConfigIds: [],
            destinations: ['https://model.example.test:443']
          }
        ]
      }
    : undefined
  const cli = new ComfyHttpCli(
    { use_remote_comfyui: false } as never,
    { env: {}, pathMap: {}, embeddedDefaults: {} } as never,
    { baseUrl: at.comfy }
  )
  await cli.prompt({
    prompt: {
      '1': {
        class_type: 'LLM_api_loader',
        inputs: { base_url: 'https://model.example.test/v1', api_key: KEY }
      }
    } as never,
    client_id: 'c',
    prompt_id: 'p',
    keySend
  })
  return told
}

/** As the result cards do it: the bytes of the result go to the handler that writes the file. */
const autoSaved = async (data: Uint8Array, fileName: string): Promise<Buffer> => {
  const { savedPath } = await new HyperSvcImpl().saveImageToDir({
    data,
    fileName,
    dir: path.join(at.root, '.AutoSave')
  })
  return fs.readFileSync(savedPath)
}

const fetched = async (filename: string): Promise<Uint8Array> =>
  (await new ComfySvcImpl().getView({ filename, subfolder: '', type: 'output' })).result

describe('what the automatic save writes', () => {
  it.each([
    ['a picture', 'a.png'],
    ['a video', 'clip.mp4']
  ])('holds only the passphrase, and nothing is warned of: %s', async (_name, filename) => {
    const told = await submit(false)
    expect(written).toContain('mp-relay-')
    const file = await autoSaved(await fetched(filename), filename)
    expect(file.includes(KEY)).toBe(false)
    expect(file.length).toBeGreaterThan(20)
    expect(told).toEqual([])
  })

  it('holds no key of a picture, though ComfyUI was given it', async () => {
    const told = await submit(true)
    expect(written).toContain(KEY)
    const file = await autoSaved(await fetched('a.png'), 'a.png')
    expect(file.includes(KEY)).toBe(false)
    expect(file.subarray(1, 4).toString()).toBe('PNG')
    expect(told).toEqual([])
  })

  it('is the video as ComfyUI made it where it was given the key, with one warning', async () => {
    const told = await submit(true)
    const file = await autoSaved(await fetched('clip.mp4'), 'clip.mp4')
    expect(file).toEqual(video(written))
    expect(file.includes(KEY)).toBe(true)
    await fetched('clip.mp4')
    expect(told).toEqual(['clip.mp4'])
  })
})
