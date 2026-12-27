import zlib from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Never a real key.
const KEY = 'sk-fake-0123456789abcdef'
const TYPED = 'typed-Fake-98765432'
const SHORT = 'pw-7x2q'

const limit = vi.hoisted(() => ({ bytes: 1_000_000 }))
vi.mock('../llmProxy/managedMediaStore', () => ({
  get DEFAULT_MANAGED_MEDIA_MAX_BYTES() {
    return limit.bytes
  }
}))
vi.mock('../config/config', () => ({
  getConfig: () => ({
    llm_config: { api_profiles: [{ api_key: 'sk-fake-0123456789abcdef' }] }
  })
}))

import {
  cleanOutputBytes,
  cleanOutputResponse,
  forgetKeysForTests,
  mayHoldKey,
  mimeTypeOf,
  onKeyWarning,
  rememberKeys,
  scrubKeys,
  scrubEventKeys,
  SUBMITTED_KEYS_MAX
} from './llmKeyOutput'
import type { Config } from '@shared/config/config'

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

const node = (inputs: Record<string, unknown>) => ({ class_type: 'LLM_api_loader', inputs })
const png = () => picture({ '1': node({ api_key: KEY, text: 'hi' }) })

afterEach(() => {
  forgetKeysForTests()
  limit.bytes = 1_000_000
})

describe('the files that come back from ComfyUI', () => {
  it('holds no configured key afterwards, and is of the same length', async () => {
    const before = png()
    const after = await cleanOutputBytes(before, 'image/png', 'a.png')
    expect(Buffer.from(after).includes(KEY)).toBe(false)
    expect(after).toHaveLength(before.length)
    expect(mayHoldKey(after)).toBe(false)
  })

  it('is the very same where it holds no key', async () => {
    const before = picture({ '1': node({ text: 'hi' }) })
    expect(await cleanOutputBytes(before, 'image/png', 'a.png')).toBe(before)
  })

  it('loses a typed key that was submitted', async () => {
    const before = picture({ '1': node({ text: `say ${TYPED}` }) })
    expect(await cleanOutputBytes(before, 'image/png', 'a.png')).toBe(before)
    rememberKeys([TYPED])
    const after = await cleanOutputBytes(before, 'image/png', 'a.png')
    expect(Buffer.from(after).includes(TYPED)).toBe(false)
  })

  it('is handed on, and told of, where it may still hold a key', async () => {
    const told: string[] = []
    const stop = onKeyWarning(({ fileName }) => told.push(fileName))
    const video = Buffer.from(`....prompt {"api_key": "${KEY}"}....`)
    const after = await cleanOutputBytes(video, 'video/mp4', 'clip.mp4')
    expect(after).toBe(video)
    expect(mayHoldKey(after)).toBe(true)
    expect(told).toEqual(['clip.mp4'])
    stop()
    await cleanOutputBytes(Buffer.from(video), 'video/mp4', 'clip.mp4')
    expect(told).toHaveLength(1)
  })

  it('knows the kind of a picture by its name', () => {
    expect(['a.PNG', 'b.jpeg', 'c.webp', 'd.mp4', 'e', undefined].map(mimeTypeOf)).toEqual([
      'image/png',
      'image/jpeg',
      'image/webp',
      'application/octet-stream',
      'application/octet-stream',
      'application/octet-stream'
    ])
  })
})

describe('the warning about a file that is not taken apart', () => {
  const PASS = `mp-relay-${'Ab3_-'.repeat(6)}Zz`
  // A video, with the workflow that ComfyUI writes into it.
  const video = (inputs: Record<string, unknown>): Buffer =>
    Buffer.concat([
      Buffer.from('\0\0\0\x18ftypmp42', 'latin1'),
      Buffer.from(JSON.stringify({ comment: JSON.stringify({ '1': node(inputs) }) }), 'latin1')
    ])
  const told: string[] = []
  let stop: () => void
  beforeEach(() => {
    told.length = 0
    stop = onKeyWarning(({ fileName }) => told.push(fileName))
  })
  afterEach(() => stop())

  const fetched = async (bytes: Buffer, name = 'clip.mp4') => {
    const out = await cleanOutputBytes(bytes, mimeTypeOf(name), name)
    expect(out).toBe(bytes)
    return mayHoldKey(out)
  }

  it('is not given where only the passphrase of the relay stands in the key box', async () => {
    expect(PASS).toHaveLength(41)
    expect(await fetched(video({ api_key: PASS }))).toBe(false)
    expect(told).toEqual([])
  })

  it.each([
    ['the key itself', { api_key: KEY }],
    ['the key beside a passphrase', { api_key: PASS, text: KEY }],
    ['another value in a key box beside a passphrase', { api_key: PASS, access_token: SHORT }],
    ['something that only begins like a passphrase', { api_key: 'mp-relay-short' }]
  ])('is given where the file holds %s', async (_name, inputs) => {
    expect(await fetched(video(inputs))).toBe(true)
    expect(told).toEqual(['clip.mp4'])
  })

  it('is given once for one result, and again for another of the same name', async () => {
    await fetched(video({ api_key: KEY }))
    await fetched(video({ api_key: KEY }))
    expect(told).toEqual(['clip.mp4'])
    await fetched(video({ api_key: KEY, seed: 2 }))
    expect(told).toEqual(['clip.mp4', 'clip.mp4'])
  })

  it('is still to be given where nobody was listening', async () => {
    stop()
    await fetched(video({ api_key: KEY }))
    stop = onKeyWarning(({ fileName }) => told.push(fileName))
    await fetched(video({ api_key: KEY }))
    expect(told).toEqual(['clip.mp4'])
  })
})

