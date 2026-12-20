/* eslint-disable no-control-regex -- KT control/format character ranges are intentional. */
/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/results.py` and the pure
 * argument/result helpers of `src/kohakuterrarium/builtins/tools/browser/common.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * Pure browser result text: header line, `<page_content ... trust="untrusted">` wrapper,
 * post-action snapshot delta, delta helpers, plus the pure argument readers from common.py. No
 * Electron, CDP, fs, network or config. Page-derived text is wrapped only by the separate
 * `wrapUntrusted` export; the KT formatters return their raw KT text unchanged.
 *
 * Modified for MagicPot (TypeScript port): Python code-point len/slicing and Unicode whitespace
 * are preserved with explicit helpers; `_GAP`/`_TAG_START` is implemented as a deterministic
 * linear scanner instead of a backtracking regex; `Node.fingerprint` comes from
 * `nodeFingerprint(node)`; `SnapshotDiff.fingerprints` is a `Map`; options use objects; the
 * wrapper uses the B2 `BROWSER_PAGE_CONTENT_TRUST` marker. Importing from the HOLD modules is
 * read-only.
 */

import { randomBytes } from 'node:crypto'
import { BROWSER_PAGE_CONTENT_TRUST } from './agentThreadBrowserContract'
import {
  cpLen,
  cpSlice,
  isInteractive,
  lineOf,
  nodeFingerprint,
  normalize,
  type SnapshotFingerprint,
  type SnapshotNode
} from './agentThreadBrowserSnapshot'
import { pyIsDigitString, pyParseInt, pyStripText } from './agentThreadBrowserSecrets'
import { parsePythonJson } from './agentThreadBrowserPyJson'

// ------------------------------------------------------------------ results.py constants

export const HEADER_MAX = 160
export const HEADER_URL = 64
export const LINE_URL = 120
export const LINE_TEXT = 80
export const MAX_LISTED = 5
export const DIFF_MAX_LINES = 40
export const DIFF_MAX_CHARS = 3000
export const WRAPPER_TAG = 'page_content'

export const DIALOG_KINDS: ReadonlySet<string> = new Set([
  'alert',
  'confirm',
  'prompt',
  'beforeunload'
])

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

// Python `\s` (str.isspace) plus the explicit format/zero-width characters in results.py `_GAP`.
const GAP_PATTERN =
  /^[\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]$/u

const isGapChar = (ch: string): boolean => ch !== undefined && GAP_PATTERN.test(ch)

/** `text` on one line: control characters become spaces, runs of spaces collapse. */
export function oneLine(text: string | null | undefined): string {
  return normalize((text ?? '').replace(CONTROL, ' '))
}

/** Shorten `text` to `limit` characters by replacing its middle with `…`. */
export function middle(text: string, limit: number): string {
  const length = cpLen(text)
  if (length <= limit) return text
  const head = Math.floor((limit - 1) / 2)
  return cpSlice(text, 0, head) + '…' + cpSlice(text, length - (limit - 1 - head))
}

/** One line naming the tab, URL and pending dialog kind, at most `HEADER_MAX`. */
export function formatHeader(tabId: string, url: string, dialog: string | null = null): string {
  const parts = [`[${oneLine(tabId)}] ${middle(oneLine(url), HEADER_URL)}`]
  if (dialog) {
    const kind = DIALOG_KINDS.has(dialog) ? dialog : 'dialog'
    parts.push(`dialog pending: ${kind}`)
  }
  return middle(parts.join(' | '), HEADER_MAX)
}

/** The page title as the first line inside the untrusted wrapper. */
export function formatTitle(title: string): string {
  const text = middle(oneLine(title), LINE_TEXT)
  return text ? `Title: "${text}"` : ''
}

/** A fresh random id for one session's `page_content` wrappers. */
export function newToken(): string {
  return randomBytes(8).toString('hex')
}

const HTML_ESCAPE: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;'
}

/** Python `html.escape(text, quote=True)`. */
const htmlEscape = (text: string): string => text.replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch])

