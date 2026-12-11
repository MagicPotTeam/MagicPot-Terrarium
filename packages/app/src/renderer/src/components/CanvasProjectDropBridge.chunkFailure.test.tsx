import { fireEvent, render, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import CanvasProjectDropBridge from './CanvasProjectDropBridge'

const f = vi.hoisted(() => ({ notifyError: vi.fn(), navigate: vi.fn(), dispatch: vi.fn() }))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: f.notifyError })
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => f.navigate }))
vi.mock('../store', () => ({ useAppDispatch: () => f.dispatch }))
vi.mock('../pages/ProjectCanvasPage/canvasStorage', () => {
  throw new Error('Missing storage chunk')
})

it('reports a missing storage chunk without creating a project or navigating', async () => {
  localStorage.clear()
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [] })
  render(<CanvasProjectDropBridge />)
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', {
    value: { files: [new File(['{}'], 'example.mpcanvas')] }
  })
  fireEvent(document, event)
  expect(event.defaultPrevented).toBe(true)
  await waitFor(() => expect(f.notifyError).toHaveBeenCalledOnce())
  expect(f.notifyError).toHaveBeenCalledWith('project.canvas_drop_failed')
  expect(localStorage.length).toBe(0)
  expect(f.dispatch).not.toHaveBeenCalled()
  expect(f.navigate).not.toHaveBeenCalled()
  log.mockRestore()
})
