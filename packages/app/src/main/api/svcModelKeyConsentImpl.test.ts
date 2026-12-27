import fs from 'node:fs/promises'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckModelKeysReq } from '@shared/api/svcModelKeyConsent'
import type { Config } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'

import type { Whereabouts } from '../comfy/comfySameMachine'
import { createModelKeyConsentStore, keySendAllowance } from '../comfy/llmKeyConsent'
import { createModelKeyGuard, modelKeyGuard } from '../comfy/llmKeyGuard'
import { cleanOutputBytes, forgetKeysForTests, rememberKeys } from '../comfy/llmKeyOutput'
import { newAbortHandler } from '@shared/api/apiUtils/abortHandler'
import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import { ModelKeyConsentSvcImpl } from './svcModelKeyConsentImpl'

vi.mock('../comfy/comfyInstancePool', () => ({ getConfiguredComfyProfiles: () => [] }))
vi.mock('../comfy/http', () => ({ ComfyHttpCli: class {} }))
vi.mock('../config/config', () => ({ getConfig: () => ({}) }))

// Never a real key.
const { systemProxy } = vi.hoisted(() => ({
  systemProxy: vi.fn(async (): Promise<string | undefined> => undefined)
}))
vi.mock('../comfy/systemProxy', () => ({ readSystemHttpProxy: systemProxy }))

const KEY = 'sk-fake-0123456789abcdef'
const URL = 'file:///app/index.html'
const WINDOW = { methodName: 'x', senderId: 7, senderUrl: URL, frameUrl: URL, isMainFrame: true }
const FAR = 'http://far.example.test:8188'

const workflow = (inputs: Record<string, unknown> = {}): Workflow =>
  ({
    '1': {
      class_type: 'LLM_api_loader',
      inputs: { base_url: 'https://api.example.test/v1', api_key: KEY, ...inputs }
    }
  }) as never
const request = (more: Partial<CheckModelKeysReq> = {}): CheckModelKeysReq => ({
  kind: 'task',
  workflow: workflow(),
  qAppKey: 'app',
  ...more
})

let folder: string
let profiles: Array<Record<string, string>>

beforeEach(async () => {
  await fs.mkdir('/tmp', { recursive: true })
  folder = await fs.mkdtemp('/tmp/magicpot-consent-svc-')
  profiles = [
    { id: 'small', api_key: KEY, model_name: 'm-small', base_url: 'https://api.example.test/v1' }
  ]
  registerMagicAgentTrustedRouteBinding(7, undefined, {
    trustedUrl: URL,
    trustedWebContents: { id: 7, isDestroyed: () => false } as never
  })
})

afterEach(async () => {
  clearMagicAgentTrustedRouteBindingsForTest()
  await fs.rm(folder, { recursive: true, force: true })
})

const setup = (
  instances: string[] = [FAR],
  where: Record<string, Whereabouts> = {},
  blocked = false,
  more: Record<string, unknown> = {}
) => {
  const store = createModelKeyConsentStore({
    file: async () => path.join(folder, 'model-key-consents.json')
  })
  const asked: string[] = []
  const service = new ModelKeyConsentSvcImpl({
    store,
    config: () => ({ llm_config: { api_profiles: [...profiles] }, ...more }) as never as Config,
    machine: {
      check: (url) => {
        asked.push(url)
        const answer = where[url]
        // Without an answer it takes for ever, as a computer that is switched off.
        return answer === undefined ? new Promise(() => undefined) : Promise.resolve(answer)
      },
      forget: () => undefined
    },
    primary: () => `${FAR}/`,
    instances: () => instances,
    proxy: { blocks: async () => blocked },
    waitsMs: 50
  })
  return { service, store, asked }
}

