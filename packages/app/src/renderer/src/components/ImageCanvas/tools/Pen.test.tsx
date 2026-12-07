import React, { createRef } from 'react'
import { act, render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ToolRef } from '../types/tools'
import { PenTool } from './Pen'

const history = vi.hoisted(() => ({ pushHistory: vi.fn(), updateHistory: vi.fn() }))
vi.mock('../contexts/HistoryContext', () => ({
  useHistory: () => ({ historyHandler: history })
}))
vi.mock('react-konva', () => ({ Line: () => null }))

describe('PenTool', () => {
  it('draws without writing a console line per mouse event', () => {
    const Pen = PenTool('#fff')
    const ref = createRef<ToolRef>()
    const log = vi.spyOn(console, 'log')
    try {
      render(<Pen ref={ref} />)
      const move = (index: number) => ({
        pos: { x: index, y: index },
        relativePos: { x: index, y: index }
      })
      for (let index = 0; index < 100; index += 1)
        act(() => ref.current!.handleMouseMove(move(index)))
      expect(history.updateHistory).not.toHaveBeenCalled()
      act(() => ref.current!.handleMouseDown(move(0)))
      for (let index = 0; index < 100; index += 1)
        act(() => ref.current!.handleMouseMove(move(index)))
      act(() => ref.current!.handleMouseUp())
      expect(history.pushHistory).toHaveBeenCalledTimes(1)
      expect(history.updateHistory).toHaveBeenCalledTimes(100)
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })
})
