/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/observe.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 *
 * The observation pipeline: one page read into a cleaned snapshot tree. Raw snapshot text
 * (secrets redacted, then cut at RAW_SNAPSHOT_MAX_CHARS) -> snapshot.parse -> per-frame
 * hidden-text probe -> hidden.apply_probe -> snapshot.clean. MagicPot adds a MAIN-side raw
 * UTF-8 byte ceiling before any of that (RAW_SNAPSHOT_MAX_BYTES) and injects the thread offload
 * and cancellation signal (B3d pattern). The hidden-text probe/apply helpers from KT
 * `hidden.py` are included here because B3a did not port them; PROBE_JS is copied verbatim
 * from KT `src/kohakuterrarium/browser/hidden.py` (commit 3bd6d3ae..., lines 18-146).
 */

import type { CpuOffload } from './agentThreadBrowserCpuOffload'
import { redactWithEntries, type RedactEntry } from './agentThreadBrowserRedaction'
import {
  MAX_STRINGS,
  cpLen,
  cpSlice,
  clean as cleanSnapshot,
  fingerprints,
  isInteractive,
  normalize,
  parse as parseSnapshot,
  splitBoxes,
  walk,
  type SnapshotFingerprint,
  type SnapshotNode
} from './agentThreadBrowserSnapshot'
import {
  BrowserTimeoutError,
  DialogOpenedError,
  DriverDisconnectedError,
  DriverError,
  PageClosedError,
  pyIsInstance
} from './agentThreadBrowserErrors'
import { blockedReason, type EgressRecord } from './agentThreadBrowserEgress'
import { NetworkPolicy, splitUrl } from './agentThreadBrowserPolicy'
import {
  DOCUMENT_ID_JS,
  probeFrames,
  type FrameView,
  type PageDriver,
  type ProbeFrames
} from './agentThreadBrowserProtocol'
import { browserFramePrefix } from './agentThreadBrowserRefs'
import { formatBlocked } from './agentThreadBrowserResults'
import { pyStripText } from './agentThreadBrowserSecrets'

export { blockedReason }

export const RAW_SNAPSHOT_MAX_CHARS = 1_000_000
/** MagicPot MAIN-side ceiling on the raw snapshot UTF-8 bytes (B5a child uses 4 MiB too). */
export const RAW_SNAPSHOT_MAX_BYTES = 4 * 1024 * 1024
export const RAW_SNAPSHOT_TOO_LARGE_MESSAGE = 'snapshot raw text exceeds the maximum byte size'
export const MAX_FRAME_ORIGINS = 20
export const WITHHELD_NOTE = 'text-field values are withheld'

// ------------------------------------------------------------ hidden.py constants + PROBE_JS

export const REDACTED = '(redacted)'
export const WITHHELD = '(withheld)'
export const TEXT_FIELD_ROLE = 'textbox'
export const PROBE_CLIP_CHARS = 1000
export const MAX_STRING_CHARS = PROBE_CLIP_CHARS
export const MAX_PASSWORDS = 50
export const MIN_EXCISE_CHARS = 16
export const MIN_SUBSTRING_PASSWORD = 4

