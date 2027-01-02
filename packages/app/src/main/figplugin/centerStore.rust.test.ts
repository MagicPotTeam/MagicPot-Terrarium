// The figplugin center store against the real host program (first, read-only part of the service).
// It runs when the checkout has the program built (packages/runtime-assets/resources/bin/
// magicpot-host/, copied there from the merged build) and is skipped otherwise; with
// MAGICPOT_REQUIRE_RUST_HOST=1 a missing program fails the run instead. Every test makes sure the
// host answered: one that silently passed by the old code would prove nothing.
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { generateKeyPairSync, sign } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FigPluginManifestSchema, canonicalFigPluginJson } from '@shared/figplugin/manifest'
import {
  FIGPLUGIN_PACKAGE_FORMAT,
  FigPluginPackageSchema,
  canonicalFigPluginPackageIndex,
  getFigPluginPackageSigningPayload
} from '@shared/figplugin/package'
import { resetRustHostForTest, setRustHostOptionsForTest } from '../rustHost/rustHost'
import { RustHostLostError } from '../rustHost/types'
import type { RustHostProcessEvent } from '../rustHost/hostProcess'
import { RUST_HOST_ENGINE_ENV } from '../rustHost/engine'
import { verifyFigPluginPackage, type VerifiedFigPluginPackage } from './packageVerifier'
import { FigPluginCenterStore } from './centerStore'

// Around every call to the real client: the tests of an answer that never came, although the
// work was done, make the real call and then throw the lost error the bridge would see.
const lost = vi.hoisted(() => ({
  /** Per method: `after-answer` (done, then lost) or `first-part` (one part, then lost). */
  how: {} as Record<string, 'after-answer' | 'first-part'>,
  asked: [] as string[]
}))
vi.mock('../rustHost/rustHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../rustHost/rustHost')>()
  return {
    ...actual,
    getRustHostClient: () => {
      const client = actual.getRustHostClient()
      return {
        call: (
          method: string,
          params: Readonly<Record<string, unknown>>,
          onPart?: (value: unknown) => void
        ) => {
          lost.asked.push(method)
          const how = lost.how[method]
          if (how === 'after-answer')
            return client
              .call(method, params, onPart)
              .then(() => Promise.reject(new RustHostLostError()))
          if (how === 'first-part') {
            let parts = 0
            return client
              .call(method, params, (part) => {
                parts += 1
                if (parts === 1) onPart?.(part)
              })
              .then(() => Promise.reject(new RustHostLostError()))
          }
          return client.call(method, params, onPart)
        }
      }
    }
  }
})
// Real files: the program reads them itself.
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.setConfig({ testTimeout: 180_000 })

const builtAt = path.resolve(
  process.cwd(),
  'packages',
  'runtime-assets',
  'resources',
  'bin',
  'magicpot-host',
  'magicpot-host.exe'
)
const given = process.env.MAGICPOT_HOST_EXE
const source = given ? path.resolve(given) : builtAt
const built = fsSync.existsSync(source) && (given || fsSync.existsSync(`${source}.sha256`))
const required = process.env.MAGICPOT_REQUIRE_RUST_HOST === '1'

if (required && !built) {
  describe('the real host program', () => {
    it('is built, as MAGICPOT_REQUIRE_RUST_HOST=1 demands', () => {
      expect(built, `no ${source}`).toBe(true)
    })
  })
}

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

const directory = (verified: VerifiedFigPluginPackage, root: string): string =>
  path.join(
    root,
    'packages',
    sha(verified.package.manifest.id),
    sha(canonicalFigPluginJson([verified.package.manifest, verified.artifactSha256]))
  )

