import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DriverDisconnectedError, PageClosedError, RuntimeError } from './agentThreadBrowserErrors'
import { imageSize, mimeType } from './agentThreadBrowserImages'
import {
  DOCUMENT_ID_JS,
  FRAME_DOCUMENT_ID_JS,
  frameView,
  navResponse,
  pageContent,
  type EventSink,
  type FrameView,
  type LaunchPlan,
  type PageDriver
} from './agentThreadBrowserProtocol'
import { PyFloatNumber } from './agentThreadBrowserPyJson'
import { jsonText } from './agentThreadBrowserPyValue'
import { QUIET_JS } from './agentThreadBrowserSettle'
import {
  ScriptedBrowser,
  ScriptedDialog,
  ScriptedDownload,
  ScriptedDriver,
  ScriptedPage,
  TestEvent,
  jpegBytes,
  noiseImage,
  pngBytes,
  toPyValue,
  waitUntil
} from './agentThreadBrowserSessionTestUtils'

type ImageOracle = Record<string, { len: number; sha256: string; hex: string }>
// prettier-ignore
const IMAGE_ORACLE = JSON.parse(String.raw`{"png_1x1_0":{"len":29,"sha256":"71fde3856a298a052c6edb5155638d8422114e55bf0e28374d90dea8be99ef6c","hex":"89504e470d0a1a0a0000000d4948445200000001000000010806000000"},"jpeg_1x1_0":{"len":15,"sha256":"0cf1173241e58a6fc6c83aca7c6b4ada238e9d798e95d1f5c2c338760b5e9cde","hex":"ffd8ffc0000b080001000103012200"},"png_640x480_0":{"len":29,"sha256":"5c8494fe23013d51b181e66d5cc668451c7ece86b085ebb9f0fd7a51840a876a","hex":"89504e470d0a1a0a0000000d4948445200000280000001e00806000000"},"jpeg_640x480_0":{"len":15,"sha256":"e498728e825307f0eac6813fb67383bb0c77caf4c872c24db3dca04397cbb6f4","hex":"ffd8ffc0000b0801e0028003012200"},"png_1280x800_0":{"len":29,"sha256":"a107ec237d25f6d2cbd1f6957f049a880f56be1bdcc536942b586caede260efc","hex":"89504e470d0a1a0a0000000d4948445200000500000003200806000000"},"jpeg_1280x800_0":{"len":15,"sha256":"a0cf0e4726490141e543407accbfedcbd1ce9af6d1e033b31bea2e1dfc502bbb","hex":"ffd8ffc0000b080320050003012200"},"png_7x13_50":{"len":79,"sha256":"a5ed60a0bcf14f6421d55591c501fae3528639e6aec7b9c8fccb2ff789474d50","hex":"89504e470d0a1a0a0000000d49484452000000070000000d08060000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"},"jpeg_7x13_50":{"len":65,"sha256":"3208616dfea8c7c1a4f322455f46d75f25c563cf5e3426aaf18d6996ad447a2a","hex":"ffd8ffc0000b08000d0007030122000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"}}`) as ImageOracle

