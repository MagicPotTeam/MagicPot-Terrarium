import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { composerContent, leaveCanvasSendsToOwnPanel, takeCanvasSends } from './canvasSend'

const send = (detail?: Record<string, unknown>) =>
  window.dispatchEvent(new CustomEvent('send-to-agent', { detail }))

beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** What a panel that opens now would get. */
const taken = async (projectId = 'p') => {
  const take = vi.fn()
  const stop = takeCanvasSends(projectId, take)
  await vi.advanceTimersByTimeAsync(0)
  stop()
  return take.mock.calls.flatMap(([details]) => details)
}

describe('held canvas sends', () => {
  it('are handed over once, for their project only', async () => {
    send({ text: 'mine', targetScope: 'p.agent-2' })
    send({ text: 'unnamed' })
    send({ text: 'other', targetScope: 'pp.agent-1' })
    send()
    expect((await taken()).map((detail) => detail.text)).toEqual(['mine', 'unnamed'])
    expect(await taken()).toEqual([])
    expect(await taken('pp')).toEqual([])
  })

  it('do not turn up later', async () => {
    send({ text: 'old' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await taken()).toEqual([])
  })

  it('are forgotten when the present panel is shown', async () => {
    send({ text: 'before' })
    const leave = leaveCanvasSendsToOwnPanel()
    send({ text: 'while' })
    leave()
    expect(await taken()).toEqual([])
    send({ text: 'after' })
    expect(await taken()).toEqual([{ text: 'after' }])
  })
})

describe('composerContent', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        blob: async () => new Blob(['x'], { type: 'video/mp4' })
      }))
    )
  })

  it('reads every attachment in order and gives each a plain file name', async () => {
    const content = await composerContent([
      { attachment: { type: 'video', url: 'local-media:///v', fileName: 'C:\\clips\\v.mp4' } },
      {
        attachments: [{ type: 'file', url: 'local-media:///f', mimeType: 'text/plain' }],
        image: 'data:image/png;base64,eA=='
      },
      { text: 'one' },
      { text: 'two' }
    ])
    expect(content.text).toBe('one\ntwo')
    expect(content.files.map((file) => [file.name, file.type])).toEqual([
      ['v.mp4', 'video/mp4'],
      ['canvas-file-2.plain', 'text/plain'],
      ['canvas-image-3.mp4', 'video/mp4']
    ])
    expect(content.unreadable).toEqual([])
  })
})
