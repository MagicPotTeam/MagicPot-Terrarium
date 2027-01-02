// The center store through the Rust host (first, read-only part of `figplugin`), against a stand-in
// for the host that does the same disk steps, so that the store's own logic runs on real files.
// What is checked: the three places that go through the host (`load`'s read, `verifyOwned`,
// `listManaged`), the two answers that are values (`budget`, `timeout`), the rules of the replay,
// and what happens when the host is lost or cannot be used: the TypeScript implementation does the
// whole thing again, under the deadline the caller was given. Records that are not in order are
// compared with what the old code lists on the very same files.
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FigPluginManifestSchema, canonicalFigPluginJson } from '@shared/figplugin/manifest'
import {
  FIGPLUGIN_PACKAGE_FORMAT,
  FigPluginPackageSchema,
  canonicalFigPluginPackageIndex,
  getFigPluginPackageSigningPayload
} from '@shared/figplugin/package'
import {
  RustHostLostError,
  RustHostMethodError,
  RustHostUnavailableError,
  type RustHostClient
} from '../rustHost/types'
import { RUST_HOST_ENGINE_ENV } from '../rustHost/engine'
import { RUST_HOST_PROGRAM_NAME } from '../rustHost/hostProcess'
import { resetRustHostForTest, setRustHostOptionsForTest } from '../rustHost/rustHost'
import { verifyFigPluginPackage, type VerifiedFigPluginPackage } from './packageVerifier'
import { FigPluginCenterStore } from './centerStore'
import type { HostRecordAnswer, HostRecordPart } from './centerStoreHost'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const sha = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
const date = '2026-01-01T00:00:00.000Z'
const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const fixture = (id: string): VerifiedFigPluginPackage => {
  const contents = [
    { path: 'plugin/main.js', data: Buffer.from('throw new Error("never execute");') },
    { path: 'assets/icon.txt', data: Buffer.from(`fixture asset of ${id}`) }
  ]
  const files = contents.map(({ path, data }) => ({
    path,
    bytes: data.length,
    sha256: sha(data),
    contentBase64: data.toString('base64')
  }))
  const manifest = FigPluginManifestSchema.parse({
    schemaVersion: 1,
    id,
    name: `Demo ${id}`,
    version: '1.0.0',
    host: 'figma',
    entryPath: files[0].path,
    capabilities: ['dialogue'],
    permissions: { dialogue: 'prompt' },
    limits: { maxConfigBytes: 4096 },
    provenance: {
      publisherId: 'publisher',
      publisherName: 'Publisher',
      source: 'official',
      artifactSha256: 'a'.repeat(64),
      issuedAt: date
    },
    signature: {
      algorithm: 'ed25519',
      keyId: 'fixture-key',
      value: 'b'.repeat(128),
      signedAt: date
    },
    assets: files.map((file, index) => ({
      id: `asset-${index}`,
      path: file.path,
      sizeBytes: file.bytes,
      sha256: file.sha256
    }))
  })
  const pkg = FigPluginPackageSchema.parse({ format: FIGPLUGIN_PACKAGE_FORMAT, manifest, files })
  pkg.manifest.provenance.artifactSha256 = sha(canonicalFigPluginPackageIndex(pkg))
  pkg.manifest.signature.value = sign(
    null,
    Buffer.from(getFigPluginPackageSigningPayload(pkg)),
    keys.privateKey
  ).toString('hex')
  return verifyFigPluginPackage(pkg, publicKey)
}

