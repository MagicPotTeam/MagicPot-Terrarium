/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/snapshot.py` and the pure
 * probe-cleaning helpers of `src/kohakuterrarium/browser/hidden.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Pure snapshot logic for the Playwright aria "ai" text: parse, clean, render filters, refs,
 * boxes, caps and truncation, plus hidden/password cleaning where the probe results are INPUT
 * parameters (no page-side probe script lives here). No Electron, CDP, fs, network or config.
 *
 * Modified for MagicPot: the probe is not executed in the page; callers pass the per-frame probe
 * results to `mergeProbeResults`, then call `applyProbe` before `clean`. Python code-point
 * string semantics (len/slicing) are preserved with code-point helpers. `UnknownRefError` inherits
 * `Error` (KT inherits `NotFoundError`). `boxes` maps use `Map` instead of `dict`.
 */

export const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'checkbox',
  'combobox',
  'gridcell',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'scrollbar',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem'
])

export const CONTAINER_ROLES: ReadonlySet<string> = new Set([
  'alertdialog',
  'application',
  'article',
  'banner',
  'complementary',
  'contentinfo',
  'dialog',
  'document',
  'feed',
  'form',
  'grid',
  'group',
  'iframe',
  'list',
  'main',
  'menu',
  'menubar',
  'navigation',
  'radiogroup',
  'region',
  'row',
  'search',
  'table',
  'tablist',
  'tabpanel',
  'toolbar',
  'tree',
  'treegrid'
])

export const STATE_ATTRS: ReadonlySet<string> = new Set([
  'checked',
  'expanded',
  'pressed',
  'selected'
])
export const BOUNDARY_ROLES: ReadonlySet<string> = new Set([
  'alertdialog',
  'dialog',
  'document',
  'iframe'
])
export const SCOPE_ROLES: ReadonlySet<string> = new Set([
  ...BOUNDARY_ROLES,
  'article',
  'grid',
  'row',
  'table',
  'treegrid'
])
export const FOLD_ROLES: ReadonlySet<string> = new Set(['listitem', 'paragraph'])
export const SUMMARY_ROLES: ReadonlySet<string> = new Set(['article', 'listitem', 'row'])
export const MAX_DEPTH = 200
export const SUMMARY_CHARS = 60

export const REDACTED = '(redacted)'
export const WITHHELD = '(withheld)'
export const TEXT_FIELD_ROLE = 'textbox'
export const MAX_STRINGS = 1000
export const PROBE_CLIP_CHARS = 1000
export const MAX_STRING_CHARS = PROBE_CLIP_CHARS
export const MAX_PASSWORDS = 50
export const MIN_EXCISE_CHARS = 16
export const MIN_SUBSTRING_PASSWORD = 4

export type SnapshotNodeKind = 'element' | 'text' | 'prop' | 'opaque'
export type SnapshotAttr = readonly [key: string, value: string | null]

export type SnapshotNode = {
  readonly kind: SnapshotNodeKind
  readonly role: string
  readonly name: string | null
  readonly attrs: readonly SnapshotAttr[]
  readonly value: string | null
  readonly children: readonly SnapshotNode[]
  readonly raw: string
  readonly uid: string | null
  readonly via: string | null
  readonly lifted: number
  /** KT `Node.ref`: the `ref` attribute when present (never the stale `uid`). */
  readonly ref: string | null
}

export type SnapshotFingerprint = readonly [role: string, name: string]

export type SnapshotRendered = Readonly<{
  text: string
  totalLines: number
  cutLines: number
  cutRefs: number
  fingerprints: ReadonlyMap<string, SnapshotFingerprint>
}>

export class BrowserSnapshotNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrowserSnapshotNotFoundError'
  }
}

export class UnknownRefError extends BrowserSnapshotNotFoundError {
  readonly ref: string

  constructor(ref: string) {
    super(`ref ${ref} is not in the current snapshot`)
    this.name = 'UnknownRefError'
    this.ref = ref
  }
}

export const makeSnapshotNode = (patch: Partial<SnapshotNode> = {}): SnapshotNode => {
  const attrs = patch.attrs ?? []
  return Object.freeze({
    kind: patch.kind ?? 'element',
    role: patch.role ?? '',
    name: patch.name !== undefined ? patch.name : null,
    attrs,
    value: patch.value !== undefined ? patch.value : null,
    children: patch.children ?? [],
    raw: patch.raw ?? '',
    uid: patch.uid !== undefined ? patch.uid : null,
    via: patch.via !== undefined ? patch.via : null,
    lifted: patch.lifted ?? 0,
    get ref(): string | null {
      for (const [key, value] of attrs) {
        if (key === 'ref') return value
      }
      return null
    }
  })
}

