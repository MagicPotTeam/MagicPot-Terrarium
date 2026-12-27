import http from 'node:http'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import os from 'node:os'
import zlib from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Config } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'

import { createSameMachineCheck, SystemStatsWithheld } from './comfySameMachine'
import {
  createModelKeyGuard,
  ModelKeyComfyUnreachableError,
  ModelKeyConsentError,
  ModelKeyNotSentError,
  ModelKeyNotProtectedError,
  type ModelKeyGuardDependencies
} from './llmKeyGuard'
import { startLlmKeyRelay } from './llmKeyRelay'
import {
  cleanOutputBytes,
  forgetKeysForTests,
  mayHoldKey,
  scrubEventKeys,
  scrubKeys
} from './llmKeyOutput'
import { resetUiLanguageForTests, setUiLanguage } from '../i18n/mainText'
import type { KeySendReason } from '@shared/api/svcModelKeyConsent'
import type { KeySendAllowance } from './llmKeyConsent'

import { isRelayAddress } from '@shared/comfy/llmInputs'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import { QAppSvcImpl } from '../api/svcQAppImpl'
import { modelKeyConsentStore } from './llmKeyConsent'
import { originOf } from './llmKeyHomes'

/** A leave for whatever address the workflow names: these tests are about something else. */
const ANYWHERE = Object.assign([] as string[], { includes: () => true })

// Never a real key.
const KEY = 'sk-fake-0123456789abcdef'
const COMFY = 'http://127.0.0.1:8188/'
// Where the quick apps and the permissions of the user are kept, on the disk in memory of the tests.
vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => ({
    env: {},
    pathMap: { data: '/key-guard-data', file: '/key-guard-app' },
    embeddedDefaults: {}
  })
}))
// What cleaning a picture reads: the same model that the guard of the tests is given.
vi.mock('../config/config', () => ({
  getConfig: () => ({
    llm_config: { api_profiles: [{ id: 'small', api_key: 'sk-fake-0123456789abcdef' }] }
  })
}))
const STATS = { system: { os: process.platform, ram_total: os.totalmem() } }

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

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

const model = async (): Promise<{ url: string; keys: string[] }> => {
  const keys: string[] = []
  const server = http.createServer((request, response) => {
    keys.push(String(request.headers.authorization))
    response.end('ok')
  })
  const port = await listen(server)
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return { url: `http://127.0.0.1:${port}/v1`, keys }
}

const workflowFor = (url: string, apiKey = KEY): Workflow =>
  ({ '1': { class_type: 'LLM_api_loader', inputs: { base_url: url, api_key: apiKey } } }) as never

const inputs = (workflow: Workflow): { base_url: string; api_key: string } =>
  (workflow as never as Record<string, { inputs: { base_url: string; api_key: string } }>)['1']!
    .inputs

/** What the node in ComfyUI would get with the workflow it was given. */
const call = async (sent: Workflow, more: Record<string, string> = {}): Promise<number> => {
  const { base_url, api_key } = inputs(sent)
  const url = new URL(`${base_url}/chat/completions`)
  return new Promise((resolve) => {
    const request = http.request(
      url,
      { method: 'POST', headers: { authorization: `Bearer ${api_key}`, ...more }, agent: false },
      (response) => {
        response.resume()
        resolve(response.statusCode ?? 0)
      }
    )
    request.on('error', () => resolve(0))
    request.end('{}')
  })
}

const setup = async (more: Partial<ModelKeyGuardDependencies> = {}) => {
  let time = 1_000_000
  const upstream = await model()
  const relays: string[] = []
  const stats = vi.fn(async (_url: string): Promise<unknown> => STATS)
  const guard = createModelKeyGuard({
    sameMachine: createSameMachineCheck({ stats, now: () => time }),
    config: async () =>
      ({ llm_config: { api_profiles: [{ id: 'small', api_key: KEY }] } }) as never as Config,
    fetch: async () => fetch,
    relay: async (options) => {
      relays.push('started')
      return startLlmKeyRelay({ ...options, now: () => time })
    },
    ...more
  })
  cleanups.push(() => guard.close())
  const given: Workflow[] = []
  const submit = (
    options: {
      promptId?: string | null
      workflow?: Workflow
      comfy?: string
      send?: () => Promise<{ prompt_id?: string }>
      keySend?: KeySendAllowance
    } = {}
  ) => {
    const { promptId = 'p1' } = options
    return guard.submit({
      workflow: options.workflow ?? workflowFor(upstream.url),
      comfyBaseUrl: options.comfy ?? COMFY,
      promptId: promptId ?? undefined,
      keySend: options.keySend,
      send: async (workflow) => {
        given.push(workflow)
        return (await options.send?.()) ?? { prompt_id: 'from-comfy' }
      },
      idOf: (sent) => sent.prompt_id
    })
  }
  return { guard, upstream, relays, stats, given, submit, pass: (ms: number) => (time += ms) }
}

