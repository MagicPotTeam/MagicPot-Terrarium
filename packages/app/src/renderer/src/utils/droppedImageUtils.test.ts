import '@renderer/testUtils/globalLocale'
import i18next from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const getViewMock = vi.fn()
const readImageFromPathMock = vi.fn()
const readFileFromPathMock = vi.fn()
const { loadImageFromSrcMock } = vi.hoisted(() => ({
  loadImageFromSrcMock: vi.fn()
}))
const originalGetContext = HTMLCanvasElement.prototype.getContext
const originalToDataURL = HTMLCanvasElement.prototype.toDataURL
const originalElectronFile = window.electronFile
const originalFileReader = FileReader

vi.mock('./windowUtils', () => ({
  api: () => ({
    svcComfy: {
      getView: getViewMock
    },
    svcFs: {
      readImageFromPath: readImageFromPathMock,
      readFileFromPath: readFileFromPathMock
    }
  })
}))

vi.mock('@renderer/pages/ProjectCanvasPage/canvasAssetIntakeHelpers', () => ({
  loadImageFromSrc: loadImageFromSrcMock
}))

import {
  AGENT_IMAGE_DRAG_MIME,
  getDroppedAttachmentFile,
  getDroppedTextContent,
  getDroppedImageDropError,
  getDroppedImageFile,
  getQuickAppWorkflowImportError,
  getUnsupportedInternalFileDropMessage,
  hasInternalCanvasImageCropSourceAttachment,
  INTERNAL_IMAGE_DRAG_PREFIX,
  isImageOnlyInternalDragPayload,
  materializeInternalImageDragAttachment,
  parseInternalImageDragPayload,
  QAPP_IMAGE_DRAG_MIME,
  UNSUPPORTED_INTERNAL_FILE_DROP_MESSAGE
} from './droppedImageUtils'
import { setAgentAttachmentDragPayload } from '@renderer/pages/ChatPage/chatDragData'

const createDataTransfer = (data: Record<string, string>, files: File[] = []) =>
  ({
    files,
    getData: (key: string) => data[key] || ''
  }) as unknown as DataTransfer