/**
 * Deterministic equivalent of results.py `_TAG_START`: matches `<` followed (after any gaps and
 * `/` characters) by `page`, then `_`/`-`/gaps, then `content`, with gaps allowed between every
 * letter; case-insensitive for the ASCII tag words.
 */
const isTagStart = (chars: readonly string[], start: number): boolean => {
  let index = start
  while (index < chars.length && (isGapChar(chars[index]) || chars[index] === '/')) index += 1
  const consumeWord = (word: string): boolean => {
    for (const expected of word) {
      while (index < chars.length && isGapChar(chars[index])) index += 1
      if (index >= chars.length) return false
      if (chars[index].toLowerCase() !== expected) return false
      index += 1
    }
    return true
  }
  if (!consumeWord('page')) return false
  while (
    index < chars.length &&
    (chars[index] === '_' || chars[index] === '-' || isGapChar(chars[index]))
  )
    index += 1
  return consumeWord('content')
}

const escapeTagStarts = (text: string): string => {
  const chars = Array.from(text)
  let out = ''
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] === '<' && isTagStart(chars, index + 1)) out += '&lt;'
    else out += chars[index]
  }
  return out
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Wrap page-derived text in a `page_content` element the page cannot close.
 * `origin` becomes the `origin` attribute; `null` leaves it out.
 */
export function wrapUntrusted(text: string, origin: string | null, token: string): string {
  let body = token ? text.replace(new RegExp(escapeRegExp(token), 'gi'), '[id]') : text
  body = escapeTagStarts(body)
  const attr = origin === null ? '' : `origin="${htmlEscape(origin)}" `
  return `<${WRAPPER_TAG} ${attr}id="${token}" trust="${BROWSER_PAGE_CONTENT_TRUST}">\n${body}\n</${WRAPPER_TAG}>`
}

// ------------------------------------------------------------------ results.py snapshot diff

type Unit = {
  key: string | null
  group: string
  lines: readonly string[]
  depth: number
  role: string
  ref: string | null
  fingerprint: SnapshotFingerprint
  anchor: number | null
}

export type SnapshotDiff = Readonly<{
  text: string
  added: number
  changed: number
  removed: number
  truncated: boolean
  fingerprints: ReadonlyMap<string, SnapshotFingerprint>
  moved: number
}>

const linesEqual = (left: readonly string[], right: readonly string[]): boolean => {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

const unitsOf = (nodes: readonly SnapshotNode[]): Unit[] => {
  const units: Unit[] = []
  const seen = new Map<string, number>()
  const wrappers = new Map<string, string>()
  const identify = (uid: string): string => {
    const count = (seen.get(uid) ?? 0) + 1
    seen.set(uid, count)
    return JSON.stringify([uid, count])
  }
  const visit = (
    siblings: readonly SnapshotNode[],
    depth: number,
    anchor: number | null,
    owner: string | null,
    level: number
  ): void => {
    for (const node of siblings) {
      let parent = owner
      const place = level + node.lifted
      if (node.lifted && node.via) {
        let wrapper = wrappers.get(node.via)
        if (wrapper === undefined) {
          wrapper = identify(node.via)
          wrappers.set(node.via, wrapper)
        }
        parent = wrapper
      }
      const folded = isInteractive(node) ? new Set(['prop', 'text']) : new Set(['prop'])
      const leaves = node.children.filter(
        (child) => folded.has(child.kind) && child.children.length === 0
      )
      const lines = [lineOf(node), ...leaves.map((child) => lineOf(child))]
      const uid = node.uid || node.ref
      const key = uid ? identify(uid) : null
      const ref = node.ref
      units.push({
        key,
        group: JSON.stringify([parent, place]),
        lines,
        depth,
        role: node.role,
        ref,
        fingerprint: nodeFingerprint(node),
        anchor
      })
      const index = units.length - 1
      const inner = !ref && !node.name ? anchor : index
      const rest = node.children.filter((child) => !leaves.includes(child))
      visit(rest, depth + 1, inner, key ?? parent, place + 1)
    }
  }
  visit(nodes, 0, null, null, 0)
  return units
}

/** Positions of one longest increasing subsequence of `values`, in O(n log n). */
const inOrder = (values: readonly number[]): Set<number> => {
  const tails: number[] = []
  const tailAt: number[] = []
  const before: number[] = new Array(values.length).fill(-1)
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    let low = 0
    let high = tails.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (tails[mid] < value) low = mid + 1
      else high = mid
    }
    const k = low
    if (k === tails.length) {
      tails.push(value)
      tailAt.push(index)
    } else {
      tails[k] = value
      tailAt[k] = index
    }
    before[index] = k ? tailAt[k - 1] : -1
  }
  const kept = new Set<number>()
  let cursor = tailAt.length > 0 ? tailAt[tailAt.length - 1] : -1
  while (cursor >= 0) {
    kept.add(cursor)
    cursor = before[cursor]
  }
  return kept
}

