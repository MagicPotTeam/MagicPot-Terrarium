import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { describe, expect, it } from 'vitest'
import {
  canSplitStreamingMarkdown,
  splitStreamingMarkdownBlocks
} from './chatStreamingMarkdownBlocks'

const plugins = [remarkGfm]
const keepUrl = (url: string): string => url
const renderWhole = (text: string): string =>
  renderToStaticMarkup(
    <ReactMarkdown remarkPlugins={plugins} urlTransform={keepUrl}>
      {text}
    </ReactMarkdown>
  )
// As AssistantMarkdownContent renders the pieces: one after the other, "\n" between them.
const renderBlocks = (blocks: string[]): string =>
  renderToStaticMarkup(
    <>
      {blocks.map((block, index) => (
        <React.Fragment key={index}>
          {index > 0 ? '\n' : null}
          <ReactMarkdown remarkPlugins={plugins} urlTransform={keepUrl}>
            {block}
          </ReactMarkdown>
        </React.Fragment>
      ))}
    </>
  )

const CORPUS: Record<string, string> = {
  fences: [
    'Intro paragraph with `inline` code.',
    '',
    '```ts',
    'const a = 1',
    '',
    'Not a paragraph: still code',
    '```',
    '',
    '````md',
    '```js',
    'nested()',
    '```',
    '',
    'still the outer fence',
    '````',
    '',
    '~~~python',
    'print("```")',
    '',
    '~~~',
    '',
    '   ```',
    '   indented fence',
    '',
    'text inside',
    '   ```',
    '',
    'Closing paragraph.'
  ].join('\n'),
  lists: [
    '1. First step',
    '',
    '   ```bash',
    '   npm ci',
    '',
    '   npm test',
    '   ```',
    '',
    '2. Second step, loose',
    '',
    '   continued paragraph',
    '',
    '- tight a',
    '- tight b',
    '  - nested',
    '',
    '    indented code in item',
    '',
    '3) other delimiter',
    '',
    '* star list',
    '',
    '+ plus list',
    '',
    'After the lists.',
    '',
    '7. starts at seven',
    '8. eight',
    '',
    '- [x] done task',
    '- [ ] open task'
  ].join('\n'),
  tables: [
    '| Name | Value |',
    '| --- | ---: |',
    '| a | 1 |',
    '| b | 2 |',
    '',
    'Column | Other',
    '--- | ---',
    'x | y',
    '',
    '| Lonely | header |',
    '',
    '| --- | --- |',
    '',
    'Text after.'
  ].join('\n'),
  quotes: [
    '> Quote level one',
    '> > nested level two',
    '> > ```',
    '> > code in quote',
    '> > ```',
    '>',
    '> back to one',
    '',
    '> a new quote',
    'lazy continuation',
    '',
    '> - list in quote',
    '>',
    '>   loose item',
    '',
    'Paragraph.'
  ].join('\n'),
  html: [
    '<div>',
    'html block',
    '</div>',
    '',
    '<!--',
    '',
    'commented out',
    '',
    '-->',
    '',
    'Middle paragraph.',
    '',
    '<pre>',
    'pre text',
    '',
    'more pre',
    '</pre>',
    '',
    '<script>',
    'let a = 1',
    '',
    'let b = 2',
    '</script>',
    '',
    '<style>p { color: red }</style>',
    '',
    '<?php echo 1;',
    '',
    '?>',
    '',
    '<!DOCTYPE html>',
    '',
    'End with <b>inline</b> html.'
  ].join('\n'),
  htmlFences: [
    'Intro paragraph.',
    '',
    '<div class="note">',
    '```',
    '</div>',
    '',
    'Between.',
    '',
    '~~~',
    'real fence',
    '',
    'with a blank line',
    '~~~',
    '',
    '<span title="x">',
    '~~~',
    '',
    'After the span block.',
    '',
    'A paragraph line',
    '<span>',
    '~~~',
    'fence after a span in a paragraph',
    '',
    'still fenced',
    '~~~',
    '',
    '# After a heading, a span line starts an HTML block',
    '<span>',
    '```',
    '',
    'Paragraph.',
    '',
    '```',
    'real code',
    '',
    'Inside the code.',
    '```',
    '',
    'End.'
  ].join('\n'),
  footnoteLike: [
    'A regex `[^a-z]+` and a call [^1] without a definition.',
    '',
    '~~~js',
    '[^\\s]: not a definition',
    'const re = /[^a-z]:/',
    '~~~',
    '',
    '[^not a definition either',
    '',
    'Last paragraph.'
  ].join('\n'),
  mixed: [
    '# Heading',
    '',
    'Setext heading',
    '==============',
    '',
    '---',
    '',
    '***',
    '',
    '    indented code',
    '',
    '    more indented code',
    '',
    'Paragraph with **bold**, _em_, ~~strike~~ and https://example.com autolink.',
    '',
    '![img](local-media:///a.png)',
    '',
    '[inline link](https://example.com "title")',
    '',
    '\\- escaped marker',
    '',
    '1986\\. not a list',
    '',
    '中文段落，含有`代码`。',
    '',
    '```',
    'unclosed fence at the end',
    '',
    'still inside'
  ].join('\n')
}

