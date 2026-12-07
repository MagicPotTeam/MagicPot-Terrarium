import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import PromptTagEditor from './PromptTagEditor'

vi.mock('react-dnd', () => ({
  useDrag: () => [{ isDragging: false }, vi.fn()],
  useDrop: () => [{ canDrop: false }, vi.fn()]
}))

const renderPromptTagEditor = (storageKey?: string) =>
  render(
    <ThemeProvider theme={createTheme()}>
      <PromptTagEditor value="alpha, beta" onChange={vi.fn()} storageKey={storageKey} />
    </ThemeProvider>
  )

describe('PromptTagEditor collapsed state persistence', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('remembers collapsed state for the same storage key across remounts', () => {
    const { unmount } = renderPromptTagEditor('prompt-a')

    fireEvent.click(screen.getByRole('button', { name: 'Collapse tags' }))

    expect(localStorage.getItem('promptTagEditor.collapsed.prompt-a')).toBe('1')
    expect(screen.getByRole('button', { name: 'Expand tags' })).toBeInTheDocument()

    unmount()

    renderPromptTagEditor('prompt-a')

    expect(screen.getByRole('button', { name: 'Expand tags' })).toBeInTheDocument()
  })

  it('restores state when switching between different storage keys', () => {
    localStorage.setItem('promptTagEditor.collapsed.prompt-a', '1')
    localStorage.setItem('promptTagEditor.collapsed.prompt-b', '0')

    const { rerender } = render(
      <ThemeProvider theme={createTheme()}>
        <PromptTagEditor value="alpha, beta" onChange={vi.fn()} storageKey="prompt-a" />
      </ThemeProvider>
    )

    expect(screen.getByRole('button', { name: 'Expand tags' })).toBeInTheDocument()

    rerender(
      <ThemeProvider theme={createTheme()}>
        <PromptTagEditor value="alpha, beta" onChange={vi.fn()} storageKey="prompt-b" />
      </ThemeProvider>
    )

    expect(screen.getByRole('button', { name: 'Collapse tags' })).toBeInTheDocument()
  })
})

describe('PromptTagEditor toolbar and hints', () => {
  // A private i18next instance passed through the provider only, so other cases keep seeing keys.
  const renderInLocale = async (language: 'en-US' | 'zh-CN', onChange = vi.fn()) => {
    const i18n = createInstance()
    await i18n.init({
      lng: language,
      fallbackLng: 'en-US',
      resources: { 'en-US': { translation: en }, 'zh-CN': { translation: zh } },
      interpolation: { escapeValue: false }
    })
    return render(
      <I18nextProvider i18n={i18n}>
        <ThemeProvider theme={createTheme()}>
          <PromptTagEditor value="alpha, beta" onChange={onChange} />
        </ThemeProvider>
      </I18nextProvider>
    )
  }

  const clickIncreaseWeight = () =>
    fireEvent.click(screen.getByTestId('AddIcon').closest('button') as HTMLButtonElement)

  beforeEach(() => {
    localStorage.clear()
  })

  it('shows English toolbar chips and operation hints in en-US', async () => {
    const onChange = vi.fn()
    const { container } = await renderInLocale('en-US', onChange)

    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('Copy')).toBeInTheDocument()
    expect(screen.getByText('Disable')).toBeInTheDocument()

    clickIncreaseWeight()
    expect(onChange).toHaveBeenLastCalledWith('(alpha:1.10), beta')
    expect(screen.getByText('Weight increased by 0.1')).toBeInTheDocument()

    fireEvent.click(screen.getByText('-()'))
    expect(screen.getByText('No parentheses found')).toBeInTheDocument()
    expect(container.ownerDocument.body.textContent).not.toMatch(/[㐀-鿿]/)
  })

  it('keeps the zh-CN toolbar chips and operation hints unchanged', async () => {
    await renderInLocale('zh-CN')

    fireEvent.click(screen.getByText('alpha'))
    expect(screen.getByText('复制')).toBeInTheDocument()
    expect(screen.getByText('禁用')).toBeInTheDocument()

    clickIncreaseWeight()
    expect(screen.getByText('增加关键词权重：增加0.1')).toBeInTheDocument()

    fireEvent.click(screen.getByText('禁用'))
    expect(screen.getByText('禁用关键词')).toBeInTheDocument()
  })
})
