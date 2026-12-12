import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Real filesystem; the slow source is a wrapper around it.
vi.mock('node:fs', async () => vi.importActual<typeof import('node:fs')>('node:fs'))
vi.mock('node:fs/promises', async () =>
  vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
)
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => os.tmpdir()) },
  ipcMain: { handle: vi.fn() }
}))

import {
  DEFAULT_IMPORT_SOURCE_GUARD,
  IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS,
  IMPORT_SOURCE_MAX_CALLS,
  IMPORT_SOURCE_MAX_CALLS_PER_ROOT,
  IMPORT_SOURCE_WAIT_TIMEOUT_FACTOR,
  createImportSourceGate,
  importManagedMediaFile,
  importSourceRootKey,
  runImportSourceOperation,
  type ImportSourceGuard
} from './managedMediaStore'
import {
  authorizeLocalMediaImportSourcePathAsync,
  clearScopedLocalMediaPathsForTest
} from '../localMediaAccess'
import { grantLocalMediaImportFile, grantLocalMediaImportPath } from '../localMediaFileIntakeIpc'
import { ManagedMediaSvcImpl } from '../api/svcManagedMediaImpl'

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)
/** A call that does not return until the test ends (then it fails, freeing its gate slot). */
const stuck: Array<() => void> = []
const never = <T>(): Promise<T> =>
  new Promise<T>((_resolve, reject) => {
    stuck.push(() => reject(new Error('released by the test')))
  })
const guard = (overrides: Partial<ImportSourceGuard> = {}): ImportSourceGuard => ({
  operationTimeoutMs: 80,
  copyBaseTimeoutMs: 5_000,
  copyMinBytesPerSecond: 1024 * 1024,
  ...overrides
})

/** The outcome of a promise within `ms`: 'resolved', the rejection code, or 'pending'. */
const within = (promise: Promise<unknown>, ms: number) =>
  Promise.race([
    promise.then(
      () => 'resolved',
      (error: unknown) => String((error as { code?: string })?.code ?? error)
    ),
    new Promise((resolve) => setTimeout(() => resolve('pending'), ms))
  ])

type Handle = Awaited<ReturnType<typeof fs.open>>

