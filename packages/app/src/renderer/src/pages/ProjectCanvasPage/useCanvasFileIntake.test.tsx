import React, { useEffect, useRef } from 'react'
import { cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  activateQuickAppImagePasteTarget,
  deactivateQuickAppImagePasteTarget,
  resetQuickAppImagePasteTargetsForTest
} from '@renderer/utils/quickAppPasteTarget'
import { useCanvasFileIntake } from './useCanvasFileIntake'
import { useCanvasAssetIntake } from './useCanvasAssetIntake'
import { canvasImageObjectUrlRegistry } from './canvasImageObjectUrlRegistry'
import { setCanvasComfyViewActive } from './canvasComfyViewState'

type TestAddImageToCanvas = Parameters<typeof useCanvasFileIntake>[0]['addImageToCanvas']
type TestAddImagesToCanvas = Parameters<typeof useCanvasFileIntake>[0]['addImagesToCanvas']
type TestAddFileToCanvas = Parameters<typeof useCanvasFileIntake>[0]['addFileToCanvas']
type TestAddModel3DToCanvas = Parameters<typeof useCanvasFileIntake>[0]['addModel3DToCanvas']
type TestAddVideoToCanvas = Parameters<typeof useCanvasFileIntake>[0]['addVideoToCanvas']
type TestAddTextToCanvas = Parameters<typeof useCanvasFileIntake>[0]['addTextToCanvas']
type TestIntakeOptions = Parameters<typeof useCanvasFileIntake>[0]
type TestNotifyWarning = NonNullable<Parameters<typeof useCanvasFileIntake>[0]['notifyWarning']>
type TestImageBatchImportProgress = NonNullable<
  Parameters<typeof useCanvasFileIntake>[0]['onImageBatchImportProgress']
>
import { buildCanvasImageSourceIdentity } from './canvasThumbnailCache'

vi.mock('react-konva', () => ({
  Line: () => null
}))

vi.mock('konva', () => ({
  default: {}
}))

type ClipboardMock = {
  read: ReturnType<typeof vi.fn>
  readText: ReturnType<typeof vi.fn>
}

type NativeClipboardMock = {
  readClipboardImage: ReturnType<typeof vi.fn>
  readClipboardHtml: ReturnType<typeof vi.fn>
  readClipboardText: ReturnType<typeof vi.fn>
}

const originalCreateObjectURL = URL.createObjectURL
const originalCreateImageBitmap = globalThis.createImageBitmap

function buildPngHeader(width: number, height: number, colorType = 6): ArrayBuffer {
  const buffer = new ArrayBuffer(26)
  const header = new Uint8Array(buffer)
  header.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const view = new DataView(buffer)
  view.setUint32(8, 13, false)
  header.set([0x49, 0x48, 0x44, 0x52], 12)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  header[24] = 8
  header[25] = colorType
  return buffer
}

function buildClipboardPasteEvent({
  text = '',
  html = '',
  uriList = '',
  includeItems = true,
  files = []
}: {
  text?: string
  html?: string
  uriList?: string
  includeItems?: boolean
  files?: File[]
}): ClipboardEvent {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
  const clipboardItem = {
    type: 'text/plain',
    getAsFile: () => null,
    getAsString: (callback: (value: string) => void) => callback(text)
  }

  Object.defineProperty(event, 'clipboardData', {
    configurable: true,
    value: {
      files,
      items: includeItems ? [clipboardItem] : [],
      getData: (type: string) => {
        if (type === 'text/plain' || type === 'text' || type === 'Text') {
          return text
        }

        if (type === 'text/html') {
          return html
        }

        if (type === 'text/uri-list') {
          return uriList
        }

        return ''
      }
    }
  })

  return event
}

function buildFileDragEvent(type: 'dragover' | 'drop', files: File[]): DragEvent {
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent
  Object.defineProperty(event, 'dataTransfer', {
    configurable: true,
    value: {
      files,
      items: [],
      types: ['Files'],
      getData: vi.fn(() => '')
    }
  })
  Object.defineProperty(event, 'clientX', { configurable: true, value: 120 })
  Object.defineProperty(event, 'clientY', { configurable: true, value: 80 })
  return event
}

function buildTypeOnlyFileDragEvent(types: string[]): DragEvent {
  const event = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
  Object.defineProperty(event, 'dataTransfer', {
    configurable: true,
    value: {
      files: [],
      items: [],
      types,
      dropEffect: 'none',
      getData: vi.fn(() => '')
    }
  })
  Object.defineProperty(event, 'clientX', { configurable: true, value: 120 })
  Object.defineProperty(event, 'clientY', { configurable: true, value: 80 })
  return event
}

function buildAgentAttachmentDropEvent(path: string, clientX = 120, clientY = 160): DragEvent {
  const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
  const data = new Map<string, string>([
    [
      'application/x-qapp-image',
      JSON.stringify({
        itemTypes: ['image'],
        attachments: [
          {
            type: 'image',
            url: path,
            name: path.split(/[\\/]/).pop() ?? 'attachment',
            mimeType: 'image/png'
          }
        ]
      })
    ],
    ['text/plain', path]
  ])
  Object.defineProperty(event, 'dataTransfer', {
    configurable: true,
    value: {
      files: [] as unknown as FileList,
      items: [] as unknown as DataTransferItemList,
      types: ['application/x-qapp-image', 'text/plain'],
      dropEffect: 'none',
      getData: (type: string) => data.get(type) ?? ''
    }
  })
  Object.defineProperty(event, 'clientX', { configurable: true, value: clientX })
  Object.defineProperty(event, 'clientY', { configurable: true, value: clientY })
  return event
}

function buildTypelessDragEvent(): DragEvent {
  const event = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
  Object.defineProperty(event, 'dataTransfer', {
    configurable: true,
    value: {
      files: [],
      items: [],
      dropEffect: 'none',
      getData: vi.fn(() => '')
    }
  })
  Object.defineProperty(event, 'clientX', { configurable: true, value: 120 })
  Object.defineProperty(event, 'clientY', { configurable: true, value: 80 })
  return event
}

