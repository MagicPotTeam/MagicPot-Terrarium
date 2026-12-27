/**
 * Takes the model keys out of the text that ComfyUI writes into a picture: the prompt and the
 * workflow it was made with. All of it happens in memory, nothing here is logged, and no pixel
 * changes. PNG and WEBP are cleaned; anything else is only looked at.
 *
 * Only what is inside a JSON string is ever changed, or plain text that is no JSON at all: a
 * number, the shape of the document and the like stay as they are.
 *
 * - What a key box holds (a field that `KEY_INPUT` names) is emptied, however short it is.
 * - A key that cannot be taken for a word or a number (16 characters or more, or 8 with both letters
 *   and digits), given or found in a key box, goes from every string.
 * - Any other is not searched for. The workflow's `widgets_values` have no names, so there it goes
 *   only from the node that the prompt has under the same id. A given one that is still the whole of
 *   a JSON string value afterwards is reported as still there, wherever that is; the bytes stay. A
 *   number is never taken for a key.
 * - Not reported either: a key shorter than 16 characters of nothing but letters, `-` and `_`, such
 *   as is typed in for a server that asks for none. In a field that is not named like a key box it
 *   stays, and nothing says so.
 *
 * Text is read as one character per byte, and every change keeps the length, so the offsets inside
 * EXIF stay right.
 */
import zlib from 'node:zlib'

import { KEY_INPUT, PLACEHOLDERS, couldBeKey, isWord, searchable } from './llmKeySwap'

export type CleanedPicture = {
  /** The very bytes that were given, when nothing was changed. */
  bytes: Uint8Array
  changed: boolean
  /** A key is still in the picture, or part of it could not be looked into. */
  stillThere: boolean
}

/** What one block of text, and all of them together, may take up once unpacked. */
const MAX_BLOCK = 16 * 1024 * 1024
const MAX_ALL = 32 * 1024 * 1024
/** How deep strings of JSON inside strings of JSON are followed, and objects inside objects. */
const MAX_LAYERS = 8
const MAX_DEPTH = 200
/** More keys than this in one picture are not searched for, and it is reported as not cleaned. */
const MAX_KEYS = 64
/**
 * Far more than a real picture has of anything: values in one document, escapes in one string,
 * chunks or segments in one file. Beyond it the picture is given back as it is, as not cleaned.
 */
const MAX_PARTS = 1_000_000
const MAX_CHUNKS = 200_000
const MAX_SEGMENTS = 10_000

class TooMuch extends Error {}

const limit = (count: number, most: number): void => {
  if (count > most) throw new TooMuch()
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PIXEL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'fdAT', 'IEND'])

type Block = {
  text: string
  /** Puts changed text back; absent for what is only looked at. */
  write?: (text: string) => void
}

type Parsed = {
  blocks: Block[]
  /** Something that may hold text could not be read. */
  unread: boolean
  /** Not all of the file is in the blocks: its bytes are to be searched for key boxes too. */
  raw?: boolean
  /** The picture with the written blocks in it; absent for a format that is not rewritten. */
  build?: () => Buffer
}

// ------------------------------------------------------------------ what is a key

const asBytes = (text: string): string => Buffer.from(text, 'utf8').toString('latin1')

const heldIn = (value: string): string => value.replace(/^\s*Bearer\s+/i, '').trim()

const isFilled = (value: string): boolean => {
  const held = heldIn(value)
  return held !== '' && !PLACEHOLDERS.has(held.toLowerCase())
}