type Call = { method: string; params: Record<string, unknown> }
type Scripted = 'real' | 'lost' | 'budget' | 'timeout' | 'changed'
type ListAnswer = {
  parts: Array<HostRecordPart | 'lost' | 'shapeless'>
  done: { truncated: boolean; stopped: null | 'budget' | 'deadline' }
}
/** What the stand-in answers, consumed in order; `real` does the disk step itself. */
const plan = {
  calls: [] as Call[],
  reads: [] as Scripted[],
  verifies: [] as Scripted[],
  lists: [] as ListAnswer[],
  /** While set, the stand-in's listing waits for it before it is lost (the host is held). */
  listGate: undefined as Promise<void> | undefined,
  /** While set, the stand-in answers no record read before it. */
  readGate: undefined as Promise<void> | undefined
}
const next = (queue: Scripted[]): Scripted =>
  queue.length > 1 ? (queue.shift() as Scripted) : queue[0]

function io(code: string, syscall: string, file: string): never {
  throw new RustHostMethodError({ kind: 'io', code, syscall, path: file })
}

/** The host as the store sees it: every request is written down, then answered as scripted. */
const standIn: RustHostClient = {
  call: async (method, params, onPart) => {
    const p = params as Record<string, unknown>
    plan.calls.push({ method, params: p })
    if (method === 'figplugin.readRecord') {
      const scripted = next(plan.reads)
      if (plan.readGate) await plan.readGate
      if (scripted === 'lost') throw new RustHostLostError()
      if (scripted === 'budget') return { budget: true }
      if (scripted === 'timeout') return { timeout: true }
      let text: string
      try {
        text = await fs.readFile(p.path as string, 'utf8')
      } catch (error) {
        io((error as NodeJS.ErrnoException).code ?? 'ENOENT', 'open', p.path as string)
      }
      const answer: HostRecordAnswer = { text, charged: Buffer.byteLength(text) }
      return answer
    }
    if (method === 'figplugin.verifyOwned') {
      const scripted = next(plan.verifies)
      if (scripted === 'lost') throw new RustHostLostError()
      if (scripted === 'timeout') return { timeout: true }
      const inventory = p.inventory as Array<{ path: string; bytes: number; sha256: string }>
      for (const file of inventory) {
        const file_ = path.join(p.directory as string, file.path)
        let data: Buffer
        try {
          data = await fs.readFile(file_)
        } catch (error) {
          if (p.allowMissing === true && (error as NodeJS.ErrnoException).code === 'ENOENT')
            continue
          io((error as NodeJS.ErrnoException).code ?? 'ENOENT', 'open', file_)
        }
        if (scripted === 'changed' || data.length !== file.bytes || sha(data) !== file.sha256)
          throw new RustHostMethodError({ kind: 'message', message: 'Package content changed' })
      }
      return { ok: true }
    }
    if (method === 'figplugin.listRecords') {
      const scripted = plan.lists.length > 1 ? (plan.lists.shift() as ListAnswer) : plan.lists[0]
      for (const part of scripted.parts) {
        await Promise.resolve()
        if (part === 'lost') {
          if (plan.listGate) await plan.listGate
          throw new RustHostLostError()
        }
        // A part without a name: not of the shape the application takes.
        if (part === 'shapeless') onPart?.({ charged: 1 })
        else onPart?.(part)
      }
      return scripted.done
    }
    throw new Error(`the stand-in does not know ${method}`)
  }
}

const host = vi.hoisted(() => ({ client: undefined as unknown, actual: undefined as unknown }))
vi.mock('../rustHost/rustHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../rustHost/rustHost')>()
  host.actual = actual
  return {
    ...actual,
    getRustHostClient: () => host.client
  }
})

type ManagedList = Awaited<ReturnType<FigPluginCenterStore['listManaged']>>
let parent: string
let root: string
let store: FigPluginCenterStore
const recordPath = (id: string): string => path.join(root, `${sha(id)}.json`)
const directory = (verified: VerifiedFigPluginPackage): string =>
  path.join(
    root,
    'packages',
    sha(verified.package.manifest.id),
    sha(canonicalFigPluginJson([verified.package.manifest, verified.artifactSha256]))
  )
