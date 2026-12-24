import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import { AGENT_LOCAL_FILE_LIMITS } from '@shared/api/svcAgentLocalFiles'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.unmock('fs')
vi.unmock('fs/promises')

type SenderMock = {
  id: number
  destroyed: boolean
  url: string
  isDestroyed(): boolean
  getURL(): string
  on(event: string, cb: (...args: unknown[]) => void): void
  removeListener(event: string, cb: (...args: unknown[]) => void): void
  emit(event: string, ...args: unknown[]): void
  listenerCount(event: string): number
}
const h = vi.hoisted(() => ({
  sender: null as SenderMock | null,
  parent: null as { webContents: SenderMock | null; isDestroyed(): boolean } | null,
  dataRoot: '',
  prompt: vi.fn(() => {
    throw new Error('Local Agent reads must not prompt')
  })
}))
vi.mock('../agentLocalFiles/chosenFolders', () => ({
  isInChosenFolder: async (file: string) => file.startsWith(path.join(h.dataRoot, 'chosen'))
}))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: () => ({ pathMap: { data: h.dataRoot } }) }))
vi.mock('electron', () => ({
  app: {
    getLocale: () => 'zh-CN',
    getPath: () => h.dataRoot,
    getAppPath: () => process.cwd(),
    isReady: () => true
  },
  utilityProcess: {
    fork: () => {
      throw new Error('No real document process in these fixtures')
    }
  },
  BrowserWindow: { fromWebContents: () => h.parent },
  webContents: { fromId: () => h.sender },
  dialog: { showMessageBox: h.prompt, showOpenDialog: h.prompt }
}))

import { createCanvasPathReadHandler, regularFileMtime } from './canvasPathReadApproval'
import { watchSenderDocument } from '@shared/api/createServer/senderDocumentWatch'
import { LocalFileReadGrants } from '../agentLocalFiles/readGrants'
import { officeFixtures } from '../agentLocalFiles/documents/__fixtures__/officeFixtures'
import {
  registerMagicAgentTrustedRouteBinding,
  clearMagicAgentTrustedRouteBindingsForTest
} from '../magicAgentRuntime/trustedRouteBinding'
const TRUSTED_URL = 'file:///D:/owned/app/out/renderer/index.html#/canvas?id=project-a'
const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'project-a',
  threadId: 'pane-a'
} as const
const request = (patch: Partial<LLMChatReq> = {}): LLMChatReq => ({
  profileId: 'owned-profile',
  conversationId: 'conversation-a',
  route,
  // No actual file path is present: access is the desktop default, not inferred from a path mention.
  messages: [{ role: 'user', content: 'inspect the local project as needed' }],
  ...patch
})
const invocation = (patch: Partial<ServiceInvocationContext> = {}): ServiceInvocationContext => ({
  methodName: 'svcLLMProxy.chatStream',
  senderId: 11,
  frameUrl: TRUSTED_URL,
  senderUrl: TRUSTED_URL,
  isMainFrame: true,
  ...patch
})
function makeSender(): SenderMock {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const sender: SenderMock = {
    id: 11,
    destroyed: false,
    url: TRUSTED_URL,
    isDestroyed: () => sender.destroyed,
    getURL: () => sender.url,
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(cb)
    },
    removeListener(event, cb) {
      listeners.get(event)?.delete(cb)
    },
    emit(event, ...args) {
      for (const cb of [...(listeners.get(event) ?? [])]) cb(...args)
    },
    listenerCount: (event) => listeners.get(event)?.size ?? 0
  }
  return sender
}
let root = ''
async function fixture(name: string, content: string | Uint8Array = 'hello'): Promise<string> {
  const file = path.join(root, name)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, content)
  return file
}
function handler() {
  const created = createCanvasPathReadHandler(request(), invocation())
  expect(created).toBeDefined()
  return created!
}
async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code })
}
beforeEach(async () => {
  h.sender = makeSender()
  h.parent = { webContents: h.sender, isDestroyed: () => false }
  h.prompt.mockClear()
  clearMagicAgentTrustedRouteBindingsForTest()
  registerMagicAgentTrustedRouteBinding(11, route, {
    trustedUrl: TRUSTED_URL,
    trustedWebContents: { id: 11, isDestroyed: () => false }
  })
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'canvas-default-local-read-')))
  h.dataRoot = root
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  clearMagicAgentTrustedRouteBindingsForTest()
  await fs.rm(root, { recursive: true, force: true })
  expect(h.prompt).not.toHaveBeenCalled()
})