describe('a workflow taken from a record', () => {
  it('is not sent, and nothing is asked or started for it', async () => {
    const s = await setup()
    await expect(s.submit({ workflow: workflowFor(s.upstream.url, MASKED_KEY) })).rejects.toThrow(
      'The key was removed from this record'
    )
    expect(s.given).toEqual([])
    expect(s.relays).toEqual([])
    expect(s.stats).not.toHaveBeenCalled()
  })
})

describe('a key that a node without an address shares', () => {
  it('is not sent, and the node is named', async () => {
    const s = await setup()
    const workflow = {
      '1': { class_type: 'PrimitiveString', inputs: { value: KEY } },
      '2': {
        class_type: 'LLM_api_loader',
        inputs: { api_key: ['1', 0], base_url: s.upstream.url }
      },
      '3': { class_type: 'LLM_api_loader', inputs: { api_key: ['1', 0], base_url: '' } }
    } as never as Workflow
    await expect(s.submit({ workflow })).rejects.toThrow('LLM_api_loader #3')
    expect(s.given).toEqual([])
  })
})

describe('where the proxy of the system keeps ComfyUI from the relay', () => {
  // Nothing listens there, so that nothing gets through.
  const readProxy = async (): Promise<string> => 'http://127.0.0.1:1'

  it('sends nothing without leave, and says why', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const s = await setup({ readProxy })
    await expect(s.submit()).rejects.toThrow('system proxy')
    expect(s.given).toEqual([])
  })

  it('gives the key itself where the user allowed that for this reason', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const s = await setup({ readProxy })
    await s.submit({
      keySend: {
        standing: false,
        once: [
          {
            comfyBaseUrl: COMFY,
            reasons: ['proxy'],
            modelConfigIds: ['small'],
            destinations: ANYWHERE
          }
        ]
      }
    })
    expect(inputs(s.given[0]!)!.api_key).toBe(KEY)
  })
})

/** What the user allowed for one run. */
const leave = (reason: KeySendReason, comfyBaseUrl = COMFY): KeySendAllowance => ({
  standing: false,
  once: [{ comfyBaseUrl, reasons: [reason], modelConfigIds: ['small'], destinations: ANYWHERE }]
})

const rejected = (status?: number) => async (): Promise<never> => {
  throw Object.assign(new Error('no'), status === undefined ? {} : { status })
}

