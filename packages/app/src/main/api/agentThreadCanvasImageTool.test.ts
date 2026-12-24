import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const h = vi.hoisted(() => ({ data: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: () => h.data,
    getAppPath: () => process.cwd(),
    isReady: () => true
  },
  webContents: { fromId: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() }
}))
vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => ({
    ...DEFAULT_BUILD_ENV,
    pathMap: { data: h.data, file: h.data, resources: '' }
  })
}))

import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import { resetChatMediaDirCacheForTests } from '../llmProxy/chatMediaDir'
import { threadImageOutputScope } from './agentThreadImageReview'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'
import {
  CANVAS_IMAGE_MAX_ATTACHMENTS,
  CANVAS_IMAGE_MAX_BYTES,
  CANVAS_IMAGE_TOOL_NAME,
  createAgentThreadCanvasImageTools
} from './agentThreadCanvasImageTool'

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'canvas-image-project',
  threadId: 'pane'
} as const
const conversationId = 'canvas-image-chat'
const scope = threadImageOutputScope(route, conversationId)

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const sha256File = async (file: string) => sha256(await fs.readFile(file))

let sharp: typeof import('sharp').default
const png = (seed = 1) =>
  sharp(Buffer.from([seed, 20, 30, 255, 1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255]), {
    raw: { width: 2, height: 2, channels: 4 }
  })
    .png()
    .toBuffer()

const gifBytes = (frames = 2) => {
  const header = Buffer.from('47494638396101000100800000000000ffffff', 'hex')
  const frame = Buffer.from('21f904000a0000002c0000000001000100000202440100', 'hex')
  return Buffer.concat([
    header,
    ...Array.from({ length: frames }, () => frame),
    Buffer.from([0x3b])
  ])
}

// A valid 1x1 PNG preceded by a huge tEXt chunk so the file is large but decodable.
const bigPng = async (size: number, fill: string) => {
  const base = await png(1)
  const payload = Buffer.from(`k\u0000${fill.repeat(Math.max(0, size - base.length - 20))}`)
  const chunk = Buffer.alloc(12 + payload.length)
  chunk.writeUInt32BE(payload.length, 0)
  chunk.write('tEXt', 4, 'latin1')
  payload.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + payload.length)) >>> 0, 8 + payload.length)
  const iend = base.length - 12
  return Buffer.concat([base.subarray(0, iend), chunk, base.subarray(iend)])
}

let workspace = ''
let outside = ''

const makeProvider = (
  overrides: Partial<Parameters<typeof createAgentThreadCanvasImageTools>[0]> = {}
) =>
  createAgentThreadCanvasImageTools({
    route,
    conversationId,
    signal: new AbortController().signal,
    resolveWorkspace: async () => workspace,
    assertInvocation: () => {},
    assertLive: () => {},
    ...overrides
  })

type Provider = ReturnType<typeof makeProvider>
const call = (
  provider: Provider,
  args: Record<string, unknown>,
  runId = 'run-1',
  toolCallId = 'tool-1'
) => provider.callTool(CANVAS_IMAGE_TOOL_NAME, args, { route, runId, toolCallId })
const publish = async (provider: Provider, receipt: unknown) => {
  await provider.acceptCompletedResult(receipt)
  return provider.completedAttachments()
}

beforeAll(async () => {
  sharp = (await import('sharp')).default
})
beforeEach(async () => {
  h.data = await fs.realpath(await createNodeTestArtifactDir('canvas-image-tool'))
  workspace = path.join(h.data, 'workspace')
  outside = path.join(h.data, 'outside')
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  resetChatMediaDirCacheForTests()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(h.data, { recursive: true, force: true })
})
afterAll(() => {
  vi.restoreAllMocks()
})