/** A key box as it stands in bytes that are not taken apart; its quotes may be escaped. */
const RAW_BOX =
  /(?:api_?key|access_?token|auth_token|secret_?key)\\{0,64}"[ \t\r\n]{0,64}:[ \t\r\n]{0,64}\\{0,64}"([^"\0]{0,64})/gi

function rawBoxIn(text: string): boolean {
  for (const match of text.matchAll(RAW_BOX)) {
    let value = match[1]!
    while (value.endsWith('\\')) value = value.slice(0, -1)
    if (isFilled(value)) return true
  }
  return false
}

/** The same over a file of any size, a piece at a time; the pieces overlap. */
function rawBoxAnywhere(file: Buffer): boolean {
  const step = 4 * 1024 * 1024
  for (let at = 0; at < file.length; at += step)
    if (rawBoxIn(file.toString('latin1', at, at + step + 16 * 1024))) return true
  return false
}

// ------------------------------------------------------------------ JSON, with where things are

type Text = { kind: 'string'; open: number; close: number }
type Json =
  | Text
  | { kind: 'object'; members: Array<{ name: Text; value: Json }> }
  | { kind: 'array'; items: Json[] }
  | { kind: 'other'; start: number; end: number }

type Read = { node: Json; next: number } | { node?: undefined; next: number }

/** `NaN` and `Infinity` are what Python writes. */
const BARE = /-?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|Infinity)|true|false|null|NaN/y

function closingQuote(s: string, open: number): number {
  for (let at = s.indexOf('"', open + 1); at >= 0; at = s.indexOf('"', at + 1)) {
    let slashes = 0
    while (s[at - 1 - slashes] === '\\') slashes++
    if (slashes % 2 === 0) return at
  }
  return -1
}

/** The value that starts at `at`; without a node, `next` says how far it was read. */
function read(s: string, at: number, depth: number, seen: { values: number }): Read {
  const space = (i: number): number => {
    while (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || s[i] === '\n') i++
    return i
  }
  const start = space(at)
  limit(depth, MAX_DEPTH)
  limit(++seen.values, MAX_PARTS)
  if (s[start] === '"') {
    const close = closingQuote(s, start)
    return close < 0
      ? { next: s.length }
      : { node: { kind: 'string', open: start, close }, next: close + 1 }
  }
  if (s[start] !== '{' && s[start] !== '[') {
    BARE.lastIndex = start
    if (!BARE.test(s)) return { next: start }
    return { node: { kind: 'other', start, end: BARE.lastIndex }, next: BARE.lastIndex }
  }
  const object = s[start] === '{'
  const close = object ? '}' : ']'
  const members: Array<{ name: Text; value: Json }> = []
  const items: Json[] = []
  let i = space(start + 1)
  while (s[i] !== close) {
    let name: Text | undefined
    if (object) {
      const key = read(s, i, depth + 1, seen)
      if (key.node?.kind !== 'string') return { next: key.node ? i : key.next }
      name = key.node
      i = space(key.next)
      if (s[i] !== ':') return { next: i }
      i++
    }
    const value = read(s, i, depth + 1, seen)
    if (!value.node) return value
    if (name) members.push({ name, value: value.node })
    else items.push(value.node)
    i = space(value.next)
    if (s[i] === ',') i = space(i + 1)
    else if (s[i] !== close) return { next: i }
  }
  return { node: object ? { kind: 'object', members } : { kind: 'array', items }, next: i + 1 }
}

type Document = { node: Json; start: number; end: number }

/** The JSON in a text without NUL: whole objects and arrays, after any `prompt:` before them. */
function documentsOf(piece: string): Document[] {
  const found: Document[] = []
  // A lone string counts only where a value would start: at the front, or after `name:`.
  const opener = /[{[]|(?<![^:])"/g
  const seen = { values: 0 }
  for (let match = opener.exec(piece); match; match = opener.exec(piece)) {
    const { node, next } = read(piece, match.index, 0, seen)
    if (node) found.push({ node, start: match.index, end: next })
    opener.lastIndex = Math.max(match.index + 1, next)
  }
  return found
}

/** Whether `[a, end)` lies wholly in one of the documents, which are in order. */
function insideDocument(documents: Document[], a: number, end: number): boolean {
  let low = 0
  let high = documents.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (documents[middle]!.start <= a) low = middle + 1
    else high = middle
  }
  return low > 0 && documents[low - 1]!.end >= end
}

/** Runs over the NUL-ended pieces of a block, as EXIF holds several strings. */
function eachPiece(text: string, run: (piece: string, base: number) => void): void {
  for (let base = 0; base < text.length;) {
    const nul = text.indexOf('\0', base)
    const end = nul < 0 ? text.length : nul
    if (end > base) run(text.slice(base, end), base)
    base = end + 1
  }
}

// ------------------------------------------------------------------ inside one string

type Decoded = {
  s: string
  /** Where character `i` of `s` starts, and ends, in the text that the string was taken from. */
  from: (i: number) => number
  to: (i: number) => number
}

const ESCAPES: Record<string, string> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t'
}

/** What a JSON string says, as bytes. */
function decoded(source: string, { open, close }: Text): Decoded {
  const body = source.slice(open + 1, close)
  if (!body.includes('\\')) return { s: body, from: (i) => open + 1 + i, to: (i) => open + 2 + i }

  const out: string[] = []
  // One entry for each run that was copied (width 0) and for each escape.
  const starts: number[] = []
  const sources: number[] = []
  const widths: number[] = []
  let length = 0
  const add = (chars: string, at: number, width: number): void => {
    if (chars === '') return
    limit(starts.length, MAX_PARTS)
    starts.push(length)
    sources.push(at)
    widths.push(width)
    out.push(chars)
    length += chars.length
  }
  const unicodeAt = (i: number): number | null => {
    const hex = body[i] === '\\' && body[i + 1] === 'u' ? body.slice(i + 2, i + 6) : ''
    return /^[0-9a-fA-F]{4}$/.test(hex) ? parseInt(hex, 16) : null
  }
  for (let i = 0; i < body.length;) {
    const slash = body.indexOf('\\', i)
    const stop = slash < 0 ? body.length : slash
    add(body.slice(i, stop), open + 1 + i, 0)
    i = stop
    if (slash < 0) break
    const next = body[i + 1] ?? ''
    const unit = next === 'u' ? unicodeAt(i) : null
    let width = 2
    let chars = Object.hasOwn(ESCAPES, next) ? ESCAPES[next]! : body.slice(i, i + 2)
    if (unit !== null) {
      const low = unit >= 0xd800 && unit < 0xdc00 ? unicodeAt(i + 6) : null
      const paired = low !== null && low >= 0xdc00 && low < 0xe000
      width = paired ? 12 : 6
      chars = asBytes(paired ? String.fromCharCode(unit, low) : String.fromCharCode(unit))
    }
    add(chars, open + 1 + i, width)
    i += width
  }
  const segment = (i: number): number => {
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (starts[middle]! <= i) low = middle
      else high = middle - 1
    }
    return low
  }
  return {
    s: out.join(''),
    from: (i) => {
      const n = segment(i)
      return widths[n] === 0 ? sources[n]! + i - starts[n]! : sources[n]!
    },
    to: (i) => {
      const n = segment(i)
      return widths[n] === 0 ? sources[n]! + i - starts[n]! + 1 : sources[n]! + widths[n]!
    }
  }
}