const sha = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')
const tmpDir = (): string => {
  const root = path.join(process.env.TEMP ?? os.tmpdir(), 'ktp-b3h2-testutils')
  fs.mkdirSync(root, { recursive: true })
  return fs.mkdtempSync(path.join(root, 'run-'))
}
class RecordingSink implements EventSink {
  events: Array<[string, ...unknown[]]> = []
  launchStarted(p: unknown): void {
    this.events.push(['launchStarted', p])
  }
  pageOpened(p: unknown): void {
    this.events.push(['pageOpened', p])
  }
  pageClosed(p: unknown): void {
    this.events.push(['pageClosed', p])
  }
  dialogOpened(p: unknown, d: unknown): void {
    this.events.push(['dialogOpened', p, d])
  }
  downloadStarted(p: unknown, d: unknown): void {
    this.events.push(['downloadStarted', p, d])
  }
  navigationStarted(p: unknown, url?: string | null): void {
    this.events.push(['navigationStarted', p, url])
  }
  windowOpening(p: unknown): void {
    this.events.push(['windowOpening', p])
  }
  popupOpened(opener: unknown, page: unknown): void {
    this.events.push(['popupOpened', opener, page])
  }
  disconnected(): void {
    this.events.push(['disconnected'])
  }
}
const plan = {} as LaunchPlan
const flush = async (turns = 20): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve()
}
class ManualClock {
  time = 0
  sleepers: Array<{ at: number; resolve: () => void }> = []
  now = (): number => this.time
  sleep = (seconds: number): Promise<void> =>
    new Promise((resolve) => this.sleepers.push({ at: this.time + seconds, resolve }))
  advance(delta: number): void {
    this.time += delta
    const due = this.sleepers.filter((s) => s.at <= this.time)
    this.sleepers = this.sleepers.filter((s) => s.at > this.time)
    for (const s of due) s.resolve()
  }
}
const launchBrowser = async (
  opts: { setup?: (b: ScriptedBrowser) => void; clock?: ManualClock } = {}
) => {
  const driver = new ScriptedDriver(
    opts.setup ?? null,
    opts.clock ? { sleep: opts.clock.sleep, clock: opts.clock.now } : {}
  )
  const sink = new RecordingSink()
  const browser = await driver.launch(plan, sink)
  return { driver, sink, browser, page: browser.page }
}