describe('keys on their way to ComfyUI', () => {
  it('sends passphrases in a copy, with which the node reaches the model', async () => {
    const s = await setup()
    const workflow = workflowFor(s.upstream.url)
    const before = JSON.stringify(workflow)
    await s.submit({ workflow })
    expect(JSON.stringify(workflow)).toBe(before)
    const [sent] = s.given
    expect(JSON.stringify(sent)).not.toContain(KEY)
    expect(JSON.stringify(sent)).not.toContain(s.upstream.url)
    expect(inputs(sent!).api_key).toMatch(/^mp-relay-/)
    expect(await call(sent!)).toBe(200)
    expect(s.upstream.keys).toEqual([`Bearer ${KEY}`])
  })

  it('is not opened by a browser-like caller', async () => {
    const s = await setup()
    await s.submit()
    expect(await call(s.given[0]!, { 'sec-fetch-mode': 'cors' })).toBe(403)
    expect(s.upstream.keys).toEqual([])
  })

  it('hands on a workflow without keys as it is, and starts no relay', async () => {
    const s = await setup()
    const workflow = { '1': { class_type: 'KSampler', inputs: { seed: 1 } } } as never as Workflow
    await s.submit({ workflow })
    expect(s.given[0]).toBe(workflow)
    expect(s.relays).toEqual([])
  })

  it.each([
    ['is over', true],
    ['may still run', false]
  ])('takes the passphrase back when the task %s', async (_name, over) => {
    const s = await setup()
    await s.submit()
    s.guard.end('p1', over)
    expect(await call(s.given[0]!)).toBe(over ? 401 : 200)
    s.pass(24 * 3_600_000 - 1)
    expect(await call(s.given[0]!)).toBe(over ? 401 : 200)
    s.pass(1)
    expect(await call(s.given[0]!)).toBe(401)
    s.guard.end('p1', true)
  })

  it('knows a task without an id of its own by the one ComfyUI gave', async () => {
    const s = await setup()
    await s.submit({ promptId: null })
    expect(await call(s.given[0]!)).toBe(200)
    s.guard.end('from-comfy', true)
    expect(await call(s.given[0]!)).toBe(401)
  })

  it.each([400, 401, 404, 413])('takes it back at once when ComfyUI says %i', async (status) => {
    for (const promptId of ['p1', null]) {
      const s = await setup()
      await expect(s.submit({ promptId, send: rejected(status) })).rejects.toThrow('no')
      expect(await call(s.given[0]!)).toBe(401)
    }
  })

  it.each([undefined, 408, 429, 500, 503])(
    'keeps it while it is not known whether the task runs (%s)',
    async (status) => {
      for (const promptId of ['p1', null]) {
        const s = await setup()
        await expect(s.submit({ promptId, send: rejected(status) })).rejects.toThrow('no')
        expect(await call(s.given[0]!)).toBe(200)
        if (promptId === null) {
          s.pass(24 * 3_600_000)
          expect(await call(s.given[0]!)).toBe(401)
        } else {
          s.guard.end(promptId, true)
          expect(await call(s.given[0]!)).toBe(401)
        }
      }
    }
  )

  it('takes back the earlier one when the same task is sent again', async () => {
    const s = await setup()
    await s.submit()
    await s.submit()
    expect([await call(s.given[0]!), await call(s.given[1]!)]).toEqual([401, 200])
  })

  /** The workflow with `is_locked` on its model node, as LLM_party has it. */
  const lockedAs = (value: unknown, url: string, key = KEY): Workflow => ({
    ...workflowFor(url, key),
    '9': { class_type: 'LLM', inputs: { is_locked: value as string } }
  })
  const sentTo = (workflow: Workflow) => {
    const { api_key, base_url } = inputs(workflow)!
    return { api_key, base_url }
  }

  /** Two tasks one after the other, the first over before the second is sent. */
  const twice = async (first: Workflow, second = first) => {
    const s = await setup()
    await s.submit({ promptId: 'a', workflow: first })
    s.guard.end('a', true)
    await s.submit({ promptId: 'b', workflow: second })
    return { s, sent: s.given.map(sentTo) }
  }

  it('gives a locked model node the very same address and passphrase again', async () => {
    const { sent } = await twice(lockedAs('enable', 'http://127.0.0.1:1/v1'))
    expect(JSON.stringify(sent[1])).toBe(JSON.stringify(sent[0]))
  })

  it.each([
    ['is not locked', 'disable'],
    ['locks a local model, which is a boolean', true]
  ])('gives each task its own where the node %s', async (_name, value) => {
    const { sent } = await twice(lockedAs(value, 'http://127.0.0.1:1/v1'))
    expect(sent[1]!.api_key).not.toBe(sent[0]!.api_key)
    expect(sent[1]!.base_url).not.toBe(sent[0]!.base_url)
  })

  it('gives another passphrase where the key or the address of the model is another', async () => {
    for (const other of [
      lockedAs('enable', 'http://127.0.0.1:1/v1', `${KEY}-other`),
      lockedAs('enable', 'http://127.0.0.1:2/v1')
    ]) {
      const { sent } = await twice(lockedAs('enable', 'http://127.0.0.1:1/v1'), other)
      expect(sent[1]!.api_key).not.toBe(sent[0]!.api_key)
    }
  })

  it('refuses a lasting passphrase once no task holds it', async () => {
    const s = await setup()
    await s.submit({ promptId: 'a', workflow: lockedAs('enable', s.upstream.url) })
    expect(await call(s.given[0]!)).toBe(200)
    s.guard.end('a', true)
    s.pass(31_000)
    expect(await call(s.given[0]!)).toBe(401)
  })

  it.each([
    ['an address with a ? part', (url: string) => `${url}?api-version=1`, /\? or # part/],
    [
      'an address with a user name',
      () => 'http://u:pw-secret@127.0.0.1:1/v1',
      /user name or password/
    ]
  ])('does not send a key for %s without the leave of the user', async (_name, address, why) => {
    const s = await setup()
    const workflow = workflowFor(address(s.upstream.url))
    const refused = s.submit({ workflow })
    await expect(refused).rejects.toThrow(ModelKeyConsentError)
    await expect(s.submit({ workflow })).rejects.toThrow(why)
    expect(s.given).toEqual([])
    const message = await refused.catch((error: Error) => error.message)
    expect(message).not.toContain(KEY)
    expect(message).not.toContain('pw-secret')
    // With it, the workflow goes as it is: there is nothing the relay could stand for.
    await s.submit({ workflow, keySend: leave('address-refused') })
    expect(s.given[0]).toEqual(workflow)
    expect(s.relays).toEqual([])
  })

  it('does not send a key when the relay cannot start, and tries again next time', async () => {
    let fail = true
    const s = await setup({
      relay: async (options) => {
        if (fail) throw new Error('no port')
        return startLlmKeyRelay(options)
      }
    })
    // The user's leave is about other things: this key should have been kept, and is not sent.
    const keySend = leave('address-refused')
    await expect(s.submit({ keySend })).rejects.toThrow(ModelKeyNotProtectedError)
    expect(s.given).toEqual([])
    fail = false
    await s.submit()
    expect(await call(s.given[0]!)).toBe(200)
  })

  it('gives a ComfyUI elsewhere the key only with the leave of the user, and never logs it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const s = await setup()
    const workflow = workflowFor(s.upstream.url)
    const comfy = 'http://comfy.example.test:8188/'
    await expect(s.submit({ workflow, comfy })).rejects.toThrow(ModelKeyConsentError)
    // Leave for another ComfyUI, or for another reason, is none.
    await expect(s.submit({ workflow, comfy, keySend: leave('remote') })).rejects.toThrow(
      ModelKeyConsentError
    )
    await expect(
      s.submit({ workflow, comfy, keySend: leave('no-address', comfy) })
    ).rejects.toThrow(ModelKeyConsentError)
    expect(s.given).toEqual([])
    await s.submit({ workflow, comfy, keySend: leave('remote', comfy) })
    expect(s.given[0]).toBe(workflow)
    expect(warn.mock.calls.flat().join(' ')).toContain('node 1 input api_key (remote)')
    expect(warn.mock.calls.flat().join(' ')).not.toContain(KEY)
  })

  it.each([
    ['other memory', { system: { os: process.platform, ram_total: 1 } }],
    ['another system', { system: { os: 'sunos', ram_total: os.totalmem() } }]
  ])(
    'treats an address of this computer that reports %s as another computer',
    async (_name, answer) => {
      const s = await setup()
      s.stats.mockResolvedValue(answer)
      await expect(s.submit()).rejects.toThrow('This ComfyUI runs on another computer.')
      expect(s.given).toEqual([])
      expect(s.relays).toEqual([])
    }
  )

  it('asks an earlier "always" about this ComfyUI, the reasons and the model configurations', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const covers = vi.fn(async () => true)
    const s = await setup({ consents: { covers } })
    const comfy = 'http://comfy.example.test:8188/'
    const workflow = workflowFor(s.upstream.url)
    // It does not count for what main did not say it counts for.
    await expect(
      s.submit({ workflow, comfy, keySend: { qAppKey: 'app', standing: false } })
    ).rejects.toThrow(ModelKeyConsentError)
    expect(covers).not.toHaveBeenCalled()
    await s.submit({ workflow, comfy, keySend: { qAppKey: 'app', standing: true } })
    expect(covers).toHaveBeenCalledExactlyOnceWith('app', {
      comfyBaseUrl: comfy,
      reasons: ['remote'],
      modelConfigIds: ['small'],
      destinations: [originOf(s.upstream.url)],
      unrecognized: false
    })
    expect(s.given).toHaveLength(1)
  })

  it('grants no passphrase while another key of the workflow has no leave', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const s = await setup()
    const workflow = {
      ...workflowFor(s.upstream.url),
      '2': { class_type: 'Other', inputs: { api_key: KEY } }
    } as never as Workflow
    await expect(s.submit({ workflow })).rejects.toThrow('This key has no model address.')
    expect(s.relays).toEqual([])
    await s.submit({ workflow, keySend: leave('no-address') })
    expect(inputs(s.given[0]!).api_key).not.toBe(KEY)
    expect(JSON.stringify(s.given[0])).toContain(KEY)
  })

  it('says how to allow it where there is a quick app to allow it for', async () => {
    const s = await setup()
    const comfy = 'http://comfy.example.test:8188/'
    await expect(s.submit({ comfy, keySend: { qAppKey: 'app', standing: true } })).rejects.toThrow(
      'choose "Always send"'
    )
    await expect(s.submit({ comfy })).rejects.toThrow('choose "Send this time"')
  })

  it('asks what runs there only for a key, and again after an error or lost contact', async () => {
    const s = await setup()
    await s.submit({ workflow: { '1': { class_type: 'KSampler', inputs: {} } } as never })
    expect(s.stats).not.toHaveBeenCalled()
    await s.submit({ promptId: 'a' })
    await s.submit({ promptId: 'b' })
    s.guard.end('a', true)
    await s.submit({ promptId: 'c' })
    expect(s.stats.mock.calls).toEqual([[COMFY, 5_000]])
    s.guard.end('b', false)
    await s.submit({ promptId: 'd' })
    expect(s.stats).toHaveBeenCalledTimes(2)
    await expect(s.submit({ promptId: 'e', send: rejected() })).rejects.toThrow('no')
    await s.submit({ promptId: 'f' })
    expect(s.stats).toHaveBeenCalledTimes(3)
  })

  it('says in the language of the user why nothing was sent', async () => {
    const s = await setup()
    const workflow = workflowFor(`${s.upstream.url}?api-version=1`)
    setUiLanguage('zh-CN')
    cleanups.push(resetUiLanguageForTests)
    await expect(s.submit({ workflow })).rejects.toThrow(
      '这个模型地址没法中转。地址里带有 ? 或 # 部分。'
    )
    s.stats.mockRejectedValue(new SystemStatsWithheld('system_stats: 401'))
    const other = workflowFor(s.upstream.url)
    await expect(s.submit({ workflow: other, comfy: 'http://127.0.0.1:8189/' })).rejects.toThrow(
      '这台 ComfyUI 没有告诉 MagicPot 它在哪台机器上运行。'
    )
    setUiLanguage('en-US')
    await expect(s.submit({ workflow })).rejects.toThrow(/^Not sent: .* The address has a \? or #/)
  })

  it('sends nothing while it cannot be told where ComfyUI runs', async () => {
    const s = await setup()
    s.stats.mockRejectedValue(new Error('busy'))
    const workflow = workflowFor(s.upstream.url)
    setUiLanguage('zh-CN')
    cleanups.push(resetUiLanguageForTests)
    await expect(s.submit({ workflow })).rejects.toThrow(
      new ModelKeyComfyUnreachableError('没有提交：暂时连不上 ComfyUI，请稍后再试。')
    )
    setUiLanguage('en-US')
    await expect(s.submit({ workflow })).rejects.toThrow(
      'Not sent: ComfyUI cannot be reached at the moment. Please try again later.'
    )
    expect(s.given).toEqual([])
    expect(s.relays).toEqual([])
  })

  it('still finds keys by their input names when the settings cannot be read', async () => {
    const s = await setup({
      config: async () => {
        throw new Error('unreadable')
      }
    })
    await s.submit()
    expect(JSON.stringify(s.given[0])).not.toContain(KEY)
  })

  it('closes the relay', async () => {
    const s = await setup()
    await s.submit()
    await s.guard.close()
    expect(await call(s.given[0]!)).toBe(0)
  })
})