// ------------------------------------------------------------------ what to take out

type Context = {
  /** The keys that are searched for, as bytes, the longest first. */
  keys: string[]
  /** Node id in the prompt → what its key boxes hold. */
  slots: Map<string, Set<string>>
  /** Given keys that are not searched for but are reported, as bytes. */
  short: Set<string>
  tooMany: boolean
  /** Ids of nodes with a key, gone through over all the workflows. */
  work: number
  /** Set while looking: a key box in what is no whole JSON. */
  loose: boolean
}

/**
 * `[a, end)` becomes spaces, except for the two quotes `[a, openEnd)` and `[b, end)`, which move
 * together to the front: a string that is emptied. A key in running text has no quotes to keep.
 */
type Edit = { a: number; openEnd: number; b: number; end: number }

const emptied = ({ open, close }: Text): Edit => ({
  a: open,
  openEnd: open + 1,
  b: close,
  end: close + 1
})

/** The members of an object by name, looked up once. */
const MEMBERS = new WeakMap<Json, Map<string, Json>>()
function member(node: Json | undefined, piece: string, name: string): Json | undefined {
  if (node?.kind !== 'object') return undefined
  let map = MEMBERS.get(node)
  if (!map) {
    map = new Map(node.members.map((m) => [decoded(piece, m.name).s, m.value]))
    MEMBERS.set(node, map)
  }
  return map.get(name)
}
const itemsOf = (node: Json | undefined): Json[] => (node?.kind === 'array' ? node.items : [])
const textOf = (node: Json | undefined, piece: string): string => {
  if (node?.kind === 'string') return decoded(piece, node).s
  return node?.kind === 'other' ? piece.slice(node.start, node.end) : ''
}

