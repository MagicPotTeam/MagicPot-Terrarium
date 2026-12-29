import { EventEmitter } from 'node:events'
import path from 'node:path'
import type { WebContents, WebFrameMain } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installKtPanelFrameNavigation } from './frameNavigation'
import { openKtPanelSite } from './panelProtocol'

vi.mock('electron', () => ({ protocol: {} }))

type Frame = { url: string; origin: string; parent: Frame | null; frameTreeNodeId: number }
const frame = (url: string, id: number, parent: Frame | null = null): Frame => ({
  url,
  origin: new URL(url).origin,
  parent,
  frameTreeNodeId: id
})
const roots = [path.resolve('panel-fixture')]
afterEach(() => vi.restoreAllMocks())

function setup() {
  const panel = openKtPanelSite({ roots })
  const main = frame('https://magicpot.invalid/', 1)
  const panelFrame = frame(panel.url, 2, main)
  const ordinary = frame('http://127.0.0.1:8188/', 3, main)
  const events = new EventEmitter()
  Object.assign(events, { mainFrame: { framesInSubtree: [main, panelFrame, ordinary] } })
  installKtPanelFrameNavigation(events as unknown as WebContents)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const navigate = (
    url: string,
    source?: Frame | null,
    event = 'will-frame-navigate',
    initiator?: Frame
  ) => {
    const preventDefault = vi.fn()
    events.emit(event, { url, frame: source, initiator, isMainFrame: false, preventDefault })
    return preventDefault
  }
  return { events, panel, main, panelFrame, ordinary, navigate }
}

describe('KT panel frame navigation', () => {
  it('blocks a panel leaving for a web page, inline document, local path or arbitrary scheme', () => {
    const { panelFrame, navigate, panel } = setup()
    for (const url of [
      'https://outside.invalid/',
      'http://127.0.0.1:8188/',
      'about:blank',
      'data:text/html,evil',
      'file:///secret',
      'local-media:///secret',
      'kt-panel://unknown/'
    ]) {
      expect(navigate(url, panelFrame), url).toHaveBeenCalledOnce()
    }
    panel.close()
  })

  it('permits reloading a live panel and preserves ordinary frame behavior even beside a panel', () => {
    const { panel, panelFrame, ordinary, navigate } = setup()
    expect(navigate(panel.url, panelFrame)).not.toHaveBeenCalled()
    for (const url of [
      'https://outside.invalid/',
      'http://127.0.0.1:8188/',
      'about:blank',
      'about:srcdoc',
      'data:text/html,ok'
    ]) {
      expect(navigate(url, ordinary), url).not.toHaveBeenCalled()
    }
    expect(navigate('file:///secret', ordinary)).toHaveBeenCalledOnce()
    panel.close()
  })

  it('applies the same restriction to server redirects and nested frames', () => {
    const { panel, panelFrame, ordinary, navigate } = setup()
    const nested = frame('about:blank', 4, panelFrame)
    expect(navigate('https://outside.invalid/', panelFrame, 'will-redirect')).toHaveBeenCalledOnce()
    expect(navigate(panel.url, panelFrame, 'will-redirect')).not.toHaveBeenCalled()
    expect(navigate('https://outside.invalid/', nested)).toHaveBeenCalledOnce()
    expect(navigate('https://outside.invalid/', ordinary, 'will-redirect')).not.toHaveBeenCalled()
    panel.close()
  })

  it('lets a frame the panel made load a document written into it, and nothing from outside', () => {
    const { panel, panelFrame, navigate } = setup()
    const app = frame('about:blank', 4, panelFrame)
    const inline = ['data:text/html,app', 'blob:null/1', 'about:blank', 'about:srcdoc']
    for (const url of inline) expect(navigate(url, app), url).not.toHaveBeenCalled()
    for (const url of ['https://outside.invalid/', 'file:///secret', 'http://127.0.0.1:8001/'])
      expect(navigate(url, app), url).toHaveBeenCalledOnce()
    // The panel's own frame stays on its page.
    for (const url of inline) expect(navigate(url, panelFrame), url).toHaveBeenCalledOnce()
    panel.close()
  })

  it('fails closed for a missing/detached target while a panel exists, but not for a known ordinary target', () => {
    const { panel, panelFrame, ordinary, navigate } = setup()
    expect(navigate(panel.url, panelFrame)).not.toHaveBeenCalled()
    expect(navigate('https://outside.invalid/', null)).toHaveBeenCalledOnce()
    expect(
      navigate('https://outside.invalid/', null, 'will-redirect', ordinary)
    ).toHaveBeenCalledOnce()
    expect(navigate('https://outside.invalid/', ordinary)).not.toHaveBeenCalled()
    const detached = Object.defineProperty({}, 'url', {
      get() {
        throw new Error('frame detached')
      }
    })
    expect(navigate('https://outside.invalid/', detached as Frame)).toHaveBeenCalledOnce()
    panel.close()
    expect(navigate('https://outside.invalid/', panelFrame)).toHaveBeenCalledOnce()
  })

  it('keeps ordinary behavior when no panel was ever loaded and leaves main-frame navigation to its existing policy', () => {
    const events = new EventEmitter()
    Object.assign(events, { mainFrame: { framesInSubtree: [] as WebFrameMain[] } })
    installKtPanelFrameNavigation(events as unknown as WebContents)
    const preventDefault = vi.fn()
    events.emit('will-frame-navigate', {
      url: 'https://outside.invalid/',
      isMainFrame: false,
      frame: null,
      preventDefault
    })
    events.emit('will-frame-navigate', {
      url: 'file:///anything',
      isMainFrame: true,
      frame: null,
      preventDefault
    })
    expect(preventDefault).not.toHaveBeenCalled()
  })
})