describe('default reads remain local desktop capabilities', () => {
  it.each([
    'no-identity',
    'untrusted',
    'iframe',
    'remote-route',
    'explicit-skill',
    'media',
    'comparison',
    'wrong-project'
  ])('does not expose a local callback for %s', (kind) => {
    const req = request()
    const inv = invocation()
    if (kind === 'untrusted') inv.senderId = 999
    if (kind === 'iframe') inv.isMainFrame = false
    if (kind === 'remote-route')
      req.route = { channel: 'generic', scopeType: 'dm', scopeId: 'external' }
    if (kind === 'explicit-skill') req.skillRuntime = { skillId: 'external-agent' }
    if (kind === 'media') req.imageGenerationOptions = { enabled: true }
    if (kind === 'comparison') req.comparisonRouting = 'configured'
    if (kind === 'wrong-project') {
      inv.frameUrl = TRUSTED_URL.replace('project-a', 'project-b')
      inv.senderUrl = inv.frameUrl
    }
    expect(
      createCanvasPathReadHandler(req, kind === 'no-identity' ? undefined : inv)
    ).toBeUndefined()
  })
  it('requires the live parent and sender URL to match', () => {
    h.parent!.webContents = { ...h.sender!, id: 99 }
    expect(createCanvasPathReadHandler(request(), invocation())).toBeUndefined()
    h.parent!.webContents = h.sender
    h.sender!.url = TRUSTED_URL + '&different=1'
    expect(createCanvasPathReadHandler(request(), invocation())).toBeUndefined()
  })
})