const REFERENCES: Record<string, string> = {
  references: [
    'See [the docs][docs] and [other].',
    '',
    'More text.',
    '',
    '[docs]: https://example.com/docs',
    '[other]: https://example.com/other "Other"'
  ].join('\n'),
  footnotes: ['A claim.[^1]', '', 'More.', '', '[^1]: The source.'].join('\n'),
  quotedDefinition: ['See [q].', '', 'More.', '', '> quoted', '> [q]: https://example.com/q'].join(
    '\n'
  ),
  listDefinition: ['See [l].', '', 'More.', '', '- item', '', '  [l]: https://example.com/l'].join(
    '\n'
  ),
  multiLineLabel: [
    'See [two\nlines].',
    '',
    'More.',
    '',
    '[two',
    'lines]: https://example.com/2'
  ].join('\n'),
  escapedLabel: ['See [a\\]b].', '', 'More.', '', '[a\\]b]: https://example.com/e'].join('\n')
}

const prefixesOf = (text: string): string[] => {
  const ends = new Set<number>()
  for (let index = 1; index <= text.length; index += 7) ends.add(index)
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      ends.add(index)
      ends.add(index + 1)
    }
  }
  ends.add(text.length)
  return [...ends].sort((a, b) => a - b).map((end) => text.slice(0, end))
}