/** KT `hidden.py` PROBE_JS, copied verbatim (source attribution above). */
export const PROBE_JS = `
() => {
  const MAX_NODES = 20000, MAX_ITEMS = 300, MAX_LEN = 1000, MAX_PASSWORDS = 20;
  const BUDGET_MS = 300;
  const start = performance.now();
  const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
  const clip = (s) => (s.length > MAX_LEN ? s.slice(0, MAX_LEN) : s);
  const hidden = new Set();
  const visible = new Set();
  const passwords = [];
  const counts = new Map();
  let truncated = false;
  let visited = 0;
  const root = document.documentElement;
  if (!root) return { hidden: [], visible: [], passwords: [], truncated: false };
  const docW = Math.max(root.scrollWidth, innerWidth);
  const docH = Math.max(root.scrollHeight, innerHeight);
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "IFRAME", "OBJECT"]);
  const up = (el) => el.parentElement || (el.parentNode && el.parentNode.host) || null;
  const rgba = (c) => {
    const m = /^rgba?\\(([^)]+)\\)$/.exec(c || "");
    if (!m) return null;
    const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(parseFloat);
    return p.length >= 3 ? [p[0], p[1], p[2], p.length > 3 ? p[3] : 1] : null;
  };
  const bgCache = new Map();
  const background = (el) => {
    const chain = [];
    let result = [255, 255, 255, 1];
    for (let cur = el; cur; cur = up(cur)) {
      if (bgCache.has(cur)) { result = bgCache.get(cur); break; }
      chain.push(cur);
      const st = getComputedStyle(cur);
      if (st.backgroundImage && st.backgroundImage !== "none") { result = null; break; }
      const c = rgba(st.backgroundColor);
      if (c === null) { result = null; break; }
      if (c[3] >= 0.99) { result = c; break; }
      if (c[3] > 0.01) { result = null; break; }
    }
    for (const e of chain) bgCache.set(e, result);
    return result;
  };
  const clipsText = (el) => {
    for (let cur = el, i = 0; cur && i < 4; cur = up(cur), i++) {
      const st = getComputedStyle(cur);
      if (st.backgroundClip === "text" || st.webkitBackgroundClip === "text") return true;
    }
    return false;
  };
  const boxHides = (st, el) => {
    if (parseFloat(st.opacity) < 0.05) return true;
    const ov = (st.overflowX !== "visible") || (st.overflowY !== "visible");
    if (ov && (el.clientWidth === 0 || el.clientHeight === 0)) return true;
    if (ov && el.offsetWidth <= 1 && el.offsetHeight <= 1) return true;
    const rect = /^rect\\(([^)]*)\\)$/.exec(st.clip || "");
    if (rect && (st.position === "absolute" || st.position === "fixed")) {
      const v = rect[1].split(/[\\s,]+/).map(parseFloat);
      if (v.length === 4 && (v[1] - v[3] <= 1 || v[2] - v[0] <= 1)) return true;
    }
    const inset = /^inset\\(\\s*([\\d.]+)%/.exec(st.clipPath || "");
    if (inset && parseFloat(inset[1]) >= 50) return true;
    return false;
  };
  const textHides = (text, el, st) => {
    if (parseFloat(st.fontSize) < 2) return true;
    if (parseFloat(st.textIndent) < -999) return true;
    const fill = rgba(st.webkitTextFillColor) || rgba(st.color);
    if (fill && fill[3] < 0.05 && !clipsText(el)) return true;
    if (fill && fill[3] >= 0.05) {
      const bg = background(el);
      if (bg && Math.abs(bg[0] - fill[0]) + Math.abs(bg[1] - fill[1]) + Math.abs(bg[2] - fill[2]) <= 24) return true;
    }
    const range = document.createRange();
    range.selectNodeContents(text);
    const r = range.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return true;
    const x = r.left + scrollX, y = r.top + scrollY;
    return r.right + scrollX <= 0 || r.bottom + scrollY <= 0 || x >= docW || y >= docH;
  };
  const tally = (el, isHidden) => {
    for (let cur = el; cur; cur = up(cur)) {
      let c = counts.get(cur);
      if (!c) { c = [0, 0]; counts.set(cur, c); }
      c[isHidden ? 0 : 1] += 1;
    }
  };
  const stack = [[root, false]];
  while (stack.length) {
    if (++visited > MAX_NODES || performance.now() - start > BUDGET_MS) { truncated = true; break; }
    const [node, inherited] = stack.pop();
    try {
      if (node.nodeType === Node.TEXT_NODE) {
        const value = norm(node.data);
        const el = node.parentElement || (node.parentNode && node.parentNode.host);
        if (!value || !el) continue;
        const st = getComputedStyle(el);
        if (st.visibility !== "visible") continue;
        const isHidden = inherited || textHides(node, el, st);
        (isHidden ? hidden : visible).add(clip(value));
        tally(el, isHidden);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIP.has(node.tagName)) continue;
      const st = getComputedStyle(node);
      if (st.display === "none") continue;
      if (node.tagName === "INPUT" && node.value && passwords.length < MAX_PASSWORDS
          && (node.type === "password" || /password/i.test(node.getAttribute("autocomplete") || "")))
        passwords.push(node.value);
      const flag = inherited || boxHides(st, node);
      const kids = node.shadowRoot ? [...node.shadowRoot.childNodes, ...node.childNodes] : [...node.childNodes];
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], flag]);
    } catch (e) {
      continue;
    }
  }
  for (const [el, c] of counts) {
    if (c[0] === 0 || c[1] !== 0) continue;
    const parent = up(el);
    const pc = parent && counts.get(parent);
    if (pc && pc[1] === 0) continue;
    const block = norm(el.textContent);
    if (block) hidden.add(clip(block));
  }
  const hiddenList = [...hidden].slice(0, MAX_ITEMS);
  if (hidden.size > MAX_ITEMS) truncated = true;
  const overlap = hiddenList.filter((s) => visible.has(s));
  return { hidden: hiddenList, visible: overlap, passwords, truncated };
}
`

