import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  clearMagicAgentTrustedRouteBindingsForTest,
  registerMagicAgentTrustedRouteBinding
} from '../magicAgentRuntime/trustedRouteBinding'
import {
  createModelKeyConsentStore,
  grantKeySendOnce,
  isKeySendAllowed,
  keySendAllowance,
  markSavedQuickAppRequest,
  readKeySendAllowance,
  storedKeySendAllowance,
  type KeySendWanted,
  type ModelKeyConsentStore
} from './llmKeyConsent'

const URL = 'file:///app/index.html'
const WINDOW = { methodName: 'x', senderId: 7, senderUrl: URL, frameUrl: URL, isMainFrame: true }
const COMFY = 'http://comfy.example.test:8188'
const wanted = (more: Partial<KeySendWanted> = {}): KeySendWanted => ({
  comfyBaseUrl: COMFY,
  reasons: ['remote'],
  modelConfigIds: ['small'],
  destinations: ['https://model.example.test:443'],
  unrecognized: false,
  ...more
})
const once = {
  comfyBaseUrl: COMFY,
  reasons: ['remote' as const],
  modelConfigIds: ['small'],
  destinations: ['https://model.example.test:443']
}
const record = {
  qAppKey: 'app',
  comfyBaseUrl: COMFY,
  reasons: ['remote' as const, 'azure' as const],
  modelConfigIds: ['small'],
  destinations: ['https://model.example.test:443']
}

let folder: string
let file: string
let store: ModelKeyConsentStore

beforeEach(async () => {
  await fs.mkdir('/tmp', { recursive: true })
  folder = await fs.mkdtemp('/tmp/magicpot-consent-')
  file = path.join(folder, 'model-key-consents.json')
  store = createModelKeyConsentStore({ file: async () => file })
  registerMagicAgentTrustedRouteBinding(7, undefined, {
    trustedUrl: URL,
    trustedWebContents: { id: 7, isDestroyed: () => false } as never
  })
})

afterEach(async () => {
  clearMagicAgentTrustedRouteBindingsForTest()
  await fs.rm(folder, { recursive: true, force: true })
})

