/**
 * Splitting a streaming Markdown reply into top-level blocks, so each finished block keeps its
 * rendered output while only the last, growing block is parsed again on the next token.
 *
 * Rendered one after the other (with the "\n" that separates top-level blocks), the blocks give
 * the same output as the whole text, because the text is only cut where CommonMark itself ends
 * every open block: at a blank line, outside fenced code and multi-line HTML blocks, before a
 * line that starts at column 0 and cannot continue anything (not a list item, table row, HTML,
 * footnote or link definition). When in doubt it does not cut. Texts with footnote or link
 * reference definitions (anywhere outside code, also in quotes and list items), which resolve
 * across the whole document, are never cut.
 *
 * Only used while a reply streams; the finished reply is rendered whole, exactly as before.
 */

/** Below this length a reply is cheap to parse whole on every token. */
export const STREAMING_MARKDOWN_SPLIT_MIN_LENGTH = 4000

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/
const LINK_DEFINITION = /^\[[^\]]*\]:/
/**
 * A line that may hold a link reference or footnote definition (`[label]:`, `[^label]:`), also
 * after quote and list markers, or that opens a label continuing on the next line. A footnote
 * call without its definition is plain text, so calls alone do not matter.
 */
const DEFINITION_LINE =
  /^(?:[ \t>]|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))*\[(?:\\.|[^\\\]])*(?:\]:|\\?$)/
// HTML blocks of CommonMark types 1-5 run until their end marker, across blank lines.
// This only finds block boundaries for streaming; it filters nothing. The markers follow
// CommonMark exactly (a comment block ends only at "-->", as micromark ends it), so the
// split never disagrees with the renderer.
type HtmlBlockEnd = (line: string) => boolean
const HTML_BLOCK_STARTS: ReadonlyArray<{ start: RegExp; end: HtmlBlockEnd }> = [
  {
    start: /^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/i,
    end: (line) => /<\/(?:script|pre|style|textarea)>/i.test(line)
  },
  { start: /^ {0,3}<!--/, end: (line) => line.includes('-->') },
  { start: /^ {0,3}<\?/, end: (line) => line.includes('?>') },
  { start: /^ {0,3}<![A-Za-z]/, end: (line) => line.includes('>') },
  { start: /^ {0,3}<!\[CDATA\[/, end: (line) => line.includes(']]>') }
]
// HTML blocks of types 6 and 7 run until a blank line; fence markers inside them are HTML.
const HTML_TAG_START = /^ {0,3}<\/?([A-Za-z][A-Za-z0-9-]*)/
// The block tag names of type 6 (micromark's list, CommonMark 0.31).
const HTML_BLOCK_NAMES = new Set([
  'address',
  'article',
  'aside',
  'base',
  'basefont',
  'blockquote',
  'body',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frame',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'iframe',
  'legend',
  'li',
  'link',
  'main',
  'menu',
  'menuitem',
  'nav',
  'noframes',
  'ol',
  'optgroup',
  'option',
  'p',
  'param',
  'search',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul'
])
// Type 7: one complete open or closing tag alone on its line (stricter than CommonMark: one
// line only). It cannot interrupt a paragraph.
const HTML_BLOCK_7 =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/

const isBlank = (line: string): boolean => /^[ \t]*$/.test(line)

/** Whether a block may start at `line` (the first line after a blank line). */
const canStartIndependentBlock = (line: string): boolean => {
  // Indented lines can continue a list item or an indented code block.
  if (/^[ \t]/.test(line)) return false
  if (LIST_ITEM.test(line)) return false
  if (line.startsWith('|') || line.startsWith('<')) return false
  if (line.startsWith('[^') || LINK_DEFINITION.test(line)) return false
  return true
}

/** The pieces of `text`, or null when it must be rendered whole. */
const scanStreamingMarkdownBlocks = (text: string): string[] | null => {
  const blocks: string[] = []
  let blockStart = 0
  let fence: { char: string; length: number } | null = null
  let htmlEnd: HtmlBlockEnd | null = null
  // A type 6/7 HTML block ('html') or a line that may be one ('maybe'), until a blank line.
  let htmlUntilBlank: 'html' | 'maybe' | null = null
  let previousBlank = false
  // Leading blank lines stay with the first block.
  let blockHasContent = false
  let offset = 0
  while (offset < text.length) {
    const newline = text.indexOf('\n', offset)
    const next = newline === -1 ? text.length : newline + 1
    // Lines are classified without their "\r" ("." does not match it).
    const line = text.slice(offset, newline === -1 ? text.length : newline).replace(/\r$/, '')
    const lineStart = offset
    offset = next
    if (fence) {
      const close = FENCE_CLOSE.exec(line)
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null
      previousBlank = false
      continue
    }
    if (htmlEnd) {
      if (htmlEnd(line)) htmlEnd = null
      previousBlank = false
      continue
    }
    if (isBlank(line)) {
      htmlUntilBlank = null
      previousBlank = true
      continue
    }
    if (htmlUntilBlank === 'html') {
      previousBlank = false
      continue
    }
    if (DEFINITION_LINE.test(line)) return null
    const open = FENCE_OPEN.exec(line)
    const fenceOpens = Boolean(open) && !(open![1][0] === '`' && open![2].includes('`'))
    const html = HTML_BLOCK_STARTS.find(({ start }) => start.test(line))
    // Whether the line before is HTML or paragraph text decides what this line is: render whole.
    if (htmlUntilBlank === 'maybe' && (fenceOpens || html)) return null
    const startsBlock = previousBlank || !blockHasContent
    if (previousBlank && blockHasContent && canStartIndependentBlock(line)) {
      blocks.push(text.slice(blockStart, lineStart))
      blockStart = lineStart
    }
    blockHasContent = true
    previousBlank = false
    if (fenceOpens) {
      fence = { char: open![1][0], length: open![1].length }
    } else if (html) {
      // The end marker may be on the opening line itself (after the opening tag).
      if (!html.end(line.replace(html.start, ''))) htmlEnd = html.end
    } else if (htmlUntilBlank === null) {
      const tag = HTML_TAG_START.exec(line)
      if (tag) {
        const type6 =
          HTML_BLOCK_NAMES.has(tag[1].toLowerCase()) &&
          /^(?:[ \t>]|\/>|$)/.test(line.slice(tag[0].length))
        htmlUntilBlank = type6 || (startsBlock && HTML_BLOCK_7.test(line)) ? 'html' : 'maybe'
      }
    }
  }
  blocks.push(text.slice(blockStart))
  return blocks
}

/** Whether `text` may be rendered block by block while it streams. */
export const canSplitStreamingMarkdown = (text: string): boolean =>
  scanStreamingMarkdownBlocks(text) !== null

/**
 * Cuts `text` into consecutive pieces (their concatenation is `text`). Returns `[text]` when
 * there is no safe place to cut.
 */
export const splitStreamingMarkdownBlocks = (text: string): string[] =>
  scanStreamingMarkdownBlocks(text) ?? [text]
