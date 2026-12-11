import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type LLMAPIProfile } from '@shared/config/config'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
const h = vi.hoisted(() => ({ ensure: vi.fn(), refresh: vi.fn(), fetch: vi.fn() }))
vi.mock('./codexOAuth', () => ({
  ensureCodexCliAuthTokens: h.ensure,
  forceRefreshCodexCliAuthTokens: h.refresh
}))
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
vi.unmock('node:fs')
import { createCodexThreadImageGenerator } from './codexThreadImageGenerator'
import { CODEX_IMAGE_MODEL } from './codexImageClient'
import { __resetCodexRequestGovernorForTests } from './codexRequestGovernor'
import {
  CodexImageModelCooldownStore,
  closeImageModelCooldownStores
} from './codexImageModelCooldownStore'
const profile: LLMAPIProfile = {
  id: 'chosen',
  model_name: 'text-fixture',
  call_type: 'cliproxyapi',
  base_url: 'https://custom.fixture/codex',
  api_key: 'configured-fixture-key'
}
const request: LLMChatReq = {
  profileId: 'chosen',
  messages: [{ role: 'user', content: 'make a picture' }]
}
let config = structuredClone(DEFAULT_CONFIG)
const factory = (req = request) =>
  createCodexThreadImageGenerator(req, { config, currentConfig: () => config, fetchImpl: h.fetch })
const generate = (generator: NonNullable<ReturnType<typeof factory>>) =>
  generator.generate('frog', {
    transparentBackground: true,
    signal: new AbortController().signal
  })
const edit = (generator: NonNullable<ReturnType<typeof factory>>) =>
  generator.edit('fixture edit', ['data:image/png;base64,QUJD'], {
    transparentBackground: true,
    signal: new AbortController().signal
  })
beforeEach(() => {
  config = structuredClone(DEFAULT_CONFIG)
  config.use_remote_llm = false
  config.llm_config.api_profiles = [{ ...profile }]
  h.fetch
    .mockReset()
    .mockImplementation(async () =>
      Response.json({ data: [{ b64_json: 'QUJD' }], output_format: 'png' })
    )
  h.ensure
    .mockReset()
    .mockResolvedValue({ accessToken: 'oauth-fixture', accountId: 'account-fixture' })
  h.refresh.mockReset()
  __resetCodexRequestGovernorForTests()
})
afterEach(() => __resetCodexRequestGovernorForTests())