const withNode = (node: SnapshotNode, patch: Partial<SnapshotNode>): SnapshotNode =>
  makeSnapshotNode({
    kind: patch.kind !== undefined ? patch.kind : node.kind,
    role: patch.role !== undefined ? patch.role : node.role,
    name: patch.name !== undefined ? patch.name : node.name,
    attrs: patch.attrs !== undefined ? patch.attrs : node.attrs,
    value: patch.value !== undefined ? patch.value : node.value,
    children: patch.children !== undefined ? patch.children : node.children,
    raw: patch.raw !== undefined ? patch.raw : node.raw,
    uid: patch.uid !== undefined ? patch.uid : node.uid,
    via: patch.via !== undefined ? patch.via : node.via,
    lifted: patch.lifted !== undefined ? patch.lifted : node.lifted
  })

/** Python dataclass equality for Node: uid/via/lifted are excluded (compare=False). */
export const snapshotNodesEqual = (a: SnapshotNode, b: SnapshotNode): boolean => {
  if (
    a.kind !== b.kind ||
    a.role !== b.role ||
    a.name !== b.name ||
    a.value !== b.value ||
    a.raw !== b.raw ||
    a.attrs.length !== b.attrs.length ||
    a.children.length !== b.children.length
  )
    return false
  for (let index = 0; index < a.attrs.length; index += 1) {
    if (a.attrs[index][0] !== b.attrs[index][0] || a.attrs[index][1] !== b.attrs[index][1])
      return false
  }
  for (let index = 0; index < a.children.length; index += 1) {
    if (!snapshotNodesEqual(a.children[index], b.children[index])) return false
  }
  return true
}

// ------------------------------------------------------------------ code-point helpers

const cpArray = (text: string): string[] => Array.from(text)
export const cpLen = (text: string): number => Array.from(text).length
export const cpSlice = (text: string, start: number, end?: number): string =>
  Array.from(text).slice(start, end).join('')

const PY_SPACE_CLASS =
  '\\t\\n\\v\\f\\r \\u001c-\\u001f\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
const PY_SPACE = new RegExp(`^[${PY_SPACE_CLASS}]$`)

const isPySpaceChar = (ch: string): boolean => ch !== '' && PY_SPACE.test(ch)
const firstChar = (text: string): string => cpArray(text)[0] ?? ''
const lastChar = (text: string): string => {
  const chars = cpArray(text)
  return chars.length > 0 ? chars[chars.length - 1] : ''
}

const pyStrip = (text: string): string => {
  const chars = cpArray(text)
  let start = 0
  let end = chars.length
  while (start < end && isPySpaceChar(chars[start])) start += 1
  while (end > start && isPySpaceChar(chars[end - 1])) end -= 1
  return chars.slice(start, end).join('')
}

export function normalize(text: string): string {
  let out = ''
  let pendingSpace = false
  for (const ch of cpArray(text)) {
    if (isPySpaceChar(ch)) {
      if (out !== '') pendingSpace = true
      continue
    }
    if (pendingSpace) {
      out += ' '
      pendingSpace = false
    }
    out += ch
  }
  return out
}

// ------------------------------------------------------------------ parse

const DQ_ESCAPE = /\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[^\n])/gu
const DQ_SIMPLE: Readonly<Record<string, string>> = {
  '\\': '\\',
  '"': '"',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
}
// eslint-disable-next-line no-control-regex
const DQ_NEEDS = /[\\"\x00-\x1f\x7f-\x9f]/g
const DQ_ENCODE: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  '"': '\\"',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t'
}
// Python `_JS_NUMBER.fullmatch`: Unicode Nd digits; strict end (no trailing-newline `$` allowance).
// The decimal branch is written without ambiguity: `\p{Nd}+(?:\.\p{Nd}*)?` is the exact
// language of Python's `\d+\.?\d*` but cannot backtrack quadratically on digits+"x".
const JS_NUMBER = new RegExp(
  '^(?:[+-]?(?:\\p{Nd}+(?:\\.\\p{Nd}*)?|\\.\\p{Nd}+)(?:[eE][+-]?\\p{Nd}+)?|0[xX][0-9a-fA-F]+|[0][oO][0-7]+|[0][bB][01]+|[+-]?Infinity)(?![\\s\\S])',
  'u'
)
const YAML_WORDS: ReadonlySet<string> = new Set([
  'y',
  'n',
  'yes',
  'no',
  'true',
  'false',
  'on',
  'off',
  'null'
])
const ATTR_AT = new RegExp(` \\[([^\\]=${PY_SPACE_CLASS}]+)(?:=([^\\]]*))?\\]`, 'y')