const callsOf = (method: string): Call[] => plan.calls.filter((call) => call.method === method)
const textOf = async (id: string): Promise<string> => fs.readFile(recordPath(id), 'utf8')
/** The records named, as parts, in the order given. */
const recordParts = async (ids: string[]): Promise<HostRecordPart[]> => {
  const parts: HostRecordPart[] = []
  for (const id of ids) {
    const text = await textOf(id)
    parts.push({ name: path.basename(recordPath(id)), text, charged: Buffer.byteLength(text) })
  }
  return parts
}
/** Every record file under the root, as parts: what a host that lists the folder says. */
const allRecordParts = async (): Promise<HostRecordPart[]> => {
  const parts: HostRecordPart[] = []
  for (const name of (await fs.readdir(root)).sort()) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue
    const text = await fs.readFile(path.join(root, name), 'utf8')
    parts.push({ name, text, charged: Buffer.byteLength(text) })
  }
  return parts
}
/** Lists through the host, every record file on disk being a part. */
const listThrough = async (): Promise<ManagedList> => {
  plan.lists.length = 0
  plan.lists.push({ parts: await allRecordParts(), done: { truncated: false, stopped: null } })
  process.env[RUST_HOST_ENGINE_ENV] = 'rust'
  return store.listManaged()
}
/** Lists with the old code. */
const listOld = async (): Promise<ManagedList> => {
  process.env[RUST_HOST_ENGINE_ENV] = 'ts'
  return store.listManaged()
}

// The bridge asks the host only on Windows. The stand-in is TypeScript and runs on any system, so
// the file says it runs there: elsewhere the store would silently keep to the old code.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeAll(() => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' })
})
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform)
})

