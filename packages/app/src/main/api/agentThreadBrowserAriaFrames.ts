/**
 * Pure port of playwright-core 1.62.1 frame stitching for AI aria snapshots.
 *
 * Source references (playwright-core@1.62.1 `lib/coreBundle.js`, UTF-8 byte offsets):
 * - `server/page.ts` `ariaSnapshotForFrame` (bundle byte 1185802): renders one frame through
 *   `injected.ariaSnapshotWithRefs`, then walks the rendered lines; every line matching
 *   `/^(\s*)- iframe (?:\[active\] )?\[ref=([^\]]*)\]/` gets the child frame's stitched lines
 *   appended under it (`line + ':'`, each child line prefixed with `leadingSpace + '  '`).
 *   A child snapshot with no lines leaves the iframe line unchanged (no colon).
 * - Child refs are `snapshot.iframeRefs.filter(ref => ref in snapshot.iframeDepths)`;
 *   `iframeDepths[ref]` is the iframe node's depth as recorded by `renderAriaTree`
 *   (bundle byte 912765). Child depth is
 *   `options.depth ? options.depth - iframeDepths[ref] - 1 : undefined`.
 * - Child frame selection uses `aria-ref=<ref> >> internal:control=enter-frame >> body,frameset`
 *   on the resolved frame; any failure (cross-origin/unreachable/detached) is caught and becomes
 *   an empty child snapshot (`[]`), so the iframe line keeps no colon.
 * - Frame sequence allocation: `FrameManager._nextFrameSeq = 0`,
 *   `_allocateFrameSeq() { return this._nextFrameSeq++; }` (bundle byte 1224970); each `Frame`
 *   constructor does `this.seq = page.frameManager._allocateFrameSeq()` (byte 1237896), and a
 *   main-frame commit to a non-`about:blank` URL after a previous URL reallocates its seq
 *   (byte 1229475). The injected script turns a truthy `frameSeq` in `ai` mode into ref prefix
 *   `f<frameSeq>` (bundle decoded source4 offset 1021373).
 *
 * The input is the per-frame rendered text plus the frame tree keyed by the parent iframe ref;
 * this module never evaluates anything and never touches the DOM.
 */
import type { AriaSnapshotMode } from './agentThreadBrowserAriaInvoke'

export const ARIA_IFRAME_LINE_PATTERN = /^(\s*)- iframe (?:\[active\] )?\[ref=([^\]]*)\]/

export type AriaFrameChildren =
  | ReadonlyMap<string, AriaFrameSnapshot | null | undefined>
  | Readonly<Record<string, AriaFrameSnapshot | null | undefined>>

export type AriaFrameSnapshot = Readonly<{
  /** Raw rendered aria text for this frame only (iframe lines have no trailing colon). */
  text: string
  /** Child frames keyed by the parent iframe's `ref` (e.g. `e3`, `f1e2`). Missing/null = unreachable. */
  frames?: AriaFrameChildren
  /** Optional `iframeDepths` map from renderAriaTree; derived from line indentation when omitted. */
  iframeDepths?: ReadonlyMap<string, number> | Readonly<Record<string, number>>
  /** Explicit unreachable marker (same effect as missing/null child: no colon, no children). */
  unreachable?: boolean
}>

export type StitchAriaFramesOptions = Readonly<{
  depth?: number
}>

const lookupChild = (
  frames: AriaFrameChildren | undefined,
  ref: string
): AriaFrameSnapshot | null => {
  if (frames === undefined) return null
  if (frames instanceof Map) {
    if (!frames.has(ref)) return null
    return frames.get(ref) ?? null
  }
  if (Object.prototype.hasOwnProperty.call(frames, ref)) {
    return frames[ref] ?? null
  }
  return null
}

const deriveIframeDepths = (text: string): Map<string, number> => {
  const depths = new Map<string, number>()
  for (const line of text.split('\n')) {
    const match = ARIA_IFRAME_LINE_PATTERN.exec(line)
    if (match === null) continue
    // renderAriaTree indents with two spaces per depth; keep the fractional value for odd input.
    depths.set(match[2], match[1].length / 2)
  }
  return depths
}

const normalizeIframeDepths = (
  input: AriaFrameSnapshot['iframeDepths'],
  text: string
): Map<string, number> => {
  if (input === undefined) return deriveIframeDepths(text)
  const out = new Map<string, number>()
  if (input instanceof Map) {
    for (const [ref, depth] of input) out.set(ref, depth)
    return out
  }
  for (const [ref, depth] of Object.entries(input)) out.set(ref, depth)
  return out
}