const isRoleChar = (ch: string): boolean =>
  ch !== '"' && ch !== "'" && ch !== '[' && ch !== ']' && ch !== ':' && !isPySpaceChar(ch)

const decodeJsonStringAt = (text: string, start: number): { value: string; end: number } | null => {
  if (text[start] !== '"') return null
  let index = start + 1
  while (index < text.length) {
    const ch = text[index]
    if (ch === '\\') {
      index += 2
      continue
    }
    if (ch === '"') {
      try {
        const value = JSON.parse(text.slice(start, index + 1)) as unknown
        if (typeof value !== 'string') return null
        return { value, end: index + 1 }
      } catch {
        return null
      }
    }
    index += 1
  }
  return null
}

type ParsedKey = {
  role: string
  name: string | null
  attrs: readonly SnapshotAttr[]
  end: number
}

const parseKey = (key: string): ParsedKey | null => {
  let pos = 0
  while (pos < key.length && isRoleChar(key[pos])) pos += 1
  if (pos === 0) return null
  const role = key.slice(0, pos)
  let name: string | null = null
  if (key.startsWith(' "', pos)) {
    const decoded = decodeJsonStringAt(key, pos + 1)
    if (decoded === null) return null
    name = decoded.value
    pos = decoded.end
  }
  const attrs: SnapshotAttr[] = []
  ATTR_AT.lastIndex = pos
  let match = ATTR_AT.exec(key)
  while (match !== null) {
    attrs.push([match[1], match[2] === undefined ? null : match[2]])
    pos = ATTR_AT.lastIndex
    ATTR_AT.lastIndex = pos
    match = ATTR_AT.exec(key)
  }
  return { role, name, attrs, end: pos }
}

const splitSingleQuoted = (body: string): { key: string; rest: string } | null => {
  let index = 1
  let out = ''
  while (index < body.length) {
    const ch = body[index]
    if (ch === "'") {
      if (body[index + 1] === "'") {
        out += "'"
        index += 2
        continue
      }
      return { key: out, rest: body.slice(index + 1) }
    }
    out += ch
    index += 1
  }
  return null
}

const unescapeDq = (match: string, code: string): string => {
  if ((code[0] === 'x' || code[0] === 'u') && code.length > 1) {
    return String.fromCharCode(Number.parseInt(code.slice(1), 16))
  }
  return DQ_SIMPLE[code] !== undefined ? DQ_SIMPLE[code] : code
}

const parseValue = (text: string): string | null => {
  if (!text.startsWith('"')) return text
  let index = 1
  while (index < text.length) {
    if (text[index] === '\\') index += 2
    else if (text[index] === '"') break
    else index += 1
  }
  if (index !== text.length - 1) return null
  return text.slice(1, -1).replace(DQ_ESCAPE, unescapeDq)
}

const parseBody = (body: string): SnapshotNode | null => {
  let head: ParsedKey | null
  let rest: string
  if (body.startsWith("'")) {
    const split = splitSingleQuoted(body)
    if (split === null) return null
    head = parseKey(split.key)
    if (head === null || head.end !== split.key.length) return null
    rest = split.rest
  } else {
    head = parseKey(body)
    if (head === null) return null
    rest = body.slice(head.end)
  }
  let value: string | null
  if (rest === '' || rest === ':') value = null
  else if (rest.startsWith(': ')) {
    value = parseValue(rest.slice(2))
    if (value === null) return null
  } else return null
  let kind: SnapshotNodeKind
  if (head.role.startsWith('/')) kind = 'prop'
  else if (head.role === 'text' && head.name === null && head.attrs.length === 0) kind = 'text'
  else kind = 'element'
  let uid: string | null = null
  for (const [key, attrValue] of head.attrs) {
    if (key === 'ref') {
      uid = attrValue
      break
    }
  }
  return makeSnapshotNode({
    kind,
    role: head.role,
    name: head.name,
    attrs: head.attrs,
    value,
    uid
  })
}

const parseLine = (content: string): SnapshotNode => {
  if (!content.startsWith('- ')) return makeSnapshotNode({ kind: 'opaque', raw: content })
  const parsed = parseBody(content.slice(2))
  return parsed !== null ? parsed : makeSnapshotNode({ kind: 'opaque', raw: content })
}