describe('any ordinary local path is read without a per-path prompt', () => {
  it('reads exact UTF-8 bytes without a path mention and revokes the internal handle afterwards', async () => {
    const content = '你好 café 🌱\r\nsecond line\r\n'
    const file = await fixture('unmentioned 空 格 🌱.txt', content)
    const authorize = vi.spyOn(LocalFileReadGrants.prototype, 'authorize')
    const revoke = vi.spyOn(LocalFileReadGrants.prototype, 'revokeSender')
    const result = await handler()(file)
    expect(JSON.parse(result.content)).toMatchObject({
      content,
      encoding: 'utf-8',
      returnedBytes: Buffer.byteLength(content)
    })
    expect(result.metadata).toEqual({ source: 'local-file', readOnly: true })
    const grant = await authorize.mock.results[0].value
    expect(result.content).not.toContain(grant.id)
    expect(revoke).toHaveBeenCalled()
  })
  it('reads different paths and repeats reads without any additional confirmation', async () => {
    const a = await fixture('a.txt', 'A')
    const b = await fixture('b.txt', 'B')
    const read = handler()
    for (const [file, value] of [
      [a, 'A'],
      [b, 'B'],
      [a, 'A']
    ]) {
      expect(JSON.parse((await read(file)).content).content).toBe(value)
    }
  })
  it.each(['.git/config', '.env', '.ssh/notes.txt', 'credentials.txt', 'session.kt/notes.txt'])(
    'does not apply a hidden-name or credential-name path blacklist to %s',
    async (name) => {
      const file = await fixture(name, 'SYNTHETIC_TEST_ONLY')
      expect(JSON.parse((await handler()(file)).content).content).toBe('SYNTHETIC_TEST_ONLY')
    }
  )
  it.runIf(process.platform === 'win32')(
    'reads a mapped network drive only in the folders the user chose',
    async () => {
      const chosen = await fixture('chosen/a.txt', 'A')
      const other = await fixture('other/b.txt', 'B')
      vi.spyOn(fs, 'realpath').mockImplementation(
        (async (file: string) =>
          `\\\\nas\\Desktop\\${file.slice(3)}`) as unknown as typeof fs.realpath
      )
      expect(JSON.parse((await handler()(chosen)).content).content).toBe('A')
      await expectCode(handler()(other), 'PATH_DENIED')
    }
  )
  it('still rejects non-local device syntax and traversal', async () => {
    const authorize = vi.spyOn(LocalFileReadGrants.prototype, 'authorize')
    for (const bad of [
      '\\\\.\\PhysicalDrive0',
      '\\\\?\\C:\\item',
      'C:\\root\\..\\item',
      'relative/file'
    ]) {
      await expectCode(handler()(bad), 'PATH_DENIED')
    }
    expect(authorize).not.toHaveBeenCalled()
  })
  it('keeps OS, regular-file, encoding and format errors instead of granting write/execute access', async () => {
    await expectCode(handler()(path.join(root, 'missing.txt')), 'NOT_FOUND')
    await expectCode(handler()(root), 'PATH_DENIED')
    await expectCode(
      handler()(await fixture('binary.png', new Uint8Array([0, 1, 2]))),
      'BINARY_FILE'
    )
  })
  it('enforces smaller caller byte and character bounds', async () => {
    const file = await fixture('bounded.txt', '1234567890')
    const open = vi.spyOn(fs, 'open')
    await expectCode(handler()(file, undefined, { maxBytes: 3 }), 'FILE_TOO_LARGE')
    expect(open).not.toHaveBeenCalled()
    await expectCode(handler()(file, undefined, { maxStringLength: 3 }), 'TEXT_TOO_LARGE')
    const book = await fixture('bounded.xlsx', officeFixtures().xlsx)
    open.mockClear()
    await expectCode(handler()(book, undefined, { maxBytes: 3 }), 'FILE_TOO_LARGE')
    expect(open).not.toHaveBeenCalled() // not even an XLSX selection hash before the byte gate
  })
  it('stops the XLSX selection hash on caller cancellation before any grant or extraction', async () => {
    const file = await fixture('cancel-selection.xlsx', officeFixtures().xlsx)
    const grantedRead = vi.spyOn(LocalFileReadGrants.prototype, 'read')
    const abort = new AbortController()
    const open = fs.open
    const chunks = vi.fn()
    const closed = vi.fn()
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args)
      if (args[0] !== file) return handle
      const read = handle.read.bind(handle)
      const close = handle.close.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation((async (...args: Parameters<typeof read>) => {
        const result = await read(...args)
        chunks()
        abort.abort()
        return result
      }) as typeof handle.read)
      vi.spyOn(handle, 'close').mockImplementation(async () => {
        await close()
        closed()
      })
      return handle
    })
    await expectCode(handler()(file, abort.signal), 'CANCELLED')
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce())
    expect(chunks).toHaveBeenCalledOnce()
    expect(grantedRead).not.toHaveBeenCalled()
  })
  it('returns a line window of plain text with the total line count', async () => {
    const file = await fixture('lines.txt', 'zero\r\none\ntwo\nthree')
    const window = JSON.parse(
      (await handler()(file, undefined, { offset: 1, limit: 2, maxStringLength: 8 })).content
    )
    expect(window).toMatchObject({
      content: 'one\ntwo\n',
      returnedBytes: 8,
      lineOffset: 1,
      lineCount: 2,
      totalLines: 4,
      totalLinesComplete: true
    })
    await expectCode(
      handler()(file, undefined, { offset: 0, maxStringLength: 8 }),
      'TEXT_TOO_LARGE'
    )
  })
  it('refuses a line window on an extracted document', async () => {
    const file = await fixture('windowed.pdf')
    vi.spyOn(LocalFileReadGrants.prototype, 'read').mockResolvedValue({
      name: 'windowed.pdf',
      relativePath: '',
      content: 'extracted',
      encoding: 'utf-8',
      sizeBytes: 1,
      returnedBytes: 9,
      truncated: false,
      document: { format: 'pdf', segments: [], warnings: [] }
    } as never)
    await expect(handler()(file, undefined, { limit: 1 })).rejects.toThrow('plain UTF-8 text')
  })
  it('retains plain text and document size ceilings', async () => {
    await expectCode(
      handler()(
        await fixture('large.txt', Buffer.alloc(AGENT_LOCAL_FILE_LIMITS.fileBytes + 1, 32))
      ),
      'FILE_TOO_LARGE'
    )
    await expectCode(
      handler()(
        await fixture('large.pdf', Buffer.alloc(AGENT_LOCAL_FILE_LIMITS.documentBytes + 1, 32))
      ),
      'FILE_TOO_LARGE'
    )
  })
  it('uses the existing document extractor limit for a supported PDF path', async () => {
    const file = await fixture('document.pdf')
    const read = vi.spyOn(LocalFileReadGrants.prototype, 'read').mockResolvedValue({
      name: 'document.pdf',
      relativePath: '',
      content: 'extracted',
      encoding: 'utf-8',
      sizeBytes: 1,
      returnedBytes: 9,
      truncated: false
    })
    await handler()(file)
    expect(read.mock.calls[0][3]).toEqual({ maxBytes: AGENT_LOCAL_FILE_LIMITS.documentBytes })
  })
})

