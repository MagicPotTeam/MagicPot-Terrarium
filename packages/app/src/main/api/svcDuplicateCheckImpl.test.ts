import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DUPLICATE_CHECK_RUN_ERROR_MESSAGES,
  type DuplicateCheckRunEvent,
  type DuplicateCheckRunReq,
  type DuplicateCheckRunResult
} from '@shared/api/svcDuplicateCheck'

const tempRoot = vi.hoisted(() => ({ current: '' }))

vi.mock('../config/buildEnv', () => ({
  getBuildEnv: vi.fn()
}))
vi.mock('../config/config', () => ({
  getConfig: vi.fn()
}))
vi.mock('../duplicateCheck/tempArtifacts', () => ({
  resolveDuplicateCheckTempRoot: () => tempRoot.current
}))
// Image decoding needs Electron's nativeImage; here every payload is treated as undecodable.
vi.mock('../duplicateCheck/imageFeatures', () => ({
  computeSha256: (buffer: Buffer) => `sha-${buffer.length}`,
  hammingDistanceFromHex: () => 0,
  computeBasicImageHashes: () => {
    throw new Error('Unsupported or invalid image payload')
  }
}))

import { getBuildEnv } from '../config/buildEnv'
import { getConfig } from '../config/config'
import {
  DUPLICATE_CHECK_STATUS_MESSAGES,
  DuplicateCheckSvcImpl,
  buildDuplicateCheckStatusEvent,
  describePrepareImageError,
  runDuplicateCheckWorkerProcess
} from './svcDuplicateCheckImpl'

/** Mirrors englishMojibakePattern in scripts/check-i18n.mjs. */
// Written with escapes so this file itself passes the text-encoding check.
const englishMojibakePattern = /\uFFFD|\u00C3|\u00C2|\u00E2\u20AC|\u9225/
const printableAscii = /^[\x20-\x7e]+$/

const runNodeWorker = (
  source: string,
  options: Partial<Parameters<typeof runDuplicateCheckWorkerProcess>[2]> = {}
): Promise<void> =>
  runDuplicateCheckWorkerProcess(process.execPath, ['-e', source], {
    cwd: process.cwd(),
    env: process.env,
    deadlineMs: 2_000,
    terminationGraceMs: 100,
    forceKillWaitMs: 1_000,
    ...options
  })

describe('duplicate-check worker lifecycle', () => {
  it('runs a lightweight worker to completion and clears the active handle', async () => {
    const activeStates: boolean[] = []

    await expect(
      runNodeWorker('process.exit(0)', {
        setActiveWorker: (worker) => activeStates.push(worker !== null)
      })
    ).resolves.toBeUndefined()

    expect(activeStates).toEqual([true, false])
  })

  it('bounds captured stderr while retaining the useful tail', async () => {
    await expect(
      runNodeWorker("process.stderr.write('x'.repeat(4096) + 'useful-tail'); process.exit(7)", {
        maxStderrBytes: 64
      })
    ).rejects.toThrow(/stderr truncated to last 64 bytes[\s\S]*useful-tail/)
  })

  it('rejects at the deadline after terminating and waiting for the worker', async () => {
    const startedAt = Date.now()

    await expect(
      runNodeWorker('setInterval(() => {}, 1000)', {
        deadlineMs: 50,
        terminationGraceMs: 50,
        forceKillWaitMs: 1_000
      })
    ).rejects.toThrow('Visual model worker exceeded its 50 ms deadline')

    expect(Date.now() - startedAt).toBeLessThan(2_000)
  })

  it('supports explicit graceful termination through the active handle', async () => {
    await expect(
      runNodeWorker('setInterval(() => {}, 1000)', {
        deadlineMs: 2_000,
        setActiveWorker: (worker) => {
          if (worker) {
            setTimeout(() => void worker.terminate(new Error('test cancellation')), 25)
          }
        }
      })
    ).rejects.toThrow('test cancellation')
  })
})

describe('duplicate-check status messages', () => {
  it('keeps every phase text readable English, with one hash-phase text', () => {
    for (const message of Object.values(DUPLICATE_CHECK_STATUS_MESSAGES)) {
      expect(message).not.toMatch(englishMojibakePattern)
      expect(message).toMatch(printableAscii)
    }
    expect(DUPLICATE_CHECK_STATUS_MESSAGES.hash).toBe('Computing hash features...')
  })

  it('builds status events from the shared texts', () => {
    expect(buildDuplicateCheckStatusEvent('hash', { current: 1, total: 4, percent: 0.25 })).toEqual(
      {
        type: 'status',
        phase: 'hash',
        message: DUPLICATE_CHECK_STATUS_MESSAGES.hash,
        current: 1,
        total: 4,
        percent: 0.25
      }
    )
    expect(buildDuplicateCheckStatusEvent('visual', { modelId: 'm1', modelName: 'CLIP' })).toEqual({
      type: 'status',
      phase: 'visual',
      message: 'Running visual model: CLIP',
      modelId: 'm1'
    })
    expect(buildDuplicateCheckStatusEvent('prepare')).toEqual({
      type: 'status',
      phase: 'prepare',
      message: DUPLICATE_CHECK_STATUS_MESSAGES.prepare
    })
  })
})

