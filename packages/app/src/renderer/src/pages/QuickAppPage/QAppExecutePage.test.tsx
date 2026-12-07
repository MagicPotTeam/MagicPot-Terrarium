import { act, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./components/QAppMenu', () => ({
  default: ({ currentQAppKey }: { currentQAppKey: string }) => (
    <div>{`Menu: ${currentQAppKey || '(none)'}`}</div>
  )
}))
vi.mock('./components/StatusBar', () => ({ default: () => null }))
vi.mock('./ResultList/ResultSection', () => ({ default: () => null }))
vi.mock('./QAppExecutePanel/QAppInputPanel', () => ({ default: () => <div>input-panel</div> }))
vi.mock('./components/QAppContext', () => ({
  QAppContextProvider: ({ children }: { children: React.ReactNode }) => children,
  dispatchQAppFillParams: vi.fn()
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

import QAppExecutePage from './QAppExecutePage'

describe('QAppExecutePage', () => {
  beforeEach(() => localStorage.clear())

  it.each([
    '~builtin/video-generation',
    '~builtin/inspection/duplicate-check',
    '~builtin/hunyuan3d/uv'
  ])('opens with no quick app when the saved one is the removed %s', (key) => {
    localStorage.setItem('qapp.currentQAppKey', key)

    render(<QAppExecutePage />)

    expect(screen.getByText('Menu: (none)')).toBeTruthy()
    expect(screen.getByText('qapp.select_prompt')).toBeTruthy()
    expect(localStorage.getItem('qapp.currentQAppKey')).toBeNull()
  })

  it('opens the saved quick app and ignores a switch to a removed built-in one', () => {
    localStorage.setItem('qapp.currentQAppKey', 'Flux/text2img')

    render(<QAppExecutePage />)

    expect(screen.getByText('Menu: Flux/text2img')).toBeTruthy()
    expect(screen.getByText('input-panel')).toBeTruthy()

    act(() => {
      window.dispatchEvent(
        new CustomEvent('qapp:switch', { detail: { qAppKey: '~builtin/video-generation' } })
      )
    })

    expect(screen.getByText('Menu: (none)')).toBeTruthy()
    expect(screen.queryByText('input-panel')).toBeNull()

    act(() => {
      window.dispatchEvent(new CustomEvent('qapp:switch', { detail: { qAppKey: 'Qwen/edit' } }))
    })

    expect(screen.getByText('Menu: Qwen/edit')).toBeTruthy()
  })
})