/** The key boxes anywhere in a block: what they hold, and, for a prompt, which node has them. */
function collect(text: string, layer: number, held: Set<string>, slots: Context['slots']): void {
  eachPiece(text, (piece) => {
    for (const { node: document } of documentsOf(piece)) {
      if (layer === 0 && document.kind === 'object')
        for (const { name, value: node } of document.members) {
          const inputs = member(node, piece, 'inputs')
          if (inputs?.kind !== 'object' || !member(node, piece, 'class_type')) continue
          for (const input of inputs.members) {
            if (input.value.kind !== 'string' || !KEY_INPUT.test(decoded(piece, input.name).s))
              continue
            const value = decoded(piece, input.value).s
            if (!isFilled(value)) continue
            const id = decoded(piece, name).s
            slots.set(id, (slots.get(id) ?? new Set<string>()).add(value).add(heldIn(value)))
          }
        }
      const walk = (node: Json): void => {
        if (node.kind === 'array') node.items.forEach(walk)
        else if (node.kind === 'object')
          for (const { name, value } of node.members) {
            if (value.kind === 'string' && KEY_INPUT.test(decoded(piece, name).s)) {
              const key = heldIn(decoded(piece, value).s)
              if (couldBeKey(key)) held.add(key)
            }
            walk(value)
          }
        else if (node.kind === 'string' && layer < MAX_LAYERS) {
          const inner = decoded(piece, node).s
          if (inner.includes('{')) collect(inner, layer + 1, held, slots)
        }
      }
      walk(document)
    }
  })
}

/** The strings in a workflow's `widgets_values` that are what the same node's key box held. */
function widgetKeys(document: Json, piece: string, slots: Context['slots']): Text[] {
  const byList = new Map<Json | undefined, Map<string, Json>>()
  const indexed = (list: Json | undefined): Map<string, Json> => {
    let map = byList.get(list)
    if (!map) {
      map = new Map(itemsOf(list).map((n) => [textOf(member(n, piece, 'id'), piece), n]))
      byList.set(list, map)
    }
    return map
  }
  const top = member(document, piece, 'nodes')
  const subgraphs = indexed(member(member(document, piece, 'definitions'), piece, 'subgraphs'))
  // Several ids can stand for one node (instances of a subgraph): each node is gone through once.
  const wanted = new Map<Json, Set<string>>()
  for (const [id, values] of slots) {
    // `12:5` is node 5 inside the subgraph that node 12 stands for.
    const path = id.split(':', MAX_LAYERS + 1)
    if (path.length > MAX_LAYERS) continue
    let nodes: Map<string, Json> | undefined = indexed(top)
    for (const outer of path.slice(0, -1)) {
      const holder: Json | undefined = nodes?.get(outer)
      const type = holder ? textOf(member(holder, piece, 'type'), piece) : undefined
      const inner = type === undefined ? undefined : subgraphs.get(type)
      nodes = inner ? indexed(member(inner, piece, 'nodes')) : undefined
    }
    const node = nodes?.get(path.at(-1)!)
    if (!node) continue
    const set = wanted.get(node) ?? new Set<string>()
    for (const value of values) set.add(value)
    wanted.set(node, set)
  }
  const found: Text[] = []
  for (const [node, values] of wanted)
    for (const item of itemsOf(member(node, piece, 'widgets_values')))
      if (item.kind === 'string' && values.has(decoded(piece, item).s)) found.push(item)
  return found
}

function stringEdits(piece: string, node: Text, context: Context, layer: number): Edit[] {
  const inner = decoded(piece, node)
  if (context.keys.includes(inner.s)) return [emptied(node)]
  if (layer >= MAX_LAYERS) {
    // Not followed any further, so it is said if there may be something in it.
    if (
      /key|token/i.test(inner.s) ||
      [...context.keys, ...context.short].some((k) => inner.s.includes(k))
    )
      context.loose = true
    return []
  }
  return editsIn(inner.s, context, layer + 1).map(({ a, openEnd, b, end }) => ({
    a: inner.from(a),
    openEnd: openEnd > a ? inner.to(openEnd - 1) : inner.from(a),
    b: b < end ? inner.from(b) : inner.to(end - 1),
    end: inner.to(end - 1)
  }))
}