export function parse(text: string): SnapshotNode[] {
  const roots: SnapshotNode[] = []
  const stack: { indent: number; node: SnapshotNode }[] = []
  for (const rawLine of text.split('\n')) {
    let line = rawLine
    while (line.endsWith('\r')) line = line.slice(0, -1)
    if (pyStrip(line) === '') continue
    let indent = 0
    while (indent < line.length && line[indent] === ' ') indent += 1
    const node = parseLine(line.slice(indent))
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop()
    if (stack.length >= MAX_DEPTH) stack.length = MAX_DEPTH - 1
    if (stack.length > 0) (stack[stack.length - 1].node.children as SnapshotNode[]).push(node)
    else roots.push(node)
    stack.push({ indent, node })
  }
  return roots
}

// ------------------------------------------------------------------ rendering primitives

const hasColonSpaceOrEnd = (text: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (ch !== '\n' && ch !== ':') continue
    const next = index + 1
    if (next === text.length) return true
    if (isPySpaceChar(text[next])) return true
    if (next === text.length - 1 && text[next] === '\n') return true
  }
  return false
}

const needsQuotes = (text: string): boolean => {
  if (text === '') return true
  if (isPySpaceChar(firstChar(text)) || isPySpaceChar(lastChar(text))) return true
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)) return true
  if (text.startsWith('-') || text.startsWith('[')) return true
  if (hasColonSpaceOrEnd(text)) return true
  if (new RegExp(`[${PY_SPACE_CLASS}]#`).test(text)) return true
  if (/[\n\r]/.test(text)) return true
  if ('&*],?!>|@"\'#%'.includes(firstChar(text))) return true
  if (/[{}`]/.test(text)) return true
  if (JS_NUMBER.test(text)) return true
  if (YAML_WORDS.has(text.toLowerCase())) return true
  return false
}

/** Exposed for differential tests against Python `_JS_NUMBER.fullmatch`. */
export const snapshotIsJsNumber = (text: string): boolean => JS_NUMBER.test(text)

/** Exposed for differential tests against Python `_needs_quotes`. */
export const snapshotNeedsQuotes = (text: string): boolean => needsQuotes(text)

const escapeChar = (ch: string): string =>
  DQ_ENCODE[ch] !== undefined
    ? DQ_ENCODE[ch]
    : `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`

const quoteValue = (text: string): string => {
  if (!needsQuotes(text)) return text
  return `"${text.replace(DQ_NEEDS, escapeChar)}"`
}

const keyOf = (node: SnapshotNode): string => {
  let key = node.role
  if (node.name !== null) key += ` ${JSON.stringify(node.name)}`
  for (const [k, v] of node.attrs) key += v === null ? ` [${k}]` : ` [${k}=${v}]`
  if (node.kind === 'element' && needsQuotes(key)) return `'${key.replace(/'/g, "''")}'`
  return key
}

export function lineOf(node: SnapshotNode): string {
  if (node.kind === 'opaque') return node.raw
  const key = keyOf(node)
  if (node.value !== null) return `${key}: ${quoteValue(node.value)}`
  return node.children.length > 0 ? `${key}:` : key
}

const renderLine = (node: SnapshotNode, level: number): string => {
  const indent = '  '.repeat(level)
  if (node.kind === 'opaque') return indent + node.raw
  return `${indent}- ${lineOf(node)}`
}

export function* walk(
  nodes: readonly SnapshotNode[]
): Generator<[SnapshotNode, number, SnapshotNode | null], void, void> {
  const stack: [SnapshotNode, number, SnapshotNode | null][] = []
  for (let index = nodes.length - 1; index >= 0; index -= 1) stack.push([nodes[index], 0, null])
  while (stack.length > 0) {
    const [node, depth, parent] = stack.pop()!
    yield [node, depth, parent]
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push([node.children[index], depth + 1, node])
    }
  }
}

const renderLines = (nodes: readonly SnapshotNode[]): [string, SnapshotNode][] => {
  const out: [string, SnapshotNode][] = []
  for (const [node, level] of walk(nodes)) out.push([renderLine(node, level), node])
  return out
}

export function toText(nodes: readonly SnapshotNode[]): string {
  return renderLines(nodes)
    .map(([line]) => line)
    .join('\n')
}

export const nodeRef = (node: SnapshotNode): string | null => node.ref

export function indexRefs(nodes: readonly SnapshotNode[]): Map<string, SnapshotNode> {
  const out = new Map<string, SnapshotNode>()
  for (const [node] of walk(nodes)) {
    const ref = nodeRef(node)
    if (ref) out.set(ref, node)
  }
  return out
}

export const nodeFingerprint = (node: SnapshotNode): SnapshotFingerprint => [
  node.role,
  node.name ?? ''
]

