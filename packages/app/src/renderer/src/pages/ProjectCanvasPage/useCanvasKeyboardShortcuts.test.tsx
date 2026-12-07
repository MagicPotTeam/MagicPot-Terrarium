import React, { useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Modal, Popover } from '@mui/material'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useCanvasKeyboardShortcuts } from './useCanvasKeyboardShortcuts'
import { setCanvasComfyViewActive } from './canvasComfyViewState'
import {
  canvasImageObjectUrlRegistry,
  createCanvasImageObjectUrlHandle,
  getCanvasImageObjectUrlRegistryMetrics
} from './canvasImageObjectUrlRegistry'
import type { CanvasTool } from './projectCanvasPageShared'
import type { AnnotationShape, CanvasFileItem, CanvasItem } from './types'
import type { SelectionRect } from './useCanvasTargetWorkflow'

const TOOL_SHORTCUTS = {
  export: 'Ctrl+S',
  select: 'V',
  hand: 'Space',
  freedraw: 'B',
  rect: 'U',
  arrow: '-',
  text: 'T'
}

const readFileFromPathMock = vi.fn()
const writeImageToClipboardMock = vi.fn()
const writeSvgToClipboardMock = vi.fn()

function createFileItem(x: number): CanvasFileItem {
  return {
    id: 'file-1',
    type: 'file',
    src: 'file:///C:/magicpot/file-1.md',
    fileName: 'file-1.md',
    mimeType: 'text/markdown',
    fileKind: 'markdown',
    x,
    y: 40,
    width: 220,
    height: 140,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false,
    editable: true,
    sizeBytes: 128,
    previewText: 'Preview',
    content: 'Content'
  }
}

function createSvgImageItem(): CanvasItem {
  return {
    id: 'image-1',
    type: 'image',
    src: 'local-media:///C:/magicpot/icon.svg',
    fileName: 'icon.svg',
    x: 40,
    y: 40,
    width: 220,
    height: 140,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 1,
    locked: false
  }
}

function KeyboardShortcutHarness({
  handleUndo,
  handleRedo = vi.fn(),
  handleSaveCanvas = vi.fn(),
  handleSaveCanvasAs = vi.fn()
}: {
  handleUndo: () => void
  handleRedo?: () => void
  handleSaveCanvas?: (options?: { suppressNotifications?: boolean }) => void
  handleSaveCanvasAs?: () => void
}) {
  const canvasActiveRef = useRef(true)
  const [items, setItems] = useState<CanvasItem[]>([createFileItem(40)])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set(['file-1']))
  const [tool, setTool] = useState<CanvasTool>('select')
  const [annoTool, setAnnoTool] = useState<AnnotationShape>('rect')
  const [, setSelectionRect] = useState<SelectionRect | null>(null)
  const [, setCroppingImageId] = useState<string | null>(null)
  const [, setExtractingImageId] = useState<string | null>(null)

  useCanvasKeyboardShortcuts({
    canvasActiveRef,
    toolShortcuts: TOOL_SHORTCUTS,
    handleSaveCanvas,
    handleSaveCanvasAs,
    handleExportScopeWithFormat: vi.fn(),
    handleUndo,
    handleRedo,
    items,
    selectedIds,
    setSelectedIds,
    setItemsWithHistory: setItems,
    setTool,
    setAnnoTool,
    setSelectionRect,
    setCroppingImageId,
    setExtractingImageId
  })

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          setItems((prev) =>
            prev.map((item) => (item.id === 'file-1' ? { ...item, x: item.x + 100 } : item))
          )
        }}
      >
        move
      </button>
      <span>{`Position file-1: ${items[0]?.x ?? 0},40`}</span>
      <span>{`Tool: ${tool}`}</span>
      <span>{`Anno: ${annoTool}`}</span>
      <span>{`Selected: ${selectedIds.size}`}</span>
      <span>{`Items: ${items.length}`}</span>
    </div>
  )
}

