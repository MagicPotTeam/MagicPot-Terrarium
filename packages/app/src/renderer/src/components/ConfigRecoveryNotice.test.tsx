import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { SnackbarProvider } from 'notistack'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import type { ConfigRecoveryNotice as ConfigRecoveryRecord } from '@shared/api/svcState'

const h = vi.hoisted(() => ({
  consume: vi.fn(),
  showItemInFolder: vi.fn()
}))

vi.mock('../utils/windowUtils', () => ({
  api: () => ({
    svcState: { consumeConfigRecoveryNotice: h.consume },
    svcShell: { showItemInFolder: h.showItemInFolder }
  })
}))

const CONFIG_PATH = 'C:/MagicPot/Data/config.json'
const BACKUP_PATH = 'C:/MagicPot/Data/config.json.broken-1700000000000.bak'
// Set on the test provider, so the persistence test knows how far to advance time.
const AUTO_HIDE_MS = 3000

async function renderNotice(language: 'en-US' | 'zh-CN') {
  // A fresh module per test: the consume promise and the shown flag are module level.
  vi.resetModules()
  const { default: ConfigRecoveryNotice } = await import('./ConfigRecoveryNotice')
  const i18n = createInstance()
  await i18n.use(initReactI18next).init({
    lng: language,
    fallbackLng: 'en-US',
    resources: { 'en-US': { translation: en }, 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false }
  })
  const tree = (
    <React.StrictMode>
      <I18nextProvider i18n={i18n}>
        <SnackbarProvider autoHideDuration={AUTO_HIDE_MS}>
          <ConfigRecoveryNotice />
        </SnackbarProvider>
      </I18nextProvider>
    </React.StrictMode>
  )
  const view = render(tree)
  return { view, tree }
}

function resolveNotice(notice: ConfigRecoveryRecord | null): void {
  h.consume.mockResolvedValue({ notice })
}

// Advances fake time in small steps, each in its own act, so React commits what one timer changed
// before the next runs: an auto-hide close, then the exit transitions it starts, all complete.
async function advanceTimeInSteps(totalMs: number, stepMs = 250): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(stepMs)
    })
  }
}

describe('ConfigRecoveryNotice', () => {
  beforeEach(() => {
    h.consume.mockReset()
    h.showItemInFolder.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('consumes once and shows one persistent notice with an Open folder action', async () => {
    // Fake timers that also advance on their own, so the waits below keep working while the
    // test can jump past the provider's auto-hide time.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    resolveNotice({ kind: 'restored-previous', configPath: CONFIG_PATH, backupPath: BACKUP_PATH })
    const { view, tree } = await renderNotice('en-US')

    const notice = await screen.findByTestId('config-recovery-notice')
    expect(notice).toHaveTextContent('the last saved settings were restored')
    // StrictMode's double effects, a re-render and a second mount share the one consume call.
    view.rerender(tree)
    render(tree)
    await act(async () => {
      await Promise.resolve()
    })
    expect(h.consume).toHaveBeenCalledTimes(1)
    expect(h.consume).toHaveBeenCalledWith({})
    expect(screen.getAllByTestId('config-recovery-notice')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: 'Open folder' }))
    expect(h.showItemInFolder).toHaveBeenCalledWith(BACKUP_PATH)
    // Persistent: still shown well after the provider's auto-hide time, which would otherwise
    // close it and remove it once its exit transitions end.
    await advanceTimeInSteps(AUTO_HIDE_MS * 2)
    expect(screen.getByTestId('config-recovery-notice')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByTestId('config-recovery-notice')).toBeNull())
  })

  it('opens the config folder when no backup could be written (zh-CN)', async () => {
    resolveNotice({ kind: 'reset-to-defaults', configPath: CONFIG_PATH })
    await renderNotice('zh-CN')

    const notice = await screen.findByTestId('config-recovery-notice')
    expect(notice).toHaveTextContent('当前使用默认设置')
    expect(notice).toHaveTextContent('未能另存副本')
    fireEvent.click(screen.getByRole('button', { name: '打开文件夹' }))
    expect(h.showItemInFolder).toHaveBeenCalledWith(CONFIG_PATH)
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('shows nothing when the settings were read normally', async () => {
    resolveNotice(null)
    await renderNotice('en-US')

    await waitFor(() => expect(h.consume).toHaveBeenCalledTimes(1))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('config-recovery-notice')).toBeNull()
  })

  it('shows nothing when the notice cannot be read', async () => {
    h.consume.mockRejectedValue(new Error('ipc unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await renderNotice('en-US')

      await waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
      expect(screen.queryByTestId('config-recovery-notice')).toBeNull()
      expect(h.consume).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})
