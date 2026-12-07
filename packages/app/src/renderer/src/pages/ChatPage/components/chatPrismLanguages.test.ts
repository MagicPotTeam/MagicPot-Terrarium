import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  CHAT_PRISM_REGISTRATION_MARKERS,
  areAllChatPrismLanguagesLoaded,
  chatPrismNeedsAllLanguages,
  getChatPrismRegistryForTests,
  loadAllChatPrismLanguages
} from './chatPrismLanguages'

type Registry = {
  languages: Record<string, unknown>
  hooks: { all: Record<string, Array<(...args: unknown[]) => unknown>> }
  highlight: (code: string, language: string) => unknown
}

/**
 * The grammar of every language (regexes, key order, nesting, to a depth of 24) and the hook
 * functions, as text. Also run in a separate Node process, so it is plain JavaScript.
 */
function describeRegistry(
  registry: Registry,
  samples: Array<[string, string]>,
  skip: string[]
): { grammars: Record<string, string>; hooks: Record<string, string[]>; samples: string[] } {
  // cyrb53: a short hash, so shared sub-grammars are described once per depth.
  const hash = (text: string): string => {
    let h1 = 0xdeadbeef
    let h2 = 0x41c6ce57
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      h1 = Math.imul(h1 ^ code, 2654435761)
      h2 = Math.imul(h2 ^ code, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36)
  }
  // Prism changes a grammar the first time it uses it: it merges `rest` into the grammar and
  // adds the g flag to greedy patterns. Both are described as already done.
  const view = (value: Record<string, unknown>): Record<string, unknown> => {
    const rest = value.rest
    if (!rest || typeof rest !== 'object' || Array.isArray(rest)) return value
    const merged: Record<string, unknown> = {}
    for (const key of Object.keys(value)) merged[key] = value[key]
    for (const key of Object.keys(rest)) merged[key] = (rest as Record<string, unknown>)[key]
    delete merged.rest
    return merged
  }
  const memo = new Map<unknown, Map<number, string>>()
  const describeValue = (value: unknown, depth: number): string => {
    if (value instanceof RegExp) return '/' + value.source + '/' + value.flags.replace('g', '')
    if (typeof value === 'function') return 'function'
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (depth === 0) return '...'
    let byDepth = memo.get(value)
    if (!byDepth) memo.set(value, (byDepth = new Map()))
    const known = byDepth.get(depth)
    if (known !== undefined) return known
    let text: string
    if (Array.isArray(value)) {
      text = '[' + value.map((item) => describeValue(item, depth - 1)).join(',') + ']'
    } else {
      const object = view(value as Record<string, unknown>)
      text =
        '{' +
        Object.keys(object)
          .map((key) => JSON.stringify(key) + ':' + describeValue(object[key], depth - 1))
          .join(',') +
        '}'
    }
    const described = hash(text)
    byDepth.set(depth, described)
    return described
  }
  const grammars: Record<string, string> = {}
  for (const name of Object.keys(registry.languages)) {
    const grammar = registry.languages[name]
    if (typeof grammar !== 'object' || skip.includes(name)) continue
    grammars[name] = describeValue(grammar, 24)
  }
  const hooks: Record<string, string[]> = {}
  for (const name of Object.keys(registry.hooks.all)) {
    hooks[name] = registry.hooks.all[name].map((hook) => String(hook)).sort()
  }
  return {
    grammars,
    hooks,
    samples: samples.map(([language, code]) => JSON.stringify(registry.highlight(code, language)))
  }
}

const SAMPLES: Array<[string, string]> = [
  ['typescript', 'const re = /a(?<x>b)+/gu\nconsole.log(`x ${css`a{color:red}`}`, document.body)'],
  ['ts', '/** @param {string} a */\nexport function f<T>(a: T): T { return a }'],
  ['tsx', 'export const A = () => <div className="a">{1 + 2}</div>'],
  ['jsx', 'const b = <B on={() => sql`select 1`} />'],
  ['javascript', 'const s = html`<p>${x}</p>`; Math.max(1, 2); new Promise(() => {})'],
  ['js', 'class A extends B { static #x = 1 }'],
  ['html', '<!DOCTYPE html><style>a { color: #fff }</style><script>let a = 1</script>&amp;'],
  ['markup', '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>'],
  ['css', '.a:hover::before { color: rgba(0, 0, 0, 0.5); width: calc(100% - 2px) }'],
  ['python', '@dec\ndef f(x: int) -> str:\n    return f"{x!r:>10}"'],
  ['bash', 'for f in *; do echo "$f" | grep -q x && exit 1; done'],
  ['json', '{ "a": [1, true, null], "b": "c" }'],
  ['yaml', 'a: 1\nb:\n  - "c" # d'],
  ['markdown', '# T\n\n- **b** `c`\n\n```ts\nconst a = 1\n```'],
  ['sql', "SELECT * FROM t WHERE a LIKE 'x%'"],
  ['go', 'func main() { fmt.Println(1) }'],
  ['rust', 'fn main() { let v = vec![1]; println!("{:?}", v); }'],
  ['java', '/** {@link A} */ public class A { @Override void f() {} }'],
  ['c', '#include <stdio.h>\nint main(void) { return 0; }'],
  ['cpp', 'template <class T> std::vector<T> f();'],
  ['csharp', '/// <summary>x</summary>\npublic record A(int X);'],
  ['diff', '-a\n+b\n c'],
  ['powershell', 'Get-Item $env:TEMP | Where-Object { $_ }'],
  ['docker', 'FROM node:20\nRUN npm ci'],
  ['toml', '[a]\nb = "c"'],
  ['ini', '[a]\nb=c'],
  ['lua', 'local a = { b = 1 }'],
  ['glsl', 'void main() { gl_FragColor = vec4(1.0); }'],
  ['hlsl', 'float4 main() : SV_Target { return 1; }'],
  ['kotlin', 'fun main() { println("x") }'],
  ['swift', 'let a: Int = 1'],
  ['ruby', 'def a; puts "b"; end'],
  ['makefile', 'all:\n\tgcc a.c'],
  ['shell-session', '$ echo a\na'],
  ['graphql', 'query { a { b } }'],
  ['php', '<?php echo "a"; ?>'],
  ['scala', 'object A { def main = 1 }'],
  // Fences in other languages are not Markdown code blocks: no grammar is looked up for them.
  ['python', 's = """\n```haskell\nmain = 1\n```\n"""'],
  ['graphql', '"""\n```haskell\nmain = 1\n```\n"""\ntype A { b: Int }'],
  ['html', '<script>md`\n```haskell\nmain = 1\n```\n`</script>']
]

