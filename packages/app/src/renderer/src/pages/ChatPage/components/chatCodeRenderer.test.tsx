import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import Prism from 'react-syntax-highlighter/dist/esm/prism'
import * as rshCreateElement from 'react-syntax-highlighter/dist/esm/create-element'
import { prism, vscDarkPlus } from 'react-syntax-highlighter/dist/esm/styles/prism'
import { chatPrismRenderer } from './chatCodeRenderer'

const SAMPLES: ReadonlyArray<[language: string, code: string]> = [
  [
    'typescript',
    [
      'import { readFile } from "node:fs/promises"',
      'export async function load<T extends object>(path: string): Promise<T> {',
      '  // Reads JSON with a fallback.',
      '  const text = await readFile(path, "utf8").catch(() => "{}")',
      '  return JSON.parse(text) as T',
      '}',
      'const re = /^(?<name>[a-z]+)\\d{2,}$/giu',
      'console.log(`value: ${re.source}`, document.title)'
    ].join('\n')
  ],
  [
    'tsx',
    'export const App = ({ name }: { name: string }) => (\n  <div className="app" onClick={() => alert(name)}>\n    Hello {name}\n  </div>\n)'
  ],
  [
    'js',
    '/** @param {string} a */\nfunction f(a) {\n  return css`color: red;` + html`<b>${a}</b>`\n}'
  ],
  [
    'python',
    '@dataclass\nclass Point:\n    x: int = 0\n    def norm(self) -> float:\n        return (self.x ** 2) ** 0.5  # done\nprint(f"{Point().norm():.2f}")'
  ],
  ['bash', '#!/usr/bin/env bash\nfor f in *.txt; do\n  echo "$f" | grep -c foo || exit 1\ndone'],
  ['json', '{\n  "name": "chat",\n  "count": 3,\n  "ok": true,\n  "list": [1, null, "x"]\n}'],
  [
    'css',
    '.a > .b:hover::before { color: #ff0; margin: 0 auto !important; }\n@media (max-width: 600px) { .c { display: none } }'
  ],
  ['diff', '--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2\n unchanged'],
  ['markdown', '# Title\n\n- item **bold**\n\n```js\nconst x = 1\n```\n\n[link](http://x.y)'],
  [
    'html',
    '<!DOCTYPE html>\n<html><head><style>p { color: red }</style><script>let a = 1 &amp;&amp; 2</script></head>\n<body>&copy; <p class="x">Hi</p></body></html>'
  ],
  ['yaml', 'name: chat\nitems:\n  - a: 1\n    b: "two" # comment\n  - &anchor c'],
  ['sql', "SELECT id, COUNT(*) AS n FROM users WHERE name LIKE 'a%' GROUP BY id HAVING n > 2;"],
  [
    'rust',
    'fn main() {\n    let v: Vec<u8> = vec![1, 2];\n    println!("{:?}", v.iter().map(|x| x * 2).collect::<Vec<_>>());\n}'
  ],
  ['go', 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hi", 1<<3)\n}'],
  [
    'cpp',
    '#include <vector>\ntemplate <typename T> T add(T a, T b) { return a + b; }\nint main() { std::vector<int> v{1}; }'
  ],
  [
    'csharp',
    '/// <summary>Doc</summary>\npublic sealed class A : B { public int X { get; init; } = 3; }'
  ],
  [
    'java',
    '/** Javadoc {@link String} */\n@Override public String toString() { return "A" + 1L; }'
  ],
  ['powershell', 'Get-ChildItem -Path $env:TEMP | Where-Object { $_.Length -gt 1KB }'],
  ['haskell', 'main :: IO ()\nmain = putStrLn "hi"'],
  ['not-a-language', 'just text <b>'],
  ['text', 'plain\ttext\n'],
  ['ts', 'const crlf = 1\r\nlet next = "two"\r\n'],
  ['ts', ''],
  ['ts', '\n\n'],
  ['python', 'print("你好 🌍")\n']
]

type HighlighterProps = React.ComponentProps<typeof Prism>

const variants: ReadonlyArray<{
  name: string
  props: (dark: boolean) => Partial<HighlighterProps>
}> = [
  {
    name: 'column',
    props: () => ({
      style: vscDarkPlus,
      PreTag: 'div',
      customStyle: { margin: 0, background: 'transparent', padding: '0.8em 1em' },
      codeTagProps: { style: { fontFamily: 'monospace', fontSize: 'inherit' } }
    })
  },
  {
    name: 'page',
    props: (dark) => ({
      style: dark ? vscDarkPlus : prism,
      PreTag: 'div',
      customStyle: { margin: 0, fontSize: '14px', padding: '16px' }
    })
  }
]

/** The element tree with keys, so equal markup from different keys is not missed. */
const treeSignature = (node: React.ReactNode): unknown => {
  if (Array.isArray(node)) return node.map(treeSignature)
  if (!React.isValidElement(node)) return node
  const { children, ...props } = node.props as { children?: React.ReactNode }
  return {
    type: typeof node.type === 'string' ? node.type : 'component',
    key: node.key,
    props,
    children: treeSignature(children)
  }
}

describe('chatPrismRenderer', () => {
  for (const variant of variants) {
    for (const dark of [false, true]) {
      it(`renders the same markup and elements as the default renderer (${variant.name}, ${
        dark ? 'dark' : 'light'
      })`, () => {
        for (const [language, code] of SAMPLES) {
          const props = { ...variant.props(dark), language, children: code }
          const expected = renderToStaticMarkup(<Prism {...props} />)
          const actual = renderToStaticMarkup(
            <Prism {...props} renderer={chatPrismRenderer} wrapLines={false} />
          )
          expect(actual, `${language}: ${code.slice(0, 30)}`).toBe(expected)
          // Call the highlighter directly to compare the element trees, keys included.
          const highlight = Prism as unknown as (p: HighlighterProps) => React.ReactNode
          expect(
            treeSignature(
              highlight({ ...props, renderer: chatPrismRenderer, wrapLines: false } as never)
            )
          ).toEqual(treeSignature(highlight({ ...props } as never)))
        }
      })
    }
  }

  it('renders again with the same output from its caches', () => {
    const props = { style: vscDarkPlus, language: 'typescript', children: SAMPLES[0][1] }
    const first = renderToStaticMarkup(
      <Prism {...props} renderer={chatPrismRenderer} wrapLines={false} />
    )
    const second = renderToStaticMarkup(
      <Prism {...props} renderer={chatPrismRenderer} wrapLines={false} />
    )
    expect(second).toBe(first)
    expect(second).toBe(renderToStaticMarkup(<Prism {...props} />))
  })

  it('merges up to four class names in the same order as react-syntax-highlighter', () => {
    const { createStyleObject } = rshCreateElement as unknown as {
      createStyleObject: (
        classNames: string[],
        elementStyle: React.CSSProperties,
        stylesheet: Record<string, React.CSSProperties>
      ) => React.CSSProperties
    }
    const names = ['token', 'a', 'b', 'c', 'd', 'e']
    // A selector for every ordered combination, each setting the same property differently.
    const stylesheet: Record<string, React.CSSProperties> = {}
    const permutations = (items: string[], size: number): string[][] =>
      size === 0
        ? [[]]
        : items.flatMap((item, index) =>
            permutations([...items.slice(0, index), ...items.slice(index + 1)], size - 1).map(
              (rest) => [item, ...rest]
            )
          )
    for (let size = 1; size <= 4; size += 1) {
      for (const combination of permutations(names.slice(1), size)) {
        stylesheet[combination.join('.')] = {
          color: combination.join('.'),
          [`--${combination.join('-')}`]: size
        } as React.CSSProperties
      }
    }
    for (let count = 1; count <= 6; count += 1) {
      const classNames = names.slice(0, count)
      const node = {
        type: 'element' as const,
        tagName: 'span' as const,
        properties: { className: classNames },
        children: [{ type: 'text' as const, value: 'x' }]
      }
      const [element] = chatPrismRenderer({
        rows: [node],
        stylesheet,
        useInlineStyles: true
      }) as React.ReactElement<{ style: React.CSSProperties }>[]
      expect(element.props.style).toEqual(createStyleObject(classNames, {}, stylesheet))
    }
  })

  it('leaves class-name output to react-syntax-highlighter', () => {
    for (const [language, code] of SAMPLES.slice(0, 6)) {
      const props = { style: vscDarkPlus, language, children: code, useInlineStyles: false }
      expect(
        renderToStaticMarkup(<Prism {...props} renderer={chatPrismRenderer} wrapLines={false} />)
      ).toBe(renderToStaticMarkup(<Prism {...props} />))
    }
  })
})
