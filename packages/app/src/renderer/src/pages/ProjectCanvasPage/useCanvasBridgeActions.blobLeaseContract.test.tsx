import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasImageItem } from './types'
import { CHAT_PATHLESS_ATTACHMENT_MAX_BYTES } from '../ChatPage/chatManagedMediaAttachments'

const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }))
vi.mock('react-redux', () => ({ useDispatch: () => mocks.dispatch }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../utils/windowUtils', () => ({ api: () => ({}) }))
vi.mock('../../store/slices/layoutSlice', () => ({ openRightPanel: () => ({ type: 'layout/openRightPanel' }) }))
vi.mock('../ChatPage/chatVideoAttachmentUtils', () => ({ extractVideoBoundaryFrameDataUrls: vi.fn(async () => ({})) }))
vi.mock('./canvasPageLocalStateUtils', () => ({ resolveActiveAgentScope: () => 'fixture-scope' }))
import { CanvasImageObjectUrlRegistry } from './canvasImageObjectUrlRegistry'
import { useCanvasBridgeActions } from './useCanvasBridgeActions'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

type BlobFixture = {
  blob: Blob
  allocated: Map<string, Blob>
  create: ReturnType<typeof vi.fn>
  revoke: ReturnType<typeof vi.fn>
  fetchMock: ReturnType<typeof vi.fn>
  respond: (input: RequestInfo | URL) => Promise<{ ok: boolean; blob: () => Promise<Blob> }>
}

/** A Blob that answers arrayBuffer() like Chromium's (jsdom's Blob has none and its FileReader waits on fake timers). */
const blobOf = (bytes: number[], type = 'image/png'): Blob => {
  const blob = new Blob([new Uint8Array(bytes)], { type })
  return Object.assign(blob, { arrayBuffer: async () => new Uint8Array(bytes).buffer })
}

/** Object URLs of Blobs as the renderer has them: every create returns a new URL of its blob. */
function installBlobFixture(): BlobFixture {
  const allocated = new Map<string, Blob>()
  let next = 0
  const create = vi.fn((value: Blob) => {
    const url = `blob:handoff-fixture-${++next}`
    allocated.set(url, value)
    return url
  })
  const revoke = vi.fn((url: string) => { allocated.delete(url) })
  const OriginalURL = URL
  class FixtureURL extends OriginalURL {}
  Object.defineProperties(FixtureURL, { createObjectURL: { value: create }, revokeObjectURL: { value: revoke } })
  vi.stubGlobal('URL', FixtureURL)
  const respond = async (input: RequestInfo | URL) => {
    const value = allocated.get(String(input))
    if (!value) throw new Error('Unexpected or released synthetic URL')
    return { ok: true, blob: async () => value }
  }
  const fetchMock = vi.fn(respond)
  vi.stubGlobal('fetch', fetchMock)
  const blob = blobOf([1, 2, 3, 4])
  return { blob, allocated, create, revoke, fetchMock, respond }
}

const imageItem = (id: string, src: string, fileName: string): CanvasImageItem => ({
  id, type: 'image', src, fileName, x: 0, y: 0, width: 10, height: 10, rotation: 0, scaleX: 1, scaleY: 1, zIndex: 0, locked: false
})

const readBlobBytes = async (blob: Blob): Promise<number[]> =>
  Array.from(new Uint8Array(await (blob as Blob & { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer()))

function renderBridge(items: CanvasImageItem[], listen = true) {
  const notifyError = vi.fn()
  const hook = renderHook(() => useCanvasBridgeActions({
    canvasId: 'fixture', projectName: 'fixture', items, groups: [],
    notifySuccess: vi.fn(), notifyError, extractPromptTextFromCanvasItems: () => '',
    renderCanvasItemsImageDataUrl: vi.fn(async () => ''), renderCanvasItemsSvgMarkup: vi.fn(async () => '')
  }))
  const events: CustomEvent[] = []
  const listener = (event: Event) => { events.push(event as CustomEvent) }
  if (listen) window.addEventListener('send-to-agent', listener)
  const stop = () => window.removeEventListener('send-to-agent', listener)
  return { hook, notifyError, events, stop }
}

const attachmentEvents = (events: CustomEvent[]) =>
  events.filter(event => event.type === 'send-to-agent' && event.detail.attachment)

describe('canvas bridge blob image hand-off', () => {
  it('hands a borrowed blob to the receiver as a transient Blob; no URL is created and the bytes survive owner release', async () => {
    vi.useFakeTimers()
    const fixture = installBlobFixture()
    const registry = new CanvasImageObjectUrlRegistry()
    const owner = registry.create('owner', fixture.blob)
    expect(owner).not.toBeNull()
    if (!owner) throw new Error('Failed to create fixture owner')
    fixture.create.mockClear()
    const item = imageItem('image', owner.url, 'synthetic.png')
    const bridge = renderBridge([item])
    try {
      let scheduled: boolean | undefined
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent([item]) })
      expect(scheduled).toBe(true)
      expect(fixture.fetchMock).toHaveBeenCalledOnce()
      expect(fixture.fetchMock.mock.calls[0][0]).toBe(owner.url)
      expect(fixture.revoke).not.toHaveBeenCalled()
      expect(fixture.create).not.toHaveBeenCalled()

      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      const delivered = attachmentEvents(bridge.events)[0]?.detail
      const attachment = delivered.attachment as { url?: string; fileName?: string; mimeType?: string; sizeBytes?: number }
      expect(attachment.url).toBe('')
      expect(attachment.fileName).toBe('synthetic.png')
      expect(attachment.mimeType).toBe('image/png')
      expect(attachment.sizeBytes).toBe(4)
      expect(delivered.attachmentBlob).toBeInstanceOf(Blob)
      expect(await readBlobBytes(delivered.attachmentBlob)).toEqual([1, 2, 3, 4])
      expect(Object.hasOwn(attachment, 'attachmentBlob')).toBe(false)
      // No object URL is created for the hand-off, so there is nothing to leak or expire.
      expect(fixture.create).not.toHaveBeenCalled()
      expect(fixture.revoke).not.toHaveBeenCalled()

      owner.revoke()
      expect(fixture.revoke).toHaveBeenCalledExactlyOnceWith(owner.url)
      // The owner released the source URL; the delivered Blob still holds the bytes.
      expect(await readBlobBytes(delivered.attachmentBlob)).toEqual([1, 2, 3, 4])
      expect(bridge.notifyError).not.toHaveBeenCalled()
    } finally {
      bridge.stop()
      bridge.hook.unmount()
      owner.revoke()
    }
  })

  it('hands off eight blob images as transient Blobs without any data URL, base64 string or object URL', async () => {
    vi.useFakeTimers()
    const fixture = installBlobFixture()
    const items: CanvasImageItem[] = []
    for (let index = 1; index <= 8; index += 1) {
      const src = `blob:eight-${index}`
      fixture.allocated.set(src, blobOf([index, index + 10, index + 20]))
      items.push(imageItem(`image-${index}`, src, `shot-${index}.png`))
    }
    const readAsDataURL = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    const bridge = renderBridge(items)
    try {
      let scheduled: boolean | undefined
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent(items) })
      expect(scheduled).toBe(true)
      expect(fixture.fetchMock).toHaveBeenCalledTimes(8)
      expect(readAsDataURL).not.toHaveBeenCalled()
      expect(fixture.create).not.toHaveBeenCalled()

      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      const delivered = attachmentEvents(bridge.events).map(event => event.detail)
      expect(delivered).toHaveLength(8)
      const serialized = JSON.stringify(delivered.map(detail => detail.attachment))
      expect(serialized).not.toContain('data:')
      expect(serialized).not.toContain('base64')
      for (let index = 0; index < delivered.length; index += 1) {
        const attachment = delivered[index].attachment
        expect(attachment.url).toBe('')
        expect(attachment.fileName).toBe(`shot-${index + 1}.png`)
        expect(Object.hasOwn(attachment, 'attachmentBlob')).toBe(false)
        expect(delivered[index].attachmentBlob).toBeInstanceOf(Blob)
        expect(await readBlobBytes(delivered[index].attachmentBlob)).toEqual([index + 1, index + 11, index + 21])
      }
      expect(fixture.create).not.toHaveBeenCalled()
      expect(fixture.revoke).not.toHaveBeenCalled()
      expect(bridge.notifyError).not.toHaveBeenCalled()
    } finally {
      bridge.stop()
      bridge.hook.unmount()
    }
  })

  it('creates no object URL when a blob image cannot be read, and a retry delivers without leaks', async () => {
    vi.useFakeTimers()
    const fixture = installBlobFixture()
    const items = [
      imageItem('first', 'blob:retry-first', 'first.png'),
      imageItem('second', 'blob:retry-second', 'second.png')
    ]
    fixture.allocated.set('blob:retry-first', blobOf([1]))
    fixture.allocated.set('blob:retry-second', blobOf([2]))
    const bridge = renderBridge(items)
    try {
      const succeedingFetch = fixture.respond
      fixture.fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        if (String(input) === 'blob:retry-second') throw new Error('read failed')
        return succeedingFetch(input)
      })
      let scheduled: boolean | undefined
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent(items) })
      expect(scheduled).toBe(false)
      expect(bridge.notifyError).toHaveBeenCalledWith('canvas.send_to_agent_failed')
      expect(fixture.create).not.toHaveBeenCalled()
      expect(fixture.revoke).not.toHaveBeenCalled()
      expect(bridge.events).toEqual([])

      fixture.fetchMock.mockImplementation(succeedingFetch)
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent(items) })
      expect(scheduled).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      const delivered = attachmentEvents(bridge.events).map(event => event.detail)
      expect(delivered).toHaveLength(2)
      expect(delivered.every(detail => detail.attachmentBlob instanceof Blob)).toBe(true)
      expect(delivered.every(detail => detail.attachment.url === '')).toBe(true)
      expect(fixture.create).not.toHaveBeenCalled()
      expect(bridge.notifyError).toHaveBeenCalledTimes(1)
    } finally {
      bridge.stop()
      bridge.hook.unmount()
    }
  })

  it('fails the send on a one-shot read error and never falls back to the data URL path', async () => {
    vi.useFakeTimers()
    const fixture = installBlobFixture()
    fixture.allocated.set('blob:oneshot', blobOf([1, 2, 3]))
    const item = imageItem('oneshot', 'blob:oneshot', 'oneshot.png')
    const readAsDataURL = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    const bridge = renderBridge([item])
    try {
      // The first read fails once; a second fetch (the old materializer) would have succeeded.
      fixture.fetchMock.mockRejectedValueOnce(new Error('one-shot read failure'))
      let scheduled: boolean | undefined
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent([item]) })
      expect(scheduled).toBe(false)
      expect(bridge.notifyError).toHaveBeenCalledWith('canvas.send_to_agent_failed')
      expect(fixture.fetchMock).toHaveBeenCalledTimes(1)
      expect(readAsDataURL).not.toHaveBeenCalled()
      expect(fixture.create).not.toHaveBeenCalled()
      expect(bridge.events).toEqual([])

      // A response that is not ok is a failed read too, not a reason to build a data URL.
      fixture.fetchMock.mockImplementationOnce(async () => ({ ok: false, blob: async () => fixture.blob }))
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent([item]) })
      expect(scheduled).toBe(false)
      expect(fixture.fetchMock).toHaveBeenCalledTimes(2)
      expect(readAsDataURL).not.toHaveBeenCalled()
      expect(fixture.create).not.toHaveBeenCalled()
      expect(bridge.events).toEqual([])
    } finally {
      bridge.stop()
      bridge.hook.unmount()
    }
  })

  it('refuses an oversized Blob without falling back to a base64 data URL', async () => {
    vi.useFakeTimers()
    const fixture = installBlobFixture()
    const oversized = blobOf([1], 'image/png')
    Object.defineProperty(oversized, 'size', { value: CHAT_PATHLESS_ATTACHMENT_MAX_BYTES + 1 })
    fixture.allocated.set('blob:oversized', oversized)
    const item = imageItem('oversized', 'blob:oversized', 'oversized.png')
    const readAsDataURL = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    const bridge = renderBridge([item])
    try {
      let scheduled: boolean | undefined
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent([item]) })
      expect(scheduled).toBe(false)
      expect(bridge.notifyError).toHaveBeenCalledWith('canvas.send_to_agent_failed')
      expect(fixture.fetchMock).toHaveBeenCalledOnce()
      expect(readAsDataURL).not.toHaveBeenCalled()
      expect(fixture.create).not.toHaveBeenCalled()
      expect(bridge.events).toEqual([])
    } finally {
      bridge.stop()
      bridge.hook.unmount()
    }
  })

  it('keeps the old data URL path for blob images the managed store cannot hold or whose type disagrees', async () => {
    const fixture = installBlobFixture()
    const items = [
      imageItem('vector', 'blob:vector', 'vector.svg'),
      imageItem('mismatch', 'blob:mismatch', 'photo.png')
    ]
    fixture.allocated.set('blob:vector', blobOf([1, 2, 3], 'image/svg+xml'))
    fixture.allocated.set('blob:mismatch', blobOf([4, 5, 6], 'image/jpeg'))
    const bridge = renderBridge(items)
    try {
      let scheduled: boolean | undefined
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent(items) })
      expect(scheduled).toBe(true)
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)) })
      const delivered = attachmentEvents(bridge.events).map(event => event.detail)
      expect(delivered).toHaveLength(2)
      for (const detail of delivered) {
        expect(detail.attachment.url.startsWith('data:')).toBe(true)
        expect('attachmentBlob' in detail).toBe(false)
      }
      expect(delivered[0].attachment.url).toContain('data:image/svg+xml')
      expect(delivered[1].attachment.url).toContain('data:image/jpeg')
      expect(fixture.create).not.toHaveBeenCalled()
      expect(bridge.notifyError).not.toHaveBeenCalled()
    } finally {
      bridge.stop()
      bridge.hook.unmount()
    }
  })

  it('dispatches the transient Blob to nobody without throwing or creating any URL when no receiver listens', async () => {
    vi.useFakeTimers()
    const fixture = installBlobFixture()
    fixture.allocated.set('blob:nobody', blobOf([7, 8]))
    const item = imageItem('nobody', 'blob:nobody', 'nobody.png')
    const bridge = renderBridge([item], false)
    try {
      let scheduled: boolean | undefined
      await act(async () => { scheduled = await bridge.hook.result.current.handleSendCanvasItemsToAgent([item]) })
      expect(scheduled).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(fixture.create).not.toHaveBeenCalled()
      expect(fixture.revoke).not.toHaveBeenCalled()
      expect(bridge.notifyError).not.toHaveBeenCalled()
    } finally {
      bridge.stop()
      bridge.hook.unmount()
    }
  })
})
