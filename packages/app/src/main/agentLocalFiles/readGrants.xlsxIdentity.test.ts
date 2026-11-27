import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import type { BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalFileReadGrants, type LocalDocumentExtractor } from './readGrants'
import { officeFixtures } from './documents/__fixtures__/officeFixtures'
import { makeZip } from './documents/__fixtures__/documentFixtures'
import { ZipXmlReader } from './documents/zipXmlReader'
import { extractOoxmlText } from './documents/ooxmlTextExtractor'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('fs')
vi.unmock('fs/promises')

const scope = { projectId: 'fixture-project', paneId: 'fixture-pane', sessionId: 'fixture-session' }
const sender = 19
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// Rebuild the passive workbook with valid CRCs; STORE makes equal-length edits equal-length ZIPs.
async function workbook(label: string, rows = 1) {
  const archive = new ZipXmlReader(officeFixtures().xlsx, { format: 'xlsx' })
  const parts: Array<Parameters<typeof makeZip>[0][number]> = []
  for (const { name } of archive.entries) {
    let data = Buffer.from(await archive.readAllowedPart(name)).toString('utf8')
    if (name === 'xl/worksheets/sheet1.xml') {
      const cells = Array.from(
        { length: rows },
        (_, i) =>
          `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>${label}-${i + 1}</t></is></c></row>`
      ).join('')
      data = data.replace(/<sheetData>.*?<\/sheetData>/s, `<sheetData>${cells}</sheetData>`)
    }
    parts.push({ name, data, compression: 'store' as const })
  }
  archive.close()
  return makeZip(parts)
}
let root: string, file: string, grants: LocalFileReadGrants, request: number
let duringParse: (() => Promise<void>) | undefined
const extract = vi.fn<LocalDocumentExtractor['extract']>()
const choose = () => grants.authorize(sender, scope, file, 'file')
const read = (id: string) =>
  grants.read(sender, scope, { grantId: id, requestId: `read-${++request}` })
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'owned-xlsx-identity-')))
  await fs.mkdir(path.join(root, 'selected'))
  file = path.join(root, 'selected', 'table.xlsx')
  duringParse = undefined
  request = 0
  extract.mockReset().mockImplementation(async ({ bytes, jobId, format }, signal) => {
    if (format !== 'xlsx') throw Error('Unexpected format')
    const parsed = await extractOoxmlText(bytes, jobId, format, { signal })
    expect(parsed.ok).toBe(true)
    await duringParse?.() // Real result exists; the grant has not accepted it yet.
    return parsed
  })
  grants = new LocalFileReadGrants({ extract, dispose: () => {} })
})
afterEach(async () => {
  vi.restoreAllMocks()
  grants.revoke(sender, scope, {})
  await fs.rm(root, { recursive: true, force: true })
})
async function select(label = 'before', rows = 1) {
  const bytes = await workbook(label, rows)
  await fs.writeFile(file, bytes)
  // Integral seconds can be restored exactly by utimes, even on NTFS. A same-size
  // rewrite below therefore cannot be rejected merely because mtimeMs was rounded.
  await fs.utimes(file, 1600000000, 1600000000)
  const { id } = await choose()
  return { id, bytes }
}
// Hook only the temporary workbook. All bytes and file identities come from the native handle.
function watchHandle(
  firstRead?: () => Promise<void>,
  drift?: { field: 'atime' | 'mtime' | 'ctime'; active: () => boolean },
  onOpen?: () => Promise<void>
) {
  const opened = fs.open
  let fired = false,
    observations = 0
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await opened(...args)
    if (args[0] !== file) return handle
    await onOpen?.()
    const readBytes = handle.read.bind(handle)
    vi.spyOn(handle, 'read').mockImplementation((async (
      ...args: Parameters<typeof handle.read>
    ) => {
      const result = await readBytes(...args)
      if (firstRead && !fired && result.bytesRead) {
        fired = true
        await firstRead()
      }
      return result
    }) as typeof handle.read)
    // utimes(atime) can also change ctime. Inject exactly one observed timestamp
    // on native bigint stats; never copy identity or timestamps between stat sources.
    const stat = handle.stat.bind(handle)
    vi.spyOn(handle, 'stat').mockImplementation(async (opts?: { bigint?: boolean }) => {
      const actual = await stat(opts)
      if (drift?.active() && opts?.bigint) {
        const field = drift.field
        const s = actual as BigIntStats
        observations++
        s[`${field}Ns`] += 2_000_000_000n
        s[`${field}Ms`] += 2000n
      }
      return actual
    })
    return handle
  })
  return () => {
    if (firstRead) expect(fired).toBe(true)
    if (drift) expect(observations).toBeGreaterThan(0)
  }
}

