import { act, renderHook } from '@testing-library/react'
import { useEffect, useLayoutEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as canvasHistory from './canvasHistory'
import { useCanvasLayerRuntime } from './useCanvasLayerRuntime'
import { useProjectCanvasPageRuntimeState } from './useProjectCanvasPageRuntimeState'
import type { CanvasItem, CanvasTextItem } from './types'

// Real hook/private reducer, not an exported reducer or an eager fake setter. No persistence calls.
function text(id: string, value = id): CanvasTextItem {
  return {
    id,
    type: 'text',
    text: value,
    fontSize: 16,
    fontFamily: 'sans-serif',
    fill: '#fff',
    x: 0,
    y: 0,
    width: 100,
    height: 32,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    zIndex: 0,
    locked: false
  }
}
function tracked(strict: boolean) {
  const lifetime: string[] = []
  const hook = renderHook(
    () => {
      const state = useProjectCanvasPageRuntimeState()
      // Both witnesses register AFTER the actual hook, before any fixture actions.
      useLayoutEffect(() => {
        lifetime.push('layout setup')
        return () => {
          lifetime.push('layout cleanup')
        }
      }, [])
      useEffect(() => {
        lifetime.push('passive setup')
        return () => {
          lifetime.push('passive cleanup')
        }
      }, [])
      return state
    },
    { reactStrictMode: strict }
  )
  expect(lifetime).toEqual(
    strict
      ? [
          'layout setup',
          'passive setup',
          'layout cleanup',
          'passive cleanup',
          'layout setup',
          'passive setup'
        ]
      : ['layout setup', 'passive setup']
  )
  return { ...hook, lifetime }
}
type Hook = ReturnType<typeof tracked>
type State = ReturnType<typeof useProjectCanvasPageRuntimeState>
function observed(state: State) {
  return {
    items: state.items,
    lists: state.getUndoRedoItemLists(),
    steps: state.historySteps,
    count: state.historyCount,
    revision: state.historyRevision,
    ids: state.selectedIds,
    idsRef: state.selectedIdsRef.current
  }
}
function unchangedData(state: State, before: ReturnType<typeof observed>) {
  expect(state.items).toBe(before.items)
  expect(state.getUndoRedoItemLists()).toEqual(before.lists)
  // One steps array per step change: a rejected change keeps the same array.
  expect(state.historySteps).toBe(before.steps)
  expect(state.historyCount).toBe(before.count)
  expect(state.historyRevision).toBe(before.revision)
}
function unchanged(state: State, before: ReturnType<typeof observed>) {
  unchangedData(state, before)
  expect(state.selectedIds).toBe(before.ids)
  expect(state.selectedIdsRef.current).toBe(before.idsRef)
}
function seedRedo(hook: Hook) {
  const first = text('a', 'first'),
    second = text('a', 'second')
  act(() => {
    hook.result.current.setItemsWithHistory([first])
    hook.result.current.setItemsWithHistory([second])
  })
  act(() => {
    hook.result.current.handleUndo()
  })
  act(() => {
    hook.result.current.setSelectedIds(new Set(['keep']))
  })
  expect(hook.result.current.items).toEqual([first])
  expect(hook.result.current.historyCount).toBe(1)
  expect(hook.result.current.historyRevision).toBe(3)
  expect(hook.result.current.historySteps.map((step) => step.state)).toEqual([
    'past',
    'current',
    'future'
  ])
  return { first, second }
}
function proveRedo(hook: Hook, second: CanvasTextItem, previousRevision: number) {
  act(() => {
    hook.result.current.handleRedo()
  })
  expect(hook.result.current.items).toEqual([second])
  expect(hook.result.current.historyRevision).toBe(previousRevision + 1)
  expect(hook.result.current.historyCount).toBe(2)
  expect(hook.result.current.historySteps.at(-1)?.state).toBe('current')
}
afterEach(() => {
  vi.restoreAllMocks()
})

for (const strict of [false, true]) {
  describe(`real history identity (${strict ? 'root StrictMode replay' : 'ordinary root'})`, () => {
    for (const direct of [false, true]) {
      it(`${direct ? 'direct' : 'functional'} identity edit preserves the initial history state`, () => {
        const hook = tracked(strict),
          before = observed(hook.result.current)
        act(() => {
          hook.result.current.setItemsWithHistory(direct ? before.items : (prev) => prev)
        })
        unchanged(hook.result.current, before)
      })
      it(`${direct ? 'direct' : 'functional'} identity edit preserves the steps and executable redo`, () => {
        const hook = tracked(strict),
          { second } = seedRedo(hook)
        const before = observed(hook.result.current)
        act(() => {
          hook.result.current.setItemsWithHistory(direct ? before.items : (prev) => prev, {
            kind: 'agent'
          })
        })
        unchanged(hook.result.current, before)
        proveRedo(hook, second, before.revision)
      })
      it(`${direct ? 'direct' : 'functional'} identity edit does not call the actual snapshot helper`, () => {
        const snapshot = vi.spyOn(canvasHistory, 'createCanvasHistorySnapshot')
        const hook = tracked(strict)
        seedRedo(hook)
        expect(snapshot).toHaveBeenCalled() // positive activity before clearing only this counter
        snapshot.mockClear()
        const previous = hook.result.current.items
        act(() => {
          hook.result.current.setItemsWithHistory(direct ? previous : (prev) => prev)
        })
        expect(snapshot).not.toHaveBeenCalled()
      })
    }

    it('fresh equal-content array is still an edit and invalidates redo', () => {
      const hook = tracked(strict)
      seedRedo(hook)
      const before = observed(hook.result.current)
      act(() => {
        hook.result.current.setItemsWithHistory((prev) => [...prev])
      })
      const committed = observed(hook.result.current)
      expect(committed.items).not.toBe(before.items)
      expect(committed.items).toEqual(before.items)
      expect(committed.count).toBe(before.count + 1)
      expect(committed.revision).toBe(before.revision + 1)
      expect(committed.ids).toBe(before.ids)
      expect(committed.lists).toEqual([[], before.items])
      expect(committed.steps.map((step) => [step.kind, step.state])).toEqual([
        ['open', 'past'],
        ['add-text', 'past'],
        ['edit', 'current']
      ])
      act(() => {
        hook.result.current.handleRedo()
      })
      expect(hook.result.current.items).toBe(committed.items)
      expect(hook.result.current.historyRevision).toBe(committed.revision)
      expect(hook.result.current.getUndoRedoItemLists()).toEqual(committed.lists)
    })

    for (const direct of [false, true]) {
      it(`${direct ? 'direct' : 'functional'} identity set changes nothing and preserves redo`, () => {
        const hook = tracked(strict),
          { second } = seedRedo(hook)
        const before = observed(hook.result.current)
        act(() => {
          hook.result.current.setItems(direct ? before.items : (prev) => prev)
        })
        unchanged(hook.result.current, before)
        proveRedo(hook, second, before.revision)
      })
    }

    it('a fresh set keeps the steps and the redo branch', () => {
      const hook = tracked(strict),
        { first, second } = seedRedo(hook)
      const before = observed(hook.result.current)
      act(() => {
        hook.result.current.setItems([{ ...first, x: 5 }])
      })
      expect(hook.result.current.items).toEqual([{ ...first, x: 5 }])
      expect(hook.result.current.historySteps).toBe(before.steps)
      expect(hook.result.current.historyRevision).toBe(before.revision)
      proveRedo(hook, second, before.revision)
    })

    for (const operation of ['handleUndo', 'handleRedo'] as const) {
      for (const available of [false, true]) {
        it(`batched ${operation} (${available ? 'available' : 'empty'}) clears the item selection`, () => {
          const hook = tracked(strict),
            first = text('a', 'first'),
            second = text('a', 'second')
          if (available) {
            act(() => {
              hook.result.current.setItemsWithHistory([first])
              hook.result.current.setItemsWithHistory([second])
            })
            if (operation === 'handleRedo')
              act(() => {
                hook.result.current.handleUndo()
              })
          }
          act(() => {
            hook.result.current.setSelectedIds(new Set(['keep']))
          })
          const before = observed(hook.result.current)
          act(() => {
            hook.result.current[operation]()
          })
          expect(hook.result.current.selectedIds.size).toBe(0)
          expect(hook.result.current.selectedIdsRef.current.size).toBe(0)
          if (available) {
            expect(hook.result.current.items).toEqual(
              operation === 'handleUndo' ? [first] : [second]
            )
            expect(hook.result.current.historyRevision).toBe(before.revision + 1)
            expect(hook.result.current.historyCount).toBe(
              before.count + (operation === 'handleUndo' ? -1 : 1)
            )
          } else {
            unchangedData(hook.result.current, before)
          }
        })
      }
    }

    it('a batched jump then redo replay in order against the latest state', () => {
      const hook = tracked(strict),
        first = text('a', 'first'),
        second = text('a', 'second')
      act(() => {
        hook.result.current.setItemsWithHistory([first])
        hook.result.current.setItemsWithHistory([second])
      })
      act(() => {
        hook.result.current.setSelectedIds(new Set(['keep']))
      })
      const before = observed(hook.result.current)
      const jump = hook.result.current.jumpToHistoryStep
      act(() => {
        jump(0)
        hook.result.current.handleRedo()
      })
      expect(hook.result.current.items).toEqual([first])
      expect(hook.result.current.historyRevision).toBe(before.revision + 2)
      expect(hook.result.current.historySteps.map((step) => step.state)).toEqual([
        'past',
        'current',
        'future'
      ])
      expect(hook.result.current.selectedIds.size).toBe(0)
      expect(hook.result.current.selectedIdsRef.current.size).toBe(0)
      expect(hook.result.current.jumpToHistoryStep).toBe(jump)
    })

    it('queued edit then identity updater then edit records exactly the two real transitions', () => {
      const hook = tracked(strict),
        first = text('first'),
        second = text('second')
      act(() => {
        hook.result.current.setItemsWithHistory((prev) => [...prev, first])
        hook.result.current.setItemsWithHistory((prev) => prev)
        hook.result.current.setItemsWithHistory((prev) => [...prev, second])
      })
      expect(hook.result.current.items).toEqual([first, second])
      expect(hook.result.current.historyCount).toBe(2)
      expect(hook.result.current.historyRevision).toBe(2)
      expect(hook.result.current.getUndoRedoItemLists()).toEqual([[], [first]])
      expect(hook.result.current.historySteps.map((step) => step.kind)).toEqual([
        'open',
        'add-text',
        'add-text'
      ])
    })

    it('a jump captured before a queued undo is read against the state the undo reached', () => {
      const hook = tracked(strict)
      act(() => {
        hook.result.current.setItemsWithHistory([text('first')])
      })
      act(() => {
        hook.result.current.setSelectedIds(new Set(['keep']))
      })
      const saved = hook.result.current.jumpToHistoryStep
      // After the undo, row 0 is the current row: the jump is a no-op, not a second undo.
      act(() => {
        hook.result.current.handleUndo()
        saved(0)
      })
      expect(hook.result.current.items).toEqual([])
      expect(hook.result.current.historyCount).toBe(0)
      expect(hook.result.current.historyRevision).toBe(2) // the rejected jump adds no data revision
      expect(hook.result.current.selectedIds.size).toBe(0)
      act(() => {
        hook.result.current.handleRedo()
      })
      expect(hook.result.current.items).toEqual([text('first')])
      expect(hook.result.current.historyRevision).toBe(3)
    })

    it('a jump captured on an empty history applies to the row a queued edit created', () => {
      const hook = tracked(strict),
        saved = hook.result.current.jumpToHistoryStep
      act(() => {
        hook.result.current.setItemsWithHistory([text('first')])
        saved(0)
      })
      expect(hook.result.current.items).toEqual([])
      expect(hook.result.current.historyCount).toBe(0)
      expect(hook.result.current.historyRevision).toBe(2)
      expect(hook.result.current.historySteps.map((step) => step.state)).toEqual([
        'current',
        'future'
      ])
      act(() => {
        hook.result.current.handleRedo()
      })
      expect(hook.result.current.items).toEqual([text('first')])
    })

    it('an out-of-range jump preserves data, steps and redo', () => {
      const hook = tracked(strict),
        { second } = seedRedo(hook)
      const before = observed(hook.result.current)
      act(() => {
        hook.result.current.jumpToHistoryStep(999)
      })
      unchangedData(hook.result.current, before)
      proveRedo(hook, second, before.revision)
    })

    it('identity edit after a jump preserves the redo branch', () => {
      const hook = tracked(strict),
        first = text('a', 'first'),
        second = text('a', 'second')
      act(() => {
        hook.result.current.setItemsWithHistory([first])
        hook.result.current.setItemsWithHistory([second])
      })
      act(() => {
        hook.result.current.jumpToHistoryStep(1)
      })
      expect(hook.result.current.items).toEqual([first])
      const before = observed(hook.result.current)
      act(() => {
        hook.result.current.setItemsWithHistory((prev) => prev)
      })
      unchanged(hook.result.current, before)
      act(() => {
        hook.result.current.handleRedo()
      })
      expect(hook.result.current.items).toEqual([second])
      expect(hook.result.current.historyRevision).toBe(before.revision + 1)
    })

    it('identity edit at capacity never evicts snapshots or consumes a revision', () => {
      const hook = tracked(strict)
      act(() => {
        for (let i = 0; i < canvasHistory.CANVAS_HISTORY_LIMIT + 3; i++) {
          hook.result.current.setItemsWithHistory([text('a', `version-${i}`)])
        }
      })
      const before = observed(hook.result.current)
      expect(before.count).toBe(canvasHistory.CANVAS_HISTORY_LIMIT)
      act(() => {
        for (let i = 0; i < 3; i++) hook.result.current.setItemsWithHistory((prev) => prev)
      })
      unchanged(hook.result.current, before)
    })

    it('fresh equal edit at capacity still advances history and evicts only the oldest snapshot', () => {
      const hook = tracked(strict)
      act(() => {
        for (let i = 0; i < canvasHistory.CANVAS_HISTORY_LIMIT + 3; i++) {
          hook.result.current.setItemsWithHistory([text('a', `version-${i}`)])
        }
      })
      const before = observed(hook.result.current)
      act(() => {
        hook.result.current.setItemsWithHistory((prev) => [...prev])
      })
      expect(hook.result.current.historyCount).toBe(canvasHistory.CANVAS_HISTORY_LIMIT)
      expect(hook.result.current.historyRevision).toBe(before.revision + 1)
      expect(hook.result.current.getUndoRedoItemLists()).toEqual([
        ...before.lists.slice(1),
        before.items
      ])
      expect(hook.result.current.historySteps).toHaveLength(canvasHistory.CANVAS_HISTORY_LIMIT + 1)
      expect(hook.result.current.historySteps[0].kind).toBe('earlier')
      expect(hook.result.current.items).not.toBe(before.items)
      expect(hook.result.current.items).toEqual(before.items)
    })

    it('a deferred guarded updater reads current input and preserves the complete rejected state', () => {
      const hook = tracked(strict),
        { second } = seedRedo(hook)
      let retired = false
      const updater = (prev: CanvasItem[]) => (retired ? prev : [...prev, text('late')])
      const before = observed(hook.result.current)
      act(() => {
        hook.result.current.setItemsWithHistory(updater)
        hook.result.current.setItemsWithHistory(updater)
        retired = true // retire after enqueue, before React evaluates the queued reducer actions
      })
      unchanged(hook.result.current, before)
      proveRedo(hook, second, before.revision)
    })

    it('real missing-target layer drag is a history no-op while existing-target zero-distance drag remains an edit', () => {
      const hook = renderHook(
        () => {
          const state = useProjectCanvasPageRuntimeState()
          const layer = useCanvasLayerRuntime({
            canvasContainerRef: { current: null },
            lastViewportPointRef: { current: null },
            selectedIds: state.selectedIds,
            setItems: state.setItems,
            setItemsWithHistory: state.setItemsWithHistory,
            setSelectedIds: state.setSelectedIds,
            tryHandleCanvasExternalDropRef: { current: () => false }
          })
          return { ...state, layer }
        },
        { reactStrictMode: strict }
      )
      act(() => {
        hook.result.current.setItemsWithHistory([text('a')])
      })
      const before = observed(hook.result.current)
      act(() => {
        hook.result.current.layer.handleDragEnd('missing', 0, 0)
      })
      unchanged(hook.result.current, before)
      act(() => {
        hook.result.current.layer.handleDragEnd('a', 0, 0)
      })
      expect(hook.result.current.items).not.toBe(before.items)
      expect(hook.result.current.items).toEqual(before.items)
      expect(hook.result.current.historyRevision).toBe(before.revision + 1)
      act(() => {
        hook.result.current.layer.handleDragEnd('a', 30, 0)
      })
      expect(hook.result.current.historySteps.at(-1)?.kind).toBe('move')
    })
  })
}