function editsIn(text: string, context: Context, layer: number): Edit[] {
  const edits: Edit[] = []
  eachPiece(text, (piece, base) => {
    const add = ({ a, openEnd, b, end }: Edit): void =>
      void edits.push({ a: a + base, openEnd: openEnd + base, b: b + base, end: end + base })
    const documents = documentsOf(piece)
    // What does not lie wholly inside JSON is plain text. It is searched as one, so that a key with
    // brackets in it is not cut apart by what looks like a list.
    for (const key of context.keys)
      for (let a = piece.indexOf(key); a >= 0; a = piece.indexOf(key, a + key.length)) {
        if (insideDocument(documents, a, a + key.length)) continue
        add({ a, openEnd: a, b: a + key.length, end: a + key.length })
      }
    const loose = (from: number, to: number): void => {
      const part = piece.slice(from, to)
      if (part.includes('{') && rawBoxIn(part)) context.loose = true
    }
    const walk = (node: Json): void => {
      if (node.kind === 'array') node.items.forEach(walk)
      else if (node.kind === 'string') {
        // A short key is not taken out by value; a string that is nothing else is said to be there.
        if (context.short.size > 0 && context.short.has(heldIn(decoded(piece, node).s)))
          context.loose = true
        stringEdits(piece, node, context, layer).forEach(add)
      } else if (node.kind === 'object')
        for (const { name, value } of node.members) {
          stringEdits(piece, name, context, layer).forEach(add)
          const box =
            value.kind === 'string' &&
            KEY_INPUT.test(decoded(piece, name).s) &&
            isFilled(decoded(piece, value).s)
          if (box) add(emptied(value))
          else walk(value)
        }
    }
    let done = 0
    for (const { node: document, start, end } of documents) {
      loose(done, start)
      done = end
      walk(document)
      if (layer > 0 || context.slots.size === 0) continue
      if (member(document, piece, 'nodes')?.kind !== 'array') continue
      // A real picture has a few workflows and some nodes with a key; this is far beyond that.
      context.work += context.slots.size
      limit(context.work, MAX_PARTS)
      for (const item of widgetKeys(document, piece, context.slots)) add(emptied(item))
    }
    loose(done, piece.length)
  })
  return edits
}

/** The text with the edits made; it is as long as before. */
function applied(text: string, edits: Edit[]): string {
  const parts: string[] = []
  let done = 0
  // One that lies inside another has gone with it; one that only begins inside takes the rest too.
  for (const { a, openEnd, b, end } of edits.sort((x, y) => x.a - y.a || y.end - x.end)) {
    if (a < done) {
      if (end <= done) continue
      parts.push(' '.repeat(end - done))
      done = end
      continue
    }
    const quotes = text.slice(a, openEnd) + text.slice(b, end)
    parts.push(text.slice(done, a), quotes, ' '.repeat(end - a - quotes.length))
    done = end
  }
  parts.push(text.slice(done))
  return parts.join('')
}

/** Most text has nothing in it to look for, and is not taken apart. */
const worthReading = (text: string, { keys, short, slots }: Context): boolean =>
  /key|token/i.test(text) ||
  text.includes('\\') ||
  keys.some((key) => text.includes(key)) ||
  [...short].some((key) => text.includes(key)) ||
  (slots.size > 0 && text.includes('widgets_values'))

function contextFor(blocks: Block[], given: string[]): Context {
  const keys = new Set<string>()
  const short = new Set<string>()
  for (const one of given) {
    const key = one.trim()
    const into = searchable(key) ? keys : isFilled(key) && !isWord(key) ? short : null
    if (!into) continue
    into.add(asBytes(key))
    // A key that Latin-1 can hold is searched for in that form too.
    if (Buffer.from(key, 'latin1').toString('latin1') === key) into.add(key)
  }

  const held = new Set<string>()
  const slots = new Map<string, Set<string>>()
  for (const { text } of blocks)
    if (text.length <= MAX_BLOCK && (/key|token/i.test(text) || text.includes('\\')))
      collect(text, 0, held, slots)

  for (const key of held) if (searchable(key)) keys.add(key)
  const all = [...keys]
  return {
    slots,
    keys: all.slice(0, MAX_KEYS).sort((a, b) => b.length - a.length),
    short,
    tooMany: all.length > MAX_KEYS,
    work: 0,
    loose: false
  }
}

/** A short key as the whole of a string value, in text or bytes that are not taken apart. */
const asWholeValue = (key: string): string[] => [
  `"${key}"`,
  `"Bearer ${key}"`,
  `\\"${key}\\"`,
  `\\"Bearer ${key}\\"`
]

/** Whether a block of the finished picture still has something in it that should have gone. */
function stillHolds(text: string, context: Context): boolean {
  if (text.length > MAX_BLOCK) {
    const whole = [...context.short].flatMap(asWholeValue).some((part) => text.includes(part))
    return whole || text.includes('\\u') || rawBoxIn(text)
  }
  if (!worthReading(text, context)) return false
  context.loose = false
  return editsIn(text, context, 0).length > 0 || context.loose
}