describe('canvas_image provider', () => {
  it('lists exactly canvas_image with one strict path parameter', () => {
    const provider = makeProvider()
    const tools = provider.listTools()
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe('canvas_image')
    expect(tools[0].description).toContain('display-only')
    expect(tools[0].description).toContain('never edits the design canvas')
    expect(tools[0].inputSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } },
      required: ['path']
    })
    expect(provider.completedAttachments()).toEqual([])
  })

  it('publishes one workspace image as a display-only attachment with a short receipt', async () => {
    const bytes = await png(1)
    await fs.mkdir(path.join(workspace, 'docs'))
    await fs.writeFile(path.join(workspace, 'docs', 'pic.png'), bytes)
    const provider = makeProvider()
    const receipt = await call(provider, { path: 'docs/pic.png' })
    expect(receipt.content).toBe(`Canvas: docs/pic.png (${Math.floor(bytes.length / 1024)}KB, png)`)
    expect(receipt.metadata?.source).toBe('agent-thread-canvas-image')
    const media = receipt.metadata?.media as Record<string, unknown>
    expect(media.mimeType).toBe('image/png')
    expect(media.originalFileName).toBe('canvas-image.png')
    expect(media.sha256).toBe(sha256(bytes))
    expect(media.relativePath).toBe(
      `user-output/${scope}/originals/${sha256(bytes).slice(0, 2)}/${sha256(bytes)}.png`
    )
    expect(provider.completedAttachments()).toEqual([])
    const completed = await publish(provider, receipt)
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      sizeBytes: bytes.length,
      fileName: 'canvas-image.png',
      metadata: { source: 'canvas_image', displayOnly: true }
    })
    expect(completed[0].url).toMatch(/^local-media:\/\//)
    expect(completed[0].media).toMatchObject({ kind: 'managed', sha256: sha256(bytes) })
    const stored = path.join(h.data, '.chat_media', media.relativePath as string)
    expect(await sha256File(stored)).toBe(sha256(bytes))
    await publish(provider, receipt)
    expect(provider.completedAttachments()).toHaveLength(1)
  })

  it('accepts absolute paths inside the workspace and refuses outside or malformed paths', async () => {
    const bytes = await png(1)
    await fs.writeFile(path.join(workspace, 'abs.png'), bytes)
    await fs.writeFile(path.join(outside, 'secret.png'), bytes)
    const provider = makeProvider()
    const absolute = path.join(workspace, 'abs.png')
    // Windows paths are case-insensitive: the upper-cased absolute must still resolve to the file.
    const receipt = await call(provider, {
      path: process.platform === 'win32' ? absolute.toUpperCase() : absolute
    })
    expect(receipt.content.startsWith('Canvas: ')).toBe(true)
    await expect(call(provider, { path: '../outside/secret.png' })).rejects.toThrow(
      'outside this thread workspace'
    )
    await expect(call(provider, { path: 'docs/../../outside/secret.png' })).rejects.toThrow(
      'outside this thread workspace'
    )
    await expect(call(provider, { path: path.join(outside, 'secret.png') })).rejects.toThrow(
      'outside this thread workspace'
    )
    for (const bad of [
      'a\u0000b.png',
      'a\u0007b.png',
      '\\\\server\\share\\pic.png',
      '\\\\?\\C:\\pic.png',
      'C:pic.png'
    ])
      await expect(call(provider, { path: bad })).rejects.toThrow('not a valid workspace path')
    for (const bad of ['', 'x'.repeat(4097)])
      await expect(call(provider, { path: bad })).rejects.toThrow('Invalid canvas_image arguments')
    await expect(call(provider, { path: 'missing.png' })).rejects.toThrow('does not exist')
    for (const foreign of ['/etc/pic.png', 'C:\\Windows\\pic.png', '/tmp/pic.png'])
      await expect(call(provider, { path: foreign })).rejects.toThrow(
        /outside this thread workspace|not a valid workspace path/
      )
    await fs.mkdir(path.join(workspace, 'dir.png'))
    await expect(call(provider, { path: 'dir.png' })).rejects.toThrow('is not a regular file')
    await expect(call(provider, { path: 5 })).rejects.toThrow('Invalid canvas_image arguments')
    await expect(call(provider, { path: 'abs.png', extra: true })).rejects.toThrow(
      'Invalid canvas_image arguments'
    )
    await expect(call(provider, {})).rejects.toThrow('Invalid canvas_image arguments')
  })

  it('requires a recognised extension and lets the decoded bytes pick the format', async () => {
    const pngBytes = await png(1)
    await fs.writeFile(path.join(workspace, 'notype.bmp'), pngBytes)
    await fs.writeFile(path.join(workspace, 'note.txt'), pngBytes)
    await fs.writeFile(path.join(workspace, 'plain'), pngBytes)
    await fs.writeFile(path.join(workspace, 'mismatch.jpg'), pngBytes)
    await fs.writeFile(path.join(workspace, 'UPPER.JPG'), pngBytes)
    await fs.writeFile(path.join(workspace, 'mismatch-png.gif'), gifBytes(1))
    const provider = makeProvider()
    for (const file of ['notype.bmp', 'note.txt', 'plain'])
      await expect(call(provider, { path: file })).rejects.toThrow('accepts only')
    const asPng = await call(provider, { path: 'mismatch.jpg' })
    expect(asPng.content).toContain(', png)')
    expect((asPng.metadata?.media as Record<string, unknown>).originalFileName).toBe(
      'canvas-image.png'
    )
    const upper = await call(provider, { path: 'UPPER.JPG' })
    expect(upper.content).toBe(`Canvas: UPPER.JPG (${Math.floor(pngBytes.length / 1024)}KB, png)`)
    expect((upper.metadata?.media as Record<string, unknown>).mimeType).toBe('image/png')
    const asGif = await call(provider, { path: 'mismatch-png.gif' })
    expect(asGif.content).toContain(', gif)')
    expect((asGif.metadata?.media as Record<string, unknown>).originalFileName).toBe(
      'canvas-image.gif'
    )
    const completed = (await publish(provider, asPng)).concat(await publish(provider, asGif))
    expect(completed.map((item) => item.mimeType)).toEqual(['image/png', 'image/png', 'image/gif'])
    expect(
      provider.completedAttachments().filter((item) => item.mimeType === 'image/gif')
    ).toHaveLength(1)
  })

  it('rejects oversize files before opening them', async () => {
    const huge = path.join(workspace, 'huge.png')
    await fs.writeFile(huge, 'x')
    await fs.truncate(huge, CANVAS_IMAGE_MAX_BYTES + 1)
    const provider = makeProvider()
    const spy = vi.spyOn(fs, 'open')
    await expect(call(provider, { path: 'huge.png' })).rejects.toThrow('exceeds the 20 MB limit')
    expect(spy.mock.calls.some(([target]) => String(target) === huge)).toBe(false)
  })

  it('rejects invalid bytes and structurally valid files the codec cannot decode', async () => {
    await fs.writeFile(path.join(workspace, 'text.png'), 'hello plain text')
    await fs.writeFile(path.join(workspace, 'trunc.png'), (await png(1)).subarray(0, 30))
    const provider = makeProvider()
    await expect(call(provider, { path: 'text.png' })).rejects.toThrow(
      'is not a valid PNG, JPEG, GIF or WebP image'
    )
    await expect(call(provider, { path: 'trunc.png' })).rejects.toThrow(
      'is not a valid PNG, JPEG, GIF or WebP image'
    )
    const corrupt = Buffer.from(await png(1))
    let offset = 8
    while (offset + 12 <= corrupt.length) {
      const length = corrupt.readUInt32BE(offset)
      if (corrupt.toString('latin1', offset + 4, offset + 8) === 'IDAT') {
        corrupt.fill(0xff, offset + 8, offset + 8 + length)
        corrupt.writeUInt32BE(
          crc32(corrupt.subarray(offset + 4, offset + 8 + length)) >>> 0,
          offset + 8 + length
        )
        break
      }
      offset += 12 + length
    }
    await fs.writeFile(path.join(workspace, 'corrupt.png'), corrupt)
    await expect(call(provider, { path: 'corrupt.png' })).rejects.toThrow('could not be decoded')
  })

  it('accepts single-frame and animated GIFs (shared structural limits)', async () => {
    await fs.writeFile(path.join(workspace, 'one.gif'), gifBytes(1))
    await fs.writeFile(path.join(workspace, 'many.gif'), gifBytes(2))
    const provider = makeProvider()
    const one = await call(provider, { path: 'one.gif' })
    const many = await call(provider, { path: 'many.gif' })
    expect(one.content).toContain(', gif)')
    expect(many.content).toContain(', gif)')
    await publish(provider, one)
    await publish(provider, many)
    const completed = provider.completedAttachments()
    expect(completed).toHaveLength(2)
    expect(completed.every((item) => item.mimeType === 'image/gif')).toBe(true)
  })

  it('refuses symlinked files and a file swapped to a link before the open', async (ctx) => {
    const bytes = await png(1)
    await fs.writeFile(path.join(outside, 'secret.png'), bytes)
    await fs.writeFile(path.join(workspace, 'real.png'), bytes)
    try {
      await fs.symlink(path.join(workspace, 'real.png'), path.join(workspace, 'link.png'))
    } catch {
      ctx.skip()
      return
    }
    const provider = makeProvider()
    await expect(call(provider, { path: 'link.png' })).rejects.toThrow('must not be a link')
    const target = path.join(workspace, 'swap.png')
    await fs.writeFile(target, bytes)
    const realOpen = fs.open.bind(fs)
    let swapped = false
    let linked = false
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (file, flags) => {
      if (!swapped && String(file) === target) {
        swapped = true
        await fs.rm(target, { force: true })
        try {
          await fs.symlink(path.join(outside, 'secret.png'), target)
          linked = true
        } catch {
          /* link privilege missing: the open then fails and nothing is read either */
        }
      }
      return realOpen(file as never, flags as never)
    })
    await expect(call(provider, { path: 'swap.png' })).rejects.toThrow()
    spy.mockRestore()
    expect(swapped).toBe(true)
    if (!linked) {
      ctx.skip()
      return
    }
    expect(provider.completedAttachments()).toEqual([])
    const originals = path.join(h.data, '.chat_media', 'user-output', scope, 'originals')
    await expect(fs.stat(originals)).rejects.toThrow()
  })

  it('reads the source once and imports exactly the validated bytes, never reopening it', async () => {
    const bytes = await png(1)
    const file = path.join(workspace, 'once.png')
    await fs.writeFile(file, bytes)
    const provider = makeProvider()
    const spy = vi.spyOn(fs, 'open')
    const receipt = await call(provider, { path: 'once.png' })
    const sourceOpens = spy.mock.calls.filter(([target]) => String(target) === file)
    expect(sourceOpens).toHaveLength(1)
    await fs.writeFile(file, await png(9))
    const completed = await publish(provider, receipt)
    expect(completed[0].media).toMatchObject({ sha256: sha256(bytes), sizeBytes: bytes.length })
    const stored = path.join(
      h.data,
      '.chat_media',
      `user-output/${scope}/originals/${sha256(bytes).slice(0, 2)}/${sha256(bytes)}.png`
    )
    expect(await sha256File(stored)).toBe(sha256(bytes))
  })

  it('restores a replayed receipt after the source is gone without reading or importing again', async () => {
    const bytes = await png(3)
    const file = path.join(workspace, 'gone.png')
    await fs.writeFile(file, bytes)
    const first = makeProvider()
    const receipt = await call(first, { path: 'gone.png' })
    await fs.rm(file)
    const replay = makeProvider()
    const spy = vi.spyOn(fs, 'open')
    await replay.acceptCompletedResult(receipt)
    await replay.acceptCompletedResult(receipt)
    const completed = replay.completedAttachments()
    expect(completed).toHaveLength(1)
    expect(completed[0].metadata).toEqual({ source: 'canvas_image', displayOnly: true })
    expect(completed[0].media).toMatchObject({ sha256: sha256(bytes) })
    expect(spy.mock.calls.some(([target]) => String(target).startsWith(workspace))).toBe(false)
  })

  it('rejects tampered receipts, wrong scopes and content that is not a receipt', async () => {
    const bytes = await png(2)
    await fs.writeFile(path.join(workspace, 'tamper.png'), bytes)
    const provider = makeProvider()
    const receipt = await call(provider, { path: 'tamper.png' })
    const metadata = receipt.metadata as Record<string, unknown>
    const media = metadata.media as Record<string, unknown>
    const otherScope = threadImageOutputScope(route, 'other-chat')
    const tampered: unknown[] = [
      { ...receipt, content: 'not a receipt' },
      { ...receipt, content: 'Canvas: ' + 'x'.repeat(17 * 1024) },
      { ...receipt, metadata: { ...metadata, source: 'other-source' } },
      { ...receipt, metadata: { ...metadata, media: undefined } },
      {
        ...receipt,
        metadata: {
          ...metadata,
          media: {
            ...media,
            relativePath: `user-output/${otherScope}/originals/${media.sha256}/x.png`
          }
        }
      },
      { ...receipt, metadata: { ...metadata, media: { ...media, kind: 'project-asset' } } },
      { ...receipt, metadata: { ...metadata, media: { ...media, originalFileName: 'other.png' } } },
      {
        ...receipt,
        metadata: { ...metadata, media: { ...media, sizeBytes: CANVAS_IMAGE_MAX_BYTES + 1 } }
      },
      { ...receipt, metadata: { ...metadata, media: { ...media, status: 'pending' } } },
      null
    ]
    for (const value of tampered)
      await expect(provider.acceptCompletedResult(value)).rejects.toMatchObject({
        code: 'CANVAS_IMAGE_RESULT_RESTORE_FAILED'
      })
    expect(provider.completedAttachments()).toEqual([])
  })

  it('stops without completion on abort, revocation and a changed workspace', async () => {
    const bytes = await png(1)
    await fs.writeFile(path.join(workspace, 'stop.png'), bytes)
    const abort = new AbortController()
    const aborted = makeProvider({ signal: abort.signal })
    abort.abort(new Error('stopped'))
    await expect(call(aborted, { path: 'stop.png' })).rejects.toThrow('stopped')
    expect(aborted.completedAttachments()).toEqual([])

    let roots = 0
    const changed = makeProvider({
      resolveWorkspace: async () => {
        roots += 1
        return roots === 1 ? workspace : outside
      }
    })
    await expect(call(changed, { path: 'stop.png' })).rejects.toThrow('workspace changed')
    expect(changed.completedAttachments()).toEqual([])

    let lives = 0
    const revoked = makeProvider({
      assertLive: () => {
        lives += 1
        if (lives > 2) throw new Error('Agent thread request has ended.')
      }
    })
    await expect(call(revoked, { path: 'stop.png' })).rejects.toThrow(
      'Agent thread request has ended'
    )
    expect(revoked.completedAttachments()).toEqual([])

    const unbound = makeProvider({ resolveWorkspace: async () => '' })
    await expect(call(unbound, { path: 'stop.png' })).rejects.toThrow('bound thread workspace')

    const receipt = await call(makeProvider(), { path: 'stop.png' })
    const restoreAbort = new AbortController()
    const restoring = makeProvider({ signal: restoreAbort.signal })
    restoreAbort.abort(new Error('restore stopped'))
    await expect(restoring.acceptCompletedResult(receipt)).rejects.toThrow('restore stopped')
    expect(restoring.completedAttachments()).toEqual([])
  })

  it('refuses a call for another tool name, route or workspace-less turn', async () => {
    await fs.writeFile(path.join(workspace, 'pic.png'), await png(1))
    const provider = makeProvider()
    await expect(
      provider.callTool('image_gen', { path: 'pic.png' }, { route, runId: 'run-1' })
    ).rejects.toThrow('outside this Agent thread')
    await expect(
      provider.callTool(
        CANVAS_IMAGE_TOOL_NAME,
        { path: 'pic.png' },
        { route: { ...route, threadId: 'other' }, runId: 'run-1' }
      )
    ).rejects.toThrow('outside this Agent thread')
    const failing = makeProvider({
      resolveWorkspace: async () => {
        throw new Error('General requires a live workspace binding.')
      }
    })
    await expect(call(failing, { path: 'pic.png' })).rejects.toThrow('live workspace binding')
  })

  it('enforces the 16-attachment request cap and dedupes identical references', async () => {
    const provider = makeProvider()
    for (let index = 0; index < CANVAS_IMAGE_MAX_ATTACHMENTS; index++) {
      await fs.writeFile(path.join(workspace, `pic-${index}.png`), await png(index + 1))
      const receipt = await call(provider, { path: `pic-${index}.png` }, `run-${index}`)
      await provider.acceptCompletedResult(receipt)
    }
    expect(provider.completedAttachments()).toHaveLength(CANVAS_IMAGE_MAX_ATTACHMENTS)
    // Repeating an already published reference is deduplicated and not blocked by the cap.
    const repeat = await call(provider, { path: 'pic-0.png' }, 'run-repeat')
    expect(repeat.content).toContain('Canvas: pic-0.png')
    await provider.acceptCompletedResult(repeat)
    expect(provider.completedAttachments()).toHaveLength(CANVAS_IMAGE_MAX_ATTACHMENTS)
    await fs.writeFile(path.join(workspace, 'extra.png'), await png(99))
    await expect(call(provider, { path: 'extra.png' })).rejects.toThrow('at most 16 images')
    const fresh = makeProvider()
    const first = await call(fresh, { path: 'pic-0.png' })
    await fresh.acceptCompletedResult(first)
    await fresh.acceptCompletedResult(first)
    expect(fresh.completedAttachments()).toHaveLength(1)
  })

  it('never publishes after a workspace switch during import or restore', async () => {
    const bytes = await png(4)
    await fs.writeFile(path.join(workspace, 'switch.png'), bytes)
    let importCalls = 0
    const switchingImport = makeProvider({
      resolveWorkspace: async () => {
        importCalls += 1
        return importCalls <= 3 ? workspace : outside
      }
    })
    await expect(call(switchingImport, { path: 'switch.png' })).rejects.toThrow(
      'workspace changed during the call'
    )
    expect(switchingImport.completedAttachments()).toEqual([])

    const receipt = await call(makeProvider(), { path: 'switch.png' })
    let restoreCalls = 0
    const switchingRestore = makeProvider({
      resolveWorkspace: async () => {
        restoreCalls += 1
        return restoreCalls === 1 ? workspace : outside
      }
    })
    await expect(switchingRestore.acceptCompletedResult(receipt)).rejects.toMatchObject({
      code: 'CANVAS_IMAGE_RESULT_RESTORE_FAILED'
    })
    expect(switchingRestore.completedAttachments()).toEqual([])
  })

  it('does not publish a saved receipt after the workspace switched before acceptance started', async () => {
    await fs.writeFile(path.join(workspace, 'switched.png'), await png(6))
    let active = workspace
    const provider = makeProvider({ resolveWorkspace: async () => active })
    const receipt = await call(provider, { path: 'switched.png' })
    // The source call finished under A; the durable commit can wait, and the binding is B now.
    active = outside
    await expect(provider.acceptCompletedResult(receipt)).rejects.toMatchObject({
      code: 'CANVAS_IMAGE_RESULT_RESTORE_FAILED'
    })
    expect(provider.completedAttachments()).toEqual([])
    // The same provider stays pinned to A: a fresh call under B fails before source IO or import.
    await fs.writeFile(path.join(outside, 'other.png'), await png(8))
    const openSpy = vi.spyOn(fs, 'open')
    await expect(call(provider, { path: 'other.png' })).rejects.toThrow('workspace changed')
    expect(openSpy.mock.calls.filter(([target]) => String(target).startsWith(outside))).toEqual([])
    expect(provider.completedAttachments()).toEqual([])
  })

  it('refuses acceptance when the general lease revokes its workspace before acceptance started', async () => {
    await fs.writeFile(path.join(workspace, 'leased.png'), await png(7))
    let leaseLive = true
    const provider = makeProvider({
      resolveWorkspace: async () => {
        if (!leaseLive) throw new Error('General workspace binding changed.')
        return workspace
      }
    })
    const receipt = await call(provider, { path: 'leased.png' })
    leaseLive = false
    await expect(provider.acceptCompletedResult(receipt)).rejects.toMatchObject({
      code: 'CANVAS_IMAGE_RESULT_RESTORE_FAILED'
    })
    expect(provider.completedAttachments()).toEqual([])
  })

  it('checks liveness again right after opening the handle and before reading', async () => {
    await fs.writeFile(path.join(workspace, 'late.png'), await png(5))
    const abort = new AbortController()
    const provider = makeProvider({ signal: abort.signal })
    const realOpen = fs.open.bind(fs)
    const spy = vi.spyOn(fs, 'open').mockImplementation(async (file, flags) => {
      const handle = await realOpen(file as never, flags as never)
      if (String(file).endsWith('late.png')) abort.abort(new Error('stopped after open'))
      return handle
    })
    await expect(call(provider, { path: 'late.png' })).rejects.toThrow('stopped after open')
    spy.mockRestore()
    expect(provider.completedAttachments()).toEqual([])
    const originals = path.join(h.data, '.chat_media', 'user-output', scope, 'originals')
    await expect(fs.stat(originals)).rejects.toThrow()
  })

  it('accepts EXIF-rotated stills without rotating or re-encoding the imported bytes', async () => {
    const provider = makeProvider()
    const raw = Buffer.alloc(5 * 3 * 4, 180)
    const cases = [
      ['jpeg', [1, 2, 3, 4, 5, 6, 7, 8]],
      ['webp', [1, 6, 8]],
      ['png', [1, 6, 8]]
    ] as const
    let accepted = 0
    for (const [format, orientations] of cases) {
      for (const orientation of orientations) {
        const base = sharp(raw, { raw: { width: 5, height: 3, channels: 4 } })
        const buffer = await (
          format === 'jpeg' ? base.jpeg() : format === 'webp' ? base.webp() : base.png()
        )
          .withMetadata({ orientation })
          .toBuffer()
        const name = `exif-${format}-${orientation}.${format === 'jpeg' ? 'jpg' : format}`
        await fs.writeFile(path.join(workspace, name), buffer)
        const receipt = await call(provider, { path: name })
        expect(receipt.content).toContain(`, ${format === 'jpeg' ? 'jpg' : format})`)
        const completed = await publish(provider, receipt)
        const item = completed.find((entry) => entry.media?.sha256 === sha256(buffer))
        expect(item, `${format} orientation ${orientation}`).toBeTruthy()
        expect(item!.sizeBytes).toBe(buffer.length)
        const stored = path.join(
          h.data,
          '.chat_media',
          (item!.media as { relativePath: string }).relativePath
        )
        expect(await sha256File(stored)).toBe(sha256(buffer))
        expect(completed.filter((entry) => entry.media?.sha256 === sha256(buffer))).toHaveLength(1)
        accepted += 1
      }
    }
    expect(accepted).toBe(14)
  })

  it('publishes a long Unicode input path whose receipt exceeds 8192 UTF-8 bytes after lexical normalization', async () => {
    const bytes = await png(1)
    await fs.writeFile(path.join(workspace, 'pic.png'), bytes)
    // Each hop is a real component (70 CJK = 210 bytes, under POSIX NAME_MAX) cancelled by '..'
    // when path.resolve normalizes before any filesystem access; the input alone is > 8192 UTF-8
    // bytes while staying within the 4096-character path limit.
    const hop = `${'图'.repeat(70)}${path.sep}..${path.sep}`
    const input = `${hop.repeat(39)}pic.png`
    expect(Buffer.byteLength(input, 'utf8')).toBeGreaterThan(8192)
    expect(input.length).toBeLessThanOrEqual(4096)
    const provider = makeProvider()
    const receipt = await call(provider, { path: input })
    expect(Buffer.byteLength(receipt.content as string, 'utf8')).toBeGreaterThan(8192)
    expect(receipt.content).toBe(`Canvas: ${input} (${Math.floor(bytes.length / 1024)}KB, png)`)
    const completed = await publish(provider, receipt)
    expect(completed).toHaveLength(1)
    expect(completed[0].media).toMatchObject({ sha256: sha256(bytes) })
    const replay = makeProvider()
    await replay.acceptCompletedResult(receipt)
    expect(replay.completedAttachments()).toHaveLength(1)
    const stored = path.join(
      h.data,
      '.chat_media',
      (completed[0].media as { relativePath: string }).relativePath
    )
    expect(await sha256File(stored)).toBe(sha256(bytes))
  })

  it('publishes an in-root deep nested Unicode path whose receipt exceeds 8192 UTF-8 bytes (Windows long path)', async (ctx) => {
    if (process.platform !== 'win32') {
      ctx.skip(
        'A real 3000-CJK-character nested path exceeds POSIX PATH_MAX/NAME_MAX; this host fixture runs on Windows only.'
      )
      return
    }
    const segments: string[] = []
    for (let remaining = 3000; remaining > 0; remaining -= 200)
      segments.push('图'.repeat(Math.min(200, remaining)))
    const relative = [...segments, '图.png'].join(path.sep)
    await fs.mkdir(path.join(workspace, ...segments), { recursive: true })
    const bytes = await png(1)
    await fs.writeFile(path.join(workspace, relative), bytes)
    const provider = makeProvider()
    const receipt = await call(provider, { path: relative })
    expect(Buffer.byteLength(receipt.content as string, 'utf8')).toBeGreaterThan(8192)
    expect(receipt.content).toBe(`Canvas: ${relative} (${Math.floor(bytes.length / 1024)}KB, png)`)
    const completed = await publish(provider, receipt)
    expect(completed).toHaveLength(1)
    expect(completed[0].media).toMatchObject({ sha256: sha256(bytes) })
    const replay = makeProvider()
    await replay.acceptCompletedResult(receipt)
    expect(replay.completedAttachments()).toHaveLength(1)
    const stored = path.join(
      h.data,
      '.chat_media',
      (completed[0].media as { relativePath: string }).relativePath
    )
    expect(await sha256File(stored)).toBe(sha256(bytes))
  })

  it('rejects a path just over the 4096-character limit before any source IO', async () => {
    const provider = makeProvider()
    const spy = vi.spyOn(fs, 'open')
    await expect(call(provider, { path: 'a'.repeat(4093) + '.png' })).rejects.toThrow(
      'Invalid canvas_image arguments'
    )
    expect(spy).not.toHaveBeenCalled()
  })

  it('refuses another import once the 64 MB request aggregate would be exceeded', async () => {
    const provider = makeProvider()
    const large = CANVAS_IMAGE_MAX_BYTES - 2000
    for (const [index, fill] of [
      [0, 'a'],
      [1, 'b'],
      [2, 'c']
    ] as const) {
      await fs.writeFile(path.join(workspace, `big-${index}.png`), await bigPng(large, fill))
      const receipt = await call(provider, { path: `big-${index}.png` }, `run-big-${index}`)
      await provider.acceptCompletedResult(receipt)
    }
    expect(provider.completedAttachments()).toHaveLength(3)
    await fs.writeFile(path.join(workspace, 'over.png'), await bigPng(5 * 1024 * 1024, 'd'))
    const spy = vi.spyOn(fs, 'open')
    await expect(call(provider, { path: 'over.png' })).rejects.toThrow('at most 64 MB')
    expect(
      spy.mock.calls.some(([target]) => String(target).startsWith(path.join(h.data, '.chat_media')))
    ).toBe(false)
  })
})

// A mapped network drive: Windows reports the real path of C:\a as \\nas\Desktop\a.
// An entry of `moved` stands for a link that leads that one path somewhere else.
const actualRealpath = fs.realpath.bind(fs)
const mapDrive = (moved: Record<string, string> = {}) =>
  vi.spyOn(fs, 'realpath').mockImplementation(async (file) => {
    const real = moved[String(file)] ?? String(await actualRealpath(file))
    return real.replace(/^[a-z]:\\/i, '\\\\nas\\Desktop\\')
  })

describe.runIf(process.platform === 'win32')('canvas_image on a mapped network drive', () => {
  it('publishes an ordinary workspace image', async () => {
    await fs.writeFile(path.join(workspace, 'pic.png'), await png(1))
    mapDrive()
    const receipt = await call(makeProvider(), { path: 'pic.png' })
    expect(receipt.content.startsWith('Canvas: pic.png')).toBe(true)
  })

  it('still refuses an image whose real path leads outside the workspace', async () => {
    const file = path.join(workspace, 'pic.png')
    await fs.writeFile(file, await png(1))
    mapDrive({ [file]: path.join(outside, 'pic.png') })
    await expect(call(makeProvider(), { path: 'pic.png' })).rejects.toThrow('must not be a link')
  })
})