const movesOf = (old: readonly Unit[], next: readonly Unit[]): Set<number> => {
  const oldAt = new Map<string, { index: number; group: string }>()
  old.forEach((unit, index) => {
    if (unit.key !== null) oldAt.set(unit.key, { index, group: unit.group })
  })
  const moved = new Set<number>()
  const groups = new Map<string, Array<[number, number]>>()
  next.forEach((unit, index) => {
    const seen = unit.key !== null ? oldAt.get(unit.key) : undefined
    if (!seen) return
    if (seen.group !== unit.group) moved.add(index)
    else {
      const pairs = groups.get(unit.group) ?? []
      pairs.push([seen.index, index])
      groups.set(unit.group, pairs)
    }
  })
  for (const pairs of groups.values()) {
    const kept = inOrder(pairs.map(([oldIndex]) => oldIndex))
    pairs.forEach(([, newIndex], position) => {
      if (!kept.has(position)) moved.add(newIndex)
    })
  }
  return moved
}

const classify = (
  old: readonly Unit[],
  next: readonly Unit[]
): { marks: Map<number, string>; removed: number } => {
  const marks = new Map<number, string>()
  let removed = 0
  const oldKeys = new Map<string, number>()
  old.forEach((unit, index) => {
    if (unit.key !== null) oldKeys.set(unit.key, index)
  })
  const newKeys = new Set<string>()
  for (const unit of next) if (unit.key !== null) newKeys.add(unit.key)
  const oldGroups = new Map<string, number[]>()
  const newGroups = new Map<string, number[]>()
  old.forEach((unit, index) => {
    if (unit.key === null) {
      const group = oldGroups.get(unit.group) ?? []
      group.push(index)
      oldGroups.set(unit.group, group)
    } else if (!newKeys.has(unit.key)) {
      removed += unit.lines.length
    }
  })
  next.forEach((unit, index) => {
    if (unit.key === null) {
      const group = newGroups.get(unit.group) ?? []
      group.push(index)
      newGroups.set(unit.group, group)
      return
    }
    const oldIndex = oldKeys.get(unit.key)
    if (oldIndex === undefined) marks.set(index, '+')
    else if (!linesEqual(old[oldIndex].lines, unit.lines)) marks.set(index, '~')
  })
  for (const [group, news] of newGroups) {
    const pool = new Map<string, { indices: number[]; head: number }>()
    for (const index of oldGroups.get(group) ?? []) {
      const key = JSON.stringify(old[index].lines)
      const queue = pool.get(key) ?? { indices: [], head: 0 }
      queue.indices.push(index)
      pool.set(key, queue)
    }
    oldGroups.delete(group)
    const unmatched: number[] = []
    for (const index of news) {
      const queue = pool.get(JSON.stringify(next[index].lines))
      if (queue && queue.head < queue.indices.length) queue.head += 1
      else unmatched.push(index)
    }
    const leftover: number[] = []
    for (const queue of pool.values()) leftover.push(...queue.indices.slice(queue.head))
    leftover.sort((a, b) => a - b)
    const pairedOld = new Set<number>()
    const pairedNew = new Set<number>()
    const pairs: Array<[number, number]> = []
    for (let index = 0; index < Math.min(leftover.length, unmatched.length); index += 1) {
      const oldIndex = leftover[index]
      const newIndex = unmatched[index]
      if (old[oldIndex].role === next[newIndex].role) {
        pairs.push([oldIndex, newIndex])
        pairedOld.add(oldIndex)
        pairedNew.add(newIndex)
      }
    }
    for (const [, newIndex] of pairs) marks.set(newIndex, '~')
    for (const newIndex of unmatched) if (!pairedNew.has(newIndex)) marks.set(newIndex, '+')
    for (const oldIndex of leftover) {
      if (!pairedOld.has(oldIndex)) removed += old[oldIndex].lines.length
    }
  }
  for (const olds of oldGroups.values()) {
    for (const oldIndex of olds) removed += old[oldIndex].lines.length
  }
  return { marks, removed }
}

