import { beforeEach, describe, expect, it, vi } from 'vitest'

const { webSocketCtor, testConfig, testBuildEnv } = vi.hoisted(() => ({
  webSocketCtor: vi.fn(function MockWebSocket() {
    return {
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null
    }
  }),
  testConfig: {
    client_id: 'legacy-client',
    use_remote_comfyui: false,
    local_comfyui_config: {
      comfyui_port: '8188',
      comfyui_dir: '',
      python_cmd: '',
      comfyui_args: []
    },
    remote_comfyui_config: {
      comfyui_origin: 'http://remote-host:8188',
      mapping_comfyui_dir: ''
    }
  },
  testBuildEnv: {
    env: {
      buildMode: 'embedded'
    },
    pathMap: {
      file: 'C:/MagicPot',
      data: 'C:/MagicPot/data',
      resources: 'C:/MagicPot/resources'
    },
    embeddedDefaults: {
      pythonCmd: '',
      comfyuiDir: '',
      comfyuiArgs: []
    }
  }
}))

vi.mock('ws', () => ({
  WebSocket: webSocketCtor
}))

vi.mock('../config/config', () => ({
  getConfig: vi.fn(() => testConfig)
}))

vi.mock('../config/buildEnv', () => ({
  getBuildEnv: vi.fn(() => testBuildEnv)
}))

import { COMFY_HTTP_TIMEOUTS_MS, COMFY_PROCESS_TRANSPORT_CLIENT_ID, ComfyHttpCli } from './http'
import { ComfyHttpStatusError } from './comfyTransientErrors'

/** A fetch that never answers on its own and rejects like undici when its signal aborts. */
const mockHangingFetch = () =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) return
        if (signal.aborted) {
          reject(signal.reason)
          return
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
  )

const fetchedPath = (fetchMock: { mock: { calls: unknown[][] } }, index = 0): string => {
  const url = new URL(String(fetchMock.mock.calls[index]?.[0]))
  return `${url.pathname}${url.search}`
}

