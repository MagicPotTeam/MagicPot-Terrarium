// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ModelKeyAsk } from '@shared/api/svcModelKeyConsent'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { check, answer, checkRetryKeys, watch } = vi.hoisted(() => ({
  check: vi.fn(),
  answer: vi.fn(),
  checkRetryKeys: vi.fn(),
  watch: vi.fn(async (_req: unknown, _resp: { onData(warning: { fileName: string }): void }) => {})
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcModelKeyConsent: { check, answer, watch },
    svcComfyBatch: { checkRetryKeys }
  })
}))
const t = vi.hoisted(() => vi.fn((key: string, _values?: unknown) => key))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }))

import ModelKeyDialog from './ModelKeyDialog'
import { confirmBatchRetryKeys, confirmModelKeys } from './modelKeyConfirm'

const ask = (canAlways = true): ModelKeyAsk => ({
  askId: 'q1',
  canAlways,
  keyNotConfigured: false,
  targets: [
    { comfyBaseUrl: 'http://far:8188', sends: [], reasons: ['remote'], refusals: ['query'] }
  ]
})
const request = { kind: 'task' as const, workflow: {} as never, qAppKey: 'app' }

describe('the question before a model key is given to ComfyUI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    check.mockResolvedValue({ ask: ask() })
    answer.mockResolvedValue({ consentId: 'c1' })
    render(<ModelKeyDialog />)
  })
  afterEach(cleanup)

  it('goes on without asking where there is nothing to ask', async () => {
    check.mockResolvedValue({})
    await expect(confirmModelKeys(request)).resolves.toEqual({ proceed: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // Main holds back what has no leave; a workflow without keys must not be held up.
  it('goes on without leave where the keys cannot be checked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    check.mockRejectedValue(new Error('Only the window of MagicPot can answer about model keys.'))
    await expect(confirmModelKeys(request)).resolves.toEqual({ proceed: true })
  })

  it.each([
    ['model_keys.send_once', 'once'],
    ['model_keys.send_always', 'always']
  ])('says where and why, and answers %s', async (button, choice) => {
    let result: unknown
    await act(async () => {
      void confirmModelKeys(request).then((value) => (result = value))
    })
    for (const text of ['http://far:8188', 'model_keys.reason.remote', 'model_keys.why.query'])
      expect(screen.getByText(text)).toBeTruthy()
    fireEvent.click(screen.getByText(button))
    await waitFor(() => expect(result).toEqual({ proceed: true, keyConsentId: 'c1' }))
    expect(answer).toHaveBeenCalledExactlyOnceWith({ askId: 'q1', choice })
  })

  it.each([
    ['the button that has the focus', () => fireEvent.click(document.activeElement!)],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })]
  ])('sends nothing on %s', async (_name, close) => {
    let result: unknown
    await act(async () => {
      void confirmModelKeys(request).then((value) => (result = value))
    })
    expect(document.activeElement!.textContent).toBe('model_keys.do_not_send')
    act(() => void close())
    await waitFor(() => expect(result).toEqual({ proceed: false }))
    expect(answer).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'says how to get "always" only where a typed key is in the way (%s)',
    async (keyNotConfigured) => {
      check.mockResolvedValue({ ask: { ...ask(false), keyNotConfigured } })
      await act(async () => {
        void confirmModelKeys(request)
      })
      expect(screen.queryByText('model_keys.configure_key_note') !== null).toBe(keyNotConfigured)
    }
  )

  it('answers "no" when it goes away with a question open, and the next one is still asked', async () => {
    let result: unknown
    await act(async () => {
      void confirmModelKeys(request).then((value) => (result = value))
    })
    cleanup()
    await waitFor(() => expect(result).toEqual({ proceed: false }))
    render(<ModelKeyDialog />)
    await act(async () => {
      void confirmModelKeys(request)
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
  })

  it('sends nothing, and says so, where "always" could not be saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    answer.mockRejectedValueOnce(new Error('disk full'))
    let result: unknown
    await act(async () => {
      void confirmModelKeys(request).then((value) => (result = value))
    })
    fireEvent.click(screen.getByText('model_keys.send_always'))
    await waitFor(() => expect(result).toEqual({ proceed: false }))
    expect(screen.getByRole('alert').textContent).toContain('model_keys.not_saved')
  })

  it('says which nodes have no model address', async () => {
    const [target] = ask().targets
    check.mockResolvedValueOnce({
      ask: { ...ask(), targets: [{ ...target!, unaddressed: ['LLM_api_loader #3'] }] }
    })
    await act(async () => void confirmModelKeys(request))
    expect(screen.getByText('model_keys.unaddressed')).toBeTruthy()
  })

  it('puts the same question before a batch is retried', async () => {
    checkRetryKeys.mockResolvedValue({ ask: ask() })
    let result: unknown
    await act(async () => {
      void confirmBatchRetryKeys('job').then((value) => (result = value))
    })
    expect(checkRetryKeys).toHaveBeenCalledExactlyOnceWith({ jobId: 'job' })
    fireEvent.click(screen.getByText('model_keys.send_once'))
    await waitFor(() => expect(result).toEqual({ proceed: true, keyConsentId: 'c1' }))
  })

  it('warns of each file that may still hold a key', () => {
    const { onData } = watch.mock.calls.at(-1)![1]
    expect(screen.queryByRole('alert')).toBeNull()
    act(() => {
      onData({ fileName: 'clip.mp4' })
      onData({ fileName: 'clip.mp4' })
      onData({ fileName: 'model.glb' })
    })
    expect(screen.getByRole('alert').textContent).toContain('model_keys.may_hold_key')
  })

  it('offers no "always" where main cannot keep it', async () => {
    check.mockResolvedValue({ ask: ask(false) })
    await act(async () => {
      void confirmModelKeys(request)
    })
    expect(screen.getByText('model_keys.send_once')).toBeTruthy()
    expect(screen.queryByText('model_keys.send_always')).toBeNull()
  })
})

