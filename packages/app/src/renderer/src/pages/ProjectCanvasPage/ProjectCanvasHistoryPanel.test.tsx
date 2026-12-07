import { fireEvent, render, screen, within } from '@testing-library/react'
import { ThemeProvider } from '@mui/material'
import { describe, expect, it, vi } from 'vitest'

import { theme } from '@renderer/theme'
import { buildCanvasHistorySteps, type CanvasHistoryStepMeta } from './canvasHistorySteps'
import type { CanvasTranslate } from './canvasTranslation'
import ProjectCanvasHistoryPanel from './ProjectCanvasHistoryPanel'

const LABELS: Record<string, string> = {
  'canvas.history_panel_title': '历史记录',
  'canvas.history_step_open': '打开',
  'canvas.history_step_earlier': '更早的步骤',
  'canvas.history_step_add_image': '添加图片',
  'canvas.history_step_move': '移动',
  'canvas.history_step_transform': '自由变换',
  'canvas.history_step_delete': '删除',
  'canvas.history_time_just_now': '刚刚'
}

const t = ((key: string, options?: Record<string, unknown>) => {
  if (key === 'canvas.history_panel_count') return `${options?.count} 步`
  if (key === 'canvas.history_time_minutes') return `${options?.count} 分钟前`
  return LABELS[key] ?? key
}) as CanvasTranslate

function renderPanel(
  historyMeta: CanvasHistoryStepMeta[],
  futureMeta: CanvasHistoryStepMeta[],
  onJump = vi.fn(),
  truncated = false
) {
  const anchor = document.createElement('button')
  document.body.appendChild(anchor)
  render(
    <ThemeProvider theme={theme}>
      <ProjectCanvasHistoryPanel
        anchorEl={anchor}
        open
        onClose={vi.fn()}
        steps={buildCanvasHistorySteps(historyMeta, futureMeta, truncated)}
        onJump={onJump}
        t={t}
      />
    </ThemeProvider>
  )
  return { onJump, list: screen.getByRole('menu', { name: '历史记录' }) }
}

const rowsOf = (list: HTMLElement) => within(list).getAllByRole('menuitem')

describe('ProjectCanvasHistoryPanel', () => {
  it('lists the steps oldest first with the current row highlighted and undone rows dimmed', () => {
    const now = Date.now()
    const { list } = renderPanel(
      [
        { kind: 'add-image', at: now - 5 * 60_000 },
        { kind: 'move', at: now }
      ],
      [
        { kind: 'transform', at: now },
        { kind: 'delete', at: now }
      ]
    )

    expect(screen.getByText('4 步')).toBeInTheDocument()
    const rows = rowsOf(list)
    expect(rows.map((row) => row.textContent)).toEqual([
      '打开',
      '添加图片5 分钟前',
      '移动刚刚',
      '自由变换刚刚',
      '删除刚刚'
    ])
    expect(rows.map((row) => row.getAttribute('data-history-state'))).toEqual([
      'past',
      'past',
      'current',
      'future',
      'future'
    ])
    expect(rows[2]).toHaveClass('Mui-selected')
    expect(rows[2]).toHaveAttribute('aria-current', 'step')
    expect(rows.filter((row) => row.classList.contains('Mui-selected'))).toHaveLength(1)
    expect(getComputedStyle(rows[3]).opacity).toBe('0.45')
    expect(getComputedStyle(rows[1]).opacity).toBe('1')
    // Each row carries a step icon.
    expect(rows[1].querySelector('[data-testid="AddPhotoAlternateIcon"]')).not.toBeNull()
    expect(rows[2].querySelector('[data-testid="OpenWithIcon"]')).not.toBeNull()
    expect(rows[0].querySelector('[data-testid="FolderOpenIcon"]')).not.toBeNull()
  })

  it('jumps to a done or undone row on click, and not to the current row', () => {
    const now = Date.now()
    const { list, onJump } = renderPanel(
      [{ kind: 'add-image', at: now }],
      [{ kind: 'move', at: now }]
    )
    const rows = rowsOf(list)

    fireEvent.click(rows[2])
    expect(onJump).toHaveBeenLastCalledWith(2)
    fireEvent.click(rows[0])
    expect(onJump).toHaveBeenLastCalledWith(0)
    onJump.mockClear()
    fireEvent.click(rows[1])
    expect(onJump).not.toHaveBeenCalled()
  })

  it('moves with the arrow keys from the current row and jumps on Enter', () => {
    const now = Date.now()
    const { list, onJump } = renderPanel(
      [
        { kind: 'add-image', at: now },
        { kind: 'move', at: now }
      ],
      [{ kind: 'delete', at: now }]
    )
    const rows = rowsOf(list)
    expect(rows[2]).toHaveFocus()

    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(rows[3]).toHaveFocus()
    fireEvent.keyDown(rows[3], { key: 'Enter' })
    expect(onJump).toHaveBeenLastCalledWith(3)

    fireEvent.keyDown(list, { key: 'ArrowUp' })
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    expect(rows[1]).toHaveFocus()
    fireEvent.keyDown(rows[1], { key: 'Enter' })
    expect(onJump).toHaveBeenLastCalledWith(1)
  })

  it('names row 0 earlier steps once the step limit dropped the opened board', () => {
    const { list } = renderPanel([{ kind: 'move', at: Date.now() }], [], vi.fn(), true)
    expect(rowsOf(list)[0]).toHaveTextContent('更早的步骤')
  })

  it('shows the caller label of a step instead of its kind name', () => {
    const { list } = renderPanel([{ kind: 'quick-app', label: 'Upscale x2', at: Date.now() }], [])
    expect(rowsOf(list)[1]).toHaveTextContent('Upscale x2')
    expect(rowsOf(list)[1].querySelector('[data-testid="AppsIcon"]')).not.toBeNull()
  })
})