const hiddenStrings = (value: unknown, limit: number | null = MAX_STRING_CHARS): string[] => {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    out.push(limit === null ? item : cpSlice(item, 0, limit))
  }
  return out
}

/** The probe output of every frame, normalised and merged. */
export class ProbeResult {
  readonly hidden: ReadonlySet<string>
  readonly visible: ReadonlySet<string>
  readonly passwords: readonly string[]
  readonly truncated: boolean

  constructor(
    init: {
      hidden?: Iterable<string>
      visible?: Iterable<string>
      passwords?: readonly string[]
      truncated?: boolean
    } = {}
  ) {
    this.hidden = new Set(init.hidden ?? [])
    this.visible = new Set(init.visible ?? [])
    this.passwords = Object.freeze([...(init.passwords ?? [])])
    this.truncated = init.truncated ?? false
  }

  get candidates(): ReadonlySet<string> {
    return new Set([...this.hidden].filter((text) => !this.visible.has(text)))
  }

  /** Merge raw per-frame probe dicts; malformed entries are skipped. */
  static merge(frames: Iterable<unknown>): ProbeResult {
    const hidden = new Set<string>()
    const visible = new Set<string>()
    const passwords: string[] = []
    let truncated = false
    for (const frame of frames) {
      if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) continue
      const record = frame as Record<string, unknown>
      for (const [target, key] of [
        [hidden, 'hidden'],
        [visible, 'visible']
      ] as const) {
        for (const text of hiddenStrings(record[key])) {
          if (target.size >= MAX_STRINGS) continue
          const normal = normalize(text)
          if (normal) target.add(normal)
        }
      }
      for (const value of hiddenStrings(record.passwords, null)) {
        if (pyStripText(value) && !passwords.includes(value) && passwords.length < MAX_PASSWORDS)
          passwords.push(value)
      }
      truncated = truncated || record.truncated === true
    }
    return new ProbeResult({ hidden, visible, passwords, truncated })
  }
}

const copyNode = (node: SnapshotNode, patch: Partial<SnapshotNode>): SnapshotNode => ({
  ...node,
  ...patch
})

const hasInteractive = (node: SnapshotNode): boolean => {
  for (const [child] of walk(node.children)) if (isInteractive(child)) return true
  return false
}

