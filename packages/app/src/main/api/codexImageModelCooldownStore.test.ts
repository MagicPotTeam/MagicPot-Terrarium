import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
import { CodexImageModelCooldownStore, imageCooldownScope } from './codexImageModelCooldownStore'

const roots: string[] = []
const fixture = (now: () => number) => {
  const root = mkdtempSync(path.join(tmpdir(), 'image-model-cooldown-'))
  roots.push(root)
  const file = path.join(root, 'cooldown.sqlite')
  return { file, store: () => new CodexImageModelCooldownStore(() => file, now) }
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('MAIN image-model cooldown SQLite store', () => {
  it('persists isolated backend/account/model state across reopen; backoff grows and success clears', () => {
    let now = 100_000
    const { file, store } = fixture(() => now)
    const a = imageCooldownScope(
      'https://images.fixture/v1',
      'images-key',
      'synthetic-key',
      'generations:still'
    )
    const otherAccount = imageCooldownScope(
      'https://images.fixture/v1',
      'images-key',
      'other-key',
      'generations:still'
    )
    const otherBackend = imageCooldownScope(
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

  it('never extends a deadline after wall clock rollback and caps exponential growth', () => {
    let now = 10_000
    const { store } = fixture(() => now)
    const a = imageCooldownScope('endpoint', 'images-key', 'account', 'generation')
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

  it('a late managed acceptance does not reset a newer rejection, even at the same clock tick', () => {
    const { store } = fixture(() => 100)
    const scope = imageCooldownScope('endpoint', 'images-key', 'account', 'generation')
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
    const a = imageCooldownScope('endpoint', 'images-key', 'account', 'generation')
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
})
