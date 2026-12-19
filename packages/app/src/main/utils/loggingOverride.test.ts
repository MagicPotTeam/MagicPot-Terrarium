import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const logger = vi.hoisted(() => {
  const consoleWrite = vi.fn()
  const consoleTransport = { writeFn: consoleWrite as (payload: unknown) => void }
  const fileTransport: { resolvePathFn: unknown } = { resolvePathFn: undefined }
  const fileWrites: Array<{ level: string; data: unknown[] }> = []
  const hooks: Array<(message: unknown, transport: unknown) => unknown> = []
  // Like electron-log: every transport runs the hooks on its own, and a falsy result stops it.
  const runHooks = (level: string, data: unknown[], transport: unknown): unknown => {
    let message: unknown = { level, data }
    for (const hook of hooks) {
      if (!message) break
      message = hook(message, transport)
    }
    return message
  }
  const emit = (level: string, data: unknown[]): void => {
    runHooks(level, data, consoleTransport)
    const fileMessage = runHooks(level, data, fileTransport)
    if (fileMessage) fileWrites.push(fileMessage as { level: string; data: unknown[] })
  }
  const makeWriter = (level: string) =>
    vi.fn((...args: unknown[]) => {
      emit(level, args)
    })

  return {
    consoleTransport,
    consoleWrite,
    fileWrites,
    hooks,
    log: makeWriter('info'),
    debug: makeWriter('debug'),
    info: makeWriter('info'),
    warn: makeWriter('warn'),
    error: makeWriter('error'),
    initialize: vi.fn(),
    transports: { console: consoleTransport, file: fileTransport }
  }
})

vi.mock('electron-log/main', () => ({ default: logger }))
vi.mock('../config/portablePaths', () => ({
  resolveEarlyPortableUserDataDirectory: () => 'C:/magicpot-logging-override-test'
}))

