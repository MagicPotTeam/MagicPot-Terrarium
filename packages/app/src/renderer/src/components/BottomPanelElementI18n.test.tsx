import { act, render, screen, within } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import i18n from '../i18n'
import BottomPanel from './BottomPanel'

vi.mock('../store', () => ({
  useAppDispatch: () => vi.fn(),
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      layout: {
        bottomPanelVisible: true,
        bottomPanelActiveTab: 'elements',
        bottomPanelMaximized: false
      }
    })
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcLog: { watchAppLogs: vi.fn(async () => undefined) }, svcHyper: {} })
}))

vi.mock('@renderer/store/hooks/comfyProcess', () => ({
  useComfyProcess: () => ({
    state: { output: [], pid: 0, isRunning: false, isManaged: false },
    setPid: vi.fn(),
    setIsRunning: vi.fn(),
    setIsManaged: vi.fn(),
    addOutput: vi.fn(),
    clearOutput: vi.fn()
  }),
  useComfyProcessActions: () => ({
    setPid: vi.fn(),
    setIsRunning: vi.fn(),
    setIsManaged: vi.fn(),
    addOutput: vi.fn(),
    clearOutput: vi.fn()
  }),
  useComfyProcessSelector: (
    selector: (state: {
      output: string[]
      pid: number
      isRunning: boolean
      isManaged: boolean
    }) => unknown
  ) => selector({ output: [], pid: 0, isRunning: false, isManaged: false })
}))

const CJK = /[㐀-鿿]/

const richSelection = {
  canvasId: 'canvas-1',
  projectName: 'Project',
  selectionCount: 4,
  structure: {
    selection: {
      itemIds: ['img-1', 'video-1', 'model-1', 'note-1'],
      groupIds: [],
      bounds: { x: 0, y: 0, width: 640, height: 500 }
    },
    selectionItems: [
      {
        id: 'img-1',
        type: 'image',
        x: 12,
        y: 24,
        width: 320,
        height: 213.33,
        zIndex: 1,
        locked: false,
        bounds: { x: 12, y: 24, width: 320, height: 213.33 },
        fileName: 'hero.png',
        provenance: { kind: 'external', sourceFileName: 'concept-sheet.psd' }
      },
      {
        id: 'video-1',
        type: 'video',
        x: 360,
        y: 24,
        width: 320,
        height: 180,
        zIndex: 2,
        locked: false,
        bounds: { x: 360, y: 24, width: 320, height: 180 },
        fileName: 'shot.mp4'
      },
      {
        id: 'model-1',
        type: 'model3d',
        x: 40,
        y: 280,
        width: 220,
        height: 220,
        zIndex: 3,
        locked: true,
        bounds: { x: 40, y: 280, width: 220, height: 220 },
        fileName: 'character.glb'
      },
      {
        id: 'note-1',
        type: 'text',
        x: 300,
        y: 300,
        width: 120,
        height: 40,
        zIndex: 4,
        locked: false,
        bounds: { x: 300, y: 300, width: 120, height: 40 },
        textContent: 'Hello canvas',
        fill: '#ffffff',
        stroke: '#000000'
      }
    ],
    references: [],
    documents: []
  },
  assetMetadata: [
    {
      itemId: 'img-1',
      type: 'image',
      fileName: 'hero.png',
      mimeType: 'image/png',
      sizeBytes: 1536,
      sourceUrl: 'https://example.test/assets/hero.png',
      extra: {
        resourceKind: 'remote-url',
        sourceWidth: 1536,
        sourceHeight: 1024,
        hasAlpha: false,
        crop: null
      }
    },
    {
      itemId: 'video-1',
      type: 'video',
      fileName: 'shot.mp4',
      mimeType: 'video/mp4',
      sourceUrl: 'blob:video-1',
      extra: { resourceKind: 'local-path', durationSeconds: 12.5, muted: true, loop: true }
    },
    {
      itemId: 'model-1',
      type: 'model3d',
      fileName: 'character.glb',
      mimeType: 'model/gltf-binary',
      extra: { resourceKind: 'unknown', normalData: true, tangentData: false, vertexCount: 4096 }
    }
  ],
  layerIndexByItemId: { 'img-1': 1, 'video-1': 2, 'model-1': 3, 'note-1': 4 }
}

function selectionWithImages(count: number) {
  const selectionItems = Array.from({ length: count }, (_, index) => ({
    id: `img-${index + 1}`,
    type: 'image',
    x: index * 12,
    y: index * 8,
    width: 320,
    height: 180,
    zIndex: index,
    locked: false,
    bounds: { x: index * 12, y: index * 8, width: 320, height: 180 },
    fileName: `image-${index + 1}.png`
  }))
  return {
    canvasId: 'canvas-large-selection',
    selectionCount: count,
    structure: {
      selection: {
        itemIds: selectionItems.map((item) => item.id),
        groupIds: [],
        bounds: { x: 0, y: 0, width: 2400, height: 1600 }
      },
      selectionItems,
      references: [],
      documents: []
    },
    assetMetadata: [],
    layerIndexByItemId: {}
  }
}

