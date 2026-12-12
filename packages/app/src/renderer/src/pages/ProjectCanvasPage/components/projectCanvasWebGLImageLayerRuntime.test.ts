import { describe, expect, it, vi } from 'vitest'

import { createProjectCanvasWebGLSpatialTileStateMachine } from './projectCanvasWebGLImageLayerRuntime'

import {
  areProjectCanvasWebGLItemReconcileSnapshotsEqual,
  buildProjectCanvasWebGLItemReconcileSnapshot,
  buildProjectCanvasWebGLItemIndexes,
  createProjectCanvasWebGLItemIndexesCache,
  createProjectCanvasWebGLReconcileSnapshotBuilder,
  createProjectCanvasWebGLResidentTextureByteTracker,
  insertProjectCanvasWebGLPriorityQueueEntry,
  refreshProjectCanvasWebGLPriorityQueuePriorities,
  reprioritizeProjectCanvasWebGLPriorityQueueEntry,
  type ProjectCanvasWebGLPriorityQueueEntry
} from './projectCanvasWebGLImageLayerRuntime'

const queueIds = (queue: readonly ProjectCanvasWebGLPriorityQueueEntry[]) =>
  queue.map((entry) => entry.itemId)

describe('projectCanvasWebGLImageLayerRuntime', () => {
  it('builds item indexes in one pass and reuses cached indexes by array identity', () => {
    const firstItems = [
      { id: 'a', value: 1 },
      { id: 'b', value: 2 }
    ]
    const secondItems = [{ id: 'a', value: 3 }]
    const firstIndexes = buildProjectCanvasWebGLItemIndexes(firstItems)
    expect(firstIndexes.itemById.get('b')?.value).toBe(2)
    expect(firstIndexes.itemIds).toEqual(new Set(['a', 'b']))

    const getIndexes = createProjectCanvasWebGLItemIndexesCache<(typeof firstItems)[number]>()
    expect(getIndexes(firstItems)).toBe(getIndexes(firstItems))
    expect(getIndexes(firstItems).itemById.get('a')?.value).toBe(1)
    expect(getIndexes(secondItems)).not.toBe(firstIndexes)
    expect(getIndexes(secondItems).itemById.get('a')?.value).toBe(3)
  })

  it('keeps priority queues in descending priority order as entries are inserted', () => {
    const queue: ProjectCanvasWebGLPriorityQueueEntry[] = []

    insertProjectCanvasWebGLPriorityQueueEntry(queue, {
      itemId: 'low',
      src: 'low.png',
      priority: 1
    })
    insertProjectCanvasWebGLPriorityQueueEntry(queue, {
      itemId: 'high',
      src: 'high.png',
      priority: 10
    })
    insertProjectCanvasWebGLPriorityQueueEntry(queue, {
      itemId: 'mid',
      src: 'mid.png',
      priority: 5
    })
    insertProjectCanvasWebGLPriorityQueueEntry(queue, {
      itemId: 'same-priority-tail',
      src: 'same-priority-tail.png',
      priority: 5
    })

    expect(queueIds(queue)).toEqual(['high', 'mid', 'same-priority-tail', 'low'])
  })

  it('raises queued entry priority without resorting the full queue on every pump', () => {
    const queue: ProjectCanvasWebGLPriorityQueueEntry[] = [
      { itemId: 'first', src: 'first.png', priority: 9 },
      { itemId: 'target', src: 'target.png', priority: 2 },
      { itemId: 'tail', src: 'tail.png', priority: 1 }
    ]

    expect(
      reprioritizeProjectCanvasWebGLPriorityQueueEntry(queue, 'target', 'target.png', 12)
    ).toBe(true)
    expect(queueIds(queue)).toEqual(['target', 'first', 'tail'])
    expect(queue[0].priority).toBe(12)

    expect(reprioritizeProjectCanvasWebGLPriorityQueueEntry(queue, 'tail', 'tail.png', 0)).toBe(
      true
    )
    expect(queueIds(queue)).toEqual(['target', 'first', 'tail'])
    expect(queue[2].priority).toBe(1)

    expect(
      reprioritizeProjectCanvasWebGLPriorityQueueEntry(queue, 'missing', 'missing.png', 99)
    ).toBe(false)
  })

  it('refreshes dynamic source-upgrade priorities with stable tie ordering', () => {
    const queue: ProjectCanvasWebGLPriorityQueueEntry[] = [
      { itemId: 'a', src: 'a.png', priority: 1 },
      { itemId: 'b', src: 'b.png', priority: 2 },
      { itemId: 'c', src: 'c.png', priority: 3 },
      { itemId: 'd', src: 'd.png', priority: 4 }
    ]

    refreshProjectCanvasWebGLPriorityQueuePriorities(queue, (entry) => {
      if (entry.itemId === 'a') return 5
      if (entry.itemId === 'b') return 5
      if (entry.itemId === 'c') return -1
      return undefined
    })

    expect(queue).toEqual([
      { itemId: 'a', src: 'a.png', priority: 5 },
      { itemId: 'b', src: 'b.png', priority: 5 },
      { itemId: 'd', src: 'd.png', priority: 4 },
      { itemId: 'c', src: 'c.png', priority: -1 }
    ])
  })

  it('tracks resident texture bytes incrementally across set, replace, delete, and reset', () => {
    const tracker = createProjectCanvasWebGLResidentTextureByteTracker([
      ['existing-a', { textureByteSize: 128 }],
      ['ignored-zero', { textureByteSize: 0 }],
      ['ignored-negative', { textureByteSize: -32 }]
    ])

    expect(tracker.getTotal()).toBe(128)

    expect(tracker.set('existing-a', 512)).toBe(512)
    expect(tracker.set('existing-b', 256)).toBe(768)
    expect(tracker.set('ignored-nan', Number.NaN)).toBe(768)
    expect(tracker.delete('existing-a')).toBe(256)
    expect(tracker.delete('missing')).toBe(256)

    expect(
      tracker.reset([
        ['reset-a', { textureByteSize: 64 }],
        ['reset-b', { textureByteSize: 96 }]
      ])
    ).toBe(160)

    tracker.clear()
    expect(tracker.getTotal()).toBe(0)
  })

  it('builds stable per-item reconcile snapshots and detects render-affecting changes', () => {
    const sourceIdentity = {
      kind: 'local-file',
      canonicalPath: 'C:/images/source.png',
      sizeBytes: 4096,
      lastModifiedMs: 123456,
      cacheKey: 'source-cache-key'
    }
    const thumbnailSet = {
      version: 1,
      cacheKey: 'thumbnail-cache-key',
      updatedAt: '2026-06-01T00:00:00.000Z',
      sourceIdentity,
      levels: [
        {
          maxSide: 128,
          src: 'local-media:///thumb/128.webp',
          width: 128,
          height: 64,
          sizeBytes: 512
        }
      ]
    }
    const baseItem = {
      id: 'image-1',
      src: 'file:///image-1.png',
      x: 10,
      y: 20,
      width: 200,
      height: 100,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
      zIndex: 2,
      crop: { x: 4, y: 8, width: 64, height: 32 },
      imageIdentityKey: 'preview-image',
      image: { naturalWidth: 256, naturalHeight: 128 },
      sourceWidth: 1024,
      sourceHeight: 512,
      sourceIdentity,
      thumbnailSet,
      extraKeys: ['cache-src', 1024, false]
    }
    const baseOptions = {
      selected: false,
      stageScale: 1,
      deviceScale: 2,
      sourceUpgradeBlocked: false,
      performanceThrottled: false,
      viewportInteracting: false
    }

    const snapshot = buildProjectCanvasWebGLItemReconcileSnapshot(baseItem, baseOptions)

    expect(
      areProjectCanvasWebGLItemReconcileSnapshotsEqual(
        snapshot,
        buildProjectCanvasWebGLItemReconcileSnapshot({ ...baseItem }, { ...baseOptions })
      )
    ).toBe(true)
    expect(
      areProjectCanvasWebGLItemReconcileSnapshotsEqual(
        snapshot,
        buildProjectCanvasWebGLItemReconcileSnapshot({ ...baseItem, x: 11 }, baseOptions)
      )
    ).toBe(false)
    expect(
      areProjectCanvasWebGLItemReconcileSnapshotsEqual(
        snapshot,
        buildProjectCanvasWebGLItemReconcileSnapshot(
          { ...baseItem, imageIdentityKey: 'source-image' },
          baseOptions
        )
      )
    ).toBe(false)
    expect(
      areProjectCanvasWebGLItemReconcileSnapshotsEqual(
        snapshot,
        buildProjectCanvasWebGLItemReconcileSnapshot(
          {
            ...baseItem,
            thumbnailSet: {
              ...thumbnailSet,
              updatedAt: '2026-06-02T00:00:00.000Z'
            }
          },
          baseOptions
        )
      )
    ).toBe(false)
    expect(
      areProjectCanvasWebGLItemReconcileSnapshotsEqual(
        snapshot,
        buildProjectCanvasWebGLItemReconcileSnapshot(baseItem, {
          ...baseOptions,
          selected: true
        })
      )
    ).toBe(false)
    expect(areProjectCanvasWebGLItemReconcileSnapshotsEqual(undefined, snapshot)).toBe(false)
  })
})

