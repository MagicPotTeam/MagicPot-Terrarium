import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import HtmlOverlay from './HtmlOverlay'
import { sanitizeHtmlOverlayContent } from './htmlOverlaySanitizer'
import {
  buildOcrResultHtml,
  CANVAS_OCR_HOVER_EVENT,
  OCR_RESULT_CSS,
  type CanvasOcrHoverDetail
} from '../ocrCanvasUtils'
import type { CanvasHtmlItem } from '../types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

const createHtmlItem = (): CanvasHtmlItem => ({
  id: 'html-1',
  type: 'html',
  htmlData: buildOcrResultHtml(
    {
      kind: 'table',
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
    'result.xlsx'
  ),
  interactive: true,
  ocrBundleId: 'bundle-1',
  x: 24,
  y: 36,
  width: 420,
  height: 320,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  zIndex: 1,
  locked: false
})

const createPlainHtmlItem = (htmlData: string): CanvasHtmlItem => ({
  ...createHtmlItem(),
  id: 'html-plain',
  htmlData,
  ocrBundleId: undefined
})

const renderOverlayElement = (
  item: CanvasHtmlItem,
  overrides: { isSelected?: boolean } = {}
): React.ReactElement => (
  <HtmlOverlay
    item={item}
    isSelected={overrides.isSelected ?? false}
    stagePos={{ x: 0, y: 0 }}
    stageScale={1}
    activeOcrHover={null}
    onSelect={vi.fn()}
    onUpdateItem={vi.fn()}
    onDelete={vi.fn()}
  />
)

// The rendered item content is the overlay's last child (also in the pre-allowlist renderer, so
// these assertions can be checked against it).
const getOverlayContent = (container: HTMLElement): HTMLElement => {
  const content = container.querySelector('[data-canvas-overlay="html"]')?.lastElementChild
  if (!(content instanceof HTMLElement)) {
    throw new Error('HTML overlay content not found')
  }
  return content
}

const FORBIDDEN_ELEMENTS = 'script, svg, math, style, form, animate, set, iframe, object, embed'

const expectInertSubtree = (root: Element | DocumentFragment): void => {
  const handlerAttributes = Array.from(root.querySelectorAll('*')).flatMap((element) =>
    Array.from(element.attributes, (attribute) => `${element.localName}[${attribute.name}]`).filter(
      (name) => /\[on/i.test(name)
    )
  )
  expect(handlerAttributes).toEqual([])
  expect(
    Array.from(root.querySelectorAll(FORBIDDEN_ELEMENTS), (element) => element.localName)
  ).toEqual([])
}

const countComments = (root: Node): number => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT)
  let count = 0
  while (walker.nextNode()) count += 1
  return count
}

// Public DOMPurify-bypass (mXSS) payloads plus SVG animation payloads. With a sanitize, serialise,
// parse-again pipeline the first three can come out with a live <img onerror>.
const MXSS_PAYLOADS: Array<[string, string]> = [
  [
    'nested-form',
    '<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>'
  ],
  [
    'mglyph/style-comment',
    '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">'
  ],
  [
    'h1/a/h6',
    '<math><mtext><h1><a><h6></a></h6><mglyph><svg><mtext><style><a title="</style><img src onerror=alert(1)>"></style></h1>'
  ],
  [
    'svg animate',
    '<svg><a><animate attributeName="href" values="javascript:alert(1)"/><text y="20">x</text></a></svg>'
  ],
  ['svg set', '<svg><set attributeName="href" to="javascript:alert(1)"/></svg>']
]