// ------------------------------------------------------------------ formats

function inflated(data: Buffer, budget: { left: number }): string | null {
  // Nothing more is unpacked once the total is used up.
  if (budget.left <= 0) return null
  const most = Math.min(MAX_BLOCK, budget.left)
  try {
    const out = zlib.inflateSync(data, { maxOutputLength: most })
    budget.left -= out.length
    return out.toString('latin1')
  } catch (error) {
    // Unpacking was work that counts, although it gave nothing. What a broken stream got to is not
    // told: it is taken to be what that much input can give at the most.
    // An attempt costs something however small it is, so that there is an end to them.
    const tooLarge = (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
    const tried = Math.min(most, data.length * 1032)
    budget.left -= tooLarge ? most : Math.max(4096, tried)
    return null
  }
}

function parsePng(file: Buffer): Parsed {
  const chunks: Array<{ raw: Buffer }> = []
  const blocks: Block[] = []
  const budget = { left: MAX_ALL }
  let unread = false
  let offset = PNG_SIGNATURE.length
  let ended = false
  while (!ended && offset + 12 <= file.length) {
    const length = file.readUInt32BE(offset)
    const next = offset + 12 + length
    if (next > file.length) break
    const type = file.toString('latin1', offset + 4, offset + 8)
    const data = file.subarray(offset + 8, next - 4)
    const chunk = { raw: file.subarray(offset, next) }
    chunks.push(chunk)
    limit(chunks.length, MAX_CHUNKS)
    offset = next
    ended = type === 'IEND'
    if (PIXEL_CHUNKS.has(type)) continue

    const rewrite = (head: Buffer, body: Buffer): void => {
      const content = Buffer.concat([Buffer.from(type, 'latin1'), head, body])
      const raw = Buffer.alloc(content.length + 8)
      raw.writeUInt32BE(content.length - 4, 0)
      content.copy(raw, 4)
      raw.writeUInt32BE(zlib.crc32(content), raw.length - 4)
      chunk.raw = raw
    }
    const plain = (start: number): void => {
      blocks.push({
        text: data.toString('latin1', start),
        write: (text) => rewrite(data.subarray(0, start), Buffer.from(text, 'latin1'))
      })
    }
    const packed = (start: number): void => {
      const text = inflated(data.subarray(start), budget)
      if (text === null) unread = true
      else
        blocks.push({
          text,
          write: (changed) =>
            rewrite(data.subarray(0, start), zlib.deflateSync(Buffer.from(changed, 'latin1')))
        })
    }
    const nul = data.indexOf(0)
    if ((type === 'tEXt' || type === 'comf') && nul >= 0) plain(nul + 1)
    else if (type === 'zTXt' && nul >= 0) packed(nul + 2)
    else if (type === 'iTXt' && nul >= 0) {
      const language = data.indexOf(0, nul + 3)
      const translated = language < 0 ? -1 : data.indexOf(0, language + 1)
      if (translated < 0) blocks.push({ text: data.toString('latin1') })
      else if (data[nul + 1] === 1) packed(translated + 1)
      else plain(translated + 1)
    } else blocks.push({ text: data.toString('latin1') })
  }
  if (!ended) {
    // Cut short or with a wrong length: left as it is. What is packed beyond here cannot be read.
    const beyond = /[zi]TXt/.test(file.toString('latin1', offset))
    return { blocks, unread: unread || beyond, raw: true }
  }
  const tail = file.subarray(offset)
  if (tail.length > 0) blocks.push({ text: tail.toString('latin1') })
  return {
    blocks,
    unread,
    build: () => Buffer.concat([PNG_SIGNATURE, ...chunks.map((c) => c.raw), tail])
  }
}

function parseWebp(file: Buffer): Parsed {
  const broken = (): Parsed => ({ blocks: [], unread: false, raw: true })
  const out = Buffer.from(file)
  const blocks: Block[] = []
  const end = 8 + file.readUInt32LE(4)
  if (end > file.length) return broken()
  let offset = 12
  while (offset + 8 <= end) {
    const type = file.toString('latin1', offset, offset + 4)
    const length = file.readUInt32LE(offset + 4)
    const start = offset + 8
    if (start + length > end) return broken()
    if (type === 'EXIF' || type === 'XMP ') {
      limit(blocks.length, MAX_SEGMENTS)
      blocks.push({
        text: file.toString('latin1', start, start + length),
        write: (text) => void out.write(text, start, length, 'latin1')
      })
    }
    offset = start + length + (length % 2)
  }
  if (end < file.length) blocks.push({ text: file.toString('latin1', end) })
  return { blocks, unread: false, build: () => out }
}

/** JPEG application and comment segments, and GIF comments: looked at, never rewritten. */
function parseOther(file: Buffer): Parsed {
  const blocks: Block[] = []
  if (file[0] === 0xff && file[1] === 0xd8) {
    let offset = 2
    while (offset + 4 <= file.length && file[offset] === 0xff) {
      const marker = file[offset + 1]!
      if (marker === 0xd9 || marker === 0xda) break
      const length = file.readUInt16BE(offset + 2)
      if (length < 2 || offset + 2 + length > file.length) break
      limit(blocks.length, MAX_SEGMENTS)
      if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)
        blocks.push({ text: file.toString('latin1', offset + 4, offset + 2 + length) })
      offset += 2 + length
    }
    return { blocks, unread: false, raw: true }
  }
  if (file.toString('latin1', 0, 4) === 'GIF8') {
    const table = (flags: number): number => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0)
    let offset = 13 + table(file[10] ?? 0)
    // Comments are gathered in one buffer; the sub-blocks of the pixels are only stepped over.
    let gathered: Buffer | undefined
    const subBlocks = (keep: boolean): string => {
      if (keep) gathered ??= Buffer.allocUnsafe(file.length)
      let used = 0
      while (offset < file.length && file[offset] !== 0) {
        const size = file[offset]!
        if (keep) used += file.copy(gathered!, used, offset + 1, offset + 1 + size)
        offset += 1 + size
      }
      offset += 1
      return keep ? gathered!.toString('latin1', 0, used) : ''
    }
    while (offset < file.length && (file[offset] === 0x21 || file[offset] === 0x2c)) {
      if (file[offset] === 0x21) {
        const comment = file[offset + 1] === 0xfe
        offset += 2
        const text = subBlocks(comment)
        if (comment) {
          limit(blocks.length, MAX_SEGMENTS)
          blocks.push({ text })
        }
      } else {
        offset += 10 + table(file[offset + 9] ?? 0) + 1
        subBlocks(false)
      }
    }
    return { blocks, unread: false, raw: true }
  }
  // Video, models and the like: only the bytes are searched.
  return { blocks: [], unread: false, raw: true }
}

