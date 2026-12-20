import { createHash } from 'node:crypto'
import { pyEqual } from './agentThreadBrowserPyValue'
import { isBrowserRef, isBrowserTabId } from './agentThreadBrowserContract'

/**
 * Per-tab browser ref book (pure; only `node:crypto` sha256 for name fingerprints — no Electron,
 * CDP, fs, network, config or global state).
 *
 * Fail-closed identity: a ref can only be recorded for a node that carries a complete backend
 * identity — role, page-provided accessible name (stored only as a bounded single-line display
 * fragment plus length and SHA-256 digest of the whole string), and MAIN-supplied
 * backendDOMNodeId, frameId and documentId (positive integer / non-empty bounded strings). A
 * fresh snapshot node missing any of those parts is skipped and can never prove sameness; role
 * and name alone are never enough. The name digest is a collision-negligible identity
 * fingerprint (like the SHA-256 checks elsewhere), not a mathematical proof of exact text, and it
 * is never exposed in messages.
 *
 * Allocation: ONE monotonic sequence per book across all tabs. `resetTab`/`resetAll`/`closeTab`
 * never reuse a number, so a stale ref can never alias a new element after a document change,
 * tab close or browser reset. `resetAll` clears every tab book and frees all 20 tab slots while
 * the sequence continues; no tombstones are kept.
 *
 * The backend records only refs it actually rendered to the model, and judges a model-supplied
 * ref against a FRESH snapshot (current complete identities plus exact document+frame tokens).
 * Verdicts: `unknown` (never shown or cleared), `stale` (gone, changed role/name on the same
 * backend node, backend node replaced, or the document/frame token left), or `ok`.
 *
 * Ported parts: KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/refs.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port: `BrowserFingerprintRefBook`, `browserFramePrefix` and
 * `browserDescribeFingerprint` mirror KT's fingerprint-level book; the backend-identity
 * `BrowserRefBook` above is MagicPot's stricter equivalent and is kept unchanged).
 */

export const BROWSER_REF_MAX_PER_TAB = 5000
export const BROWSER_REF_MAX_TABS = 20
export const BROWSER_REF_MAX_FRESH_NODES = 20000
const ROLE_MAX_CHARS = 128
const ID_MAX_CHARS = 256
const NAME_DISPLAY_MAX_CHARS = 120
const NAME_DESCRIBE_MAX_CHARS = 60
const FRAME_PREFIX_PATTERN = /^f\d+$/

const hasControlCharacters = (text: string): boolean => {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export class BrowserRefError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrowserRefError'
  }
}

/** A recordable element identity. All backend fields are required: no partial identities. */
export type BrowserRefIdentity = Readonly<{
  role: string
  /** Page-provided accessible name, arbitrary length; never stored in full. */
  name: string
  /** CDP backendDOMNodeId from MAIN's fresh snapshot owner; never model input. */
  backendDOMNodeId: number
  frameId: string
  documentId: string
}>

/** An actual document token: both the document and its frame must match exactly. */
export type BrowserRefDocumentToken = Readonly<{
  documentId: string
  frameId: string
}>

export type BrowserRefFresh = Readonly<{
  nodes: readonly BrowserRefIdentity[]
  documents: readonly BrowserRefDocumentToken[]
}>

export type BrowserRefVerdictStatus = 'ok' | 'stale' | 'unknown'

export type BrowserRefVerdict = Readonly<{
  status: BrowserRefVerdictStatus
  ok: boolean
  ref: string
  message: string
  detail: string
}>

type StoredIdentity = Readonly<{
  role: string
  nameDisplay: string
  nameLength: number
  nameSha256: string
  backendDOMNodeId: number
  frameId: string
  documentId: string
}>

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  return prototype === Object.prototype || prototype === null
}

const requireTab = (tabId: unknown): string => {
  if (!isBrowserTabId(tabId)) throw new BrowserRefError('tab must be a tab id such as t2')
  return tabId as string
}

const requireText = (value: unknown, name: string, maxChars: number): string => {
  if (typeof value !== 'string' || value.trim() === '')
    throw new BrowserRefError(`${name} must be a non-empty string`)
  if (value.length > maxChars) throw new BrowserRefError(`${name} is too long`)
  if (hasControlCharacters(value)) throw new BrowserRefError(`${name} contains control characters`)
  return value
}

/** Whole-name SHA-256 over the exact UTF-16 code units (deterministic for any string). */
const nameDigest = (name: string): string =>
  createHash('sha256').update(name, 'utf16le').digest('hex')

