/**
 * Tests for the pure port of Playwright 1.62.1 frame stitching (`ariaSnapshotForFrame`) and
 * frame sequence allocation/ref prefix rules.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
import {
  ARIA_IFRAME_LINE_PATTERN,
  ariaRefPrefixForFrameSeq,
  AriaFrameSeqAllocator,
  childAriaFrameDepth,
  mainFrameSeqAfterCommit,
  stitchAriaFrameLines,
  stitchAriaFrameText,
  type AriaFrameSnapshot
} from './agentThreadBrowserAriaFrames'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const FRAMES_FIXTURE = path.join(TEST_DIR, 'fixtures/browser/snapshots/frames.txt')

const IFrameLinePatternColon = /^(\s*)- iframe (?:\[active\] )?\[ref=([^\]]*)\]:$/

/** Reverse-construct per-frame inputs from a stitched fixture text. */
function reverseFixture(text: string): AriaFrameSnapshot {
  const lines = text.split('\n')
  const rootLines: string[] = []
  const childLines = new Map<string, string[]>()
  let active: { ref: string; baseIndent: number } | null = null
  for (const line of lines) {
    const indent = /^ */.exec(line)?.[0].length ?? 0
    if (active !== null && indent < active.baseIndent + 2) active = null
    const match = IFrameLinePatternColon.exec(line)
    if (match !== null && active === null) {
      const ref = match[2]
      rootLines.push(`${match[1]}- iframe [ref=${ref}]`)
      childLines.set(ref, [])
      active = { ref, baseIndent: match[1].length }
      continue
    }
    if (active !== null) {
      childLines.get(active.ref)?.push(line.slice(active.baseIndent + 2))
    } else {
      rootLines.push(line)
    }
  }
  const frames = new Map<string, AriaFrameSnapshot>()
  for (const [ref, linesForFrame] of childLines) {
    frames.set(ref, { text: linesForFrame.join('\n') })
  }
  return { text: rootLines.join('\n'), frames }
}