function parse(file: Buffer): Parsed {
  if (file.subarray(0, 8).equals(PNG_SIGNATURE)) return parsePng(file)
  if (
    file.length >= 12 &&
    file.toString('latin1', 0, 4) === 'RIFF' &&
    file.toString('latin1', 8, 12) === 'WEBP'
  )
    return parseWebp(file)
  return parseOther(file)
}

// ------------------------------------------------------------------ the whole picture

/**
 * The picture without the keys. The format is told by the bytes themselves; `mimeType` is what the
 * server called it, and is not relied on.
 */
export function cleanPictureKeys(
  bytes: Uint8Array,
  options: { keys: string[]; mimeType?: string }
): CleanedPicture {
  try {
    const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const parsed = parse(file)
    const context = contextFor(parsed.blocks, options.keys)

    let changed = false
    if (parsed.build)
      for (const { text, write } of parsed.blocks) {
        if (!write || text.length > MAX_BLOCK || !worthReading(text, context)) continue
        const edits = editsIn(text, context, 0)
        if (edits.length === 0) continue
        write(applied(text, edits))
        changed = true
      }
    const result = changed ? parsed.build!() : file

    // Looked at again, from the bytes that are handed on.
    const again = changed ? parse(result) : parsed
    const stillThere =
      again.unread ||
      context.tooMany ||
      context.keys.some(
        (key) => result.includes(key, 0, 'latin1') || result.includes(key, 0, 'utf16le')
      ) ||
      again.blocks.some(({ text }) => stillHolds(text, context)) ||
      // The same for what is not taken apart.
      (again.raw === true &&
        [...context.short]
          .flatMap(asWholeValue)
          .some((part) => result.includes(part, 0, 'latin1'))) ||
      (again.raw === true && rawBoxAnywhere(result))
    return { bytes: changed ? new Uint8Array(result) : bytes, changed, stillThere }
  } catch {
    // Nothing is said about why: the reason could quote what was being read.
    return { bytes, changed: false, stillThere: true }
  }
}