describe('describePrepareImageError', () => {
  const image = { id: 'folder:C:/a/b.svg', name: 'b.svg' }

  it('codes known failures with an English message that keeps the raw phrase', () => {
    const cases = [
      ['Image source is unavailable: b.svg', 'image_unavailable', 'Image source is unavailable'],
      [
        'Unsupported or invalid image payload',
        'image_invalid',
        'Unsupported or invalid image payload'
      ],
      [
        'SVG external references are unsupported for duplicate check',
        'svg_external_reference',
        'SVG external references are unsupported'
      ],
      [
        'SVG script content is unsupported for duplicate check',
        'svg_script',
        'SVG script content is unsupported'
      ],
      [
        'SVG rasterization failed: SVG dimensions are unavailable',
        'svg_rasterization_failed',
        'SVG rasterization failed'
      ],
      [
        'Image dimensions are unavailable',
        'image_dimensions_unavailable',
        'Image dimensions are unavailable'
      ]
    ] as const

    for (const [raw, reasonCode, phrase] of cases) {
      const failure = describePrepareImageError(image, new Error(raw))
      expect(failure).toEqual({ reasonCode, reason: `${phrase}: b.svg` })
      // Describing the described message again changes nothing.
      expect(describePrepareImageError(image, new Error(failure.reason))).toEqual(failure)
    }
  })

  it('wraps other failures in English and falls back to the path or id for the name', () => {
    expect(describePrepareImageError(image, new Error('EACCES: permission denied'))).toEqual({
      reasonCode: 'unknown',
      reason: 'Failed to process image "b.svg": EACCES: permission denied'
    })
    expect(describePrepareImageError({ id: 'id-1', name: '' }, '')).toEqual({
      reasonCode: 'unknown',
      reason: 'Failed to process image "id-1": Unknown error'
    })
  })
})

describe('runDuplicateCheck progress and errors', () => {
  const buildRequest = (overrides: Partial<DuplicateCheckRunReq>): DuplicateCheckRunReq => ({
    taskId: 'task-1',
    scope: { type: 'canvas', canvasId: 'c1', canvasName: 'Canvas', images: [] },
    queries: [],
    methods: ['hash'],
    preset: 'balanced',
    hashDistance: 8,
    uncertainHashDistance: 12,
    visualSimilarity: 0.9,
    uncertainVisualSimilarity: 0.85,
    robustnessSimilarity: 0.9,
    excludeSelf: false,
    enableCache: false,
    useGpu: false,
    fallbackToCpu: true,
    batchSize: 1,
    maxConcurrency: 1,
    visualModels: [],
    ...overrides
  })

  const run = async (req: DuplicateCheckRunReq): Promise<DuplicateCheckRunEvent[]> => {
    const events: DuplicateCheckRunEvent[] = []
    await new DuplicateCheckSvcImpl().runDuplicateCheck(req, {
      onData: (event) => events.push(event)
    })
    return events
  }

  beforeEach(async () => {
    // The node test setup backs fs with memfs, so these folders are virtual.
    const base = path.join(os.tmpdir(), 'magicpot-dup-check-test')
    await fs.mkdir(base, { recursive: true })
    tempRoot.current = await fs.mkdtemp(path.join(base, 'run-'))
    vi.mocked(getBuildEnv).mockReturnValue({
      pathMap: { data: tempRoot.current, resources: tempRoot.current }
    } as unknown as ReturnType<typeof getBuildEnv>)
    vi.mocked(getConfig).mockReturnValue({ plugin_config: {} } as unknown as ReturnType<
      typeof getConfig
    >)
  })

  afterEach(async () => {
    await fs.rm(tempRoot.current, { recursive: true, force: true })
  })

  it('reports folder-scan hash progress in readable English and codes the skipped image', async () => {
    const folderPath = path.join(tempRoot.current, 'scope')
    await fs.mkdir(folderPath)
    await fs.writeFile(path.join(folderPath, 'broken.png'), 'not an image')

    const events = await run(
      buildRequest({
        scope: { type: 'folder', folderPath, recursive: false, imageExtensions: [] }
      })
    )

    const statusEvents = events.filter((event) => event.type === 'status')
    expect(statusEvents.map((event) => event.phase)).toEqual(['prepare', 'scan', 'hash', 'done'])
    // The scope-image hash progress once carried mojibake for the whole folder scan.
    expect(statusEvents.find((event) => event.phase === 'hash')).toMatchObject({
      message: 'Computing hash features...',
      current: 1,
      total: 1
    })
    for (const event of statusEvents) {
      expect(event.message).not.toMatch(englishMojibakePattern)
      expect(event.message).toMatch(printableAscii)
    }

    const complete = events.find((event) => event.type === 'complete')
    const result = (complete as { result: DuplicateCheckRunResult } | undefined)?.result
    expect(result?.skippedScopeImages).toEqual([
      {
        image: expect.objectContaining({ name: 'broken.png' }),
        reason: 'Unsupported or invalid image payload: broken.png',
        reasonCode: 'image_invalid'
      }
    ])
    expect(result?.warnings).toEqual([
      'Skipped scope image: Unsupported or invalid image payload: broken.png'
    ])
  })

  it('rejects an unreadable query image with a stable English message', async () => {
    await expect(run(buildRequest({ queries: [{ id: 'q1', name: 'query.png' }] }))).rejects.toThrow(
      /^Image source is unavailable: query\.png$/
    )
  })

  it('throws stable English errors for an invalid request', async () => {
    await expect(run(buildRequest({ methods: [] }))).rejects.toThrow(
      DUPLICATE_CHECK_RUN_ERROR_MESSAGES.noMethod
    )
    await expect(run(buildRequest({ methods: ['hash', 'visual'] }))).rejects.toThrow(
      DUPLICATE_CHECK_RUN_ERROR_MESSAGES.noVisualModel
    )
  })
})