describe('own: B3c aria frame stitching (port of ariaSnapshotForFrame)', () => {
  it('own_frames_fixture_round_trip_is_byte_identical', () => {
    const raw = fs.readFileSync(FRAMES_FIXTURE, 'utf8')
    const fixtureText = raw.replace(/\n$/, '')
    const input = reverseFixture(fixtureText)
    expect(input.text).not.toContain('- iframe [ref=e3]:')
    expect(input.text).toContain('  - iframe [ref=e3]')
    const stitched = stitchAriaFrameText(input)
    expect(stitched).toBe(fixtureText)
    // The fixture file stores a single trailing newline; stitched + '\n' is byte-identical.
    expect(Buffer.from(`${stitched}\n`, 'utf8').equals(Buffer.from(raw, 'utf8'))).toBe(true)
  })

  it('own_nested_frames_indent_two_spaces_per_level', () => {
    const root: AriaFrameSnapshot = {
      text: '- generic [ref=e1]:\n  - iframe [ref=e3]',
      frames: {
        e3: {
          text: '- generic [ref=f1e1]:\n  - iframe [ref=f1e2]',
          frames: {
            f1e2: { text: '- button "Deep" [ref=f2e1]' }
          }
        }
      }
    }
    expect(stitchAriaFrameLines(root)).toEqual([
      '- generic [ref=e1]:',
      '  - iframe [ref=e3]:',
      '    - generic [ref=f1e1]:',
      '      - iframe [ref=f1e2]:',
      '        - button "Deep" [ref=f2e1]'
    ])
  })

  it('own_missing_and_unreachable_frames_keep_iframe_line_without_colon', () => {
    const root: AriaFrameSnapshot = {
      text: '- iframe [ref=e1]\n- iframe [ref=e2]\n- iframe [ref=e3]',
      frames: {
        e2: { text: '- button "Should not appear"', unreachable: true },
        e3: { text: '- button "Reachable"' }
      }
    }
    expect(stitchAriaFrameLines(root)).toEqual([
      '- iframe [ref=e1]',
      '- iframe [ref=e2]',
      '- iframe [ref=e3]:',
      '  - button "Reachable"'
    ])
    const withNull: AriaFrameSnapshot = {
      text: '  - iframe [ref=e5]',
      frames: new Map([['e5', null]])
    }
    expect(stitchAriaFrameLines(withNull)).toEqual(['  - iframe [ref=e5]'])
  })

  it('own_active_iframe_and_suffix_attributes_are_matched_like_playwright', () => {
    const root: AriaFrameSnapshot = {
      text: '- generic:\n  - iframe [active] [ref=e7]',
      frames: { e7: { text: '- button "Focused frame"' } }
    }
    expect(stitchAriaFrameLines(root)).toEqual([
      '- generic:',
      '  - iframe [active] [ref=e7]:',
      '    - button "Focused frame"'
    ])
    expect(
      ARIA_IFRAME_LINE_PATTERN.exec('- iframe [active] [ref=f1e7] [cursor=pointer]')?.[2]
    ).toBe('f1e7')
    const suffix: AriaFrameSnapshot = {
      text: '- iframe [ref=e8] [cursor=pointer]',
      frames: { e8: { text: '- text: hi' } }
    }
    expect(stitchAriaFrameLines(suffix)).toEqual([
      '- iframe [ref=e8] [cursor=pointer]:',
      '  - text: hi'
    ])
  })

  it('own_depth_rule_matches_playwright_child_depth_formula', () => {
    expect(childAriaFrameDepth(undefined, 3)).toBeUndefined()
    expect(childAriaFrameDepth(0, 3)).toBeUndefined()
    expect(childAriaFrameDepth(5, 1)).toBe(3)
    expect(childAriaFrameDepth(2, 0)).toBe(1)
    expect(childAriaFrameDepth(1, 1)).toBe(-1)
    // At depth 1 an iframe at depth 1 gets child depth -1: Playwright re-renders the child with
    // a negative depth, yielding empty text, whose split('\n') is [''] (a blank indented line).
    const root: AriaFrameSnapshot = {
      text: '- generic:\n  - iframe [ref=e1]',
      frames: { e1: { text: '- button "Hidden by depth"' } }
    }
    expect(stitchAriaFrameLines(root, { depth: 1 })).toEqual([
      '- generic:',
      '  - iframe [ref=e1]:',
      '    '
    ])
    // Depth 2: root iframe at depth 0 -> child depth 1 (truthy); the child's iframe is at depth 1,
    // so it gets child depth -1 and the blank-line quirk applies one level down.
    const nested: AriaFrameSnapshot = {
      text: '- iframe [ref=e1]',
      frames: {
        e1: {
          text: '- generic:\n  - iframe [ref=f1e2]',
          frames: { f1e2: { text: '- button "Too deep"' } }
        }
      }
    }
    expect(stitchAriaFrameLines(nested, { depth: 2 })).toEqual([
      '- iframe [ref=e1]:',
      '  - generic:',
      '    - iframe [ref=f1e2]:',
      '      '
    ])
  })

  it('own_frame_seq_allocator_and_ref_prefix_match_injected_rules', () => {
    const allocator = new AriaFrameSeqAllocator()
    const main = allocator.allocate()
    const child1 = allocator.allocate()
    const child2 = allocator.allocate()
    expect([main, child1, child2]).toEqual([0, 1, 2])
    expect(allocator.allocatedCount).toBe(3)
    expect(ariaRefPrefixForFrameSeq(main, 'ai')).toBe('')
    expect(ariaRefPrefixForFrameSeq(child1, 'ai')).toBe('f1')
    expect(ariaRefPrefixForFrameSeq(child2, 'ai')).toBe('f2')
    expect(ariaRefPrefixForFrameSeq(child1, 'default')).toBe('')
    expect(ariaRefPrefixForFrameSeq(undefined, 'ai')).toBe('')
    // _commitFrames: only a non-initial main-frame commit with a previous non-about:blank URL
    // reallocates the main frame seq; child frames and about:blank keep their seq.
    expect(mainFrameSeqAfterCommit(allocator, main, true, undefined, true)).toBe(0)
    expect(mainFrameSeqAfterCommit(allocator, main, true, 'about:blank', false)).toBe(0)
    expect(mainFrameSeqAfterCommit(allocator, main, false, 'https://a.test/', false)).toBe(0)
    const reallocated = mainFrameSeqAfterCommit(allocator, main, true, 'https://a.test/', false)
    expect(reallocated).toBe(3)
    expect(allocator.allocatedCount).toBe(4)
  })

  it('own_stitch_aria_frames_linear_on_100000_chars', () => {
    const iframeCount = 1500
    const childText = '- button "Child" [ref=f1e2]\n- textbox "Input" [ref=f1e3]: v'
    const rootLines: string[] = [`- paragraph: ${'x'.repeat(100000)}`]
    const frames = new Map<string, AriaFrameSnapshot>()
    for (let index = 0; index < iframeCount; index += 1) {
      const ref = `e${index + 1}`
      rootLines.push(`  - iframe [ref=${ref}]`)
      frames.set(ref, { text: childText })
    }
    const root: AriaFrameSnapshot = { text: rootLines.join('\n'), frames }
    const totalInputChars =
      root.text.length + [...frames.values()].reduce((sum, frame) => sum + frame.text.length, 0)
    expect(totalInputChars).toBeGreaterThanOrEqual(100000)
    const started = performance.now()
    const output = stitchAriaFrameText(root)
    const elapsed = performance.now() - started
    expect(elapsed, `stitchAriaFrameText: ${elapsed.toFixed(1)}ms`).toBeLessThan(1000)
    expect(output.split('\n').length).toBe(1 + iframeCount * 3)
    expect(output).toContain('  - iframe [ref=e1]:\n    - button "Child" [ref=f1e2]')
    expect(output).toContain(`  - iframe [ref=e${iframeCount}]:`)
  })
})