describe('a picture that is saved as it arrives', () => {
  const respond = (body: Buffer, headers: Record<string, string>, status = 200) =>
    new Response(new Uint8Array(body), { status, headers })

  it('arrives without the key, with the headers it came with', async () => {
    const before = png()
    const response = respond(before, {
      'content-type': 'image/png',
      'content-length': String(before.length),
      'x-other': 'kept'
    })
    const after = await cleanOutputResponse(response, 'a.png')
    const bytes = Buffer.from(await after.arrayBuffer())
    expect(bytes.includes(KEY)).toBe(false)
    expect(after.headers.get('content-length')).toBe(String(bytes.length))
    expect(after.headers.get('x-other')).toBe('kept')
    expect(after.status).toBe(200)
  })

  it.each([
    ['a video', { 'content-type': 'video/mp4' }, 200],
    ['a refusal', { 'content-type': 'image/png' }, 404],
    ['a length that is none', { 'content-type': 'image/png', 'content-length': 'many' }, 200],
    ['a length over the limit', { 'content-type': 'image/png', 'content-length': '2000000' }, 200]
  ])('passes %s through untouched', async (_name, headers, status) => {
    const response = respond(png(), headers as Record<string, string>, status)
    expect(await cleanOutputResponse(response, 'a.png')).toBe(response)
  })

  it('stops reading what grows over the limit', async () => {
    limit.bytes = 10
    const response = respond(png(), { 'content-type': 'image/png' })
    await expect(cleanOutputResponse(response, 'a.png')).rejects.toThrow('10 byte limit')
  })
})

describe('the JSON that comes back from ComfyUI', () => {
  const history = () => ({
    p: {
      prompt: [0, 'p', { '1': node({ api_key: KEY, model: ['2', 0] }) }],
      status: {
        messages: [
          [
            'execution_error',
            {
              exception_message: `401 for ${KEY} and ${TYPED}`,
              current_inputs: { api_key: [SHORT], secret_key: ['Bearer ' + TYPED], seed: [1] }
            }
          ]
        ]
      }
    }
  })

  it('holds no key afterwards, in a box or in a message; links and numbers stay', async () => {
    rememberKeys([TYPED, SHORT])
    const value = history()
    expect(await scrubKeys(value)).toBe(value)
    const text = JSON.stringify(value)
    for (const key of [KEY, TYPED, SHORT]) expect(text).not.toContain(key)
    expect(value.p.prompt[2]).toEqual({ '1': node({ api_key: '', model: ['2', 0] }) })
    expect(value.p.status.messages[0]![1]).toMatchObject({
      exception_message: '401 for  and ',
      current_inputs: { api_key: [''], secret_key: [''], seed: [1] }
    })
  })

  it('is left as it is where it holds no key', async () => {
    const value = { p: { outputs: { '9': { images: [{ filename: 'a.png' }] } } } }
    expect(await scrubKeys(structuredClone(value))).toEqual(value)
  })

  it.each([['5'], ['12'], ['1234:5678']])(
    'leaves a link in a key box as it is, to node %s, in history and in events',
    async (id) => {
      const history = {
        p: { prompt: [0, 'p', { '1': node({ api_key: [id, 0] }), [id]: node({ text: KEY }) }] }
      }
      await scrubKeys(history)
      expect(history.p.prompt[2]).toMatchObject({ '1': node({ api_key: [id, 0] }) })
      const event = { nodes: { '1': node({ api_key: [id, 0] }) } }
      expect(scrubEventKeys(event, () => undefined).nodes['1']).toEqual(node({ api_key: [id, 0] }))
    }
  )

  it('keeps no more submitted keys than the limit, dropping the longest unused', () => {
    const many = Array.from({ length: SUBMITTED_KEYS_MAX }, (_, i) => `typed-Fake-${i}-00000`)
    for (const key of many) rememberKeys([key])
    rememberKeys([many[0]!])
    rememberKeys([TYPED])
    const left = (key: string): boolean =>
      scrubEventKeys({ text: key }, () => undefined).text === key
    expect([many[0]!, many[1]!, many[2]!, TYPED].map(left)).toEqual([false, true, false, false])
  })

  it('does without waiting what an event needs, by the keys that were submitted', () => {
    rememberKeys([TYPED])
    const event = { exception_message: `no ${TYPED}`, current_inputs: { api_key: [KEY] } }
    expect(scrubEventKeys(event, () => undefined)).toEqual({
      exception_message: 'no ',
      current_inputs: { api_key: [''] }
    })
  })

  it('takes the configured keys out of an event too, and empties every box named like a key', () => {
    const configured = 'sk-fake-configured-only-000'
    const event = {
      exception_message: `no ${configured}`,
      traceback: [`at ${configured}`],
      current_inputs: {
        api_key: ['abc'],
        access_token: ['some words that are no key'],
        base_url: ['https://api.example.test/v1'],
        seed: [7]
      }
    }
    const config = { llm_config: { api_profiles: [{ id: 'a', api_key: configured }] } }
    expect(scrubEventKeys(event, () => config as never as Config)).toEqual({
      exception_message: 'no ',
      traceback: ['at '],
      current_inputs: {
        api_key: [''],
        access_token: [''],
        base_url: ['https://api.example.test/v1'],
        seed: [7]
      }
    })
  })

  it('cleans an event where the configuration cannot be read', () => {
    const event = { current_inputs: { api_key: [KEY] } }
    const broken = (): never => {
      throw new Error('no config')
    }
    expect(scrubEventKeys(event, broken)).toEqual({ current_inputs: { api_key: [''] } })
  })
})
