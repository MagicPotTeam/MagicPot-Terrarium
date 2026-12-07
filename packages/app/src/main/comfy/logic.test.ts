import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComfyHistory, ComfyHistoryResp, ComfyQueueResp, QueueItem } from '@shared/comfy/types'
import { sleep } from '@shared/utils/utilFuncs'
import { ComfyHttpStatusError } from './comfyTransientErrors'
import {
  HISTORY_FAILURE_BUDGET_MS,
  HISTORY_RETRY_INITIAL_DELAY_MS,
  RESTART_CHECK_MAX_ATTEMPTS,
  waitPromptId,
  type ComfyCliWrapper
} from './logic'

vi.mock('@shared/utils/utilFuncs', () => ({
  sleep: vi.fn(async () => undefined)
}))

const finishedHistory = (promptId: string): ComfyHistoryResp => ({
  [promptId]: {
    prompt: [0, promptId, {}, { client_id: '' }, []],
    outputs: { node: {} },
    status: {
      status_str: 'success',
      completed: true,
      messages: []
    }
  } satisfies ComfyHistory
})

const timeoutError = () =>
  new DOMException('The operation was aborted due to timeout', 'TimeoutError')

/** A /queue lookup that lists the given prompts as running. */
const queueListing = (...runningPromptIds: string[]) =>
  vi.fn(async (): Promise<ComfyQueueResp> => ({
    queue_running: runningPromptIds.map((id): QueueItem => [0, id, {}, { client_id: '' }, []]),
    queue_pending: []
  }))

/** Drive Date.now from the mocked sleep so backoff delays and the failure budget are exact. */
const useVirtualClock = () => {
  const start = 1_000_000
  let now = start
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.mocked(sleep).mockImplementation(async (ms: number) => {
    now += ms
  })
  return { elapsed: () => now - start }
}