describe('explicit action on a saved Images service', () => {
  const images: LLMAPIProfile = {
    id: 'pictures',
    model_name: 'gpt-image-1',
    provider: 'openai',
    api_mode: 'images',
    model_use: 'image',
    call_type: 'api',
    base_url: 'https://pictures.fixture/v1',
    api_key: 'picture-fixture'
  }
  const explicit = (id = images.id) =>
    createCodexThreadImageGenerator(
      { messages: [], profileId: id },
      {
        config,
        currentConfig: () => config,
        fetchImpl: h.fetch,
        explicit: true
      }
    )

  it.each([
    ['https://pictures.fixture/v1', 'https://pictures.fixture/v1'],
    ['https://pictures.fixture/v1/images/edits/', 'https://pictures.fixture/v1'],
    ['https://api.openai.com/v1/images/generations', 'https://api.openai.com/v1']
  ])(
    'uses native Images for the explicit service %s, not chat or a stale link',
    async (url, base) => {
      config.llm_config.api_profiles = [
        { ...images, base_url: url, codex_image_profile_id: profile.id },
        profile
      ]
      const generator = explicit()!
      expect(generator.approval).toEqual({
        backend: 'openai-images-api-key',
        endpoint: base,
        profileId: images.id
      })
      expect(factory({ messages: [], profileId: images.id })).toBeUndefined()
      expect(h.fetch).not.toHaveBeenCalled()
      await generate(generator)
      await edit(generator)
      expect(h.fetch.mock.calls.map(([target]) => target)).toEqual([
        `${base}/images/generations`,
        `${base}/images/edits`
      ])
      expect(h.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer picture-fixture')
      expect(JSON.parse(h.fetch.mock.calls[0][1].body).model).toBe(CODEX_IMAGE_MODEL)
      expect(h.fetch.mock.calls[1][1].body).toBeInstanceOf(FormData)
      expect(h.ensure).not.toHaveBeenCalled()
      expect(h.refresh).not.toHaveBeenCalled()
    }
  )

  it('pins an explicit chat binding and fails closed when its service or destination changes', async () => {
    config.llm_config.api_profiles = [images, { ...profile, codex_image_profile_id: images.id }]
    const generator = explicit(profile.id)!
    expect(generator.approval.profileId).toBe(images.id)
    config.llm_config.api_profiles[0].api_key = 'another-fixture'
    await expect(generate(generator)).rejects.toThrow('changed')
    config.use_remote_llm = true
    expect(explicit()).toBeUndefined()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })

  it.each<Partial<LLMAPIProfile>>([
    { call_type: 'local' },
    { provider: 'gemini' },
    { model_use: 'ocr' },
    { api_mode: 'responses' },
    { auth_mode: 'codex_oauth' },
    { api_key: '' },
    { api_key: 'one\r\ntwo' },
    { base_url: 'http://unsafe.fixture/v1' },
    { base_url: 'https://pictures.fixture/v1?key=x' },
    { base_url: 'https://api.openai.com/other' }
  ])('never picks another account when the selected image service is ineligible (%j)', (patch) => {
    config.llm_config.api_profiles = [{ ...images, ...patch }, profile]
    expect(explicit()).toBeUndefined()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })
})

describe('MAIN-only selected Codex image backend capability, no provider work in discovery', () => {
  it.each([
    ['codex-json-api-key', profile, true],
    ['codex-json-oauth', { ...profile, call_type: 'codex', auth_mode: 'codex_oauth' }, true],
    ['openai-images-api-key', { ...profile, base_url: 'https://gateway.fixture/v1' }, false]
  ] as const)(
    '%s determines GIF capability regardless of legacy profile values or renderer hints',
    (backend, imageProfile, supportsGif) => {
      config.llm_config.api_profiles[0] = { ...imageProfile }
      const linked = useSeparateTextProfile()
      const [target, source] = config.llm_config.api_profiles
      for (const req of [request, linked]) {
        expect(factory(req)).toMatchObject({ gifEnabled: supportsGif, approval: { backend } })
      }
      // Old JSON may contain this field on the text profile, its target, or both. Neither it nor
      // request-level claims may decide the capability; only MAIN's selected endpoint does.
      for (const legacyValue of [false, true, null, 'true', 1, {}]) {
        Object.assign(source, { codex_image_gif_enabled: legacyValue })
        Object.assign(target, { codex_image_gif_enabled: !supportsGif })
        const rendererClaim = {
          ...linked,
          gifEnabled: !supportsGif,
          codex_image_gif_enabled: !supportsGif
        }
        expect(factory(rendererClaim)).toMatchObject({
          gifEnabled: supportsGif,
          approval: { backend }
        })
      }
      expect(h.ensure).not.toHaveBeenCalled()
      expect(h.refresh).not.toHaveBeenCalled()
      expect(h.fetch).not.toHaveBeenCalled()
    }
  )

  it('sends flat GIF controls on a linked Codex backend with no GIF setting on either profile', async () => {
    const req = useSeparateTextProfile()
    const generator = factory(req)!
    expect(generator).toHaveProperty('gifEnabled', true)
    const params = {
      transparentBackground: false,
      gif: { frameCount: 2, frameDurationMs: 100 },
      signal: new AbortController().signal
    }
    // A GIF request gets a GIF back; the client refuses a still answer to it.
    h.fetch.mockImplementation(async () =>
      Response.json({ data: [{ b64_json: 'R0lGODlhAQABAAAAACw=' }], output_format: 'gif' })
    )
    await generator.generate('GIF fixture', params)
    await generator.edit('GIF edit', ['data:image/png;base64,QUJD'], params)
    for (const [, init] of h.fetch.mock.calls) {
      expect(JSON.parse(String(init.body))).toMatchObject({
        output_format: 'gif',
        frame_count: 2,
        frame_duration_ms: 100
      })
    }
    config.llm_config.api_profiles[0].base_url = 'https://gateway.fixture/v1'
    await expect(generator.generate('stale', params)).rejects.toThrow('changed')
    const imagesApi = factory(req)!
    expect(imagesApi).toMatchObject({
      gifEnabled: false,
      approval: { backend: 'openai-images-api-key' }
    })
    await expect(imagesApi.generate('unsupported', params)).rejects.toThrow(
      /GIF output is not enabled/
    )
    await expect(
      imagesApi.edit('unsupported', ['data:image/png;base64,QUJD'], params)
    ).rejects.toThrow(/GIF output is not enabled/)
    expect(h.fetch).toHaveBeenCalledTimes(2)
    expect(h.ensure).not.toHaveBeenCalled()
  })
  it('revokes a GIF request if the selected OAuth profile is edited during credential preparation', async () => {
    Object.assign(config.llm_config.api_profiles[0], {
      call_type: 'codex',
      auth_mode: 'codex_oauth'
    })
    const generator = factory()!
    expect(generator.gifEnabled).toBe(true)
    h.ensure.mockImplementation(async () => {
      config.llm_config.api_profiles[0].model_name = 'changed-during-auth'
      return { accessToken: 'oauth-fixture', accountId: 'account-fixture' }
    })
    await expect(
      generator.generate('GIF must not dispatch', {
        transparentBackground: false,
        gif: {},
        signal: new AbortController().signal
      })
    ).rejects.toThrow('changed')
    expect(h.ensure).toHaveBeenCalledOnce()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })
  const useSeparateTextProfile = (selection: unknown = 'chosen') => {
    const text = {
      id: 'text-only',
      model_name: 'ordinary-text',
      call_type: 'api',
      base_url: 'https://text.fixture/v1',
      api_key: 'text-key-must-not-upload'
    } as LLMAPIProfile & { codex_image_profile_id?: unknown }
    Object.assign(text, { codex_image_profile_id: selection })
    config.llm_config.api_profiles.push(text as LLMAPIProfile)
    return { ...request, profileId: text.id }
  }

  it.each(['key', 'oauth'] as const)(
    'uses only a user-linked %s image profile for a non-Codex text model',
    async (mode) => {
      if (mode === 'oauth')
        config.llm_config.api_profiles[0] = {
          ...profile,
          call_type: 'codex',
          auth_mode: 'codex_oauth'
        }
      const generator = factory(useSeparateTextProfile())
      expect(generator?.approval.profileId).toBe('chosen')
      expect(h.ensure).not.toHaveBeenCalled()
      expect(h.fetch).not.toHaveBeenCalled()
      await generate(generator!)
      await edit(generator!)
      expect(h.fetch).toHaveBeenCalledTimes(2)
      for (const [url, init] of h.fetch.mock.calls) {
        expect(String(url)).toContain(
          mode === 'key'
            ? 'https://custom.fixture/codex/images/'
            : 'https://chatgpt.com/backend-api/codex/images/'
        )
        expect(init.headers.Authorization).toBe(
          mode === 'key' ? 'Bearer configured-fixture-key' : 'Bearer oauth-fixture'
        )
        expect(JSON.stringify(init)).not.toContain('text-key-must-not-upload')
      }
    }
  )

  it.each([undefined, null, '', ' ', false, 42, 'unknown', 'chosen::codex-model::model'])(
    'automatically uses the first eligible profile for a non-Codex text model with selection %j',
    (selection) => {
      const req = useSeparateTextProfile(selection)
      if (selection === undefined)
        Reflect.deleteProperty(config.llm_config.api_profiles[1], 'codex_image_profile_id')
      expect(factory(req)?.approval).toEqual({
        backend: 'codex-json-api-key',
        endpoint: 'https://custom.fixture/codex',
        profileId: 'chosen'
      })
      expect(h.fetch).not.toHaveBeenCalled()
      expect(h.ensure).not.toHaveBeenCalled()
    }
  )

  it('falls back to the profile own backend when its saved image link is no longer eligible', () => {
    config.llm_config.api_profiles.unshift({ ...profile, id: 'first-eligible', api_key: 'other' })
    Object.assign(config.llm_config.api_profiles[1], { codex_image_profile_id: 'missing' })
    expect(factory()?.approval.profileId).toBe('chosen')
    Object.assign(config.llm_config.api_profiles[1], { codex_image_profile_id: 'first-eligible' })
    expect(factory()?.approval.profileId).toBe('first-eligible')
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it.each([
    'duplicate-image',
    'duplicate-text',
    'unsupported-image',
    'mixed-image-auth',
    'image-source'
  ] as const)('declines an invalid linked configuration: %s', (mutation) => {
    const req = useSeparateTextProfile()
    if (mutation === 'duplicate-image') config.llm_config.api_profiles.push({ ...profile })
    if (mutation === 'duplicate-text')
      config.llm_config.api_profiles.push({ ...config.llm_config.api_profiles[1] })
    if (mutation === 'unsupported-image') config.llm_config.api_profiles[0].call_type = 'api'
    if (mutation === 'mixed-image-auth') config.llm_config.api_profiles[0].auth_mode = 'codex_oauth'
    if (mutation === 'image-source') config.llm_config.api_profiles[1].model_use = 'image'
    expect(factory(req)).toBeUndefined()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })

  it.each([
    'source-deleted',
    'source-duplicate',
    'source-key',
    'link-deleted',
    'link-changed',
    'image-key',
    'image-deleted'
  ] as const)('revokes the linked capability after %s', async (mutation) => {
    const generator = factory(useSeparateTextProfile())!
    expect(generator).toBeDefined()
    if (mutation === 'source-deleted') config.llm_config.api_profiles.splice(1, 1)
    if (mutation === 'source-duplicate')
      config.llm_config.api_profiles.push({ ...config.llm_config.api_profiles[1] })
    if (mutation === 'source-key') config.llm_config.api_profiles[1].api_key = 'changed-text-key'
    if (mutation === 'link-deleted')
      Reflect.deleteProperty(config.llm_config.api_profiles[1], 'codex_image_profile_id')
    if (mutation === 'link-changed')
      Object.assign(config.llm_config.api_profiles[1], { codex_image_profile_id: 'other' })
    if (mutation === 'image-key') config.llm_config.api_profiles[0].api_key = 'changed-image-key'
    if (mutation === 'image-deleted') config.llm_config.api_profiles.splice(0, 1)
    expect(() => generator.assertCurrent()).toThrow('changed')
    await expect(generate(generator)).rejects.toThrow('changed')
    await expect(edit(generator)).rejects.toThrow('changed')
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })

  it('does not follow transitive profile links or try another credential', async () => {
    Object.assign(config.llm_config.api_profiles[0], { codex_image_profile_id: 'never-follow' })
    config.llm_config.api_profiles.push({ ...profile, id: 'never-follow', api_key: 'must-not-use' })
    const generator = factory(useSeparateTextProfile())!
    await generate(generator)
    expect(h.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer configured-fixture-key')
  })

  it('discards late output after the text-to-image selection changes', async () => {
    const generator = factory(useSeparateTextProfile())!
    expect(generator).toBeDefined()
    h.fetch.mockImplementation(async () => {
      Reflect.deleteProperty(config.llm_config.api_profiles[1], 'codex_image_profile_id')
      return Response.json({ data: [{ b64_json: 'QUJD' }], output_format: 'png' })
    })
    await expect(generate(generator)).rejects.toThrow('changed')
    expect(h.fetch).toHaveBeenCalledOnce()
  })

  it('does not accept model/renderer request fields as an image-profile selection', () => {
    const req = useSeparateTextProfile()
    Reflect.deleteProperty(config.llm_config.api_profiles[1], 'codex_image_profile_id')
    config.llm_config.api_profiles.push({ ...profile, id: 'requested', api_key: 'must-not-use' })
    expect(
      factory({ ...req, codex_image_profile_id: 'requested' } as LLMChatReq)?.approval.profileId
    ).toBe('chosen')
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('ignores changes to an unrelated profile without selecting its credentials', async () => {
    const generator = factory(useSeparateTextProfile())!
    config.llm_config.api_profiles.push({
      ...profile,
      id: 'unrelated',
      api_key: 'not-for-this-request'
    })
    generator.assertCurrent()
    await generate(generator)
    expect(h.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer configured-fixture-key')
  })

  it('does not dispatch linked OAuth after the relation is cleared during auth', async () => {
    config.llm_config.api_profiles[0] = { ...profile, call_type: 'codex', auth_mode: 'codex_oauth' }
    const generator = factory(useSeparateTextProfile())!
    let release!: (value: { accessToken: string }) => void
    h.ensure.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const pending = generate(generator)
    Reflect.deleteProperty(config.llm_config.api_profiles[1], 'codex_image_profile_id')
    release({ accessToken: 'oauth-fixture' })
    await expect(pending).rejects.toThrow('changed')
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it.each([
    { profileScope: 'qapp' },
    { comparisonRouting: 'configured' },
    { imageGenerationOptions: { enabled: true } },
    { skillRuntime: { skillId: 'explicit' } }
  ])('does not enable linked images for a non-ordinary request %j', (patch) => {
    expect(factory({ ...useSeparateTextProfile(), ...patch } as LLMChatReq)).toBeUndefined()
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('uses native Images on a /v1 gateway: JSON generation, multipart editing, no OAuth or Responses fallback', async () => {
    config.llm_config.api_profiles[0].base_url = 'https://gateway.fixture/v1/'
    const generator = factory()!
    expect(generator.approval.backend).toBe('openai-images-api-key')
    expect(h.fetch).not.toHaveBeenCalled()
    await generate(generator)
    await edit(generator)
    expect(h.fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://gateway.fixture/v1/images/generations',
      'https://gateway.fixture/v1/images/edits'
    ])
    expect(JSON.parse(h.fetch.mock.calls[0][1].body)).toMatchObject({
      model: CODEX_IMAGE_MODEL,
      prompt: 'frog'
    })
    const init = h.fetch.mock.calls[1][1]
    expect(init.body).toBeInstanceOf(FormData)
    expect(init.body.get('model')).toBe(CODEX_IMAGE_MODEL)
    expect(init.body.get('image').type).toBe('image/png')
    expect(init.headers['Content-Type']).toBeUndefined()
    expect(h.ensure).not.toHaveBeenCalled()
    h.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    await expect(generate(generator)).rejects.toMatchObject({ retryBlocked: true })
    expect(h.fetch).toHaveBeenCalledTimes(3)
  })

  it('persists only proven refusals across generators; re-probes newest after expiry', async () => {
    config.llm_config.api_profiles[0].base_url = 'https://gateway.fixture/v1'
    let now = 1000
    const root = mkdtempSync(join(tmpdir(), 'image-gen-gateway-'))
    const call = (prompt: string) =>
      createCodexThreadImageGenerator(request, {
        config,
        currentConfig: () => config,
        fetchImpl: h.fetch,
        cooldown: new CodexImageModelCooldownStore(
          () => join(root, 'model.sqlite'),
          () => now
        )
      })!.generate(prompt, { transparentBackground: true, signal: new AbortController().signal })
    const reject = () => Response.json({ error: { code: 'unsupported_model' } }, { status: 400 })
    try {
      h.fetch
        .mockResolvedValueOnce(reject())
        .mockResolvedValueOnce(reject())
        .mockResolvedValueOnce(reject())
      await call('first')
      await call('second')
      now += 60_000
      h.fetch
        .mockResolvedValueOnce(reject())
        .mockResolvedValueOnce(reject())
        .mockResolvedValueOnce(reject())
        .mockResolvedValueOnce(reject())
      await expect(call('third')).rejects.toMatchObject({ retryBlocked: true, statusCode: 400 })
      await expect(call('fourth')).rejects.toMatchObject({
        retryBlocked: true,
        message: expect.stringContaining('no request sent')
      })
      const calls = h.fetch.mock.calls
      expect(calls.map(([, init]) => JSON.parse(init.body).model)).toEqual([
        CODEX_IMAGE_MODEL,
        'gpt-image-2',
        'gpt-image-1.5',
        'gpt-image-1',
        'gpt-image-1',
        CODEX_IMAGE_MODEL,
        'gpt-image-2',
        'gpt-image-1.5',
        'gpt-image-1'
      ])
      expect(calls.map(([url]) => url)).toEqual(
        Array(9).fill('https://gateway.fixture/v1/images/generations')
      )
      expect(new Set(calls.map(([, init]) => init.headers.Authorization))).toEqual(
        new Set(['Bearer configured-fixture-key'])
      )
      expect(new Set(calls.map(([, init]) => init.headers['Idempotency-Key'])).size).toBe(9)
      expect(JSON.parse(calls[1][1].body)).toEqual({
        ...JSON.parse(calls[0][1].body),
        model: 'gpt-image-2'
      })
      expect(h.ensure).not.toHaveBeenCalled()
    } finally {
      closeImageModelCooldownStores()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(['config', 'abort', 'invocation'] as const)(
    'rechecks %s at fallback wire dispatch',
    async (reason) => {
      config.llm_config.api_profiles[0].base_url = 'https://gateway.fixture/v1'
      const controller = new AbortController()
      let live = true
      // Revoke just after the first refusal was fully read and recorded, before dispatch of model 2.
      const cooldown = {
        probe: () => ({ cooling: false, revision: null }),
        succeeded: vi.fn(),
        rejected: () => {
          if (reason === 'config') config.use_remote_llm = true
          if (reason === 'abort') controller.abort(Error('cancelled'))
          if (reason === 'invocation') live = false
        }
      }
      const generator = createCodexThreadImageGenerator(request, {
        config,
        currentConfig: () => config,
        fetchImpl: h.fetch,
        cooldown
      })!
      h.fetch.mockResolvedValueOnce(
        Response.json({ error: { code: 'unsupported_model' } }, { status: 400 })
      )
      await expect(
        generator.generate('revoked', {
          transparentBackground: false,
          signal: controller.signal,
          assertLive() {
            if (!live) throw Error('ended')
          }
        })
      ).rejects.toThrow(/changed|cancelled|ended/)
      expect(h.fetch).toHaveBeenCalledOnce()
    }
  )

  it('uses only explicit CLIProxy endpoint/key, not another profile, key rotation, model discovery or OAuth', async () => {
    config.llm_config.api_profiles.push({ ...profile, id: 'unselected', api_key: 'different-key' })
    config.llm_config.api_profiles[0].backup_api_keys = ['must-not-use']
    const generator = factory()!
    expect(generator.approval).toEqual({
      backend: 'codex-json-api-key',
      endpoint: 'https://custom.fixture/codex',
      profileId: 'chosen'
    })
    expect(JSON.stringify(generator.approval)).not.toContain(profile.api_key)
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
    await generate(generator)
    expect(h.fetch).toHaveBeenCalledOnce()
    expect(h.fetch.mock.calls[0][0]).toBe('https://custom.fixture/codex/images/generations')
    expect(h.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer configured-fixture-key')
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('binds OAuth to fixed origin and never sends a configured placeholder key/base URL', async () => {
    config.llm_config.api_profiles[0] = { ...profile, call_type: 'codex', auth_mode: 'codex_oauth' }
    const generator = factory()!
    expect(generator.approval.backend).toBe('codex-json-oauth')
    expect(h.ensure).not.toHaveBeenCalled()
    await generate(generator)
    expect(h.ensure).toHaveBeenCalledOnce()
    expect(h.fetch.mock.calls[0][0]).toBe(
      'https://chatgpt.com/backend-api/codex/images/generations'
    )
    expect(h.fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer oauth-fixture')
    expect(h.fetch.mock.calls[0][1].body).not.toContain(profile.api_key)
  })

  it('resolves a selected Codex-model suffix without scanning other credentials', () => {
    expect(
      factory({ ...request, profileId: 'chosen::codex-model::opaque%2Fmodel' })?.approval.profileId
    ).toBe('chosen')
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it.each([
    { profileId: undefined },
    { profileId: 'unknown' },
    { profileScope: 'qapp' },
    { comparisonRouting: 'configured' },
    { imageGenerationOptions: { enabled: true } },
    { imageGenerationOptions: { enabled: false, action: 'edit' } },
    { imageGenerationOptions: { enabled: false, quality: 'high' } },
    { skillRuntime: { skillId: 'explicit' } }
  ])('declines non-ordinary/implicit selection %j', (patch) => {
    expect(factory({ ...request, ...patch } as LLMChatReq)).toBeUndefined()
    expect(h.ensure).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it.each([
    { call_type: 'api' },
    { call_type: 'codex' },
    { call_type: 'cliproxyapi', auth_mode: 'codex_oauth' },
    { call_type: 'api', auth_mode: 'codex_oauth' },
    { model_use: 'image' },
    { model_use: 'ocr' },
    { api_key: '' },
    { api_key: 'bad\r\nkey' },
    { base_url: 'https://api.openai.com./v1' },
    { base_url: 'https://custom.fixture/v1/%69mages/%65dits' },
    { base_url: 'https://user:pass@custom.fixture/v1' },
    { base_url: 'https://custom.fixture?token=key' },
    { base_url: 'http://public.fixture/v1' }
  ])('does not offer mixed, unsupported or invalid credential configuration %j', (patch) => {
    config.llm_config.api_profiles[0] = { ...profile, ...patch } as LLMAPIProfile
    expect(factory()).toBeUndefined()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })

  it.each([
    'remote',
    'duplicate',
    'missing',
    'changed-key',
    'changed-endpoint',
    'changed-auth'
  ] as const)('rejects %s configuration mutation before dispatch', async (mutation) => {
    const generator = factory()!
    if (mutation === 'remote') config.use_remote_llm = true
    if (mutation === 'duplicate') config.llm_config.api_profiles.push({ ...profile })
    if (mutation === 'missing') config.llm_config.api_profiles = []
    if (mutation === 'changed-key') config.llm_config.api_profiles[0].api_key = 'new-key'
    if (mutation === 'changed-endpoint')
      config.llm_config.api_profiles[0].base_url = 'https://new.fixture'
    if (mutation === 'changed-auth') config.llm_config.api_profiles[0].auth_mode = 'codex_oauth'
    expect(() => generator.assertCurrent()).toThrow('changed')
    await expect(generate(generator)).rejects.toThrow('changed')
    await expect(edit(generator)).rejects.toThrow('changed')
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })

  it('declines discovery on remote or duplicated selected IDs', () => {
    config.use_remote_llm = true
    expect(factory()).toBeUndefined()
    config.use_remote_llm = false
    config.llm_config.api_profiles.push({ ...profile })
    expect(factory()).toBeUndefined()
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('does not dispatch stale OAuth credentials after settings change during auth', async () => {
    config.llm_config.api_profiles[0] = { ...profile, call_type: 'codex', auth_mode: 'codex_oauth' }
    let release!: (value: { accessToken: string }) => void
    h.ensure.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const pending = generate(factory()!)
    config.llm_config.api_profiles[0].auth_mode = undefined
    release({ accessToken: 'oauth-fixture' })
    await expect(pending).rejects.toThrow('changed')
    expect(h.fetch).not.toHaveBeenCalled()
  })

  it('rechecks settings before the single OAuth 401 resend', async () => {
    config.llm_config.api_profiles[0] = { ...profile, call_type: 'codex', auth_mode: 'codex_oauth' }
    h.fetch.mockResolvedValueOnce(new Response('', { status: 401 }))
    h.refresh.mockImplementation(async () => {
      config.llm_config.api_profiles[0].auth_mode = undefined
      return { accessToken: 'refreshed-fixture' }
    })
    await expect(generate(factory()!)).rejects.toThrow('changed')
    expect(h.fetch).toHaveBeenCalledOnce()
    expect(h.refresh).toHaveBeenCalledOnce()
  })

  it.each(['key', 'oauth'] as const)(
    'forwards only exact selected %s auth to JSON edits',
    async (mode) => {
      if (mode === 'oauth')
        config.llm_config.api_profiles[0] = {
          ...profile,
          call_type: 'codex',
          auth_mode: 'codex_oauth'
        }
      await edit(factory()!)
      expect(h.fetch).toHaveBeenCalledOnce()
      const [url, init] = h.fetch.mock.calls[0]
      expect(url).toBe(
        `${mode === 'key' ? 'https://custom.fixture/codex' : 'https://chatgpt.com/backend-api/codex'}/images/edits`
      )
      expect(init.headers.Authorization).toBe(
        mode === 'key' ? 'Bearer configured-fixture-key' : 'Bearer oauth-fixture'
      )
      expect(JSON.parse(init.body)).toEqual({
        prompt: 'fixture edit',
        background: 'transparent',
        model: CODEX_IMAGE_MODEL,
        size: 'auto',
        quality: 'auto',
        images: [{ image_url: 'data:image/png;base64,QUJD' }]
      })
    }
  )

  it('does not hand late edit output to a changed configuration', async () => {
    h.fetch.mockImplementation(async () => {
      config.use_remote_llm = true
      return Response.json({ data: [{ b64_json: 'QUJD' }], output_format: 'png' })
    })
    await expect(edit(factory()!)).rejects.toThrow('changed')
    expect(h.fetch).toHaveBeenCalledOnce()
  })

  it('does not resolve auth or dispatch an already-aborted edit', async () => {
    const controller = new AbortController()
    controller.abort(Error('stop edit'))
    await expect(
      factory()!.edit('fixture', ['data:image/png;base64,QUJD'], {
        transparentBackground: true,
        signal: controller.signal
      })
    ).rejects.toThrow('stop edit')
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.ensure).not.toHaveBeenCalled()
  })

  it('does not hand late output to a changed configuration', async () => {
    h.fetch.mockImplementation(async () => {
      config.llm_config.api_profiles[0].api_key = 'new-key'
      return Response.json({ data: [{ b64_json: 'QUJD' }], output_format: 'png' })
    })
    await expect(generate(factory()!)).rejects.toThrow('changed')
    expect(h.fetch).toHaveBeenCalledOnce()
  })
})