/** Bounded single-line display fragment of a page-provided name; never used for comparison. */
const displayName = (name: string): string => {
  const clean = name.replace(/\s+/g, ' ').trim()
  return clean.length > NAME_DISPLAY_MAX_CHARS ? clean.slice(0, NAME_DISPLAY_MAX_CHARS) : clean
}

const normalizeIdentity = (raw: unknown, where: string): StoredIdentity => {
  if (!isPlainRecord(raw)) throw new BrowserRefError(`${where} must be an element identity object`)
  const role = requireText(raw.role, `${where}: role`, ROLE_MAX_CHARS)
  if (typeof raw.name !== 'string') throw new BrowserRefError(`${where}: name must be a string`)
  const name = raw.name as string
  if (
    typeof raw.backendDOMNodeId !== 'number' ||
    !Number.isSafeInteger(raw.backendDOMNodeId) ||
    raw.backendDOMNodeId < 1
  )
    throw new BrowserRefError(`${where}: backendDOMNodeId must be a positive integer`)
  const frameId = requireText(raw.frameId, `${where}: frameId`, ID_MAX_CHARS)
  const documentId = requireText(raw.documentId, `${where}: documentId`, ID_MAX_CHARS)
  return Object.freeze({
    role,
    nameDisplay: displayName(name),
    nameLength: name.length,
    nameSha256: nameDigest(name),
    backendDOMNodeId: raw.backendDOMNodeId as number,
    frameId,
    documentId
  })
}

/** Fresh nodes without a complete, valid identity are skipped (never match anything). */
const usableFreshIdentity = (raw: unknown): StoredIdentity | undefined => {
  try {
    return normalizeIdentity(raw, 'fresh snapshot node')
  } catch {
    return undefined
  }
}

const identityKey = (identity: StoredIdentity): string =>
  JSON.stringify([
    identity.role,
    identity.nameSha256,
    identity.nameLength,
    identity.backendDOMNodeId,
    identity.frameId,
    identity.documentId
  ])

const describeName = (display: string): string => {
  if (display === '') return ''
  if (display.length <= NAME_DESCRIBE_MAX_CHARS) return display
  const head = Math.floor((NAME_DESCRIBE_MAX_CHARS - 1) / 2)
  const tail = NAME_DESCRIBE_MAX_CHARS - 1 - head
  return `${display.slice(0, head)}…${display.slice(display.length - tail)}`
}

const describeIdentity = (identity: StoredIdentity): string => {
  const name = describeName(identity.nameDisplay)
  return name === '' ? identity.role : `${identity.role} ${JSON.stringify(name)}`
}

type Entry = { ref: string; identity: StoredIdentity; identityKey: string }
type TabBook = {
  /** ref -> entry; Map insertion order is the deterministic recency order (oldest first). */
  entries: Map<string, Entry>
  /** identity key -> ref for reuse while the same identity is shown again. */
  byIdentity: Map<string, string>
}
type ParsedFresh = { nodes: StoredIdentity[]; documents: BrowserRefDocumentToken[] }

const parseFresh = (fresh: unknown): ParsedFresh => {
  if (!isPlainRecord(fresh) || !Array.isArray(fresh.nodes) || !Array.isArray(fresh.documents))
    throw new BrowserRefError('fresh snapshot must list nodes and document tokens')
  const rawNodes = fresh.nodes as unknown[]
  if (rawNodes.length > BROWSER_REF_MAX_FRESH_NODES)
    throw new BrowserRefError(
      `fresh snapshot nodes is longer than ${BROWSER_REF_MAX_FRESH_NODES} entries`
    )
  const nodes: StoredIdentity[] = []
  for (const node of rawNodes) {
    const usable = usableFreshIdentity(node)
    if (usable !== undefined) nodes.push(usable)
  }
  const documents = (fresh.documents as unknown[]).map((token, index) => {
    if (!isPlainRecord(token))
      throw new BrowserRefError(`fresh snapshot documents[${index}] is invalid`)
    const documentId = requireText(
      token.documentId,
      `fresh snapshot documents[${index}]: documentId`,
      ID_MAX_CHARS
    )
    const frameId = requireText(
      token.frameId,
      `fresh snapshot documents[${index}]: frameId`,
      ID_MAX_CHARS
    )
    return Object.freeze({ documentId, frameId })
  })
  return { nodes, documents }
}

const verdict = (
  status: BrowserRefVerdictStatus,
  ref: string,
  message: string,
  detail: string
): BrowserRefVerdict => Object.freeze({ status, ok: status === 'ok', ref, message, detail })

export class BrowserRefBook {
  private readonly tabs = new Map<string, TabBook>()
  /** One allocation sequence for the whole book; never reset by tab reset, close or resetAll. */
  private sequence = 0