describe('waitPromptId', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.mocked(sleep).mockReset()
    vi.mocked(sleep).mockImplementation(async () => undefined)
  })

  it('keeps polling without a fixed default timeout until the prompt history is ready', async () => {
    let calls = 0
    const cli: ComfyCliWrapper = {
      history: vi.fn(async (promptId: string) => {
        calls += 1
        if (calls < 3) {
          return {}
        }

        return {
          [promptId]: {
            prompt: [0, promptId, {}, { client_id: '' }, []],
            outputs: { node: {} },
            status: {
              status_str: 'success',
              completed: true,
              messages: []
            }
          }
        } satisfies ComfyHistoryResp
      }),
      view: vi.fn()
    }

    await expect(waitPromptId(cli, 'prompt-1')).resolves.toMatchObject({
      outputs: { node: {} },
      status: { completed: true }
    })
    expect(cli.history).toHaveBeenCalledTimes(3)
  })

  it('still supports an explicit timeout for callers that need one', async () => {
    vi.useFakeTimers()
    try {
      let now = 0
      vi.spyOn(Date, 'now').mockImplementation(() => {
        now += 10
        return now
      })

      const cli: ComfyCliWrapper = {
        history: vi.fn(async () => ({})),
        view: vi.fn()
      }

      await expect(waitPromptId(cli, 'prompt-timeout', 15, 1)).resolves.toMatchObject({
        status: {
          status_str: 'error',
          messages: [
            [
              'execution_error',
              expect.objectContaining({
                exception_type: 'TimeoutError',
                exception_message: 'waitPromptId timeout after 15ms'
              })
            ]
          ]
        }
      })
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('retries transient poll failures with exponential backoff until the history is ready', async () => {
    const clock = useVirtualClock()
    const failures: unknown[] = [
      new TypeError('fetch failed'),
      new ComfyHttpStatusError(503),
      timeoutError(),
      new Error('HTTP error! status: 502')
    ]
    const callTimes: number[] = []
    const cli: ComfyCliWrapper = {
      history: vi.fn(async (promptId: string) => {
        callTimes.push(clock.elapsed())
        const failure = failures.shift()
        if (failure) throw failure
        return finishedHistory(promptId)
      }),
      view: vi.fn(),
      getQueue: vi.fn()
    }

    await expect(waitPromptId(cli, 'prompt-retry')).resolves.toMatchObject({
      outputs: { node: {} }
    })
    // 0.5 s, 1 s, 2 s, 4 s between attempts.
    expect(callTimes).toEqual([0, 500, 1_500, 3_500, 7_500])
    expect(HISTORY_RETRY_INITIAL_DELAY_MS).toBe(500)
  })

  it('caps the backoff and resets the failure budget after any successful poll', async () => {
    const clock = useVirtualClock()
    let sawEmptyPoll = false
    const callTimes: number[] = []
    const cli: ComfyCliWrapper = {
      history: vi.fn(async (promptId: string) => {
        const elapsed = clock.elapsed()
        callTimes.push(elapsed)
        if (elapsed < 80_000) throw new TypeError('fetch failed')
        if (!sawEmptyPoll) {
          sawEmptyPoll = true
          return {}
        }
        if (elapsed < 150_000) throw new TypeError('fetch failed')
        return finishedHistory(promptId)
      }),
      view: vi.fn(),
      getQueue: queueListing('prompt-budget')
    }

    // Two outages of about 80 s and 62 s: longer than the budget together, shorter apart.
    await expect(waitPromptId(cli, 'prompt-budget')).resolves.toMatchObject({
      outputs: { node: {} }
    })
    expect(clock.elapsed()).toBeGreaterThan(HISTORY_FAILURE_BUDGET_MS)
    const gaps = callTimes.slice(1).map((time, index) => time - callTimes[index])
    expect(Math.max(...gaps)).toBe(8_000)
  })

  it.each([
    ['a typed 404', () => new ComfyHttpStatusError(404)],
    ['a 400 message', () => new Error('HTTP error! status: 400')],
    ['a 500 answer', () => new ComfyHttpStatusError(500)]
  ])('fails fast on %s', async (_label, makeError) => {
    useVirtualClock()
    const error = makeError()
    const cli: ComfyCliWrapper = {
      history: vi.fn(async () => {
        throw error
      }),
      view: vi.fn()
    }

    await expect(waitPromptId(cli, 'prompt-4xx')).rejects.toBe(error)
    expect(cli.history).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('fails on the first poll error when the wrapper cannot check the queue', async () => {
    useVirtualClock()
    const error = new TypeError('fetch failed')
    // Like the svcPhotoshopImpl realtime wrapper: without getQueue there is no restart
    // guard, and a retry could poll the {} of a restarted ComfyUI forever.
    const cli: ComfyCliWrapper = {
      history: vi.fn(async () => {
        throw error
      }),
      view: vi.fn()
    }

    await expect(waitPromptId(cli, 'prompt-no-queue')).rejects.toBe(error)
    expect(cli.history).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('fails with a lost-contact error after the failure budget, never as a cancellation', async () => {
    const clock = useVirtualClock()
    const cli: ComfyCliWrapper = {
      history: vi.fn(async () => {
        throw timeoutError()
      }),
      view: vi.fn(),
      getQueue: vi.fn()
    }

    const error = await waitPromptId(cli, 'prompt-lost').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).name).toBe('ComfyLostContactError')
    expect((error as Error).message).toMatch(/lost contact with ComfyUI/i)
    expect(`${(error as Error).name} ${(error as Error).message}`).not.toMatch(
      /cancelled|AbortError/i
    )
    expect(clock.elapsed()).toBeGreaterThanOrEqual(HISTORY_FAILURE_BUDGET_MS)
    expect(clock.elapsed()).toBeLessThan(120_000)
  })

  it('fails when ComfyUI no longer has the prompt after a recovered outage', async () => {
    useVirtualClock()
    let calls = 0
    const getQueue = vi.fn(async (): Promise<ComfyQueueResp> => ({
      queue_running: [],
      queue_pending: []
    }))
    const cli: ComfyCliWrapper = {
      history: vi.fn(async () => {
        calls += 1
        if (calls <= 2) throw new TypeError('fetch failed')
        return {}
      }),
      view: vi.fn(),
      getQueue
    }

    await expect(waitPromptId(cli, 'prompt-gone')).rejects.toThrow(
      'ComfyUI no longer has this task (it may have restarted)'
    )
    expect(getQueue).toHaveBeenCalledTimes(1)
  })

  it('keeps waiting when the prompt is still queued after a recovered outage', async () => {
    useVirtualClock()
    let calls = 0
    const getQueue = vi.fn(async (): Promise<ComfyQueueResp> => ({
      queue_running: [[0, 'prompt-queued', {}, { client_id: '' }, []]],
      queue_pending: []
    }))
    const cli: ComfyCliWrapper = {
      history: vi.fn(async (promptId: string) => {
        calls += 1
        if (calls === 1) throw new TypeError('fetch failed')
        if (calls < 5) return {}
        return finishedHistory(promptId)
      }),
      view: vi.fn(),
      getQueue
    }

    await expect(waitPromptId(cli, 'prompt-queued')).resolves.toMatchObject({
      outputs: { node: {} }
    })
    // Only the first successful poll after the outage checks the queue.
    expect(getQueue).toHaveBeenCalledTimes(1)
  })

  it('retries a failed queue lookup on the next poll after a recovered outage', async () => {
    useVirtualClock()
    const getQueue = vi
      .fn<() => Promise<ComfyQueueResp>>()
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValue({ queue_running: [], queue_pending: [] })
    let calls = 0
    const cli: ComfyCliWrapper = {
      history: vi.fn(async () => {
        calls += 1
        if (calls === 1) throw new TypeError('fetch failed')
        return {}
      }),
      view: vi.fn(),
      getQueue
    }

    await expect(waitPromptId(cli, 'prompt-retry-guard')).rejects.toThrow(
      'ComfyUI no longer has this task (it may have restarted)'
    )
    expect(getQueue).toHaveBeenCalledTimes(2)
  })

  it('counts a history answer as contact while the queue lookup keeps failing', async () => {
    const clock = useVirtualClock()
    const getQueue = vi.fn(async (): Promise<ComfyQueueResp> => {
      throw new ComfyHttpStatusError(503)
    })
    const cli: ComfyCliWrapper = {
      history: vi.fn(async (promptId: string) => {
        const elapsed = clock.elapsed()
        if (elapsed === 0) throw new TypeError('fetch failed')
        return elapsed < 2 * HISTORY_FAILURE_BUDGET_MS ? {} : finishedHistory(promptId)
      }),
      view: vi.fn(),
      getQueue
    }

    // History answers for twice the failure budget while /queue answers 503: no lost contact.
    await expect(waitPromptId(cli, 'prompt-queue-down')).resolves.toMatchObject({
      outputs: { node: {} }
    })
    // The guard gives up after a few tries and the wait goes on through history.
    expect(getQueue).toHaveBeenCalledTimes(RESTART_CHECK_MAX_ATTEMPTS)
  })

  it('does not check the queue while ComfyUI answers normally', async () => {
    useVirtualClock()
    let calls = 0
    const getQueue = vi.fn()
    const cli: ComfyCliWrapper = {
      history: vi.fn(async (promptId: string) => {
        calls += 1
        return calls < 4 ? {} : finishedHistory(promptId)
      }),
      view: vi.fn(),
      getQueue
    }

    await expect(waitPromptId(cli, 'prompt-healthy')).resolves.toBeTruthy()
    expect(getQueue).not.toHaveBeenCalled()
  })

  it('passes the signal to history and stops a hung poll when it aborts', async () => {
    const controller = new AbortController()
    const reason = Object.assign(new Error('Task task-1 was cancelled'), { name: 'AbortError' })
    const history = vi.fn(
      (_promptId: string, signal?: AbortSignal) =>
        new Promise<ComfyHistoryResp>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const cli: ComfyCliWrapper = { history, view: vi.fn() }

    const waiting = waitPromptId(
      cli,
      'prompt-hung',
      undefined,
      undefined,
      undefined,
      controller.signal
    )
    await Promise.resolve()
    expect(history).toHaveBeenCalledWith('prompt-hung', controller.signal)

    controller.abort(reason)
    await expect(waiting).rejects.toBe(reason)
  })

  it('wakes from a backoff sleep when the signal aborts', async () => {
    const controller = new AbortController()
    // Sleeps never finish on their own: only the abort can end the wait.
    vi.mocked(sleep).mockImplementation(() => new Promise<void>(() => undefined))
    const cli: ComfyCliWrapper = {
      history: vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
      view: vi.fn(),
      getQueue: vi.fn()
    }

    const waiting = waitPromptId(
      cli,
      'prompt-backoff',
      undefined,
      undefined,
      undefined,
      controller.signal
    )
    await vi.waitFor(() => expect(sleep).toHaveBeenCalled())
    controller.abort(new DOMException('stop', 'AbortError'))

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(cli.history).toHaveBeenCalledTimes(1)
  })

  it('checks shouldCancel during a backoff sleep', async () => {
    useVirtualClock()
    const cli: ComfyCliWrapper = {
      history: vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
      view: vi.fn(),
      getQueue: vi.fn()
    }
    // The user cancels half-way through the second (1 s) backoff, made of two 500 ms slices.
    const shouldCancel = () => vi.mocked(sleep).mock.calls.length >= 2

    await expect(
      waitPromptId(cli, 'prompt-should-cancel', undefined, undefined, shouldCancel)
    ).rejects.toThrow('Task prompt-should-cancel was cancelled')
    expect(cli.history).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('checks shouldCancel no more often than once per normal poll', async () => {
    useVirtualClock()
    let calls = 0
    const shouldCancel = vi.fn(() => false)
    const cli: ComfyCliWrapper = {
      history: vi.fn(async (promptId: string) => {
        calls += 1
        return calls < 4 ? {} : finishedHistory(promptId)
      }),
      view: vi.fn()
    }

    await expect(
      waitPromptId(cli, 'prompt-cheap-cancel', undefined, undefined, shouldCancel)
    ).resolves.toBeTruthy()
    expect(shouldCancel).toHaveBeenCalledTimes(4)
  })
})
