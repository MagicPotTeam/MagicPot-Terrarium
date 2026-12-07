import '@renderer/testUtils/globalLocale'
import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getView: vi.fn(),
  uploadMask: vi.fn(),
  editorLoaded: false,
  maskCanvas: null as HTMLCanvasElement | null
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcComfy: { getView: mocks.getView, uploadMask: mocks.uploadMask } })
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() })
}))
// Stands in for the konva editor; the factory runs only when the editor module is imported.
vi.mock('../ImageCanvas/MaskEditor', () => {
  mocks.editorLoaded = true
  return {
    default: ({ doSave }: { doSave: (canvas: HTMLCanvasElement) => Promise<void> }) => (
      <button data-testid="mask-editor-stub" onClick={() => void doSave(mocks.maskCanvas!)}>
        save mask
      </button>
    )
  }
})

import InputComfyImageMask from './InputComfyImageMask'

describe('InputComfyImageMask', () => {
  const { createObjectURL, revokeObjectURL } = URL
  beforeEach(() => {
    mocks.getView.mockReset().mockResolvedValue({ result: new Uint8Array([1, 2, 3]) })
    mocks.uploadMask.mockReset().mockResolvedValue({ filename: 'mask.png', type: 'input' })
    mocks.maskCanvas = document.createElement('canvas')
    URL.createObjectURL = () => 'blob:preview'
    URL.revokeObjectURL = () => undefined
    vi.stubGlobal('fetch', async () => ({
      blob: async () => ({ arrayBuffer: async () => new Uint8Array([1]).buffer })
    }))
  })
  afterEach(() => {
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    vi.unstubAllGlobals()
  })

  it('loads the mask editor only when it is opened, inside the modal', async () => {
    const onChange = vi.fn()
    render(
      <InputComfyImageMask
        label="Mask input"
        value="photo.png [input]"
        onChange={onChange}
        placeholder="drop an image"
      />
    )
    const open = await screen.findByRole('button', { name: 'Open Mask Editor' })
    expect(mocks.editorLoaded).toBe(false)

    fireEvent.click(open)
    const editor = await screen.findByTestId('mask-editor-stub')
    expect(mocks.editorLoaded).toBe(true)
    // The suspension stays inside the modal: the input itself is still shown.
    expect(screen.getByText('Mask input')).toBeInTheDocument()

    const log = vi.spyOn(console, 'log')
    const encode = vi.spyOn(mocks.maskCanvas!, 'toDataURL')
    try {
      fireEvent.click(editor)
      await waitFor(() => expect(mocks.uploadMask).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(onChange).toHaveBeenCalled())
      // Saving neither logs nor encodes the mask canvas a second time just for a log line.
      expect(log).not.toHaveBeenCalled()
      expect(encode).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })
})