function FileIntakeHarness({
  addTextToCanvas,
  addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined),
  addImagesToCanvas = vi.fn<TestAddImagesToCanvas>().mockResolvedValue(undefined),
  addFileToCanvas = vi.fn<TestAddFileToCanvas>().mockResolvedValue(undefined),
  addModel3DToCanvas = vi.fn<TestAddModel3DToCanvas>().mockResolvedValue(undefined),
  addVideoToCanvas = vi.fn<TestAddVideoToCanvas>().mockResolvedValue(undefined),
  notifyWarning = vi.fn<TestNotifyWarning>(),
  handleImportCanvasSceneFile = vi.fn().mockResolvedValue(undefined),
  onCanvasFileImportFailed,
  onImageBatchImportProgress = vi.fn<TestImageBatchImportProgress>(),
  quickAppTargetActive = false,
  withExternalInput = false,
  initialCanvasActive = true,
  lastViewportPoint = null
}: {
  addTextToCanvas: TestAddTextToCanvas
  addImageToCanvas?: TestAddImageToCanvas
  addImagesToCanvas?: TestAddImagesToCanvas
  addFileToCanvas?: TestAddFileToCanvas
  addModel3DToCanvas?: TestAddModel3DToCanvas
  addVideoToCanvas?: TestAddVideoToCanvas
  notifyWarning?: TestNotifyWarning
  handleImportCanvasSceneFile?: TestIntakeOptions['handleImportCanvasSceneFile']
  onCanvasFileImportFailed?: TestIntakeOptions['onCanvasFileImportFailed']
  onImageBatchImportProgress?: TestImageBatchImportProgress
  quickAppTargetActive?: boolean
  withExternalInput?: boolean
  initialCanvasActive?: boolean
  lastViewportPoint?: { x: number; y: number } | null
}) {
  const canvasContainerRef = useRef<HTMLDivElement>(null)
  const canvasActiveRef = useRef(initialCanvasActive)
  const lastViewportPointRef = useRef<{ x: number; y: number } | null>(lastViewportPoint)

  const { handleDrop, handleDragOver } = useCanvasFileIntake({
    canvasId: 'canvas-1',
    canvasContainerRef,
    canvasActiveRef,
    lastViewportPointRef,
    notifyWarning,
    addImageToCanvas,
    addImagesToCanvas,
    addModel3DToCanvas,
    addModel3DUrlToCanvas: vi.fn(),
    addVideoToCanvas,
    addFileToCanvas,
    addOcrResultToCanvas: vi.fn().mockResolvedValue(undefined),
    addTextToCanvas,
    handleImportCanvasSceneFile,
    onCanvasFileImportFailed,
    handleImportPsdFile: vi.fn().mockResolvedValue(undefined),
    focusCanvasStage: () => {
      canvasActiveRef.current = true
      canvasContainerRef.current?.focus()
    },
    onImageBatchImportProgress
  })

  useEffect(() => {
    if (!quickAppTargetActive) {
      return
    }

    const token = Symbol('quick-app-target')
    activateQuickAppImagePasteTarget(token)

    return () => {
      deactivateQuickAppImagePasteTarget(token)
    }
  }, [quickAppTargetActive])

  return (
    <>
      {withExternalInput ? <textarea data-testid="external-editor" /> : null}
      <div
        ref={canvasContainerRef}
        data-testid="canvas-paste-surface"
        tabIndex={0}
        onFocus={() => {
          canvasActiveRef.current = true
        }}
        onBlur={() => {
          canvasActiveRef.current = false
        }}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onPointerMove={(event) => {
          lastViewportPointRef.current = { x: event.clientX, y: event.clientY }
        }}
      >
        canvas
      </div>
    </>
  )
}

afterEach(() => {
  cleanup()
  canvasImageObjectUrlRegistry.revokeAll()
  canvasImageObjectUrlRegistry.setMaxCount(128)
  delete window.electronFile
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: originalCreateObjectURL
    })
  } else {
    delete (URL as unknown as { createObjectURL?: typeof URL.createObjectURL }).createObjectURL
  }
  if (originalCreateImageBitmap) {
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: originalCreateImageBitmap
    })
  } else {
    Reflect.deleteProperty(globalThis, 'createImageBitmap')
  }
  resetQuickAppImagePasteTargetsForTest()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

beforeEach(() => {
  Object.defineProperty(window, 'electronFile', {
    configurable: true,
    value: {
      getPathForFile: (file: File) => (file as File & { path?: string }).path ?? '',
      authorizeLocalMediaFile: async (file: File) => (file as File & { path?: string }).path ?? '',
      resolveAuthorizedLocalMediaPath: async (filePath: string) => filePath
    }
  })

  const clipboardMock: ClipboardMock = {
    read: vi.fn().mockResolvedValue([]),
    readText: vi.fn().mockResolvedValue('')
  }
  const nativeClipboardMock: NativeClipboardMock = {
    readClipboardImage: vi.fn().mockResolvedValue({ success: false }),
    readClipboardHtml: vi.fn().mockResolvedValue({ html: '' }),
    readClipboardText: vi.fn().mockResolvedValue({ text: '' })
  }

  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: clipboardMock
  })

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      svcHyper: nativeClipboardMock
    }
  })
})