export function fingerprints(nodes: readonly SnapshotNode[]): Map<string, SnapshotFingerprint> {
  const out = new Map<string, SnapshotFingerprint>()
  for (const [ref, node] of indexRefs(nodes)) out.set(ref, nodeFingerprint(node))
  return out
}

export function isInteractive(node: SnapshotNode): boolean {
  if (node.kind !== 'element') return false
  if (INTERACTIVE_ROLES.has(node.role) || node.attrs.some(([key]) => key === 'cursor')) return true
  return node.attrs.some(([key]) => STATE_ATTRS.has(key))
}

const isActionable = (node: SnapshotNode): boolean => {
  if (isInteractive(node)) return true
  return Boolean(nodeRef(node)) && !CONTAINER_ROLES.has(node.role)
}

export function dropAriaHidden(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  const out: SnapshotNode[] = []
  for (const node of nodes) {
    if (node.attrs.some(([key]) => key === 'aria-hidden')) continue
    out.push(withNode(node, { children: dropAriaHidden(node.children) }))
  }
  return out
}

export function keepsRef(node: SnapshotNode): boolean {
  if (isInteractive(node) || SCOPE_ROLES.has(node.role)) return true
  return CONTAINER_ROLES.has(node.role) && Boolean(node.name)
}

export function pruneRefs(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  const out: SnapshotNode[] = []
  for (const node of nodes) {
    const keep = keepsRef(node)
    const attrs = keep ? node.attrs : node.attrs.filter(([key]) => key !== 'ref')
    out.push(withNode(node, { attrs, children: pruneRefs(node.children) }))
  }
  return out
}

export function stripNoise(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  const out: SnapshotNode[] = []
  for (const node of nodes) {
    const drop = INTERACTIVE_ROLES.has(node.role)
      ? new Set(['cursor'])
      : new Set(['cursor', 'active'])
    const attrs = node.attrs.filter(([key]) => !drop.has(key))
    out.push(withNode(node, { attrs, children: stripNoise(node.children) }))
  }
  return out
}

export function dropLabelEcho(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  const names = new Set<string>()
  for (const node of nodes) {
    if (node.name && isInteractive(node)) names.add(normalize(node.name))
  }
  const out: SnapshotNode[] = []
  for (const node of nodes) {
    if (node.kind === 'text' && names.has(normalize(node.value ?? ''))) continue
    out.push(withNode(node, { children: dropLabelEcho(node.children) }))
  }
  return out
}

const plainWrapper = (node: SnapshotNode): boolean =>
  node.kind === 'element' &&
  node.name === null &&
  node.value === null &&
  node.attrs.length === 0 &&
  node.children.length > 0

const leafLike = (node: SnapshotNode): boolean =>
  isInteractive(node) ||
  !node.children.some((child) => child.kind === 'element' || child.kind === 'opaque')

const folds = (node: SnapshotNode, siblings: number): boolean => {
  if (!plainWrapper(node)) return false
  const single = node.children.length === 1
  if (node.role === 'generic') return single || siblings === 1
  if (node.role === 'rowgroup') return single
  return (
    node.role !== undefined && FOLD_ROLES.has(node.role) && single && leafLike(node.children[0])
  )
}

const lift = (child: SnapshotNode, wrapper: SnapshotNode): SnapshotNode =>
  withNode(child, {
    via: child.lifted > 0 ? child.via : wrapper.uid,
    lifted: child.lifted + 1
  })

export function collapseWrappers(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  const out: SnapshotNode[] = []
  for (const original of nodes) {
    const node = withNode(original, { children: collapseWrappers(original.children) })
    if (folds(node, nodes.length)) {
      for (const child of node.children) out.push(lift(child, node))
    } else {
      out.push(node)
    }
  }
  return out
}

export function clean(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  let current = dropAriaHidden(nodes)
  current = pruneRefs(current)
  current = stripNoise(current)
  current = dropLabelEcho(current)
  return collapseWrappers(current)
}

export function splitBoxes(nodes: readonly SnapshotNode[]): {
  nodes: readonly SnapshotNode[]
  boxes: ReadonlyMap<string, string>
} {
  const boxes = new Map<string, string>()
  const strip = (level: readonly SnapshotNode[]): SnapshotNode[] => {
    const out: SnapshotNode[] = []
    for (const node of level) {
      let box: string | null = null
      for (const [key, value] of node.attrs) {
        if (key === 'box') {
          box = value
          break
        }
      }
      if (box !== null && node.uid) boxes.set(node.uid, box)
      const attrs = node.attrs.filter(([key]) => key !== 'box')
      out.push(withNode(node, { attrs, children: strip(node.children) }))
    }
    return out
  }
  const stripped = strip(nodes)
  return boxes.size > 0 ? { nodes: stripped, boxes } : { nodes, boxes: new Map() }
}