const excise = (value: string, runs: readonly string[]): readonly [string, number] => {
  let text = normalize(value)
  let cuts = 0
  for (const run of runs) {
    if (!text.includes(run)) continue
    if (cpLen(run) >= PROBE_CLIP_CHARS) {
      text = text.slice(0, text.indexOf(run))
      cuts += 1
    } else {
      const parts = text.split(run)
      cuts += parts.length - 1
      text = parts.join(' ')
    }
  }
  return cuts ? [normalize(text), cuts] : [value, 0]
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

const dropNodes = (
  nodes: readonly SnapshotNode[],
  candidates: ReadonlySet<string>,
  runs: readonly string[]
): readonly [SnapshotNode[], number] => {
  const out: SnapshotNode[] = []
  let dropped = 0
  for (const node of nodes) {
    if (node.kind === 'prop' || node.kind === 'opaque' || isInteractive(node)) {
      out.push(node)
      continue
    }
    if (hasInteractive(node)) {
      const [children, count] = dropNodes(node.children, candidates, runs)
      out.push(copyNode(node, { children }))
      dropped += count
      continue
    }
    const own = node.value !== null ? node.value : node.name
    if (own !== null && isHiddenText(own, candidates, runs)) {
      dropped += 1
      continue
    }
    let current = node
    if (node.value !== null) {
      const [value, cuts] = excise(node.value, runs)
      dropped += cuts
      if (!value) continue
      current = copyNode(node, { value })
    }
    const [children, count] = dropNodes(node.children, candidates, runs)
    dropped += count
    if (
      node.children.length > 0 &&
      children.length === 0 &&
      current.name === null &&
      current.value === null
    )
      continue
    out.push(copyNode(current, { children }))
  }
  return [out, dropped]
}

export type HiddenOutcome = {
  nodes: SnapshotNode[]
  dropped: number
  passwords: readonly string[]
}

export function dropHidden(nodes: readonly SnapshotNode[], probe: ProbeResult): HiddenOutcome {
  const candidates = probe.candidates
  if (candidates.size === 0) return { nodes: [...nodes], dropped: 0, passwords: [] }
  const runs = [...candidates]
    .filter((text) => cpLen(text) >= MIN_EXCISE_CHARS)
    .sort((a, b) => cpLen(b) - cpLen(a))
  const [out, dropped] = dropNodes(nodes, candidates, runs)
  return { nodes: out, dropped, passwords: [] }
}

const redactText = (
  text: string | null,
  secrets: readonly string[],
  exact: ReadonlySet<string>
): string | null => {
  if (text === null) return null
  if (exact.has(pyStripText(text))) return REDACTED
  let current = text
  for (const secret of secrets) current = current.split(secret).join(REDACTED)
  return current
}

const redactNodes = (
  nodes: readonly SnapshotNode[],
  secrets: readonly string[],
  exact: ReadonlySet<string>
): SnapshotNode[] =>
  nodes.map((node) =>
    copyNode(node, {
      name: redactText(node.name, secrets, exact),
      value: redactText(node.value, secrets, exact),
      raw: redactText(node.raw, secrets, exact) ?? '',
      children: redactNodes(node.children, secrets, exact)
    })
  )

export function redactPasswords(
  nodes: readonly SnapshotNode[],
  passwords: Iterable<string>
): SnapshotNode[] {
  const values = new Set<string>()
  for (const password of passwords) if (pyStripText(password)) values.add(password)
  if (values.size === 0) return [...nodes]
  const longValues = new Set<string>()
  for (const value of values) if (cpLen(value) >= MIN_SUBSTRING_PASSWORD) longValues.add(value)
  for (const value of [...longValues]) longValues.add(normalize(value))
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
    copyNode(node, {
      value: node.role === TEXT_FIELD_ROLE && node.value !== null ? WITHHELD : node.value,
      children: withholdFieldValues(node.children)
    })
  )
}

export function applyProbe(nodes: readonly SnapshotNode[], probe: ProbeResult): HiddenOutcome {
  const outcome = dropHidden(nodes, probe)
  return {
    nodes: redactPasswords(outcome.nodes, probe.passwords),
    dropped: outcome.dropped,
    passwords: probe.passwords
  }
}

// ------------------------------------------------------------ observe pipeline

export type Redact = (text: string) => string
export type ObserveCall = <T>(
  operation: () => Promise<T>,
  timeout: number,
  what: string
) => Promise<T>