describe('the question where the key would go to another address', () => {
  const elsewhere = (send: object): ModelKeyAsk => ({
    askId: 'q2',
    canAlways: true,
    keyNotConfigured: false,
    qApp: 'their-app',
    targets: [
      {
        comfyBaseUrl: 'http://here:8188',
        reasons: ['other-address'],
        refusals: [],
        sends: [send]
      }
    ]
  })
  const show = async (value: ModelKeyAsk) => {
    check.mockResolvedValue({ ask: value })
    await act(async () => {
      void confirmModelKeys(request)
    })
  }
  beforeEach(() => {
    vi.clearAllMocks()
    render(<ModelKeyDialog />)
  })
  afterEach(cleanup)

  it.each([
    ['model_keys.goes_to', { address: 'https://a.invalid' }],
    ['model_keys.goes_to_unlike', { address: 'https://a.invalid', config: 'm', home: 'x' }],
    ['model_keys.goes_to_token', { address: 'https://a.invalid', token: true }],
    ['model_keys.goes_unknown', {}]
  ])('says %s, the quick app, and nothing of pictures', async (text, send) => {
    await show(elsewhere(send))

    for (const shown of ['model_keys.title_address', 'model_keys.qapp', text])
      expect(screen.getByText(shown)).toBeTruthy()
    expect(t).toHaveBeenCalledWith(
      'model_keys.qapp',
      expect.objectContaining({ name: 'their-app' })
    )
    const words = Object.fromEntries(Object.entries(send).filter(([name]) => name !== 'token'))
    if ('address' in send) expect(t).toHaveBeenCalledWith(text, expect.objectContaining(words))
    expect(screen.queryByText('model_keys.what_happens')).toBeNull()
    expect(screen.getByText('model_keys.always_note_address')).toBeTruthy()
    expect(document.activeElement!.textContent).toBe('model_keys.do_not_send')
  })

  it('keeps the words about pictures where ComfyUI gets the key itself', async () => {
    const both = elsewhere({ address: 'https://a.invalid' })
    both.targets[0]!.reasons = ['remote', 'other-address']

    await show(both)

    expect(screen.getByText('model_keys.what_happens')).toBeTruthy()
    expect(screen.getByText('model_keys.title')).toBeTruthy()
    expect(screen.getByText('model_keys.goes_to')).toBeTruthy()
  })
})

describe('what the question says of the address', () => {
  const show = async (sends: object[]) => {
    check.mockResolvedValue({
      ask: {
        askId: 'q3',
        canAlways: false,
        keyNotConfigured: false,
        targets: [{ comfyBaseUrl: 'http://far:8188', reasons: ['remote'], refusals: [], sends }]
      }
    })
    await act(async () => {
      void confirmModelKeys(request)
    })
  }
  beforeEach(() => {
    vi.clearAllMocks()
    render(<ModelKeyDialog />)
  })
  afterEach(cleanup)

  it('puts an address and what cannot be told into one sentence', async () => {
    await show([
      { address: 'https://a.invalid', config: 'm', home: 'https://x.invalid' },
      { address: 'https://b.invalid', config: 'n', home: '' },
      { address: 'https://c.invalid', token: true },
      {}
    ])

    for (const shown of ['goes_to_maybe', 'config_says', 'config_local', 'token_note'])
      expect(screen.getByText(`model_keys.${shown}`)).toBeTruthy()
    for (const gone of ['goes_to', 'goes_to_unlike', 'goes_unknown'])
      expect(screen.queryByText(`model_keys.${gone}`)).toBeNull()
    expect(t).toHaveBeenCalledWith(
      'model_keys.goes_to_maybe',
      expect.objectContaining({
        address: 'https://a.invalid, https://b.invalid, https://c.invalid'
      })
    )
  })

  it('says that a local configuration names no address', async () => {
    await show([{ address: 'https://a.invalid', config: 'm', home: '' }])

    expect(screen.getByText('model_keys.goes_to_unlike_local')).toBeTruthy()
    expect(screen.queryByText('model_keys.goes_to_unlike')).toBeNull()
  })
})
