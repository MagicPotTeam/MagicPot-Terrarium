// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { list, revoke } = vi.hoisted(() => ({ list: vi.fn(), revoke: vi.fn() }))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcModelKeyConsent: { list, revoke } })
}))
vi.mock('@renderer/hooks/useMessage', () => {
  const message = { notifyError: vi.fn() }
  return { useMessage: () => message }
})
vi.mock('react-i18next', () => {
  const translation = { t: (key: string) => key }
  return { useTranslation: () => translation }
})

import ModelKeyConsents from './ModelKeyConsents'

describe('the "Always send" answers in the settings', () => {
  afterEach(cleanup)

  it('lists each one and takes it back', async () => {
    list
      .mockResolvedValueOnce({
        consents: [
          {
            id: 'c1',
            qAppKey: 'folder/app',
            comfyBaseUrl: 'http://far:8188',
            modelConfigNames: ['qwen · api.example.test', null]
          }
        ]
      })
      .mockResolvedValue({ consents: [] })
    revoke.mockResolvedValue({})

    render(<ModelKeyConsents />)

    const row = await screen.findByText(/folder\/app · http:\/\/far:8188/)
    expect(row.textContent).toContain('qwen · api.example.test, model_keys.consents.deleted')
    fireEvent.click(screen.getByText('model_keys.consents.revoke'))
    await waitFor(() => expect(screen.getByText('model_keys.consents.none')).toBeTruthy())
    expect(revoke).toHaveBeenCalledExactlyOnceWith({ id: 'c1' })
  })

  it('says which addresses each one holds for, and which no longer holds', async () => {
    const one = { comfyBaseUrl: 'http://far:8188', modelConfigNames: ['m'] }
    list.mockResolvedValue({
      consents: [
        {
          ...one,
          id: 'c2',
          qAppKey: 'now',
          destinations: ['https://a.invalid:443', 'http://this-computer:8000', 'none']
        },
        { ...one, id: 'c3', qAppKey: 'before' }
      ]
    })

    render(<ModelKeyConsents />)

    const now = await screen.findByText(/now · http:\/\/far:8188/)
    expect(now.textContent).toContain(
      'https://a.invalid:443, http://127.0.0.1:8000, model_keys.consents.no_address'
    )
    expect(now.textContent).not.toContain('model_keys.consents.stale')
    expect(screen.getByText(/before · http:\/\/far:8188/).textContent).toContain(
      'model_keys.consents.stale'
    )
  })
})