type HistoryState = { items: CanvasItem[]; past: CanvasItem[][] }

// Minimal undo stack: Undo restores the exact item objects the delete removed.
function KeyboardHistoryHarness({ initialItems }: { initialItems: CanvasItem[] }) {
  const canvasActiveRef = useRef(true)
  const [history, setHistory] = useState<HistoryState>({ items: initialItems, past: [] })
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(initialItems.map((item) => item.id))
  )
  const [, setTool] = useState<CanvasTool>('select')
  const [, setAnnoTool] = useState<AnnotationShape>('rect')
  const [, setSelectionRect] = useState<SelectionRect | null>(null)
  const [, setCroppingImageId] = useState<string | null>(null)
  const [, setExtractingImageId] = useState<string | null>(null)

  const setItemsWithHistory: Dispatch<SetStateAction<CanvasItem[]>> = (action) => {
    setHistory((current) => ({
      items: typeof action === 'function' ? action(current.items) : action,
      past: [...current.past, current.items]
    }))
  }
  const handleUndo = () => {
    setHistory((current) => {
      const previous = current.past[current.past.length - 1]
      return previous ? { items: previous, past: current.past.slice(0, -1) } : current
    })
  }

  useCanvasKeyboardShortcuts({
    canvasActiveRef,
    toolShortcuts: TOOL_SHORTCUTS,
    handleSaveCanvas: vi.fn(),
    handleSaveCanvasAs: vi.fn(),
    handleExportScopeWithFormat: vi.fn(),
    handleUndo,
    handleRedo: vi.fn(),
    items: history.items,
    selectedIds,
    setSelectedIds,
    setItemsWithHistory,
    setTool,
    setAnnoTool,
    setSelectionRect,
    setCroppingImageId,
    setExtractingImageId
  })

  return (
    <div>
      <span>{`Items: ${history.items.map((item) => item.id).join(',') || 'none'}`}</span>
      {history.items.map((item) =>
        'src' in item ? <span key={item.id}>{`Src ${item.id}: ${item.src}`}</span> : null
      )}
    </div>
  )
}

const focusTargets: HTMLElement[] = []

// Appends a focusable element to the document and moves focus into it.
function focusTarget<T extends HTMLElement>(element: T): T {
  document.body.appendChild(element)
  focusTargets.push(element)
  element.focus()
  expect(document.activeElement).toBe(element)
  return element
}

function createInput(type?: string): HTMLInputElement {
  const input = document.createElement('input')
  if (type) input.setAttribute('type', type)
  return input
}

function createContentEditable(): HTMLElement {
  const editor = document.createElement('div')
  editor.setAttribute('contenteditable', 'true')
  editor.tabIndex = 0
  // jsdom does not implement isContentEditable; Chromium derives it from the attribute.
  Object.defineProperty(editor, 'isContentEditable', { configurable: true, value: true })
  return editor
}

function createCanvasStage(): HTMLElement {
  const stage = document.createElement('div')
  stage.setAttribute('data-testid', 'canvas-stage')
  stage.tabIndex = 0
  return stage
}

function createPasteProxy(): HTMLTextAreaElement {
  const proxy = document.createElement('textarea')
  proxy.setAttribute('data-canvas-paste-proxy', 'true')
  proxy.tabIndex = -1
  return proxy
}

function createContainer(attributes: Record<string, string>): HTMLElement {
  const container = document.createElement('div')
  for (const [name, value] of Object.entries(attributes)) container.setAttribute(name, value)
  return container
}

// Appends the container to the document and moves focus to a button inside it.
function focusInside(container: HTMLElement): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  container.appendChild(button)
  document.body.appendChild(container)
  focusTargets.push(container)
  button.focus()
  expect(document.activeElement).toBe(button)
  return button
}

