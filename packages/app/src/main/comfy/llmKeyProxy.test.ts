import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Config } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'
import { createProxyCheck, inspectModelKeys } from './llmKeyInspect'
import { startLlmKeyRelay } from './llmKeyRelay'

// Never a real key.
const KEY = 'sk-fake-0123456789abcdef'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean()
})

type Asked = { url: string; headers: http.IncomingHttpHeaders }

/** A proxy of this computer; `answer` says what it does with what it is asked for. */
const proxy = async (answer: (url: string, response: http.ServerResponse) => void) => {
  const asked: Asked[] = []
  const server = http.createServer((request, response) => {
    asked.push({ url: request.url!, headers: request.headers })
    answer(request.url!, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked }
}

/** Passes on to where it was told, as a proxy that lets this computer through. */
const passes = (url: string, response: http.ServerResponse): void => {
  http
    .get(url, { agent: false }, (reply) => {
      response.writeHead(reply.statusCode!)
      reply.pipe(response)
    })
    .on('error', () => response.writeHead(502).end())
}

const setup = async (setting: () => string | undefined) => {
  let time = 1_000_000
  const relay = await startLlmKeyRelay({ fetch: globalThis.fetch })
  cleanups.push(() => relay.close())
  const probe = vi.fn(async () => relay.probe())
  const check = createProxyCheck({
    read: async () => setting(),
    probe,
    now: () => time,
    waitsMs: 300
  })
  return { check, probe, pass: (ms: number) => (time += ms) }
}

describe('whether the proxy of the system keeps ComfyUI from the relay', () => {
  it('does not where the proxy passes this computer on', async () => {
    const through = await proxy(passes)
    const s = await setup(() => through.url)
    expect(await s.check.blocks()).toBe(false)
    expect(through.asked).toHaveLength(1)
  })

  it.each([
    [
      'refuses',
      (_url: string, response: http.ServerResponse) => void response.writeHead(403).end()
    ],
    ['never answers', () => undefined],
    [
      'sends elsewhere',
      (_url: string, response: http.ServerResponse) =>
        void response.writeHead(302, { location: 'http://elsewhere.example.test/' }).end()
    ],
    [
      'answers for the relay itself',
      (_url: string, response: http.ServerResponse) => void response.writeHead(204).end()
    ]
  ])('does where the proxy %s', async (_name, answer) => {
    const through = await proxy(answer)
    const s = await setup(() => through.url)
    expect(await s.check.blocks()).toBe(true)
  })

  it('does where the proxy cannot be connected to', async () => {
    const s = await setup(() => 'http://127.0.0.1:1')
    expect(await s.check.blocks()).toBe(true)
  })

  it('asks for an address of one use, with no passphrase and no key', async () => {
    const through = await proxy(passes)
    const s = await setup(() => through.url.replace('//', '//name:w%40rd@'))
    await s.check.blocks()
    const [{ url, headers }] = through.asked as [Asked]
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/probe\/[0-9a-f]{32}$/)
    expect(headers.authorization).toBeUndefined()
    expect(headers['proxy-authorization']).toBe(
      `Basic ${Buffer.from('name:w@rd').toString('base64')}`
    )
    // Used up: it stands for nothing any more.
    const status = await new Promise((resolve) =>
      http.get(url, { agent: false }, (reply) => resolve(reply.resume().statusCode))
    )
    expect(status).not.toBe(204)
  })

  it('answers for an address that was given back as for one that never was', async () => {
    const relay = await startLlmKeyRelay({ fetch: globalThis.fetch })
    cleanups.push(() => relay.close())
    const probe = relay.probe()
    const ask = (url: string): Promise<[number | undefined, string]> =>
      new Promise((resolve) =>
        http.get(url, { agent: false }, (reply) => {
          let body = ''
          reply.on('data', (chunk) => (body += chunk))
          reply.on('end', () => resolve([reply.statusCode, body]))
        })
      )
    probe.close()
    const never = probe.url.replace(/[0-9a-f]{32}$/, '0'.repeat(32))
    expect(never).not.toBe(probe.url)
    expect(await ask(probe.url)).toEqual(await ask(never))
    expect(probe.arrived()).toBe(false)
  })

  it('asks nothing where there is no proxy', async () => {
    const s = await setup(() => undefined)
    expect(await s.check.blocks()).toBe(false)
    expect(s.probe).not.toHaveBeenCalled()
  })

  it('keeps what it found for a minute, and asks again at once for another setting', async () => {
    const open = await proxy(passes)
    const shut = await proxy((_url, response) => void response.writeHead(403).end())
    let setting = open.url
    const s = await setup(() => setting)
    const both = await Promise.all([s.check.blocks(), s.check.blocks()])
    expect(both).toEqual([false, false])
    s.pass(59_000)
    await s.check.blocks()
    expect(open.asked).toHaveLength(1)
    s.pass(2_000)
    await s.check.blocks()
    expect(open.asked).toHaveLength(2)
    setting = shut.url
    expect(await s.check.blocks()).toBe(true)
  })

  it('keeps nothing where there was no relay to ask for', async () => {
    const through = await proxy((_url, response) => void response.writeHead(403).end())
    const s = await setup(() => through.url)
    s.probe.mockRejectedValueOnce(new Error('no port'))
    expect(await s.check.blocks()).toBe(false)
    expect(await s.check.blocks()).toBe(true)
  })

  const workflow = {
    '1': {
      class_type: 'LLM_api_loader',
      inputs: { base_url: 'https://api.example.test/v1', api_key: KEY }
    }
  } as never as Workflow
  const config = {
    llm_config: { api_profiles: [{ id: 'small', api_key: KEY }] }
  } as never as Config
  const here = { check: async () => 'here' as const, forget: () => undefined }

  it('gives a key up for the user to decide, where ComfyUI cannot reach the relay', async () => {
    const inspect = (blocked: boolean) =>
      inspectModelKeys(workflow, 'http://127.0.0.1:8188', config, here, {
        blocks: async () => blocked
      })
    const through = await inspect(false)
    expect(through).toMatchObject({ plan: { exposed: [] } })
    expect((through as Exclude<typeof through, string>).plan.swaps).toHaveLength(1)
    expect(await inspect(true)).toMatchObject({
      plan: { swaps: [], exposed: [{ nodeId: '1', input: 'api_key', why: 'proxy' }] },
      modelConfigIds: ['small']
    })
  })

  it('does not look at the proxy where no key would go through the relay', async () => {
    const blocks = vi.fn(async () => true)
    await inspectModelKeys(workflow, 'http://comfy.example.test:8188', config, here, { blocks })
    expect(blocks).not.toHaveBeenCalled()
  })
})