export type ObservationInit = {
  docId: unknown
  url: string
  title: string
  raw: readonly SnapshotNode[]
  nodes: readonly SnapshotNode[]
  passwords?: readonly string[]
  dropped?: number
  note?: string
  fresh?: ReadonlyMap<string, SnapshotFingerprint>
  cutFrom?: number
  rawChars?: number
  boxes?: ReadonlyMap<string, string>
  frameDocs?: ReadonlyMap<string, unknown>
}

/** One read of a page. */
export class Observation {
  readonly docId: unknown
  readonly url: string
  readonly title: string
  readonly raw: readonly SnapshotNode[]
  readonly nodes: readonly SnapshotNode[]
  readonly passwords: readonly string[]
  readonly dropped: number
  readonly note: string
  readonly fresh: ReadonlyMap<string, SnapshotFingerprint>
  readonly cutFrom: number
  readonly rawChars: number
  readonly boxes: ReadonlyMap<string, string>
  readonly frameDocs: ReadonlyMap<string, unknown>

  constructor(init: ObservationInit) {
    this.docId = init.docId
    this.url = init.url
    this.title = init.title
    this.raw = init.raw
    this.nodes = init.nodes
    this.passwords = init.passwords ?? []
    this.dropped = init.dropped ?? 0
    this.note = init.note ?? ''
    this.fresh = init.fresh ?? new Map()
    this.cutFrom = init.cutFrom ?? 0
    this.rawChars = init.rawChars ?? 0
    this.boxes = init.boxes ?? new Map()
    this.frameDocs = init.frameDocs ?? new Map()
  }

  get origin(): string {
    return originOf(this.url)
  }
}

export function assertRawSnapshotBytes(
  text: string,
  maxBytes: number = RAW_SNAPSHOT_MAX_BYTES
): void {
  if (Buffer.byteLength(text, 'utf8') > maxBytes)
    throw new DriverError(RAW_SNAPSHOT_TOO_LARGE_MESSAGE)
}

/** `text` cut at the last line break within `limit`, and its length if cut. */
export function capText(text: string, limit: number): readonly [string, number] {
  let count = 0
  let i = 0
  let lastNewlinePos = -1
  let lastNewlineIndex = -1
  let limitIndex = -1
  while (i < text.length) {
    const cp = text.codePointAt(i)!
    const width = cp > 0xffff ? 2 : 1
    if (count === limit) limitIndex = i
    if (count <= limit && text.charCodeAt(i) === 10) {
      lastNewlinePos = count
      lastNewlineIndex = i
    }
    count += 1
    i += width
  }
  if (count <= limit) return [text, 0]
  if (limitIndex < 0) limitIndex = i
  if (lastNewlinePos > 0) return [text.slice(0, lastNewlineIndex), count]
  return [text.slice(0, limitIndex), count]
}
const prepareText = (
  text: string,
  limit: number,
  redact: Redact | null
): readonly [string, number, number] => {
  const source = text || ''
  const [kept, cutFrom] = capText(redact ? redact(source) : source, limit)
  return [kept, cutFrom, cpLen(kept)]
}

const freshOf = (
  text: string,
  limit: number,
  redact: Redact | null
): Map<string, SnapshotFingerprint> =>
  fingerprints(parseSnapshot(prepareText(text, limit, redact)[0]))

export function freshWithTable(
  text: string,
  limit: number,
  entries: readonly RedactEntry[]
): Map<string, SnapshotFingerprint> {
  return freshOf(text, limit, (t) => redactWithEntries(t, entries))
}

const markFrames = (
  nodes: readonly SnapshotNode[],
  origins: ReadonlyMap<string, string>
): SnapshotNode[] =>
  nodes.map((node) => {
    const origin = node.role === 'iframe' ? origins.get(node.uid ?? '') : undefined
    const attrs = origin ? [...node.attrs, ['origin', origin] as const] : node.attrs
    let children = markFrames(node.children, origins)
    if (node.role === 'iframe')
      children = children.filter((child) => !(child.kind === 'prop' && child.role === '/baseURI'))
    return copyNode(node, { attrs, children })
  })