export function addBoxes(
  nodes: readonly SnapshotNode[],
  boxes: ReadonlyMap<string, string>
): SnapshotNode[] {
  if (boxes.size === 0) return [...nodes]
  const out: SnapshotNode[] = []
  for (const node of nodes) {
    const box = node.uid ? boxes.get(node.uid) : undefined
    const attrs: readonly SnapshotAttr[] =
      box !== undefined ? [...node.attrs, ['box', box]] : node.attrs
    out.push(withNode(node, { attrs, children: addBoxes(node.children, boxes) }))
  }
  return out
}

export function selectRef(nodes: readonly SnapshotNode[], ref: string): SnapshotNode[] {
  const node = indexRefs(nodes).get(ref)
  if (node === undefined) throw new UnknownRefError(ref)
  return [node]
}

export function limitDepth(nodes: readonly SnapshotNode[], depth: number): SnapshotNode[] {
  if (depth <= 1) {
    return nodes.map((node) =>
      withNode(node, { children: node.children.filter((child) => child.kind === 'prop') })
    )
  }
  return nodes.map((node) => withNode(node, { children: limitDepth(node.children, depth - 1) }))
}

const matchesQuery = (node: SnapshotNode, needle: string): boolean => {
  const fields = [node.role, node.name, node.value, node.raw]
  return fields.some(
    (field) => typeof field === 'string' && field !== '' && field.toLowerCase().includes(needle)
  )
}

export function filterQuery(nodes: readonly SnapshotNode[], query: string): SnapshotNode[] {
  const needle = query.toLowerCase()
  const kept: SnapshotNode[] = []
  let hit = false
  for (const node of nodes) {
    if (matchesQuery(node, needle)) {
      kept.push(node)
      hit = true
      continue
    }
    const inner = filterQuery(node.children, query)
    if (inner.length > 0) {
      kept.push(withNode(node, { children: inner }))
      hit = true
    } else if (node.kind === 'text' || node.kind === 'prop') {
      kept.push(node)
    }
  }
  return hit ? kept : []
}

const summaryOf = (node: SnapshotNode): string => {
  const parts: string[] = []
  const stack: SnapshotNode[] = [...node.children].reverse()
  while (stack.length > 0) {
    const child = stack.pop()!
    if (isActionable(child) || child.kind === 'prop' || child.kind === 'opaque') continue
    if (child.name) parts.push(child.name)
    if (child.value) parts.push(child.value)
    for (let index = child.children.length - 1; index >= 0; index -= 1) {
      stack.push(child.children[index])
    }
  }
  const text = normalize(parts.join(' '))
  return cpLen(text) <= SUMMARY_CHARS ? text : `${cpSlice(text, 0, SUMMARY_CHARS - 1)}…`
}

const summaryChild = (node: SnapshotNode): SnapshotNode[] => {
  const summary = summaryOf(node)
  return summary ? [makeSnapshotNode({ kind: 'text', role: 'text', value: summary })] : []
}

export function filterInteractive(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  const out: SnapshotNode[] = []
  for (const node of nodes) {
    if (node.kind !== 'element') continue
    if (isActionable(node)) {
      out.push(asActionable(node))
      continue
    }
    const inner = filterInteractive(node.children)
    if (inner.length === 0) continue
    if (SUMMARY_ROLES.has(node.role) && !node.name) {
      const lead = summaryChild(node)
      if (lead.length > 0) {
        out.push(withNode(node, { value: null, children: [...lead, ...inner] }))
        continue
      }
    }
    if (BOUNDARY_ROLES.has(node.role) || (CONTAINER_ROLES.has(node.role) && Boolean(node.name))) {
      out.push(withNode(node, { value: null, children: inner }))
    } else {
      out.push(...inner)
    }
  }
  return out
}

const asActionable = (node: SnapshotNode): SnapshotNode => {
  let children: SnapshotNode[] = []
  for (const child of node.children) {
    if (child.kind === 'prop' || child.kind === 'text') children.push(child)
    else if (child.kind === 'element') children.push(...filterInteractive([child]))
  }
  if (!node.name && node.value === null && !children.some((child) => child.kind === 'text')) {
    children = [...summaryChild(node), ...children]
  }
  return withNode(node, { children })
}

export type SnapshotRenderOptions = Readonly<{
  ref?: string | null
  depth?: number | null
  query?: string | null
  interactive?: boolean
  maxChars?: number | null
}>