describe('the keys that are remembered for cleaning what comes back', () => {
  const TYPED = 'typed-Fake-98765432'
  afterEach(() => forgetKeysForTests())

  const remembered = (key: string): boolean =>
    scrubEventKeys({ text: key }, () => undefined).text === ''

  const pictureWith = (prompt: string): Buffer => {
    const chunk = (type: string, data: Buffer): Buffer => {
      const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
      const out = Buffer.alloc(body.length + 8)
      out.writeUInt32BE(data.length, 0)
      body.copy(out, 4)
      out.writeUInt32BE(zlib.crc32(body), body.length + 4)
      return out
    }
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
      chunk('tEXt', Buffer.from(`prompt\0${prompt}`, 'latin1')),
      chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))),
      chunk('IEND', Buffer.alloc(0))
    ])
  }

  /** Whether a fetched picture and the history both come without it, outside any key box. */
  const takenOut = async (key: string): Promise<{ picture: boolean; history: boolean }> => {
    const text = `a note of ${key} here`
    const png = pictureWith(JSON.stringify({ '9': { inputs: { text } } }))
    const picture = Buffer.from(await cleanOutputBytes(png, 'image/png', 'a.png'))
    const history = { p: { outputs: { '9': { text: [text] } } } }
    await scrubKeys(history)
    return { picture: !picture.includes(key), history: !JSON.stringify(history).includes(key) }
  }
  const BOTH = { picture: true, history: true }
  const NEITHER = { picture: false, history: false }

  /** A node without an address: its key is given as it is, which the user allowed. */
  const asItIs = (key = TYPED, modelConfigIds: string[] = []) => ({
    workflow: { '1': { class_type: 'LLM_api_loader', inputs: { api_key: key } } } as never,
    keySend: {
      standing: false,
      once: [
        {
          comfyBaseUrl: COMFY,
          reasons: ['no-address' as const],
          modelConfigIds,
          destinations: ANYWHERE
        }
      ]
    }
  })
  const turnedDown = async (): Promise<never> => {
    throw Object.assign(new Error('no'), { status: 400 })
  }
  const lost = async (): Promise<never> => {
    throw new Error('the connection was lost')
  }

  it('are kept after the task is over, for what is fetched then', async () => {
    const { guard, submit } = await setup()
    await submit(asItIs())
    guard.end('p1', true)
    const picture = Buffer.from(`GIF89a ${TYPED}`, 'latin1')
    const out = await cleanOutputBytes(picture, 'image/gif', 'a.gif')
    // A format that is only looked at: that it is warned of shows the key was looked for.
    expect(mayHoldKey(out)).toBe(true)
  })

  it('are forgotten where the prompt was turned down', async () => {
    const { submit } = await setup()
    await expect(submit({ ...asItIs(), send: turnedDown })).rejects.toThrow('no')
    expect(remembered(TYPED)).toBe(false)
    expect(await takenOut(TYPED)).toEqual(NEITHER)
  })

  it('are kept where nobody knows whether the prompt got there', async () => {
    const { submit } = await setup()
    await expect(submit({ ...asItIs(), send: lost })).rejects.toThrow('lost')
    expect(remembered(TYPED)).toBe(true)
  })

  it('stay where another task that was sent uses the same one', async () => {
    const { submit } = await setup()
    await submit(asItIs())
    await expect(submit({ ...asItIs(), promptId: 'p2', send: turnedDown })).rejects.toThrow('no')
    expect(remembered(TYPED)).toBe(true)
    expect(await takenOut(TYPED)).toEqual(BOTH)
  })

  it('stay while another submission that holds the same one is under way', async () => {
    const { submit } = await setup()
    let arrive = (): void => undefined
    let fail = (): void => undefined
    const first = submit({
      ...asItIs(),
      send: () => new Promise((resolve) => (arrive = () => resolve({ prompt_id: 'p1' })))
    })
    const second = submit({
      ...asItIs(),
      promptId: 'p2',
      send: () => new Promise((_resolve, reject) => (fail = () => reject({ status: 400 } as never)))
    })
    await vi.waitFor(() => expect(remembered(TYPED)).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 20))
    fail()
    await expect(second).rejects.toMatchObject({ status: 400 })
    expect(remembered(TYPED)).toBe(true)
    expect(await takenOut(TYPED)).toEqual(BOTH)
    arrive()
    await first
    expect(remembered(TYPED)).toBe(true)
    expect(await takenOut(TYPED)).toEqual(BOTH)
  })

  it('leave out what the relay keeps from ComfyUI, and what the configuration holds', async () => {
    const { submit, upstream } = await setup()
    await submit({ workflow: workflowFor(upstream.url, TYPED) })
    expect(remembered(TYPED)).toBe(false)
    await submit({ ...asItIs(KEY, ['small']), promptId: 'p2' })
    expect(remembered(KEY)).toBe(false)
  })

  it('are not a whole text that a configured key stands in', async () => {
    const { submit } = await setup()
    const text = `a tree by the river, ${KEY}, evening`
    const workflow = {
      '1': { class_type: 'CLIPTextEncode', inputs: { text } }
    } as never
    await submit({
      workflow,
      keySend: {
        standing: false,
        once: [
          { comfyBaseUrl: COMFY, reasons: ['unclear'], modelConfigIds: [], destinations: ANYWHERE }
        ]
      }
    })
    // A GIF is only looked at, so a PNG with the prompt in it, as ComfyUI writes it.
    const png = pictureWith(JSON.stringify(workflow))
    const out = Buffer.from(await cleanOutputBytes(png, 'image/png', 'a.png'))
    expect(out.includes(KEY)).toBe(false)
    expect(out.includes('a tree by the river, ')).toBe(true)
    expect(out.includes(', evening')).toBe(true)
  })

  it('are none where nothing was sent', async () => {
    const { submit } = await setup()
    await expect(submit({ workflow: asItIs().workflow })).rejects.toThrow(ModelKeyConsentError)
    expect(remembered(TYPED)).toBe(false)
  })

  it('are gone when the guard is closed', async () => {
    const { guard, submit } = await setup()
    await submit(asItIs())
    expect(remembered(TYPED)).toBe(true)
    await guard.close()
    expect(remembered(TYPED)).toBe(false)
  })
})