describe('splitStreamingMarkdownBlocks', () => {
  it('cuts only between independent top-level blocks', () => {
    expect(splitStreamingMarkdownBlocks('a\n\nb\n\n\nc')).toEqual(['a\n\n', 'b\n\n\n', 'c'])
    expect(splitStreamingMarkdownBlocks('\n\nfirst\n\nsecond')).toEqual(['\n\nfirst\n\n', 'second'])
    // Fences, including blank lines and other fence characters inside.
    expect(splitStreamingMarkdownBlocks('```\na\n\nb\n```\n\nc')).toEqual([
      '```\na\n\nb\n```\n\n',
      'c'
    ])
    expect(splitStreamingMarkdownBlocks('````\n```\n\nx\n````\n\ny')).toEqual([
      '````\n```\n\nx\n````\n\n',
      'y'
    ])
    expect(splitStreamingMarkdownBlocks('~~~\n```\n\nx\n~~~\n\ny')).toEqual([
      '~~~\n```\n\nx\n~~~\n\n',
      'y'
    ])
    // An unclosed fence runs to the end.
    expect(splitStreamingMarkdownBlocks('```\na\n\nb')).toEqual(['```\na\n\nb'])
    // CRLF lines.
    expect(splitStreamingMarkdownBlocks('```\r\na\r\n\r\nb\r\n```\r\n\r\nc')).toEqual([
      '```\r\na\r\n\r\nb\r\n```\r\n\r\n',
      'c'
    ])
    // Lists, indented continuations, tables, HTML, footnotes and definitions stay together.
    expect(splitStreamingMarkdownBlocks('1. a\n\n2. b')).toEqual(['1. a\n\n2. b'])
    expect(splitStreamingMarkdownBlocks('- a\n\n  more')).toEqual(['- a\n\n  more'])
    expect(splitStreamingMarkdownBlocks('p\n\n| a |\n| - |')).toEqual(['p\n\n| a |\n| - |'])
    expect(splitStreamingMarkdownBlocks('<!--\n\nx\n-->\n\ny')).toEqual(['<!--\n\nx\n-->\n\n', 'y'])
    expect(splitStreamingMarkdownBlocks('<pre>\n\nx\n</pre>')).toEqual(['<pre>\n\nx\n</pre>'])
    expect(splitStreamingMarkdownBlocks('a[^1]\n\nb\n\n[^1]: c')).toEqual(['a[^1]\n\nb\n\n[^1]: c'])
    expect(splitStreamingMarkdownBlocks('[a]\n\nb\n\n[a]: http://x')).toEqual([
      '[a]\n\nb\n\n[a]: http://x'
    ])
    expect(canSplitStreamingMarkdown('plain')).toBe(true)
    // A footnote call without a definition is plain text; definitions anywhere keep it whole.
    expect(canSplitStreamingMarkdown('x [^1] and `[^a-z]:`')).toBe(true)
    expect(canSplitStreamingMarkdown('x\n\n[^1]: y')).toBe(false)
    expect(canSplitStreamingMarkdown('x\n\n> [a]: http://x')).toBe(false)
    expect(canSplitStreamingMarkdown('x\n\n- [a]: http://x')).toBe(false)
    expect(canSplitStreamingMarkdown('x\n\n1. > [a\\]b]: http://x')).toBe(false)
    expect(canSplitStreamingMarkdown('x\n\n[a\nb]: http://x')).toBe(false)
    expect(canSplitStreamingMarkdown('~~~\n[^a]: code\n~~~\n\nx')).toBe(true)
    // Fence markers inside an HTML block are HTML; when it may be paragraph text, render whole.
    expect(splitStreamingMarkdownBlocks('<div>\n```\n</div>\n\nx')).toEqual([
      '<div>\n```\n</div>\n\n',
      'x'
    ])
    expect(splitStreamingMarkdownBlocks('<span class="a">\n~~~\n\nx')).toEqual([
      '<span class="a">\n~~~\n\n',
      'x'
    ])
    expect(splitStreamingMarkdownBlocks('a\n\nb\n<span>\n~~~\n\nx')).toEqual([
      'a\n\nb\n<span>\n~~~\n\nx'
    ])
  })

  it('pieces always join back to the text', () => {
    for (const text of [...Object.values(CORPUS), ...Object.values(REFERENCES)]) {
      for (const prefix of prefixesOf(text)) {
        expect(splitStreamingMarkdownBlocks(prefix).join('')).toBe(prefix)
      }
    }
  })

  for (const [name, text] of Object.entries(CORPUS)) {
    for (const lineEnding of ['\n', '\r\n']) {
      it(`renders every streaming prefix the same in pieces as whole (${name}, ${
        lineEnding === '\n' ? 'LF' : 'CRLF'
      })`, () => {
        const document = text.replace(/\n/g, lineEnding)
        let cutCount = 0
        for (const prefix of prefixesOf(document)) {
          const blocks = splitStreamingMarkdownBlocks(prefix)
          cutCount = Math.max(cutCount, blocks.length)
          expect(renderBlocks(blocks), JSON.stringify(prefix.slice(-60))).toBe(renderWhole(prefix))
        }
        // The documents are cut somewhere (or the test would compare nothing).
        expect(cutCount).toBeGreaterThan(1)
      })
    }
  }

  it('renders documents with references and footnotes whole', () => {
    for (const text of Object.values(REFERENCES)) {
      expect(canSplitStreamingMarkdown(text), text).toBe(false)
      for (const prefix of prefixesOf(text)) {
        const blocks = splitStreamingMarkdownBlocks(prefix)
        if (!canSplitStreamingMarkdown(prefix)) expect(blocks).toEqual([prefix])
        expect(renderBlocks(blocks)).toBe(renderWhole(prefix))
      }
    }
  })
})
