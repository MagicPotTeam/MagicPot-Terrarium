/**
 * Allowlist sanitizer for canvas HTML overlay items.
 *
 * Item HTML can arrive from imported scene and project files, so it is untrusted. It is parsed once
 * in an inert <template>; a fresh DOM is then built from that tree with createElement, copying only
 * allowed elements, attributes and text. The caller inserts the returned nodes directly, so the
 * markup is never serialised and parsed a second time, which is what mutation XSS (mXSS) relies on.
 */

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml'

/**
 * Elements that are rebuilt. Anything else (svg, math, template, style, script, iframe, object,
 * embed, form controls, base, meta, link, custom elements, ...) is dropped with its whole subtree.
 */
const ALLOWED_ELEMENTS = new Set([
  'div',
  'span',
  'p',
  'br',
  'section',
  'header',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'colgroup',
  'col',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'code',
  'pre',
  'small',
  'sub',
  'sup',
  'hr',
  'blockquote',
  'img',
  'a'
])

const ALLOWED_ATTRIBUTES = new Set([
  'class',
  'title',
  'alt',
  'width',
  'height',
  'colspan',
  'rowspan'
])
const OCR_DATA_ATTRIBUTE = /^data-ocr-[a-z0-9]+(?:-[a-z0-9]+)*$/

// img src: local media, blob URLs, https and raster data images (never SVG).
const IMAGE_SOURCE_PATTERN =
  /^(?:local-media:|blob:|https:|data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)[;,])/i
const LINK_HREF_PATTERN = /^https?:/i

/**
 * A style declaration containing any of these is dropped: they load remote resources or run script
 * (url(), image-set(), expression(), @import, javascript:), and a backslash could spell any of them
 * through a CSS escape. image( and src( are newer url-taking functions, blocked as well.
 */
const BLOCKED_STYLE_TOKENS = [
  'url(',
  'image-set(',
  'image(',
  'src(',
  'expression(',
  '@import',
  'javascript:',
  '\\'
]

const containsBlockedStyleToken = (value: string): boolean => {
  const lowerCaseValue = value.toLowerCase()
  return BLOCKED_STYLE_TOKENS.some((token) => lowerCaseValue.includes(token))
}

/** Splits a style attribute on the semicolons that are outside strings and parentheses. */
const splitStyleDeclarations = (style: string): string[] => {
  const declarations: string[] = []
  let current = ''
  let quote: string | null = null
  let depth = 0

  for (const char of style) {
    if (quote) {
      if (char === quote) quote = null
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '(') {
      depth += 1
    } else if (char === ')') {
      depth = Math.max(0, depth - 1)
    } else if (char === ';' && depth === 0) {
      declarations.push(current)
      current = ''
      continue
    }
    current += char
  }
  declarations.push(current)
  return declarations
}

const sanitizeInlineStyle = (style: string): string => {
  const kept = splitStyleDeclarations(style)
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration.includes(':') && !containsBlockedStyleToken(declaration))
    .join('; ')

  // The joined text is what the browser parses, so check it once more as a whole.
  return containsBlockedStyleToken(kept) ? '' : kept
}

/**
 * Removes what a URL parser ignores (tabs and newlines anywhere, C0 controls and spaces at either
 * end), so the scheme that is checked is the scheme the browser will see.
 */
const normalizeUrlValue = (value: string): string => {
  const withoutTabsOrNewlines = value.replace(/[\t\n\r]/g, '')
  let start = 0
  let end = withoutTabsOrNewlines.length
  while (start < end && withoutTabsOrNewlines.charCodeAt(start) <= 0x20) start += 1
  while (end > start && withoutTabsOrNewlines.charCodeAt(end - 1) <= 0x20) end -= 1
  return withoutTabsOrNewlines.slice(start, end)
}

const copyAllowedAttributes = (source: Element, target: Element, tagName: string): void => {
  for (const attribute of Array.from(source.attributes)) {
    if (attribute.namespaceURI !== null) {
      continue
    }

    const name = attribute.name.toLowerCase()
    const { value } = attribute

    if (ALLOWED_ATTRIBUTES.has(name) || OCR_DATA_ATTRIBUTE.test(name)) {
      target.setAttribute(name, value)
    } else if (name === 'style') {
      const style = sanitizeInlineStyle(value)
      if (style) target.setAttribute('style', style)
    } else if (name === 'src' && tagName === 'img') {
      const url = normalizeUrlValue(value)
      if (IMAGE_SOURCE_PATTERN.test(url)) target.setAttribute('src', url)
    } else if (name === 'href' && tagName === 'a') {
      const url = normalizeUrlValue(value)
      if (LINK_HREF_PATTERN.test(url)) target.setAttribute('href', url)
    }
  }
}

/**
 * Builds a new DocumentFragment owned by `targetDocument` that holds only the allowed parts of
 * `html`. A fragment empties when it is inserted, so build a new one for every insertion.
 */
export const sanitizeHtmlOverlayContent = (
  html: string,
  targetDocument: Document
): DocumentFragment => {
  const fragment = targetDocument.createDocumentFragment()
  if (typeof html !== 'string' || html.length === 0) {
    return fragment
  }

  // Template contents live in an inert document: no scripts run and no resources load there.
  const template = targetDocument.createElement('template')
  template.innerHTML = html

  // Iterative walk, so deeply nested input cannot overflow the call stack.
  const pending: Array<{ source: Node; target: Node }> = [
    { source: template.content, target: fragment }
  ]
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { source, target } = next
    for (const child of Array.from(source.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        target.appendChild(targetDocument.createTextNode(child.nodeValue ?? ''))
        continue
      }
      // Comments, CDATA sections and processing instructions are dropped.
      if (child.nodeType !== Node.ELEMENT_NODE) {
        continue
      }

      const element = child as Element
      const tagName = element.localName
      if (element.namespaceURI !== HTML_NAMESPACE || !ALLOWED_ELEMENTS.has(tagName)) {
        continue
      }

      // targetDocument is the renderer's HTML document, so createElement yields HTML elements.
      const copy = targetDocument.createElement(tagName)
      copyAllowedAttributes(element, copy, tagName)
      target.appendChild(copy)
      if (element.hasChildNodes()) {
        pending.push({ source: element, target: copy })
      }
    }
  }

  return fragment
}