/**
 * Lines added and changed between two cleaned snapshots, plus a removed-line count.
 */
export function diffSnapshots(
  before: readonly SnapshotNode[],
  after: readonly SnapshotNode[],
  options?: { maxLines?: number; maxChars?: number }
): SnapshotDiff {
  const maxLines = options?.maxLines ?? DIFF_MAX_LINES
  const maxChars = options?.maxChars ?? DIFF_MAX_CHARS
  const old = unitsOf(before)
  const next = unitsOf(after)
  const { marks, removed } = classify(old, next)
  const moved = movesOf(old, next)
  for (const index of moved) if (!marks.has(index)) marks.set(index, '~')
  let added = 0
  for (const mark of marks.values()) if (mark === '+') added += 1
  const changed = marks.size - added
  if (marks.size === 0 && removed === 0)
    return {
      text: '',
      added: 0,
      changed: 0,
      removed: 0,
      truncated: false,
      fingerprints: new Map(),
      moved: 0
    }

  const body: string[] = []
  const shownRefs = new Map<string, SnapshotFingerprint>()
  let used = -1
  let shown = 0
  let truncated = false
  let context: number | null = -1
  let base = 0
  const sortedMarks = [...marks.keys()].sort((a, b) => a - b)
  for (const index of sortedMarks) {
    const unit = next[index]
    const entry: string[] = []
    const entryUnits: Unit[] = [unit]
    if (!marks.has(unit.anchor as number) && unit.anchor !== context) {
      context = unit.anchor
      base = unit.depth
      if (unit.anchor !== null) {
        const anchorLine = next[unit.anchor].lines[0]
        entry.push('@ ' + (anchorLine.endsWith(':') ? anchorLine.slice(0, -1) : anchorLine))
        entryUnits.push(next[unit.anchor])
      }
    }
    const pad = '  '.repeat(Math.max(0, unit.depth - base))
    const tail = moved.has(index) ? ' (moved)' : ''
    entry.push(`${marks.get(index)} ${pad}- ${unit.lines[0]}${tail}`)
    for (const line of unit.lines.slice(1)) entry.push(`  ${pad}  - ${line}`)
    const cost = entry.reduce((sum, line) => sum + cpLen(line) + 1, 0)
    if (body.length + entry.length > maxLines || used + cost > maxChars) {
      truncated = true
      break
    }
    body.push(...entry)
    for (const entryUnit of entryUnits) {
      if (entryUnit.ref) shownRefs.set(entryUnit.ref, entryUnit.fingerprint)
    }
    used += cost
    shown += 1
  }
  const summary =
    `Page changes (+ added, ~ changed, @ context): ${added} added, ` +
    `${changed} changed${moved.size ? ` (${moved.size} moved)` : ''}, ` +
    `${removed} lines removed`
  const lines = [summary, ...body]
  if (truncated) {
    lines.push(
      `… page changed substantially (${marks.size - shown} more changes not shown);` +
        ' take a snapshot.'
    )
  }
  return {
    text: lines.join('\n'),
    added,
    changed,
    removed,
    truncated,
    fingerprints: shownRefs,
    moved: moved.size
  }
}

// ------------------------------------------------------------------ results.py delta helpers