describe('default bounded directory browsing', () => {
  it('lists names including hidden local paths without reading bodies', async () => {
    await fixture('folder/note.txt', 'BODY_NOT_READ')
    await fixture('.env', 'BODY_NOT_READ')
    const read = vi.spyOn(LocalFileReadGrants.prototype, 'read')
    const result = await handler()(root, undefined, { operation: 'tree', maxDepth: 1 })
    expect(JSON.parse(result.content).entries).toEqual([
      { path: '.env', type: 'file' },
      { path: 'folder', type: 'directory' },
      { path: 'folder/note.txt', type: 'file' }
    ])
    expect(result.content).not.toContain('BODY_NOT_READ')
    expect(result.metadata).toEqual({ source: 'local-directory', readOnly: true })
    expect(read).not.toHaveBeenCalled()
  })
  it('limits depth and the total returned entry count', async () => {
    await fixture('a/child/grandchild.txt')
    await fixture('b.txt')
    await fixture('c.txt')
    const value = JSON.parse(
      (await handler()(root, undefined, { operation: 'tree', maxDepth: 0, maxEntries: 2 })).content
    )
    expect(value.entries.length).toBeLessThanOrEqual(2)
    expect(value.entries.every((entry: { path: string }) => !entry.path.includes('/'))).toBe(true)
    expect(value.truncated).toBe(true)
  })
  it('matches absolute-directory globs without a confirmation or file-content read', async () => {
    await fixture('src/a.ts', 'NOT_READ')
    await fixture('src/b.txt', 'NOT_READ')
    await fixture('top.ts', 'NOT_READ')
    const result = await handler()(root, undefined, {
      operation: 'glob',
      pattern: '**/*.ts',
      maxFiles: 1
    })
    const value = JSON.parse(result.content)
    expect(value.pattern).toBe('**/*.ts')
    expect(value.entries).toHaveLength(1)
    expect(value.entries[0].path.endsWith('.ts')).toBe(true)
    expect(value.truncated).toBe(true)
    expect(result.content).not.toContain('NOT_READ')
  })
  it('reads .gitignore only through the grant and only inside the approved directory', async () => {
    // A repository above the approved directory: neither its .git nor its rules apply.
    await fs.mkdir(path.join(root, '.git'))
    await fixture('.gitignore', '*.tmp\n')
    const approved = path.join(root, 'approved')
    await fixture('approved/.gitignore', '*.log\n')
    await fixture('approved/a.tmp', 'NOT_READ')
    await fixture('approved/a.log', 'NOT_READ')
    await fixture('approved/a.ts', 'NOT_READ')
    // Over the size cap: ignored as a whole rather than read.
    await fixture('approved/big/.gitignore', `*.ts\n${'#'.repeat(256 * 1024)}`)
    await fixture('approved/big/b.ts', 'NOT_READ')
    const read = vi.spyOn(LocalFileReadGrants.prototype, 'read')
    const lstat = vi.spyOn(fs, 'lstat')
    const result = await handler()(approved, undefined, {
      operation: 'glob',
      pattern: '**',
      gitignore: true,
      filesOnly: true
    })
    expect(JSON.parse(result.content).entries.map((entry: { path: string }) => entry.path)).toEqual(
      ['.gitignore', 'a.tmp', 'a.ts', 'big/.gitignore', 'big/b.ts']
    )
    expect(result.content).not.toContain('NOT_READ')
    const readPaths = read.mock.calls.map((call) => call[2].relativePath)
    expect(readPaths).toEqual(expect.arrayContaining(['.gitignore', 'big/.gitignore']))
    expect(readPaths.every((relative) => relative?.endsWith('.gitignore') === true)).toBe(true)
    for (const call of read.mock.calls) expect(call[3]).toEqual({ maxBytes: 256 * 1024 })
    // No .git probe above the approved directory (grant chain checks may lstat ancestors).
    expect(lstat.mock.calls.map(([target]) => path.resolve(String(target)))).not.toContain(
      path.join(root, '.git')
    )
  })
  it('orders glob results by mtime without following links; a swapped entry sorts oldest', async () => {
    await fixture('dir/new.ts')
    await fixture('dir/old.ts')
    await fs.utimes(path.join(root, 'dir/new.ts'), 3000, 3000)
    await fs.utimes(path.join(root, 'dir/old.ts'), 1000, 1000)
    expect(await regularFileMtime(root, 'dir/new.ts')).toBe(3_000_000)
    expect(await regularFileMtime(root, 'dir')).toBe(0)
    expect(await regularFileMtime(root, 'dir/missing.ts')).toBe(0)
    const result = await handler()(root, undefined, {
      operation: 'glob',
      pattern: '**/*.ts',
      order: 'mtime'
    })
    expect(JSON.parse(result.content).entries.map((entry: { path: string }) => entry.path)).toEqual(
      ['dir/new.ts', 'dir/old.ts']
    )
    // A directory replaced by a junction/link after listing is not followed.
    await fixture('elsewhere/new.ts')
    await fs.utimes(path.join(root, 'elsewhere/new.ts'), 9000, 9000)
    await fs.rm(path.join(root, 'dir'), { recursive: true })
    await fs.symlink(path.join(root, 'elsewhere'), path.join(root, 'dir'), 'junction')
    expect(await regularFileMtime(root, 'dir/new.ts')).toBe(0)
    expect(await fs.stat(path.join(root, 'dir/new.ts')).then((stat) => stat.mtimeMs)).toBe(
      9_000_000
    )
  })
  it('rejects traversal patterns before opening the directory', async () => {
    const authorize = vi.spyOn(LocalFileReadGrants.prototype, 'authorize')
    await expect(
      handler()(root, undefined, { operation: 'glob', pattern: '../*' })
    ).rejects.toThrow()
    expect(authorize).not.toHaveBeenCalled()
  })
  it('reads and selects an absolute JSON file while retaining redaction and prototype guards', async () => {
    const file = await fixture(
      'data.json',
      JSON.stringify({ list: [{ name: 'example', token: 'SYNTHETIC_TOKEN' }] })
    )
    const result = await handler()(file, undefined, { operation: 'json', pointer: '/list/0' })
    expect(JSON.parse(result.content).value).toEqual({ name: 'example', token: '[REDACTED]' })
    await expect(
      handler()(file, undefined, { operation: 'json', pointer: '/__proto__' })
    ).rejects.toThrow()
    const bad = await fixture('bad.json', '{"__proto__":{"polluted":true}}')
    await expect(handler()(bad, undefined, { operation: 'json' })).rejects.toThrow(
      'valid safe JSON'
    )
    expect({}).not.toHaveProperty('polluted')
  })

  it('honors an explicit JSON string limit larger than the default', async () => {
    const text = 'x'.repeat(20_000)
    const file = await fixture('large-json-string.json', JSON.stringify({ text }))
    const read = handler()
    const explicit = JSON.parse(
      (
        await read(file, undefined, {
          operation: 'json',
          maxStringLength: 32_768
        })
      ).content
    )
    expect(explicit.value.text).toBe(text)
    expect(explicit.truncated).toBe(false)
    const defaults = JSON.parse((await read(file, undefined, { operation: 'json' })).content)
    expect(defaults.value.text).toHaveLength(16_384)
    expect(defaults.truncated).toBe(true)
  })

  it('supports drive roots without enumerating the real root in this synthetic test', async () => {
    const drive = path.parse(root).root
    const list = vi.spyOn(LocalFileReadGrants.prototype, 'list').mockResolvedValue({
      entries: [{ name: 'owned-fixture', kind: 'directory' }],
      truncated: false
    })
    const opendir = vi.spyOn(fs, 'opendir')
    const value = JSON.parse(
      (await handler()(drive, undefined, { operation: 'tree', maxDepth: 0 })).content
    )
    expect(value.root).toBe(drive)
    expect(list).toHaveBeenCalledOnce()
    expect(opendir).not.toHaveBeenCalled()
  })
})