describe('import source deadlines (a stalled or slow source never blocks main)', () => {
  let root: string
  let media: string
  let source: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-import-guard-')))
    media = path.join(root, 'media')
    source = path.join(root, 'picked.png')
    await fs.mkdir(media, { recursive: true })
    await fs.writeFile(source, PNG)
    clearScopedLocalMediaPathsForTest()
  })

  afterEach(async () => {
    stuck.splice(0).forEach((release) => release())
    await new Promise((resolve) => setImmediate(resolve))
    clearScopedLocalMediaPathsForTest()
    await fs.rm(root, { recursive: true, force: true })
  })

  const stagingIsEmpty = async () =>
    expect(await fs.readdir(path.join(media, '.staging')).catch(() => [])).toEqual([])

  /** fs with the source's calls replaced: everything else is the real filesystem. */
  const slowSource = (
    patch: Partial<{
      lstat: () => Promise<unknown>
      realpath: () => Promise<unknown>
      open: (handle: Handle) => Promise<Handle>
      read: (real: Handle['read'], args: Parameters<Handle['read']>) => Promise<unknown>
      /** Each fstat of the open source: the first (before the copy) is call 0. */
      stat: (real: Handle['stat'], call: number) => Promise<unknown>
      close: (real: Handle['close']) => Promise<void>
    }>
  ) => {
    const closed = vi.fn()
    const wrapped = {
      ...fs,
      lstat: (async (...args: Parameters<typeof fs.lstat>) =>
        String(args[0]) === source && patch.lstat
          ? patch.lstat()
          : fs.lstat(...args)) as typeof fs.lstat,
      realpath: (async (...args: Parameters<typeof fs.realpath>) =>
        String(args[0]) === source && patch.realpath
          ? patch.realpath()
          : fs.realpath(...args)) as typeof fs.realpath,
      open: (async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args)
        if (String(args[0]) !== source) return handle
        let statCalls = 0
        const proxied = new Proxy(handle, {
          get(target, property) {
            if (property === 'read' && patch.read) {
              return (...readArgs: Parameters<Handle['read']>) =>
                patch.read!(target.read.bind(target) as Handle['read'], readArgs)
            }
            if (property === 'stat' && patch.stat) {
              return () => patch.stat!(target.stat.bind(target) as Handle['stat'], statCalls++)
            }
            if (property === 'close') {
              return async () => {
                closed()
                return patch.close
                  ? patch.close(target.close.bind(target) as Handle['close'])
                  : target.close()
              }
            }
            const value = Reflect.get(target, property) as unknown
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
        return patch.open ? patch.open(proxied) : proxied
      }) as typeof fs.open
    } as typeof fs
    return { fs: wrapped, closed }
  }

  const importWith = (fileSystem: typeof fs, sourceGuard?: ImportSourceGuard) =>
    importManagedMediaFile(
      {
        chatMediaRoot: media,
        sourcePath: source,
        mimeType: 'image/png',
        originalFileName: 'picked.png',
        provenance: { source: 'test' },
        ...(sourceGuard ? { sourceGuard } : {})
      },
      { authorizedRoot: media, fs: fileSystem }
    )

  it('aborts a copy whose read never returns and reports a short error', async () => {
    const { fs: stalled, closed } = slowSource({ read: () => never() })
    const startedAt = Date.now()
    const error = await importWith(stalled, guard()).catch((reason: unknown) => reason)
    expect(error).toMatchObject({
      code: 'MANAGED_MEDIA_IMPORT_TIMEOUT',
      message: 'Managed media source did not respond in time'
    })
    expect(String((error as Error).message)).not.toContain(root)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    // The stalled handle is closed in the background, not awaited.
    expect(closed).toHaveBeenCalled()
    await stagingIsEmpty()
  })

  it('rejects at the deadline even when closing the handle waits for the stalled read', async () => {
    // FileHandle.close() waits for the handle's pending calls: awaiting it would hang.
    let stalledRead: Promise<unknown> | undefined
    const { fs: stalled, closed } = slowSource({
      read: () => (stalledRead = never()),
      close: async (real) => {
        await stalledRead?.catch(() => undefined)
        await real()
      }
    })
    const startedAt = Date.now()
    await expect(importWith(stalled, guard())).rejects.toMatchObject({
      code: 'MANAGED_MEDIA_IMPORT_TIMEOUT'
    })
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(closed).toHaveBeenCalled()
    await stagingIsEmpty()
  })

  it.each([
    ['the realpath', { realpath: () => never() }],
    ['the fstat before the copy', { stat: () => never() }],
    [
      'the fstat after the copy',
      { stat: (real: Handle['stat'], call: number) => (call === 0 ? real() : never()) }
    ]
  ] as const)('aborts when %s never returns', async (_name, patch) => {
    const { fs: stalled } = slowSource(patch as Parameters<typeof slowSource>[0])
    const startedAt = Date.now()
    await expect(importWith(stalled, guard())).rejects.toMatchObject({
      code: 'MANAGED_MEDIA_IMPORT_TIMEOUT'
    })
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    await stagingIsEmpty()
  })

  it('aborts when the stat before the open never returns', async () => {
    const { fs: stalled } = slowSource({ lstat: () => never() })
    await expect(importWith(stalled, guard())).rejects.toMatchObject({
      code: 'MANAGED_MEDIA_IMPORT_TIMEOUT'
    })
  })

  it('closes a file handle whose open returns only after the deadline', async () => {
    let lateOpen!: () => void
    const { fs: stalled, closed } = slowSource({
      open: (handle) =>
        new Promise<Handle>((resolve) => {
          lateOpen = () => resolve(handle)
        })
    })
    await expect(importWith(stalled, guard())).rejects.toMatchObject({
      code: 'MANAGED_MEDIA_IMPORT_TIMEOUT'
    })
    expect(closed).not.toHaveBeenCalled()
    lateOpen()
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce())
  })

  it('stops a copy that trickles slower than the whole-copy deadline allows', async () => {
    // Each read answers in time, but the whole copy is too slow.
    const big = Buffer.concat([PNG, Buffer.alloc(256 * 1024)])
    await fs.writeFile(source, big)
    const { fs: slow } = slowSource({
      read: async (real, args) => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        return real(...args)
      }
    })
    await expect(
      importWith(slow, guard({ copyBaseTimeoutMs: 60, copyMinBytesPerSecond: 1024 * 1024 * 1024 }))
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    await stagingIsEmpty()
  })

  it('imports a slow source that keeps answering within its deadlines', async () => {
    const { fs: slow } = slowSource({
      read: async (real, args) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        return real(...args)
      }
    })
    await expect(importWith(slow, guard())).resolves.toMatchObject({
      reference: { kind: 'managed', sizeBytes: PNG.length }
    })
  })

  it('has no deadline for main-owned callers that pass no guard', async () => {
    let finishRead: (() => void) | undefined
    const { fs: slow } = slowSource({
      // The first read waits longer than any guard deadline used here; later reads run.
      read: (real, args) =>
        finishRead
          ? real(...args)
          : new Promise((resolve, reject) => {
              finishRead = () => void real(...args).then(resolve, reject)
            })
    })
    const pending = importWith(slow)
    await new Promise((resolve) => setTimeout(resolve, 150))
    finishRead!()
    await expect(pending).resolves.toMatchObject({ reference: { kind: 'managed' } })
  })

  it('runs two calls per root and three in all, starting a queued call when a slot frees', async () => {
    expect(IMPORT_SOURCE_MAX_CALLS_PER_ROOT).toBe(2)
    expect(IMPORT_SOURCE_MAX_CALLS).toBe(3)
    const gate = createImportSourceGate()
    const later = (ms: number, value: string) => () =>
      new Promise<string>((resolve) => setTimeout(() => resolve(value), ms))
    const third = vi.fn(later(10, 'third'))
    // Two calls of 60 ms hold root /a; the third (10 ms) waits, and its 30 ms deadline starts
    // only when it gets its slot: waiting behind the others is never charged to it.
    const calls = [
      runImportSourceOperation(later(60, 'first'), { key: '/a', timeoutMs: 1_000, gate }),
      runImportSourceOperation(later(60, 'second'), { key: '/a', timeoutMs: 1_000, gate }),
      runImportSourceOperation(third, { key: '/a', timeoutMs: 30, gate })
    ]
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(third).not.toHaveBeenCalled()
    expect(gate.active).toBe(2)
    await expect(Promise.all(calls)).resolves.toEqual(['first', 'second', 'third'])
    expect(gate.active).toBe(0)
    // Three roots run at once; a fourth waits for one of them.
    const fourth = vi.fn(async () => 'fourth')
    const spread = [
      runImportSourceOperation(later(40, 'a'), { key: '/a', timeoutMs: 1_000, gate }),
      runImportSourceOperation(later(40, 'b'), { key: '/b', timeoutMs: 1_000, gate }),
      runImportSourceOperation(later(40, 'c'), { key: '/c', timeoutMs: 1_000, gate }),
      runImportSourceOperation(fourth, { key: '/d', timeoutMs: 1_000, gate })
    ]
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(fourth).not.toHaveBeenCalled()
    await expect(Promise.all(spread)).resolves.toEqual(['a', 'b', 'c', 'fourth'])
    expect(gate.active).toBe(0)
  })

  it('refuses at once a call on a root whose calls are past their deadline, and frees the slot only when they return', async () => {
    const gate = createImportSourceGate()
    const releases: Array<() => void> = []
    const hung = () =>
      new Promise<string>((resolve) => {
        releases.push(() => resolve('late'))
      })
    const first = runImportSourceOperation(hung, { key: '/dead', timeoutMs: 30, gate })
    const second = runImportSourceOperation(hung, { key: '/dead', timeoutMs: 30, gate })
    void first.catch(() => undefined)
    void second.catch(() => undefined)
    // Queued behind them on the same root: refused when they pass their deadline, not left waiting.
    const queued = vi.fn(async () => 'ran')
    const waiting = runImportSourceOperation(queued, {
      key: '/dead',
      timeoutMs: 1_000,
      gate
    }).catch((error: unknown) => error)
    await expect(first).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    await expect(second).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    await expect(waiting).resolves.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(queued).not.toHaveBeenCalled()
    expect(gate.active).toBe(2)
    expect(gate.overdue).toBe(2)
    // A new call on that root is refused at once: no third thread on a dead mount.
    const startedAt = performance.now()
    await expect(
      runImportSourceOperation(queued, { key: '/dead', timeoutMs: 1_000, gate })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(performance.now() - startedAt).toBeLessThan(500)
    expect(queued).not.toHaveBeenCalled()
    // Another root still runs.
    await expect(
      runImportSourceOperation(async () => 'other', { key: '/live', timeoutMs: 1_000, gate })
    ).resolves.toBe('other')
    // The event loop kept running all along; the slots free when the calls really return.
    releases[0]()
    await vi.waitFor(() => expect(gate.active).toBe(1))
    releases[1]()
    await vi.waitFor(() => expect(gate.active).toBe(0))
    expect(gate.overdue).toBe(0)
    await expect(
      runImportSourceOperation(queued, { key: '/dead', timeoutMs: 1_000, gate })
    ).resolves.toBe('ran')
  })

  it('refuses every call, logged once, while all slots are held by calls past their deadline', async () => {
    const onSaturated = vi.fn()
    const gate = createImportSourceGate({ onSaturated })
    const releases: Array<() => void> = []
    const hung = () =>
      new Promise<string>((resolve) => {
        releases.push(() => resolve('late'))
      })
    const stalled = ['/x', '/y', '/z'].map((key) =>
      runImportSourceOperation(hung, { key, timeoutMs: 30, gate }).catch((error: unknown) => error)
    )
    for (const call of stalled)
      await expect(call).resolves.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(onSaturated).toHaveBeenCalledOnce()
    const fresh = vi.fn(async () => 'fresh')
    await expect(
      runImportSourceOperation(fresh, { key: '/fresh', timeoutMs: 1_000, gate })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    await expect(
      runImportSourceOperation(fresh, { key: '/fresh', timeoutMs: 1_000, gate })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(fresh).not.toHaveBeenCalled()
    expect(onSaturated).toHaveBeenCalledOnce()
    releases[0]()
    await vi.waitFor(() => expect(gate.active).toBe(2))
    await expect(
      runImportSourceOperation(fresh, { key: '/fresh', timeoutMs: 1_000, gate })
    ).resolves.toBe('fresh')
    releases.slice(1).forEach((release) => release())
    await vi.waitFor(() => expect(gate.active).toBe(0))
  })

  it('does not start a call once its copy is past its cap', async () => {
    const gate = createImportSourceGate()
    const operation = vi.fn(async () => 'ran')
    await expect(
      runImportSourceOperation(operation, {
        key: '/a',
        timeoutMs: 1_000,
        notAfter: () => performance.now() - 1,
        gate
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(operation).not.toHaveBeenCalled()
    expect(gate.active).toBe(0)
  })

  it('does not take a root as dead when a call is cut by its copy cap, not by its own deadline', async () => {
    const gate = createImportSourceGate()
    const releases: Array<(value: string) => void> = []
    const capAt = performance.now() + 30
    await expect(
      runImportSourceOperation(() => new Promise<string>((resolve) => releases.push(resolve)), {
        key: '/a',
        timeoutMs: 1_000,
        notAfter: () => capAt,
        gate
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(gate.overdue).toBe(0)
    // The cut call still holds its slot, but its root answers the next call.
    expect(gate.active).toBe(1)
    await expect(
      runImportSourceOperation(async () => 'next', { key: '/a', timeoutMs: 1_000, gate })
    ).resolves.toBe('next')
    releases[0]('late')
    await vi.waitFor(() => expect(gate.active).toBe(0))
  })

  it('keeps serving a drive while one slow file on it is past its deadline (cloud placeholder)', async () => {
    // A OneDrive / iCloud placeholder and a plain local file share one key: the drive.
    const oneDrive = 'C:\\Users\\me\\OneDrive\\Pictures\\big.jpg'
    const local = 'C:\\Users\\me\\Pictures\\small.jpg'
    expect(importSourceRootKey(oneDrive)).toBe(importSourceRootKey(local))
    const gate = createImportSourceGate({ onSaturated: () => undefined })
    let downloaded!: () => void
    const slow = runImportSourceOperation(
      () => new Promise<string>((resolve) => (downloaded = () => resolve('downloaded'))),
      { key: importSourceRootKey(oneDrive), timeoutMs: 30, gate }
    ).catch((error: unknown) => error)
    await expect(slow).resolves.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(gate.overdue).toBe(1)
    // The other file on the drive takes the free slot, as before this change.
    const healthy = vi.fn(async () => 'ok')
    await expect(
      runImportSourceOperation(healthy, { key: importSourceRootKey(local), timeoutMs: 1_000, gate })
    ).resolves.toBe('ok')
    expect(healthy).toHaveBeenCalledOnce()
    downloaded()
    await vi.waitFor(() => expect(gate.active).toBe(0))
  })

  it('refuses at once only the file whose call is past its deadline, not the rest of its drive', async () => {
    const gate = createImportSourceGate({ onSaturated: () => undefined })
    const drive = importSourceRootKey('C:\\Users\\me\\OneDrive\\a.jpg')
    let downloaded!: () => void
    const slow = runImportSourceOperation(
      () => new Promise<string>((resolve) => (downloaded = () => resolve('downloaded'))),
      { key: drive, file: '/c/OneDrive/a.jpg', timeoutMs: 30, gate }
    ).catch((error: unknown) => error)
    await expect(slow).resolves.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    // The user tries the same photo again: refused at once, no second thread waits on it.
    const retry = vi.fn(async () => 'ran')
    await expect(
      runImportSourceOperation(retry, {
        key: drive,
        file: '/c/OneDrive/a.jpg',
        timeoutMs: 1_000,
        gate
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(retry).not.toHaveBeenCalled()
    expect(gate.active).toBe(1)
    // Another file there still runs.
    await expect(
      runImportSourceOperation(async () => 'ok', {
        key: drive,
        file: '/c/Pictures/b.jpg',
        timeoutMs: 1_000,
        gate
      })
    ).resolves.toBe('ok')
    downloaded()
    await vi.waitFor(() => expect(gate.active).toBe(0))
    // Once its call returned, the file is served again.
    await expect(
      runImportSourceOperation(retry, {
        key: drive,
        file: '/c/OneDrive/a.jpg',
        timeoutMs: 1_000,
        gate
      })
    ).resolves.toBe('ran')
  })

  it('never lets one drive take the last slot of the app, not even a drive that answers', async () => {
    const releases: Array<() => void> = []
    const downloading = () => new Promise<string>((resolve) => releases.push(() => resolve('late')))
    // Two online-only photos imported one after another: each one's metadata answers, its read
    // waits for the download past the deadline. The drive answered since the first stall.
    const twoStalled = async (gate: ReturnType<typeof createImportSourceGate>) => {
      for (const photo of ['/z/OneDrive/one.jpg', '/z/OneDrive/two.jpg']) {
        await expect(
          runImportSourceOperation(async () => 'stat', {
            key: 'z:',
            file: photo,
            timeoutMs: 1_000,
            gate
          })
        ).resolves.toBe('stat')
        await expect(
          runImportSourceOperation(downloading, { key: 'z:', file: photo, timeoutMs: 30, gate })
        ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
      }
      expect(gate.overdue).toBe(2)
    }
    const elsewhere = vi.fn(async () => 'elsewhere')

    // The default limits, two per drive and three in all: one slot more for the drive would be
    // the app's last one, and if that call stalled too, no drive could run anything. So a third
    // file there is refused at once and never runs, and another drive still runs.
    const gate = createImportSourceGate({ onSaturated: () => undefined })
    expect([IMPORT_SOURCE_MAX_CALLS_PER_ROOT, IMPORT_SOURCE_MAX_CALLS]).toEqual([2, 3])
    await twoStalled(gate)
    const third = vi.fn(downloading)
    await expect(
      runImportSourceOperation(third, {
        key: 'z:',
        file: '/z/OneDrive/three.jpg',
        timeoutMs: 30,
        gate
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(third).not.toHaveBeenCalled()
    await expect(
      runImportSourceOperation(elsewhere, { key: 'y:', timeoutMs: 1_000, gate })
    ).resolves.toBe('elsewhere')
    // Once one of its calls returns, the drive is served again.
    releases.shift()!()
    await vi.waitFor(() => expect(gate.overdue).toBe(1))
    await expect(
      runImportSourceOperation(async () => 'local', {
        key: 'z:',
        file: '/z/Pictures/local.jpg',
        timeoutMs: 1_000,
        gate
      })
    ).resolves.toBe('local')

    // An app with a slot to spare: the drive gets one slot more for its other files. That call
    // stalls too, and a call on another drive still runs; the drive gets no further slot.
    const roomy = createImportSourceGate({ total: 4, onSaturated: () => undefined })
    await twoStalled(roomy)
    await expect(
      runImportSourceOperation(downloading, {
        key: 'z:',
        file: '/z/OneDrive/three.jpg',
        timeoutMs: 30,
        gate: roomy
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(roomy.overdue).toBe(3)
    elsewhere.mockClear()
    await expect(
      runImportSourceOperation(elsewhere, { key: 'y:', timeoutMs: 1_000, gate: roomy })
    ).resolves.toBe('elsewhere')
    expect(elsewhere).toHaveBeenCalledOnce()
    const fourth = vi.fn(async () => 'fourth')
    await expect(
      runImportSourceOperation(fourth, {
        key: 'z:',
        file: '/z/Pictures/four.jpg',
        timeoutMs: 1_000,
        gate: roomy
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(fourth).not.toHaveBeenCalled()
    releases.splice(0).forEach((release) => release())
    await vi.waitFor(() => expect(gate.active + roomy.active).toBe(0))
  })

  it('counts a call cut by its copy cap as overdue once it stays stuck: nothing waits forever', async () => {
    const gate = createImportSourceGate({ onSaturated: () => undefined })
    const releases: Array<() => void> = []
    const stuckForGood = () =>
      new Promise<string>((resolve) => releases.push(() => resolve('late')))
    const capCut = (key: string) => {
      const capAt = performance.now() + 20
      return runImportSourceOperation(stuckForGood, {
        key,
        timeoutMs: 80,
        notAfter: () => capAt,
        gate
      }).catch((error: unknown) => error)
    }
    // Two copies on one root are cut by their cap, then their source dies.
    for (const call of [capCut('/mnt/a'), capCut('/mnt/a')])
      await expect(call).resolves.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    await vi.waitFor(() => expect(gate.overdue).toBe(2))
    // Another call on that root settles promptly (it never waits on the stuck slots).
    const sameRoot = vi.fn(async () => 'ok')
    expect(
      await within(
        runImportSourceOperation(sameRoot, { key: '/mnt/a', timeoutMs: 80, gate }),
        1_000
      )
    ).toBe('MANAGED_MEDIA_IMPORT_TIMEOUT')
    // A third on another root: every slot is now held by stuck calls; a call on a healthy
    // root is refused at once instead of waiting for a slot that never frees.
    await expect(capCut('/mnt/b')).resolves.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    await vi.waitFor(() => expect(gate.overdue).toBe(3))
    const healthy = vi.fn(async () => 'ok')
    expect(
      await within(runImportSourceOperation(healthy, { key: '/home', timeoutMs: 80, gate }), 1_000)
    ).toBe('MANAGED_MEDIA_IMPORT_TIMEOUT')
    expect(healthy).not.toHaveBeenCalled()
    releases.forEach((release) => release())
    await vi.waitFor(() => expect(gate.active).toBe(0))
    await expect(
      runImportSourceOperation(healthy, { key: '/home', timeoutMs: 80, gate })
    ).resolves.toBe('ok')
  })

  it('refuses a call that waited too long for a slot, without starting it', async () => {
    const gate = createImportSourceGate()
    const later = () => new Promise<string>((resolve) => setTimeout(() => resolve('done'), 600))
    const holders = [
      runImportSourceOperation(later, { key: '/a', timeoutMs: 2_000, gate }),
      runImportSourceOperation(later, { key: '/a', timeoutMs: 2_000, gate })
    ]
    const queued = vi.fn(async () => 'ran')
    const startedAt = performance.now()
    await expect(
      runImportSourceOperation(queued, { key: '/a', timeoutMs: 50, waitTimeoutMs: 150, gate })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(performance.now() - startedAt).toBeLessThan(500)
    expect(queued).not.toHaveBeenCalled()
    await expect(Promise.all(holders)).resolves.toEqual(['done', 'done'])
    expect(gate.active).toBe(0)
    // By default a call waits four times its own deadline.
    expect(IMPORT_SOURCE_WAIT_TIMEOUT_FACTOR).toBe(4)
  })

  it('keys the gate by drive, share or mount, from the path text alone', () => {
    expect(importSourceRootKey('C:\\Users\\me\\a.png')).toBe('c:')
    expect(importSourceRootKey('d:/photos/a.png')).toBe('d:')
    expect(importSourceRootKey('\\\\Server\\Share\\a.png')).toBe('//server/share')
    expect(importSourceRootKey('/Volumes/NAS/photos/a.png')).toBe('/Volumes/NAS')
    expect(importSourceRootKey('/mnt/nas/a.png')).toBe('/mnt/nas')
    expect(importSourceRootKey('/media/me/USB/a.png')).toBe('/media/me/USB')
    expect(importSourceRootKey('/run/media/me/USB/a.png')).toBe('/run/media/me/USB')
    expect(importSourceRootKey('/run/user/1000/gvfs/smb-share:server=s,share=p/a.png')).toBe(
      '/run/user/1000/gvfs/smb-share:server=s,share=p'
    )
    expect(importSourceRootKey('/home/me/a.png')).toBe('/home')
    expect(importSourceRootKey('/tmp/a.png')).toBe('/tmp')
  })

  it('authorizes with fs.promises.realpath, never a sync realpath on the event loop', async () => {
    const realpathSync = vi.spyOn(nodeFs.realpathSync, 'native')
    const realpath = vi.fn((value: string) => fs.realpath(value))
    await expect(
      authorizeLocalMediaImportSourcePathAsync(source, [root], { realpath })
    ).resolves.toEqual({ canonicalPath: source, viaImportGrant: false })
    expect(realpath).toHaveBeenCalledWith(source)
    expect(realpathSync).not.toHaveBeenCalled()
    realpathSync.mockRestore()
  })

  it('refuses importFile when the authorization realpath stalls, with a short error', async () => {
    const service = new ManagedMediaSvcImpl({
      getMediaDir: () => media,
      authorizeImportSourcePath: (sourcePath) =>
        runImportSourceOperation(
          () =>
            authorizeLocalMediaImportSourcePathAsync(sourcePath, [root], {
              realpath: () => never()
            }),
          { timeoutMs: 50, gate: createImportSourceGate() }
        ),
      importFile: vi.fn(),
      ensureDerivative: vi.fn(async () => {
        throw new Error('not needed')
      })
    })
    const error = (await service
      .importFile({ sourcePath: source, mimeType: 'image/png', originalFileName: 'picked.png' })
      .catch((reason: unknown) => reason)) as { code?: string; message?: string }
    expect(error).toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(String(error.message)).not.toContain(root)
  })

  it('records no import grant when the realpath of the picked file stalls', async () => {
    await expect(
      grantLocalMediaImportPath(source, 'image/png', { realpath: () => never(), timeoutMs: 50 })
    ).resolves.toBe('')
    await expect(authorizeLocalMediaImportSourcePathAsync(source, [])).resolves.toBeNull()
  })
})

/**
 * A slow but working source: virtual files served through one shared, throttled link (a NAS
 * over VPN). Time runs SCALE times faster than in production; the guard is the production
 * guard scaled the same way, so the ratios between sizes, speeds and deadlines are the real ones.
 */
describe('a slow but working source is never cut, a stalled one is', () => {
  const SCALE = 50
  const MiB = 1024 * 1024
  const scaledGuard = (): ImportSourceGuard => ({
    operationTimeoutMs: DEFAULT_IMPORT_SOURCE_GUARD.operationTimeoutMs / SCALE,
    copyBaseTimeoutMs: DEFAULT_IMPORT_SOURCE_GUARD.copyBaseTimeoutMs / SCALE,
    copyMinBytesPerSecond: DEFAULT_IMPORT_SOURCE_GUARD.copyMinBytesPerSecond * SCALE
  })
  let root: string
  let media: string

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mp-import-slow-')))
    media = path.join(root, 'media')
    await fs.mkdir(media, { recursive: true })
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    stuck.splice(0).forEach((release) => release())
    await new Promise((resolve) => setImmediate(resolve))
    clearScopedLocalMediaPathsForTest()
    await fs.rm(root, { recursive: true, force: true })
  })

  const stagingIsEmpty = async () =>
    expect(await fs.readdir(path.join(media, '.staging')).catch(() => [])).toEqual([])

  /**
   * A virtual monotonic clock for the throughput tests, faking only the timer functions and
   * performance.now the guard uses: the simulated source advances it (one read at a time, the
   * bytes of every copy serialized through the shared link), and every deadline the guard
   * enforces — the copy cap, its per-call `notAfter`, the stall timers — runs on the same
   * time, so a whole-copy cap that is too small for the shared link actually cuts these
   * copies (that is the pre-change regression the negative case below asserts). Real fs
   * work between reads is not charged, and a read that really hangs is still cut by its own
   * deadline once time advances. Without this, one real timer per read (Windows quantizes a
   * timer to ~15 ms) stretches a 50 MiB copy to ~12 s of wall clock while the guard sees no
   * time passing at all. `vi.useRealTimers()` in afterEach restores the real clock.
   */
  const virtualClock = () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    return {
      now: () => performance.now(),
      advance(ms: number): void {
        vi.advanceTimersByTime(ms)
      },
      elapsedMs: () => performance.now()
    }
  }

  /**
   * One link shared by every copy, on that virtual clock: each read reserves its bytes at
   * bytesPerSecond, so the bytes of concurrent copies serialize (one 1.5 MiB/s link, not one
   * per copy), and `deliveredBytes` reports what crossed it.
   */
  const sharedLink = (bytesPerSecond: number, clock: ReturnType<typeof virtualClock>) => {
    let freeAt = 0
    let delivered = 0
    return {
      deliveredBytes: () => delivered,
      wait: async (bytes: number): Promise<void> => {
        const startAt = Math.max(clock.now(), freeAt)
        freeAt = startAt + (bytes / bytesPerSecond) * 1000
        clock.advance(freeAt - clock.now())
        delivered += bytes
      }
    }
  }

  /**
   * A valid PNG of `size` bytes that exists only in memory: signature, IHDR, one large private
   * chunk filled with `fill`, IEND. `beforeRead` runs before each read (throttle or stall).
   */
  const virtualPng = (
    name: string,
    size: number,
    fill: number,
    beforeRead: (bytes: number, readIndex: number) => Promise<void>
  ) => {
    const filePath = path.resolve(path.sep, 'mnt', 'nas', name)
    const ihdr = Buffer.alloc(25)
    ihdr.writeUInt32BE(13, 0)
    ihdr.write('IHDR', 4, 'ascii')
    ihdr.writeUInt32BE(1, 8)
    ihdr.writeUInt32BE(1, 12)
    ihdr[16] = 8
    ihdr[17] = 6
    const prefix = Buffer.alloc(8 + 25 + 8)
    PNG.copy(prefix, 0, 0, 8)
    ihdr.copy(prefix, 8)
    prefix.writeUInt32BE(size - prefix.length - 16, 33)
    prefix.write('zzZz', 37, 'ascii')
    const suffix = Buffer.from([
      0, 0, 0, 0, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82
    ])
    const stats = {
      isFile: () => true,
      isSymbolicLink: () => false,
      isDirectory: () => false,
      size,
      dev: 77,
      ino: fill,
      mtimeMs: 1_000,
      ctimeMs: 1_000
    }
    let reads = 0
    const closed = vi.fn()
    const handle = {
      stat: async () => stats,
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        const bytesRead = Math.max(0, Math.min(length, size - position))
        await beforeRead(bytesRead, reads++)
        buffer.fill(fill, offset, offset + bytesRead)
        if (position < prefix.length)
          prefix.copy(buffer, offset, position, Math.min(prefix.length, position + bytesRead))
        const suffixStart = size - suffix.length
        if (position + bytesRead > suffixStart) {
          const from = Math.max(position, suffixStart)
          suffix.copy(
            buffer,
            offset + from - position,
            from - suffixStart,
            position + bytesRead - suffixStart
          )
        }
        return { bytesRead, buffer }
      },
      close: async () => {
        closed()
      }
    }
    return { filePath, stats, handle, closed }
  }

  /** The real filesystem, with the virtual files in place of their paths. */
  const withVirtualFiles = (files: Array<ReturnType<typeof virtualPng>>): typeof fs => {
    const byPath = new Map(files.map((file) => [file.filePath, file]))
    return {
      ...fs,
      lstat: (async (...args: Parameters<typeof fs.lstat>) =>
        byPath.get(String(args[0]))?.stats ?? fs.lstat(...args)) as typeof fs.lstat,
      realpath: (async (...args: Parameters<typeof fs.realpath>) =>
        byPath.has(String(args[0])) ? String(args[0]) : fs.realpath(...args)) as typeof fs.realpath,
      open: (async (...args: Parameters<typeof fs.open>) =>
        byPath.get(String(args[0]))?.handle ?? fs.open(...args)) as unknown as typeof fs.open
    } as typeof fs
  }

  const importVirtual = (
    file: ReturnType<typeof virtualPng>,
    fileSystem: typeof fs,
    sourceGuard: ImportSourceGuard
  ) =>
    importManagedMediaFile(
      {
        chatMediaRoot: media,
        sourcePath: file.filePath,
        mimeType: 'image/png',
        originalFileName: path.basename(file.filePath),
        provenance: { source: 'test' },
        sourceGuard
      },
      { authorizedRoot: media, fs: fileSystem }
    )

  it('imports four 50 MiB files at once from one 1.5 MiB/s link (each needs 133 s)', async () => {
    const clock = virtualClock()
    const link = sharedLink(1.5 * MiB * SCALE, clock)
    const files = [1, 2, 3, 4].map((fill) =>
      virtualPng(`photo-${fill}.png`, 50 * MiB, fill, (bytes) => link.wait(bytes))
    )
    const fileSystem = withVirtualFiles(files)
    const results = await Promise.allSettled(
      files.map((file) => importVirtual(file, fileSystem, scaledGuard()))
    )
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'fulfilled'
    ])
    for (const result of results)
      expect(result).toMatchObject({ value: { reference: { sizeBytes: 50 * MiB } } })
    // The whole 200 MiB crossed the one shared link at 1.5 MiB/s: 133 s in production, scaled
    // here to 2666.67 ms of virtual time — and the guard, which measures the same time, let
    // all four copies run to the end under the production cap ratios.
    expect(link.deliveredBytes()).toBe(4 * 50 * MiB)
    expect(clock.elapsedMs()).toBeCloseTo(((4 * 50 * MiB) / (1.5 * MiB * SCALE)) * 1000, 1)
    files.forEach((file) => expect(file.closed).toHaveBeenCalledOnce())
    await stagingIsEmpty()
  }, 60_000)

  it('cuts the same four copies under a flat whole-copy cap that ignores the link (pre-change regression)', async () => {
    // The old whole-copy deadline (15 s flat, whatever the source's speed) would stop exactly
    // this topology: four copies sharing 133 s of link time cannot fit in 15 s. Scaled the
    // same way, the flat cap is 300 ms of virtual time while the copies need 2666.67 ms.
    const clock = virtualClock()
    const link = sharedLink(1.5 * MiB * SCALE, clock)
    const files = [1, 2, 3, 4].map((fill) =>
      virtualPng(`old-limit-${fill}.png`, 50 * MiB, fill, (bytes) => link.wait(bytes))
    )
    const results = await Promise.allSettled(
      files.map((file) =>
        importVirtual(file, withVirtualFiles(files), {
          ...scaledGuard(),
          copyBaseTimeoutMs: 15_000 / SCALE,
          copyMinBytesPerSecond: 1e12
        })
      )
    )
    expect(results.map((result) => result.status)).toEqual(Array(4).fill('rejected'))
    for (const result of results) {
      expect(result).toMatchObject({
        reason: { code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' }
      })
    }
    // Cut well before the link delivered everything, with nothing left staged.
    expect(link.deliveredBytes()).toBeLessThan(4 * 50 * MiB)
    expect(clock.elapsedMs()).toBeLessThan(((4 * 50 * MiB) / (1.5 * MiB * SCALE)) * 1000)
    // A cut copy still closes its handle (in the background once past its deadline).
    files.forEach((file) => expect(file.closed).toHaveBeenCalledOnce())
    await stagingIsEmpty()
  }, 60_000)

  it('imports one 50 MiB file alone from the same link', async () => {
    const clock = virtualClock()
    const link = sharedLink(1.5 * MiB * SCALE, clock)
    const file = virtualPng('alone.png', 50 * MiB, 9, (bytes) => link.wait(bytes))
    await expect(
      importVirtual(file, withVirtualFiles([file]), scaledGuard())
    ).resolves.toMatchObject({ reference: { sizeBytes: 50 * MiB } })
    expect(link.deliveredBytes()).toBe(50 * MiB)
    expect(clock.elapsedMs()).toBeCloseTo(((50 * MiB) / (1.5 * MiB * SCALE)) * 1000, 1)
    await stagingIsEmpty()
  }, 60_000)

  it('stops a copy whose source delivers no bytes for 15 s, not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    let stalledRead = false
    const file = virtualPng('stalls.png', 4 * MiB, 3, async (_bytes, readIndex) => {
      if (readIndex < 8) return
      stalledRead = true
      await never()
    })
    let outcome: unknown = 'pending'
    void importVirtual(file, withVirtualFiles([file]), DEFAULT_IMPORT_SOURCE_GUARD).then(
      () => (outcome = 'imported'),
      (error: unknown) => (outcome = error)
    )
    for (let turn = 0; turn < 10_000 && !stalledRead; turn += 1)
      await new Promise((resolve) => setImmediate(resolve))
    expect(stalledRead).toBe(true)
    await vi.advanceTimersByTimeAsync(DEFAULT_IMPORT_SOURCE_GUARD.operationTimeoutMs - 1)
    expect(outcome).toBe('pending')
    await vi.advanceTimersByTimeAsync(1)
    for (let turn = 0; turn < 10_000 && outcome === 'pending'; turn += 1)
      await new Promise((resolve) => setImmediate(resolve))
    expect(outcome).toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    // The stalled handle is closed in the background, and nothing is left staged.
    expect(file.closed).toHaveBeenCalledOnce()
    await stagingIsEmpty()
  })

  it('imports one slow copy that outlasts the old whole-copy limit (20 MiB at 200 KiB/s: 102 s)', async () => {
    const clock = virtualClock()
    const link = sharedLink(200 * 1024 * SCALE, clock)
    const file = virtualPng('slow.png', 20 * MiB, 5, (bytes) => link.wait(bytes))
    await expect(
      importVirtual(file, withVirtualFiles([file]), scaledGuard())
    ).resolves.toMatchObject({ reference: { sizeBytes: 20 * MiB } })
    expect(link.deliveredBytes()).toBe(20 * MiB)
    expect(clock.elapsedMs()).toBeCloseTo(((20 * MiB) / (200 * 1024 * SCALE)) * 1000, 1)
    await stagingIsEmpty()
  }, 30_000)

  it('starts the copy cap at the open: slow calls before it are not charged to the copy', async () => {
    const file = virtualPng('late-open.png', 64 * 1024, 7, async () => undefined)
    const fileSystem = withVirtualFiles([file])
    const realpath = fileSystem.realpath
    // The realpath answers within its own deadline but takes longer than the whole copy cap.
    fileSystem.realpath = (async (...args: Parameters<typeof fs.realpath>) => {
      if (String(args[0]) === file.filePath)
        await new Promise((resolve) => setTimeout(resolve, 900))
      return realpath(...args)
    }) as typeof fs.realpath
    await expect(
      importVirtual(file, fileSystem, {
        operationTimeoutMs: 2_000,
        copyBaseTimeoutMs: 600,
        copyMinBytesPerSecond: 1024 * MiB
      })
    ).resolves.toMatchObject({ reference: { sizeBytes: 64 * 1024 } })
  })

  it('stops a copy that keeps trickling at the absolute ceiling, whatever size the source reports', async () => {
    expect(DEFAULT_IMPORT_SOURCE_GUARD.copyMaxTimeoutMs).toBe(IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS)
    expect(IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS).toBe(20 * 60_000)
    // 1 GiB at 64 KiB/s would be allowed 4.5 hours; the ceiling stops it.
    expect(60_000 + ((1024 * MiB) / (64 * 1024)) * 1000).toBeGreaterThan(
      IMPORT_SOURCE_COPY_MAX_TIMEOUT_MS
    )
    const file = virtualPng('trickle-forever.png', 4 * MiB, 4, async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    const startedAt = performance.now()
    await expect(
      importVirtual(file, withVirtualFiles([file]), {
        operationTimeoutMs: 1_000,
        copyBaseTimeoutMs: 60_000,
        copyMinBytesPerSecond: 1,
        copyMaxTimeoutMs: 300
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    expect(performance.now() - startedAt).toBeLessThan(5_000)
    await stagingIsEmpty()
  })

  it('grants and imports a healthy file next to a slow one whose read is past its deadline', async () => {
    const slow = path.join(root, 'cloud-placeholder.png')
    const healthy = path.join(root, 'local.png')
    await fs.writeFile(slow, PNG)
    await fs.writeFile(healthy, PNG)
    let finishDownload!: () => void
    const download = new Promise<void>((resolve) => (finishDownload = resolve))
    // The placeholder's first read waits for its download, longer than the deadline.
    const slowFs = {
      ...fs,
      open: (async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args)
        if (String(args[0]) !== slow) return handle
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'read')
              return async (...readArgs: Parameters<Handle['read']>) => {
                await download
                return (target.read as Handle['read'])(...readArgs)
              }
            const value = Reflect.get(target, property) as unknown
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      }) as typeof fs.open
    } as typeof fs
    const guard = {
      operationTimeoutMs: 80,
      copyBaseTimeoutMs: 60_000,
      copyMinBytesPerSecond: 64 * 1024
    }
    const importFrom = (sourcePath: string, fileSystem?: typeof fs) =>
      importManagedMediaFile(
        {
          chatMediaRoot: media,
          sourcePath,
          mimeType: 'image/png',
          originalFileName: path.basename(sourcePath),
          provenance: { source: 'test' },
          sourceGuard: guard
        },
        { authorizedRoot: media, ...(fileSystem ? { fs: fileSystem } : {}) }
      )
    await expect(importFrom(slow, slowFs)).rejects.toMatchObject({
      code: 'MANAGED_MEDIA_IMPORT_TIMEOUT'
    })
    // Same directory, same key: still granted and imported (not "did not respond").
    await expect(
      grantLocalMediaImportFile(healthy, 'image/png', { timeoutMs: 1_000 })
    ).resolves.toEqual({
      path: healthy,
      sizeBytes: PNG.length
    })
    await expect(importFrom(healthy)).resolves.toMatchObject({ reference: { kind: 'managed' } })
    finishDownload()
    await stagingIsEmpty()
  })

  it('refuses a file next to two slow ones on its drive at once, a retry of a slow one too, and serves it once one finishes', async () => {
    const slow = ['cloud-one.png', 'cloud-two.png'].map((name) => path.join(root, name))
    const healthy = path.join(root, 'local.png')
    for (const file of [...slow, healthy]) await fs.writeFile(file, PNG)
    let finishDownload!: () => void
    const download = new Promise<void>((resolve) => (finishDownload = resolve))
    // Each placeholder's first read waits for its download, longer than the deadline.
    const slowFs = {
      ...fs,
      open: (async (...args: Parameters<typeof fs.open>) => {
        const handle = await fs.open(...args)
        if (!slow.includes(String(args[0]))) return handle
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'read')
              return async (...readArgs: Parameters<Handle['read']>) => {
                await download
                return (target.read as Handle['read'])(...readArgs)
              }
            const value = Reflect.get(target, property) as unknown
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      }) as typeof fs.open
    } as typeof fs
    const guard = {
      operationTimeoutMs: 80,
      copyBaseTimeoutMs: 60_000,
      copyMinBytesPerSecond: 64 * 1024
    }
    const importFrom = (sourcePath: string) =>
      importManagedMediaFile(
        {
          chatMediaRoot: media,
          sourcePath,
          mimeType: 'image/png',
          originalFileName: path.basename(sourcePath),
          provenance: { source: 'test' },
          sourceGuard: guard
        },
        { authorizedRoot: media, fs: slowFs }
      )
    const realpath = vi.fn((value: string) => fs.realpath(value))
    try {
      // Picked together, imported one after another: both placeholders time out on their read.
      for (const file of slow)
        await expect(importFrom(file)).rejects.toMatchObject({
          code: 'MANAGED_MEDIA_IMPORT_TIMEOUT'
        })
      // The local photo in the same folder would take the app's last slot: refused at once, with
      // no call made, so another drive can still run whatever happens on this one.
      await expect(
        grantLocalMediaImportFile(healthy, 'image/png', { realpath, timeoutMs: 1_000 })
      ).resolves.toEqual({ refused: 'timeout' })
      // Trying a placeholder again while its read still hangs: refused at once too.
      await expect(
        grantLocalMediaImportFile(slow[0], 'image/png', { realpath, timeoutMs: 1_000 })
      ).resolves.toEqual({ refused: 'timeout' })
      expect(realpath).not.toHaveBeenCalled()
    } finally {
      finishDownload()
    }
    // The downloads finish: the local photo is granted and imported.
    await vi.waitFor(async () =>
      expect(
        await grantLocalMediaImportFile(healthy, 'image/png', { realpath, timeoutMs: 1_000 })
      ).toEqual({ path: healthy, sizeBytes: PNG.length })
    )
    await expect(importFrom(healthy)).resolves.toMatchObject({ reference: { kind: 'managed' } })
    await stagingIsEmpty()
  })

  it('never leaves an import hanging behind sources that trickle, then die near their cap', async () => {
    // Two such copies on one mount and one on another (the security review's scenario).
    const names = [
      ['evilA', 'one.png'],
      ['evilA', 'two.png'],
      ['evilB', 'three.png']
    ].map(([mount, name]) => path.resolve(path.sep, 'mnt', mount, name))
    const hostile = names.map((name, index) =>
      virtualPng(path.basename(name), 2 * MiB, 10 + index, async (_bytes, readIndex) => {
        if (readIndex === 0) await new Promise((resolve) => setTimeout(resolve, 250))
        else await never()
      })
    )
    hostile.forEach((file, index) => {
      file.filePath = names[index]
    })
    const guard = {
      operationTimeoutMs: 300,
      copyBaseTimeoutMs: 400,
      copyMinBytesPerSecond: 1024 * MiB
    }
    const outcomes = await Promise.all(
      hostile.map((file) => within(importVirtual(file, withVirtualFiles(hostile), guard), 3_000))
    )
    expect(outcomes).toEqual([
      'MANAGED_MEDIA_IMPORT_TIMEOUT',
      'MANAGED_MEDIA_IMPORT_TIMEOUT',
      'MANAGED_MEDIA_IMPORT_TIMEOUT'
    ])
    // A healthy local file now is imported or refused promptly, never left pending.
    const healthy = path.join(root, 'healthy.png')
    await fs.writeFile(healthy, PNG)
    const outcome = await within(
      importManagedMediaFile(
        {
          chatMediaRoot: media,
          sourcePath: healthy,
          mimeType: 'image/png',
          originalFileName: 'healthy.png',
          provenance: { source: 'test' },
          sourceGuard: guard
        },
        { authorizedRoot: media }
      ),
      3_000
    )
    expect(outcome).not.toBe('pending')
    await stagingIsEmpty()
  }, 20_000)

  it('starts the copy cap when the open gets its slot, not when the open is asked for', async () => {
    const file = virtualPng('queued-open.png', 64 * 1024, 8, async () => undefined)
    const fileSystem = withVirtualFiles([file])
    const realpath = fileSystem.realpath
    const blockers: Array<Promise<unknown>> = []
    // Right before the open, two other calls take both slots of the source's root for 600 ms.
    fileSystem.realpath = (async (...args: Parameters<typeof fs.realpath>) => {
      if (String(args[0]) === file.filePath) {
        for (let index = 0; index < 2; index += 1)
          blockers.push(
            runImportSourceOperation(() => new Promise((resolve) => setTimeout(resolve, 600)), {
              key: importSourceRootKey(file.filePath),
              timeoutMs: 2_000
            })
          )
      }
      return realpath(...args)
    }) as typeof fs.realpath
    await expect(
      importVirtual(file, fileSystem, {
        operationTimeoutMs: 2_000,
        copyBaseTimeoutMs: 300,
        copyMinBytesPerSecond: 1024 * MiB
      })
    ).resolves.toMatchObject({ reference: { sizeBytes: 64 * 1024 } })
    await Promise.all(blockers)
  })

  it('measures the copy on a monotonic clock: a wall-clock jump does not end it', async () => {
    const realNow = Date.now.bind(Date)
    let jumped = false
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + (jumped ? 3_600_000 : 0))
    const file = virtualPng('clock.png', 1 * MiB, 6, async (_bytes, readIndex) => {
      if (readIndex === 2) jumped = true
    })
    await expect(
      importVirtual(file, withVirtualFiles([file]), scaledGuard())
    ).resolves.toMatchObject({ reference: { sizeBytes: 1 * MiB } })
    expect(jumped).toBe(true)
  })

  it('lets an import from another root succeed while two calls stall on one dead root', async () => {
    const deadRoot = process.platform === 'win32' ? 'Z:\\nas' : '/mnt/dead-nas'
    const healthy = path.join(root, 'healthy.png')
    await fs.writeFile(healthy, PNG)
    // One pick on the dead mount (its realpath never returns) and one copy from it (its
    // lstat never returns): both calls hold a thread past their deadline.
    const stalledRealpath = vi.fn(() => never<string>())
    const deadFile = virtualPng('dead.png', 1 * MiB, 8, async () => undefined)
    const deadPath = path.resolve(deadRoot, 'dead.png')
    const deadFs = {
      ...fs,
      lstat: (async (...args: Parameters<typeof fs.lstat>) =>
        String(args[0]) === deadPath ? never() : fs.lstat(...args)) as typeof fs.lstat
    } as typeof fs
    await expect(
      grantLocalMediaImportPath(path.join(deadRoot, 'a.png'), 'image/png', {
        realpath: stalledRealpath,
        timeoutMs: 50
      })
    ).resolves.toBe('')
    await expect(
      importVirtual({ ...deadFile, filePath: deadPath }, deadFs, {
        ...scaledGuard(),
        operationTimeoutMs: 50
      })
    ).rejects.toMatchObject({ code: 'MANAGED_MEDIA_IMPORT_TIMEOUT' })
    // A further pick there is refused at once, without another call on the dead mount.
    await expect(
      grantLocalMediaImportPath(path.join(deadRoot, 'c.png'), 'image/png', {
        realpath: stalledRealpath,
        timeoutMs: 50
      })
    ).resolves.toBe('')
    expect(stalledRealpath).toHaveBeenCalledTimes(1)
    // The local disk keeps working: grant, authorization and copy.
    await expect(
      grantLocalMediaImportPath(healthy, 'image/png', { timeoutMs: 1_000 })
    ).resolves.toBe(healthy)
    await expect(authorizeLocalMediaImportSourcePathAsync(healthy, [])).resolves.toEqual({
      canonicalPath: healthy,
      viaImportGrant: true
    })
    await expect(
      importManagedMediaFile(
        {
          chatMediaRoot: media,
          sourcePath: healthy,
          mimeType: 'image/png',
          originalFileName: 'healthy.png',
          provenance: { source: 'test' },
          sourceGuard: scaledGuard()
        },
        { authorizedRoot: media }
      )
    ).resolves.toMatchObject({ reference: { kind: 'managed' } })
    await stagingIsEmpty()
  })
})
