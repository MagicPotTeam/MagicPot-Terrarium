import React, { StrictMode } from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createInstance } from 'i18next'
import i18n from '../../i18n'
import { I18nextProvider } from 'react-i18next'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import InputVideoBoundaryFrames, { InputVideoBoundaryFramesValue } from './InputVideoBoundaryFrames'

const mocks = vi.hoisted(() => ({
  createVideoBoundaryFrameFiles: vi.fn(),
  getView: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  uploadImage: vi.fn()
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcComfy: {
      getView: mocks.getView,
      uploadImage: mocks.uploadImage
    }
  })
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifyError: mocks.notifyError,
    notifySuccess: mocks.notifySuccess
  })
}))

vi.mock('@renderer/pages/QuickAppPage/utils/videoBoundaryFrameFiles', () => ({
  createVideoBoundaryFrameFiles: mocks.createVideoBoundaryFrameFiles
}))

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((promiseResolve) => {
    resolve = promiseResolve
  })
  return { promise, resolve }
}

const emptyValue: InputVideoBoundaryFramesValue = {
  videoFileName: '',
  firstFrameValue: '',
  lastFrameValue: ''
}

const renderInput = (value: InputVideoBoundaryFramesValue, onChange = vi.fn()) =>
  render(
    <InputVideoBoundaryFrames
      label="Video"
      value={value}
      onChange={onChange}
      placeholder="Upload video"
    />
  )

// A private instance for explicit locale cases, independent of the shared setup locale.
const renderInLocale = async (
  language: 'en-US' | 'zh-CN',
  value: InputVideoBoundaryFramesValue
) => {
  const i18n = createInstance()
  await i18n.init({
    lng: language,
    fallbackLng: 'en-US',
    resources: { 'en-US': { translation: en }, 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false }
  })
  return render(
    <I18nextProvider i18n={i18n}>
      <InputVideoBoundaryFrames
        label="Video"
        value={value}
        onChange={vi.fn()}
        placeholder="Upload video"
      />
    </I18nextProvider>
  )
}

// ComfyUI's missing-input error, which the quick-app error formatter turns into a friendly message.
const missingInputError = new Error("[Errno 2] No such file or directory: 'input/frame.png'")

const extractedFrame = (name: string) =>
  ({
    name,
    arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(1))
  }) as unknown as File

describe('InputVideoBoundaryFrames', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let objectUrlId = 0
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => `blob:preview-${++objectUrlId}`)
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    })
  })

  it('ignores a stale frame preview result', async () => {
    const oldPreview = deferred<{ result: Uint8Array }>()
    const newPreview = deferred<{ result: Uint8Array }>()
    mocks.getView.mockReturnValueOnce(oldPreview.promise).mockReturnValueOnce(newPreview.promise)

    const { rerender } = renderInput({
      ...emptyValue,
      firstFrameValue: 'old.png'
    })
    rerender(
      <InputVideoBoundaryFrames
        label="Video"
        value={{ ...emptyValue, firstFrameValue: 'new.png' }}
        onChange={vi.fn()}
        placeholder="Upload video"
      />
    )

    newPreview.resolve({ result: new Uint8Array([2]) })
    await waitFor(() =>
      expect(screen.getByAltText(i18n.t('input.video_frames.first_frame'))).toHaveAttribute(
        'src',
        'blob:preview-1'
      )
    )

    oldPreview.resolve({ result: new Uint8Array([1]) })
    await waitFor(() => expect(mocks.getView).toHaveBeenCalledTimes(2))

    expect(screen.getByAltText(i18n.t('input.video_frames.first_frame'))).toHaveAttribute(
      'src',
      'blob:preview-1'
    )
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('revokes the current preview URL on unmount in StrictMode', async () => {
    mocks.getView.mockResolvedValue({ result: new Uint8Array([1]) })

    const { unmount } = render(
      <StrictMode>
        <InputVideoBoundaryFrames
          label="Video"
          value={{ ...emptyValue, firstFrameValue: 'first.png' }}
          onChange={vi.fn()}
          placeholder="Upload video"
        />
      </StrictMode>
    )

    await waitFor(() =>
      expect(screen.getByAltText(i18n.t('input.video_frames.first_frame'))).toHaveAttribute(
        'src',
        'blob:preview-1'
      )
    )
    unmount()

    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview-1')
  })

  it('does not call onChange when an older video operation finishes last', async () => {
    const firstOperation = deferred<{
      firstFrameFile: File
      lastFrameFile: File
    }>()
    const secondOperation = deferred<{
      firstFrameFile: File
      lastFrameFile: File
    }>()
    mocks.createVideoBoundaryFrameFiles
      .mockReturnValueOnce(firstOperation.promise)
      .mockReturnValueOnce(secondOperation.promise)
    mocks.uploadImage.mockImplementation(({ fileItem }: { fileItem: { filename: string } }) =>
      Promise.resolve({ filename: fileItem.filename, type: 'input' })
    )
    const onChange = vi.fn()
    const { container } = renderInput(emptyValue, onChange)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const olderVideo = new File(['older'], 'older.mp4', { type: 'video/mp4' })
    const newerVideo = new File(['newer'], 'newer.mp4', { type: 'video/mp4' })

    fireEvent.change(input, { target: { files: [olderVideo] } })
    fireEvent.change(input, { target: { files: [newerVideo] } })

    secondOperation.resolve({
      firstFrameFile: extractedFrame('newer-first.png'),
      lastFrameFile: extractedFrame('newer-last.png')
    })
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1))
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ videoFileName: 'newer.mp4' }))

    firstOperation.resolve({
      firstFrameFile: extractedFrame('older-first.png'),
      lastFrameFile: extractedFrame('older-last.png')
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('shows English labels and a fully English processing error in en-US', async () => {
    mocks.createVideoBoundaryFrameFiles.mockRejectedValueOnce(missingInputError)
    const { container } = await renderInLocale('en-US', emptyValue)

    expect(
      screen.getByText('Upload a video to generate its first and last frames automatically')
    ).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/[㐀-鿿]/)

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['clip'], 'clip.mp4', { type: 'video/mp4' })] }
    })

    await waitFor(() =>
      expect(mocks.notifyError).toHaveBeenCalledWith(
        'Video processing failed: Load an image before generating'
      )
    )

    fireEvent.change(input, {
      target: { files: [new File(['text'], 'notes.txt', { type: 'text/plain' })] }
    })
    expect(mocks.notifyError).toHaveBeenLastCalledWith('Upload a video file')
  })

  it('keeps the zh-CN labels and processing error text unchanged', async () => {
    mocks.getView.mockResolvedValue({ result: new Uint8Array([1]) })
    mocks.createVideoBoundaryFrameFiles.mockRejectedValueOnce(new Error('decode failed'))
    const { container } = await renderInLocale('zh-CN', {
      ...emptyValue,
      firstFrameValue: 'first.png'
    })

    await waitFor(() =>
      expect(screen.getByAltText('首帧')).toHaveAttribute('src', 'blob:preview-1')
    )
    expect(screen.getByText('尾帧')).toBeInTheDocument()
    expect(screen.getByText('尚未生成')).toBeInTheDocument()

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['clip'], 'clip.mp4', { type: 'video/mp4' })] }
    })

    await waitFor(() =>
      expect(mocks.notifyError).toHaveBeenCalledWith('视频处理失败: decode failed')
    )
  })
})
