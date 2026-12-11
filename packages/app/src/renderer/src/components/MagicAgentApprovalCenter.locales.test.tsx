import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const platformApi = vi.hoisted(() => ({ listPendingApprovals: vi.fn() }))
vi.mock('../utils/windowUtils', () => ({
  api: () => ({ svcMagicAgentPlatform: platformApi })
}))

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  document.cookie = 'i18next=; max-age=0'
})
afterEach(() => {
  cleanup()
  vi.doUnmock('@shared/locales/en-US/renderer.json')
  vi.doUnmock('@shared/locales/zh-CN/renderer.json')
  vi.restoreAllMocks()
})

it.each([
  ['en-US', 'zh-CN', '\u547d\u4ee4', false],
  ['zh-CN', 'en-US', 'Command', false],
  ['zh-CN', 'en-US', 'Command', true]
] as const)(
  'quotes other-language labels at %s startup while %s is unloaded (label: %s, failure: %s)',
  async (active, missing, lookalike, fail) => {
    localStorage.setItem('i18nextLng', active)
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const loads = vi.fn()
    const mockMissing = async (path: string) => {
      loads()
      await pending
      if (fail) throw new Error('Missing locale chunk')
      return vi.importActual(path)
    }
    if (missing === 'zh-CN')
      vi.doMock('@shared/locales/zh-CN/renderer.json', () =>
        mockMissing('@shared/locales/zh-CN/renderer.json')
      )
    else
      vi.doMock('@shared/locales/en-US/renderer.json', () =>
        mockMissing('@shared/locales/en-US/renderer.json')
      )
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { default: i18n, i18nReady, loadFallbackLanguage } = await import('../i18n')
    await i18nReady
    expect(loads).not.toHaveBeenCalled()
    expect(i18n.hasResourceBundle(missing, 'translation')).toBe(false)
    const { default: Center } = await import('./MagicAgentApprovalCenter')
    platformApi.listPendingApprovals.mockResolvedValue({ approvals: [] })
    const view = render(<Center />)
    await act(async () => undefined)
    expect(loads).not.toHaveBeenCalled()
    view.unmount()
    platformApi.listPendingApprovals.mockResolvedValue({
      approvals: [
        {
          approvalId: 'cold-start',
          revision: 1,
          request: {
            request: {
              target: { id: 'files.write' },
              input: {
                path: './real.txt',
                [lookalike]: 'decoy',
                ordinaryField: 'plain'
              }
            }
          }
        }
      ]
    })
    render(<Center />)
    await screen.findByRole('dialog')
    const labels = () =>
      [...screen.getByRole('dialog').querySelectorAll('dl > dt')].map((term) => term.textContent)
    expect(labels()).toContain(`"${lookalike}"`)
    expect(labels()).toContain('"ordinaryField"')
    await waitFor(() => expect(loads).toHaveBeenCalledTimes(1))
    if (fail) {
      const fallback = loadFallbackLanguage()
      await act(async () => {
        finish()
        await expect(fallback).rejects.toThrow('Failed to load renderer fallback locale')
      })
      await waitFor(() => expect(warning).toHaveBeenCalled())
      expect(i18n.hasResourceBundle(missing, 'translation')).toBe(false)
      expect(labels()).toContain(`"${lookalike}"`)
      expect(labels()).toContain('"ordinaryField"')
    } else {
      await act(async () => {
        finish()
      })
      await waitFor(() => expect(labels()).toContain('ordinaryField'))
      expect(labels()).toContain(`"${lookalike}"`)
      expect(i18n.hasResourceBundle(missing, 'translation')).toBe(true)
    }
  }
)
