import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { scryptSync } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
import {
  CodexImageModelCooldownStore,
  imageCooldownScope,
  closeImageModelCooldownStores
} from './codexImageModelCooldownStore'

const roots: string[] = []
const fixture = (now: () => number) => {
  const root = mkdtempSync(path.join(tmpdir(), 'image-model-cooldown-'))
  roots.push(root)
  const file = path.join(root, 'cooldown.sqlite')
  return { file, store: () => new CodexImageModelCooldownStore(() => file, now) }
}
afterEach(() => {
  closeImageModelCooldownStores()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('MAIN image-model cooldown SQLite store', () => {
  it('derives the same slow scope asynchronously and coalesces concurrent callers', async () => {
    const args = ['async-endpoint', 'images-key', 'async-account', 'generation'] as const
    const pending = imageCooldownScope(...args)
    expect(imageCooldownScope(...args)).toBe(pending)
    const expected = scryptSync(
      JSON.stringify(['image_gen/v2', ...args]),
      'magicpot/image-cooldown-scope/v2',
      32
    ).toString('hex')
    expect(await pending).toBe(expected)
  })

  it('initializes a shared connection once per root and rolls back failed operations', () => {
    const { store } = fixture(() => 10)
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec')
    try {
      store().probe('s', 'm')
      store().rejected('s', 'm')
      store().probe('s', 'm')
      expect(exec.mock.calls.filter(([sql]) => sql.includes('CREATE TABLE'))).toHaveLength(1)
      expect(() => store().rejected('s', null as never)).toThrow()
      expect(store().probe('s', 'm').cooling).toBe(true)
    } finally {
      exec.mockRestore()
    }
  })

  it('persists isolated backend/account/model state across reopen; backoff grows and success clears', async () => {
    let now = 100_000
    const { file, store } = fixture(() => now)
    const a = await imageCooldownScope(
      'https://images.fixture/v1',
      'images-key',
      'synthetic-key',
      'generations:still'
    )
    const otherAccount = await imageCooldownScope(
      'https://images.fixture/v1',
      'images-key',
      'other-key',
      'generations:still'
    )
    const otherBackend = await imageCooldownScope(
      'https://other.fixture/v1',
      'images-key',
      'synthetic-key',
      'generations:still'
    )
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false)
    store().rejected(a, 'gpt-image-1')
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(true)
    expect(store().probe(otherAccount, 'gpt-image-1').cooling).toBe(false)
    expect(store().probe(otherBackend, 'gpt-image-1').cooling).toBe(false)
    expect(store().probe(a, 'gpt-image-2').cooling).toBe(false)
    now += 60_000
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false)
    store().rejected(a, 'gpt-image-1')
    now += 1_000
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(true) // second rejection = 2 minutes
    store().succeeded(a, 'gpt-image-1', store().probe(a, 'gpt-image-1').revision!)
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false)
    store().rejected(a, 'gpt-image-1')
    now += 60_000
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false) // success reset level to zero
    expect(readFileSync(file).includes(Buffer.from('synthetic-key'))).toBe(false)
  })

  it('never extends a deadline after wall clock rollback and caps exponential growth', async () => {
    let now = 10_000
    const { store } = fixture(() => now)
    const a = await imageCooldownScope('endpoint', 'images-key', 'account', 'generation')
    for (let n = 0; n < 10; n++) store().rejected(a, 'gpt-image-1')
    now += 31 * 60_000
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(true)
    now += 60_000
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false)
    store().rejected(a, 'gpt-image-1')
    now -= 60 * 60_000
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(true)
    now += 32 * 60_000 - 1
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(true)
    now++
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false)
    now -= 24 * 60 * 60_000
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false)
  })

  it('a late managed acceptance does not reset a newer rejection, even at the same clock tick', async () => {
    const { store } = fixture(() => 100)
    const scope = await imageCooldownScope('endpoint', 'images-key', 'account', 'generation')
    store().rejected(scope, 'gpt-image-1.5')
    const oldRevision = store().probe(scope, 'gpt-image-1.5').revision!
    store().rejected(scope, 'gpt-image-1.5')
    store().succeeded(scope, 'gpt-image-1.5', oldRevision)
    expect(store().probe(scope, 'gpt-image-1.5').cooling).toBe(true)
    expect(store().probe(scope, 'gpt-image-1').cooling).toBe(false)
  })

  it('serializes concurrent writers across independent SQLite connections', async () => {
    let now = 50_000
    const { store, file } = fixture(() => now)
    const a = await imageCooldownScope('endpoint', 'images-key', 'account', 'generation')
    const moduleUrl = pathToFileURL(
      path.resolve('packages/app/src/main/api/codexImageModelCooldownStore.ts')
    ).href
    const jobs = Array.from(
      { length: 3 },
      () =>
        new Promise<void>((resolve, reject) => {
          const worker = new Worker(
            `const { workerData: d } = require('node:worker_threads');
        import(d.moduleUrl).then(({ CodexImageModelCooldownStore }) =>
          new CodexImageModelCooldownStore(() => d.file, () => d.now).rejected(d.a, 'gpt-image-1'))`,
            {
              eval: true,
              execArgv: ['--experimental-transform-types'],
              workerData: { moduleUrl, file, now, a }
            }
          )
          worker.on('error', reject)
          worker.on('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`worker exit ${code}`))
          )
        })
    )
    await Promise.all(jobs)
    now += 4 * 60_000 - 1 // all three increments survived; no lost update
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(true)
    now++
    expect(store().probe(a, 'gpt-image-1').cooling).toBe(false)
  })

  it('closes idle file connections after the idle period and reopens cleanly on next use', () => {
    vi.useFakeTimers()
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec')
    const root = mkdtempSync(path.join(tmpdir(), 'image-model-cooldown-idle-'))
    const file = path.join(root, 'cooldown.sqlite')
    try {
      const store = new CodexImageModelCooldownStore(
        () => file,
        () => 10,
        5_000
      )
      store.rejected('scope-idle', 'gpt-image-1')
      vi.advanceTimersByTime(4_999)
      expect(store.probe('scope-idle', 'gpt-image-1').cooling).toBe(true)
      expect(exec.mock.calls.filter(([sql]) => sql.includes('CREATE TABLE'))).toHaveLength(1)

      vi.advanceTimersByTime(5_000)
      // Once the idle timer closes the handle, the file can be removed on Windows without EBUSY.
      rmSync(file, { force: true })
      expect(store.probe('scope-idle', 'gpt-image-1').cooling).toBe(false)
      expect(exec.mock.calls.filter(([sql]) => sql.includes('CREATE TABLE'))).toHaveLength(2)
    } finally {
      exec.mockRestore()
      closeImageModelCooldownStores()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