describe.skipIf(!built)('the figplugin center store on the real host program', () => {
  let parent: string
  let root: string
  let program: string
  let store: FigPluginCenterStore
  const events: RustHostProcessEvent[] = []
  const answered = (): number => events.filter((event) => event.type === 'answered').length
  const asked = (method: string): number => lost.asked.filter((name) => name === method).length
  const install = async (id: string, key: string): Promise<VerifiedFigPluginPackage> => {
    const verified = fixture(id)
    await store.installVerifiedPackage(verified, 0, key)
    return verified
  }

  beforeEach(async () => {
    events.length = 0
    lost.asked.length = 0
    lost.how = {}
    // The program with its digest beside it, wherever it was found: the bridge checks the two.
    const tmp = await fs.realpath(os.tmpdir())
    parent = await fs.mkdtemp(path.join(tmp, 'magicpot-figplugin-rust-test-'))
    root = path.join(parent, 'center')
    program = path.join(parent, 'magicpot-host.exe')
    await fs.copyFile(source, program)
    await fs.writeFile(`${program}.sha256`, `${sha(await fs.readFile(program))}\n`)
    store = new FigPluginCenterStore(() => root)
    process.env[RUST_HOST_ENGINE_ENV] = 'rust'
    setRustHostOptionsForTest({
      candidates: () => [program],
      // A test must never be answered `starting` and pass by the old code.
      waitForStart: true,
      report: (event) => {
        events.push(event)
      }
    })
  })

  afterEach(async () => {
    delete process.env[RUST_HOST_ENGINE_ENV]
    await resetRustHostForTest()
    await fs.rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('reads the record and verifies the owned folder through the host', async () => {
    const verified = await install('demo.figplugin', 'install')
    expect(answered()).toBeGreaterThan(0)
    expect(events.filter((event) => event.type === 'start-failed')).toEqual([])
    const entry = await store.getOwnedEntryPath({
      pluginId: 'demo.figplugin',
      expectedGeneration: 1
    })
    expect(entry).toBe(path.join(directory(verified, root), 'plugin/main.js'))
    expect(asked('figplugin.verifyOwned')).toBeGreaterThan(0)
    expect(asked('figplugin.readRecord')).toBeGreaterThan(0)
    expect(await store.getManagedGeneration('demo.figplugin')).toBe(1)
  })

  it('lists through the host exactly what the old loop lists', async () => {
    const ids = ['alpha.figplugin', 'beta.figplugin', 'gamma.figplugin']
    for (const [index, id] of ids.entries()) await install(id, `install-${index}`)
    const through = await store.listManaged()
    expect(asked('figplugin.listRecords')).toBe(1)
    expect(through.items.map((item) => item.pluginId)).toEqual(ids)
    expect(through.truncated).toBe(false)
    expect(through.skippedRecords).toBe(0)
    delete process.env[RUST_HOST_ENGINE_ENV]
    const before = lost.asked.length
    const old = await store.listManaged()
    expect(lost.asked.length).toBe(before)
    expect(through).toEqual(old)
  })

  it('refuses a changed file through the host with the same error as the old read', async () => {
    const verified = await install('demo.figplugin', 'install')
    await fs.appendFile(path.join(directory(verified, root), 'assets/icon.txt'), 'x')
    await expect(
      store.getOwnedEntryPath({ pluginId: 'demo.figplugin', expectedGeneration: 1 })
    ).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' })
  })

  it('is redone by the old read when the verification answer is lost, and still refuses a changed file', async () => {
    const verified = await install('demo.figplugin', 'install')
    lost.how['figplugin.verifyOwned'] = 'after-answer'
    const entry = await store.getOwnedEntryPath({
      pluginId: 'demo.figplugin',
      expectedGeneration: 1
    })
    expect(entry).toBe(path.join(directory(verified, root), 'plugin/main.js'))
    expect(events.filter((event) => event.type === 'lost')).toEqual([])

    const icon = path.join(directory(verified, root), 'assets/icon.txt')
    await fs.writeFile(icon, 'changed by someone')
    await expect(
      store.getOwnedEntryPath({ pluginId: 'demo.figplugin', expectedGeneration: 1 })
    ).rejects.toMatchObject({ code: 'INTEGRITY_FAILED' })
    expect(await fs.readFile(icon, 'utf8')).toBe('changed by someone')
    expect((await fs.readdir(path.join(root, 'packages'))).length).toBe(1)
  })

  it('is redone whole by the old loop when the listing is lost after its first part', async () => {
    const ids = ['alpha.figplugin', 'beta.figplugin', 'gamma.figplugin']
    for (const [index, id] of ids.entries()) await install(id, `install-${index}`)
    lost.how['figplugin.listRecords'] = 'first-part'
    const list = await store.listManaged()
    expect(list.items.map((item) => item.pluginId)).toEqual(ids)
    expect(list.truncated).toBe(false)
    expect(list.skippedRecords).toBe(0)
  })
})