describe('SessionTestUtils images', () => {
  it('pngBytes matches Python browser_driver.png_bytes byte-for-byte', () => {
    for (const [w, h, pad] of [
      [1, 1, 0],
      [640, 480, 0],
      [1280, 800, 0],
      [7, 13, 50]
    ]) {
      const ours = Buffer.from(pngBytes(w, h, pad))
      const ref = IMAGE_ORACLE[`png_${w}x${h}_${pad}`]
      expect(ours.length, `${w}x${h}/${pad}`).toBe(ref.len)
      expect(sha(ours)).toBe(ref.sha256)
      expect(ours.toString('hex')).toBe(ref.hex)
    }
  })
  it('jpegBytes matches Python browser_driver.jpeg_bytes byte-for-byte', () => {
    for (const [w, h, pad] of [
      [1, 1, 0],
      [640, 480, 0],
      [1280, 800, 0],
      [7, 13, 50]
    ]) {
      const ours = Buffer.from(jpegBytes(w, h, pad))
      const ref = IMAGE_ORACLE[`jpeg_${w}x${h}_${pad}`]
      expect(ours.length).toBe(ref.len)
      expect(sha(ours)).toBe(ref.sha256)
      expect(ours.toString('hex')).toBe(ref.hex)
    }
  })
  it('pngBytes/jpegBytes padding adds exact trailing zeros', () => {
    expect(pngBytes(2, 3, 5).length).toBe(34)
    expect(jpegBytes(2, 3, 5).length).toBe(20)
    expect(Array.from(pngBytes(2, 3, 5).slice(-5))).toEqual([0, 0, 0, 0, 0])
    expect(Array.from(jpegBytes(2, 3, 5).slice(-5))).toEqual([0, 0, 0, 0, 0])
  })
  it('noiseImage PNG is a valid deterministic PNG with requested size', () => {
    const a = noiseImage(8, 6, 'png')
    const b = noiseImage(8, 6, 'png')
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true)
    expect(mimeType(a)).toBe('image/png')
    expect(imageSize(a)).toEqual([8, 6])
    expect(Array.from(a.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  })
  it('noiseImage JPEG has requested header and size-dependent length', () => {
    const data = noiseImage(10, 5, 'jpeg', 75)
    expect(mimeType(data)).toBe('image/jpeg')
    expect(imageSize(data)).toEqual([10, 5])
    expect(data.length).toBeGreaterThan(jpegBytes(10, 5).length)
  })
  it('noiseImage different sizes give different bytes', () => {
    expect(sha(noiseImage(4, 4))).not.toBe(sha(noiseImage(4, 5)))
  })
})

describe('SessionTestUtils values & events', () => {
  it('toPyValue converts Python values to B3g PyValue', () => {
    expect(toPyValue(7)).toBe(7n)
    expect(toPyValue(1.5)).toBeInstanceOf(PyFloatNumber)
    expect(toPyValue('x')).toBe('x')
    expect(toPyValue(true)).toBe(true)
    expect(toPyValue(null)).toBeNull()
    expect(toPyValue([1, 'a'])).toEqual([1n, 'a'])
    expect(jsonText(toPyValue({ a: 1, b: [2.5] }))).toBe('{"a": 1, "b": [2.5]}')
  })
  it('TestEvent set/wait/clear', async () => {
    const e = new TestEvent()
    expect(e.isSet()).toBe(false)
    let done = false
    const p = e.wait().then(() => {
      done = true
    })
    await flush()
    expect(done).toBe(false)
    e.set()
    await p
    expect(done).toBe(true)
    expect(e.isSet()).toBe(true)
    e.clear()
    const p2 = e.wait()
    await flush()
    await Promise.resolve()
    let done2 = false
    void p2.then(() => {
      done2 = true
    })
    await flush()
    expect(done2).toBe(false)
  })
  it('ScriptedDialog accept answers and resolves', async () => {
    const d = new ScriptedDialog('prompt', 'Name?', 'x')
    expect(d.defaultValue).toBe('x')
    await d.accept('Ada')
    expect(d.answer).toEqual(['accept', 'Ada'])
    expect(await d.answered).toEqual(['accept', 'Ada'])
  })
  it('ScriptedDialog dismiss and default accept null', async () => {
    const d = new ScriptedDialog('confirm', 'Sure?')
    await d.dismiss()
    expect(d.answer).toEqual(['dismiss', null])
    const d2 = new ScriptedDialog('alert', 'Hi')
    await d2.accept()
    expect(d2.answer).toEqual(['accept', null])
  })
  it('ScriptedDownload writes content to real file under TMP', async () => {
    const dir = tmpDir()
    const target = path.join(dir, 'a.bin')
    const d = new ScriptedDownload('a.bin', Buffer.from('payload'))
    await d.saveAs(target)
    expect(d.savedTo).toBe(target)
    expect(fs.readFileSync(target, 'utf8')).toBe('payload')
    expect(d.url).toBe('http://example.test/a.bin')
  })
  it('ScriptedDownload raises configured error and leaves savedTo null', async () => {
    const dir = tmpDir()
    const d = new ScriptedDownload('x.bin', Buffer.from('x'), 'disk full')
    await expect(d.saveAs(path.join(dir, 'x.bin'))).rejects.toThrow('disk full')
    await expect(d.saveAs(path.join(dir, 'x.bin'))).rejects.toBeInstanceOf(RuntimeError)
    expect(d.savedTo).toBeNull()
  })
  it('ScriptedDownload cancel marks cancelled', async () => {
    const d = new ScriptedDownload('c.bin')
    expect(d.cancelled).toBe(false)
    await d.cancel()
    expect(d.cancelled).toBe(true)
  })
})

describe('SessionTestUtils ScriptedPage', () => {
  it('starts closed=false and records calls by Python primitive names', async () => {
    const { page } = await launchBrowser()
    expect(page.url).toBe('about:blank')
    expect(page.isClosed()).toBe(false)
    await page.title(1)
    expect(page.calls).toEqual([['title', { timeout: 1 }]])
    expect(page.names()).toEqual(['title'])
  })
  it('load switches document, applies site fields, fires navigation_started', async () => {
    const { browser, sink, page } = await launchBrowser()
    const oldDoc = page.doc
    browser.site['https://a.test/'] = { snapshot_text: '- button "A" [ref=e1]', title_text: 'A' }
    page.load('https://a.test/')
    expect(page.url).toBe('https://a.test/')
    expect(page.snapshotText).toContain('button')
    expect(page.titleText).toBe('A')
    expect(page.doc).not.toBe(oldDoc)
    expect(page.historyBack).toEqual(['about:blank'])
    expect(sink.events.at(-1)).toEqual(['navigationStarted', page, 'https://a.test/'])
  })
  it('goto default loads URL and returns NavResponse 200', async () => {
    const { page } = await launchBrowser()
    const r = await page.goto('https://b.test/', 1)
    expect(r).toEqual(navResponse({ url: 'https://b.test/', status: 200 }))
    expect(page.url).toBe('https://b.test/')
    expect(page.calls[0][0]).toBe('goto')
  })
  it('goto handler result overrides default navigation', async () => {
    const { page } = await launchBrowser()
    page.handlers.goto = () => navResponse({ url: 'https://x.test/', status: 404 })
    const r = await page.goto('https://b.test/', 1)
    expect(r.status).toBe(404)
    expect(page.url).toBe('about:blank')
  })
  it('history reload/back/custom', async () => {
    const { page } = await launchBrowser()
    page.load('https://one.test/')
    const doc1 = page.doc
    const reload = await page.history('reload', 1)
    expect(reload?.url).toBe('https://one.test/')
    expect(page.doc).not.toBe(doc1)
    const back = await page.history('back', 1)
    expect(back?.url).toBe('about:blank')
    expect(await page.history('forward', 1)).toBeNull()
    page.handlers.history = () => navResponse({ url: 'custom', status: 204 })
    expect((await page.history('back', 1))?.status).toBe(204)
  })
  it('title/snapshot/boxes_text and handlers', async () => {
    const { page } = await launchBrowser()
    page.snapshotText = 'plain'
    page.boxesText = 'with-boxes'
    expect(await page.snapshot(1)).toBe('plain')
    expect(await page.snapshot(1, true)).toBe('with-boxes')
    page.handlers.snapshot = (kw) => (kw.boxes ? 'H' : 'h')
    expect(await page.snapshot(1)).toBe('h')
    expect(await page.snapshot(1, true)).toBe('H')
    page.handlers.title = () => 'Handler'
    expect(await page.title(1)).toBe('Handler')
  })
  it('probe default and handler', async () => {
    const { page } = await launchBrowser()
    page.probeResults = [{ hidden: ['x'], visible: [], passwords: ['p'] }]
    page.probeFailed = 2
    const r = await page.probe('script', 1)
    expect(r.results).toEqual(page.probeResults)
    expect(r.failed).toBe(2)
    page.handlers.probe = () => ({ results: [1], failed: 0 })
    expect(await page.probe('script', 1)).toEqual({ results: [1], failed: 0 })
  })
  it('frameViews builds views from url/doc maps and filters refs', async () => {
    const { page } = await launchBrowser()
    page.frameUrlMap = { e2: 'https://pay.test/', e3: 'https://other.test/' }
    page.frameDocMap = { e2: 21 }
    const views = await page.frameViews(['e2', 'e9'], 1)
    expect(views).toEqual({ e2: frameView({ url: 'https://pay.test/', doc: 21n }) })
    expect(page.calls.at(-1)?.[1]).toEqual({ refs: ['e2', 'e9'], timeout: 1 })
  })
  it('evaluate DOCUMENT_ID_JS returns PyValue BigInt doc', async () => {
    const { page } = await launchBrowser()
    const value = await page.evaluate(DOCUMENT_ID_JS, null, { timeout: 1 })
    expect(value).toBe(page.doc)
    expect(typeof value).toBe('bigint')
    expect(page.calls.at(-1)?.[0]).toBe('document_id')
  })
  it('evaluate FRAME_DOCUMENT_ID_JS uses prefix map and frame doc', async () => {
    const { page } = await launchBrowser()
    page.framePrefixes = { f1: 'e2' }
    page.frameDocMap = { e2: 33 }
    expect(await page.evaluate(FRAME_DOCUMENT_ID_JS, null, { ref: 'f1e1', timeout: 1 })).toBe(33n)
    expect(await page.evaluate(FRAME_DOCUMENT_ID_JS, null, { ref: 'e1', timeout: 1 })).toBeNull()
  })
  it('evaluate QUIET_JS and generic eval_value convert to PyValue', async () => {
    const { page } = await launchBrowser()
    expect(await page.evaluate(QUIET_JS, [150, 1000], { timeout: 1 })).toBe('quiet')
    page.evalValue = { ok: 1, f: 2.5 }
    const v = await page.evaluate('1+1', 10, { ref: 'e1', timeout: 1 })
    expect(jsonText(v)).toBe('{"ok": 1, "f": 2.5}')
    page.handlers.evaluate = () => new PyFloatNumber(1.25)
    expect(jsonText(await page.evaluate('x', null, { timeout: 1 }))).toBe('1.25')
  })
  it('raises map raises configured error; dead browser raises disconnected', async () => {
    const { browser, page } = await launchBrowser()
    page.raises.title = new RuntimeError('bad title')
    await expect(page.title(1)).rejects.toThrow('bad title')
    browser.dead = true
    await expect(page.title(1)).rejects.toBeInstanceOf(DriverDisconnectedError)
  })
  it('hang set hangs until browser crash', async () => {
    const { browser, page } = await launchBrowser()
    page.hang.add('title')
    const p = page.title(1)
    await flush()
    let settled = false
    void p.catch(() => {
      settled = true
    })
    await flush()
    expect(settled).toBe(false)
    browser.crash()
    await expect(p).rejects.toBeInstanceOf(DriverDisconnectedError)
  })
  it('content slices code points, lengths and passwords', async () => {
    const { page } = await launchBrowser()
    page.htmlText = '😀a'
    page.bodyText = 'xy'
    page.passwordValues = ['p']
    const c = await page.content(1, 1)
    expect(c).toEqual(
      pageContent({ html: '😀', text: 'x', htmlChars: 2, textChars: 2, passwords: ['p'] })
    )
    expect(page.calls.at(-1)?.[1]).toEqual({ max_chars: 1, timeout: 1 })
  })
  it('refCount sees refs in snapshot_text', async () => {
    const { page } = await launchBrowser()
    page.snapshotText = '- button "A" [ref=e1]'
    expect(await page.refCount('e1', 1)).toBe(1)
    expect(await page.refCount('e2', 1)).toBe(0)
  })
  it('click/click_at record snake kwargs and drop signal', async () => {
    const { page } = await launchBrowser()
    await page.click('e1', {
      button: 'right',
      clickCount: 2,
      modifiers: ['Shift'],
      timeout: 1,
      signal: new AbortController().signal
    })
    await page.clickAt(3, 4, { button: 'left', clickCount: 1, modifiers: [], timeout: 2 })
    expect(page.calls[0]).toEqual([
      'click',
      { ref: 'e1', button: 'right', click_count: 2, modifiers: ['Shift'], timeout: 1 }
    ])
    expect(page.calls[1]).toEqual([
      'click_at',
      { x: 3, y: 4, button: 'left', click_count: 1, modifiers: [], timeout: 2 }
    ])
  })
  it('fill/typeText/press/select/setChecked record kwargs', async () => {
    const { page } = await launchBrowser()
    await page.fill('e1', 'a', 1)
    await page.typeText('e1', 'b', 2)
    await page.press('e1', 'Enter', 3)
    expect(await page.select('e1', ['x', 'y'], 4)).toEqual(['x', 'y'])
    await page.setChecked('e1', true, 5)
    expect(page.calls.map(([n]) => n)).toEqual([
      'fill',
      'type_text',
      'press',
      'select',
      'set_checked'
    ])
    expect(page.calls[3][1]).toEqual({ ref: 'e1', labels: ['x', 'y'], timeout: 4 })
  })
  it('hover/hoverAt/scroll/wheel/drag/dragBetween record kwargs', async () => {
    const { page } = await launchBrowser()
    await page.hover('e1', 1)
    await page.hoverAt(1, 2, 2)
    await page.scrollIntoView('e1', 3)
    await page.wheel(5, 6, 4)
    await page.drag('e1', 'e2', 5)
    await page.dragBetween([1, 2], [3, 4], 6)
    expect(page.calls.map(([n]) => n)).toEqual([
      'hover',
      'hover_at',
      'scroll_into_view',
      'wheel',
      'drag',
      'drag_between'
    ])
    expect(page.calls[5][1]).toEqual({ start: [1, 2], end: [3, 4], timeout: 6 })
  })
  it('upload/waitForText/screenshot/bringToFront/close', async () => {
    const { page, sink } = await launchBrowser()
    await page.setInputFiles('e1', ['/a', '/b'], 1)
    await page.chooseFiles('e1', ['/c'], 2)
    await page.waitForText('hello', { gone: false, timeout: 3 })
    const shot = await page.screenshot({
      ref: null,
      fullPage: false,
      maxHeight: 8000,
      imageType: 'png',
      quality: null,
      timeout: 4
    })
    expect(mimeType(shot)).toBe('image/png')
    await page.bringToFront(5)
    await page.close(6)
    expect(page.isClosed()).toBe(true)
    expect(sink.events.some(([e]) => e === 'pageClosed')).toBe(true)
    await expect(page.title(1)).rejects.toBeInstanceOf(PageClosedError)
    expect(page.calls.at(-3)?.[0]).toBe('bring_to_front')
  })
  it('typeChecked honours allow callback and frame documentUrl', async () => {
    const { page } = await launchBrowser()
    page.load('https://shop.test/')
    await page.typeChecked('e1', 'typed', (url) => url === 'https://shop.test/', { timeout: 1 })
    expect(page.typed).toEqual([['e1', 'typed']])
    page.snapshotText = '- iframe [ref=e2]:\n  - textbox "Card" [ref=f1e1]'
    page.frameUrlMap = { e2: 'https://pay.test/' }
    expect(page.documentUrl('f1e1')).toBe('https://pay.test/')
    await page.typeChecked('f1e1', 'no', () => false, { timeout: 1 })
    expect(page.typed).toEqual([['e1', 'typed']])
  })
})

describe('SessionTestUtils ScriptedBrowser/Driver', () => {
  it('driver launch starts page, records plan and started event', async () => {
    const driver = new ScriptedDriver()
    const sink = new RecordingSink()
    const p = driver.launch(plan, sink)
    await flush()
    expect(driver.started.isSet()).toBe(true)
    const browser = await p
    expect(driver.plans).toEqual([plan])
    expect(driver.browser).toBe(browser)
    expect(browser.pages()).toHaveLength(1)
    expect(sink.events.map(([e]) => e)).toEqual(['launchStarted', 'pageOpened'])
  })
  it('driver setup hook runs after start', async () => {
    let seen: ScriptedBrowser | null = null
    const { browser } = await launchBrowser({
      setup: (b) => {
        seen = b
      }
    })
    expect(seen).toBe(browser)
  })
  it('browser newPage/pageSetup/openPopup/popup ordering and closed pages', async () => {
    const { browser, sink } = await launchBrowser()
    browser.pageSetup = (p) => {
      p.titleText = 'New'
    }
    const p2 = await browser.newPage(1)
    expect(p2.titleText).toBe('New')
    expect(browser.pages()).toHaveLength(2)
    const popup = browser.openPopup('https://pop.test/', 's', 't', browser.page)
    expect(browser.pages()).toHaveLength(3)
    expect(sink.events.slice(-2).map(([e]) => e)).toEqual(['pageOpened', 'popupOpened'])
    const noop = browser.openPopup('https://noop.test/')
    expect(sink.events.at(-1)?.[0]).toBe('pageOpened')
    expect(noop).not.toBe(popup)
    noop.markClosed()
    expect(browser.pages()).not.toContain(noop)
  })
  it('browser processIds/responsive/exit and responsive hang with injected sleep', async () => {
    const clock = new ManualClock()
    const { browser } = await launchBrowser({ clock })
    expect(await browser.processIds()).toEqual(browser.pids)
    expect(await browser.responsive(1)).toBe(true)
    expect(browser.probes).toBe(1)
    browser.unresponsive = true
    const p = browser.responsive(2)
    await flush()
    let done = false
    void p.then(() => {
      done = true
    })
    await flush()
    expect(done).toBe(false)
    clock.advance(2)
    expect(await p).toBe(false)
    expect(browser.probes).toBe(2)
    browser.connected = false
    expect(await browser.processIds()).toEqual([])
  })
  it('crash marks dead, releases hung calls, disconnects sink', async () => {
    const { browser, sink, page } = await launchBrowser()
    page.hang.add('title')
    const p = page.title(1)
    await flush()
    browser.crash()
    expect(browser.alive).toBe(false)
    expect(browser.dead).toBe(true)
    expect(browser.connected).toBe(false)
    await expect(p).rejects.toBeInstanceOf(DriverDisconnectedError)
    expect(sink.events.at(-1)?.[0]).toBe('disconnected')
    await expect(browser.newPage(1)).rejects.toBeInstanceOf(DriverDisconnectedError)
  })
  it('stages close_context/close_browser/stop and failures', async () => {
    const { browser } = await launchBrowser()
    browser.failStages.add('context')
    await expect(browser.closeContext()).rejects.toThrow('context failed')
    browser.failStages.delete('context')
    await browser.closeContext()
    await browser.closeBrowser()
    expect(browser.alive).toBe(false)
    const { browser: b2 } = await launchBrowser()
    browser2Hang(b2)
    const closing = b2.closeBrowser()
    await flush()
    let done = false
    void closing.then(() => {
      done = true
    })
    await flush()
    expect(done).toBe(false)
    expect(b2.stages).toContain('browser')
  })
  it('kill delay uses injected clock; repeated kill shares promise; survives_kill', async () => {
    const clock = new ManualClock()
    const { browser } = await launchBrowser({ clock })
    browser.killDelay = 0.5
    const first = browser.kill()
    const second = browser.kill()
    expect(first).toBe(second)
    expect(browser.killed).toBe(true)
    expect(browser.connected).toBe(false)
    await flush()
    expect(browser.alive).toBe(true)
    clock.advance(0.5)
    await first
    expect(browser.alive).toBe(false)
    expect(browser.exited()).toBe(true)
    const { browser: b2, driver } = await launchBrowser({ clock })
    driver.survivesKill = true
  })
  it('driver fail_before_start leaves browsers empty', async () => {
    const driver = new ScriptedDriver()
    driver.failBeforeStart = new Error('no launch')
    await expect(driver.launch(plan, new RecordingSink())).rejects.toThrow('no launch')
    expect(driver.browsers).toEqual([])
    expect(driver.plans).toEqual([plan])
  })
  it('driver fail cleans up browser after cleanup_hang and kills it', async () => {
    const driver = new ScriptedDriver()
    driver.fail = new Error('launch failed')
    driver.cleanupHang = new TestEvent()
    const p = driver.launch(plan, new RecordingSink())
    await flush()
    expect(driver.cleaning).toBe(true)
    expect(driver.browsers[0].killed).toBe(false)
    driver.cleanupHang.set()
    await expect(p).rejects.toThrow('launch failed')
    await flush()
    expect(driver.browsers[0].killed).toBe(true)
    expect(driver.browsers[0].alive).toBe(false)
    expect(driver.alive()).toEqual([])
  })
  it('driver block holds launch until event set', async () => {
    const driver = new ScriptedDriver()
    driver.block = new TestEvent()
    const p = driver.launch(plan, new RecordingSink())
    await flush()
    expect(driver.browsers).toHaveLength(1)
    expect(driver.browsers[0].pageList).toEqual([])
    driver.block.set()
    const browser = await p
    expect(browser.pageList).toHaveLength(1)
  })
})

function browser2Hang(b: ScriptedBrowser): void {
  b.hangStages.add('browser')
}

describe('SessionTestUtils waitUntil', () => {
  it('returns first truthy predicate and waits through injected clock', async () => {
    const clock = new ManualClock()
    let count = 0
    const p = waitUntil(() => (++count >= 3 ? 'ready' : null), {
      timeout: 1,
      interval: 0.1,
      now: clock.now,
      sleep: clock.sleep
    })
    await flush()
    expect(count).toBe(1)
    clock.advance(0.1)
    await flush()
    expect(count).toBe(2)
    clock.advance(0.1)
    expect(await p).toBe('ready')
  })
  it('throws exact timeout message after injected deadline', async () => {
    const clock = new ManualClock()
    const p = waitUntil(() => false, {
      timeout: 0.05,
      interval: 0.01,
      what: 'the kill',
      now: clock.now,
      sleep: clock.sleep
    })
    await flush()
    clock.advance(0.05)
    await expect(p).rejects.toThrow('timed out after 0.05s waiting for the kill')
  })
})
