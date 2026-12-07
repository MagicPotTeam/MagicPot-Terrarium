import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@mui/material'
import { theme } from '@renderer/theme'
import { ClearConfirmDialog } from './ClearConfirmDialog'

const locale = vi.hoisted(() => ({ language: 'en-US' }))

vi.mock('react-i18next', async () => {
  const { localeTranslator } = await import('@renderer/testUtils/localeTranslator')
  return {
    useTranslation: () => ({
      i18n: { language: locale.language },
      t: (key: string, options?: Record<string, unknown>) =>
        localeTranslator(locale.language)(key, options)
    })
  }
})

function renderDialog(onClose = vi.fn(), onConfirm = vi.fn()) {
  render(
    <ThemeProvider theme={theme}>
      <ClearConfirmDialog open onClose={onClose} onConfirm={onConfirm} />
    </ThemeProvider>
  )
  return { onClose, onConfirm }
}

describe('ClearConfirmDialog', () => {
  it('says in English that the clear can be undone', () => {
    locale.language = 'en-US'
    const { onClose, onConfirm } = renderDialog()

    expect(screen.getByText('Clear canvas')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Remove everything from this canvas? You can bring it back with Undo (Ctrl+Z) or the History panel.'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/cannot be undone/i)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('reads its Chinese text from the locale file', () => {
    locale.language = 'zh-CN'
    renderDialog()

    expect(screen.getByRole('heading', { name: '清空画布' })).toBeInTheDocument()
    expect(screen.getByText(/撤销（Ctrl\+Z）或历史记录面板恢复/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '清空' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
  })
})