/** `{ref prefix of an iframe's content: the ref of that iframe}`. */
export function frameOwners(nodes: readonly SnapshotNode[]): Map<string, string> {
  const found = new Map<string, string>()
  for (const [node] of walk(nodes)) {
    if (node.role !== 'iframe' || !node.uid) continue
    let prefix = ''
    for (const [inner] of walk(node.children)) {
      const candidate = browserFramePrefix(inner.uid ?? '')
      if (candidate) {
        prefix = candidate
        break
      }
    }
    if (prefix) found.set(prefix, node.uid)
  }
  return found
}

const frameDocsOf = (
  nodes: readonly SnapshotNode[],
  docs: ReadonlyMap<string, unknown>
): Map<string, unknown> => {
  const out = new Map<string, unknown>()
  for (const [prefix, ref] of frameOwners(nodes)) {
    const doc = docs.get(ref)
    if (doc !== null && doc !== undefined) out.set(prefix, doc)
  }
  return out
}

export function originOf(url: string): string {
  try {
    const parts = splitUrl(url)
    if (!parts.scheme || !parts.netloc) return url
    return `${parts.scheme}://${parts.netloc}`
  } catch {
    return url
  }
}

const webOrigin = (url: string): string | null => {
  try {
    const parts = splitUrl(url)
    const at = parts.netloc.lastIndexOf('@')
    const host = at >= 0 ? parts.netloc.slice(at + 1) : parts.netloc
    const scheme = parts.scheme.toLowerCase()
    if ((scheme !== 'http' && scheme !== 'https') || !host) return null
    return `${scheme}://${host}`
  } catch {
    return null
  }
}

const pySpaceRanges: ReadonlyArray<readonly [number, number]> = [
  [0x09, 0x0d],
  [0x1c, 0x20],
  [0x85, 0x85],
  [0xa0, 0xa0],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000]
]
const isPySpaceChar = (ch: string): boolean => {
  const cp = ch.codePointAt(0)!
  for (const [start, end] of pySpaceRanges) if (cp >= start && cp <= end) return true
  return false
}
const isWordChar = (ch: string): boolean => /[\p{L}\p{N}_]/u.test(ch)

/** Python `re.findall(r"^[ \t]*- iframe\b[^\n]*?\[ref=([^\]\s]+)\]", text, re.MULTILINE)`. */
export function iframeRefs(text: string): string[] {
  const out: string[] = []
  for (const line of text.split('\n')) {
    let index = 0
    while (line[index] === ' ' || line[index] === '\t') index += 1
    if (!line.startsWith('- iframe', index)) continue
    const rest = line.slice(index + 8)
    if (rest.length > 0 && isWordChar(rest[0])) continue
    let search = 0
    for (;;) {
      const start = rest.indexOf('[ref=', search)
      if (start < 0) break
      let position = start + 5
      while (position < rest.length && rest[position] !== ']' && !isPySpaceChar(rest[position]))
        position += 1
      if (position > start + 5 && rest[position] === ']') {
        out.push(rest.slice(start + 5, position))
        break
      }
      search = start + 1
    }
  }
  return out
}

const originsFrom = (
  views: ReadonlyMap<string, FrameView>,
  pageOrigin: string | null,
  redact: Redact | null
): Map<string, string> => {
  const origins = new Map<string, string>()
  for (const [ref, view] of views) {
    const origin = typeof view.url === 'string' ? webOrigin(view.url) : null
    if (origin !== null && origin !== pageOrigin) origins.set(ref, redact ? redact(origin) : origin)
  }
  return origins
}

const toViewsMap = (
  views: Record<string, FrameView> | ReadonlyMap<string, FrameView>
): Map<string, FrameView> =>
  views instanceof Map ? new Map(views) : new Map(Object.entries(views))

export type ProcessOptions = {
  views?: ReadonlyMap<string, FrameView> | Record<string, FrameView>
  pageOrigin?: string | null
  withhold?: boolean
}