describe('what the user allowed for good', () => {
  it('covers the same quick app, ComfyUI, reasons and model configurations, and nothing more', async () => {
    await store.add([record])
    expect(await store.covers('app', wanted())).toBe(true)
    expect(await store.covers('app', wanted({ comfyBaseUrl: `${COMFY}/` }))).toBe(true)
    for (const other of [
      wanted({ reasons: ['remote', 'unclear'] }),
      wanted({ modelConfigIds: ['small', 'master'] }),
      wanted({ modelConfigIds: ['master'] }),
      wanted({ comfyBaseUrl: 'http://comfy.example.test:8189' }),
      wanted({ unrecognized: true })
    ])
      expect(await store.covers('app', other)).toBe(false)
    expect(await store.covers('other', wanted())).toBe(false)
  })

  it('is listed and taken back one by one, and a newer word replaces the older', async () => {
    await store.add([record, { ...record, qAppKey: 'second' }])
    await store.add([{ ...record, reasons: ['azure'] }])
    const listed = await store.list()
    expect(listed.map((one) => [one.qAppKey, one.reasons])).toEqual([
      ['second', ['remote', 'azure']],
      ['app', ['azure']]
    ])
    await store.revoke(listed[0]!.id)
    expect((await store.list()).map((one) => one.qAppKey)).toEqual(['app'])
  })

  it('writes only its own fields, so that what it wrote can be read back', async () => {
    const more = { ...record, comfyBaseUrl: `${COMFY}/`, refusals: ['query'], apiKey: 'no' }
    await store.add([more])
    expect(await store.list()).toEqual([
      { ...record, id: expect.any(String), at: expect.any(Number) }
    ])
    expect(await fs.readFile(file, 'utf8')).not.toContain('refusals')
  })

  it('loses nothing that was there, and puts nothing aside, as more is added', async () => {
    await store.add([record])
    const [first] = await store.list()
    await store.add([{ ...record, qAppKey: 'second' }])
    expect(await store.list()).toEqual([first, expect.objectContaining({ qAppKey: 'second' })])
    expect(await fs.readdir(folder)).toEqual(['model-key-consents.json'])
  })

  it('does not replace the file with one that it could not read back', async () => {
    await store.add([record])
    const before = await fs.readFile(file, 'utf8')
    await expect(store.add([{ ...record, qAppKey: 'second', modelConfigIds: [] }])).rejects.toThrow(
      'cannot be read back'
    )
    expect(await fs.readFile(file, 'utf8')).toBe(before)
    expect(await fs.readdir(folder)).toEqual(['model-key-consents.json'])
  })

  it('keeps records for other model configurations apart and never puts them together', async () => {
    await store.add([record])
    await store.add([{ ...record, reasons: ['unclear'], modelConfigIds: ['master'] }])
    expect(await store.list()).toHaveLength(2)
    expect(await store.covers('app', wanted())).toBe(true)
    // Each was said of its own: no sum of them was.
    expect(await store.covers('app', wanted({ modelConfigIds: ['small', 'master'] }))).toBe(false)
    expect(await store.covers('app', wanted({ reasons: ['unclear'] }))).toBe(false)
  })

  it('keeps both of two that are added at the same time', async () => {
    await Promise.all([store.add([record]), store.add([{ ...record, qAppKey: 'second' }])])
    expect(await store.list()).toHaveLength(2)
    expect(await fs.readdir(folder)).toEqual(['model-key-consents.json'])
  })

  const stored = { ...record, id: 'i', at: 1 }
  it.each([
    ['not JSON', '{'],
    ['another version', JSON.stringify({ version: 2, consents: [stored] })],
    ['a field it does not know', JSON.stringify({ version: 1, consents: [stored], all: true })],
    [
      'a record with a field it does not know',
      JSON.stringify({ version: 1, consents: [{ ...stored, allQuickApps: true }] })
    ],
    [
      'a reason it does not know',
      JSON.stringify({ version: 1, consents: [{ ...stored, reasons: ['anything'] }] })
    ],
    [
      'no model configuration',
      JSON.stringify({ version: 1, consents: [{ ...stored, modelConfigIds: [] }] })
    ],
    ['a list', '[]'],
    ['nothing', 'null']
  ])(
    'takes a file that holds %s as no consent, and does not write over it',
    async (_name, text) => {
      await fs.writeFile(file, text)
      expect(await store.list()).toEqual([])
      expect(await store.covers('app', wanted())).toBe(false)
      expect(await fs.readFile(file, 'utf8')).toBe(text)
      await store.add([record])
      expect(await store.list()).toHaveLength(1)
      const aside = (await fs.readdir(folder)).filter((name) => name.endsWith('.bad'))
      expect(aside).toHaveLength(1)
      expect(await fs.readFile(path.join(folder, aside[0]!), 'utf8')).toBe(text)
    }
  )
})