describe('loggingOverride listener lifecycle', () => {
  const originalConsole = {
    log: console.log,
    debug: console.debug,
    info: console.info,
    warn: console.warn,
    error: console.error
  }
  let addLogListener: typeof import('./loggingOverride').addLogListener
  let capLogHistoryMessage: typeof import('./loggingOverride').capLogHistoryMessage
  let MAX_LOG_HISTORY_ENTRY_CHARACTERS: number
  let shouldSkipFileLog: typeof import('./loggingOverride').shouldSkipFileLog

  beforeAll(async () => {
    // A shell that sets this to 1 would start the module with console output switched off.
    vi.stubEnv('MAGICPOT_MCP_STDIO_SERVER', '')
    ;({
      addLogListener,
      capLogHistoryMessage,
      MAX_LOG_HISTORY_ENTRY_CHARACTERS,
      shouldSkipFileLog
    } = await import('./loggingOverride'))
  })

  afterAll(() => {
    vi.unstubAllEnvs()
    console.log = originalConsole.log
    console.debug = originalConsole.debug
    console.info = originalConsole.info
    console.warn = originalConsole.warn
    console.error = originalConsole.error
  })

  it('removes a failing listener without recursively logging its failure', () => {
    const broken = vi.fn(() => {
      throw new Error('closed stream')
    })
    const healthy = vi.fn()
    const removeBroken = addLogListener(broken)
    const removeHealthy = addLogListener(healthy)

    logger.info('first')

    expect(broken).toHaveBeenCalledTimes(1)
    expect(healthy).toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledTimes(1)

    const healthyCallsAfterFailure = healthy.mock.calls.length
    logger.info('second')

    expect(broken).toHaveBeenCalledTimes(1)
    expect(healthy.mock.calls.length).toBeGreaterThan(healthyCallsAfterFailure)
    expect(logger.error).toHaveBeenCalledTimes(1)

    removeBroken()
    removeHealthy()
  })

  it('does not retain a listener that fails while replaying history', () => {
    logger.info('history entry')
    const broken = vi.fn(() => {
      throw new Error('replay stream closed')
    })

    addLogListener(broken)
    const callsAfterReplay = broken.mock.calls.length
    logger.info('after replay')

    expect(callsAfterReplay).toBeGreaterThan(0)
    expect(broken).toHaveBeenCalledTimes(callsAfterReplay)
  })

  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

  it('caps an oversized entry in the live stream and in the replayed history, keeping head and tail', () => {
    const live = vi.fn()
    const removeLive = addLogListener(live)
    const payload = `HEAD-${'A'.repeat(2 * 1024 * 1024)}-TAIL`
    logger.info('[Request]', payload)
    removeLive()

    const [liveEntry] = live.mock.calls.at(-1) as [{ message: string }]
    expect(liveEntry.message.length).toBeLessThanOrEqual(MAX_LOG_HISTORY_ENTRY_CHARACTERS)
    expect(liveEntry.message.startsWith('[Request] HEAD-')).toBe(true)
    expect(liveEntry.message.endsWith('-TAIL')).toBe(true)
    expect(liveEntry.message).toContain('[log truncated]')

    const replay = vi.fn()
    const removeReplay = addLogListener(replay)
    removeReplay()
    const replayed = replay.mock.calls.map(([entry]) => (entry as { message: string }).message)
    expect(replayed).toContain(liveEntry.message)
    expect(Math.max(...replayed.map((message) => message.length))).toBeLessThanOrEqual(
      MAX_LOG_HISTORY_ENTRY_CHARACTERS
    )
  })

  it('keeps short entries unchanged', () => {
    const live = vi.fn()
    const remove = addLogListener(live)
    logger.warn('short 魔壶 entry 🧪', { ok: true })
    remove()
    expect((live.mock.calls.at(-1) as [{ message: string }])[0].message).toBe(
      'short 魔壶 entry 🧪 {"ok":true}'
    )
    expect(capLogHistoryMessage('x'.repeat(64), 64)).toBe('x'.repeat(64))
  })

  it.each([0, 1])('never cuts a surrogate pair in half (emoji offset %i)', (offset) => {
    // With an odd or even prefix the cut points land on both halves of a pair.
    const message = 'a'.repeat(offset) + '🧪'.repeat(40_000) + 'b'.repeat(offset)
    for (const limit of [1000, 1001, 1002, 1003, MAX_LOG_HISTORY_ENTRY_CHARACTERS]) {
      const capped = capLogHistoryMessage(message, limit)
      expect(capped.length).toBeLessThanOrEqual(limit)
      expect(capped).not.toMatch(loneSurrogate)
      expect(Buffer.from(capped, 'utf8').toString('utf8')).toBe(capped)
      expect(capped).toContain('[log truncated]')
    }
  })

  describe('main.log file filter', () => {
    const received = '[ComfyUI State] received (http://127.0.0.1:8188/)'
    const tqdm = '[comfyui] \r 23%|██▎       | 7/30 [00:01<00:04,  5.20it/s]'
    const cases: Array<{ name: string; level: 'info' | 'error'; data: unknown[]; skip: boolean }> =
      [
        {
          name: 'a progress frame',
          level: 'info',
          data: [received, { type: 'progress', data: { value: 3, max: 30, prompt_id: 'p' } }],
          skip: true
        },
        {
          name: 'a progress_state frame',
          level: 'info',
          data: [received, { type: 'progress_state', data: { prompt_id: 'p', nodes: {} } }],
          skip: true
        },
        {
          name: 'an executing frame',
          level: 'info',
          data: [received, { type: 'executing', data: { node: '3', prompt_id: 'p' } }],
          skip: false
        },
        {
          name: 'an execution_error frame',
          level: 'info',
          data: [received, { type: 'execution_error', data: { exception_message: 'OOM' } }],
          skip: false
        },
        {
          name: 'a status frame',
          level: 'info',
          data: [received, { type: 'status', data: { status: {} } }],
          skip: false
        },
        { name: 'a pure tqdm chunk', level: 'error', data: [tqdm], skip: true },
        {
          name: 'several tqdm bars in one chunk',
          level: 'error',
          data: [
            '[comfyui] \r 23%|██▎       | 7/30 [00:01<00:04,  5.20it/s]\r 27%|██▋       | 8/30 [00:01<00:04,  5.21it/s]\r\n'
          ],
          skip: true
        },
        {
          name: 'a described tqdm bar',
          level: 'error',
          data: ['[comfyui] Loading: 100%|██████████| 3/3 [00:00<00:00, 10.00it/s]\r\n'],
          skip: true
        },
        {
          name: 'a tqdm bar followed by a traceback',
          level: 'error',
          data: [
            '[comfyui] \r 50%|█████     | 15/30 [00:03<00:03,  5.00it/s]\r\nTraceback (most recent call last):\r\n  File "x.py", line 1'
          ],
          skip: false
        },
        {
          name: 'a process exit line',
          level: 'info',
          data: ['[comfyui] comfyProc closed with code 1'],
          skip: false
        },
        {
          name: 'a port refusal',
          level: 'error',
          data: ['[comfyui] ComfyUI port 8188 is already occupied by another process'],
          skip: false
        },
        { name: 'an app line', level: 'info', data: ['[App] ready'], skip: false }
      ]

    it.each(cases)('$name: skipped in the file only when it is noise', ({ data, skip }) => {
      expect(shouldSkipFileLog(data)).toBe(skip)
    })

    it('drops only the noise from the file while history and listeners get every line', () => {
      const live = vi.fn()
      const remove = addLogListener(live)
      const liveBefore = live.mock.calls.length
      const fileBefore = logger.fileWrites.length
      for (const { level, data } of cases) logger[level](...data)
      remove()

      expect(live.mock.calls.length - liveBefore).toBe(cases.length)
      const written = logger.fileWrites.slice(fileBefore).map((entry) => entry.data)
      expect(written).toEqual(cases.filter((entry) => !entry.skip).map((entry) => entry.data))
    })
  })

  it('stops mirroring to the console once a closed pipe reports its error later', () => {
    // The write does not throw; the stream emits 'error' on a later tick. Unhandled, that is an
    // uncaughtException whose handler logs again: an endless loop that floods main.log.
    const closedPipe = Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' })
    const reports = (): unknown[][] =>
      logger.fileWrites
        .map((entry) => entry.data)
        .filter(([first]) => String(first).includes('Console output is unavailable (EPIPE)'))

    logger.consoleTransport.writeFn('while the console is open')
    expect(logger.consoleWrite).toHaveBeenCalledTimes(1)

    expect(() => process.stdout.emit('error', closedPipe)).not.toThrow()
    expect(() => process.stderr.emit('error', closedPipe)).not.toThrow()
    logger.consoleTransport.writeFn('after the pipe closed')

    expect(logger.consoleWrite).toHaveBeenCalledTimes(1)
    expect(reports()).toHaveLength(1)

    // The file and the live streams are not affected.
    const live = vi.fn()
    const remove = addLogListener(live)
    logger.info('still recorded')
    remove()
    expect(logger.fileWrites.at(-1)?.data).toEqual(['still recorded'])
    expect((live.mock.calls.at(-1) as [{ message: string }])[0].message).toBe('still recorded')
  })

  it('keeps Chinese text intact at the cut points', () => {
    const capped = capLogHistoryMessage('开始' + '魔'.repeat(100_000) + '结束', 1000)
    expect(capped.length).toBeLessThanOrEqual(1000)
    expect(capped.startsWith('开始魔')).toBe(true)
    expect(capped.endsWith('魔结束')).toBe(true)
    expect(capped).not.toMatch(loneSurrogate)
  })
})
