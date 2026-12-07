import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@mui/material'
import { theme } from '@renderer/theme'
import { LabelEditorDialog } from './LabelEditorDialog'

const i18nState = vi.hoisted(() => ({ language: 'en-US' }))

// Real locale text: the dialog reads the renderer locale files in the language under test.
vi.mock('react-i18next', async () => {
  const { localeTranslator } = await import('@renderer/testUtils/localeTranslator')
  return {
    useTranslation: () => ({
      t: localeTranslator(i18nState.language),
      i18n: { language: i18nState.language, resolvedLanguage: i18nState.language }
    })
  }
})

const CJK_PATTERN = /[㐀-鿿]/

function renderDialog(overrides: Partial<React.ComponentProps<typeof LabelEditorDialog>> = {}) {
  return render(
    <ThemeProvider theme={theme}>
      <LabelEditorDialog
        open
        text="现有标注"
        onTextChange={vi.fn()}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        {...overrides}
      />
    </ThemeProvider>
  )
}

describe('LabelEditorDialog', () => {
  beforeEach(() => {
    i18nState.language = 'en-US'
  })

  it('uses the updated edit-annotation copy in English', () => {
    renderDialog()

    expect(screen.getByText('Edit annotation')).toBeInTheDocument()
    expect(screen.queryByText('Edit annotation label')).toBeNull()
    expect(screen.getByPlaceholderText('Enter annotation text (optional)')).toBeInTheDocument()
    expect(
      screen.getByText('The label appears above the annotation box · Press Enter to confirm')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OK' })).toBeInTheDocument()
    expect(screen.getByRole('dialog').textContent).not.toMatch(CJK_PATTERN)
  })

  it('keeps the Chinese copy in zh-CN', () => {
    i18nState.language = 'zh-CN'
    renderDialog()

    expect(screen.getByText('编辑标注')).toBeInTheDocument()
    expect(screen.queryByText('编辑标注标签')).toBeNull()
    expect(screen.getByPlaceholderText('输入标注文字 (可留空)')).toBeInTheDocument()
    expect(screen.getByText('标签会显示在标注框上方 · 按 Enter 确认')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确定' })).toBeInTheDocument()
  })

  it('submits on Enter', () => {
    const onConfirm = vi.fn()
    renderDialog({ onConfirm })

    fireEvent.keyDown(screen.getByPlaceholderText('Enter annotation text (optional)'), {
      key: 'Enter'
    })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('does not submit on the Enter that ends an IME composition (isComposing)', () => {
    const onConfirm = vi.fn()
    renderDialog({ onConfirm })

    fireEvent.keyDown(screen.getByPlaceholderText('Enter annotation text (optional)'), {
      key: 'Enter',
      isComposing: true
    })
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('does not submit on an IME Enter reported with keyCode 229', () => {
    const onConfirm = vi.fn()
    renderDialog({ onConfirm })

    fireEvent.keyDown(screen.getByPlaceholderText('Enter annotation text (optional)'), {
      key: 'Enter',
      keyCode: 229
    })
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('closes on Escape but not on the Escape that cancels an IME composition', () => {
    const onClose = vi.fn()
    renderDialog({ onClose })
    const input = screen.getByPlaceholderText('Enter annotation text (optional)')

    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