describe('ComfyHttpCli', () => {
  beforeEach(() => {
    webSocketCtor.mockClear()
    vi.restoreAllMocks()
  })

  it('builds canonical view params and disables redirect following', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response())
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await cli.viewResponse(
      { filename: 'result #1.png', subfolder: 'batch/nested dir', type: 'output' },
      undefined
    )

    const [url, options] = fetchMock.mock.calls[0]
    const parsed = new URL(String(url))
    expect(parsed.pathname).toBe('/view')
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      filename: 'result #1.png',
      subfolder: 'batch/nested dir',
      type: 'output'
    })
    expect(options).toEqual({ signal: undefined, redirect: 'manual' })
  })

  it('preserves an instance profile base path for regular API calls', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({}, { status: 200 }))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never, {
      baseUrl: 'https://example.test/autodl/comfy/'
    })

    await cli.objectInfo()

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://example.test/autodl/comfy/object_info'
    )
  })

  it('preserves a base path when the configured URL omits its trailing slash', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({}, { status: 200 }))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never, {
      baseUrl: 'https://example.test/autodl/comfy'
    })

    await cli.objectInfo()

    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://example.test/autodl/comfy/object_info'
    )
  })

  it('rejects failed GET responses instead of parsing error payloads as success', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'ComfyUI unavailable' }, { status: 503 })
    )
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await expect(cli.objectInfo()).rejects.toThrow('HTTP error! status: 503')
  })

  it('does not follow redirects from ComfyUI API requests', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://untrusted.example/object_info' }
      })
    )
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await expect(cli.objectInfo()).rejects.toThrow('HTTP error! status: 302')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' })
  })

  it('sends a stable prompt id for admission recovery', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ prompt_id: 'server-prompt' }, { status: 200 }))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await expect(
      cli.prompt({ prompt: {} as never, client_id: 'transport', prompt_id: 'requested-prompt' })
    ).resolves.toEqual({ prompt_id: 'server-prompt' })

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(JSON.parse(String(init.body))).toMatchObject({ prompt_id: 'requested-prompt' })
  })

  it.each(['file:///tmp/comfy', 'ftp://example.test', 'http://user:secret@example.test'])(
    'rejects an unsafe ComfyUI base URL %s',
    async (origin) => {
      const config = structuredClone(testConfig)
      config.use_remote_comfyui = true
      config.remote_comfyui_config.comfyui_origin = origin
      const cli = new ComfyHttpCli(config as never, testBuildEnv as never)
      const fetchMock = vi.spyOn(globalThis, 'fetch')

      await expect(
        cli.viewResponse({ filename: 'x.png', subfolder: '', type: 'output' })
      ).rejects.toThrow('Invalid ComfyUI base URL')
      expect(fetchMock).not.toHaveBeenCalled()
    }
  )

  it('uses a process-scoped websocket client id by default', () => {
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    cli.connect()

    const firstConnectCall = webSocketCtor.mock.calls[0] as unknown[] | undefined
    const connectUrl = String(firstConnectCall?.[0] ?? '')
    expect(connectUrl).toContain(`clientId=${COMFY_PROCESS_TRANSPORT_CLIENT_ID}`)
    expect(connectUrl).not.toContain('legacy-client')
    expect(webSocketCtor).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        perMessageDeflate: false
      })
    )
  })

  it('honors an explicit websocket client id override', () => {
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never, {
      clientId: 'renderer-session'
    })

    cli.connect()

    const firstConnectCall = webSocketCtor.mock.calls[0] as unknown[] | undefined
    expect(String(firstConnectCall?.[0] ?? '')).toContain('clientId=renderer-session')
  })

  it('encodes special characters in websocket client ids', () => {
    const clientId = 'renderer/session?slot=1&region=cn'
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never, { clientId })

    cli.connect()

    const firstConnectCall = webSocketCtor.mock.calls[0] as unknown[] | undefined
    const connectUrl = new URL(String(firstConnectCall?.[0] ?? ''))
    expect(connectUrl.searchParams.get('clientId')).toBe(clientId)
  })
})