/** A line for a URL or title change; empty when neither changed. */
export function formatNavigation(
  beforeUrl: string,
  afterUrl: string,
  beforeTitle: string,
  afterTitle: string
): string {
  const titles = `"${middle(oneLine(beforeTitle), LINE_TEXT)}" → "${middle(oneLine(afterTitle), LINE_TEXT)}"`
  if (beforeUrl !== afterUrl) {
    const line = `Navigated: ${middle(oneLine(beforeUrl), LINE_URL)} → ${middle(oneLine(afterUrl), LINE_URL)}`
    return beforeTitle !== afterTitle ? `${line} | title ${titles}` : line
  }
  return beforeTitle !== afterTitle ? `Title changed: ${titles}` : ''
}

/** One line per tab an action opened: `(tab_id, url)`. */
export function formatTabsOpened(tabs: Iterable<readonly [string, string]>): string {
  return [...tabs]
    .map(([tab, url]) => `Tab opened: ${tab} ${middle(oneLine(url), LINE_URL)}`)
    .join('\n')
}

/** Lines for dialogs: `(kind, message)` or `(kind, message, outcome)`. */
export function formatDialogs(
  dialogs: Iterable<readonly [string, string, string?]>,
  pending = false
): string {
  const lines: string[] = []
  for (const entry of dialogs) {
    const kind = entry[0]
    const message = entry[1]
    const rest = entry.slice(2)
    const quoted = `${kind} "${middle(oneLine(message), LINE_TEXT)}"`
    if (pending) {
      lines.push(`Dialog pending: ${quoted} (answer it with the dialog action)`)
    } else {
      lines.push(`Dialog: ${quoted} (${rest.length > 0 ? rest[0] : 'accepted'})`)
    }
  }
  return lines.join('\n')
}

/** One line per finished download: `(suggested filename, saved path)`. */
export function formatDownloads(downloads: Iterable<readonly [string, string]>): string {
  return [...downloads]
    .map(([name, savedPath]) => `Downloaded: ${middle(oneLine(name), LINE_TEXT)} → ${savedPath}`)
    .join('\n')
}

/** Blocked requests `(url, reason)`, listing at most `MAX_LISTED`. */
export function formatBlocked(blocked: Iterable<readonly [string, string]>): string {
  const items = [...blocked]
  if (items.length === 0) return ''
  const noun = items.length === 1 ? 'request' : 'requests'
  const lines = [`Blocked ${items.length} ${noun}:`]
  for (const [url, reason] of items.slice(0, MAX_LISTED)) {
    lines.push(`  ${middle(oneLine(url), LINE_URL)} (${oneLine(reason)})`)
  }
  if (items.length > MAX_LISTED) {
    lines.push(`  … and ${items.length - MAX_LISTED} more`)
  }
  return lines.join('\n')
}

/** How many visually hidden text blocks were removed; empty for zero. */
export function formatHiddenDropped(count: number): string {
  if (count <= 0) return ''
  return `Dropped ${count} visually hidden text block${count === 1 ? '' : 's'}.`
}

/** The line ending a snapshot cut by `max_chars`; empty when nothing was cut. */
export function formatTruncation(cutLines: number, cutRefs: number): string {
  if (cutLines <= 0) return ''
  return (
    `… truncated: ${cutLines} more lines (${cutRefs} refs)` + ' — narrow with ref / depth / query.'
  )
}

/** Join the non-empty parts with newlines. */
export function joinSections(...parts: string[]): string {
  return parts.filter((part) => part).join('\n')
}

// ------------------------------------------------------------------ common.py pure helpers

export const ERROR_ORIGIN = 'browser error detail'
export const TAB_ARG = 'tab'
export const BODY_ARG = 'content'
export const NO_PLUGIN =
  "the browser tools need the browser plugin, which is not loaded for this creature; enable the plugin named 'browser'"
export const FAILED = 'the browser call did not succeed; the result below says why'

const TRUE_WORDS: ReadonlySet<string> = new Set(['true', '1', 'yes', 'y', 'on'])
const FALSE_WORDS: ReadonlySet<string> = new Set(['false', '0', 'no', 'n', 'off', ''])