export function render(
  nodes: readonly SnapshotNode[],
  options: SnapshotRenderOptions = {}
): SnapshotRendered {
  const { ref = null, depth = null, query = null, interactive = false, maxChars = null } = options
  if (depth !== null && depth < 1) throw new Error('depth must be at least 1')
  let current = [...nodes]
  if (ref !== null) current = selectRef(current, ref)
  if (interactive) current = filterInteractive(current)
  if (query) current = filterQuery(current, query)
  if (depth !== null) current = limitDepth(current, depth)
  const lines = renderLines(current)
  const totalLines = lines.length
  let kept = totalLines
  if (maxChars !== null) {
    let used = -1
    for (let index = 0; index < lines.length; index += 1) {
      used += cpLen(lines[index][0]) + 1
      if (used > maxChars) {
        kept = index
        break
      }
    }
  }
  const shown = lines.slice(0, kept)
  const cut = lines.slice(kept)
  const shownFingerprints = new Map<string, SnapshotFingerprint>()
  for (const [, node] of shown) {
    const ref = nodeRef(node)
    if (ref) shownFingerprints.set(ref, nodeFingerprint(node))
  }
  return Object.freeze({
    text: shown.map(([line]) => line).join('\n'),
    totalLines,
    cutLines: cut.length,
    cutRefs: cut.filter(([, node]) => Boolean(nodeRef(node))).length,
    fingerprints: shownFingerprints
  })
}

// ------------------------------------------------------------------ probe-input cleaning (hidden.py)

export type BrowserProbeResult = Readonly<{
  hidden: ReadonlySet<string>
  visible: ReadonlySet<string>
  candidates: ReadonlySet<string>
  passwords: readonly string[]
  truncated: boolean
}>

export type BrowserProbeApplyOutcome = Readonly<{
  nodes: SnapshotNode[]
  dropped: number
  passwords: readonly string[]
}>

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const probeStrings = (value: unknown, limit: number | null): string[] => {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    out.push(limit === null ? item : cpSlice(item, 0, limit))
  }
  return out
}

/** KT `ProbeResult.merge(frames)`: merge raw per-frame probe dicts; malformed entries skipped. */
export function mergeProbeResults(frames: readonly unknown[]): BrowserProbeResult {
  const hidden = new Set<string>()
  const visible = new Set<string>()
  const passwords: string[] = []
  let truncated = false
  for (const frame of frames) {
    if (!isObjectRecord(frame)) continue
    if (frame.hidden !== undefined) {
      for (const text of probeStrings(frame.hidden, MAX_STRING_CHARS)) {
        if (hidden.size >= MAX_STRINGS) continue
        const norm = normalize(text)
        if (norm !== '') hidden.add(norm)
      }
    }
    if (frame.visible !== undefined) {
      for (const text of probeStrings(frame.visible, MAX_STRING_CHARS)) {
        if (visible.size >= MAX_STRINGS) continue
        const norm = normalize(text)
        if (norm !== '') visible.add(norm)
      }
    }
    for (const value of probeStrings(frame.passwords, null)) {
      if (pyStrip(value) !== '' && !passwords.includes(value) && passwords.length < MAX_PASSWORDS) {
        passwords.push(value)
      }
    }
    if (frame.truncated === true) truncated = true
  }
  const candidates = new Set<string>()
  for (const text of hidden) {
    if (!visible.has(text)) candidates.add(text)
  }
  return Object.freeze({
    hidden,
    visible,
    candidates,
    passwords: Object.freeze(passwords),
    truncated
  })
}

export const probeCandidates = (probe: BrowserProbeResult): ReadonlySet<string> => {
  if (probe.candidates !== undefined) return probe.candidates
  const out = new Set<string>()
  for (const text of probe.hidden) {
    if (!probe.visible.has(text)) out.add(text)
  }
  return out
}

const hasInteractive = (node: SnapshotNode): boolean => {
  for (const [child] of walk(node.children)) {
    if (isInteractive(child)) return true
  }
  return false
}

const countOccurrences = (text: string, needle: string): number => {
  if (needle === '') return 0
  let count = 0
  let index = 0
  while (true) {
    const found = text.indexOf(needle, index)
    if (found < 0) break
    count += 1
    index = found + needle.length
  }
  return count
}

const excise = (value: string, runs: readonly string[]): [string, number] => {
  let text = normalize(value)
  let cuts = 0
  for (const run of runs) {
    if (!text.includes(run)) continue
    if (cpLen(run) >= PROBE_CLIP_CHARS) {
      const index = text.indexOf(run)
      text = cpSlice(text, 0, cpLen(text.slice(0, index)))
      cuts += 1
    } else {
      cuts += countOccurrences(text, run)
      text = text.split(run).join(' ')
    }
  }
  return cuts > 0 ? [normalize(text), cuts] : [value, 0]
}