describe('the question about model keys', () => {
  it.each([
    ['code of main', undefined],
    ['a frame in the window', { ...WINDOW, isMainFrame: false }],
    ['another window', { ...WINDOW, senderId: 8 }],
    ['another page', { ...WINDOW, senderUrl: 'http://example.test/' }]
  ])('answers nothing to %s, and changes nothing', async (_name, invocation) => {
    const s = setup()
    const { ask } = await s.service.check(request(), WINDOW)
    await s.service.answer({ askId: ask!.askId, choice: 'always' }, WINDOW)
    const [consent] = await s.store.list()
    const open = await s.service.check(request({ qAppKey: 'second' }), WINDOW)
    const refused = /Only the window of MagicPot/
    await expect(s.service.check(request(), invocation)).rejects.toThrow(refused)
    await expect(
      s.service.answer({ askId: open.ask!.askId, choice: 'always' }, invocation)
    ).rejects.toThrow(refused)
    await expect(s.service.list({}, invocation)).rejects.toThrow(refused)
    await expect(s.service.revoke({ id: consent!.id }, invocation)).rejects.toThrow(refused)
    expect(await s.store.list()).toEqual([consent])
  })

  it('tells where the key would go and why, without the key', async () => {
    const s = setup()
    const { ask } = await s.service.check(request(), WINDOW)
    expect(ask).toEqual({
      askId: expect.any(String),
      canAlways: true,
      keyNotConfigured: false,
      qApp: 'app',
      targets: [
        {
          comfyBaseUrl: FAR,
          reasons: ['remote'],
          refusals: [],
          sends: [{ address: 'https://api.example.test' }]
        }
      ]
    })
    expect(JSON.stringify(ask)).not.toContain(KEY)
  })

  it('has nothing to ask without a key, or where the relay stands for it', async () => {
    const here = 'http://127.0.0.1:8188'
    const s = setup([here], { [here]: 'here' })
    expect(await s.service.check(request(), WINDOW)).toEqual({})
    expect(await s.service.check(request({ workflow: {} as never }), WINDOW)).toEqual({})
  })

  it('has nothing to ask of a workflow that was taken from a record', async () => {
    const s = setup()
    const taken = workflow({ api_key: MASKED_KEY })
    expect(await s.service.check(request({ workflow: taken }), WINDOW)).toEqual({})
  })

  it('asks every instance at once, and does not wait for one that does not answer', async () => {
    const urls = ['http://127.0.0.1:8188', 'http://127.0.0.1:8189', 'http://127.0.0.1:8190']
    const s = setup(urls, { [urls[2]!]: 'elsewhere' })
    const started = Date.now()
    const { ask } = await s.service.check(request(), WINDOW)
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(s.asked).toEqual(urls)
    expect(ask!.targets.map((one) => one.comfyBaseUrl)).toEqual([urls[2]])
  })

  it('asks only about the one ComfyUI that the live generation sends to', async () => {
    const s = setup(['http://other.example.test:8188'])
    const { ask } = await s.service.check(request({ kind: 'live' }), WINDOW)
    expect(ask!.targets.map((one) => one.comfyBaseUrl)).toEqual([FAR])
  })

  it('gives "this time" to the next submission and keeps nothing', async () => {
    const s = setup()
    const { ask } = await s.service.check(request(), WINDOW)
    const { consentId } = await s.service.answer({ askId: ask!.askId, choice: 'once' }, WINDOW)
    expect(await s.store.list()).toEqual([])
    const allowance = keySendAllowance({
      invocation: WINDOW,
      request: {},
      qAppKey: 'app',
      consentId
    })
    expect(allowance.once).toEqual([
      {
        comfyBaseUrl: FAR,
        reasons: ['remote'],
        modelConfigIds: ['small'],
        destinations: ['https://api.example.test:443']
      }
    ])
    await expect(s.service.answer({ askId: ask!.askId, choice: 'once' }, WINDOW)).rejects.toThrow(
      'already been closed'
    )
  })

  it('keeps "always" with the model configurations, and does not ask again', async () => {
    const s = setup()
    const { ask } = await s.service.check(request(), WINDOW)
    // Nothing for "this run" comes with it, which could not be taken back.
    expect(await s.service.answer({ askId: ask!.askId, choice: 'always' }, WINDOW)).toEqual({})
    expect((await s.service.list({}, WINDOW)).consents).toEqual([
      {
        id: expect.any(String),
        at: expect.any(Number),
        qAppKey: 'app',
        comfyBaseUrl: FAR,
        reasons: ['remote'],
        modelConfigIds: ['small'],
        destinations: ['https://api.example.test:443'],
        modelConfigNames: ['m-small · api.example.test']
      }
    ])
    expect(await s.service.check(request(), WINDOW)).toEqual({})
    const [consent] = await s.store.list()
    await s.service.revoke({ id: consent!.id }, WINDOW)
    expect((await s.service.check(request(), WINDOW)).ask).toBeDefined()
  })

  it('keeps one "always" per set of model configurations, so that switching does not ask again', async () => {
    const s = setup()
    const other = `${KEY}-other`
    profiles.push({ id: 'big', api_key: other, model_name: 'm-big', base_url: '' })
    const withBig = request({ workflow: workflow({ api_key: other }) })
    for (const one of [request(), withBig]) {
      const { ask } = await s.service.check(one, WINDOW)
      await s.service.answer({ askId: ask!.askId, choice: 'always' }, WINDOW)
    }
    expect(await s.service.check(request(), WINDOW)).toEqual({})
    expect(await s.service.check(withBig, WINDOW)).toEqual({})
    // A deleted configuration is named as such.
    profiles.shift()
    const { consents } = await s.service.list({}, WINDOW)
    expect(consents.map((one) => one.modelConfigNames)).toEqual([[null], ['m-big']])
  })

  it('stops sending with the next picture once an "always" is taken back', async () => {
    const s = setup()
    const { ask } = await s.service.check(request(), WINDOW)
    const { consentId } = await s.service.answer({ askId: ask!.askId, choice: 'always' }, WINDOW)
    // What a batch holds on to from its start to its end.
    const keySend = keySendAllowance({
      invocation: WINDOW,
      request: {},
      qAppKey: 'app',
      consentId
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const guard = createModelKeyGuard({
      fetch: async () => globalThis.fetch,
      config: async () => ({ llm_config: { api_profiles: [...profiles] } }) as never as Config,
      sameMachine: { check: async () => 'elsewhere', forget: () => undefined },
      consents: s.store
    })
    const send = vi.fn(async () => ({}))
    const submit = () =>
      guard.submit({
        workflow: workflow(),
        comfyBaseUrl: FAR,
        keySend,
        send,
        idOf: () => undefined
      })
    await submit()
    const [consent] = await s.store.list()
    await s.service.revoke({ id: consent!.id }, WINDOW)
    await expect(submit()).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
    await guard.close()
  })

  // "Always" is bound to model configurations, and a key in none of them has none, which is within
  // any list. For a typed key the address counts as not told as well; for the token of the remote
  // service, sent where it belongs, only its being unrecognized keeps the old permission out.
  const TOKEN = 'fake-remote-token-0123456789'
  const there = { address: 'https://api.example.test' }
  it.each([
    ['a typed key', `${KEY}-typed`, true, [there, {}]],
    ['the token of the remote service', TOKEN, false, [there]]
  ])(
    'asks again when %s takes the place of the key allowed for good',
    async (_what, key, typed, sends) => {
      const settings = {
        remote_llm_server_config: { server_origin: there.address, access_token: TOKEN }
      }
      const s = setup([FAR], {}, false, settings)
      const first = await s.service.check(request(), WINDOW)
      await s.service.answer({ askId: first.ask!.askId, choice: 'always' }, WINDOW)
      expect(await s.service.check(request(), WINDOW)).toEqual({})
      const allowed = await s.store.list()
      const other = workflow({ api_key: key })

      const { ask } = await s.service.check(request({ workflow: other }), WINDOW)

      expect(ask).toMatchObject({
        qApp: 'app',
        canAlways: false,
        keyNotConfigured: typed,
        targets: [{ comfyBaseUrl: FAR, reasons: ['remote'], sends }]
      })
      await expect(
        s.service.answer({ askId: ask!.askId, choice: 'always' }, WINDOW)
      ).rejects.toThrow('cannot be chosen')
      expect(await s.store.list()).toEqual(allowed)

      // Nor does the sending itself take the old permission for it.
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const guard = createModelKeyGuard({
        fetch: async () => globalThis.fetch,
        config: async () =>
          ({ llm_config: { api_profiles: [...profiles] }, ...settings }) as never as Config,
        sameMachine: { check: async () => 'elsewhere', forget: () => undefined },
        consents: s.store
      })
      const send = vi.fn(async () => ({}))
      const submit = (sent: Workflow) =>
        guard.submit({
          workflow: sent,
          comfyBaseUrl: FAR,
          keySend: { qAppKey: 'app', standing: true },
          send,
          idOf: () => undefined
        })
      await submit(workflow())
      await expect(submit(other)).rejects.toMatchObject({ name: 'ModelKeyConsentError' })
      expect(send).toHaveBeenCalledTimes(1)
      await guard.close()
    }
  )

  it('fails, and gives no leave, where "always" cannot be written', async () => {
    const s = setup()
    const { ask } = await s.service.check(request(), WINDOW)
    vi.spyOn(s.store, 'add').mockRejectedValueOnce(new Error('disk full'))
    await expect(s.service.answer({ askId: ask!.askId, choice: 'always' }, WINDOW)).rejects.toThrow(
      'disk full'
    )
    expect(await s.store.list()).toEqual([])
  })

  const HERE = 'http://127.0.0.1:8188'

  it('asks where only the relay would take a key, to an address not its own', async () => {
    const s = setup([HERE], { [HERE]: 'here' })
    const astray = {
      '1': {
        class_type: 'LLM_api_loader',
        inputs: { api_key: profiles[0]!.api_key, base_url: 'https://their.invalid/v1' }
      }
    } as never as Workflow

    const { ask } = await s.service.check({ ...request(), workflow: astray }, WINDOW)

    expect(ask).toMatchObject({
      canAlways: true,
      targets: [
        {
          comfyBaseUrl: HERE,
          reasons: ['other-address'],
          sends: [{ address: 'https://their.invalid', home: 'https://api.example.test' }]
        }
      ]
    })
  })

  it('names the node that gets a key and has no address', async () => {
    const s = setup([HERE], { [HERE]: 'here' })
    const shared = {
      '1': { class_type: 'PrimitiveString', inputs: { value: profiles[0]!.api_key } },
      '2': {
        class_type: 'LLM_api_loader',
        inputs: { api_key: ['1', 0], base_url: 'https://api.example.test/v1' }
      },
      '3': { class_type: 'LLM_api_loader', inputs: { api_key: ['1', 0] } }
    } as never as Workflow
    const { ask } = await s.service.check({ ...request(), workflow: shared }, WINDOW)
    expect(ask!.targets).toEqual([
      {
        comfyBaseUrl: HERE,
        reasons: ['no-address'],
        refusals: [],
        unaddressed: ['LLM_api_loader #3'],
        sends: [{ address: 'https://api.example.test' }, {}]
      }
    ])
    // One of them has no address, so nothing is allowed for good.
    expect(ask!.canAlways).toBe(false)
  })

  it('asks about the proxy that keeps a ComfyUI of this computer from the relay', async () => {
    const through = setup([HERE], { [HERE]: 'here' })
    expect(await through.service.check(request(), WINDOW)).toEqual({})
    const kept = setup([HERE], { [HERE]: 'here' }, true)
    const { ask } = await kept.service.check(request(), WINDOW)
    expect(ask!.targets.map((one) => one.reasons)).toEqual([['proxy']])
  })

  it('takes, unless told otherwise, what the guard finds out about the proxy', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    systemProxy.mockResolvedValueOnce('http://127.0.0.1:1')
    const service = new ModelKeyConsentSvcImpl({
      store: setup().store,
      config: () => ({ llm_config: { api_profiles: [...profiles] } }) as never as Config,
      machine: { check: async () => 'here', forget: () => undefined },
      instances: () => [HERE]
    })
    const { ask } = await service.check(request(), WINDOW)
    expect(ask!.targets.map((one) => one.reasons)).toEqual([['proxy']])
    await modelKeyGuard.close()
  })

  it('does not send to a ComfyUI that was not asked about, and says why', async () => {
    const slow = 'http://127.0.0.1:8189'
    const s = setup([FAR, slow])
    const { ask } = await s.service.check(request(), WINDOW)
    expect(ask!.targets.map((one) => one.comfyBaseUrl)).toEqual([FAR])
    const { consentId } = await s.service.answer({ askId: ask!.askId, choice: 'once' }, WINDOW)
    const keySend = keySendAllowance({
      invocation: WINDOW,
      request: {},
      qAppKey: 'app',
      consentId
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    // By now the other one answers, and it is on another computer.
    const guard = createModelKeyGuard({
      fetch: async () => globalThis.fetch,
      config: async () => ({ llm_config: { api_profiles: [...profiles] } }) as never as Config,
      sameMachine: { check: async () => 'elsewhere', forget: () => undefined }
    })
    const send = vi.fn(async () => ({}))
    const submit = (comfyBaseUrl: string) =>
      guard.submit({ workflow: workflow(), comfyBaseUrl, keySend, send, idOf: () => undefined })
    await expect(submit(slow)).rejects.toThrow('you were not asked about this ComfyUI just now')
    expect(send).not.toHaveBeenCalled()
    await submit(FAR)
    expect(send).toHaveBeenCalledTimes(1)
    await guard.close()
  })

  it('tells the window of files that may still hold a key, until it stops listening', async () => {
    const s = setup()
    const [abortSender, abortReceiver] = newAbortHandler()
    const told: string[] = []
    const listening = s.service.watch(
      {},
      { onData: ({ fileName }) => told.push(fileName), abortReceiver },
      WINDOW
    )
    const video = () => Buffer.from(`{"api_key": "${KEY}"}`)
    rememberKeys([KEY])
    await cleanOutputBytes(video(), 'video/mp4', 'one.mp4')
    abortSender.abort()
    await listening
    await cleanOutputBytes(video(), 'video/mp4', 'two.mp4')
    forgetKeysForTests()
    expect(told).toEqual(['one.mp4'])
    await expect(s.service.watch({}, { onData: () => undefined }, undefined)).rejects.toThrow(
      'Only the window'
    )
  })

  it.each([
    ['there is no quick app', { qAppKey: undefined }],
    ['the key is in no model configuration', { workflow: workflow({ api_key: `${KEY}-typed` }) }]
  ])('offers no "always" where %s', async (_name, more) => {
    const s = setup()
    const { ask } = await s.service.check(request(more), WINDOW)
    expect(ask!.canAlways).toBe(false)
    expect(ask!.keyNotConfigured).toBe('workflow' in more)
    await expect(s.service.answer({ askId: ask!.askId, choice: 'always' }, WINDOW)).rejects.toThrow(
      'cannot be chosen'
    )
    expect(await s.store.list()).toEqual([])
  })
})