  /** Number of tabs this book currently tracks (bounded to 20). */
  get tabCount(): number {
    return this.tabs.size
  }

  /** How many refs are currently recorded for a tab (0 when the tab is not tracked). */
  shownCount(tabId: string): number {
    return this.tabs.get(requireTab(tabId))?.entries.size ?? 0
  }

  /**
   * Record refs actually shown to the model for one tab, in display order. Returns the assigned
   * ref strings aligned with `shown`. A repeated complete identity keeps its existing ref; new
   * identities get the next number of the book-wide monotonic sequence (`e{n}`, or
   * `{framePrefix}e{n}` when the backend names a frame). Every shown identity must carry
   * backendDOMNodeId, frameId and documentId. At most 5000 refs are kept per tab; the
   * least-recently-recorded entries are evicted first.
   */
  record(
    tabId: string,
    shown: readonly BrowserRefIdentity[],
    options: { framePrefix?: string } = {}
  ): readonly string[] {
    const tab = requireTab(tabId)
    if (!Array.isArray(shown)) throw new BrowserRefError('shown refs must be a list of identities')
    if (shown.length > BROWSER_REF_MAX_PER_TAB)
      throw new BrowserRefError(
        `at most ${BROWSER_REF_MAX_PER_TAB} shown refs may be recorded at once`
      )
    const framePrefix = options.framePrefix
    if (framePrefix !== undefined && !FRAME_PREFIX_PATTERN.test(framePrefix ?? ''))
      throw new BrowserRefError('frame prefix must look like f2')
    const identities = (shown as readonly unknown[]).map((identity, index) =>
      normalizeIdentity(identity, `shown[${index}]`)
    )
    let book = this.tabs.get(tab)
    if (book === undefined) {
      if (this.tabs.size >= BROWSER_REF_MAX_TABS)
        throw new BrowserRefError(`a reference book holds at most ${BROWSER_REF_MAX_TABS} tabs`)
      book = { entries: new Map(), byIdentity: new Map() }
      this.tabs.set(tab, book)
    }
    const assigned: string[] = []
    for (const identity of identities) {
      const key = identityKey(identity)
      const existing = book.byIdentity.get(key)
      if (existing !== undefined) {
        const entry = book.entries.get(existing)!
        book.entries.delete(existing)
        book.entries.set(existing, entry)
        assigned.push(existing)
        continue
      }
      if (this.sequence >= Number.MAX_SAFE_INTEGER)
        throw new BrowserRefError('browser ref sequence is exhausted')
      this.sequence += 1
      const ref = `${framePrefix ?? ''}e${this.sequence}`
      const entry: Entry = { ref, identity, identityKey: key }
      book.entries.set(ref, entry)
      book.byIdentity.set(key, ref)
      assigned.push(ref)
    }
    while (book.entries.size > BROWSER_REF_MAX_PER_TAB) {
      const oldest = book.entries.keys().next()
      if (oldest.done) break
      const entry = book.entries.get(oldest.value)
      book.entries.delete(oldest.value)
      if (entry !== undefined) book.byIdentity.delete(entry.identityKey)
    }
    return Object.freeze(assigned)
  }

  /**
   * Judge a ref the model passed against a FRESH snapshot supplied by the backend (current
   * complete identities plus exact document+frame tokens). Never reads identity data from the
   * ref string or from model arguments; fresh nodes without a complete identity are skipped.
   */
  judge(tabId: string, ref: string, fresh: BrowserRefFresh): BrowserRefVerdict {
    const tab = requireTab(tabId)
    if (!isBrowserRef(ref))
      throw new BrowserRefError('ref must be a ref from a snapshot, like e12 or f2e12')
    const current = parseFresh(fresh)
    const entry = this.tabs.get(tab)?.entries.get(ref)
    if (entry === undefined)
      return verdict(
        'unknown',
        ref,
        `ref ${ref} was not in any snapshot returned to you. Take a snapshot and use a ref from it.`,
        ''
      )
    const recorded = entry.identity
    const tokenValid = current.documents.some(
      (token) => token.documentId === recorded.documentId && token.frameId === recorded.frameId
    )
    if (!tokenValid)
      return verdict(
        'stale',
        ref,
        `ref ${ref} is from a page its frame has since left; take a snapshot to get current refs`,
        ''
      )
    if (current.nodes.some((node) => identityKey(node) === entry.identityKey))
      return verdict('ok', ref, '', '')
    const replaced = current.nodes.find(
      (node) =>
        node.backendDOMNodeId === recorded.backendDOMNodeId &&
        node.frameId === recorded.frameId &&
        node.documentId === recorded.documentId
    )
    if (replaced !== undefined)
      return verdict(
        'stale',
        ref,
        `ref ${ref} now points at a different element; take a snapshot to get current refs`,
        `ref ${ref} was ${describeIdentity(recorded)} but now points at ${describeIdentity(replaced)}`
      )
    return verdict(
      'stale',
      ref,
      `ref ${ref} is no longer on the page; take a snapshot to get current refs`,
      `ref ${ref} was ${describeIdentity(recorded)}`
    )
  }

