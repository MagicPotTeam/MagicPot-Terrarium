// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import i18n from '@renderer/i18n'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ModelKeyDialog from '@renderer/components/ModelKeyDialog'
import { runCanvasTargetQuickAppAction } from './canvasTargetQuickAppRuntime'

const { check, answer } = vi.hoisted(() => ({ check: vi.fn(), answer: vi.fn() }))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcModelKeyConsent: { check, answer } })
}))
vi.mock('../QuickAppPage/ResultList/resultTransformers', () => ({
  transformResults: vi.fn(async () => [])
}))
vi.mock('../QuickAppPage/utils/qAppCanvasDispatch', () => ({
  dispatchQAppResultsToCanvas: vi.fn(() => ({ totalCount: 0 }))
}))
vi.mock('../QuickAppPage/utils/qAppPromptResult', () => ({
  waitForQAppPromptResult: vi.fn(async () => ({ status: { status_str: 'success', messages: [] } }))
}))

const submitWorkflow = vi.fn(async () => ({ prompt_id: 'prompt-1' }))

/** A quick app that an assistant runs through the canvas page. */
const run = () =>
  runCanvasTargetQuickAppAction({
    action: {
      type: 'quick_app',
      id: 'a',
      qAppKey: 'llm',
      phase: 'before_model_stages',
      outputTarget: 'agent',
      inputAssignments: []
    },
    api: {
      svcQApp: {
        getQAppCfg: async () => ({
          cfg: { inputs: [], autoInputs: [], outputNodeIds: [] },
          workflow: { '1': { class_type: 'LLM', inputs: {} } }
        })
      },
      svcComfy: { submitWorkflow }
    } as never,
    config: {} as never,
    userIntent: 'fixture',
    sourceAttachments: []
  })

describe('a quick app run through the canvas, with a key that would be given to ComfyUI', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await i18n.changeLanguage('en-US')
    check.mockResolvedValue({
      ask: {
        askId: 'q1',
        canAlways: true,
        keyNotConfigured: false,
        targets: [
          {
            comfyBaseUrl: 'http://far:8188',
            reasons: ['remote'],
            refusals: [],
            sends: [{ address: 'https://model.example.test' }]
          }
        ]
      }
    })
    answer.mockResolvedValue({ consentId: 'c1' })
  })
  afterEach(cleanup)

  it('sends nothing where no window can ask', async () => {
    await expect(run()).rejects.toThrow('Nothing was sent.')
    expect(submitWorkflow).not.toHaveBeenCalled()
  })

  it('asks the user, sends nothing while there is no answer, and sends with the leave', async () => {
    render(<ModelKeyDialog />)
    let done: Promise<unknown>
    act(() => {
      done = run()
    })
    expect(await screen.findByRole('dialog')).toBeTruthy()
    // The dialog says where the key goes, on this way of running too.
    expect(screen.getByText(/https:\/\/model\.example\.test/)).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(submitWorkflow).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Send this time' }))
    await act(async () => void (await done))
    await waitFor(() =>
      expect(submitWorkflow).toHaveBeenCalledWith(expect.objectContaining({ keyConsentId: 'c1' }))
    )
  })
})