function KeyboardImageShortcutHarness() {
  const canvasActiveRef = useRef(true)
  const [items, setItems] = useState<CanvasItem[]>([createSvgImageItem()])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set(['image-1']))
  const [, setTool] = useState<CanvasTool>('select')
  const [, setAnnoTool] = useState<AnnotationShape>('rect')
  const [, setSelectionRect] = useState<SelectionRect | null>(null)
  const [, setCroppingImageId] = useState<string | null>(null)
  const [, setExtractingImageId] = useState<string | null>(null)

  useCanvasKeyboardShortcuts({
    canvasActiveRef,
    toolShortcuts: TOOL_SHORTCUTS,
    handleSaveCanvas: vi.fn(),
    handleSaveCanvasAs: vi.fn(),
    handleExportScopeWithFormat: vi.fn(),
    handleUndo: vi.fn(),
    handleRedo: vi.fn(),
    items,
    selectedIds,
    setSelectedIds,
    setItemsWithHistory: setItems,
    setTool,
    setAnnoTool,
    setSelectionRect,
    setCroppingImageId,
    setExtractingImageId
  })

  return <div>canvas</div>
}

afterEach(() => {
  cleanup()
  focusTargets.splice(0).forEach((element) => element.remove())
  vi.restoreAllMocks()
})

beforeEach(() => {
  readFileFromPathMock.mockReset()
  writeImageToClipboardMock.mockReset()
  writeSvgToClipboardMock.mockReset()

  readFileFromPathMock.mockResolvedValue({
    data: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  })
  writeImageToClipboardMock.mockResolvedValue({ success: true })
  writeSvgToClipboardMock.mockResolvedValue({ success: true })

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      svcFs: {
        readFileFromPath: readFileFromPathMock
      },
      svcHyper: {
        writeImageToClipboard: writeImageToClipboardMock,
        writeSvgToClipboard: writeSvgToClipboardMock
      }
    }
  })
})