  /** Clear one tab's shown refs (document change or cancellation); numbering continues. */
  resetTab(tabId: string): void {
    const book = this.tabs.get(requireTab(tabId))
    if (book === undefined) return
    book.entries.clear()
    book.byIdentity.clear()
  }

  /** Drop a closed tab's whole book, freeing a slot in the 20-tab bound. Idempotent. */
  closeTab(tabId: string): void {
    this.tabs.delete(requireTab(tabId))
  }

  /** Clear every tab book (browser state lost), freeing all 20 slots; the sequence persists. */
  resetAll(): void {
    this.tabs.clear()
  }
}

// ------------------------------------------------------------------ KT fingerprint-level ref book
// Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/refs.py` (commit
// 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
// (TypeScript port). This is the fingerprint-level book KT's snapshot tests and session use: it
// stores the `(role, name)` pair of each ref string that was actually rendered, plus the frame
// document token per frame prefix. It holds page-provided names in full (KT parity); the
// backend-identity `BrowserRefBook` above is the stricter product replacement that stores only a
// bounded display fragment and a SHA-256 digest.

export const BROWSER_REF_FINGERPRINT_NAME_MAX = 60

export type BrowserRefFingerprint = readonly [role: string, name: string]
export type BrowserFingerprintShownInput =
  ReadonlyMap<string, BrowserRefFingerprint> | Readonly<Record<string, BrowserRefFingerprint>>
export type BrowserFingerprintFramesInput =
  ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>> | null | undefined

export type BrowserFingerprintVerdict = Readonly<{
  status: BrowserRefVerdictStatus
  ok: boolean
  ref: string
  message: string
  detail: string
}>

// KT `_FRAME_PREFIX = re.compile(r"f\d+(?=e\d+$)")` + `.match`: Unicode Nd digits; Python `$`
// also matches before a single trailing newline (and only at the absolute end otherwise).
const FRAME_PREFIX_LOOKAHEAD = new RegExp('^f\\p{Nd}+(?=e\\p{Nd}+(?:\\n)?(?![\\s\\S]))', 'u')
// eslint-disable-next-line no-control-regex
const REF_SPACE = new RegExp('[\\x00-\\x20\\x7f-\\x9f\\u2028\\u2029]+', 'g')
const REF_TRIM = new RegExp(
  // eslint-disable-next-line no-control-regex
  '^[\\t\\n\\v\\f\\r \\u001c-\\u001f\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+|[\\t\\n\\v\\f\\r \\u001c-\\u001f\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+(?![\\s\\S])',
  'g'
)

const refCpLen = (text: string): number => Array.from(text).length
const refCpSlice = (text: string, start: number, end?: number): string =>
  Array.from(text).slice(start, end).join('')

/** KT `refs.frame_prefix`: `f2` of `f2e7`; empty string for a plain `e7`. */
export const browserFramePrefix = (ref: string): string => {
  const match = FRAME_PREFIX_LOOKAHEAD.exec(ref)
  return match !== null ? match[0] : ''
}

const lookupShown = (
  shown: BrowserFingerprintShownInput,
  ref: string
): BrowserRefFingerprint | undefined => {
  if (shown instanceof Map) return shown.get(ref)
  if (Object.prototype.hasOwnProperty.call(shown, ref)) return shown[ref]
  return undefined
}

const entriesShown = (shown: BrowserFingerprintShownInput): [string, BrowserRefFingerprint][] => {
  if (shown instanceof Map) return [...shown.entries()]
  return Object.entries(shown)
}

const lookupFrame = (frames: BrowserFingerprintFramesInput, prefix: string): unknown => {
  if (frames === null || frames === undefined) return null
  if (frames instanceof Map) {
    if (!frames.has(prefix)) return null
    const value = frames.get(prefix)
    return value === undefined ? null : value
  }
  if (Object.prototype.hasOwnProperty.call(frames, prefix)) {
    const value = frames[prefix]
    return value === undefined ? null : value
  }
  return null
}