beforeEach(async () => {
  plan.calls.length = 0
  plan.reads.length = 0
  plan.verifies.length = 0
  plan.lists.length = 0
  plan.listGate = undefined
  plan.readGate = undefined
  const tmp = await fs.realpath(os.tmpdir())
  parent = await fs.mkdtemp(path.join(tmp, 'magicpot-figplugin-host-test-'))
  root = path.join(parent, 'center')
  store = new FigPluginCenterStore(() => root)
  host.client = standIn
  process.env[RUST_HOST_ENGINE_ENV] = 'rust'
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete process.env[RUST_HOST_ENGINE_ENV]
  await resetRustHostForTest()
  await fs.rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('the record read through the host', () => {
  it('reads the text through the host, without a budget', async () => {
    const verified = fixture('demo.figplugin')
    plan.verifies.push('real')
    await store.installVerifiedPackage(verified, 0, 'install')
    plan.calls.length = 0
    expect(await store.getManagedGeneration('demo.figplugin')).toBe(1)
    const read = callsOf('figplugin.readRecord')
    expect(read).toHaveLength(1)
    expect(read[0].params).toEqual({
      path: recordPath('demo.figplugin'),
      maxBytes: 8 * 1024 * 1024
    })
  })

  it('turns the two value answers of a record read into the old errors', async () => {
    const verified = fixture('demo.figplugin')
    plan.verifies.push('real')
    await store.installVerifiedPackage(verified, 0, 'install')
    plan.reads.length = 0
    plan.reads.push('timeout')
    await expect(store.getManagedGeneration('demo.figplugin')).rejects.toMatchObject({
      code: 'TIMEOUT'
    })
    plan.reads.length = 0
    plan.reads.push('budget')
    await expect(store.getManagedGeneration('demo.figplugin')).rejects.toMatchObject({
      code: 'IO_ERROR'
    })
  })
})

describe('the verification through the host', () => {
  it('hands the inventory over and returns the entry path when the host says ok', async () => {
    const verified = fixture('demo.figplugin')
    plan.verifies.push('real', 'real')
    await store.installVerifiedPackage(verified, 0, 'install')
    const entry = await store.getOwnedEntryPath({
      pluginId: 'demo.figplugin',
      expectedGeneration: 1
    })
    expect(entry).toBe(path.join(directory(verified), 'plugin/main.js'))
    const verify = callsOf('figplugin.verifyOwned').at(-1) as Call
    expect(verify.params).toMatchObject({
      directory: directory(verified),
      allowMissing: false,
      inventory: verified.package.files.map((file) => ({
        path: file.path,
        bytes: file.bytes,
        sha256: file.sha256
      }))
    })
    expect(verify.params.remainingMs as number).toBeGreaterThan(0)
    expect(verify.params.remainingMs as number).toBeLessThanOrEqual(30_000)
  })

  it('is INTEGRITY_FAILED for a changed file, TIMEOUT for a timeout, as with the old read', async () => {
    const verified = fixture('demo.figplugin')
    plan.verifies.push('real', 'real')
    await store.installVerifiedPackage(verified, 0, 'install')
    await fs.writeFile(path.join(directory(verified), 'assets/icon.txt'), 'changed')
    await expect(
      store.getOwnedEntryPath({ pluginId: 'demo.figplugin', expectedGeneration: 1 })
    ).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' })
    plan.verifies.length = 0
    plan.verifies.push('timeout')
    await expect(
      store.getOwnedEntryPath({ pluginId: 'demo.figplugin', expectedGeneration: 1 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('is redone by the old read, with the same deadline, when the answer is lost', async () => {
    const verified = fixture('demo.figplugin')
    plan.verifies.push('real', 'real')
    await store.installVerifiedPackage(verified, 0, 'install')
    const before = await fs.readFile(path.join(directory(verified), 'plugin/main.js'))
    plan.calls.length = 0
    plan.verifies.push('lost')
    const entry = await store.getOwnedEntryPath({
      pluginId: 'demo.figplugin',
      expectedGeneration: 1
    })
    expect(entry).toBe(path.join(directory(verified), 'plugin/main.js'))
    expect(callsOf('figplugin.verifyOwned')).toHaveLength(1)
    expect(await fs.readFile(path.join(directory(verified), 'plugin/main.js'))).toEqual(before)
  })

  it('still refuses a changed package after a lost answer: the old read verifies again and nothing is touched', async () => {
    const verified = fixture('demo.figplugin')
    plan.verifies.push('real', 'real')
    await store.installVerifiedPackage(verified, 0, 'install')
    const icon = path.join(directory(verified), 'assets/icon.txt')
    await fs.writeFile(icon, 'changed by someone')
    const before = await fs.readdir(directory(verified), { recursive: true })
    plan.verifies.push('lost')
    await expect(
      store.getOwnedEntryPath({ pluginId: 'demo.figplugin', expectedGeneration: 1 })
    ).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' })
    expect(await fs.readdir(directory(verified), { recursive: true })).toEqual(before)
    expect(await fs.readFile(icon, 'utf8')).toBe('changed by someone')
  })

  it('is done by the old read when the host cannot be used, and the error is the same', async () => {
    const verified = fixture('demo.figplugin')
    plan.verifies.push('real', 'real')
    await store.installVerifiedPackage(verified, 0, 'install')
    await fs.appendFile(path.join(directory(verified), 'plugin/main.js'), 'x')
    host.client = {
      call: () => Promise.reject(new RustHostUnavailableError('disabled'))
    }
    await expect(
      store.getOwnedEntryPath({ pluginId: 'demo.figplugin', expectedGeneration: 1 })
    ).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' })
  })
})

describe('the listing through the host', () => {
  // Listed in the order of their ids.
  const ids = ['alpha.figplugin', 'beta.figplugin', 'gamma.figplugin']
  const installThree = async (): Promise<void> => {
    for (const [index, id] of ids.entries()) {
      plan.verifies.push('real', 'real')
      await store.installVerifiedPackage(fixture(id), 0, `install-${index}`)
    }
    plan.calls.length = 0
  }

  it('replays the parts in order and asks once, with what is left of the deadline', async () => {
    await installThree()
    const parts = await recordParts(ids)
    plan.lists.push({ parts, done: { truncated: false, stopped: null } })
    const list = await store.listManaged()
    expect(list.items.map((item) => item.pluginId)).toEqual(ids)
    expect(list.truncated).toBe(false)
    expect(list.skippedRecords).toBe(0)
    expect(list.items[0]).toMatchObject({
      name: 'Demo alpha.figplugin',
      materialization: 'verified-package'
    })
    const asked = callsOf('figplugin.listRecords')
    expect(asked).toHaveLength(1)
    expect(asked[0].params).toMatchObject({ root, limit: 512, maxBytes: 16 * 1024 * 1024 })
    expect(asked[0].params.remainingMs as number).toBeGreaterThan(0)
    expect(asked[0].params.remainingMs as number).toBeLessThanOrEqual(10_000)
    // The records were read by the host alone: no record read of the store's own.
    expect(callsOf('figplugin.readRecord')).toHaveLength(0)
  })

  it('counts every record the host could not read as skipped, a vanished one too', async () => {
    await installThree()
    const parts = await recordParts(ids)
    plan.lists.push({
      parts: [
        parts[0],
        {
          name: `${'f'.repeat(64)}.json`,
          error: { kind: 'message', message: 'Unsafe file' },
          charged: 5
        },
        {
          name: `${'e'.repeat(64)}.json`,
          error: { kind: 'io', code: 'ENOENT', syscall: 'open', path: 'x' },
          charged: 0
        },
        parts[1]
      ],
      done: { truncated: false, stopped: null }
    })
    const list = await store.listManaged()
    expect(list.skippedRecords).toBe(2)
    expect(list.truncated).toBe(false)
    expect(list.items.map((item) => item.pluginId)).toEqual(['alpha.figplugin', 'beta.figplugin'])
  })

  it('looks at no part past 256 items, and marks the list truncated', async () => {
    await installThree()
    const [first] = await recordParts(['alpha.figplugin'])
    const many = Array.from({ length: 300 }, () => ({ ...first }))
    plan.lists.push({ parts: many, done: { truncated: false, stopped: null } })
    const list = await store.listManaged()
    expect(list.items).toHaveLength(256)
    expect(list.truncated).toBe(true)
  })

  it('looks at no part once the bytes the host charged have used the budget', async () => {
    await installThree()
    const parts = await recordParts(ids)
    // Small texts, but the host charges 8 MiB for each of the first two: the budget is spent.
    plan.lists.push({
      parts: [
        { ...parts[0], charged: 8 * 1024 * 1024 },
        { ...parts[1], charged: 8 * 1024 * 1024 },
        parts[2]
      ],
      done: { truncated: false, stopped: null }
    })
    const list = await store.listManaged()
    expect(list.items.map((item) => item.pluginId)).toEqual(ids.slice(0, 2))
    expect(list.truncated).toBe(true)
  })

  it('is truncated when the host stopped on budget or deadline, or found more names than it listed', async () => {
    await installThree()
    const [first] = await recordParts(['alpha.figplugin'])
    plan.lists.push({ parts: [first], done: { truncated: false, stopped: 'budget' } })
    expect((await store.listManaged()).truncated).toBe(true)
    plan.lists.push({ parts: [first], done: { truncated: false, stopped: 'deadline' } })
    expect((await store.listManaged()).truncated).toBe(true)
    plan.lists.push({ parts: [first], done: { truncated: true, stopped: null } })
    expect((await store.listManaged()).truncated).toBe(true)
  })

  it('is redone whole by the old loop when the answer is lost, without asking the host again', async () => {
    await installThree()
    const parts = await recordParts(ids)
    plan.lists.push({
      parts: [parts[0], parts[1], 'lost'],
      done: { truncated: false, stopped: null }
    })
    const list = await store.listManaged()
    expect(list.items.map((item) => item.pluginId)).toEqual(ids)
    expect(list.truncated).toBe(false)
    expect(list.skippedRecords).toBe(0)
    expect(callsOf('figplugin.listRecords')).toHaveLength(1)
    expect(callsOf('figplugin.readRecord')).toHaveLength(0)
  })

  it('starts over, not on top of the parts that came, when the host cannot be used after parts came', async () => {
    await installThree()
    const parts = await recordParts(ids)
    // Two parts came, then the bridge answers `too-large` for the request as a whole (a shape it
    // will not take): the old code lists from nothing.
    host.client = {
      call: async (method, params, onPart) => {
        if (method !== 'figplugin.listRecords') return standIn.call(method, params, onPart)
        plan.calls.push({ method, params: params as Record<string, unknown> })
        onPart?.(parts[0])
        onPart?.(parts[1])
        throw new RustHostUnavailableError('request-too-large')
      }
    }
    const list = await store.listManaged()
    expect(list.items.map((item) => item.pluginId)).toEqual(ids)
    expect(list.truncated).toBe(false)
    expect(list.skippedRecords).toBe(0)
  })

  it('answers at the deadline with what the old loop had reached after a lost answer, and adds nothing after', async () => {
    await installThree()
    plan.lists.push({ parts: ['lost'], done: { truncated: false, stopped: null } })
    // The old loop is held in its first record read when the ten seconds pass.
    const open = fs.open.bind(fs)
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(fs, 'open').mockImplementation((async (file: unknown, ...rest: unknown[]) => {
      if (String(file).endsWith('.json')) await gate
      return (open as (...args: unknown[]) => Promise<unknown>)(file, ...rest)
    }) as unknown as typeof fs.open)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const listing = store.listManaged()
    for (let turn = 0; turn < 500 && plan.calls.length === 0; turn++)
      await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(10_000)
    const atDeadline = await listing
    expect(atDeadline).toEqual({ items: [], truncated: true, skippedRecords: 0 })
    release()
    for (let turn = 0; turn < 100; turn++) await vi.advanceTimersByTimeAsync(1)
    expect(atDeadline.items).toEqual([])
    expect(atDeadline.truncated).toBe(true)
  })

  it('answers at the deadline with the items it had; a lost answer after that is redone under the deadline that passed, so nothing is read', async () => {
    await installThree()
    const parts = await recordParts(ids)
    plan.lists.push({
      parts: [parts[0], parts[1], 'lost'],
      done: { truncated: false, stopped: null }
    })
    let release: () => void = () => undefined
    plan.listGate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const listing = store.listManaged()
    // Two parts came when the ten seconds pass; the host is held before it is lost.
    for (let turn = 0; turn < 500 && callsOf('figplugin.listRecords').length === 0; turn++)
      await vi.advanceTimersByTimeAsync(1)
    await vi.advanceTimersByTimeAsync(10_000)
    const atDeadline = await listing
    expect(atDeadline.items.map((item) => item.pluginId)).toEqual(ids.slice(0, 2))
    expect(atDeadline.truncated).toBe(true)
    expect(atDeadline.skippedRecords).toBe(0)
    // Now the host is lost: the old code takes over under a deadline that has passed, and stops
    // before reading any record; the answer already given is not touched.
    // Under a deadline that passed the old loop stops before it even opens the root folder.
    const listed: string[] = []
    const opendir = fs.opendir.bind(fs)
    vi.spyOn(fs, 'opendir').mockImplementation(((folder: unknown, ...rest: unknown[]) => {
      listed.push(String(folder))
      return opendir(folder as never, ...(rest as never[]))
    }) as unknown as typeof fs.opendir)
    release()
    for (let turn = 0; turn < 300; turn++) await vi.advanceTimersByTimeAsync(1)
    expect(listed).toEqual([])
    expect(atDeadline.items.map((item) => item.pluginId)).toEqual(ids.slice(0, 2))
    expect(atDeadline.truncated).toBe(true)
  })

  it('that waits behind another use of the store past its ten seconds never asks the host', async () => {
    await installThree()
    plan.lists.push({ parts: await recordParts(ids), done: { truncated: false, stopped: null } })
    let release: () => void = () => undefined
    plan.readGate = new Promise<void>((resolve) => {
      release = resolve
    })
    plan.calls.length = 0
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const first = store.getManagedGeneration(ids[0])
    for (let turn = 0; turn < 500 && callsOf('figplugin.readRecord').length === 0; turn++)
      await vi.advanceTimersByTimeAsync(1)
    expect(callsOf('figplugin.readRecord')).toHaveLength(1)
    const listing = new FigPluginCenterStore(() => root).listManaged()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await listing).toEqual({ items: [], truncated: true, skippedRecords: 0 })
    release()
    expect(await first).toBe(1)
    for (let turn = 0; turn < 300; turn++) await vi.advanceTimersByTimeAsync(1)
    expect(callsOf('figplugin.listRecords')).toEqual([])
  })

  it('fails at once, not at the deadline, when a part is not of the expected shape', async () => {
    await installThree()
    plan.lists.push({ parts: ['shapeless'], done: { truncated: false, stopped: null } })
    const began = Date.now()
    await expect(store.listManaged()).rejects.toMatchObject({ code: 'IO_ERROR' })
    expect(Date.now() - began).toBeLessThan(2_000)
  })

  it('fails at once through the real bridge too, which rejects the request with what onPart threw', async () => {
    await installThree()
    const fixturePath = path.resolve(
      process.cwd(),
      'packages',
      'app',
      'src',
      'main',
      'rustHost',
      '__fixtures__',
      'rustHostFixture.mjs'
    )
    // A program of its own: the bridge looks for one before it starts anything, and a machine that
    // never built the real one has none.
    const program = path.join(parent, RUST_HOST_PROGRAM_NAME)
    await fs.writeFile(program, 'synthetic host program')
    await fs.writeFile(`${program}.sha256`, `${sha('synthetic host program')}\n`)
    setRustHostOptionsForTest({
      spawn: () => spawn(process.execPath, [fixturePath, 'bad-part']),
      candidates: () => [program],
      waitForStart: true
    })
    const actual = host.actual as { getRustHostClient: () => RustHostClient }
    host.client = actual.getRustHostClient()
    const began = Date.now()
    await expect(store.listManaged()).rejects.toMatchObject({ code: 'IO_ERROR' })
    expect(Date.now() - began).toBeLessThan(2_000)
  })
})

describe('records that are not in order', () => {
  /** What a record file holds, loosely: a test changes one thing of it. */
  type LooseRecord = {
    pluginId: string
    manifest: { id: string } | null
    removedManifest: { id: string } | null
    receipts: Array<Record<string, unknown>>
    config: unknown
    packageRecord: { artifactSha256: string; locationId: string }
    [key: string]: unknown
  }
  /** The good record under another id, changed the way `change` says, written as a record file. */
  const badRecord = async (
    id: string,
    change: (record: LooseRecord) => void,
    name = id
  ): Promise<void> => {
    const record = JSON.parse(await textOf('demo.figplugin')) as LooseRecord
    record.pluginId = id
    if (record.manifest) (record.manifest as { id: string }).id = id
    if (record.removedManifest) (record.removedManifest as { id: string }).id = id
    change(record)
    await fs.writeFile(recordPath(name), JSON.stringify(record))
  }
  const cases: Array<[string, (record: LooseRecord) => void, string?]> = [
    ['the file is named for another plugin', () => undefined, 'someone.figplugin'],
    [
      'the manifest names another plugin',
      (record) => void ((record.manifest as { id: string }).id = 'other.figplugin')
    ],
    ['a receipt key is repeated', (record) => void record.receipts.push({ ...record.receipts[0] })],
    [
      'the configuration is over the limit',
      (record) => void (record.config = { blob: 'x'.repeat(300_000) })
    ],
    [
      'the inventory hash is not the manifest’s',
      (record) => void (record.packageRecord.artifactSha256 = 'c'.repeat(64))
    ],
    ['a tombstone that has nothing to clean up', (record) => void (record.manifest = null)],
    [
      'the package sits somewhere else',
      (record) => void (record.packageRecord.locationId = 'd'.repeat(64))
    ]
  ]

  beforeEach(async () => {
    plan.verifies.push('real')
    await store.installVerifiedPackage(fixture('demo.figplugin'), 0, 'install')
    plan.calls.length = 0
  })

  it.each(cases)('%s is skipped, as the old code skips it', async (_name, change, name) => {
    await badRecord('bad.figplugin', change, name)
    const old = await listOld()
    expect(old.items.map((item) => item.pluginId)).toEqual(['demo.figplugin'])
    expect(old.skippedRecords).toBe(1)
    expect(old.truncated).toBe(false)
    const through = await listThrough()
    expect(through).toEqual(old)
    expect(callsOf('figplugin.listRecords')).toHaveLength(1)
  })

  it('a record that is not JSON is skipped, as the old code skips it', async () => {
    await fs.writeFile(recordPath('broken.figplugin'), 'not json at all')
    const old = await listOld()
    expect(old.skippedRecords).toBe(1)
    const through = await listThrough()
    expect(through).toEqual(old)
  })

  it('several of them at once count one each, as the old code does', async () => {
    await badRecord(
      'bad-one.figplugin',
      (record) => void ((record.manifest as { id: string }).id = 'x.figplugin')
    )
    await badRecord('bad-two.figplugin', () => undefined, 'elsewhere.figplugin')
    await fs.writeFile(recordPath('bad-three.figplugin'), '{')
    await badRecord(
      'bad-four.figplugin',
      (record) => void record.receipts.push({ ...record.receipts[0] })
    )
    const old = await listOld()
    expect(old.items.map((item) => item.pluginId)).toEqual(['demo.figplugin'])
    expect(old.skippedRecords).toBe(4)
    const through = await listThrough()
    expect(through).toEqual(old)
  })
})

describe('the other engines', () => {
  const ids = ['alpha.figplugin', 'beta.figplugin']

  beforeEach(async () => {
    delete process.env[RUST_HOST_ENGINE_ENV]
    for (const [index, id] of ids.entries()) {
      plan.verifies.push('real', 'real')
      await store.installVerifiedPackage(fixture(id), 0, `install-${index}`)
    }
    plan.calls.length = 0
  })

  it('ask the host nothing in the ts engine', async () => {
    const list = await store.listManaged()
    expect(list.items.map((item) => item.pluginId)).toEqual(ids)
    expect(await store.getOwnedEntryPath({ pluginId: ids[0], expectedGeneration: 1 })).toContain(
      'plugin'
    )
    expect(plan.calls).toEqual([])
  })

  it('answer with the TypeScript result in the shadow engine, whatever the host says', async () => {
    process.env[RUST_HOST_ENGINE_ENV] = 'shadow'
    plan.lists.push({ parts: [], done: { truncated: true, stopped: 'budget' } })
    plan.verifies.length = 0
    plan.verifies.push('timeout')
    const list = await store.listManaged()
    expect(list.items.map((item) => item.pluginId)).toEqual(ids)
    expect(list.truncated).toBe(false)
    expect(await store.getOwnedEntryPath({ pluginId: ids[0], expectedGeneration: 1 })).toContain(
      'plugin'
    )
    expect(callsOf('figplugin.listRecords')).toHaveLength(1)
    expect(callsOf('figplugin.verifyOwned').length).toBeGreaterThanOrEqual(1)
  })
})