describe('what one submission may rely on', () => {
  const allowance = (
    invocation: typeof WINDOW | undefined,
    consentId?: string,
    request: object = {},
    qAppKey: string | undefined = 'app'
  ) => keySendAllowance({ invocation, request, qAppKey, consentId })

  it('counts an "always" for the window, and not for an agent with a workflow of its own', async () => {
    await store.add([record])
    expect(await isKeySendAllowed(store, allowance(WINDOW), wanted())).toBe(true)
    // The same quick app named by code of main that brought its own workflow.
    expect(await isKeySendAllowed(store, allowance(undefined), wanted())).toBe(false)
    const saved = {}
    markSavedQuickAppRequest(saved)
    expect(await isKeySendAllowed(store, allowance(undefined, undefined, saved), wanted())).toBe(
      true
    )
    expect(await isKeySendAllowed(store, undefined, wanted())).toBe(false)
  })

  it.each([
    ['a frame in the window', { ...WINDOW, isMainFrame: false }],
    ['another window', { ...WINDOW, senderId: 8 }],
    ['another page', { ...WINDOW, frameUrl: 'http://example.test/' }]
  ])('gives %s neither "always" nor "this time"', (_name, invocation) => {
    const consentId = grantKeySendOnce('app', [once])
    const marked = {}
    markSavedQuickAppRequest(marked)
    expect(allowance(invocation, consentId, marked)).toEqual({ qAppKey: 'app', standing: false })
    // And it is still there for the window.
    expect(allowance(WINDOW, consentId).once).toHaveLength(1)
  })

  it('gives "this time" once, for the quick app, the ComfyUI and the reasons it was said for', async () => {
    const consentId = grantKeySendOnce('app', [once])
    expect(allowance(WINDOW, consentId, {}, 'other').once).toBeUndefined()
    const given = { ...allowance(WINDOW, consentId), standing: false }
    expect(allowance(WINDOW, consentId).once).toBeUndefined()
    expect(await isKeySendAllowed(store, given, wanted())).toBe(true)
    for (const other of [
      wanted({ reasons: ['azure'] }),
      wanted({ comfyBaseUrl: 'http://comfy.example.test:8189' }),
      // Another model configuration, or one that has gone or whose key was changed.
      wanted({ modelConfigIds: ['big'] }),
      wanted({ modelConfigIds: ['small', 'big'] }),
      wanted({ modelConfigIds: [], unrecognized: true })
    ])
      expect(await isKeySendAllowed(store, given, other)).toBe(false)
  })

  it('keeps "this time" out of what is stored with a job, and takes none from what was', () => {
    const given = { qAppKey: 'app', standing: true, once: [once] }
    expect(storedKeySendAllowance(given)).toEqual({ qAppKey: 'app', standing: true })
    expect(storedKeySendAllowance(undefined)).toBeUndefined()
    // As a file written by an earlier build would hold it.
    expect(readKeySendAllowance(JSON.parse(JSON.stringify(given)))).toEqual({
      qAppKey: 'app',
      standing: true
    })
    expect(readKeySendAllowance({ standing: 'yes' })).toEqual({ standing: false })
    for (const bad of [undefined, null, 'x', 1]) expect(readKeySendAllowance(bad)).toBeUndefined()
  })
})

describe('a permission and the addresses it was given for', () => {
  const HOME = 'https://model.example.test:443'
  const THEIRS = 'https://their-server.invalid:443'

  it('does not hold once the address has changed, and each address has its own', async () => {
    await store.add([record])
    const moved = wanted({ destinations: [THEIRS] })

    expect(await store.covers('app', moved)).toBe(false)
    expect(await store.covers('app', wanted({ destinations: [HOME, THEIRS] }))).toBe(false)

    await store.add([{ ...record, destinations: [THEIRS] }])
    expect(await store.covers('app', moved)).toBe(true)
    expect(await store.covers('app', wanted())).toBe(true)
  })

  it('never holds where the address cannot be told', async () => {
    await store.add([{ ...record, destinations: ['unknown'] }])

    expect(await store.covers('app', wanted({ destinations: ['unknown'] }))).toBe(false)
  })

  it('no longer holds when it was given before addresses were kept, and the file stays', async () => {
    const { destinations: _none, ...old } = { ...record, id: 'old', at: 1 }
    await fs.writeFile(file, JSON.stringify({ version: 1, consents: [old] }), 'utf8')

    expect(await store.covers('app', wanted())).toBe(false)
    expect((await store.list()).map((one) => one.id)).toEqual(['old'])

    await store.add([record])
    expect(await store.covers('app', wanted())).toBe(true)
    expect(await fs.readdir(folder)).toEqual([path.basename(file)])
  })
})