describe('XLSX grant: content identity through extraction', () => {
  it('reads unchanged native bytes twice with 600 actual worksheet rows and cell provenance', async () => {
    const { id, bytes } = await select('row', 600)
    for (let n = 0; n < 2; n++) {
      const { document } = await read(id)
      expect(document?.sourceSha256).toBe(digest(bytes))
      expect(
        document?.segments.filter((s) => s.locator.kind === 'xlsx-cell' && s.locator.sheet === 1)
      ).toHaveLength(600)
      expect(document?.segments).toContainEqual(
        expect.objectContaining({
          text: expect.stringContaining('row-600'),
          locator: { kind: 'xlsx-cell', sheet: 1, cell: 'A600' }
        })
      )
    }
  })
  it.each(['mtime', 'ctime'] as const)(
    'accepts a stable handle/path %s offset already present at selection',
    async (field) => {
      const observed = watchHandle(undefined, { field, active: () => true })
      const { id, bytes } = await select('row', 600)
      const result = await read(id)
      expect(result.document?.sourceSha256).toBe(digest(bytes))
      expect(result.content).toContain('row-600')
      observed()
      expect(extract).toHaveBeenCalledOnce()
    }
  )
  it('accepts a native touch after the first chunk without discarding a valid workbook', async () => {
    const { id, bytes } = await select('row', 600)
    const observed = watchHandle(() => fs.utimes(file, 1700000000, 1700000000))
    expect((await read(id)).document?.sourceSha256).toBe(digest(bytes))
    observed()
    expect(extract).toHaveBeenCalledOnce()
  })
  it('accepts an atime-only observation after a real read', async () => {
    const { id, bytes } = await select()
    let active = false
    const observed = watchHandle(
      async () => {
        active = true
      },
      { field: 'atime', active: () => active }
    )
    expect((await read(id)).document?.sourceSha256).toBe(digest(bytes))
    observed()
  })
  it.each(['same size', 'different size'])(
    'rejects %s edits after selection, then accepts only a fresh selection',
    async (shape) => {
      const { id, bytes } = await select()
      const replacement = await workbook(shape === 'same size' ? 'AFTERS' : 'AFTER-LONGER')
      expect(replacement.length === bytes.length).toBe(shape === 'same size')
      expect(digest(replacement)).not.toBe(digest(bytes))
      await fs.writeFile(file, replacement)
      // Prevent a coalesced native timestamp from making this fixture nondeterministic.
      await fs.utimes(file, 1700000000, 1700000000)
      await expect(read(id)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
      expect(extract).not.toHaveBeenCalled()
      const fresh = await choose()
      expect(fresh.id).not.toBe(id)
      const response = await read(fresh.id)
      expect(response.content).toContain(shape === 'same size' ? 'AFTERS-1' : 'AFTER-LONGER-1')
      expect(response.document?.sourceSha256).toBe(digest(replacement))
    }
  )
  it.each(['file replacement', 'parent replacement', 'parent junction', 'hard link'])(
    'refuses %s before parsing',
    async (attack) => {
      const { id, bytes } = await select()
      const parent = path.dirname(file),
        other = path.join(root, 'other')
      if (attack === 'file replacement') {
        await fs.rename(file, file + '.old')
        await fs.writeFile(file, bytes)
      }
      if (attack === 'parent replacement') {
        await fs.rename(parent, other)
        await fs.mkdir(parent)
        await fs.rename(path.join(other, 'table.xlsx'), file)
      }
      if (attack === 'parent junction') {
        await fs.rename(parent, other)
        await fs.symlink(other, parent, process.platform === 'win32' ? 'junction' : 'dir')
      }
      if (attack === 'hard link') await fs.link(file, path.join(root, 'other.xlsx'))
      await expect(read(id)).rejects.toMatchObject({
        code: expect.stringMatching(/^(FILE_CHANGED|PATH_DENIED)$/)
      })
      expect(extract).not.toHaveBeenCalled()
    }
  )
  it('accepts an exact selection with identical bytes touched before open', async () => {
    const { id, bytes } = await select()
    await fs.utimes(file, 1700000000, 1700000000)
    const result = await read(id)
    expect(result.document?.sourceSha256).toBe(digest(bytes))
    expect(extract).toHaveBeenCalledOnce()
  })
  it.each(['open', 'read'] as const)(
    'refuses an unwitnessed directory child touched during %s',
    async (phase) => {
      await fs.writeFile(file, await workbook('child', 600))
      const grant = await grants.authorize(sender, scope, path.dirname(file), 'directory')
      let touched = false
      const touch = async () => {
        await fs.utimes(file, 1700000000, 1700000000)
        touched = true
      }
      watchHandle(
        phase === 'read' ? touch : undefined,
        undefined,
        phase === 'open' ? touch : undefined
      )
      await expect(
        grants.read(sender, scope, {
          grantId: grant.id,
          relativePath: path.basename(file),
          requestId: `read-${++request}`
        })
      ).rejects.toMatchObject({ code: 'FILE_CHANGED' })
      expect(touched).toBe(true)
      expect(extract).not.toHaveBeenCalled()
    }
  )
  it.each(['selection', 'final verification'] as const)(
    'discards an unstable %s digest and closes the file without a second parse',
    async (phase) => {
      const bytes = await workbook('row', 600)
      await fs.writeFile(file, bytes)
      await fs.utimes(file, 1600000000, 1600000000)
      const grant = phase === 'final verification' ? await choose() : undefined
      let touched = false
      const opened = fs.open
      const closed = vi.fn()
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await opened(...args)
        if (args[0] !== file) return handle
        const readBytes = handle.read.bind(handle)
        const close = handle.close.bind(handle)
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          await close()
          closed()
        })
        vi.spyOn(handle, 'read').mockImplementation((async (
          ...args: Parameters<typeof handle.read>
        ) => {
          const read = await readBytes(...args)
          if (!touched && read.bytesRead && (phase === 'selection' || extract.mock.calls.length)) {
            touched = true
            // Same file and bytes, but the hash pass itself has not seen a stable version.
            await fs.utimes(file, 1700000000, 1700000000)
          }
          return read
        }) as typeof handle.read)
        return handle
      })
      await expect(grant ? read(grant.id) : choose()).rejects.toMatchObject({
        code: 'FILE_CHANGED'
      })
      expect(touched).toBe(true)
      expect(closed).toHaveBeenCalledOnce()
      expect(extract).toHaveBeenCalledTimes(phase === 'selection' ? 0 : 1)
    }
  )
  it('accepts a native parse-time utimes touch with proven identical bytes', async () => {
    const { id, bytes } = await select('row', 600)
    let touched = false
    duringParse = async () => {
      await fs.utimes(file, 1700000000, 1700000000)
      touched = true
    }
    const result = await read(id)
    expect(touched).toBe(true)
    expect(result.document?.sourceSha256).toBe(digest(bytes))
    expect(result.content).toContain('row-600')
  })
  for (const phase of ['open', 'read', 'parse'] as const) {
    it.each(['mtime', 'ctime'] as const)(
      `accepts isolated %s drift during ${phase} only for the originally selected bytes`,
      async (field) => {
        const { id, bytes } = await select('row', 600)
        let active = false
        const trip = async () => {
          active = true
        }
        const observed = watchHandle(
          phase === 'read' ? trip : undefined,
          {
            field,
            active: () => active
          },
          phase === 'open' ? trip : undefined
        )
        if (phase === 'parse') duringParse = trip
        expect((await read(id)).document?.sourceSha256).toBe(digest(bytes))
        expect(active).toBe(true)
        observed()
        expect(extract).toHaveBeenCalledOnce()
      }
    )
    it(`rejects a real same-size rewrite during ${phase}`, async () => {
      const { id, bytes } = await select('row', 600),
        replacement = await workbook('new', 600)
      expect(replacement.length).toBe(bytes.length)
      let mutated = false
      const before = await fs.stat(file, { bigint: true })
      const rewrite = async () => {
        await fs.writeFile(file, replacement)
        await fs.utimes(file, 1600000000, 1600000000)
        expect((await fs.stat(file, { bigint: true })).mtimeNs).toBe(before.mtimeNs)
        mutated = true
      }
      if (phase === 'open') watchHandle(undefined, undefined, rewrite)
      else if (phase === 'read') watchHandle(rewrite)
      else duringParse = rewrite
      await expect(read(id)).rejects.toMatchObject({ code: 'FILE_CHANGED' })
      expect(mutated).toBe(true)
      expect(extract).toHaveBeenCalledTimes(phase === 'parse' ? 1 : 0)
    })
  }
})
