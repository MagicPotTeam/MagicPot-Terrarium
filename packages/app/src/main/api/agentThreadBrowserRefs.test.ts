/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/refs.py`
 * (commit 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the expected
 * texts. Modified for MagicPot.
 */
import { describe, expect, it } from 'vitest'
import {
  BROWSER_REF_MAX_FRESH_NODES,
  BROWSER_REF_MAX_PER_TAB,
  BROWSER_REF_MAX_TABS,
  BrowserRefBook,
  BrowserRefError,
  type BrowserRefDocumentToken,
  type BrowserRefFresh,
  type BrowserRefIdentity
} from './agentThreadBrowserRefs'

const tab = 't1'
const doc = (id = 'doc-1', frameId = 'frame-main'): BrowserRefDocumentToken => ({
  documentId: id,
  frameId
})
const identity = (
  backendDOMNodeId: number,
  patch: Partial<BrowserRefIdentity> = {}
): BrowserRefIdentity => ({
  role: 'button',
  name: `Save ${backendDOMNodeId}`,
  backendDOMNodeId,
  frameId: 'frame-main',
  documentId: 'doc-1',
  ...patch
})
const fresh = (
  nodes: readonly unknown[],
  documents: readonly unknown[] = [doc()]
): BrowserRefFresh => ({ nodes, documents }) as BrowserRefFresh

const throwsRefError = (operation: () => unknown, pattern: RegExp): void => {
  let thrown: unknown
  try {
    operation()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(BrowserRefError)
  expect((thrown as Error).message).toMatch(pattern)
}

describe('BrowserRefBook assignment', () => {
  it('allocates one monotonic sequence for the whole book across tabs', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    const b = identity(12)
    const c = identity(13)
    expect(book.record(tab, [a, b])).toEqual(['e1', 'e2'])
    expect(book.record(tab, [b, a])).toEqual(['e2', 'e1'])
    expect(book.record(tab, [c])).toEqual(['e3'])
    expect(book.record('t2', [a])).toEqual(['e4'])
    expect(book.shownCount(tab)).toBe(3)
    expect(book.shownCount('t2')).toBe(1)
    expect(book.tabCount).toBe(2)
  })

  it('records shown refs only: unrecorded refs and unknown tabs stay unknown', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    book.record(tab, [a])
    const unknown = book.judge(tab, 'e2', fresh([a, identity(12)]))
    expect(unknown).toEqual({
      status: 'unknown',
      ok: false,
      ref: 'e2',
      message:
        'ref e2 was not in any snapshot returned to you. Take a snapshot and use a ref from it.',
      detail: ''
    })
    expect(Object.isFrozen(unknown)).toBe(true)
    expect(book.judge('t9', 'e1', fresh([a])).status).toBe('unknown')
  })

  it('accepts an optional backend frame prefix and keeps the mapping for that identity', () => {
    const book = new BrowserRefBook()
    const a = identity(21)
    expect(book.record(tab, [a], { framePrefix: 'f2' })).toEqual(['f2e1'])
    expect(book.record(tab, [a], { framePrefix: 'f2' })).toEqual(['f2e1'])
    const b = identity(22)
    expect(book.record(tab, [b])).toEqual(['e2'])
    expect(book.judge(tab, 'f2e1', fresh([a, b])).status).toBe('ok')
    expect(book.judge(tab, 'e1', fresh([a, b])).status).toBe('unknown')
    expect(book.judge(tab, 'f3e1', fresh([a, b])).status).toBe('unknown')
  })
})

describe('BrowserRefBook fail-closed identity', () => {
  it('rejects recording any identity without backend node, frame and document ids', () => {
    const book = new BrowserRefBook()
    const full = identity(11)
    throwsRefError(
      () => book.record(tab, [{ ...full, backendDOMNodeId: undefined } as never]),
      /backendDOMNodeId must be a positive integer/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, frameId: undefined } as never]),
      /frameId must be a non-empty string/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, documentId: undefined } as never]),
      /documentId must be a non-empty string/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, backendDOMNodeId: 0 }]),
      /backendDOMNodeId must be a positive integer/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, backendDOMNodeId: -3 }]),
      /backendDOMNodeId must be a positive integer/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, backendDOMNodeId: 1.5 }]),
      /backendDOMNodeId must be a positive integer/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, backendDOMNodeId: '11' as never }]),
      /backendDOMNodeId must be a positive integer/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, role: '' }]),
      /role must be a non-empty string/
    )
    throwsRefError(() => book.record(tab, [{ ...full, name: 5 as never }]), /name must be a string/)
    throwsRefError(
      () => book.record(tab, [{ ...full, documentId: 'bad\u0000id' }]),
      /documentId contains control characters/
    )
    throwsRefError(
      () => book.record(tab, [{ ...full, frameId: '' }]),
      /frameId must be a non-empty string/
    )
    expect(book.tabCount).toBe(0)
    expect(book.shownCount(tab)).toBe(0)
  })

  it('never proves sameness from role and name alone: incomplete fresh nodes are skipped', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    book.record(tab, [a])
    // Each of these fresh nodes lacks at least one required backend identity field.
    const incomplete = [
      { role: a.role, name: a.name },
      { role: a.role, name: a.name, backendDOMNodeId: 11, frameId: 'frame-main' },
      { role: a.role, name: a.name, backendDOMNodeId: 11, documentId: 'doc-1' },
      { role: a.role, name: a.name, frameId: 'frame-main', documentId: 'doc-1' },
      { ...a, backendDOMNodeId: undefined },
      { ...a, frameId: '' },
      { ...a, documentId: 5 },
      null,
      7,
      'e11'
    ]
    const verdict = book.judge(tab, 'e1', fresh(incomplete))
    expect(verdict.status).toBe('stale')
    expect(verdict.ok).toBe(false)
    expect(verdict.message).toBe(
      'ref e1 is no longer on the page; take a snapshot to get current refs'
    )
    // Even repeating the exact role/name in the same frame/document is not enough.
    const roleNameOnly = book.judge(
      tab,
      'e1',
      fresh([{ role: a.role, name: a.name, frameId: 'frame-main', documentId: 'doc-1' }])
    )
    expect(roleNameOnly.status).toBe('stale')
  })

  it('requires the fresh document token to match both document and frame exactly', () => {
    const book = new BrowserRefBook()
    const a = identity(11, { frameId: 'frame-a', documentId: 'doc-1' })
    book.record(tab, [a])
    for (const tokens of [
      [],
      [doc('doc-2', 'frame-a')],
      [doc('doc-1', 'frame-b')],
      [doc('doc-2', 'frame-b')]
    ]) {
      const verdict = book.judge(tab, 'e1', fresh([a], tokens))
      expect(verdict).toEqual({
        status: 'stale',
        ok: false,
        ref: 'e1',
        message:
          'ref e1 is from a page its frame has since left; take a snapshot to get current refs',
        detail: ''
      })
    }
    // Tokens missing the frame id are malformed and refused, not treated as a match.
    throwsRefError(
      () => book.judge(tab, 'e1', fresh([a], [{ documentId: 'doc-1' }])),
      /frameId must be a non-empty string/
    )
    expect(book.judge(tab, 'e1', fresh([a], [doc('doc-1', 'frame-a')])).status).toBe('ok')
    expect(
      book.judge(tab, 'e1', fresh([{ ...a, documentId: 'doc-2' }], [doc('doc-2', 'frame-a')]))
        .status
    ).toBe('stale')
  })
})

describe('BrowserRefBook judging against a fresh snapshot', () => {
  it('returns ok only when the complete fresh identity and document token match', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    book.record(tab, [a])
    const verdict = book.judge(tab, 'e1', fresh([identity(99), a]))
    expect(verdict).toEqual({ status: 'ok', ok: true, ref: 'e1', message: '', detail: '' })
    expect(Object.isFrozen(verdict)).toBe(true)
  })

  it('reports stale with a detail when the shown element is gone', () => {
    const book = new BrowserRefBook()
    const a = identity(11, { role: 'button', name: 'Save' })
    book.record(tab, [a])
    const verdict = book.judge(tab, 'e1', fresh([identity(12)]))
    expect(verdict).toEqual({
      status: 'stale',
      ok: false,
      ref: 'e1',
      message: 'ref e1 is no longer on the page; take a snapshot to get current refs',
      detail: 'ref e1 was button "Save"'
    })
  })

  it('reports stale when the same backend node now has another role or name', () => {
    const book = new BrowserRefBook()
    const a = identity(11, { role: 'button', name: 'Save' })
    book.record(tab, [a])
    const renamed = book.judge(tab, 'e1', fresh([{ ...a, name: 'Delete' }]))
    expect(renamed).toMatchObject({
      status: 'stale',
      ok: false,
      message: 'ref e1 now points at a different element; take a snapshot to get current refs',
      detail: 'ref e1 was button "Save" but now points at button "Delete"'
    })
    const rerolled = book.judge(tab, 'e1', fresh([{ ...a, role: 'link' }]))
    expect(rerolled).toMatchObject({ status: 'stale', ok: false })
    expect(rerolled.detail).toContain('but now points at link "Save"')
  })

  it('rejects a same role/name element whose backend node or frame was replaced', () => {
    const book = new BrowserRefBook()
    const a = identity(11, { role: 'button', name: 'Save' })
    book.record(tab, [a])
    const replaced = book.judge(tab, 'e1', fresh([identity(77, { role: 'button', name: 'Save' })]))
    expect(replaced.status).toBe('stale')
    expect(replaced.ok).toBe(false)
    expect(replaced.message).toBe(
      'ref e1 is no longer on the page; take a snapshot to get current refs'
    )
    const otherFrame = book.judge(tab, 'e1', fresh([{ ...a, frameId: 'frame-other' }]))
    expect(otherFrame.status).toBe('stale')
    const otherDocument = book.judge(tab, 'e1', fresh([{ ...a, documentId: 'doc-2' }]))
    expect(otherDocument.status).toBe('stale')
  })
})

describe('BrowserRefBook reset, cancellation and bounds', () => {
  it('resetTab makes old refs unknown and never reuses their numbers', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    const b = identity(12)
    expect(book.record(tab, [a])).toEqual(['e1'])
    book.resetTab(tab)
    expect(book.shownCount(tab)).toBe(0)
    expect(book.judge(tab, 'e1', fresh([a])).status).toBe('unknown')
    expect(book.record(tab, [a, b])).toEqual(['e2', 'e3'])
    expect(book.judge(tab, 'e1', fresh([a, b])).status).toBe('unknown')
    expect(book.judge(tab, 'e2', fresh([a, b])).status).toBe('ok')
    expect(book.judge(tab, 'e3', fresh([a, b])).status).toBe('ok')
  })

  it('closeTab then recording the same tab id never revives an old ref or aliases an old number', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    expect(book.record(tab, [a])).toEqual(['e1'])
    book.closeTab(tab)
    expect(book.tabCount).toBe(0)
    expect(book.shownCount(tab)).toBe(0)
    // Same tab id, same complete identity, same document: still a brand-new ref.
    expect(book.record(tab, [a])).toEqual(['e2'])
    expect(book.judge(tab, 'e1', fresh([a])).status).toBe('unknown')
    expect(book.judge(tab, 'e2', fresh([a])).status).toBe('ok')
    // Repeated record/close cycles keep allocating new numbers and never grow hidden state.
    book.closeTab(tab)
    expect(book.record(tab, [a])).toEqual(['e3'])
    book.closeTab(tab)
    expect(book.record(tab, [a])).toEqual(['e4'])
    expect(book.tabCount).toBe(1)
    expect(book.shownCount(tab)).toBe(1)
    for (const ref of ['e1', 'e2', 'e3'])
      expect(book.judge(tab, ref, fresh([a])).status).toBe('unknown')
  })

  it('resetAll clears old books and frees all 20 slots while the allocation sequence persists', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    expect(book.record(tab, [a])).toEqual(['e1'])
    for (let index = 2; index <= BROWSER_REF_MAX_TABS; index++)
      book.record(`t${index}`, [identity(100 + index)])
    expect(book.tabCount).toBe(20)
    book.resetAll()
    expect(book.tabCount).toBe(0)
    expect(book.shownCount(tab)).toBe(0)
    expect(book.judge(tab, 'e1', fresh([a])).status).toBe('unknown')
    // All 20 tab slots are free again and the sequence continues past e20.
    expect(book.record(tab, [a])).toEqual(['e21'])
    expect(book.judge(tab, 'e1', fresh([a])).status).toBe('unknown')
    expect(book.judge(tab, 'e21', fresh([a])).status).toBe('ok')
    for (let index = 2; index <= BROWSER_REF_MAX_TABS; index++)
      expect(book.record(`t${index}`, [identity(200 + index)])).toEqual([`e${20 + index}`])
    expect(book.tabCount).toBe(20)
  })

  it('keeps the 20-tab bound and frees a slot on closeTab', () => {
    const book = new BrowserRefBook()
    for (let index = 1; index <= BROWSER_REF_MAX_TABS; index++)
      book.record(`t${index}`, [identity(100 + index)])
    expect(book.tabCount).toBe(20)
    throwsRefError(() => book.record('t21', [identity(999)]), /at most 20 tabs/)
    expect(book.judge('t21', 'e1', fresh([identity(999)])).status).toBe('unknown')
    book.closeTab('t1')
    expect(book.tabCount).toBe(19)
    expect(book.shownCount('t1')).toBe(0)
    expect(book.record('t21', [identity(999)])).toEqual([`e${BROWSER_REF_MAX_TABS + 1}`])
    expect(book.tabCount).toBe(20)
    book.closeTab('t21')
    book.closeTab('t21')
  })

  it('caps a tab at 5000 shown refs with deterministic least-recently-recorded eviction', () => {
    expect(BROWSER_REF_MAX_PER_TAB).toBe(5000)
    const book = new BrowserRefBook()
    const identities = Array.from({ length: 5000 }, (_, i) => identity(i + 1))
    const refs = book.record(tab, identities)
    expect(refs[0]).toBe('e1')
    expect(refs[4999]).toBe('e5000')
    expect(book.shownCount(tab)).toBe(5000)

    const extra = identity(9001)
    expect(book.record(tab, [extra])).toEqual(['e5001'])
    expect(book.shownCount(tab)).toBe(5000)
    expect(book.judge(tab, 'e1', fresh([identities[0]])).status).toBe('unknown')
    expect(book.judge(tab, 'e5001', fresh([extra])).status).toBe('ok')

    // Re-recording e2 refreshes it, so the next eviction takes e3 instead.
    expect(book.record(tab, [identities[1]])).toEqual(['e2'])
    const second = identity(9002)
    expect(book.record(tab, [second])).toEqual(['e5002'])
    expect(book.judge(tab, 'e2', fresh([identities[1]])).status).toBe('ok')
    expect(book.judge(tab, 'e3', fresh([identities[2]])).status).toBe('unknown')
    expect(book.judge(tab, 'e5002', fresh([second])).status).toBe('ok')
  })

  it('isolates book instances (no shared global state)', () => {
    const first = new BrowserRefBook()
    const second = new BrowserRefBook()
    const a = identity(11)
    expect(first.record('t1', [a])).toEqual(['e1'])
    expect(second.record('t1', [a])).toEqual(['e1'])
  })
})

describe('BrowserRefBook identity fingerprints', () => {
  it('accepts long page-provided names without aborting unrelated refs', () => {
    const book = new BrowserRefBook()
    const short = identity(11, { name: 'Save' })
    const long = identity(12, { name: `Save ${'x'.repeat(10_000)}` })
    expect(book.record(tab, [short, long])).toEqual(['e1', 'e2'])
    // Same raw name is the same identity and reuses its ref.
    expect(book.record(tab, [long])).toEqual(['e2'])
    expect(book.judge(tab, 'e1', fresh([short, long])).status).toBe('ok')
    expect(book.judge(tab, 'e2', fresh([short, long])).status).toBe('ok')
  })

  it('digests the entire name: same prefix and length with another tail is a different element', () => {
    const book = new BrowserRefBook()
    const prefix = 'A'.repeat(200)
    const first = identity(11, { name: `${prefix}${'B'.repeat(50)}` })
    const sameLengthOtherTail = identity(11, { name: `${prefix}${'C'.repeat(50)}` })
    const sameLengthOtherMiddle = identity(11, {
      name: `${'A'.repeat(100)}X${'A'.repeat(99)}${'B'.repeat(50)}`
    })
    expect(book.record(tab, [first])).toEqual(['e1'])
    const ref = 'e1'
    expect(book.judge(tab, ref, fresh([first])).status).toBe('ok')
    const otherTail = book.judge(tab, ref, fresh([sameLengthOtherTail]))
    expect(otherTail.status).toBe('stale')
    expect(otherTail.message).toBe(
      'ref e1 now points at a different element; take a snapshot to get current refs'
    )
    expect(book.judge(tab, ref, fresh([sameLengthOtherMiddle])).status).toBe('stale')
    // Recording the different tail creates a distinct identity and ref.
    expect(book.record(tab, [sameLengthOtherTail])).toEqual(['e2'])
  })

  it('keeps verdict details bounded, single line and free of the stored digest', () => {
    const book = new BrowserRefBook()
    const long = identity(11, { role: 'button', name: `Line\n\t${'y'.repeat(5000)}` })
    book.record(tab, [long])
    const verdict = book.judge(tab, 'e1', fresh([]))
    expect(verdict.status).toBe('stale')
    expect(verdict.detail).not.toContain('\n')
    expect(verdict.detail).not.toContain('\t')
    expect(verdict.detail.length).toBeLessThan(140)
    expect(verdict.detail).not.toMatch(/[a-f0-9]{64}/)
  })
})

describe('BrowserRefBook validation', () => {
  it('validates tab ids, prefixes, batch size and fresh snapshot shape', () => {
    const book = new BrowserRefBook()
    throwsRefError(() => book.record('t0', [identity(1)]), /tab must be a tab id/)
    throwsRefError(() => book.record('bad', [identity(1)]), /tab must be a tab id/)
    throwsRefError(() => book.record(tab, [identity(1)], { framePrefix: 'x1' }), /frame prefix/)
    throwsRefError(() => book.record(tab, [identity(1)], { framePrefix: 'f1e' }), /frame prefix/)
    throwsRefError(
      () =>
        book.record(
          tab,
          Array.from({ length: 5001 }, (_, i) => identity(i + 1))
        ),
      /at most 5000/
    )
    throwsRefError(
      () => book.judge(tab, 'not-a-ref', fresh([])),
      /ref must be a ref from a snapshot/
    )
    throwsRefError(
      () => book.judge(tab, 'e1', { nodes: 'x', documents: [] } as unknown as BrowserRefFresh),
      /fresh snapshot/
    )
    throwsRefError(
      () => book.judge(tab, 'e1', { nodes: [], documents: 'x' } as unknown as BrowserRefFresh),
      /fresh snapshot/
    )
    expect(BROWSER_REF_MAX_FRESH_NODES).toBe(20000)
    throwsRefError(
      () =>
        book.judge(
          tab,
          'e1',
          fresh(Array.from({ length: BROWSER_REF_MAX_FRESH_NODES + 1 }, (_, i) => identity(i + 1)))
        ),
      /fresh snapshot nodes/
    )
    expect(() => book.judge(tab, 'e1', fresh([]))).not.toThrow()
  })

  it('keeps every tab isolated while sharing one allocation sequence', () => {
    const book = new BrowserRefBook()
    const a = identity(11)
    expect(book.record('t1', [a])).toEqual(['e1'])
    expect(book.record('t2', [a])).toEqual(['e2'])
    book.resetTab('t1')
    expect(book.judge('t2', 'e2', fresh([a])).status).toBe('ok')
    expect(book.judge('t1', 'e1', fresh([a])).status).toBe('unknown')
    expect(book.record('t1', [a])).toEqual(['e3'])
  })
})
