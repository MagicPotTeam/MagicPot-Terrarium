import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ktPanelComposerScript } from './composerBridge'

type Page = Awaited<ReturnType<typeof openPage>>

/**
 * A window with the bridge running in it. `addBox` draws a message box that behaves like the
 * page's: it takes a drop on its surroundings by preventing it, and draws the files later, added
 * to the list it had drawn when they were dropped.
 */
async function openPage() {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' })
  const { window } = dom
  const { document } = window
  const answers: unknown[] = []
  window.postMessage = ((message: unknown) => answers.push(message)) as typeof window.postMessage
  // The page's clock and timers are the test's.
  window.Date = Date as never
  window.setTimeout = ((run: () => void, ms: number) => setTimeout(run, ms)) as never
  window.clearTimeout = ((timer: number) => clearTimeout(timer)) as never
  window.eval(`
    window.DataTransfer = class {
      constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
    };
    window.DragEvent = class extends Event {
      constructor(type, init) { super(type, init); this.dataTransfer = init.dataTransfer; }
    };
  `)
  window.eval(ktPanelComposerScript())

  const drops: string[][] = []
  /** `shows` is what a file is listed as, and `after` how long that takes. */
  const addBox = (
    behaviour: 'takes' | 'ignores' | 'loses' = 'takes',
    { shows = (name: string) => name, after = 20 } = {}
  ) => {
    const area = document.createElement('div')
    area.setAttribute('data-test', 'v2-composer-area')
    area.innerHTML =
      '<div data-bottom-bar><div class="chips"></div><textarea data-region-start></textarea></div>'
    const root = area.firstElementChild as HTMLElement
    const chips = root.querySelector('.chips')!
    const box = root.querySelector('textarea')!
    const typed: string[] = []
    let attached: string[] = []
    box.addEventListener('input', () => typed.push(box.value))
    root.addEventListener('drop', (event) => {
      const names = (
        event as unknown as { dataTransfer: { files: File[] } }
      ).dataTransfer.files.map((file) => file.name)
      drops.push([...names])
      if (behaviour === 'ignores') return
      event.preventDefault()
      if (behaviour === 'loses') return
      const drawn = attached
      setTimeout(() => {
        attached = [...drawn, ...names.map(shows)]
        chips.replaceChildren(
          ...attached.map((name) => {
            const chip = document.createElement('span')
            chip.textContent = name
            return chip
          })
        )
      }, after)
    })
    document.body.append(area)
    return { area, box, typed, names: () => attached }
  }

  const typeOf = (name: string) =>
    name.endsWith('.txt') ? 'text/plain' : name.endsWith('.gif') ? 'image/gif' : 'image/png'
  const put = (
    id: string,
    { text = '', files = [] as string[] } = {},
    source: unknown = window
  ) => {
    window.dispatchEvent(
      new window.MessageEvent('message', {
        source: source as never,
        data: {
          type: 'magicpot:composer-put',
          id,
          text,
          files: files.map((name) => new window.File(['x'], name, { type: typeOf(name) }))
        }
      })
    )
  }
  const statuses = () => [...answers]
  return { dom, window, document, addBox, put, drops, statuses }
}

let page: Page

beforeEach(async () => {
  vi.useFakeTimers()
  page = await openPage()
})
afterEach(() => {
  page.dom.window.close()
  vi.useRealTimers()
})

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const result = (id: string, status: string) => ({
  type: 'magicpot:composer-result',
  id,
  status
})