describe('useCanvasFileIntake', () => {
  it('handles Ctrl+V by reading plain text directly from the clipboard when the canvas is active', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    clipboard.readText.mockResolvedValue('Pasted via shortcut')

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const canvas = screen.getByTestId('canvas-paste-surface')
    canvas.focus()

    fireEvent.keyDown(window, { key: 'v', code: 'KeyV', ctrlKey: true })

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Pasted via shortcut')
    })
  })

  it('pastes clipboard text at the last pointer position inside the canvas', async () => {
    const addTextToCanvas = vi.fn<TestAddTextToCanvas>()
    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const canvas = screen.getByTestId('canvas-paste-surface')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 10,
      top: 20,
      right: 510,
      bottom: 420,
      width: 500,
      height: 400,
      x: 10,
      y: 20,
      toJSON: () => ({})
    })
    fireEvent.pointerMove(canvas, { clientX: 210, clientY: 160 })
    window.dispatchEvent(buildClipboardPasteEvent({ text: 'Pointer text', includeItems: false }))

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Pointer text', 210, 160)
    })
  })

  it('pastes clipboard images and image batches at the last in-canvas pointer position', async () => {
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const addImagesToCanvas = vi.fn<TestAddImagesToCanvas>().mockResolvedValue(undefined)
    const { unmount } = render(
      <FileIntakeHarness
        addTextToCanvas={vi.fn()}
        addImageToCanvas={addImageToCanvas}
        addImagesToCanvas={addImagesToCanvas}
      />
    )

    let canvas = screen.getByTestId('canvas-paste-surface')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 600,
      bottom: 400,
      width: 600,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })
    fireEvent.pointerMove(canvas, { clientX: 240, clientY: 180 })
    window.dispatchEvent(
      buildClipboardPasteEvent({
        includeItems: false,
        files: [new File(['one'], 'one.png', { type: 'image/png' })]
      })
    )
    await waitFor(() => expect(addImageToCanvas).toHaveBeenCalledTimes(1))
    const singleImageOptions = addImageToCanvas.mock.calls[0]?.[1]
    expect(addImageToCanvas.mock.calls[0]?.[0]).not.toMatch(/^data:/i)
    expect(singleImageOptions).toMatchObject({
      clientX: 240,
      clientY: 180,
      sourceFile: expect.any(File)
    })

    unmount()
    render(
      <FileIntakeHarness
        addTextToCanvas={vi.fn()}
        addImageToCanvas={addImageToCanvas}
        addImagesToCanvas={addImagesToCanvas}
      />
    )
    canvas = screen.getByTestId('canvas-paste-surface')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 600,
      bottom: 400,
      width: 600,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })
    fireEvent.pointerMove(canvas, { clientX: 300, clientY: 200 })
    window.dispatchEvent(
      buildClipboardPasteEvent({
        includeItems: false,
        files: [
          new File(['one'], 'one.png', { type: 'image/png' }),
          new File(['two'], 'two.png', { type: 'image/png' })
        ]
      })
    )

    await waitFor(() => expect(addImagesToCanvas).toHaveBeenCalledTimes(1))
    const [batchSources] = addImagesToCanvas.mock.calls[0] ?? []
    expect(batchSources).toHaveLength(2)
    expect(batchSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          src: expect.not.stringMatching(/^data:/i),
          sourceFile: expect.any(File)
        })
      ])
    )
  })

  it('preserves fallback placement when the last pointer position is outside the canvas', async () => {
    const addTextToCanvas = vi.fn<TestAddTextToCanvas>()
    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const canvas = screen.getByTestId('canvas-paste-surface')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 100,
      right: 500,
      bottom: 400,
      width: 400,
      height: 300,
      x: 100,
      y: 100,
      toJSON: () => ({})
    })
    fireEvent.pointerMove(canvas, { clientX: 50, clientY: 50 })
    window.dispatchEvent(buildClipboardPasteEvent({ text: 'Fallback text', includeItems: false }))

    await waitFor(() => expect(addTextToCanvas).toHaveBeenCalledWith('Fallback text'))
  })

  it('routes pasted 3D, video, and ordinary files with pointer coordinates', async () => {
    const addModel3DToCanvas = vi.fn<TestAddModel3DToCanvas>().mockResolvedValue(undefined)
    const addVideoToCanvas = vi.fn<TestAddVideoToCanvas>().mockResolvedValue(undefined)
    const addFileToCanvas = vi.fn<TestAddFileToCanvas>().mockResolvedValue(undefined)
    render(
      <FileIntakeHarness
        addTextToCanvas={vi.fn()}
        addModel3DToCanvas={addModel3DToCanvas}
        addVideoToCanvas={addVideoToCanvas}
        addFileToCanvas={addFileToCanvas}
      />
    )

    const canvas = screen.getByTestId('canvas-paste-surface')
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 600,
      bottom: 400,
      width: 600,
      height: 400,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })
    fireEvent.pointerMove(canvas, { clientX: 320, clientY: 220 })
    window.dispatchEvent(
      buildClipboardPasteEvent({
        includeItems: false,
        files: [
          new File(['model'], 'mesh.glb', { type: 'model/gltf-binary' }),
          new File(['video'], 'clip.mp4', { type: 'video/mp4' }),
          new File(['data'], 'notes.csv', { type: 'text/csv' })
        ]
      })
    )

    await waitFor(() => {
      expect(addModel3DToCanvas).toHaveBeenCalledWith(expect.any(File), {
        clientX: 320,
        clientY: 220
      })
      expect(addVideoToCanvas).toHaveBeenCalledWith(expect.any(File), {
        clientX: 320,
        clientY: 220
      })
      expect(addFileToCanvas).toHaveBeenCalledWith(expect.any(File), 320, 220)
    })
  })

  it('handles Ctrl+V even when the canvas surface is not currently focused', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    clipboard.readText.mockResolvedValue('Pasted after returning from another app')

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} initialCanvasActive={false} />)

    fireEvent.keyDown(window, { key: 'v', code: 'KeyV', ctrlKey: true })

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Pasted after returning from another app')
    })
  })

  it('does not paste into the canvas while a quick-app image paste target is active', async () => {
    const addTextToCanvas = vi.fn()

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} quickAppTargetActive />)

    const canvas = screen.getByTestId('canvas-paste-surface')
    canvas.focus()

    window.dispatchEvent(buildClipboardPasteEvent({ text: 'Canvas paste payload' }))

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(addTextToCanvas).not.toHaveBeenCalled()
  })

  it('does not route Ctrl+V into the canvas while a quick-app image paste target is active', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    clipboard.readText.mockResolvedValue('Blocked by quick app target')

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} quickAppTargetActive />)

    const canvas = screen.getByTestId('canvas-paste-surface')
    canvas.focus()

    fireEvent.keyDown(window, { key: 'v', code: 'KeyV', ctrlKey: true })

    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(addTextToCanvas).not.toHaveBeenCalled()
  })

  it('does not paste the same clipboard image twice when the browser paste event is slower than the fallback timer', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi
      .fn()
      .mockImplementation(() => new Promise((resolve) => window.setTimeout(resolve, 80)))
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    clipboard.read.mockResolvedValue([
      {
        types: ['image/png'],
        getType: vi.fn().mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
      }
    ])

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    const canvas = screen.getByTestId('canvas-paste-surface')
    canvas.focus()

    fireEvent.keyDown(window, { key: 'v', code: 'KeyV', ctrlKey: true })

    const pasteProxy = document.querySelector(
      '[data-canvas-paste-proxy="true"]'
    ) as HTMLTextAreaElement | null
    pasteProxy?.dispatchEvent(
      buildClipboardPasteEvent({
        includeItems: false,
        files: [new File(['png'], 'slow-paste.png', { type: 'image/png' })]
      })
    )

    await new Promise((resolve) => window.setTimeout(resolve, 160))

    expect(addImageToCanvas).toHaveBeenCalledTimes(1)
  })

  it('does not paste into the canvas while an external text editor is focused', async () => {
    const addTextToCanvas = vi.fn()

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} withExternalInput />)

    screen.getByTestId('external-editor').focus()
    window.dispatchEvent(buildClipboardPasteEvent({ text: 'Sidebar prompt' }))

    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(addTextToCanvas).not.toHaveBeenCalled()
  })

  it('claims the paste event before document listeners can consume the same clipboard payload', async () => {
    const addTextToCanvas = vi.fn()
    const competingDocumentPasteListener = vi.fn()

    document.addEventListener('paste', competingDocumentPasteListener)

    try {
      render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

      const canvas = screen.getByTestId('canvas-paste-surface')
      canvas.focus()
      canvas.dispatchEvent(
        buildClipboardPasteEvent({
          text: 'Canvas-owned payload'
        })
      )

      await waitFor(() => {
        expect(addTextToCanvas).toHaveBeenCalledWith('Canvas-owned payload')
      })

      expect(competingDocumentPasteListener).not.toHaveBeenCalled()
    } finally {
      document.removeEventListener('paste', competingDocumentPasteListener)
    }
  })

  it('handles external paste text exposed only via clipboardData.getData', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    clipboard.read.mockRejectedValue(new Error('blocked'))
    clipboard.readText.mockRejectedValue(new Error('blocked'))

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const canvas = screen.getByTestId('canvas-paste-surface')
    canvas.focus()

    window.dispatchEvent(
      buildClipboardPasteEvent({
        text: 'External clipboard payload',
        includeItems: false
      })
    )

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('External clipboard payload')
    })
  })

  it('pastes structured clipboard HTML as canvas text', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    clipboard.read.mockRejectedValue(new Error('blocked'))
    clipboard.readText.mockRejectedValue(new Error('blocked'))

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const canvas = screen.getByTestId('canvas-paste-surface')
    canvas.focus()

    window.dispatchEvent(
      buildClipboardPasteEvent({
        text: 'Name\tScore\nAlice\t95',
        html: '<table><tr><td>Name</td><td>Score</td></tr><tr><td>Alice</td><td>95</td></tr></table>',
        includeItems: false
      })
    )

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Name\tScore\nAlice\t95')
    })
  })

  it('accepts pasted clipboard files for canvas-supported office/text formats', async () => {
    const addTextToCanvas = vi.fn()
    const addFileToCanvas = vi.fn<TestAddFileToCanvas>().mockResolvedValue(undefined)

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addFileToCanvas={addFileToCanvas} />
    )

    const canvas = screen.getByTestId('canvas-paste-surface')
    canvas.focus()

    window.dispatchEvent(
      buildClipboardPasteEvent({
        includeItems: false,
        files: [new File(['name,score\nAlice,95'], 'scores.csv', { type: 'text/csv' })]
      })
    )

    await waitFor(() => {
      expect(addFileToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(addFileToCanvas.mock.calls[0]?.[0]).toMatchObject({
      name: 'scores.csv',
      type: 'text/csv'
    })
    expect(addTextToCanvas).not.toHaveBeenCalled()
  })

  it('reports a dropped canvas file that cannot be opened', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const onCanvasFileImportFailed = vi.fn()
    const originalElementsFromPoint = document.elementsFromPoint
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [])
    })

    try {
      render(
        <FileIntakeHarness
          addTextToCanvas={vi.fn()}
          handleImportCanvasSceneFile={vi.fn().mockRejectedValue(new Error('too large'))}
          onCanvasFileImportFailed={onCanvasFileImportFailed}
        />
      )

      fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
        dataTransfer: {
          files: [new File(['{}'], 'scene.mpcanvas')],
          items: [],
          getData: vi.fn(() => '')
        }
      })

      await waitFor(() =>
        expect(onCanvasFileImportFailed).toHaveBeenCalledExactlyOnceWith('scene.mpcanvas')
      )
    } finally {
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: originalElementsFromPoint
      })
    }
  })

  it('reports a pasted canvas file URL that cannot be opened', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, blob: async () => new Blob(['{}']) }))
    )
    const onCanvasFileImportFailed = vi.fn()

    try {
      render(
        <FileIntakeHarness
          addTextToCanvas={vi.fn()}
          handleImportCanvasSceneFile={vi.fn().mockRejectedValue(new Error('too large'))}
          onCanvasFileImportFailed={onCanvasFileImportFailed}
        />
      )

      const canvas = screen.getByTestId('canvas-paste-surface')
      canvas.focus()
      window.dispatchEvent(
        buildClipboardPasteEvent({
          includeItems: false,
          uriList: 'https://files.example/scene.mpcanvas'
        })
      )

      await waitFor(() =>
        expect(onCanvasFileImportFailed).toHaveBeenCalledExactlyOnceWith('scene.mpcanvas')
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('explicitly rejects unsupported .pur drops', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const addFileToCanvas = vi.fn<TestAddFileToCanvas>().mockResolvedValue(undefined)
    const notifyWarning = vi.fn<TestNotifyWarning>()
    const purFile = new File(['pur'], '1(1).pur', { type: 'application/octet-stream' })

    render(
      <FileIntakeHarness
        addTextToCanvas={addTextToCanvas}
        addImageToCanvas={addImageToCanvas}
        addFileToCanvas={addFileToCanvas}
        notifyWarning={notifyWarning}
      />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      clientX: 320,
      clientY: 240,
      dataTransfer: {
        files: [purFile],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(notifyWarning).toHaveBeenCalledWith(
        'PureRef .pur files are not supported by MagicPot Project Canvas.'
      )
    })

    expect(addImageToCanvas).not.toHaveBeenCalled()
    expect(addFileToCanvas).not.toHaveBeenCalled()
    expect(addTextToCanvas).not.toHaveBeenCalled()
  })

  it('releases document-level external drop interception after unmount', async () => {
    const addTextToCanvas = vi.fn()
    const competingDocumentDropListener = vi.fn()
    const imageFile = new File(['png'], 'after-unmount.png', { type: 'image/png' })
    const { unmount } = render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    unmount()
    document.addEventListener('drop', competingDocumentDropListener)

    try {
      const event = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
      Object.defineProperty(event, 'dataTransfer', {
        configurable: true,
        value: {
          files: [imageFile],
          items: [],
          types: ['Files'],
          getData: vi.fn(() => '')
        }
      })
      Object.defineProperty(event, 'clientX', { configurable: true, value: 120 })
      Object.defineProperty(event, 'clientY', { configurable: true, value: 80 })

      document.dispatchEvent(event)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(competingDocumentDropListener).toHaveBeenCalledTimes(1)
      expect(event.defaultPrevented).toBe(false)
    } finally {
      document.removeEventListener('drop', competingDocumentDropListener)
    }
  })

  it('claims document-level external file drags even when the browser exposes only URI list types', async () => {
    const addTextToCanvas = vi.fn()

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const dragOverEvent = buildTypeOnlyFileDragEvent(['text/uri-list'])
    document.dispatchEvent(dragOverEvent)

    expect(dragOverEvent.defaultPrevented).toBe(true)
    expect(dragOverEvent.dataTransfer?.dropEffect).toBe('copy')
  })

  it('ignores internal drags when DataTransfer exposes no type list', async () => {
    const addTextToCanvas = vi.fn()

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const dragOverEvent = buildTypelessDragEvent()
    document.dispatchEvent(dragOverEvent)

    expect(dragOverEvent.defaultPrevented).toBe(false)
    expect(dragOverEvent.dataTransfer?.dropEffect).toBe('none')
  })

  it('does not claim external file drags over the agent workspace', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const agentDragOverListener = vi.fn()
    const agentDropListener = vi.fn()
    const imageFile = new File(['png'], 'agent-reference.png', { type: 'image/png' })
    const agentRoot = document.createElement('div')
    const agentThread = document.createElement('div')
    agentRoot.dataset.agentWorkspaceRoot = 'canvas-1'
    agentThread.textContent = 'agent thread'
    agentRoot.appendChild(agentThread)
    document.body.appendChild(agentRoot)

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    agentRoot.addEventListener('dragover', agentDragOverListener)
    agentRoot.addEventListener('drop', agentDropListener)

    try {
      const dragOverEvent = buildFileDragEvent('dragover', [imageFile])
      const dropEvent = buildFileDragEvent('drop', [imageFile])

      agentThread.dispatchEvent(dragOverEvent)
      agentThread.dispatchEvent(dropEvent)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(agentDragOverListener).toHaveBeenCalledTimes(1)
      expect(agentDropListener).toHaveBeenCalledTimes(1)
      expect(dragOverEvent.defaultPrevented).toBe(true)
      expect(dragOverEvent.dataTransfer?.dropEffect).toBe('copy')
      expect(dropEvent.defaultPrevented).toBe(false)
      expect(addImageToCanvas).not.toHaveBeenCalled()
    } finally {
      agentRoot.removeEventListener('dragover', agentDragOverListener)
      agentRoot.removeEventListener('drop', agentDropListener)
      agentRoot.remove()
    }
  })

  it('does not claim external file drops when pointer hit-testing is over the agent workspace', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const imageFile = new File(['png'], 'agent-reference.png', { type: 'image/png' })
    const agentRoot = document.createElement('div')
    const originalElementsFromPoint = document.elementsFromPoint
    agentRoot.dataset.agentWorkspaceRoot = 'canvas-1'
    document.body.appendChild(agentRoot)
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [agentRoot])
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    try {
      const dropEvent = buildFileDragEvent('drop', [imageFile])

      screen.getByTestId('canvas-paste-surface').dispatchEvent(dropEvent)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(dropEvent.defaultPrevented).toBe(false)
      expect(addImageToCanvas).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: originalElementsFromPoint
      })
      agentRoot.remove()
    }
  })

  it('takes no external file drag or drop while the ComfyUI view covers the canvas', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const addImagesToCanvas = vi.fn<TestAddImagesToCanvas>().mockResolvedValue(undefined)
    const imageFile = new File([buildPngHeader(64, 64, 6)], 'workflow.png', { type: 'image/png' })
    // The ComfyUI toolbar strip: outside the ComfyUI view, so it carries no drop-bypass marker.
    const toolbarStrip = document.createElement('div')
    toolbarStrip.dataset.workbenchToolbar = 'canvas'
    document.body.appendChild(toolbarStrip)

    render(
      <FileIntakeHarness
        addTextToCanvas={addTextToCanvas}
        addImageToCanvas={addImageToCanvas}
        addImagesToCanvas={addImagesToCanvas}
      />
    )
    setCanvasComfyViewActive(true)

    try {
      const dragOverEvent = buildFileDragEvent('dragover', [imageFile])
      const dropEvent = buildFileDragEvent('drop', [imageFile])
      toolbarStrip.dispatchEvent(dragOverEvent)
      toolbarStrip.dispatchEvent(dropEvent)
      await new Promise((resolve) => setTimeout(resolve, 200))

      expect(dragOverEvent.defaultPrevented).toBe(false)
      expect(dropEvent.defaultPrevented).toBe(false)
      expect(addImageToCanvas).not.toHaveBeenCalled()
      expect(addImagesToCanvas).not.toHaveBeenCalled()
    } finally {
      setCanvasComfyViewActive(false)
      toolbarStrip.remove()
    }
  })

  it('takes no internal drop on the canvas surface while the ComfyUI view covers it', async () => {
    vi.useFakeTimers()
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )
    setCanvasComfyViewActive(true)

    try {
      const dropEvent = buildAgentAttachmentDropEvent('/tmp/agent-reference.png', 320, 240)
      screen.getByTestId('canvas-paste-surface').dispatchEvent(dropEvent)
      await vi.advanceTimersByTimeAsync(200)

      expect(dropEvent.defaultPrevented).toBe(false)
      expect(addImageToCanvas).not.toHaveBeenCalled()
    } finally {
      setCanvasComfyViewActive(false)
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
    }
  })

  it('waits briefly after mouse-up before importing an agent attachment', async () => {
    vi.useFakeTimers()
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    try {
      const dropEvent = buildAgentAttachmentDropEvent('/tmp/agent-reference.png', 320, 240)
      screen.getByTestId('canvas-paste-surface').dispatchEvent(dropEvent)

      expect(dropEvent.defaultPrevented).toBe(true)
      expect(addImageToCanvas).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(119)
      expect(addImageToCanvas).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      await Promise.resolve()
      expect(addImageToCanvas).toHaveBeenCalledTimes(1)
      expect(addImageToCanvas).toHaveBeenCalledWith(
        'local-media:///tmp/agent-reference.png',
        expect.objectContaining({
          clientX: 320,
          clientY: 240,
          fileName: 'agent-reference.png'
        })
      )
    } finally {
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
    }
  })

  it('uses the matching QuickApp drag file as the stable canvas source', async () => {
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const sourceFile = new File(['generated-image'], 'generated.png', { type: 'image/png' })
    render(<FileIntakeHarness addTextToCanvas={vi.fn()} addImageToCanvas={addImageToCanvas} />)

    const quickAppPayload = JSON.stringify({
      objectUrl: 'blob:quickapp-result-owned-elsewhere',
      fileItem: { filename: sourceFile.name },
      sourceWidth: 1024,
      sourceHeight: 768
    })
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(dropEvent, 'clientX', { configurable: true, value: 320 })
    Object.defineProperty(dropEvent, 'clientY', { configurable: true, value: 240 })
    Object.defineProperty(dropEvent, 'dataTransfer', {
      configurable: true,
      value: {
        files: [sourceFile],
        items: [],
        getData: vi.fn((type: string) =>
          type === 'application/x-qapp-image' ? quickAppPayload : ''
        )
      }
    })
    screen.getByTestId('canvas-paste-surface').dispatchEvent(dropEvent)

    await waitFor(() => expect(addImageToCanvas).toHaveBeenCalledTimes(1))
    expect(addImageToCanvas.mock.calls[0]?.[0]).toBe('blob:quickapp-result-owned-elsewhere')
    expect(addImageToCanvas.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        sourceFile,
        fileName: sourceFile.name,
        sourceWidthHint: 1024,
        sourceHeightHint: 768
      })
    )
  })

  it('prefers the internal quick-app image payload over placeholder drop files', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const placeholderFile = new File([buildPngHeader(1, 1, 6)], 'placeholder.png', {
      type: 'image/png'
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    const quickAppPayload = JSON.stringify({
      objectUrl: 'blob:real-generated-image',
      fileItem: { filename: 'generated.png' },
      sourceWidth: 1024,
      sourceHeight: 768
    })
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(dropEvent, 'clientX', { configurable: true, value: 320 })
    Object.defineProperty(dropEvent, 'clientY', { configurable: true, value: 240 })
    Object.defineProperty(dropEvent, 'dataTransfer', {
      configurable: true,
      value: {
        files: [placeholderFile],
        items: [],
        getData: vi.fn((type: string) =>
          type === 'application/x-qapp-image' ? quickAppPayload : ''
        )
      }
    })
    screen.getByTestId('canvas-paste-surface').dispatchEvent(dropEvent)

    await waitFor(() => {
      expect(addImageToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(addImageToCanvas.mock.calls[0]?.[0]).toBe('blob:real-generated-image')
    expect(addImageToCanvas.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        clientX: 320,
        clientY: 240,
        fileName: 'generated.png',
        sourceWidthHint: 1024,
        sourceHeightHint: 768
      })
    )
    expect(addImageToCanvas.mock.calls[0]?.[1]).not.toEqual(
      expect.objectContaining({
        fileName: 'placeholder.png',
        sourceWidthHint: 1,
        sourceHeightHint: 1,
        sourceFile: placeholderFile
      })
    )
    expect(addTextToCanvas).not.toHaveBeenCalled()
  })

  it('imports dropped image files exposed only through DataTransfer items', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const imageFile = new File([buildPngHeader(640, 320, 6)], 'items-only.png', {
      type: 'image/png'
    })
    Object.defineProperty(imageFile, 'path', {
      configurable: true,
      value: 'C:\\assets\\items-only.png'
    })

    const getAsFile = vi.fn(() => (dropDataStoreOpen ? imageFile : null))
    let dropDataStoreOpen = true

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    const dropEvent = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent
    Object.defineProperty(dropEvent, 'clientX', { configurable: true, value: 320 })
    Object.defineProperty(dropEvent, 'clientY', { configurable: true, value: 240 })
    Object.defineProperty(dropEvent, 'dataTransfer', {
      configurable: true,
      value: {
        files: [],
        items: [
          {
            kind: 'file',
            type: 'image/png',
            getAsFile
          }
        ],
        getData: vi.fn(() => '')
      }
    })
    screen.getByTestId('canvas-paste-surface').dispatchEvent(dropEvent)
    dropDataStoreOpen = false

    await waitFor(() => {
      expect(addImageToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(getAsFile).toHaveBeenCalledTimes(1)

    expect(addImageToCanvas.mock.calls[0]?.[0]).toBe('local-media:///C:/assets/items-only.png')
    expect(addImageToCanvas.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        clientX: 320,
        clientY: 240,
        fileName: 'items-only.png',
        sizeBytes: imageFile.size,
        sourceWidthHint: 640,
        sourceHeightHint: 320
      })
    )
    expect(addTextToCanvas).not.toHaveBeenCalled()
  })

  it('uses local-media URLs for Electron local image batches instead of reading every file as data URLs', async () => {
    const addTextToCanvas = vi.fn()
    const addImagesToCanvas = vi.fn<TestAddImagesToCanvas>().mockResolvedValue(undefined)
    const firstImage = new File(['png'], 'first.png', { type: 'image/png' })
    const secondImage = new File(['png'], 'second.png', { type: 'image/png' })
    Object.defineProperty(firstImage, 'path', {
      configurable: true,
      value: 'C:\\assets\\first.png'
    })
    Object.defineProperty(secondImage, 'path', {
      configurable: true,
      value: 'C:\\assets\\second.png'
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImagesToCanvas={addImagesToCanvas} />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: [firstImage, secondImage],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImagesToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(addImagesToCanvas.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        src: 'local-media:///C:/assets/first.png',
        fileName: 'first.png',
        sizeBytes: firstImage.size,
        sourceIdentity: expect.objectContaining({ kind: 'session-blob' })
      }),
      expect.objectContaining({
        src: 'local-media:///C:/assets/second.png',
        fileName: 'second.png',
        sizeBytes: secondImage.size,
        sourceIdentity: expect.objectContaining({ kind: 'session-blob' })
      })
    ])
  })

  it('reports progress while preparing large local image batches', async () => {
    const addTextToCanvas = vi.fn()
    const addImagesToCanvas = vi.fn<TestAddImagesToCanvas>().mockResolvedValue(undefined)
    const onImageBatchImportProgress = vi.fn<TestImageBatchImportProgress>()
    const imageFiles = Array.from({ length: 50 }, (_, index) => {
      const file = new File(['png'], `batch-${index + 1}.png`, { type: 'image/png' })
      Object.defineProperty(file, 'path', {
        configurable: true,
        value: `C:\\assets\\batch-${index + 1}.png`
      })
      return file
    })

    render(
      <FileIntakeHarness
        addTextToCanvas={addTextToCanvas}
        addImagesToCanvas={addImagesToCanvas}
        onImageBatchImportProgress={onImageBatchImportProgress}
      />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: imageFiles,
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImagesToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(onImageBatchImportProgress).toHaveBeenCalledWith({
      phase: 'preparing',
      total: imageFiles.length,
      processed: 0,
      imported: 0,
      failed: 0
    })
    expect(onImageBatchImportProgress).toHaveBeenCalledWith({
      phase: 'preparing',
      total: imageFiles.length,
      processed: 48,
      imported: 0,
      failed: 0
    })
    expect(onImageBatchImportProgress).toHaveBeenCalledWith({
      phase: 'preparing',
      total: imageFiles.length,
      processed: imageFiles.length,
      imported: 0,
      failed: 0
    })
  })

  it('passes PNG header dimensions to the canvas image intake without decoding the file', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const imageFile = new File([buildPngHeader(19717, 12079, 6)], 'huge.png', {
      type: 'image/png'
    })
    Object.defineProperty(imageFile, 'path', {
      configurable: true,
      value: 'C:\\assets\\huge.png'
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: [imageFile],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImageToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(addImageToCanvas.mock.calls[0]?.[0]).toBe('local-media:///C:/assets/huge.png')
    expect(addImageToCanvas.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        fileName: 'huge.png',
        sizeBytes: imageFile.size,
        hasAlpha: true,
        sourceWidthHint: 19717,
        sourceHeightHint: 12079
      })
    )
  })

  it('adds local source identity metadata when the thumbnail service resolves file metadata', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const imageFile = new File([buildPngHeader(640, 320, 6)], 'identity.png', {
      type: 'image/png'
    })
    Object.defineProperty(imageFile, 'path', {
      configurable: true,
      value: 'C:\\assets\\identity.png'
    })
    const lastModifiedMs = 1712345678000

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        svcHyper: window.api.svcHyper,
        svcCanvasThumbnail: {
          getSourceFileMetadata: vi.fn(async () => ({
            exists: true,
            canonicalPath: 'C:\\assets\\identity.png',
            sizeBytes: imageFile.size,
            lastModifiedMs
          }))
        }
      }
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: [imageFile],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImageToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(addImageToCanvas.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        sourceIdentity: buildCanvasImageSourceIdentity({
          canonicalPath: 'C:\\assets\\identity.png',
          sizeBytes: imageFile.size,
          lastModifiedMs
        })
      })
    )
  })

  it('grants a dropped file to main before it asks main for the file identity', async () => {
    // Main tells a source identity only for a file the user granted (SEC-3): the drop's grant
    // (through the source URL) has to come first, or every dropped file would lose its
    // persistent thumbnail-cache identity.
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const imageFile = new File([buildPngHeader(64, 32, 6)], 'granted.png', { type: 'image/png' })
    Object.defineProperty(imageFile, 'path', {
      configurable: true,
      value: 'C:\\assets\\granted.png'
    })
    const steps: string[] = []
    const granted = new Set<string>()
    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: {
        getPathForFile: (file: File) => (file as File & { path?: string }).path ?? '',
        authorizeLocalMediaFile: async (file: File) => {
          const filePath = (file as File & { path?: string }).path ?? ''
          steps.push('grant')
          granted.add(filePath)
          return filePath
        },
        resolveAuthorizedLocalMediaPath: async (filePath: string) => filePath
      }
    })
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        svcHyper: window.api.svcHyper,
        svcCanvasThumbnail: {
          // As main answers: a file without a grant does not exist for the page.
          getSourceFileMetadata: vi.fn(async ({ fullPath }: { fullPath: string }) => {
            steps.push('metadata')
            return granted.has(fullPath)
              ? {
                  exists: true,
                  canonicalPath: fullPath,
                  sizeBytes: imageFile.size,
                  lastModifiedMs: 1
                }
              : { exists: false, canonicalPath: fullPath, sizeBytes: 0, lastModifiedMs: 0 }
          })
        }
      }
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: [imageFile],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImageToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(steps).toEqual(['grant', 'metadata'])
    expect(addImageToCanvas.mock.calls[0]?.[0]).toBe('local-media:///C:/assets/granted.png')
    expect(addImageToCanvas.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        sourceIdentity: expect.objectContaining({
          kind: 'local-file',
          canonicalPath: 'c:/assets/granted.png'
        })
      })
    )
  })

  it('decodes non-PNG local image metadata without retaining the original source file', async () => {
    const addTextToCanvas = vi.fn()
    const addImageToCanvas = vi.fn<TestAddImageToCanvas>().mockResolvedValue(undefined)
    const bitmapClose = vi.fn()
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      value: vi.fn(async () => ({
        width: 3136,
        height: 2624,
        close: bitmapClose
      }))
    })
    const imageFile = new File(['jpeg-bytes'], 'wide.jpg', {
      type: 'image/jpeg'
    })
    Object.defineProperty(imageFile, 'path', {
      configurable: true,
      value: 'C:\\assets\\wide.jpg'
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImageToCanvas={addImageToCanvas} />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: [imageFile],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImageToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(addImageToCanvas.mock.calls[0]?.[0]).toBe('local-media:///C:/assets/wide.jpg')
    expect(addImageToCanvas.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        fileName: 'wide.jpg',
        sizeBytes: imageFile.size,
        sourceWidthHint: 3136,
        sourceHeightHint: 2624
      })
    )
    expect(globalThis.createImageBitmap).toHaveBeenCalledWith(imageFile)
    expect(bitmapClose).toHaveBeenCalledTimes(1)
  })

  it('uses the Electron file bridge when File.path is unavailable', async () => {
    const addTextToCanvas = vi.fn()
    const addImagesToCanvas = vi.fn<TestAddImagesToCanvas>().mockResolvedValue(undefined)
    const firstImage = new File(['png'], 'first.png', { type: 'image/png' })
    const secondImage = new File(['png'], 'second.png', { type: 'image/png' })
    const getPathForFile = vi.fn((file: File) =>
      file.name === 'first.png' ? 'C:\\bridge\\first.png' : 'C:\\bridge\\second.png'
    )

    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: {
        getPathForFile,
        authorizeLocalMediaFile: async (file: File) => getPathForFile(file),
        resolveAuthorizedLocalMediaPath: async (filePath: string) => filePath
      }
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImagesToCanvas={addImagesToCanvas} />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: [firstImage, secondImage],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImagesToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(getPathForFile).toHaveBeenCalledTimes(2)
    expect(addImagesToCanvas.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        src: 'local-media:///C:/bridge/first.png',
        fileName: 'first.png',
        sizeBytes: firstImage.size,
        sourceIdentity: expect.objectContaining({ kind: 'session-blob' })
      }),
      expect.objectContaining({
        src: 'local-media:///C:/bridge/second.png',
        fileName: 'second.png',
        sizeBytes: secondImage.size,
        sourceIdentity: expect.objectContaining({ kind: 'session-blob' })
      })
    ])
  })

  it('falls back to blob URLs for image batches without a local filesystem path', async () => {
    const addTextToCanvas = vi.fn()
    const addImagesToCanvas = vi.fn<TestAddImagesToCanvas>().mockResolvedValue(undefined)
    const firstImage = new File(['png'], 'first.png', { type: 'image/png' })
    const secondImage = new File(['png'], 'second.png', { type: 'image/png' })
    const createObjectURL = vi.fn((file: Blob) => `blob:${(file as File).name}`)
    const readAsDataURL = vi.spyOn(FileReader.prototype, 'readAsDataURL')

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURL
    })

    render(
      <FileIntakeHarness addTextToCanvas={addTextToCanvas} addImagesToCanvas={addImagesToCanvas} />
    )

    fireEvent.drop(screen.getByTestId('canvas-paste-surface'), {
      dataTransfer: {
        files: [firstImage, secondImage],
        items: [],
        getData: vi.fn(() => '')
      }
    })

    await waitFor(() => {
      expect(addImagesToCanvas).toHaveBeenCalledTimes(1)
    })

    expect(createObjectURL).toHaveBeenCalledTimes(2)
    expect(readAsDataURL).not.toHaveBeenCalled()
    expect(addImagesToCanvas.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        src: 'blob:first.png',
        fileName: 'first.png',
        sizeBytes: firstImage.size,
        sourceFile: firstImage,
        sourceIdentity: expect.objectContaining({ kind: 'session-blob' })
      }),
      expect.objectContaining({
        src: 'blob:second.png',
        fileName: 'second.png',
        sizeBytes: secondImage.size,
        sourceFile: secondImage,
        sourceIdentity: expect.objectContaining({ kind: 'session-blob' })
      })
    ])
  })

  it('falls back to navigator clipboard text and keeps tabular data as text', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    clipboard.read.mockRejectedValue(new Error('blocked'))
    clipboard.readText.mockResolvedValue('Name\tScore\nAlice\t95')

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    fireEvent.keyDown(window, { key: 'v', code: 'KeyV', ctrlKey: true })

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Name\tScore\nAlice\t95')
    })
  })

  it('falls back to the native clipboard API when web clipboard access is unavailable', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    const nativeClipboard = window.api.svcHyper as unknown as NativeClipboardMock
    clipboard.read.mockRejectedValue(new Error('blocked'))
    clipboard.readText.mockRejectedValue(new Error('blocked'))
    nativeClipboard.readClipboardText.mockResolvedValue({ text: 'Native clipboard payload' })

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} initialCanvasActive={false} />)

    fireEvent.keyDown(window, { key: 'v', code: 'KeyV', ctrlKey: true })

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Native clipboard payload')
    })
  })

  it('falls back to native clipboard HTML as plain canvas text', async () => {
    const addTextToCanvas = vi.fn()
    const clipboard = window.navigator.clipboard as unknown as ClipboardMock
    const nativeClipboard = window.api.svcHyper as unknown as NativeClipboardMock
    clipboard.read.mockRejectedValue(new Error('blocked'))
    clipboard.readText.mockRejectedValue(new Error('blocked'))
    nativeClipboard.readClipboardHtml.mockResolvedValue({
      html: '<table><tr><td>Name</td><td>Score</td></tr><tr><td>Alice</td><td>95</td></tr></table>'
    })
    nativeClipboard.readClipboardText.mockResolvedValue({ text: '' })

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} initialCanvasActive={false} />)

    fireEvent.keyDown(window, { key: 'v', code: 'KeyV', ctrlKey: true })

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Name\tScore\nAlice\t95')
    })
  })

  it('accepts a native paste event routed through the hidden canvas paste proxy', async () => {
    const addTextToCanvas = vi.fn()

    render(<FileIntakeHarness addTextToCanvas={addTextToCanvas} />)

    const pasteProxy = document.querySelector(
      '[data-canvas-paste-proxy="true"]'
    ) as HTMLTextAreaElement | null

    expect(pasteProxy).toBeTruthy()
    pasteProxy?.focus()
    pasteProxy?.dispatchEvent(
      buildClipboardPasteEvent({
        text: 'Proxy paste payload'
      })
    )

    await waitFor(() => {
      expect(addTextToCanvas).toHaveBeenCalledWith('Proxy paste payload')
    })
  })

  describe('file resolver to asset intake ownership', () => {
    const routes = [
      { route: 'drop', count: 1 },
      { route: 'drop', count: 2 },
      { route: 'clipboard-files', count: 1 },
      { route: 'clipboard-files', count: 2 },
      { route: 'clipboard-items', count: 1 },
      { route: 'clipboard-items', count: 2 },
      { route: 'clipboard-fallback', count: 1 },
      { route: 'clipboard-fallback', count: 2 },
      { route: 'navigator', count: 1 },
      { route: 'navigator', count: 2 },
      { route: 'native', count: 1 }
    ]

    function pasteImages(route: string, files: File[]) {
      const canvas = screen.getByTestId('canvas-paste-surface')
      if (route === 'drop') {
        fireEvent(canvas, buildFileDragEvent('drop', files))
        return
      }
      const event = buildClipboardPasteEvent({ includeItems: false })
      if (route === 'clipboard-files') {
        fireEvent(canvas, buildClipboardPasteEvent({ files, includeItems: false }))
        return
      }
      if (route === 'clipboard-items' || route === 'clipboard-fallback') {
        Object.defineProperty(event, 'clipboardData', {
          value: {
            files: [],
            items: files.map((file) => ({
              type: file.type,
              // Exercise the image fallback when the initial file probe is unavailable.
              getAsFile:
                route === 'clipboard-fallback'
                  ? vi.fn().mockReturnValueOnce(null).mockReturnValue(file)
                  : () => file
            })),
            getData: () => ''
          }
        })
      } else if (route === 'navigator') {
        const clipboard = window.navigator.clipboard as unknown as ClipboardMock
        clipboard.read.mockResolvedValue(
          files.map((file) => ({
            types: [file.type],
            getType: vi.fn().mockResolvedValue(file)
          }))
        )
      } else {
        const nativeClipboard = window.api.svcHyper as unknown as NativeClipboardMock
        nativeClipboard.readClipboardImage.mockResolvedValue({
          success: true,
          data: [112, 110, 103],
          mimeType: 'image/png'
        })
      }
      fireEvent(canvas, event)
    }

    it.each(routes.flatMap((entry) => [false, true].map((managed) => ({ ...entry, managed }))))(
      'transfers $count $route URL(s) at capacity (managed=$managed)',
      async ({ count, route, managed }) => {
        canvasImageObjectUrlRegistry.setMaxCount(count)
        let id = 0
        const create = vi
          .spyOn(URL, 'createObjectURL')
          .mockImplementation(() => `blob:file-intake-${++id}`)
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        const importDataUrl = vi.fn(async () => ({
          localMediaUrl: 'local-media:///managed/image.png',
          reference: { relativePath: 'image.png' }
        }))
        Object.defineProperty(window, 'api', {
          configurable: true,
          value: { ...window.api, ...(managed ? { svcManagedMedia: { importDataUrl } } : {}) }
        })
        vi.spyOn(window, 'Image').mockImplementation(function () {
          const image = document.createElement('img')
          Object.defineProperties(image, {
            naturalWidth: { value: 32 },
            naturalHeight: { value: 24 },
            src: { set: () => queueMicrotask(() => image.onload?.(new Event('load'))) }
          })
          return image
        })
        const setItemsWithHistory = vi.fn()
        const hook = renderHook(() =>
          useCanvasAssetIntake({
            nextZIndexRef: { current: 1 },
            setItemsWithHistory,
            setGroups: vi.fn(),
            setGroupBranches: vi.fn(),
            setSelectedIds: vi.fn(),
            setTool: vi.fn(),
            notifyError: vi.fn(),
            notifyWarning: vi.fn(),
            notifySuccess: vi.fn()
          })
        )
        const addImage = vi.fn(hook.result.current.addImageToCanvas)
        const addImages = vi.fn(hook.result.current.addImagesToCanvas)
        const files = Array.from(
          { length: count },
          (_, index) => new File(['png'], `image-${index}.png`, { type: 'image/png' })
        )
        const view = render(
          <FileIntakeHarness
            addTextToCanvas={vi.fn()}
            addImageToCanvas={addImage}
            addImagesToCanvas={addImages}
          />
        )
        pasteImages(route, files)
        await waitFor(() => expect(setItemsWithHistory).toHaveBeenCalled())
        const intakeResult = count === 1 ? addImage.mock.results[0] : addImages.mock.results[0]
        await intakeResult.value
        if (count === 1)
          expect(addImage.mock.calls[0][1]).toMatchObject({ canvasOwnedObjectUrl: true })
        else
          expect(addImages.mock.calls[0][0]).toEqual(
            expect.arrayContaining([expect.objectContaining({ sourceUrlOwned: true })])
          )
        expect(create).toHaveBeenCalledTimes(count)
        expect(importDataUrl).toHaveBeenCalledTimes(managed ? count : 0)
        expect(revoke).toHaveBeenCalledTimes(managed ? count : 0)
        const committed = setItemsWithHistory.mock.calls[0][0]([])
        expect(committed).toHaveLength(count)
        committed.forEach((item: { sourceUrlOwned?: boolean }) => {
          if (managed) expect(item).not.toHaveProperty('sourceUrlOwned')
          else expect(item).toMatchObject({ sourceUrlOwned: true })
        })
        view.unmount()
        expect(revoke).toHaveBeenCalledTimes(managed ? count : 0)
        expect(canvasImageObjectUrlRegistry.getMetrics().activeCount).toBe(managed ? 0 : count)
        hook.unmount()
        expect(revoke).toHaveBeenCalledTimes(count)
        expect(canvasImageObjectUrlRegistry.getMetrics().activeCount).toBe(0)
      }
    )

    it.each([
      { route: 'navigator', count: 1 },
      { route: 'navigator', count: 2 },
      { route: 'native', count: 1 }
    ])(
      'retains pending $route resolver claims when intake rejects ($count URLs)',
      async ({ route, count }) => {
        canvasImageObjectUrlRegistry.setMaxCount(count)
        let id = 0
        vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:rejected-${++id}`)
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
        const addImage = vi
          .fn<TestAddImageToCanvas>()
          .mockRejectedValue(new Error('transfer failed'))
        const addImages = vi
          .fn<TestAddImagesToCanvas>()
          .mockRejectedValue(new Error('transfer failed'))
        const view = render(
          <FileIntakeHarness
            addTextToCanvas={vi.fn()}
            addImageToCanvas={addImage}
            addImagesToCanvas={addImages}
          />
        )
        pasteImages(
          route,
          Array.from(
            { length: count },
            (_, index) => new File(['png'], `image-${index}.png`, { type: 'image/png' })
          )
        )
        await waitFor(() => expect(count === 1 ? addImage : addImages).toHaveBeenCalledTimes(1))
        expect(revoke).not.toHaveBeenCalled()
        expect(canvasImageObjectUrlRegistry.getMetrics().activeCount).toBe(count)
        view.unmount()
        expect(revoke).toHaveBeenCalledTimes(count)
        expect(canvasImageObjectUrlRegistry.getMetrics().activeCount).toBe(0)
      }
    )
  })
})