/** The CPU part of the pipeline (KT `observe._process`); exported for tests/oracle. */
export function processSnapshot(
  text: string,
  results: readonly unknown[],
  limit: number,
  redact: Redact | null = null,
  options: ProcessOptions = {}
): {
  raw: SnapshotNode[]
  nodes: SnapshotNode[]
  passwords: readonly string[]
  dropped: number
  fresh: Map<string, SnapshotFingerprint>
  cutFrom: number
  rawChars: number
  boxes: Map<string, string>
  frameDocs: Map<string, unknown>
} {
  const [prepared, cutFrom, kept] = prepareText(text, limit, redact)
  const split = splitBoxes(parseSnapshot(prepared))
  const raw = [...split.nodes]
  const boxes = new Map(split.boxes)
  const views =
    options.views === undefined ? new Map<string, FrameView>() : toViewsMap(options.views)
  const origins = originsFrom(views, options.pageOrigin ?? null, redact)
  const outcome = applyProbe(raw, ProbeResult.merge(results))
  let nodes = options.withhold ? withholdFieldValues(outcome.nodes) : outcome.nodes
  nodes = markFrames(nodes, origins)
  const docs = new Map<string, unknown>()
  for (const [ref, view] of views) docs.set(ref, view.doc)
  return {
    raw,
    nodes: cleanSnapshot(nodes),
    passwords: outcome.passwords,
    dropped: outcome.dropped,
    fresh: fingerprints(raw),
    cutFrom,
    rawChars: cutFrom ? kept : 0,
    boxes,
    frameDocs: frameDocsOf(raw, docs)
  }
}

const errorText = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name || 'Error'
  return String(error)
}

export type ObserveOptions = {
  maxChars?: number
  boxes?: boolean
  maxRawBytes?: number
  cpuOffload: CpuOffload
  redactEntries: readonly RedactEntry[]
  signal?: AbortSignal
}

const abortErrorFor = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')

const invoke = async <T>(
  call: ObserveCall,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
  timeout: number,
  what: string
): Promise<T> => {
  if (signal?.aborted) throw abortErrorFor(signal)
  const result = await call(operation, timeout, what)
  if (signal?.aborted) throw abortErrorFor(signal)
  return result
}

/** An id that changes whenever the tab loads a new main document. */
export async function readDocument(
  page: PageDriver,
  call: ObserveCall,
  timeout: number,
  signal?: AbortSignal
): Promise<unknown> {
  return await invoke(
    call,
    signal,
    () => page.evaluate(DOCUMENT_ID_JS, null, { ref: null, timeout, signal }),
    timeout,
    'reading the page'
  )
}

const snapshotText = async (
  page: PageDriver,
  call: ObserveCall,
  timeout: number,
  boxes: boolean,
  signal?: AbortSignal
): Promise<string> =>
  await invoke(
    call,
    signal,
    () => page.snapshot(timeout, boxes, { signal }),
    timeout,
    'taking the page snapshot'
  )

/** Ref fingerprints of a fresh full-page snapshot, read the way `observe` reads. */
export async function readFresh(
  page: PageDriver,
  call: ObserveCall,
  timeout: number,
  options: {
    maxChars?: number
    maxRawBytes?: number
    cpuOffload: CpuOffload
    redactEntries: readonly RedactEntry[]
    signal?: AbortSignal
  }
): Promise<Map<string, SnapshotFingerprint>> {
  const text = await snapshotText(page, call, timeout, false, options.signal)
  assertRawSnapshotBytes(text, options.maxRawBytes ?? RAW_SNAPSHOT_MAX_BYTES)
  const limit = options.maxChars ?? RAW_SNAPSHOT_MAX_CHARS
  return await options.cpuOffload.run<Map<string, SnapshotFingerprint>>(
    { kind: 'observeFresh', payload: { text, limit, entries: options.redactEntries } },
    { signal: options.signal }
  )
}