describe('droppedImageUtils', () => {
  beforeEach(() => {
    getViewMock.mockReset()
    readImageFromPathMock.mockReset()
    readFileFromPathMock.mockReset()
    loadImageFromSrcMock.mockReset()
    HTMLCanvasElement.prototype.getContext = originalGetContext
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL
    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: {
        authorizeLocalMediaFile: vi.fn(async () => ''),
        resolveAuthorizedLocalMediaPath: vi.fn(async (filePath: string) => filePath)
      }
    })
    vi.unstubAllGlobals()
    vi.stubGlobal(
      'FileReader',
      class MockFileReader {
        result: string | ArrayBuffer | null = null
        error: DOMException | null = null
        onload: (() => void) | null = null
        onerror: (() => void) | null = null

        readAsDataURL(blob: Blob) {
          const bufferPromise =
            typeof blob.arrayBuffer === 'function'
              ? blob.arrayBuffer()
              : new Promise<ArrayBuffer>((resolve, reject) => {
                  const reader = new originalFileReader()
                  reader.onload = () => resolve(reader.result as ArrayBuffer)
                  reader.onerror = () => reject(reader.error)
                  reader.readAsArrayBuffer(blob)
                })
          void bufferPromise.then((buffer) => {
            const bytes = new Uint8Array(buffer)
            let binary = ''
            for (const byte of bytes) binary += String.fromCharCode(byte)
            const base64 = btoa(binary)
            this.result = `data:${blob.type || 'application/octet-stream'};base64,${base64}`
            this.onload?.()
          })
        }
      }
    )
  })

  it('parses internal payloads from the quick app mime type', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:demo',
          promptId: 'prompt-1'
        })
      })
    )

    expect(payload).toEqual({
      objectUrl: 'blob:demo',
      promptId: 'prompt-1',
      fileItem: undefined,
      sourceCanvasId: undefined,
      itemTypes: undefined,
      attachments: undefined,
      ocrResult: undefined,
      previewImageUrl: undefined,
      textContent: undefined,
      sourceWidth: undefined,
      sourceHeight: undefined
    })
  })

  it('parses internal payloads from the canvas text fallback', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        'text/plain': `${INTERNAL_IMAGE_DRAG_PREFIX}${JSON.stringify({
          objectUrl: 'blob:canvas',
          promptId: 'prompt-2'
        })}`
      })
    )

    expect(payload).toEqual({
      objectUrl: 'blob:canvas',
      promptId: 'prompt-2',
      fileItem: undefined,
      sourceCanvasId: undefined,
      itemTypes: undefined,
      attachments: undefined,
      ocrResult: undefined,
      previewImageUrl: undefined,
      textContent: undefined,
      sourceWidth: undefined,
      sourceHeight: undefined
    })
  })

  it('preserves internal drag item types when provided', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:canvas-file',
          itemTypes: ['file', 'image', 'unknown']
        })
      })
    )

    expect(payload).toEqual({
      objectUrl: 'blob:canvas-file',
      promptId: undefined,
      fileItem: undefined,
      sourceCanvasId: undefined,
      itemTypes: ['file', 'image'],
      attachments: undefined,
      ocrResult: undefined,
      previewImageUrl: undefined,
      textContent: undefined,
      sourceWidth: undefined,
      sourceHeight: undefined
    })
  })

  it('parses internal drag attachments and preview images when provided', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:canvas-selection',
          previewImageUrl: 'data:image/png;base64,preview',
          attachments: [
            {
              type: 'file',
              url: 'local-media:///C:/demo/spec.md',
              fileName: 'spec.md',
              mimeType: 'text/markdown',
              sizeBytes: 42
            }
          ]
        })
      })
    )

    expect(payload).toEqual({
      objectUrl: 'blob:canvas-selection',
      promptId: undefined,
      fileItem: undefined,
      sourceCanvasId: undefined,
      itemTypes: undefined,
      attachments: [
        {
          type: 'file',
          url: 'local-media:///C:/demo/spec.md',
          fileName: 'spec.md',
          mimeType: 'text/markdown',
          sizeBytes: 42,
          reportBundleId: undefined,
          reportBundleRole: undefined,
          reportBundleRefName: undefined,
          reportBundleManifestUrl: undefined,
          reportBundleLabel: undefined
        }
      ],
      ocrResult: undefined,
      previewImageUrl: 'data:image/png;base64,preview',
      textContent: undefined,
      sourceWidth: undefined,
      sourceHeight: undefined
    })
  })

  it('parses attachment-level OCR metadata from internal drag attachments', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['file'],
          attachments: [
            {
              type: 'file',
              url: 'local-media:///C:/demo/result.csv',
              fileName: 'result.csv',
              mimeType: 'text/csv',
              ocrResult: {
                kind: 'table',
                text: 'Beta'
              }
            }
          ]
        })
      })
    )

    expect(payload?.attachments).toEqual([
      {
        type: 'file',
        url: 'local-media:///C:/demo/result.csv',
        fileName: 'result.csv',
        mimeType: 'text/csv',
        sizeBytes: undefined,
        ocrResult: {
          kind: 'table',
          text: 'Beta'
        },
        reportBundleId: undefined,
        reportBundleRole: undefined,
        reportBundleRefName: undefined,
        reportBundleManifestUrl: undefined,
        reportBundleLabel: undefined
      }
    ])
  })

  it('preserves report bundle metadata from internal drag attachments', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['file'],
          attachments: [
            {
              type: 'file',
              url: 'local-media:///C:/demo/report.md',
              fileName: 'report.md',
              mimeType: 'text/markdown',
              reportBundleId: 'bundle-1',
              reportBundleRole: 'primary-report',
              reportBundleRefName: 'report.md',
              reportBundleManifestUrl: 'local-media:///C:/demo/manifest.json',
              reportBundleLabel: 'Canvas Check'
            }
          ]
        })
      })
    )

    expect(payload?.attachments).toEqual([
      {
        type: 'file',
        url: 'local-media:///C:/demo/report.md',
        fileName: 'report.md',
        mimeType: 'text/markdown',
        sizeBytes: undefined,
        ocrResult: undefined,
        reportBundleId: 'bundle-1',
        reportBundleRole: 'primary-report',
        reportBundleRefName: 'report.md',
        reportBundleManifestUrl: 'local-media:///C:/demo/manifest.json',
        reportBundleLabel: 'Canvas Check'
      }
    ])
  })

  it('keeps the MAIN binding of a report dragged from a bubble only for a drop in this window', () => {
    const binding = `rb1.${'D'.repeat(43)}`
    const report = {
      type: 'file' as const,
      url: 'local-media:///C:/demo/report.md',
      fileName: 'report.md',
      mimeType: 'text/markdown',
      reportBundleId: 'bundle-1',
      reportBundleRole: 'primary-report' as const,
      reportBundleRefName: 'report.md',
      reportBundleManifestUrl: 'local-media:///C:/demo/manifest.json',
      reportBundleLabel: 'Canvas Check',
      reportBundleBinding: binding
    }
    const { reportBundleBinding: _binding, ...unbound } = report
    const data: Record<string, string> = {}
    setAgentAttachmentDragPayload(
      { setData: (type: string, value: string) => void (data[type] = value), effectAllowed: 'all' },
      report
    )
    // The binding itself is in no drag format.
    for (const value of Object.values(data)) expect(value).not.toContain(binding)
    // A drop in this window (the app-private payload) swaps the in-memory token back.
    expect(parseInternalImageDragPayload(createDataTransfer(data))?.attachments?.[0]).toEqual({
      ...report,
      sizeBytes: undefined,
      ocrResult: undefined
    })
    // text/plain alone (another app, a text field) is unbound.
    expect(
      parseInternalImageDragPayload(createDataTransfer({ 'text/plain': data['text/plain'] }))
        ?.attachments?.[0]
    ).toEqual({ ...unbound, sizeBytes: undefined, ocrResult: undefined })
    // A token from text/plain, an unknown token or one for another file brings nothing in.
    const token = JSON.parse(data[QAPP_IMAGE_DRAG_MIME]).attachments[0].reportBundleDragToken
    expect(token).toEqual(expect.stringMatching(/^rbd\./))
    const forgedText = `${INTERNAL_IMAGE_DRAG_PREFIX}${JSON.stringify({
      itemTypes: ['file'],
      attachments: [{ ...unbound, reportBundleDragToken: token }]
    })}`
    for (const transfer of [
      createDataTransfer({ 'text/plain': forgedText }),
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['file'],
          attachments: [{ ...unbound, reportBundleDragToken: 'rbd.unknown' }]
        })
      }),
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['file'],
          attachments: [
            { ...unbound, url: 'local-media:///C:/demo/other.md', reportBundleDragToken: token }
          ]
        })
      })
    ]) {
      expect(parseInternalImageDragPayload(transfer)?.attachments?.[0]).not.toHaveProperty(
        'reportBundleBinding'
      )
    }
  })

  it('never accepts a binding carried inside drag data from outside the window', () => {
    const binding = `rb1.${'E'.repeat(43)}`
    const forged = {
      type: 'file',
      url: 'local-media:///C:/demo/report.md',
      fileName: 'report.md',
      reportBundleId: 'bundle-1',
      reportBundleRole: 'primary-report',
      reportBundleBinding: binding
    }
    const json = JSON.stringify({ itemTypes: ['file'], attachments: [forged] })
    for (const transfer of [
      createDataTransfer({ [QAPP_IMAGE_DRAG_MIME]: json }),
      createDataTransfer({ 'text/plain': `${INTERNAL_IMAGE_DRAG_PREFIX}${json}` })
    ]) {
      const attachment = parseInternalImageDragPayload(transfer)?.attachments?.[0]
      expect(attachment).toMatchObject({ reportBundleRole: 'primary-report' })
      expect(attachment).not.toHaveProperty('reportBundleBinding')
    }
  })

  it('parses OCR result metadata from internal drag payloads when provided', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['file'],
          ocrResult: {
            kind: 'table',
            sourceImageUrl: 'file:///C:/demo/source.png',
            boxes: [{ id: 'box-1', x: 0.1, y: 0.2, width: 0.3, height: 0.4 }],
            sheets: [
              {
                id: 'sheet-1',
                name: 'Sheet 1',
                rows: 1,
                cols: 1,
                cells: [{ id: 'cell-1', row: 0, col: 0, text: 'Alpha', bboxIds: ['box-1'] }]
              }
            ]
          }
        })
      })
    )

    expect(payload).toEqual({
      objectUrl: undefined,
      promptId: undefined,
      fileItem: undefined,
      sourceCanvasId: undefined,
      itemTypes: ['file'],
      attachments: undefined,
      ocrResult: {
        kind: 'table',
        sourceImageUrl: 'file:///C:/demo/source.png',
        boxes: [{ id: 'box-1', x: 0.1, y: 0.2, width: 0.3, height: 0.4 }],
        sheets: [
          {
            id: 'sheet-1',
            name: 'Sheet 1',
            rows: 1,
            cols: 1,
            cells: [{ id: 'cell-1', row: 0, col: 0, text: 'Alpha', bboxIds: ['box-1'] }]
          }
        ]
      },
      previewImageUrl: undefined,
      textContent: undefined,
      sourceWidth: undefined,
      sourceHeight: undefined
    })
  })

  it('preserves source dimensions when drag payload includes them', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:original-sized',
          sourceWidth: 2048,
          sourceHeight: 1152
        })
      })
    )

    expect(payload).toEqual({
      objectUrl: 'blob:original-sized',
      promptId: undefined,
      fileItem: undefined,
      sourceCanvasId: undefined,
      itemTypes: undefined,
      attachments: undefined,
      ocrResult: undefined,
      previewImageUrl: undefined,
      textContent: undefined,
      sourceWidth: 2048,
      sourceHeight: 1152
    })
  })

  it('preserves the source canvas id when internal drags originate from a canvas', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:canvas-image',
          sourceCanvasId: 'canvas-1'
        })
      })
    )

    expect(payload).toEqual({
      objectUrl: 'blob:canvas-image',
      promptId: undefined,
      fileItem: undefined,
      sourceCanvasId: 'canvas-1',
      itemTypes: undefined,
      attachments: undefined,
      ocrResult: undefined,
      previewImageUrl: undefined,
      textContent: undefined,
      sourceWidth: undefined,
      sourceHeight: undefined
    })
  })

  it('extracts dropped text from internal quick app payloads when available', () => {
    expect(
      getDroppedTextContent(
        createDataTransfer({
          [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
            objectUrl: 'blob:text-card',
            itemTypes: ['text'],
            textContent: 'Dragged prompt text'
          })
        })
      )
    ).toBe('Dragged prompt text')
  })

  it('does not expose internal image payload text as composer drop text', () => {
    expect(
      getDroppedTextContent(
        createDataTransfer({
          [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
            itemTypes: ['image'],
            textContent: 'caption context',
            attachments: [
              {
                type: 'image',
                url: 'local-media:///C:/MagicPot/source.jpg',
                fileName: 'source.png',
                mimeType: 'image/png',
                metadata: {
                  magicpotCanvasCropSource: {
                    url: 'local-media:///C:/MagicPot/source.jpg',
                    fileName: 'source.png',
                    sourceWidth: 100,
                    sourceHeight: 80,
                    crop: { x: 10, y: 20, width: 30, height: 40 }
                  }
                }
              }
            ]
          }),
          'text/plain': 'caption context'
        })
      )
    ).toBeNull()
  })

  it('detects internal canvas crop metadata so callers can avoid full-image fallbacks', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'local-media:///C:/MagicPot/source.jpg',
          itemTypes: ['image'],
          attachments: [
            {
              type: 'image',
              url: 'local-media:///C:/MagicPot/source.jpg',
              fileName: 'source.png',
              mimeType: 'image/png',
              metadata: {
                magicpotCanvasCropSource: {
                  url: 'local-media:///C:/MagicPot/source.jpg',
                  fileName: 'source.png',
                  sourceWidth: 100,
                  sourceHeight: 80,
                  crop: { x: 10, y: 20, width: 30, height: 40 }
                }
              }
            }
          ]
        })
      })
    )

    expect(payload).toBeTruthy()
    expect(payload && hasInternalCanvasImageCropSourceAttachment(payload)).toBe(true)
  })

  it('parses hidden text content for internal drag payloads without exposing it as dropped text', () => {
    const payload = parseInternalImageDragPayload(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:hidden-context',
          hiddenTextContent: 'Canvas asset manifest:\n- type=image; order=1'
        })
      })
    )

    expect(payload).toEqual({
      objectUrl: 'blob:hidden-context',
      promptId: undefined,
      fileItem: undefined,
      sourceCanvasId: undefined,
      itemTypes: undefined,
      attachments: undefined,
      ocrResult: undefined,
      previewImageUrl: undefined,
      textContent: undefined,
      hiddenTextContent: 'Canvas asset manifest:\n- type=image; order=1',
      sourceWidth: undefined,
      sourceHeight: undefined
    })
    expect(
      getDroppedTextContent(
        createDataTransfer({
          [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
            objectUrl: 'blob:hidden-context',
            hiddenTextContent: 'Canvas asset manifest:\n- type=image; order=1'
          })
        })
      )
    ).toBeNull()
  })

  it('prefers comfy file items for quick app result drags', async () => {
    getViewMock.mockResolvedValue({
      result: new Uint8Array([1, 2, 3, 4])
    })

    const file = await getDroppedImageFile(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:stale-result',
          promptId: 'prompt-3',
          fileItem: {
            filename: 'result.png',
            type: 'output'
          }
        })
      })
    )

    expect(getViewMock).toHaveBeenCalledWith({
      filename: 'result.png',
      type: 'output'
    })
    expect(file?.name).toBe('result.png')
    expect(file?.type).toBe('image/png')
    expect(file?.size).toBe(4)
  })

  it('loads agent local-media drags only after the preload bridge revalidates the path', async () => {
    const resolveAuthorizedLocalMediaPath = vi.fn(async () => 'C:/demo/agent.png')
    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: { resolveAuthorizedLocalMediaPath }
    })
    readImageFromPathMock.mockResolvedValue({
      image: new Uint8Array([9, 8, 7]),
      filename: 'agent.png'
    })

    const file = await getDroppedImageFile(
      createDataTransfer({
        [AGENT_IMAGE_DRAG_MIME]: 'local-media:///C:/demo/agent.png'
      })
    )

    expect(resolveAuthorizedLocalMediaPath).toHaveBeenCalledWith('C:/demo/agent.png')
    expect(readImageFromPathMock).toHaveBeenCalledWith({
      fullPath: 'C:/demo/agent.png'
    })
    expect(file?.name).toBe('agent.png')
    expect(file?.type).toBe('image/png')
  })

  it('rejects persisted external local paths when preload cannot revalidate them', async () => {
    const resolveAuthorizedLocalMediaPath = vi.fn(async () => '')
    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: { resolveAuthorizedLocalMediaPath }
    })

    await expect(
      getDroppedImageFile(
        createDataTransfer({
          [AGENT_IMAGE_DRAG_MIME]: 'local-media:///C:/external/legacy.png'
        })
      )
    ).rejects.toThrow('Local image path is not authorized')
    expect(resolveAuthorizedLocalMediaPath).toHaveBeenCalledWith('C:/external/legacy.png')
    expect(readImageFromPathMock).not.toHaveBeenCalled()
  })

  it('revalidates persisted app-root local paths after restart before reading them', async () => {
    const resolveAuthorizedLocalMediaPath = vi.fn(
      async () => 'C:/MagicPot/Data/.chat_media/legacy.png'
    )
    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: { resolveAuthorizedLocalMediaPath }
    })
    readImageFromPathMock.mockResolvedValue({
      image: new Uint8Array([4, 5, 6]),
      filename: 'legacy.png'
    })

    const file = await getDroppedImageFile(
      createDataTransfer({
        [AGENT_IMAGE_DRAG_MIME]: 'local-media:///C:/MagicPot/Data/.chat_media/legacy.png'
      })
    )

    expect(readImageFromPathMock).toHaveBeenCalledWith({
      fullPath: 'C:/MagicPot/Data/.chat_media/legacy.png'
    })
    expect(file?.name).toBe('legacy.png')
  })

  it('recrops lightweight internal canvas image attachments from the original source', async () => {
    readImageFromPathMock.mockResolvedValue({
      image: new Uint8Array([9, 8, 7]),
      filename: 'source.jpg'
    })
    const bitmap = {
      width: 100,
      height: 80,
      close: vi.fn()
    } as unknown as ImageBitmap
    const createImageBitmapMock = vi.fn().mockResolvedValue(bitmap)
    vi.stubGlobal('createImageBitmap', createImageBitmapMock)
    const drawImage = vi.fn()
    HTMLCanvasElement.prototype.getContext = (() =>
      ({
        drawImage
      }) as unknown as CanvasRenderingContext2D) as unknown as typeof HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,Y2xlYXI=')

    const file = await getDroppedImageFile(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['image'],
          attachments: [
            {
              type: 'image',
              url: 'local-media:///C:/MagicPot/source.jpg',
              fileName: 'source.png',
              mimeType: 'image/png',
              sourceWidth: 30,
              sourceHeight: 40,
              metadata: {
                magicpotCanvasCropSource: {
                  url: 'local-media:///C:/MagicPot/source.jpg',
                  fileName: 'source.png',
                  sourceWidth: 100,
                  sourceHeight: 80,
                  crop: { x: 10, y: 20, width: 30, height: 40 }
                }
              }
            }
          ]
        })
      })
    )

    expect(readImageFromPathMock).toHaveBeenCalledWith({
      fullPath: 'C:/MagicPot/source.jpg'
    })
    expect(createImageBitmapMock).toHaveBeenCalled()
    expect(drawImage).toHaveBeenCalledWith(bitmap, 10, 20, 30, 40, 0, 0, 30, 40)
    expect(bitmap.close).toHaveBeenCalled()
    expect(file?.name).toBe('source.png')
    expect(file?.type).toBe('image/png')
    expect(file?.size).toBeGreaterThan(0)
  })

  it('copies blob image attachments into a stable data URL for the receiver', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const payload = new Uint8Array([99, 97, 110, 118, 97, 115])
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'image/png' }
        })
      })
    )

    await expect(
      materializeInternalImageDragAttachment({
        type: 'image',
        url: 'blob:canvas-source',
        fileName: 'canvas.png',
        mimeType: 'image/png',
        metadata: { caption: 'canvas context' }
      })
    ).resolves.toEqual(
      expect.objectContaining({
        type: 'image',
        url: 'data:image/png;base64,Y2FudmFz',
        fileName: 'canvas.png',
        mimeType: 'image/png',
        sizeBytes: 6,
        metadata: { caption: 'canvas context' }
      })
    )
  })

  it('leaves a blob image URL untouched for chat receivers that import it themselves', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const attachment = {
      type: 'image' as const,
      url: 'blob:canvas-source',
      fileName: 'canvas.png',
      metadata: { caption: 'canvas context' }
    }

    await expect(
      materializeInternalImageDragAttachment(attachment, { keepBlobImageUrl: true })
    ).resolves.toBe(attachment)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns null when a blob image attachment can no longer be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    )

    await expect(
      materializeInternalImageDragAttachment({
        type: 'image',
        url: 'blob:revoked-canvas-source',
        fileName: 'canvas.png'
      })
    ).resolves.toBeNull()
  })

  it('recrops through the canvas image loader if file payload decoding fails', async () => {
    readImageFromPathMock.mockRejectedValue(new Error('source missing'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fallbackImage = document.createElement('img')
    loadImageFromSrcMock.mockResolvedValue({
      img: fallbackImage,
      width: 100,
      height: 80
    })
    const drawImage = vi.fn()
    HTMLCanvasElement.prototype.getContext = (() =>
      ({
        drawImage
      }) as unknown as CanvasRenderingContext2D) as unknown as typeof HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => 'data:image/png;base64,Y2FudmFz')

    const materialized = await materializeInternalImageDragAttachment({
      type: 'image',
      url: 'local-media:///C:/MagicPot/source.jpg',
      fileName: 'source.png',
      mimeType: 'image/png',
      sourceWidth: 30,
      sourceHeight: 40,
      metadata: {
        magicpotCanvasCropSource: {
          url: 'local-media:///C:/MagicPot/source.jpg',
          fileName: 'source.png',
          sourceWidth: 100,
          sourceHeight: 80,
          crop: { x: 10, y: 20, width: 30, height: 40 }
        }
      }
    })

    expect(readImageFromPathMock).toHaveBeenCalledWith({
      fullPath: 'C:/MagicPot/source.jpg'
    })
    expect(loadImageFromSrcMock).toHaveBeenCalledWith('local-media:///C:/MagicPot/source.jpg')
    expect(drawImage).toHaveBeenCalledWith(fallbackImage, 10, 20, 30, 40, 0, 0, 30, 40)
    expect(materialized).toEqual(
      expect.objectContaining({
        type: 'image',
        url: 'data:image/png;base64,Y2FudmFz',
        fileName: 'source.png',
        mimeType: 'image/png',
        sourceWidth: 30,
        sourceHeight: 40
      })
    )
    expect(materialized).not.toBeNull()
    if (!materialized) {
      throw new Error('Expected cropped image attachment to materialize')
    }
    expect(materialized.metadata).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledWith(
      '[DropImage] failed to decode cropped canvas source through file payload; retrying canvas loader:',
      expect.any(Error)
    )
    warnSpy.mockRestore()
  })

  it('drops cropped canvas attachments instead of falling back to the full source on crop failure', async () => {
    readImageFromPathMock.mockRejectedValue(new Error('source missing'))
    loadImageFromSrcMock.mockRejectedValue(new Error('loader missing'))
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const materialized = await materializeInternalImageDragAttachment({
      type: 'image',
      url: 'local-media:///C:/MagicPot/source.jpg',
      fileName: 'source.png',
      mimeType: 'image/png',
      sourceWidth: 30,
      sourceHeight: 40,
      metadata: {
        magicpotCanvasCropSource: {
          url: 'local-media:///C:/MagicPot/source.jpg',
          fileName: 'source.png',
          sourceWidth: 100,
          sourceHeight: 80,
          crop: { x: 10, y: 20, width: 30, height: 40 }
        }
      }
    })

    expect(materialized).toBeNull()
    expect(warnSpy).toHaveBeenCalledWith(
      '[DropImage] failed to crop internal canvas image from original source:',
      expect.any(Error)
    )
    warnSpy.mockRestore()
  })

  it('keeps legacy objectUrl precedence for non-cropped internal image attachments', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe('data:image/png;base64,b3ZlcnZpZXc=')
      return {
        ok: true,
        blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' })
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    const file = await getDroppedImageFile(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'data:image/png;base64,b3ZlcnZpZXc=',
          itemTypes: ['image'],
          attachments: [
            {
              type: 'image',
              url: 'data:image/png;base64,aXRlbQ==',
              fileName: 'item.png',
              mimeType: 'image/png'
            }
          ]
        })
      })
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(file?.name).toBe('qapp-image.png')
    expect(file?.size).toBe(3)
  })

  it('materializes dropped local-media file attachments through the fs service', async () => {
    readFileFromPathMock.mockResolvedValue({
      data: new Uint8Array([115, 104, 101, 101, 116]),
      filename: 'result.xlsx'
    })

    const file = await getDroppedAttachmentFile(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['file'],
          attachments: [
            {
              type: 'file',
              url: 'local-media:///C:/demo/result.xlsx',
              fileName: 'result.xlsx',
              mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            }
          ]
        })
      })
    )

    expect(readFileFromPathMock).toHaveBeenCalledWith({
      fullPath: 'C:/demo/result.xlsx'
    })
    expect(file?.name).toBe('result.xlsx')
    expect(file?.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  })

  it('falls back to fetch for remote dropped file attachments', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['report'], { type: 'text/plain' })
    })
    vi.stubGlobal('fetch', fetchMock)

    const file = await getDroppedAttachmentFile(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          itemTypes: ['file'],
          attachments: [
            {
              type: 'file',
              url: 'https://example.com/report.txt',
              fileName: 'report.txt',
              mimeType: 'text/plain'
            }
          ]
        })
      })
    )

    expect(fetchMock).toHaveBeenCalledWith('https://example.com/report.txt')
    expect(file?.name).toBe('report.txt')
    expect(file?.type).toBe('text/plain')
  })

  it('rejects non-image internal drags for image-only consumers', () => {
    expect(
      isImageOnlyInternalDragPayload({
        objectUrl: 'blob:file-card',
        itemTypes: ['file']
      })
    ).toBe(false)
  })

  it('returns a clear quick app error for unsupported internal workflow sources', () => {
    const message = getQuickAppWorkflowImportError({
      objectUrl: 'blob:model3d-card',
      itemTypes: ['model3d']
    })

    expect(message).toContain('3D')
    expect(message).toContain('.mpqapp')
  })

  it('returns the unified file error for unsupported internal file drags', () => {
    expect(
      getQuickAppWorkflowImportError({
        objectUrl: 'blob:file-card',
        itemTypes: ['file']
      })
    ).toBe(getUnsupportedInternalFileDropMessage())
    // The legacy constant other tests still compare against stays the zh-CN text.
    expect(getUnsupportedInternalFileDropMessage()).toBe(UNSUPPORTED_INTERNAL_FILE_DROP_MESSAGE)
  })

  it('returns a clear quick app error when workflow metadata is missing', () => {
    const message = getQuickAppWorkflowImportError({
      objectUrl: 'blob:canvas-image',
      itemTypes: ['image']
    })

    expect(message).toContain('工作流信息')
  })

  it('accepts quick app image result drags when workflow metadata is present', () => {
    expect(
      getQuickAppWorkflowImportError({
        objectUrl: 'blob:qapp-image',
        promptId: 'prompt-5',
        itemTypes: ['image']
      })
    ).toBeNull()
  })

  it('accepts quick app video result drags when prompt history is available', () => {
    expect(
      getQuickAppWorkflowImportError({
        objectUrl: 'blob:qapp-video',
        promptId: 'prompt-6',
        itemTypes: ['video']
      })
    ).toBeNull()
  })

  it('authorizes native OS image Files through preload without requiring a renderer path', async () => {
    const authorizeLocalMediaFile = vi.fn(async () => 'C:/drop/folder-photo.JPG')
    Object.defineProperty(window, 'electronFile', {
      configurable: true,
      value: { authorizeLocalMediaFile }
    })
    const file = new File(['image-bytes'], 'folder-photo.JPG', { type: '' })
    const dataTransfer = createDataTransfer({}, [file])

    expect(getDroppedImageDropError(dataTransfer)).toBeNull()
    await expect(getDroppedImageFile(dataTransfer)).resolves.toBe(file)
    expect(authorizeLocalMediaFile).toHaveBeenCalledWith(file)
  })

  it('rejects unsupported files for image-only drops with a specific message', () => {
    const message = getDroppedImageDropError(
      createDataTransfer({}, [
        new File(['doc'], 'brief.docx', {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        }),
        new File(['notes'], 'note.txt', { type: 'text/plain' }),
        new File(['vector'], 'icon.svg', { type: 'image/svg+xml' })
      ])
    )

    expect(message).toContain('当前图片输入只支持图片文件')
    expect(message).toContain('.docx')
    expect(message).toContain('.txt')
    expect(message).toContain('.svg')
  })

  it('accepts svg files when the caller explicitly allows them', async () => {
    const svgFile = new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], 'icon.svg', {
      type: 'image/svg+xml'
    })

    expect(getDroppedImageDropError(createDataTransfer({}, [svgFile]), { allowSvg: true })).toBe(
      null
    )
    await expect(
      getDroppedImageFile(createDataTransfer({}, [svgFile]), { allowSvg: true })
    ).resolves.toBe(svgFile)
  })

  it('rejects model3d internal drags for image-only drops with a specific message', () => {
    const message = getDroppedImageDropError(
      createDataTransfer({
        [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
          objectUrl: 'blob:model3d-card',
          itemTypes: ['model3d']
        })
      })
    )

    expect(message).toContain('3D')
    expect(message).toContain('当前图片输入只支持图片内容')
  })
  it('rejects internal file drags for image-only drops with the image-only file message', () => {
    expect(
      getDroppedImageDropError(
        createDataTransfer({
          [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
            objectUrl: 'blob:file-card',
            itemTypes: ['file']
          })
        })
      )
    ).toBe('当前图片输入只支持图片内容，不能拖入文件。')
  })

  describe('in en-US', () => {
    const CJK = /[㐀-鿿]/

    beforeEach(async () => {
      await i18next.changeLanguage('en-US')
    })

    afterEach(async () => {
      await i18next.changeLanguage('zh-CN')
    })

    it('shows the unified internal file message in English', () => {
      const message = getUnsupportedInternalFileDropMessage()

      expect(message).toBe(
        'The dropped items include a format this feature does not support. Please choose again.'
      )
      expect(
        getQuickAppWorkflowImportError({ objectUrl: 'blob:file-card', itemTypes: ['file'] })
      ).toBe(message)
    })

    it('shows the quick app root rejections in English', () => {
      expect(
        getQuickAppWorkflowImportError({
          objectUrl: 'blob:model3d-card',
          itemTypes: ['model3d', 'annotation', 'text']
        })
      ).toBe(
        'The quick app area only accepts images or videos with a workflow, or .mpqapp files. It does not accept 3D, annotation, text.'
      )

      const missingWorkflow = getQuickAppWorkflowImportError({
        objectUrl: 'blob:canvas-image',
        itemTypes: ['image']
      })
      expect(missingWorkflow).toContain('no workflow')
      expect(missingWorkflow).not.toMatch(CJK)
    })

    it('shows image-input drop errors in English', () => {
      expect(
        getDroppedImageDropError(
          createDataTransfer({}, [
            new File(['doc'], 'brief.docx', { type: 'application/msword' }),
            new File(['vector'], 'icon.svg', { type: 'image/svg+xml' })
          ])
        )
      ).toBe('This image input only accepts image files. It cannot take .docx, .svg.')

      expect(
        getDroppedImageDropError(
          createDataTransfer({
            [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
              objectUrl: 'blob:mixed-card',
              itemTypes: ['image', 'video', 'html']
            })
          })
        )
      ).toBe('This image input only accepts images. It cannot take video, HTML.')

      expect(
        getDroppedImageDropError(
          createDataTransfer({
            [QAPP_IMAGE_DRAG_MIME]: JSON.stringify({
              objectUrl: 'blob:file-card',
              itemTypes: ['file']
            })
          })
        )
      ).toBe('This image input only accepts images. It cannot take files.')
    })
  })
})