describe('cancellation, lifecycle and bounded concurrent work', () => {
  it('does not start a pre-cancelled read', async () => {
    const controller = new AbortController()
    controller.abort()
    const authorize = vi.spyOn(LocalFileReadGrants.prototype, 'authorize')
    await expectCode(handler()(path.join(root, 'missing.txt'), controller.signal), 'CANCELLED')
    expect(authorize).not.toHaveBeenCalled()
  })
  it.each(['did-start-navigation', 'render-process-gone', 'destroyed'])(
    'drops a completed read on %s before delivery',
    async (event) => {
      const file = await fixture('read.txt')
      const realRead = LocalFileReadGrants.prototype.read
      vi.spyOn(LocalFileReadGrants.prototype, 'read').mockImplementation(async function (
        this: LocalFileReadGrants,
        ...args
      ) {
        const result = await realRead.apply(this, args)
        h.sender!.emit(event)
        return result
      })
      await expectCode(handler()(file), 'SCOPE_CHANGED')
    }
  )
  // The read no longer adds listeners of its own: it shares the sender's one set with the IPC
  // streams and interaction leases (senderDocumentWatch.ts). Every refusal must be the same.
  const DOCUMENT_EVENTS = ['did-start-navigation', 'render-process-gone', 'destroyed']
  const documentListeners = () => DOCUMENT_EVENTS.map((event) => h.sender!.listenerCount(event))
  /** Runs `during` once, after the file was read and before the result is delivered. */
  const duringRead = (during: () => void) => {
    const realRead = LocalFileReadGrants.prototype.read
    let done = false
    vi.spyOn(LocalFileReadGrants.prototype, 'read').mockImplementation(async function (
      this: LocalFileReadGrants,
      ...args
    ) {
      const result = await realRead.apply(this, args)
      if (!done) {
        done = true
        during()
      }
      return result
    })
  }
  it.each(DOCUMENT_EVENTS)(
    'refuses with SCOPE_CHANGED on %s while a stream watches the same sender, on one listener of each event',
    async (event) => {
      const file = await fixture('shared-watch.txt')
      const stream = vi.fn()
      const stopStream = watchSenderDocument(h.sender, {
        navigation: stream,
        gone: stream,
        destroyed: stream
      })
      expect(documentListeners()).toEqual([1, 1, 1])
      duringRead(() => {
        // The pending read holds no listener of its own.
        expect(documentListeners()).toEqual([1, 1, 1])
        h.sender!.emit(event)
      })
      await expectCode(handler()(file), 'SCOPE_CHANGED')
      expect(stream).toHaveBeenCalledOnce()
      // The refused read stopped watching: the stream's listeners stay, and go with the stream.
      expect(documentListeners()).toEqual([1, 1, 1])
      stopStream()
      expect(documentListeners()).toEqual([0, 0, 0])
    }
  )
  it.each([
    ['a sub-frame navigation', [{ isMainFrame: false, isSameDocument: false }]],
    ['a same-document navigation', [{ isMainFrame: true, isSameDocument: true }]],
    ['a legacy sub-frame navigation', [{}, 'https://frame.invalid', false, false]]
  ])(
    'still refuses with SCOPE_CHANGED on %s (any navigation start ends a read)',
    async (_label, args) => {
      const file = await fixture('any-navigation.txt')
      duringRead(() => h.sender!.emit('did-start-navigation', ...args))
      await expectCode(handler()(file), 'SCOPE_CHANGED')
      expect(documentListeners()).toEqual([0, 0, 0])
    }
  )
  it('refuses a read on a sender it cannot watch before reading, and holds nothing (no BUSY afterwards)', async () => {
    const file = await fixture('unwatchable.txt')
    const read = handler()
    const removeListener = h.sender!.removeListener
    const on = vi.spyOn(h.sender!, 'on')
    const readFile = vi.spyOn(LocalFileReadGrants.prototype, 'read')
    Object.assign(h.sender!, { removeListener: undefined })
    // Its own `sender.on` used to fail the same way: an unwatched read never starts.
    await expect(read(file)).rejects.toThrow(TypeError)
    expect(on).not.toHaveBeenCalled()
    expect(readFile).not.toHaveBeenCalled()
    Object.assign(h.sender!, { removeListener })
    await expect(read(file)).resolves.toHaveProperty('content')
    expect(documentListeners()).toEqual([0, 0, 0])
  })
  it('refuses the pending read only: a read after the refusal works, and leaves no listener behind', async () => {
    const file = await fixture('after-refusal.txt')
    const read = handler()
    duringRead(() => h.sender!.emit('render-process-gone'))
    await expectCode(read(file), 'SCOPE_CHANGED')
    expect(documentListeners()).toEqual([0, 0, 0])
    // A document event between two reads refuses nothing.
    h.sender!.emit('did-start-navigation')
    await expect(read(file)).resolves.toHaveProperty('content')
    expect(documentListeners()).toEqual([0, 0, 0])
  })
  it('checks live navigation before starting an operation', async () => {
    const read = handler()
    h.sender!.url = TRUSTED_URL.replace('project-a', 'project-b')
    const authorize = vi.spyOn(LocalFileReadGrants.prototype, 'authorize')
    await expectCode(read(path.join(root, 'missing.txt')), 'SCOPE_CHANGED')
    expect(authorize).not.toHaveBeenCalled()
  })
  it('drops directory results on cancellation or navigation', async () => {
    await fixture('visible.txt')
    const controller = new AbortController()
    const realList = LocalFileReadGrants.prototype.list
    vi.spyOn(LocalFileReadGrants.prototype, 'list').mockImplementation(async function (
      this: LocalFileReadGrants,
      ...args
    ) {
      const result = await realList.apply(this, args)
      controller.abort()
      return result
    })
    await expectCode(handler()(root, controller.signal, { operation: 'tree' }), 'CANCELLED')
  })
  it('bounds concurrent reads and releases its slot afterwards', async () => {
    const file = await fixture('concurrent.txt')
    const read = handler()
    const pending = read(file)
    await expectCode(read(file), 'BUSY')
    await pending
    await expect(read(file)).resolves.toHaveProperty('content')
  })
})