/** A tool argument is missing or malformed; the message names it and the fix. */
export class ArgumentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArgumentError'
  }
}

/** A stripped non-empty string argument, or `null` when absent or blank. */
export function textArg(
  args: Readonly<Record<string, unknown>> | null | undefined,
  name: string
): string | null {
  const value = args?.[name]
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new ArgumentError(`${name} must be a string`)
  return pyStripText(value) || null
}

/** A boolean argument; text formats may send `"true"` / `"false"`. */
export function boolArg(
  args: Readonly<Record<string, unknown>> | null | undefined,
  name: string,
  defaultValue = false
): boolean {
  const value = args?.[name]
  if (value === null || value === undefined) return defaultValue
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lowered = pyStripText(value).toLowerCase()
    if (TRUE_WORDS.has(lowered) || FALSE_WORDS.has(lowered)) return TRUE_WORDS.has(lowered)
  }
  throw new ArgumentError(`${name} must be true or false`)
}

/** A whole-number argument of at least `minimum`; text formats may send digits. */
export function intArg(
  args: Readonly<Record<string, unknown>> | null | undefined,
  name: string,
  options?: { minimum?: number }
): number | null {
  const minimum = options?.minimum ?? 1
  let value: unknown = args?.[name]
  if (value === null || value === undefined || value === '') return null
  let parsedFromString = false
  if (typeof value === 'string') {
    const stripped = pyStripText(value)
    if (pyIsDigitString(stripped.replace(/^-+/, ''))) {
      value = pyParseInt(stripped)
      parsedFromString = true
    }
  }
  if (
    typeof value === 'boolean' ||
    (!parsedFromString && !Number.isInteger(value)) ||
    (value as number) < minimum
  )
    throw new ArgumentError(`${name} must be a whole number of at least ${minimum}`)
  return value as number
}

const PY_LINEBREAK = new Set([
  '\n',
  '\r',
  '\v',
  '\f',
  '\u001c',
  '\u001d',
  '\u001e',
  '\u0085',
  '\u2028',
  '\u2029'
])

/** Python `str.splitlines()` boundaries. */
export const pySplitLines = (text: string): string[] => {
  const chars = Array.from(text)
  const lines: string[] = []
  let current = ''
  for (let index = 0; index < chars.length; index += 1) {
    const ch = chars[index]
    if (PY_LINEBREAK.has(ch)) {
      lines.push(current)
      current = ''
      if (ch === '\r' && chars[index + 1] === '\n') index += 1
    } else current += ch
  }
  if (current !== '') lines.push(current)
  return lines
}

/** Paths from a list, a JSON list string, or one path per line. */
export function filesList(value: unknown): string[] {
  if (value === null || value === undefined || value === '') return []
  if (typeof value === 'string') {
    const text = pyStripText(value)
    if (text.startsWith('[')) {
      try {
        value = parsePythonJson(text)
      } catch {
        throw new ArgumentError('files must be a list of paths, e.g. ["report.pdf"]')
      }
    } else {
      value = pySplitLines(text)
        .map((line) => pyStripText(line))
        .filter((line) => line !== '')
    }
  }
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string' && pyStripText(item) !== '')
  )
    throw new ArgumentError('files must be a list of non-empty path strings')
  return value.map((item) => pyStripText(item as string))
}

/** The `ToolResult.metadata` envelope that carries `meta` to every surface. */
export function sessionMetadata(meta: Record<string, unknown>): {
  session_metadata: { browser: Record<string, unknown> }
} {
  return { session_metadata: { browser: meta } }
}

/** The `tab` property every browser tool's schema shares. */
export function tabSchema(): { type: 'string'; description: string } {
  return { type: 'string', description: 'Tab id; "" = active tab' }
}

/** The `tab` argument: a tab id such as `t2`, or `null` for the active tab. */
export function tabArg(args: Readonly<Record<string, unknown>> | null | undefined): string | null {
  return textArg(args, TAB_ARG)
}
