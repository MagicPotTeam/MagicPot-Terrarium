import type { SetStateAction } from 'react'

import type { CanvasItem } from './types'

/** The first row of the History panel: the board as opened, or what the step limit left of it. */
export type CanvasHistoryBaseKind = 'open' | 'earlier'

/** What one recorded edit did, as the History panel names it. */
export type CanvasHistoryEditKind =
  | 'add-image'
  | 'add-text'
  | 'add-brush'
  | 'add-shape'
  | 'add-arrow'
  | 'add-line'
  | 'add-video'
  | 'add-model3d'
  | 'add-html'
  | 'add-file'
  | 'add'
  | 'delete'
  | 'clear'
  | 'move'
  | 'transform'
  | 'crop'
  | 'order'
  | 'style'
  | 'edit'
  | 'ai'
  | 'agent'
  | 'quick-app'

export type CanvasHistoryStepKind = CanvasHistoryBaseKind | CanvasHistoryEditKind

/**
 * What a caller may say about its own edit. Without it the step is named from
 * the change itself (see deriveCanvasHistoryEditKind). label, when given, is
 * shown instead of the kind's own name.
 */
export type CanvasHistoryStepInput = {
  kind: CanvasHistoryEditKind
  label?: string
}

/** One recorded edit: its kind, its optional name and when it was made (ms since epoch). */
export type CanvasHistoryStepMeta = CanvasHistoryStepInput & { at: number }

export type CanvasSetItemsWithHistory = (
  updater: SetStateAction<CanvasItem[]>,
  meta?: CanvasHistoryStepInput
) => void

/**
 * One row of the History panel. Row 0 is the oldest state still held; row i
 * (i >= 1) is the state the i-th held edit produced. The current row is the
 * state on the canvas, rows after it are undone states that redo or a jump can
 * bring back.
 */
export type CanvasHistoryStep = {
  index: number
  kind: CanvasHistoryStepKind
  label?: string
  at?: number
  state: 'past' | 'current' | 'future'
}

/**
 * Rows for the History panel. historyMeta[i] names the edit that leads from
 * undo snapshot i to the next state; futureMeta[j] names the edit that leads to
 * redo snapshot j. Together they name every row after row 0, in order.
 */
export function buildCanvasHistorySteps(
  historyMeta: readonly CanvasHistoryStepMeta[],
  futureMeta: readonly CanvasHistoryStepMeta[],
  truncated: boolean
): CanvasHistoryStep[] {
  const current = historyMeta.length
  const steps: CanvasHistoryStep[] = [
    { index: 0, kind: truncated ? 'earlier' : 'open', state: current === 0 ? 'current' : 'past' }
  ]
  const edits = [...historyMeta, ...futureMeta]
  for (let offset = 0; offset < edits.length; offset += 1) {
    const meta = edits[offset]
    const index = offset + 1
    steps.push({
      index,
      kind: meta.kind,
      ...(meta.label ? { label: meta.label } : {}),
      at: meta.at,
      state: index < current ? 'past' : index === current ? 'current' : 'future'
    })
  }
  return steps
}

function getAddedItemKind(item: CanvasItem): CanvasHistoryEditKind {
  switch (item.type) {
    case 'image':
      return 'add-image'
    case 'text':
      return 'add-text'
    case 'video':
      return 'add-video'
    case 'model3d':
      return 'add-model3d'
    case 'html':
      return 'add-html'
    case 'file':
      return 'add-file'
    case 'annotation':
      if (item.shape === 'text-anno') return 'add-text'
      if (item.shape === 'freedraw') return 'add-brush'
      if (item.shape === 'arrow') return 'add-arrow'
      if (item.shape === 'line') return 'add-line'
      return 'add-shape'
    default:
      return 'add'
  }
}

type ChangeCategory = 'move' | 'transform' | 'crop' | 'order' | 'style' | 'edit'

const TRANSFORM_KEYS = new Set([
  'width',
  'height',
  'rotation',
  'scaleX',
  'scaleY',
  'endX',
  'endY',
  'points'
])
const STYLE_KEYS = new Set([
  'stroke',
  'strokeWidth',
  'fill',
  'fillOpacity',
  'fontWeight',
  'fontFamily'
])
// A transform of a text item rescales its font. Alone, a font size change is a style change.
const FOLLOWER_KEYS = new Set(['fontSize'])
// Runtime refs and facts about the bytes (see CanvasItemAttestation), not edits.
const IGNORED_KEYS = new Set(['image', 'sourceFile', 'cropSource'])
const EPSILON = 1e-6

function isShallowEqualValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
    )
  }
  if (
    left &&
    right &&
    typeof left === 'object' &&
    typeof right === 'object' &&
    Object.getPrototypeOf(left) === Object.prototype &&
    Object.getPrototypeOf(right) === Object.prototype
  ) {
    const leftRecord = left as Record<string, unknown>
    const rightRecord = right as Record<string, unknown>
    const leftKeys = Object.keys(leftRecord)
    return (
      leftKeys.length === Object.keys(rightRecord).length &&
      leftKeys.every((key) => Object.is(leftRecord[key], rightRecord[key]))
    )
  }
  return false
}

function isNear(value: number, expected: number) {
  return Math.abs(value - expected) <= EPSILON
}

// A multi-selection drag shifts an arrow's end point and a brush stroke's points with the item.
function isTranslatedWithItem(
  key: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  dx: number,
  dy: number
): boolean {
  const previous = before[key]
  const next = after[key]
  if (key === 'endX' || key === 'endY') {
    return (
      typeof previous === 'number' &&
      typeof next === 'number' &&
      isNear(next - previous, key === 'endX' ? dx : dy)
    )
  }
  if (key === 'points') {
    return (
      Array.isArray(previous) &&
      Array.isArray(next) &&
      previous.length === next.length &&
      next.every(
        (value, index) =>
          typeof value === 'number' &&
          typeof previous[index] === 'number' &&
          isNear(value - previous[index], index % 2 === 0 ? dx : dy)
      )
    )
  }
  return false
}

function collectChangeCategories(
  before: CanvasItem,
  after: CanvasItem,
  categories: Set<ChangeCategory>
): boolean {
  const beforeRecord = before as unknown as Record<string, unknown>
  const afterRecord = after as unknown as Record<string, unknown>
  const dx = (Number(after.x) || 0) - (Number(before.x) || 0)
  const dy = (Number(after.y) || 0) - (Number(before.y) || 0)
  const keys = new Set([...Object.keys(beforeRecord), ...Object.keys(afterRecord)])
  let followerChanged = false
  let anyChanged = false
  for (const key of keys) {
    if (IGNORED_KEYS.has(key)) continue
    if (isShallowEqualValue(beforeRecord[key], afterRecord[key])) continue
    anyChanged = true
    if (key === 'x' || key === 'y') {
      categories.add('move')
    } else if (key === 'crop') {
      categories.add('crop')
    } else if (key === 'zIndex') {
      categories.add('order')
    } else if (TRANSFORM_KEYS.has(key)) {
      categories.add(
        isTranslatedWithItem(key, beforeRecord, afterRecord, dx, dy) ? 'move' : 'transform'
      )
    } else if (STYLE_KEYS.has(key)) {
      categories.add('style')
    } else if (FOLLOWER_KEYS.has(key)) {
      followerChanged = true
    } else {
      categories.add('edit')
    }
  }
  if (followerChanged && categories.size === 0) categories.add('style')
  return anyChanged
}

function resolveChangeKind(categories: Set<ChangeCategory>): CanvasHistoryEditKind {
  if (categories.has('crop')) return 'crop'
  if (categories.has('edit') || categories.size === 0) return 'edit'
  if (categories.size === 1) {
    const [only] = categories
    return only
  }
  // Moving and resizing together is a free transform.
  if ([...categories].every((category) => category === 'move' || category === 'transform')) {
    return 'transform'
  }
  return 'edit'
}

/**
 * Names an edit from what it changed: added items by their type, removed items
 * as a delete (or a clear when nothing is left), and changed items by the
 * properties that changed (position, size and rotation, crop, stacking order,
 * style). Anything else, or a mix, is a generic edit.
 */
export function deriveCanvasHistoryEditKind(
  before: readonly CanvasItem[],
  after: readonly CanvasItem[]
): CanvasHistoryEditKind {
  const beforeById = new Map(before.map((item) => [item.id, item]))
  const afterIds = new Set(after.map((item) => item.id))
  const added = after.filter((item) => !beforeById.has(item.id))
  const removedCount = before.filter((item) => !afterIds.has(item.id)).length

  if (added.length > 0 && removedCount === 0) {
    const kinds = new Set(added.map(getAddedItemKind))
    if (kinds.size === 1) {
      const [only] = kinds
      return only
    }
    return 'add'
  }
  if (removedCount > 0 && added.length === 0) {
    return after.length === 0 ? 'clear' : 'delete'
  }
  if (added.length > 0) return 'edit'

  const categories = new Set<ChangeCategory>()
  let anyChanged = false
  for (const item of after) {
    const previous = beforeById.get(item.id)
    if (!previous || previous === item) continue
    if (collectChangeCategories(previous, item, categories)) anyChanged = true
  }
  if (!anyChanged) {
    // Same items with the same properties: only their order in the list can differ.
    const reordered = after.some((item, index) => before[index]?.id !== item.id)
    return reordered ? 'order' : 'edit'
  }
  return resolveChangeKind(categories)
}