const frameViewsOf = async (
  page: PageDriver,
  call: ObserveCall,
  timeout: number,
  text: string,
  signal?: AbortSignal
): Promise<readonly [Map<string, FrameView>, string | null]> => {
  const refs = [...new Set(iframeRefs(text))].slice(0, MAX_FRAME_ORIGINS)
  if (refs.length === 0) return [new Map(), null]
  try {
    const views = await invoke(
      call,
      signal,
      () => page.frameViews(refs, timeout, { signal }),
      timeout,
      'reading frame addresses'
    )
    return [toViewsMap(views), webOrigin(page.url)]
  } catch (error) {
    if (
      pyIsInstance(error, 'DriverDisconnectedError') ||
      pyIsInstance(error, 'PageClosedError') ||
      pyIsInstance(error, 'DialogOpenedError')
    )
      throw error
    if (pyIsInstance(error, 'DriverError') || pyIsInstance(error, 'BrowserTimeoutError'))
      return [new Map(), null]
    throw error
  }
}

export type ObserveResultOptions = ObserveOptions

/**
 * Read `page` through `call` (the session's bounded, dialog-aware runner). `redact` is applied
 * to the raw snapshot text before it is capped, so no later cut can split a secret.
 */
export async function observe(
  page: PageDriver,
  call: ObserveCall,
  timeout: number,
  options: ObserveResultOptions
): Promise<Observation> {
  const maxChars = options.maxChars ?? RAW_SNAPSHOT_MAX_CHARS
  const boxes = options.boxes ?? false
  const signal = options.signal
  const docId = await readDocument(page, call, timeout, signal)
  const text = await snapshotText(page, call, timeout, boxes, signal)
  assertRawSnapshotBytes(text, options.maxRawBytes ?? RAW_SNAPSHOT_MAX_BYTES)
  let note = ''
  let frames: ProbeFrames
  try {
    frames = await invoke(
      call,
      signal,
      () => page.probe(PROBE_JS, timeout, { signal }),
      timeout,
      'checking for hidden text'
    )
    if (frames.failed) {
      note =
        `Hidden-text check failed in ${frames.failed} frame` +
        `${frames.failed === 1 ? '' : 's'}; visually hidden text there ` +
        `may be shown, and ${WITHHELD_NOTE}.`
    }
  } catch (error) {
    if (
      pyIsInstance(error, 'DriverDisconnectedError') ||
      pyIsInstance(error, 'PageClosedError') ||
      pyIsInstance(error, 'DialogOpenedError')
    )
      throw error
    if (pyIsInstance(error, 'DriverError') || pyIsInstance(error, 'BrowserTimeoutError')) {
      frames = probeFrames({ results: [], failed: 1 })
      note =
        `Hidden-text check skipped (${errorText(error)}); visually hidden text may be shown, ` +
        `and ${WITHHELD_NOTE}.`
    } else throw error
  }
  const [kept] = capText(text || '', maxChars)
  const [views, pageOrigin] = await frameViewsOf(page, call, timeout, kept, signal)
  const parts = await options.cpuOffload.run<ReturnType<typeof processSnapshot>>(
    {
      kind: 'observeProcess',
      payload: {
        text,
        results: [...frames.results],
        limit: maxChars,
        entries: options.redactEntries,
        views,
        pageOrigin,
        withhold: Boolean(frames.failed)
      }
    },
    { signal }
  )
  const title = await invoke(
    call,
    signal,
    () => page.title(timeout, { signal }),
    timeout,
    'reading the title'
  )
  return new Observation({
    docId,
    url: page.url,
    title: title || '',
    note,
    ...parts
  })
}

/** `results.formatBlocked` over proxy records, each host redacted before it is cut. */
export function formatBlockedRecords(
  records: readonly EgressRecord[],
  policy: NetworkPolicy,
  redact: Redact | null = null
): string {
  const hide = redact ?? ((text: string) => text)
  return formatBlocked(
    records.map(
      (record) => [hide(`${record.host}:${record.port}`), blockedReason(record, policy)] as const
    )
  )
}
