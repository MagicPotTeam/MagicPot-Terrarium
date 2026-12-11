import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import i18n from './i18n'
import { RootErrorFallback } from './RootErrorFallback'

describe('RootErrorFallback', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    if (i18n.language !== 'en-US') await i18n.changeLanguage('en-US')
  })

  it('preserves error details and reloads only when clicked', async () => {
    const reload = vi.fn()
    const error = new Error('fixture failure')
    render(<RootErrorFallback error={error} onReload={reload} />)
    expect(screen.getByRole('heading', { name: 'Renderer crashed' })).toBeInTheDocument()
    expect(document.body.textContent).not.toContain('during startup')
    expect(screen.getByText('fixture failure')).toBeInTheDocument()
    expect(document.querySelector('pre')?.textContent).toBe(error.stack)
    // The stack sits in a collapsed disclosure.
    const details = document.querySelector('details') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toBe('Error details')
    expect(details).toContainElement(document.querySelector('pre'))
    expect(screen.getByText('Reloading may cause unsaved changes to be lost.')).toBeInTheDocument()
    expect(reload).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Reload app' }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('exposes a focusable native button activated by keyboard', async () => {
    const reload = vi.fn()
    const user = userEvent.setup()
    render(<RootErrorFallback error={new Error('fixture')} onReload={reload} />)
    await user.tab()
    expect(screen.getByRole('button', { name: 'Reload app' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(reload).toHaveBeenCalledTimes(1)
    await user.keyboard(' ')
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('follows the language selected in the app without a provider', async () => {
    await i18n.changeLanguage('zh-CN')
    render(<RootErrorFallback error={new Error('fixture')} onReload={vi.fn()} />)
    // The title keeps the English 'Renderer crashed' marker that the smoke test looks for.
    expect(
      screen.getByRole('heading', { name: '渲染进程崩溃（Renderer crashed）' })
    ).toBeInTheDocument()
    expect(screen.getByText('重新加载可能会丢失未保存的更改。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新加载应用' })).toBeInTheDocument()
    expect(document.querySelector('summary')?.textContent).toBe('错误详情')
  })

  it('falls back to English when i18n is unavailable', () => {
    vi.spyOn(i18n, 't').mockImplementation(() => {
      throw new Error('i18n failed')
    })
    render(<RootErrorFallback error={new Error('fixture')} onReload={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'Renderer crashed' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload app' })).toBeInTheDocument()
  })

  it('falls back to English before i18n has initialised', () => {
    vi.spyOn(i18n, 'isInitialized', 'get').mockReturnValue(false)
    const translate = vi.spyOn(i18n, 't')
    render(<RootErrorFallback error={new Error('fixture')} onReload={vi.fn()} />)
    expect(screen.getByText('Reloading may cause unsaved changes to be lost.')).toBeInTheDocument()
    expect(screen.getByText('Error details')).toBeInTheDocument()
    expect(translate).not.toHaveBeenCalled()
  })
})
