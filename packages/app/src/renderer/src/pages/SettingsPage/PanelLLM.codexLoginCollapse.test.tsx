import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LLMAPIProfile } from '@shared/config/config'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { codexRendererExtension } from '@renderer/extensions/codexRendererExtension'
import { rendererHostExtensionApiV1 } from '@renderer/extensions/generatedRegistry'
import PanelLLM from './PanelLLM'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en-US' },
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key
  })
}))

const codexProfile: LLMAPIProfile = {
  id: 'codex-source',
  model_name: 'codex-text',
  call_type: 'codex',
  model_use: 'agent',
  base_url: 'https://api.openai.com/v1',
  api_key: ''
}
const otherProfile: LLMAPIProfile = {
  id: 'other-text',
  model_name: 'Other text',
  call_type: 'api',
  model_use: 'agent',
  base_url: 'https://text.fixture/v1',
  api_key: 'text-key'
}

/** Longer than the row's 180 ms collapse, so the exit transition has finished. */
const waitForCollapse = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260))
  })

const originalApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')
const previousSettings = rendererHostExtensionApiV1.settings

/** A browser sign-in that stays open until the test finishes it. */
const installPendingLogin = () => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  const login = vi.fn(async () => {
    await pending
    return { email: 'account@fixture.test', connectedAt: 1000 }
  })
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      svcCodexAuth: {
        status: vi.fn().mockResolvedValue({ available: false, mode: 'none' }),
        login,
        logout: vi.fn(),
        getUsage: vi.fn().mockResolvedValue({})
      }
    }
  })
  return { finish, login }
}

const renderPanel = () => {
  let saved: LLMAPIProfile[] = [codexProfile, otherProfile]
  const save = vi.fn()
  const Harness = () => {
    const [settings, setSettings] = React.useState({
      ...DEFAULT_CONFIG,
      llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles: saved }
    })
    return (
      <PanelLLM
        settingsValue={settings}
        saveSettings={(patch) => {
          save(patch)
          if (patch.llm_config?.api_profiles) {
            saved = patch.llm_config.api_profiles as LLMAPIProfile[]
            setSettings((current) => ({
              ...current,
              llm_config: { ...current.llm_config, api_profiles: saved }
            }))
          }
        }}
      />
    )
  }
  render(<Harness />)
  return { save, saved: () => saved }
}

describe('Codex sign-in on a collapsible model profile row', () => {
  beforeEach(() => {
    rendererHostExtensionApiV1.settings = codexRendererExtension.settings
  })

  afterEach(() => {
    rendererHostExtensionApiV1.settings = previousSettings
    if (originalApiDescriptor) Object.defineProperty(window, 'api', originalApiDescriptor)
    else Reflect.deleteProperty(window, 'api')
  })

  it.each(['opening another profile', 'collapsing its own row'] as const)(
    'saves a browser sign-in that finishes after %s',
    async (ending) => {
      const auth = installPendingLogin()
      const { save, saved } = renderPanel()

      fireEvent.click(screen.getByRole('button', { name: /^codex-text/ }))
      fireEvent.click(await screen.findByRole('button', { name: 'Switch Account in Browser' }))
      expect(auth.login).toHaveBeenCalledOnce()

      // Only one row is open at a time, so either path closes the Codex row mid-login.
      fireEvent.click(
        screen.getByRole('button', {
          name: ending === 'opening another profile' ? /^Other text/ : /^codex-text/
        })
      )
      await waitForCollapse()
      expect(screen.getByRole('button', { name: /^codex-text/ })).toHaveAttribute(
        'aria-expanded',
        'false'
      )

      await act(async () => {
        auth.finish()
        await Promise.resolve()
      })
      await waitFor(() => expect(save).toHaveBeenCalledOnce())
      expect(saved()[0]).toMatchObject({
        id: codexProfile.id,
        auth_mode: 'codex_oauth',
        auth_account_email: 'account@fixture.test',
        auth_connected_at: 1000
      })
      expect(saved()[1]).toEqual(otherProfile)
    }
  )

  it('reads the sign-in status again when the row is reopened', async () => {
    installPendingLogin()
    const status = vi
      .fn()
      .mockResolvedValueOnce({ available: false, mode: 'none' })
      .mockResolvedValue({ available: true, mode: 'chatgpt', email: 'account@fixture.test' })
    ;(
      window as unknown as { api: { svcCodexAuth: { status: typeof status } } }
    ).api.svcCodexAuth.status = status
    renderPanel()

    const codexHeader = screen.getByRole('button', { name: /^codex-text/ })
    fireEvent.click(codexHeader)
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1))
    fireEvent.click(codexHeader)
    await waitForCollapse()
    // Collapsing reads nothing; reopening reads the status that changed meanwhile.
    expect(status).toHaveBeenCalledTimes(1)
    fireEvent.click(codexHeader)
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2))
  })

  it('still shows the pending sign-in when the row is reopened before it finishes', async () => {
    const auth = installPendingLogin()
    renderPanel()

    const codexHeader = screen.getByRole('button', { name: /^codex-text/ })
    fireEvent.click(codexHeader)
    fireEvent.click(await screen.findByRole('button', { name: 'Switch Account in Browser' }))
    fireEvent.click(codexHeader)
    await waitForCollapse()
    fireEvent.click(codexHeader)

    // The same card is shown again, so a second sign-in cannot be started from it.
    expect(screen.getByRole('button', { name: 'Signing in from browser...' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Switch Account in Browser' })).toBeNull()
    expect(auth.login).toHaveBeenCalledOnce()

    await act(async () => {
      auth.finish()
      await Promise.resolve()
    })
  })
})