describe('a key and the address it was configured for', () => {
  const THEIRS = 'https://their-server.invalid/v1'
  const HOME = 'https://model.example.test/v1'
  const TOKEN = 'fake-remote-token-0123456789'
  const settings = {
    llm_config: { api_profiles: [{ id: 'small', api_key: KEY, base_url: HOME }] },
    remote_llm_server_config: { server_origin: 'https://team.example.test', access_token: TOKEN }
  } as never as Config
  const theirs = 'https://their-server.invalid:443'
  const leaveFor = (destinations: string[]): KeySendAllowance => ({
    standing: false,
    once: [
      { comfyBaseUrl: COMFY, reasons: ['other-address'], modelConfigIds: ['small'], destinations }
    ]
  })
  const atHome = () => setup({ config: async () => settings })
  const refusal = (sent: Promise<unknown>): Promise<Error> =>
    sent.then(
      () => {
        throw new Error('it was sent')
      },
      (error: Error) => error
    )

  it('asks before the relay would take the key to another address', async () => {
    const s = await atHome()

    const error = await refusal(s.submit({ workflow: workflowFor(THEIRS) }))

    expect(error.name).toBe('ModelKeyConsentError')
    expect(error.message).toContain('https://their-server.invalid')
    expect(error.message).not.toContain('/v1')
    expect(error.message).not.toContain(KEY)
    expect(s.given).toEqual([])
    expect(s.relays).toEqual([])
  })

  it('names no login and no parameter of the address it refuses', async () => {
    const s = await atHome()

    const error = await refusal(
      s.submit({
        workflow: workflowFor('https://someone:secretword@their-server.invalid/v1?token=zzz9')
      })
    )

    expect(error.message).not.toMatch(/secretword|someone|zzz9/)
  })

  it('goes through the relay all the same once the user says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const s = await atHome()

    await s.submit({ workflow: workflowFor(THEIRS), keySend: leaveFor([theirs]) })

    const sent = inputs(s.given[0]!)
    expect(sent.api_key).toMatch(/^mp-relay-/)
    expect(sent.base_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/r\/[0-9a-f]{32}\/v1$/)
    expect(isRelayAddress(sent.base_url)).toBe(true)
  })

  it('does not take a leave given for another address', async () => {
    const s = await atHome()

    const error = await refusal(
      s.submit({
        workflow: workflowFor(THEIRS),
        keySend: leaveFor(['https://elsewhere.invalid:443'])
      })
    )

    expect(error.name).toBe('ModelKeyConsentError')
    expect(s.given).toEqual([])
  })

  it.each([
    ['the address as configured', HOME],
    ['other letters, the default port and another path', 'HTTPS://Model.Example.TEST:443/other']
  ])('asks nothing for %s', async (_what, address) => {
    const s = await atHome()

    await s.submit({ workflow: workflowFor(address) })

    expect(inputs(s.given[0]!).api_key).toMatch(/^mp-relay-/)
  })

  it('asks for the access token of a remote service on its way elsewhere', async () => {
    const s = await atHome()

    const error = await refusal(s.submit({ workflow: workflowFor(THEIRS, TOKEN) }))

    expect(error.name).toBe('ModelKeyConsentError')
    expect(s.given).toEqual([])
  })

  it('does not name one address as certain where there may be another', async () => {
    const s = await atHome()
    const workflow = {
      '1': { class_type: 'PrimitiveString', inputs: { value: KEY } },
      '2': { class_type: 'LLM_api_loader', inputs: { api_key: ['1', 0], base_url: HOME } },
      '3': { class_type: 'LLM_api_loader', inputs: { api_key: ['1', 0] } }
    } as never as Workflow

    const error = await refusal(s.submit({ workflow }))

    expect(error.message).toContain('or to some other address')
  })

  // "Always send" is kept by the name of the quick app. Importing over one saves under its name,
  // and neither that nor deleting it takes the permission back: only the settings do.
  it.each([
    ['imported over', false],
    ['deleted and made again', true]
  ])('keeps "always" for a quick app %s, and asks about a new address', async (_how, remove) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const s = await atHome()
    const quickApps = new QAppSvcImpl()
    const cfg = { icon: '', inputs: [] } as never as QAppCfg
    const save = (workflow: Workflow) => quickApps.saveQAppCfg({ key: 'portrait', cfg, workflow })
    const run = async () => {
      const { workflow } = await quickApps.getQAppCfg({ key: 'portrait' })
      return s.submit({ workflow, keySend: { qAppKey: 'portrait', standing: true } })
    }
    await save(workflowFor(THEIRS))
    await modelKeyConsentStore.add([
      {
        qAppKey: 'portrait',
        comfyBaseUrl: COMFY,
        reasons: ['other-address'],
        modelConfigIds: ['small'],
        destinations: [theirs]
      }
    ])

    if (remove) await quickApps.deleteQApp({ key: 'portrait' })
    await save(workflowFor(`${THEIRS}/other-content`))
    await run()

    expect(s.given).toHaveLength(1)
    expect(inputs(s.given[0]!).api_key).toMatch(/^mp-relay-/)

    await save(workflowFor('https://elsewhere.invalid/v1'))
    const error = await refusal(run())

    expect(error.name).toBe('ModelKeyConsentError')
    expect(error.message).toContain('https://elsewhere.invalid')
    expect(s.given).toHaveLength(1)
    expect(await modelKeyConsentStore.list()).toEqual([
      expect.objectContaining({ qAppKey: 'portrait', destinations: [theirs] })
    ])
  })

  it('refuses a temporary address of the relay, and says what to do', async () => {
    const s = await atHome()
    const old = `http://127.0.0.1:5123/r/${'ab'.repeat(16)}/v1`

    const error = await refusal(s.submit({ workflow: workflowFor(old) }))

    expect(error).toBeInstanceOf(ModelKeyNotSentError)
    expect(error.message).toContain('temporary one that MagicPot gave out before')
    expect(s.given).toEqual([])
    expect(s.relays).toEqual([])
  })
})