describe('HtmlOverlay', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sanitizes executable markup before rendering HTML overlays', () => {
    const fragment = sanitizeHtmlOverlayContent(
      '<div onclick="alert(1)"><script>alert(1)</script><a href="javascript:alert(1)">x</a><img src="https://example.com/image.png"></div>',
      document
    )

    expectInertSubtree(fragment)
    expect(fragment.querySelector('div')?.hasAttribute('onclick')).toBe(false)
    expect(fragment.querySelector('a')?.hasAttribute('href')).toBe(false)
    expect(fragment.querySelector('a')?.textContent).toBe('x')
    expect(fragment.querySelector('img')?.getAttribute('src')).toBe('https://example.com/image.png')
  })

  it('sanitizes malformed markup and encoded executable protocols', () => {
    // The unclosed <script> turns the rest of the input into script text, so the <p> comes first.
    const fragment = sanitizeHtmlOverlayContent(
      '<p><a href="jav&#x61;script:alert(5)">y</a><a href=" &#x09;java&#x0A;script:alert(6)">z</a>' +
        '<img src="java\u0000script:alert(7)"><img src=" java\tscript:alert(8)"></p>' +
        '<div><script>alert(1)<svg/onload=alert(2)><a href="jav&#x61;script:alert(3)">x</a><img src="java\u0000script:alert(4)"></div>',
      document
    )

    expectInertSubtree(fragment)
    expect(fragment.querySelector('div')?.childNodes).toHaveLength(0)
    const urls = Array.from(fragment.querySelectorAll('a, img')).flatMap((element) =>
      ['href', 'src'].map((name) => element.getAttribute(name)).filter(Boolean)
    )
    expect(urls).toEqual([])
    expect(fragment.querySelector('p')?.textContent).toBe('yz')
  })

  it('rebuilds only allowlisted elements and attributes as new HTML elements', () => {
    const fragment = sanitizeHtmlOverlayContent(
      '<section id="s" name="n" class="mp-ocr-sheet" data-ocr-sheet-index="0" data-other="x" onmouseover="x()">' +
        '<table><tbody><tr><td colspan="2" rowspan="1" title="T" data-ocr-cell-id="c1" data-ocr-bbox-ids="b1,b2" tabindex="0">A</td></tr></tbody></table>' +
        '<!-- comment --><article>dropped article</article><form><p>dropped form</p></form>' +
        '<button>dropped button</button><textarea>dropped textarea</textarea><template><p>dropped template</p></template>' +
        '<style>p { color: red }</style><link rel="stylesheet" href="https://example.com/x.css">' +
        '<p><b>bold</b> <em>em</em><br><code>code</code></p></section>',
      document
    )

    const section = fragment.firstElementChild
    expect(section?.localName).toBe('section')
    expect(section?.namespaceURI).toBe('http://www.w3.org/1999/xhtml')
    expect(section?.ownerDocument).toBe(document)
    expect(Array.from(section?.attributes ?? [], (attribute) => attribute.name).sort()).toEqual([
      'class',
      'data-ocr-sheet-index'
    ])
    const cell = fragment.querySelector('td')
    expect(Array.from(cell?.attributes ?? [], (attribute) => attribute.name).sort()).toEqual([
      'colspan',
      'data-ocr-bbox-ids',
      'data-ocr-cell-id',
      'rowspan',
      'title'
    ])
    expect(fragment.querySelector('p')?.innerHTML).toBe(
      '<b>bold</b> <em>em</em><br><code>code</code>'
    )
    expect(fragment.textContent).not.toContain('dropped')
    expect(fragment.querySelector('article, button, textarea, template, style, link')).toBeNull()
    expect(countComments(fragment)).toBe(0)
  })

  it('keeps only local, blob, https and raster data image sources and http(s) links', () => {
    const fragment = sanitizeHtmlOverlayContent(
      [
        '<img alt="https" src="https://example.com/a.png">',
        '<img alt="local" src="local-media:///C:/media/a.png">',
        '<img alt="blob" src="blob:http://localhost/1234">',
        '<img alt="png" src="data:image/png;base64,AAAA">',
        '<img alt="svg" src="data:image/svg+xml;base64,PHN2Zz4=">',
        '<img alt="html" src="data:text/html;base64,PHN2Zz4=">',
        '<img alt="http" src="http://example.com/a.png">',
        '<img alt="relative" src="a.png">',
        '<img alt="js" src="javascript:alert(1)">',
        '<a title="https" href="https://example.com" target="_blank" rel="opener">x</a>',
        '<a title="http" href="http://example.com">x</a>',
        '<a title="mailto" href="mailto:someone@example.com">x</a>',
        '<a title="msdt" href="ms-msdt:/id PCWDiagnostic">x</a>',
        '<a title="data" href="data:text/html,<script>alert(1)</script>">x</a>',
        '<a title="relative" href="/settings">x</a>'
      ].join(''),
      document
    )

    expect(
      Object.fromEntries(
        Array.from(fragment.querySelectorAll('img'), (img) => [img.alt, img.getAttribute('src')])
      )
    ).toEqual({
      https: 'https://example.com/a.png',
      local: 'local-media:///C:/media/a.png',
      blob: 'blob:http://localhost/1234',
      png: 'data:image/png;base64,AAAA',
      svg: null,
      html: null,
      http: null,
      relative: null,
      js: null
    })
    const links = Array.from(fragment.querySelectorAll('a'))
    expect(
      Object.fromEntries(links.map((link) => [link.title, link.getAttribute('href')]))
    ).toEqual({
      https: 'https://example.com',
      http: 'http://example.com',
      mailto: null,
      msdt: null,
      data: null,
      relative: null
    })
    expect(links.some((link) => link.hasAttribute('target') || link.hasAttribute('rel'))).toBe(
      false
    )
  })

  it('drops style declarations that load resources, run script or use CSS escapes', () => {
    const fragment = sanitizeHtmlOverlayContent(
      [
        '<p title="plain" style="color: red; font-weight: 700">x</p>',
        '<p title="mixed" style="color: blue; background: url(https://example.com/t.png); padding: 4px">x</p>',
        '<p title="image-set" style="background-image: -webkit-image-set(&quot;https://example.com/a.png&quot; 1x)">x</p>',
        '<p title="expression" style="width: expression(alert(1))">x</p>',
        '<p title="import" style="@import &quot;https://example.com/x.css&quot;; color: green">x</p>',
        '<p title="javascript" style="background: javascript:alert(1)">x</p>',
        '<p title="escape" style="background: u\\72 l(https://example.com/a.png); color: black">x</p>',
        '<p title="uppercase" style="BACKGROUND: URL(https://example.com/a.png)">x</p>',
        '<p title="quoted" style="font-family: &quot;a;b&quot;, serif; color: teal">x</p>'
      ].join(''),
      document
    )

    expect(
      Object.fromEntries(
        Array.from(fragment.querySelectorAll('p'), (p) => [p.title, p.getAttribute('style')])
      )
    ).toEqual({
      plain: 'color: red; font-weight: 700',
      mixed: 'color: blue; padding: 4px',
      'image-set': null,
      expression: null,
      import: 'color: green',
      javascript: null,
      escape: 'color: black',
      uppercase: null,
      quoted: 'font-family: "a;b", serif; color: teal'
    })
  })

  it.each(MXSS_PAYLOADS)('sanitizes the %s payload into inert nodes', (_name, payload) => {
    expectInertSubtree(sanitizeHtmlOverlayContent(payload, document))
  })

  it.each(MXSS_PAYLOADS)(
    'mounts the %s payload without event handlers or foreign markup',
    (_name, payload) => {
      const { container } = render(renderOverlayElement(createPlainHtmlItem(payload)))
      const content = getOverlayContent(container)

      expectInertSubtree(content)
      expect(content.innerHTML).not.toMatch(/javascript:/i)
    }
  )

  it('renders old-format OCR HTML with its embedded <style> through the trusted stylesheet', () => {
    const item = createHtmlItem()
    expect(item.htmlData).toContain('<style>')

    const { container } = render(renderOverlayElement(item))
    const content = getOverlayContent(container)

    const cells = content.querySelectorAll('.mp-ocr-cell[data-ocr-cell-id][data-ocr-bbox-ids]')
    expect(cells).toHaveLength(1)
    expect(cells[0]?.getAttribute('data-ocr-cell-id')).toBe('cell-1')
    expect(cells[0]?.getAttribute('data-ocr-bbox-ids')).toBe('box-1')
    expect(
      content.querySelector('.mp-ocr-root .mp-ocr-table .mp-ocr-cell .mp-ocr-cell-text')
        ?.textContent
    ).toBe('Alpha')
    expect(content.querySelector('style')).toBeNull()

    const stylesheets = container.querySelectorAll('style')
    expect(stylesheets).toHaveLength(1)
    expect(stylesheets[0]?.textContent).toBe(OCR_RESULT_CSS)
  })

  it('does not add the OCR stylesheet to other HTML items', () => {
    const { container } = render(renderOverlayElement(createPlainHtmlItem('<p>Plain</p>')))

    expect(container.querySelector('style')).toBeNull()
    expect(getOverlayContent(container).innerHTML).toBe('<p>Plain</p>')
  })

  it('rebuilds the content whenever htmlData changes, also under StrictMode', () => {
    const first = createPlainHtmlItem('<p>First</p>')
    const second = { ...first, htmlData: '<p>Second</p>' }
    const { container, rerender } = render(
      <React.StrictMode>{renderOverlayElement(first)}</React.StrictMode>
    )
    expect(getOverlayContent(container).innerHTML).toBe('<p>First</p>')

    rerender(<React.StrictMode>{renderOverlayElement(second)}</React.StrictMode>)
    expect(getOverlayContent(container).innerHTML).toBe('<p>Second</p>')

    rerender(<React.StrictMode>{renderOverlayElement({ ...first })}</React.StrictMode>)
    expect(getOverlayContent(container).innerHTML).toBe('<p>First</p>')
  })

  it('labels the overlay controls with translated canvas.html_overlay_* keys', () => {
    const item = createHtmlItem()
    const { rerender } = render(renderOverlayElement(item))

    expect(screen.getByTitle('canvas.html_overlay_disable_interaction')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'canvas.html_overlay_delete' })).toHaveAttribute(
      'title',
      'canvas.html_overlay_delete'
    )

    rerender(renderOverlayElement({ ...item, interactive: false }, { isSelected: true }))
    expect(screen.getByTitle('canvas.html_overlay_enable_interaction')).toBeInTheDocument()
  })

  it('dispatches OCR hover events when hovering OCR table cells', () => {
    const hoverListener = vi.fn()
    window.addEventListener(CANVAS_OCR_HOVER_EVENT, hoverListener as EventListener)

    render(
      <HtmlOverlay
        item={createHtmlItem()}
        isSelected={false}
        stagePos={{ x: 0, y: 0 }}
        stageScale={1}
        activeOcrHover={null}
        onSelect={vi.fn()}
        onUpdateItem={vi.fn()}
        onDelete={vi.fn()}
      />
    )

    fireEvent.pointerOver(screen.getByText('Alpha'))

    const hoverEvent = hoverListener.mock.calls
      .map(([event]) => event)
      .find((event) => event instanceof CustomEvent) as
      CustomEvent<CanvasOcrHoverDetail> | undefined

    expect(hoverEvent?.detail).toEqual({
      bundleId: 'bundle-1',
      bboxIds: ['box-1'],
      cellIds: ['cell-1']
    })

    window.removeEventListener(CANVAS_OCR_HOVER_EVENT, hoverListener as EventListener)
  })

  it('becomes pointer-transparent when hand panning owns pointer input', () => {
    const { container } = render(
      <HtmlOverlay
        item={createHtmlItem()}
        isSelected={false}
        stagePos={{ x: 0, y: 0 }}
        stageScale={1}
        activeOcrHover={null}
        allowPointerPassthrough
        onSelect={vi.fn()}
        onUpdateItem={vi.fn()}
        onDelete={vi.fn()}
      />
    )

    const overlay = container.querySelector('[data-canvas-overlay="html"]') as HTMLElement | null
    expect(overlay).not.toBeNull()
    expect(overlay).toHaveStyle({ pointerEvents: 'none' })
  })

  it('toggles the active class when the linked OCR hover state changes', () => {
    const { container, rerender } = render(
      <HtmlOverlay
        item={createHtmlItem()}
        isSelected={false}
        stagePos={{ x: 0, y: 0 }}
        stageScale={1}
        activeOcrHover={null}
        onSelect={vi.fn()}
        onUpdateItem={vi.fn()}
        onDelete={vi.fn()}
      />
    )

    expect(
      container.querySelector('[data-ocr-cell-id="cell-1"]')?.classList.contains('is-active')
    ).toBe(false)

    rerender(
      <HtmlOverlay
        item={createHtmlItem()}
        isSelected={false}
        stagePos={{ x: 0, y: 0 }}
        stageScale={1}
        activeOcrHover={{
          bundleId: 'bundle-1',
          bboxIds: ['box-1'],
          cellIds: ['cell-1']
        }}
        onSelect={vi.fn()}
        onUpdateItem={vi.fn()}
        onDelete={vi.fn()}
      />
    )

    expect(
      container.querySelector('[data-ocr-cell-id="cell-1"]')?.classList.contains('is-active')
    ).toBe(true)
  })
})