describe('reconcile pass metadata reuse', () => {
  const item = () => ({
    id: 'pass-image',
    src: 'local-media:///image.png',
    x: 0,
    y: 0,
    width: 100,
    height: 50,
    scaleX: 1,
    scaleY: 1,
    rotation: 0,
    zIndex: 1,
    image: { width: 100, height: 50 },
    sourceIdentity: { kind: 'local-file', cacheKey: 'source-v1', sizeBytes: 1024 },
    thumbnailSet: {
      cacheKey: 'thumb-v1',
      updatedAt: 'first',
      levels: [{ maxSide: 128, src: 'local-media:///thumb.png', width: 100, height: 50 }]
    },
    extraKeys: ['pending']
  })

  it('matches fresh snapshots while decoded size, transforms, cache state and options change', () => {
    const source = item()
    const build = createProjectCanvasWebGLReconcileSnapshotBuilder()
    const first = build(source)
    expect(first).toEqual(buildProjectCanvasWebGLItemReconcileSnapshot(source))
    source.image.width = 200
    source.x = 37
    source.extraKeys[0] = 'loaded'
    const options = { selected: true, stageScale: 0.5, viewportInteracting: true }
    const next = build(source, options)
    expect(next).toEqual(buildProjectCanvasWebGLItemReconcileSnapshot(source, options))
    expect(next).not.toEqual(first)
  })

  it('rereads in-place metadata edits in the next pass and handles replacements in the current pass', () => {
    const source = item()
    const first = createProjectCanvasWebGLReconcileSnapshotBuilder()(source)
    source.sourceIdentity.cacheKey = 'source-v2'
    source.thumbnailSet.levels[0].src = 'local-media:///thumb-v2.png'
    const buildNextPass = createProjectCanvasWebGLReconcileSnapshotBuilder()
    const next = buildNextPass(source)
    expect(next).toEqual(buildProjectCanvasWebGLItemReconcileSnapshot(source))
    expect(next).not.toEqual(first)
    source.thumbnailSet = { ...source.thumbnailSet, updatedAt: 'second' }
    source.sourceIdentity = { ...source.sourceIdentity, sizeBytes: 2048 }
    expect(buildNextPass(source)).toEqual(buildProjectCanvasWebGLItemReconcileSnapshot(source))
  })
})