describe('real adapter and kernel preserve default read access and explicit tool restrictions', () => {
  let runtime: typeof import('../assistantRuntime/executionAdapter') &
    typeof import('../assistantRuntime/sessionStore') &
    typeof import('@shared/config/config')
  // Loading the real assistant runtime is setup, not the behaviour under test. Inside the first
  // case it took 4.5 s alone and over 5 s under load: that case timed out and kept running into
  // the next ones (EEXIST, "not a constructor"). Load it once here, with its own bound.
  beforeAll(async () => {
    runtime = {
      ...(await import('../assistantRuntime/executionAdapter')),
      ...(await import('../assistantRuntime/sessionStore')),
      ...(await import('@shared/config/config'))
    }
  }, 60_000)
  it.each(['files.read', 'files.tree', 'files.glob', 'files.json.read'] as const)(
    'executes absolute %s through the real registry without prompting',
    async (tool) => {
      const { AssistantExecutionAdapter, AssistantSessionStore, DEFAULT_CONFIG } = runtime
      const file = await fixture('directory/owned.txt', 'OWNED_CONTENT')
      const workspace = path.join(root, 'workspace')
      await fs.mkdir(workspace)
      const jsonFile = await fixture('directory/data.json', '{"answer":42}')
      const store = new AssistantSessionStore(path.join(root, 'owned-session.json'))
      const adapter = new AssistantExecutionAdapter({ chatService: { chat: vi.fn() } })
      try {
        const result = await adapter.callTool(
          tool,
          {
            path:
              tool === 'files.tree' || tool === 'files.glob'
                ? path.dirname(file)
                : tool === 'files.json.read'
                  ? jsonFile
                  : file,
            ...(tool === 'files.glob' ? { pattern: '*.txt' } : {})
          },
          {
            config: DEFAULT_CONFIG,
            route,
            sessionStore: store,
            workspaceRootDir: workspace,
            taskState: { sessionKey: 'owned', running: false, queuedCount: 0, updatedAt: 1 },
            readExternalFile: handler()
          },
          { allowedToolNames: [tool], runId: 'owned-integration-run' }
        )
        const value = JSON.parse(result.content)
        if (tool === 'files.read') expect(value.content).toBe('OWNED_CONTENT')
        else if (tool === 'files.json.read') expect(value.value).toEqual({ answer: 42 })
        else if (tool === 'files.glob')
          expect(value.entries).toEqual([{ path: 'owned.txt', type: 'file' }])
        else
          expect(value.entries).toEqual([
            { path: 'data.json', type: 'file' },
            { path: 'owned.txt', type: 'file' }
          ])
        const actions = (await store.getSession(route))?.eventLog?.map(
          (event) => event.metadata?.agentAction
        )
        expect(JSON.stringify(actions)).toContain('tool.result')
        expect(JSON.stringify(actions)).not.toContain('readExternalFile')
      } finally {
        await store.flush()
      }
    }
  )
  it.each(['files.read', 'files.tree'] as const)(
    'does not override an explicit denial of %s',
    async (tool) => {
      const { AssistantExecutionAdapter, AssistantSessionStore, DEFAULT_CONFIG } = runtime
      const store = new AssistantSessionStore(path.join(root, 'denied-session.json'))
      const adapter = new AssistantExecutionAdapter({ chatService: { chat: vi.fn() } })
      const authorize = vi.spyOn(LocalFileReadGrants.prototype, 'authorize')
      try {
        await expect(
          adapter.callTool(
            tool,
            { path: root },
            {
              config: DEFAULT_CONFIG,
              route,
              sessionStore: store,
              workspaceRootDir: root,
              taskState: { sessionKey: 'owned', running: false, queuedCount: 0, updatedAt: 1 },
              readExternalFile: handler()
            },
            { allowedToolNames: [], runId: 'denied-run' }
          )
        ).rejects.toThrow()
        expect(authorize).not.toHaveBeenCalled()
      } finally {
        await store.flush()
      }
    }
  )
})