/** KT `refs._describe`: redact, collapse whitespace, cap to 60 code points, JSON-quote the name. */
export const browserDescribeFingerprint = (
  fingerprint: BrowserRefFingerprint,
  redact?: (text: string) => string
): string => {
  const role = fingerprint[0]
  const rawName = redact ? redact(fingerprint[1]) : fingerprint[1]
  let name = rawName.replace(REF_SPACE, ' ').replace(REF_TRIM, '')
  if (refCpLen(name) > BROWSER_REF_FINGERPRINT_NAME_MAX) {
    const head = Math.floor((BROWSER_REF_FINGERPRINT_NAME_MAX - 1) / 2)
    const tail = BROWSER_REF_FINGERPRINT_NAME_MAX - 1 - head
    name = `${refCpSlice(name, 0, head)}…${refCpSlice(name, refCpLen(name) - tail)}`
  }
  return name !== '' ? `${role} ${JSON.stringify(name)}` : role
}

const fpVerdict = (
  status: BrowserRefVerdictStatus,
  ref: string,
  message: string,
  detail = ''
): BrowserFingerprintVerdict => Object.freeze({ status, ok: status === 'ok', ref, message, detail })

const sameFingerprint = (a: BrowserRefFingerprint, b: BrowserRefFingerprint): boolean =>
  a[0] === b[0] && a[1] === b[1]

/** KT `RefBook`: fingerprints of the refs returned to the model, kept per tab id. */
export class BrowserFingerprintRefBook {
  readonly maxRefs: number
  private readonly tabs = new Map<
    string,
    Map<string, { fingerprint: BrowserRefFingerprint; document: unknown }>
  >()

  constructor(maxRefs: number = BROWSER_REF_MAX_PER_TAB) {
    this.maxRefs = maxRefs
  }

  record(
    tabId: string,
    shown: BrowserFingerprintShownInput,
    frames?: BrowserFingerprintFramesInput
  ): void {
    let book = this.tabs.get(tabId)
    if (book === undefined) {
      book = new Map()
      this.tabs.set(tabId, book)
    }
    for (const [ref, fingerprint] of entriesShown(shown)) {
      book.delete(ref)
      const prefix = browserFramePrefix(ref)
      book.set(ref, {
        fingerprint: [fingerprint[0], fingerprint[1]],
        document: lookupFrame(frames, prefix)
      })
    }
    while (book.size > this.maxRefs) {
      const oldest = book.keys().next()
      if (oldest.done) break
      book.delete(oldest.value)
    }
  }

  document(tabId: string, ref: string): unknown {
    const entry = this.tabs.get(tabId)?.get(ref)
    return entry !== undefined ? entry.document : null
  }

  reset(tabId?: string | null): void {
    if (tabId === undefined || tabId === null) this.tabs.clear()
    else this.tabs.delete(tabId)
  }

  known(tabId: string): boolean {
    return (this.tabs.get(tabId)?.size ?? 0) > 0
  }

  judge(
    tabId: string,
    ref: string,
    fresh: BrowserFingerprintShownInput,
    redact?: (text: string) => string
  ): BrowserFingerprintVerdict {
    const entry = this.tabs.get(tabId)?.get(ref)
    const seen = entry !== undefined ? entry.fingerprint : undefined
    const now = lookupShown(fresh, ref)
    if (now === undefined) {
      if (seen === undefined)
        return fpVerdict(
          'stale',
          ref,
          `ref ${ref} is not on the page. Take a snapshot to get current refs.`
        )
      return fpVerdict(
        'stale',
        ref,
        `ref ${ref} is no longer on the page; take a snapshot to get current refs`,
        `ref ${ref} was ${browserDescribeFingerprint(seen, redact)}`
      )
    }
    if (seen === undefined)
      return fpVerdict(
        'unknown',
        ref,
        `ref ${ref} was not in any snapshot returned to you. Take a snapshot and use a ref from it.`
      )
    if (!sameFingerprint(seen, now))
      return fpVerdict(
        'stale',
        ref,
        `ref ${ref} now points at a different element; take a snapshot to get current refs`,
        `ref ${ref} was ${browserDescribeFingerprint(seen, redact)} but now points at ${browserDescribeFingerprint(now, redact)}`
      )
    return fpVerdict('ok', ref, '')
  }

  judgeDocument(tabId: string, ref: string, document: unknown): BrowserFingerprintVerdict {
    const shown = this.document(tabId, ref)
    if (shown === null || shown === undefined || pyEqual(shown, document))
      return fpVerdict('ok', ref, '')
    return fpVerdict(
      'stale',
      ref,
      `ref ${ref} is from a page its frame has since left; take a snapshot to get current refs`
    )
  }
}