describe('useCanvasKeyboardShortcuts', () => {
  it('suppresses save notifications only for Ctrl/Cmd+S', () => {
    const handleSaveCanvas = vi.fn()
    const handleSaveCanvasAs = vi.fn()

    render(
      <KeyboardShortcutHarness
        handleUndo={vi.fn()}
        handleSaveCanvas={handleSaveCanvas}
        handleSaveCanvasAs={handleSaveCanvasAs}
      />
    )

    fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true })
    fireEvent.keyDown(window, { key: 's', code: 'KeyS', metaKey: true, shiftKey: true })

    expect(handleSaveCanvas).toHaveBeenCalledWith({ suppressNotifications: true })
    expect(handleSaveCanvasAs).toHaveBeenCalledWith()
  })

  it('ignores repeated Ctrl/Cmd+S keydown events', () => {
    const handleSaveCanvas = vi.fn()
    const handleSaveCanvasAs = vi.fn()

    render(
      <KeyboardShortcutHarness
        handleUndo={vi.fn()}
        handleSaveCanvas={handleSaveCanvas}
        handleSaveCanvasAs={handleSaveCanvasAs}
      />
    )

    fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true, repeat: true })
    fireEvent.keyDown(window, {
      key: 's',
      code: 'KeyS',
      metaKey: true,
      shiftKey: true,
      repeat: true
    })

    expect(handleSaveCanvas).not.toHaveBeenCalled()
    expect(handleSaveCanvasAs).not.toHaveBeenCalled()
  })

  it('keeps the key listeners mounted when items change after a drag-like update', () => {
    const addEventListenerSpy = vi.spyOn(window, 'addEventListener')
    const removeEventListenerSpy = vi.spyOn(window, 'removeEventListener')

    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)

    const initialKeydownAdds = addEventListenerSpy.mock.calls.filter(
      ([eventName]) => eventName === 'keydown'
    ).length
    const initialKeyupAdds = addEventListenerSpy.mock.calls.filter(
      ([eventName]) => eventName === 'keyup'
    ).length

    fireEvent.click(screen.getByRole('button', { name: 'move' }))

    expect(
      addEventListenerSpy.mock.calls.filter(([eventName]) => eventName === 'keydown')
    ).toHaveLength(initialKeydownAdds)
    expect(
      addEventListenerSpy.mock.calls.filter(([eventName]) => eventName === 'keyup')
    ).toHaveLength(initialKeyupAdds)
    expect(
      removeEventListenerSpy.mock.calls.filter(([eventName]) => eventName === 'keydown')
    ).toHaveLength(0)
    expect(
      removeEventListenerSpy.mock.calls.filter(([eventName]) => eventName === 'keyup')
    ).toHaveLength(0)
  })

  it('still handles Ctrl+Z after items change', () => {
    const handleUndo = vi.fn()

    render(<KeyboardShortcutHarness handleUndo={handleUndo} />)

    fireEvent.click(screen.getByRole('button', { name: 'move' }))
    expect(screen.getByText('Position file-1: 140,40')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })

    expect(handleUndo).toHaveBeenCalledTimes(1)
  })

  it('leaves every key to the ComfyUI page while it covers the canvas', () => {
    const handleUndo = vi.fn()
    const handleSaveCanvas = vi.fn()
    render(<KeyboardShortcutHarness handleUndo={handleUndo} handleSaveCanvas={handleSaveCanvas} />)

    setCanvasComfyViewActive(true)
    try {
      fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
      fireEvent.keyDown(window, { key: 's', code: 'KeyS', ctrlKey: true })
      fireEvent.keyDown(window, { key: 't', code: 'KeyT' })
    } finally {
      setCanvasComfyViewActive(false)
    }
    expect(handleUndo).not.toHaveBeenCalled()
    expect(handleSaveCanvas).not.toHaveBeenCalled()
    expect(screen.queryByText('Tool: annotate')).toBeNull()

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(handleUndo).toHaveBeenCalledTimes(1)
  })

  it('switches to the text annotation tool with the T shortcut', () => {
    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)

    fireEvent.keyDown(window, { key: 't', code: 'KeyT' })

    expect(screen.getByText('Tool: annotate')).toBeInTheDocument()
    expect(screen.getByText('Anno: text-anno')).toBeInTheDocument()
  })

  it('handles Ctrl+Z by key code when the active layout does not report latin key text', () => {
    const handleUndo = vi.fn()

    render(<KeyboardShortcutHarness handleUndo={handleUndo} />)

    fireEvent.keyDown(window, { key: 'я', code: 'KeyZ', ctrlKey: true })

    expect(handleUndo).toHaveBeenCalledTimes(1)
  })

  it('copies selected svg images through the svg clipboard path', async () => {
    render(<KeyboardImageShortcutHarness />)

    fireEvent.keyDown(window, { key: 'c', code: 'KeyC', ctrlKey: true })

    await waitFor(() => {
      expect(readFileFromPathMock).toHaveBeenCalledWith({
        fullPath: 'C:/magicpot/icon.svg'
      })
    })

    expect(writeSvgToClipboardMock).toHaveBeenCalledTimes(1)
    expect(writeImageToClipboardMock).not.toHaveBeenCalled()
  })

  it('lets native text selections handle Ctrl+C before canvas copy shortcuts', () => {
    render(<KeyboardImageShortcutHarness />)

    const selectedText = document.createElement('p')
    selectedText.textContent = 'selected agent text'
    document.body.appendChild(selectedText)

    const range = document.createRange()
    range.selectNodeContents(selectedText)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    const wasNotPrevented = fireEvent.keyDown(window, { key: 'c', code: 'KeyC', ctrlKey: true })

    expect(wasNotPrevented).toBe(true)
    expect(readFileFromPathMock).not.toHaveBeenCalled()
    expect(writeSvgToClipboardMock).not.toHaveBeenCalled()
    expect(writeImageToClipboardMock).not.toHaveBeenCalled()
  })

  it.each([
    ['a textarea', () => document.createElement('textarea')],
    ['an input[type=text]', () => createInput('text')],
    ['an input without a type', () => createInput()],
    ['an input[type=search]', () => createInput('search')],
    ['an input[type=date]', () => createInput('date')],
    ['a contentEditable element', createContentEditable]
  ])('leaves Delete in %s to the text field', (_label, createField) => {
    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)
    const field = focusTarget(createField())

    const wasNotPrevented = fireEvent.keyDown(field, { key: 'Delete', code: 'Delete' })

    expect(wasNotPrevented).toBe(true)
    expect(screen.getByText('Items: 1')).toBeInTheDocument()
    expect(screen.getByText('Selected: 1')).toBeInTheDocument()
  })

  it('leaves Backspace in a textarea to the text field', () => {
    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)
    const field = focusTarget(document.createElement('textarea'))

    const wasNotPrevented = fireEvent.keyDown(field, { key: 'Backspace', code: 'Backspace' })

    expect(wasNotPrevented).toBe(true)
    expect(screen.getByText('Items: 1')).toBeInTheDocument()
    expect(screen.getByText('Selected: 1')).toBeInTheDocument()
  })

  it('deletes the selection on Delete while the body has focus', () => {
    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(document.activeElement).toBe(document.body)

    const wasNotPrevented = fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' })

    expect(wasNotPrevented).toBe(false)
    expect(screen.getByText('Items: 0')).toBeInTheDocument()
    expect(screen.getByText('Selected: 0')).toBeInTheDocument()
  })

  it.each([
    ['the canvas stage', createCanvasStage],
    ['an input[type=file]', () => createInput('file')],
    ['an input[type=checkbox]', () => createInput('checkbox')],
    ['the canvas paste proxy textarea', createPasteProxy]
  ])('deletes the selection on Delete while %s has focus', (_label, createTarget) => {
    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)
    const target = focusTarget(createTarget())

    const wasNotPrevented = fireEvent.keyDown(target, { key: 'Delete', code: 'Delete' })

    expect(wasNotPrevented).toBe(false)
    expect(screen.getByText('Items: 0')).toBeInTheDocument()
    expect(screen.getByText('Selected: 0')).toBeInTheDocument()
  })

  it('deletes the selection on Backspace while a checkbox has focus', () => {
    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)
    const checkbox = focusTarget(createInput('checkbox'))

    const wasNotPrevented = fireEvent.keyDown(checkbox, { key: 'Backspace', code: 'Backspace' })

    expect(wasNotPrevented).toBe(false)
    expect(screen.getByText('Items: 0')).toBeInTheDocument()
    expect(screen.getByText('Selected: 0')).toBeInTheDocument()
  })

  it.each([
    ['a role="dialog" element', () => createContainer({ role: 'dialog' })],
    ['a role="alertdialog" element', () => createContainer({ role: 'alertdialog' })],
    ['an aria-modal container', () => createContainer({ 'aria-modal': 'true' })],
    ['a MUI modal', () => createContainer({ class: 'MuiModal-root' })]
  ])('leaves Delete and Backspace inside %s to it', (_label, create) => {
    render(<KeyboardShortcutHarness handleUndo={vi.fn()} />)
    const target = focusInside(create())

    expect(fireEvent.keyDown(target, { key: 'Delete', code: 'Delete' })).toBe(true)
    expect(fireEvent.keyDown(target, { key: 'Backspace', code: 'Backspace' })).toBe(true)

    expect(screen.getByText('Items: 1')).toBeInTheDocument()
    expect(screen.getByText('Selected: 1')).toBeInTheDocument()
  })

  it('leaves Delete in the quick-app image preview to the preview, without deleting canvas items', () => {
    // Like ResultList: a bubble-phase window listener deletes the previewed result.
    const deletePreviewedResult = vi.fn()
    const handlePreviewKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Delete') deletePreviewedResult()
    }
    window.addEventListener('keydown', handlePreviewKeyDown)
    try {
      render(
        <>
          <KeyboardShortcutHarness handleUndo={vi.fn()} />
          <Modal open>
            <div data-testid="image-preview" tabIndex={-1}>
              preview
            </div>
          </Modal>
        </>
      )

      fireEvent.keyDown(screen.getByTestId('image-preview'), { key: 'Delete', code: 'Delete' })

      expect(deletePreviewedResult).toHaveBeenCalledTimes(1)
      expect(screen.getByText('Items: 1')).toBeInTheDocument()
      expect(screen.getByText('Selected: 1')).toBeInTheDocument()
    } finally {
      window.removeEventListener('keydown', handlePreviewKeyDown)
    }
  })

  it('leaves Undo and Redo inside an open dialog to it, and handles them again outside', () => {
    const handleUndo = vi.fn()
    const handleRedo = vi.fn()
    render(<KeyboardShortcutHarness handleUndo={handleUndo} handleRedo={handleRedo} />)
    const target = focusInside(createContainer({ role: 'dialog' }))

    fireEvent.keyDown(target, { key: 'z', code: 'KeyZ', ctrlKey: true })
    fireEvent.keyDown(target, { key: 'y', code: 'KeyY', ctrlKey: true })
    fireEvent.keyDown(target, { key: 'z', code: 'KeyZ', ctrlKey: true, shiftKey: true })
    expect(handleUndo).not.toHaveBeenCalled()
    expect(handleRedo).not.toHaveBeenCalled()

    target.blur()
    fireEvent.keyDown(document.body, { key: 'z', code: 'KeyZ', ctrlKey: true })
    fireEvent.keyDown(document.body, { key: 'y', code: 'KeyY', ctrlKey: true })
    expect(handleUndo).toHaveBeenCalledTimes(1)
    expect(handleRedo).toHaveBeenCalledTimes(1)
  })

  it('keeps Undo and Delete working while a popover such as the History panel has focus', () => {
    const handleUndo = vi.fn()
    render(
      <>
        <KeyboardShortcutHarness handleUndo={handleUndo} />
        <Popover open anchorReference="anchorPosition" anchorPosition={{ top: 0, left: 0 }}>
          <button type="button">History step</button>
        </Popover>
      </>
    )
    const step = screen.getByRole('button', { name: 'History step' })

    fireEvent.keyDown(step, { key: 'z', code: 'KeyZ', ctrlKey: true })
    expect(handleUndo).toHaveBeenCalledTimes(1)

    expect(fireEvent.keyDown(step, { key: 'Delete', code: 'Delete' })).toBe(false)
    expect(screen.getByText('Items: 0')).toBeInTheDocument()
  })

  it('keeps the registry blob URL of a deleted file item alive for Undo', () => {
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:keyboard-delete-undo-file')
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectURL
    })
    const handle = createCanvasImageObjectUrlHandle(
      'keyboard-delete-undo-file',
      new Blob(['# notes'], { type: 'text/markdown' })
    )

    try {
      expect(handle).not.toBeNull()
      const url = handle?.url ?? ''
      const releaseSpy = vi.spyOn(canvasImageObjectUrlRegistry, 'release')
      const metricsBefore = getCanvasImageObjectUrlRegistryMetrics()

      render(<KeyboardHistoryHarness initialItems={[{ ...createFileItem(40), src: url }]} />)

      fireEvent.keyDown(window, { key: 'Delete', code: 'Delete' })
      expect(screen.getByText('Items: none')).toBeInTheDocument()

      fireEvent.keyDown(window, { key: 'z', code: 'KeyZ', ctrlKey: true })
      expect(screen.getByText('Items: file-1')).toBeInTheDocument()
      expect(screen.getByText(`Src file-1: ${url}`)).toBeInTheDocument()

      expect(releaseSpy).not.toHaveBeenCalled()
      expect(revokeObjectURL).not.toHaveBeenCalled()
      expect(getCanvasImageObjectUrlRegistryMetrics()).toEqual(metricsBefore)
    } finally {
      handle?.revoke()
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: originalCreateObjectURL
      })
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: originalRevokeObjectURL
      })
    }
  })
})