describe('ComfyHttpCli request timeouts', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('applies a time limit per endpoint', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ prompt_id: 'prompt-1' }, { status: 200 }))
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)
    const calls: Array<[string, () => Promise<unknown>, number]> = [
      ['/history/prompt-1', () => cli.history('prompt-1'), COMFY_HTTP_TIMEOUTS_MS.json],
      ['/queue', () => cli.getQueue(), COMFY_HTTP_TIMEOUTS_MS.json],
      ['/free', () => cli.freeMemory(), COMFY_HTTP_TIMEOUTS_MS.json],
      ['/interrupt', () => cli.interrupt(), COMFY_HTTP_TIMEOUTS_MS.control],
      ['/queue', () => cli.cancel('prompt-1'), COMFY_HTTP_TIMEOUTS_MS.control],
      [
        '/prompt',
        () => cli.prompt({ prompt: {}, client_id: 'transport' }),
        COMFY_HTTP_TIMEOUTS_MS.prompt
      ],
      ['/object_info', () => cli.objectInfo(), COMFY_HTTP_TIMEOUTS_MS.objectInfo],
      ['/customnode/installed', () => cli.installed(), COMFY_HTTP_TIMEOUTS_MS.objectInfo]
    ]

    for (const [index, [pathname, call, timeoutMs]] of calls.entries()) {
      await call()
      expect(new URL(String(fetchMock.mock.calls[index]?.[0])).pathname).toBe(pathname)
      expect(timeoutSpy.mock.calls[index]?.[0]).toBe(timeoutMs)
      expect((fetchMock.mock.calls[index]?.[1] as RequestInit).signal).toBeInstanceOf(AbortSignal)
    }
    expect(COMFY_HTTP_TIMEOUTS_MS).toEqual({
      json: 30_000,
      control: 10_000,
      prompt: 60_000,
      objectInfo: 120_000
    })
  })

  it('keeps uploads and file downloads free of a fixed total time limit', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) =>
        String(input).includes('/upload/')
          ? Response.json({ name: 'in.png', subfolder: '', type: 'input' })
          : new Response(new Uint8Array([1, 2]))
      )
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await cli.uploadImage({ filename: 'in.png', type: 'input' }, new Uint8Array([1]))
    await cli.view({ filename: 'out.mp4', subfolder: '', type: 'output' })

    expect(timeoutSpy).not.toHaveBeenCalled()
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).signal).toBeUndefined()
    }
  })

  it('rejects a hung history poll with a TimeoutError rather than an AbortError', async () => {
    mockHangingFetch()
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(5))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await expect(cli.history('prompt-hung')).rejects.toMatchObject({ name: 'TimeoutError' })
  })

  it('still honours the caller signal on timed endpoints', async () => {
    const fetchMock = mockHangingFetch()
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)
    const objectInfoController = new AbortController()
    const historyController = new AbortController()
    const stop = Object.assign(new Error('Task task-1 was cancelled'), { name: 'AbortError' })

    const objectInfo = cli.objectInfo(objectInfoController.signal)
    const history = cli.history('prompt-1', historyController.signal)
    objectInfoController.abort(stop)
    historyController.abort(stop)

    await expect(objectInfo).rejects.toBe(stop)
    await expect(history).rejects.toBe(stop)
    for (const [, init] of fetchMock.mock.calls) {
      const signal = (init as RequestInit).signal
      // The request signal combines the caller signal with the time limit.
      expect(signal).not.toBe(objectInfoController.signal)
      expect(signal).not.toBe(historyController.signal)
      expect(signal?.aborted).toBe(true)
    }
  })

  it('keeps the historic status message on a typed status error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('busy', { status: 504 }))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    const error = await cli.history('prompt-1').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ComfyHttpStatusError)
    expect(error).toMatchObject({ name: 'Error', status: 504 })
    expect((error as Error).message).toBe('HTTP error! status: 504')
  })
})

describe('ComfyHttpCli.viewLoraMetadata', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('reads LoRA metadata from the fixed loras folder without following redirects', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ ss_tag_frequency: '{}' }, { status: 200 }))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never, {
      baseUrl: 'https://example.test/autodl/comfy/'
    })

    await expect(cli.viewLoraMetadata('nested dir/anime style#1.safetensors')).resolves.toEqual({
      ss_tag_frequency: '{}'
    })

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]))
    expect(url.origin).toBe('https://example.test')
    expect(url.pathname).toBe('/autodl/comfy/view_metadata/loras')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      filename: 'nested dir/anime style#1.safetensors'
    })
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' })
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).signal).toBeInstanceOf(AbortSignal)
  })

  it('cannot be pointed at another model folder through the filename', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await cli.viewLoraMetadata('../checkpoints/model.safetensors?x=1')

    expect(fetchedPath(fetchMock)).toBe(
      '/view_metadata/loras?filename=..%2Fcheckpoints%2Fmodel.safetensors%3Fx%3D1'
    )
  })

  it.each([
    ['a 404 answer', () => new Response('Not found', { status: 404 })],
    ['a redirect', () => new Response(null, { status: 302, headers: { location: '/x' } })],
    ['a non-JSON body', () => new Response('<html></html>', { status: 200 })],
    ['a JSON array', () => Response.json(['not', 'metadata'])]
  ])('returns null for %s', async (_label, makeResponse) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(makeResponse())
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await expect(cli.viewLoraMetadata('style.safetensors')).resolves.toBeNull()
  })

  it('returns null when ComfyUI cannot be reached', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await expect(cli.viewLoraMetadata('style.safetensors')).resolves.toBeNull()
  })

  it('returns null without a request for an empty or control-character filename', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    const cli = new ComfyHttpCli(testConfig as never, testBuildEnv as never)

    await expect(cli.viewLoraMetadata('')).resolves.toBeNull()
    await expect(cli.viewLoraMetadata('style\n.safetensors')).resolves.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