const runFreshFullSet = (skip: string[]): ReturnType<typeof describeRegistry> => {
  // The refractor react-syntax-highlighter itself uses.
  const require = createRequire(import.meta.url)
  const rshRequire = createRequire(require.resolve('react-syntax-highlighter/package.json'))
  const refractorAll = pathToFileURL(rshRequire.resolve('refractor/all')).href
  const script = [
    `import { refractor } from ${JSON.stringify(refractorAll)}`,
    `const describeRegistry = ${describeRegistry.toString()}`,
    `const result = describeRegistry(refractor, ${JSON.stringify(SAMPLES)}, ${JSON.stringify(skip)})`,
    'process.stdout.write(JSON.stringify(result))'
  ].join('\n')
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024
  })
  return JSON.parse(output)
}

describe('chat Prism grammar set', () => {
  it('highlights like the full refractor set before and after loading it', async () => {
    const registry = getChatPrismRegistryForTests() as Registry | null
    expect(registry).not.toBeNull()
    // This file must start from the preloaded set only.
    expect(areAllChatPrismLanguagesLoaded()).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(registry!.languages, 'abap')).toBe(false)
    const markers = [...CHAT_PRISM_REGISTRATION_MARKERS]
    expect(markers).toEqual(
      expect.arrayContaining(['js-templates', 'js-extras', 'css-extras', 'xml-doc'])
    )

    const full = runFreshFullSet(markers)

    // Before the full set: every preloaded grammar is exactly the full set's.
    const preloaded = describeRegistry(registry!, SAMPLES, markers)
    const preloadedNames = Object.keys(preloaded.grammars)
    expect(preloadedNames.length).toBeGreaterThan(80)
    for (const name of preloadedNames) {
      expect(preloaded.grammars[name], name).toBe(full.grammars[name])
    }
    expect(preloaded.samples).toEqual(full.samples)
    for (const [hook, functions] of Object.entries(preloaded.hooks)) {
      for (const fn of functions) expect(full.hooks[hook]).toContain(fn)
    }
    for (const [language] of SAMPLES) {
      expect(chatPrismNeedsAllLanguages(language, 'x'), language).toBe(false)
    }
    expect(chatPrismNeedsAllLanguages('text', 'x')).toBe(false)
    expect(chatPrismNeedsAllLanguages('', 'x')).toBe(false)
    expect(chatPrismNeedsAllLanguages('haskell', 'main = 1')).toBe(true)
    expect(chatPrismNeedsAllLanguages('TS', 'x')).toBe(true)
    // A nested fence can name any grammar in Markdown, also in md`...` templates.
    expect(chatPrismNeedsAllLanguages('markdown', '~~~haskell\nmain = 1\n~~~')).toBe(true)
    expect(chatPrismNeedsAllLanguages('md', '```haskell\nmain = 1\n```')).toBe(true)
    expect(chatPrismNeedsAllLanguages('tsx', 'md`\n```haskell\nmain = 1\n```\n`')).toBe(true)
    expect(chatPrismNeedsAllLanguages('python', '```haskell\nmain = 1\n```')).toBe(false)
    expect(chatPrismNeedsAllLanguages('graphql', '"""\n```haskell\nmain = 1\n```\n"""')).toBe(false)

    // After loading the full set: every grammar and hook is the full set's.
    await loadAllChatPrismLanguages()
    expect(areAllChatPrismLanguagesLoaded()).toBe(true)
    const loaded = describeRegistry(registry!, SAMPLES, markers)
    expect(Object.keys(loaded.grammars).sort()).toEqual(Object.keys(full.grammars).sort())
    for (const name of Object.keys(full.grammars)) {
      expect(loaded.grammars[name], name).toBe(full.grammars[name])
    }
    expect(loaded.hooks).toEqual(full.hooks)
    expect(loaded.samples).toEqual(full.samples)
    expect(chatPrismNeedsAllLanguages('haskell', 'main = 1')).toBe(false)
  }, 60_000)
})