describe('the script that fills the message box', () => {
  it('drops all files at once, keeps what was typed and sends nothing', async () => {
    const composer = page.addBox()
    composer.box.value = 'typed'
    const pressed = vi.fn()
    composer.box.addEventListener('keydown', pressed)
    page.put('1', { text: 'from canvas', files: ['a.png', 'b.png'] })
    await pass(200)
    expect(page.drops).toEqual([['a.png', 'b.png']])
    expect(composer.names()).toEqual(['a.png', 'b.png'])
    expect(composer.box.value).toBe('typed\nfrom canvas')
    expect(composer.typed).toEqual(['typed\nfrom canvas'])
    expect(page.statuses()).toEqual([result('1', 'placed')])
    expect(pressed).not.toHaveBeenCalled()
  })

  it('adds text to an empty box without a blank line, and text alone needs no drop', async () => {
    const composer = page.addBox()
    page.put('1', { text: 'only text' })
    await pass(200)
    expect(composer.box.value).toBe('only text')
    expect(page.drops).toEqual([])
    expect(page.statuses()).toEqual([result('1', 'placed')])
  })

  it('waits for one delivery to show before the next, so neither replaces the other', async () => {
    const composer = page.addBox()
    page.put('1', { files: ['a.png'] })
    page.put('2', { files: ['b.png'] })
    await pass(500)
    expect(composer.names()).toEqual(['a.png', 'b.png'])
    expect(page.statuses()).toEqual([result('1', 'placed'), result('2', 'placed')])
  })

  it('counts a name that is already attached', async () => {
    const composer = page.addBox()
    page.put('1', { files: ['a.png'] })
    await pass(200)
    page.put('2', { files: ['a.png'] })
    await pass(200)
    expect(composer.names()).toEqual(['a.png', 'a.png'])
    expect(page.statuses()).toEqual([result('1', 'placed'), result('2', 'placed')])
  })

  it('holds everything while there is no box, says so once, then puts it in as one', async () => {
    page.put('1', { files: ['a.png'], text: 'one' })
    page.put('2', { files: ['b.png'], text: 'two' })
    await pass(1900)
    expect(page.statuses()).toEqual([])
    await pass(200)
    expect(page.statuses()).toEqual([result('1', 'waiting'), result('2', 'waiting')])
    const composer = page.addBox()
    await pass(200)
    expect(page.drops).toEqual([['a.png', 'b.png']])
    expect(composer.box.value).toBe('one\ntwo')
    expect(page.statuses().slice(2)).toEqual([result('1', 'placed'), result('2', 'placed')])
  })

  it('does not report waiting when the box is only late', async () => {
    page.put('1', { files: ['a.png'] })
    await pass(500)
    page.addBox()
    await pass(3000)
    expect(page.statuses()).toEqual([result('1', 'placed')])
  })

  it('treats a disabled box, which drops files without a word, as none', async () => {
    const composer = page.addBox()
    composer.box.disabled = true
    page.put('1', { files: ['a.png'] })
    await pass(2100)
    expect(page.drops).toEqual([])
    expect(page.statuses()).toEqual([result('1', 'waiting')])
    composer.box.disabled = false
    await pass(200)
    expect(composer.names()).toEqual(['a.png'])
    expect(page.statuses().at(-1)).toEqual(result('1', 'placed'))
  })

  it('fails, and writes no text, when the box does not take the drop', async () => {
    const composer = page.addBox('ignores')
    page.put('1', { files: ['a.png'], text: 'note' })
    await pass(200)
    expect(composer.box.value).toBe('')
    expect(page.statuses()).toEqual([result('1', 'failed')])
  })

  it('fails when the files never show up, after ten seconds', async () => {
    page.addBox('loses')
    page.put('1', { files: ['a.png'] })
    await pass(9900)
    expect(page.statuses()).toEqual([])
    await pass(300)
    expect(page.statuses()).toEqual([result('1', 'failed')])
  })

  it('waits for pictures that take long to be drawn again', async () => {
    page.addBox('takes', { after: 9000 })
    page.put('1', { files: ['a.png', 'b.png'] })
    await pass(9500)
    expect(page.statuses()).toEqual([result('1', 'placed')])
  })

  const redrawn = (name: string) => name.replace(/(\.\w+)?$/, '.jpg')

  it.each([
    ['a picture drawn again as a JPEG', ['a.png'], redrawn],
    ['a picture without an extension', ['shot'], redrawn],
    ['two that end up with one name', ['a.png', 'a.jpg'], redrawn],
    ['those two the other way round', ['a.jpg', 'a.png'], redrawn],
    ['one of two drawn again', ['a.png', 'b.png'], (n: string) => (n === 'a.png' ? 'a.jpg' : n)]
  ])('knows %s', async (_name, files, shows) => {
    page.addBox('takes', { shows })
    page.put('1', { files })
    await pass(200)
    expect(page.statuses()).toEqual([result('1', 'placed')])
  })

  it.each([
    ['one entry stands for both a.png and a.jpg', ['a.png', 'a.jpg'], ['a.jpg']],
    ['a GIF turns up as a JPEG, which the page never does', ['a.gif'], ['a.jpg']],
    ['a text file turns up under another name', ['a.txt'], ['a.jpg']]
  ])('does not take it that %s', async (_name, files, listed) => {
    let next = 0
    page.addBox('takes', { shows: () => listed[next++] ?? '' })
    page.put('1', { files })
    await pass(10_200)
    expect(page.statuses()).toEqual([result('1', 'failed')])
  })

  it('uses the box the user wrote in last', async () => {
    const first = page.addBox()
    const second = page.addBox()
    second.box.dispatchEvent(new page.window.FocusEvent('focusin', { bubbles: true }))
    page.put('1', { text: 'here' })
    await pass(200)
    expect([first.box.value, second.box.value]).toEqual(['', 'here'])
  })

  it('takes nothing from anyone but the window around it, and nothing empty', async () => {
    const composer = page.addBox()
    page.put('1', { text: 'x' }, null)
    page.put('2')
    await pass(200)
    expect(composer.box.value).toBe('')
    expect(page.statuses()).toEqual([])
  })

  it('cannot end a script element early', () => {
    expect(ktPanelComposerScript()).not.toContain('</script')
  })
})
