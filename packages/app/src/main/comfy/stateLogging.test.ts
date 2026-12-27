/**
 * What main.log and the log panel are given of the events of ComfyUI: both take what
 * `loggingOverride` hands on, so the test goes through it, with electron-log stood in for.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const logger = vi.hoisted(() => {
  const consoleTransport = { writeFn: (() => undefined) as (payload: unknown) => void }
  const fileTransport: { resolvePathFn: unknown } = { resolvePathFn: undefined }
  const fileWrites: unknown[] = []
  const hooks: Array<(message: unknown, transport: unknown) => unknown> = []
  const run = (level: string, data: unknown[], transport: unknown): unknown => {
    let message: unknown = { level, data }
    for (const hook of hooks) {
      if (!message) break
      message = hook(message, transport)
    }
    return message
  }
  const writer =
    (level: string) =>
    (...data: unknown[]) => {
      run(level, data, consoleTransport)
      const kept = run(level, data, fileTransport)
      if (kept) fileWrites.push(kept)
    }
  return {
    fileWrites,
    hooks,
    log: writer('info'),
    debug: writer('debug'),
    info: writer('info'),
    warn: writer('warn'),
    error: writer('error'),
    initialize: () => undefined,
    transports: { console: consoleTransport, file: fileTransport }
  }
})

const sockets = vi.hoisted(
  (): Array<{ onmessage: ((event: { data: string }) => void) | null }> => []
)

vi.mock('electron-log/main', () => ({ default: logger }))
vi.mock('../config/portablePaths', () => ({
  resolveEarlyPortableUserDataDirectory: () => 'C:/magicpot-state-log-test'
}))
vi.mock('./http', () => ({
  COMFY_PROCESS_TRANSPORT_CLIENT_ID: 'test-client',
  ComfyHttpCli: vi.fn(function MockComfyHttpCli() {
    return {
      connect: () => {
        const socket = { onmessage: null, close: () => undefined }
        sockets.push(socket)
        return socket
      }
    }
  })
}))
vi.mock('./comfyInstancePool', () => ({
  getConfiguredComfyProfiles: () => [
    { id: 'default', baseUrl: 'http://127.0.0.1:8188/', enabled: true, maxConcurrency: 1 }
  ]
}))

// Never a real key.
const KEY = 'sk-fake-0123456789abcdef'

describe('what is logged of the events of ComfyUI', () => {
  const original = { ...console }
  const panel: string[] = []
  let send: (data: string) => void
  let stop: () => void

  beforeAll(async () => {
    vi.stubEnv('MAGICPOT_MCP_STDIO_SERVER', '')
    const { addLogListener } = await import('../utils/loggingOverride')
    addLogListener((entry) => panel.push(entry.message))
    const state = await import('./state')
    state.listenComfyEvent({ id: 'log-test', onEvent: () => undefined, onEnd: () => undefined })
    state.initComfyStateListener()
    stop = state.stopComfyStateListener
    send = (data) => sockets.at(-1)!.onmessage!({ data })
  })

  afterAll(() => {
    stop()
    vi.unstubAllEnvs()
    Object.assign(console, original)
  })

  beforeEach(() => {
    panel.length = 0
    logger.fileWrites.length = 0
  })

  const both = (): string[] => [panel.join('\n'), JSON.stringify(logger.fileWrites)]

  it('names the failure in main.log and the panel, without the inputs or the error text', () => {
    send(
      JSON.stringify({
        type: 'execution_error',
        data: {
          prompt_id: 'prompt-1',
          node_id: '7',
          node_type: 'LLM_api_loader',
          exception_type: 'openai.AuthenticationError',
          exception_message: `bad key ${KEY}`,
          traceback: [`key=${KEY}`],
          current_inputs: { api_key: [KEY] },
          current_outputs: { '7': [[KEY]] }
        }
      })
    )
    for (const log of both()) {
      for (const part of ['execution_error', 'prompt-1', '7', 'LLM_api_loader', 'openai.Auth'])
        expect(log).toContain(part)
      expect(log).not.toContain(KEY)
    }
  })

  it('logs none of what a node puts out', () => {
    send(
      JSON.stringify({
        type: 'executed',
        data: { prompt_id: 'prompt-1', node: '9', output: { text: [KEY] } }
      })
    )
    for (const log of both()) {
      expect(log).toContain('executed')
      expect(log).not.toContain(KEY)
    }
  })

  it('does not quote a frame that cannot be read', () => {
    // Python writes NaN, which is no JSON: the parse error quotes what stands around it.
    send(`{"type":"execution_error","data":{"current_inputs":{"api_key":["${KEY}",NaN]}}}`)
    for (const log of both()) {
      expect(log).toContain('SyntaxError')
      expect(log).not.toContain('sk-fake')
      expect(log).not.toContain(KEY.slice(-6))
    }
  })
})
