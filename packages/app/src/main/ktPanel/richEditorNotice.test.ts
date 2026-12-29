import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import { ktPanelRichEditorScript } from './richEditorNotice'

/** A page with the script running in it, before the page has drawn anything, as in the panel. */
function openPage() {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' })
  dom.window.eval(ktPanelRichEditorScript())
  const { document } = dom.window
  const drawn = () => new Promise((done) => setTimeout(done, 0))
  const box = (style: string) => {
    const element = document.createElement('div')
    element.setAttribute('style', style)
    return element
  }
  return { document, drawn, box }
}
const notes = (within: ParentNode) => within.querySelectorAll('[data-magicpot="no-rich-editor"]')

describe('what stands where the rich text editor would', () => {
  it('says in both languages that it cannot be used, and to edit the source', async () => {
    const { document, drawn, box } = openPage()
    const editor = box('--kt-editor-text: 1;')
    document.body.append(editor)
    await drawn()
    expect(editor.textContent).toBe(
      '富文本编辑在 MagicPot 里暂时用不了，请用源码编辑。\n' +
        'Rich text editing is not available in MagicPot yet. Please edit the source.'
    )
  })

  it('finds the box inside what the page adds at once, and again each time it is drawn', async () => {
    const { document, drawn, box } = openPage()
    for (let time = 0; time < 2; time += 1) {
      const column = document.createElement('section')
      column.append(box('height: 100%; --kt-editor-text: 1.25'))
      document.body.append(column)
      await drawn()
      expect(notes(column)).toHaveLength(1)
      column.remove()
    }
  })

  it('leaves other boxes, and one that has its editor, as they are', async () => {
    const { document, drawn, box } = openPage()
    const other = box('height: 100%')
    const working = box('--kt-editor-text: 1')
    working.append(document.createElement('textarea'))
    document.body.append(other, working)
    await drawn()
    expect(notes(document)).toHaveLength(0)
  })
})