/** Server's child depth formula: `options.depth ? options.depth - iframeDepth - 1 : undefined`. */
export const childAriaFrameDepth = (
  depth: number | undefined,
  iframeDepth: number
): number | undefined => (depth ? depth - iframeDepth - 1 : undefined)

/**
 * Order of refs used by the server: `snapshot.iframeRefs.filter(ref => ref in snapshot.iframeDepths)`.
 * `iframeRefs` is the pre-order list of iframe refs from `generateAriaTree` (the same order the
 * rendered iframe lines appear), so we derive it from `iframeDepths` insertion order.
 */
const renderedIframeRefs = (depths: Map<string, number>): string[] => [...depths.keys()]

/**
 * Port of `ariaSnapshotForFrame`'s line stitching. Returns the stitched lines of `root`.
 * Top-level output text is `lines.join('\n')` (see `stitchAriaFrameText`).
 */
export function stitchAriaFrameLines(
  root: AriaFrameSnapshot,
  options: StitchAriaFramesOptions = {}
): string[] {
  const visitFrame = (
    frame: AriaFrameSnapshot,
    frameOptions: StitchAriaFramesOptions
  ): string[] => {
    if (frame.unreachable === true) return []
    const rawLines = frame.text.split('\n')
    const depths = normalizeIframeDepths(frame.iframeDepths, frame.text)
    const refs = renderedIframeRefs(depths)
    const childSnapshots = new Map<string, string[]>()
    for (const ref of refs) {
      const iframeDepth = depths.get(ref) ?? 0
      const childDepth = childAriaFrameDepth(frameOptions.depth, iframeDepth)
      if (frameOptions.depth && childDepth !== undefined && childDepth < 0) {
        // Server re-renders the child with a negative depth: the injected renderer returns "",
        // and `"".split("\n")` is `[""]`, so the parent appends a colon and one blank child line.
        childSnapshots.set(ref, [''])
        continue
      }
      const child = lookupChild(frame.frames, ref)
      if (child === null) {
        // Unreachable/missing child: `ariaSnapshotForFrame` rejects and the caller catches -> [].
        childSnapshots.set(ref, [])
        continue
      }
      childSnapshots.set(ref, visitFrame(child, { depth: childDepth }))
    }
    const lines: string[] = []
    for (const line of rawLines) {
      const match = ARIA_IFRAME_LINE_PATTERN.exec(line)
      if (match === null) {
        lines.push(line)
        continue
      }
      const leadingSpace = match[1]
      const ref = match[2]
      const childSnapshot = childSnapshots.get(ref) ?? []
      lines.push(childSnapshot.length > 0 ? `${line}:` : line)
      for (const childLine of childSnapshot) lines.push(`${leadingSpace}  ${childLine}`)
    }
    return lines
  }
  return visitFrame(root, { depth: options.depth })
}

export function stitchAriaFrameText(
  root: AriaFrameSnapshot,
  options: StitchAriaFramesOptions = {}
): string {
  return stitchAriaFrameLines(root, options).join('\n')
}

/** Frame sequence allocator mirroring `FrameManager._nextFrameSeq` (starts at 0). */
export class AriaFrameSeqAllocator {
  private next = 0

  allocate(): number {
    return this.next++
  }

  get allocatedCount(): number {
    return this.next
  }
}

/**
 * `ariaSnapshotWithRefs`: `refPrefix = this._frameSeq && options.mode === "ai" ? "f" + this._frameSeq : ""`.
 * Frame seq 0 (initial main frame) therefore has no prefix; child frames with seq 1/2 produce f1/f2.
 */
export const ariaRefPrefixForFrameSeq = (
  frameSeq: number | null | undefined,
  mode: AriaSnapshotMode
): string => (frameSeq && mode === 'ai' ? `f${frameSeq}` : '')

/**
 * `frameManager._commitFrames` (bundle byte 1229475) reallocates the main frame's seq only on a
 * non-initial commit when the main frame had a previous URL other than `about:blank`:
 * `if (!initial) { ... if (frame === this._mainFrame && previousUrl && previousUrl !== "about:blank")
 * frame.seq = this._allocateFrameSeq(); }`. Child frames keep their seq. Returns the new seq.
 */
export const mainFrameSeqAfterCommit = (
  allocator: AriaFrameSeqAllocator,
  currentSeq: number,
  isMainFrame: boolean,
  previousUrl: string | undefined,
  initial = false
): number => {
  if (!initial && isMainFrame && previousUrl && previousUrl !== 'about:blank') {
    return allocator.allocate()
  }
  return currentSeq
}