describe('spatial tile presentation/resource state machine', () => {
  it('reuses the committed asset across presentation changes and atomically commits visible readiness', () => {
    const disposed: string[] = []
    const machine = createProjectCanvasWebGLSpatialTileStateMachine({
      initialResourceKey: { source: 'a', level: 0, config: 'x' },
      initialAsset: 'old',
      dispose: (asset, reason) => disposed.push(`${asset}:${reason}`)
    })
    machine.beginResource({ source: 'a', level: 0, config: 'x' })
    const { token, reusedAsset } = machine.beginPresentation(
      { crop: 'a', transform: 'a', viewport: 'a' },
      { requiredVisibleKeys: ['tile'] }
    )
    expect(reusedAsset).toBe('old')
    expect(machine.commitVisibleReady(token)).toBe(false)
    expect(machine.setCandidateAsset(token, 'new')).toBe(true)
    expect(machine.markTileReady(token, 'overscan')).toBe(true)
    expect(machine.commitVisibleReady(token)).toBe(false)
    expect(machine.markTileReady(token, 'tile')).toBe(true)
    expect(machine.commitVisibleReady(token)).toBe(true)
    expect(machine.getState().asset).toBe('new')
    expect(disposed).toEqual(['old:replaced'])
  })

  it('rejects an initial asset without a resource key', () => {
    expect(() =>
      createProjectCanvasWebGLSpatialTileStateMachine({
        initialAsset: 'orphan'
      })
    ).toThrow('requires an initial resource key')
  })

  it('reuses the committed asset when presentation begins again under the same resource key', () => {
    const dispose = vi.fn()
    const machine = createProjectCanvasWebGLSpatialTileStateMachine({ dispose })
    machine.beginResource({ source: 'source', level: 1, config: 'config' })
    const first = machine.beginPresentation({ crop: 'a', transform: 'a', viewport: 'a' })
    machine.setCandidateAsset(first.token, 'asset')
    machine.commitVisibleReady(first.token)

    const second = machine.beginPresentation({ crop: 'b', transform: 'a', viewport: 'a' })
    expect(second.reusedAsset).toBe('asset')
    expect(second.token.resourceGeneration).toBe(first.token.resourceGeneration)
    expect(second.token.presentationGeneration).toBeGreaterThan(first.token.presentationGeneration)
    expect(machine.getState().asset).toBe('asset')
    expect(dispose).not.toHaveBeenCalled()
  })
  it('cancels presentation candidates and stale-disposes resource changes', () => {
    const disposed: string[] = []
    const machine = createProjectCanvasWebGLSpatialTileStateMachine({
      dispose: (asset, reason) => disposed.push(`${asset}:${reason}`)
    })
    machine.beginResource({ source: 'a', level: 0, config: 'x' })
    const { token } = machine.beginPresentation({ crop: 'a', transform: 'a', viewport: 'a' })
    machine.setCandidateAsset(token, 'candidate')
    machine.leavePolicy(token)
    expect(disposed).toEqual(['candidate:cancelled'])
    const next = machine.beginPresentation({ crop: 'b', transform: 'a', viewport: 'a' })
    machine.setCandidateAsset(next.token, 'committed')
    machine.commitVisibleReady(next.token)
    machine.leavePolicy(next.token)
    expect(disposed).toContain('committed:cancelled')
    expect(machine.getState()).toMatchObject({ mode: 'fallback', asset: null })

    const stale = machine.beginPresentation({ crop: 'c', transform: 'a', viewport: 'a' })
    machine.setCandidateAsset(stale.token, 'stale')
    machine.beginResource({ source: 'b', level: 0, config: 'x' })
    expect(disposed).toContain('stale:stale')
    expect(machine.isCurrent(stale.token)).toBe(false)
  })
})