const isHiddenText = (
  text: string,
  candidates: ReadonlySet<string>,
  runs: readonly string[]
): boolean => {
  const norm = normalize(text)
  if (candidates.has(norm)) return true
  return runs.some((run) => cpLen(run) >= PROBE_CLIP_CHARS && norm.startsWith(run))
}

const dropHiddenNodes = (
  nodes: readonly SnapshotNode[],
  candidates: ReadonlySet<string>,
  runs: readonly string[]
): [SnapshotNode[], number] => {
  const out: SnapshotNode[] = []
  let dropped = 0
  for (const node of nodes) {
    if (node.kind === 'prop' || node.kind === 'opaque' || isInteractive(node)) {
      out.push(node)
      continue
    }
    if (hasInteractive(node)) {
      const [children, count] = dropHiddenNodes(node.children, candidates, runs)
      out.push(withNode(node, { children }))
      dropped += count
      continue
    }
    const own = node.value !== null ? node.value : node.name
    if (own !== null && own !== undefined && isHiddenText(own, candidates, runs)) {
      dropped += 1
      continue
    }
    let current = node
    if (node.value !== null) {
      const [value, cuts] = excise(node.value, runs)
      dropped += cuts
      if (!value) continue
      current = withNode(node, { value })
    }
    const [children, count] = dropHiddenNodes(node.children, candidates, runs)
    dropped += count
    if (
      node.children.length > 0 &&
      children.length === 0 &&
      current.name === null &&
      current.value === null
    ) {
      continue
    }
    out.push(withNode(current, { children }))
  }
  return [out, dropped]
}

export function dropHidden(
  nodes: readonly SnapshotNode[],
  probe: BrowserProbeResult
): Readonly<{ nodes: SnapshotNode[]; dropped: number }> {
  const candidates = probeCandidates(probe)
  if (candidates.size === 0) return { nodes: [...nodes], dropped: 0 }
  const runs = [...candidates]
    .filter((candidate) => cpLen(candidate) >= MIN_EXCISE_CHARS)
    .sort((a, b) => cpLen(b) - cpLen(a))
  const [out, dropped] = dropHiddenNodes(nodes, candidates, runs)
  return { nodes: out, dropped }
}

const redactText = (
  text: string | null,
  secrets: readonly string[],
  exact: ReadonlySet<string>
): string | null => {
  if (text === null) return null
  if (exact.has(pyStrip(text))) return REDACTED
  let out = text
  for (const secret of secrets) out = out.split(secret).join(REDACTED)
  return out
}

const redactNodes = (
  nodes: readonly SnapshotNode[],
  secrets: readonly string[],
  exact: ReadonlySet<string>
): SnapshotNode[] =>
  nodes.map((node) =>
    withNode(node, {
      name: redactText(node.name, secrets, exact),
      value: redactText(node.value, secrets, exact),
      raw: redactText(node.raw, secrets, exact) ?? '',
      children: redactNodes(node.children, secrets, exact)
    })
  )

export function redactPasswords(
  nodes: readonly SnapshotNode[],
  passwords: readonly string[]
): SnapshotNode[] {
  const values = new Set(passwords.filter((password) => pyStrip(password) !== ''))
  if (values.size === 0) return [...nodes]
  const longValues = new Set<string>()
  for (const value of values) {
    if (cpLen(value) >= MIN_SUBSTRING_PASSWORD) {
      longValues.add(value)
      longValues.add(normalize(value))
    }
  }
  const secrets = [...longValues].sort((a, b) => cpLen(b) - cpLen(a))
  const exact = new Set<string>()
  for (const value of values) {
    exact.add(value)
    exact.add(normalize(value))
  }
  return redactNodes(nodes, secrets, exact)
}

export function withholdFieldValues(nodes: readonly SnapshotNode[]): SnapshotNode[] {
  return nodes.map((node) =>
    withNode(node, {
      value: node.role === TEXT_FIELD_ROLE && node.value !== null ? WITHHELD : node.value,
      children: withholdFieldValues(node.children)
    })
  )
}

export function applyProbe(
  nodes: readonly SnapshotNode[],
  probe: BrowserProbeResult
): BrowserProbeApplyOutcome {
  const outcome = dropHidden(nodes, probe)
  return {
    nodes: redactPasswords(outcome.nodes, probe.passwords),
    dropped: outcome.dropped,
    passwords: probe.passwords
  }
}