async function selectElements(detail: unknown): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new CustomEvent('canvas:selection-info', { detail }))
  })
}

function cardFor(title: string): HTMLElement {
  const card = screen
    .getAllByTestId('element-info-card')
    .find((element) => within(element).queryAllByText(title).length > 0)
  if (!card) throw new Error(`no element card titled ${title}`)
  return card
}

function expectRow(card: HTMLElement, label: string, value: string): void {
  const rows = within(card)
    .getAllByText(label, { exact: true })
    .map((element) => element.parentElement)
    .filter((element): element is HTMLElement => Boolean(element))
  expect(rows.some((row) => within(row).queryByText(value, { exact: true }))).toBe(true)
}

describe('BottomPanel element inspector copy', () => {
  let initialLanguage = 'en-US'
  beforeAll(() => {
    initialLanguage = i18n.language
  })
  afterAll(async () => {
    await act(async () => {
      await i18n.changeLanguage(initialLanguage)
    })
  })

  async function switchLanguage(language: 'en-US' | 'zh-CN'): Promise<void> {
    await act(async () => {
      await i18n.changeLanguage(language)
    })
  }

  it('shows the empty state and tab label in English under en-US', async () => {
    await switchLanguage('en-US')
    const view = render(<BottomPanel />)

    expect(screen.getByRole('tab', { name: 'Element' })).toBeTruthy()
    expect(screen.getByText('No element selected')).toBeTruthy()
    expect(view.container.textContent).not.toMatch(CJK)
    expect(view.container.textContent).not.toContain('bottom_panel.')
    view.unmount()
  })

  it('shows English field labels and values with no Chinese text under en-US', async () => {
    await switchLanguage('en-US')
    const view = render(<BottomPanel />)
    await selectElements(richSelection)

    const image = cardFor('hero.png')
    expectRow(image, 'Type', 'Image')
    expectRow(image, 'Original file name', 'concept-sheet.psd')
    expectRow(image, 'Local file name', 'hero.png')
    expectRow(image, 'File size', '1.5 KB')
    expectRow(image, 'Source', 'External resource / concept-sheet.psd')
    expectRow(image, 'Resource type', 'Remote URL')
    expectRow(image, 'Source resolution', '1536 x 1024')
    expectRow(image, 'Alpha channel', 'No')
    expectRow(image, 'Crop', 'None')
    expectRow(image, 'Locked', 'No')

    const video = cardFor('shot.mp4')
    expectRow(video, 'Type', 'Video')
    expectRow(video, 'Duration', '0:13')
    expectRow(video, 'Muted', 'Yes')
    expectRow(video, 'Loop', 'Yes')
    expectRow(video, 'Resource type', 'Local path')

    const model = cardFor('character.glb')
    expectRow(model, 'Type', '3D')
    expectRow(model, 'Vertices', '4096')
    expectRow(model, 'Normals', 'Yes')
    expectRow(model, 'Tangents', 'No')
    expectRow(model, 'Resource type', 'Unknown')
    expectRow(model, 'MIME', 'model/gltf-binary')

    const note = cardFor('Hello canvas')
    expectRow(note, 'Type', 'Text')
    expectRow(note, 'Text', 'Hello canvas')
    expectRow(note, 'Selection bounds', 'x: 300, y: 300, w: 120, h: 40')
    expectRow(note, 'Fill color', '#ffffff')
    expectRow(note, 'Stroke color', '#000000')

    expect(view.container.textContent).not.toMatch(CJK)
    expect(view.container.textContent).not.toContain('bottom_panel.')
    view.unmount()
  })

  it('interpolates the card cap notice in English', async () => {
    await switchLanguage('en-US')
    const view = render(<BottomPanel />)
    await selectElements(selectionWithImages(75))

    expect(screen.getAllByTestId('element-info-card')).toHaveLength(60)
    expect(screen.getByTestId('element-panel-render-limit').textContent).toBe(
      '75 elements selected; showing detail cards for the first 60 only.'
    )
    expect(view.container.textContent).not.toMatch(CJK)
    view.unmount()
  })

  it('keeps the existing Chinese copy under zh-CN', async () => {
    await switchLanguage('zh-CN')
    const view = render(<BottomPanel />)

    expect(screen.getByRole('tab', { name: '元素' })).toBeTruthy()
    expect(screen.getByText('还未选中元素')).toBeTruthy()

    await selectElements(richSelection)
    const image = cardFor('hero.png')
    expectRow(image, '类型', '图片')
    expectRow(image, '原始文件名', 'concept-sheet.psd')
    expectRow(image, '来源', '外部资源 / concept-sheet.psd')
    expectRow(image, '资源类型', '远程 URL')
    expectRow(image, '透明通道', '否')
    expectRow(cardFor('character.glb'), 'UV 通道', '无')

    await selectElements(selectionWithImages(75))
    expect(screen.getByTestId('element-panel-render-limit').textContent).toBe(
      '已选 75 个元素，仅渲染前 60 个详情卡。'
    )
    view.unmount()
  })
})
