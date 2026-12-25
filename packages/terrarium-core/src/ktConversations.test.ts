import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

import { KtConversations } from './ktConversations'

const tempRoots: string[] = []

const makeTempRoot = async (): Promise<string> => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-conversations-test-'))
  tempRoots.push(root)
  return root
}

const storePath = (root: string): string => path.join(root, 'kt', 'conversations.json')

const hash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

const rejectionMessage = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error.message
    return String(error)
  }
  throw new Error('promise unexpectedly resolved')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const own = (record: Record<string, unknown>, key: string): unknown => {
  if (!Object.hasOwn(record, key)) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(record, key)
  return descriptor === undefined ? undefined : descriptor.value
}

const readStore = async (root: string): Promise<Record<string, unknown>> => {
  const parsed: unknown = JSON.parse(await fs.readFile(storePath(root), 'utf8'))
  if (!isRecord(parsed)) throw new Error('store is not an object')
  return parsed
}

const recordOf = (store: Record<string, unknown>, conversationId: string): unknown =>
  own(store, conversationId)

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await fs.stat(filePath)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  for (const root of tempRoots.splice(0).reverse()) {
    await fs.rm(root, { recursive: true, force: true })
  }
})

describe('KtConversations plan and delivered rules', () => {
  it('returns create with missed earlier count and does not write when there is no record', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)

    expect(await conversations.plan('conv-1', ['new-key'])).toEqual({
      kind: 'create',
      missed: 0
    })
    expect(await conversations.plan('conv-1', ['old-1', 'old-2', 'new-key'])).toEqual({
      kind: 'create',
      missed: 2
    })
    expect(await fileExists(storePath(root))).toBe(false)
  })

  it('rejects empty userKeys, a null new key, and null earlier keys with the exact messages', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)

    expect(await rejectionMessage(conversations.plan('conv-1', []))).toBe(
      'userKeys must include the new message.'
    )
    expect(await rejectionMessage(conversations.plan('conv-1', ['old', null]))).toBe(
      'userKeys must include the new message.'
    )
    expect(
      await rejectionMessage(conversations.plan('conv-1', ['old-without-kt', null, 'new-key']))
    ).toBe(
      'Part of this conversation took place without KohakuTerrarium. Start a new conversation to use it.'
    )
    expect(await fileExists(storePath(root))).toBe(false)
  })

  it('delivered stores all keys as hashes and overwrites the whole record', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)

    await conversations.delivered('conv-1', 'creature-1', ['k1'])
    expect(recordOf(await readStore(root), 'conv-1')).toEqual({
      creatureId: 'creature-1',
      sent: [hash('k1')]
    })

    await conversations.delivered('conv-1', 'creature-2', ['k1', 'k2'])
    const store = await readStore(root)
    expect(recordOf(store, 'conv-1')).toEqual({
      creatureId: 'creature-2',
      sent: [hash('k1'), hash('k2')]
    })
    const text = await fs.readFile(storePath(root), 'utf8')
    expect(text).not.toContain('k1')
    expect(text).not.toContain('k2')
  })

  it('continues with missed = earlier.length - sent.length and does not write during plan', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)
    await conversations.delivered('conv-1', 'creature-1', ['k1'])
    const before = await fs.stat(storePath(root))
    const beforeText = await fs.readFile(storePath(root), 'utf8')

    expect(await conversations.plan('conv-1', ['k1', 'k2'])).toEqual({
      kind: 'continue',
      creatureId: 'creature-1',
      missed: 0
    })
    expect(await conversations.plan('conv-1', ['k1', 'k2', 'k3', 'new'])).toEqual({
      kind: 'continue',
      creatureId: 'creature-1',
      missed: 2
    })
    const after = await fs.stat(storePath(root))
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(await fs.readFile(storePath(root), 'utf8')).toBe(beforeText)
  })

  it('clears a record and saves when the existing conversation has no earlier messages', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)
    await conversations.delivered('conv-1', 'creature-1', ['k1'])
    const beforeText = await fs.readFile(storePath(root), 'utf8')

    expect(await conversations.plan('conv-1', ['fresh-key'])).toEqual({
      kind: 'create',
      missed: 0
    })
    expect(await fs.readFile(storePath(root), 'utf8')).not.toBe(beforeText)
    expect(recordOf(await readStore(root), 'conv-1')).toBeUndefined()
    expect(await conversations.plan('conv-1', ['other-old', 'fresh-2'])).toEqual({
      kind: 'create',
      missed: 1
    })
  })

  it('rejects mismatched earlier messages with the exact message and leaves file and memory unchanged', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)
    await conversations.delivered('conv-1', 'creature-1', ['k1', 'k2'])
    const before = await fs.readFile(storePath(root), 'utf8')

    const edited = await rejectionMessage(conversations.plan('conv-1', ['edited-k1', 'k2', 'k3']))
    expect(edited).toBe(
      'The earlier messages of this conversation do not match what KohakuTerrarium has. Start a new conversation to continue.'
    )
    expect(await fs.readFile(storePath(root), 'utf8')).toBe(before)

    const deleted = await rejectionMessage(conversations.plan('conv-1', ['k2', 'k3']))
    expect(deleted).toBe(
      'The earlier messages of this conversation do not match what KohakuTerrarium has. Start a new conversation to continue.'
    )
    expect(await fs.readFile(storePath(root), 'utf8')).toBe(before)

    const longerSent = await rejectionMessage(conversations.plan('conv-1', ['k1', 'k2']))
    expect(longerSent).toBe(
      'The earlier messages of this conversation do not match what KohakuTerrarium has. Start a new conversation to continue.'
    )
    expect(await fs.readFile(storePath(root), 'utf8')).toBe(before)

    expect(await conversations.plan('conv-1', ['k1', 'k2', 'k3'])).toEqual({
      kind: 'continue',
      creatureId: 'creature-1',
      missed: 0
    })
  })

  it('rejects null delivered keys and empty creatureId without writing', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)

    expect(
      await rejectionMessage(conversations.delivered('conv-1', 'creature-1', ['k1', null]))
    ).toBe('userKeys must not contain null.')
    expect(await rejectionMessage(conversations.delivered('conv-1', '', ['k1']))).toBe(
      'creatureId must be a non-empty string.'
    )
    expect(await fileExists(storePath(root))).toBe(false)
  })

  it('reads the same state from a new instance after a simulated restart', async () => {
    const root = await makeTempRoot()
    const first = new KtConversations(root)
    await first.delivered('conv-1', 'creature-1', ['k1', 'k2'])

    const restarted = new KtConversations(root)
    expect(await restarted.plan('conv-1', ['k1', 'k2', 'k3'])).toEqual({
      kind: 'continue',
      creatureId: 'creature-1',
      missed: 0
    })
    expect(await restarted.plan('conv-1', ['k1', 'k2', 'k3', 'k4', 'new'])).toEqual({
      kind: 'continue',
      creatureId: 'creature-1',
      missed: 2
    })
  })
})

describe('KtConversations storage integrity and concurrency', () => {
  it('rejects corrupted JSON or wrong field types with the file path and does not overwrite the file', async () => {
    const root = await makeTempRoot()
    await fs.mkdir(path.join(root, 'kt'), { recursive: true })
    const filePath = storePath(root)
    const corruptContents = [
      'not-json',
      '[]',
      '{"conv-1":{"creatureId":123,"sent":[]}}',
      '{"conv-1":{"creatureId":null,"sent":[]}}',
      '{"conv-1":{"creatureId":"","sent":[]}}',
      '{"conv-1":{"creatureId":"c","sent":"nope"}}',
      '{"conv-1":{"creatureId":"c","sent":[42]}}',
      '{"conv-1":{"creatureId":"c","sent":["not-a-sha"]}}',
      '{"conv-1":{"sent":[]}}'
    ]
    for (const content of corruptContents) {
      await fs.writeFile(filePath, content, 'utf8')
      const conversations = new KtConversations(root)
      const planMessage = await rejectionMessage(conversations.plan('conv-2', ['k1']))
      expect(planMessage).toBe(`Conversation file is corrupted: ${filePath}`)
      expect(await fs.readFile(filePath, 'utf8')).toBe(content)
      expect(await rejectionMessage(conversations.delivered('conv-2', 'creature-2', ['k1']))).toBe(
        `Conversation file is corrupted: ${filePath}`
      )
      expect(await fs.readFile(filePath, 'utf8')).toBe(content)
    }
  })

  it('rolls back memory when a delivered save fails and lets later operations succeed', async () => {
    const root = await makeTempRoot()
    const filePath = storePath(root)
    const conversations = new KtConversations(root)
    await conversations.delivered('conv-a', 'creature-a', ['a1'])

    await fs.rm(filePath)
    await fs.mkdir(filePath)
    await expect(conversations.delivered('conv-b', 'creature-b', ['b1'])).rejects.toThrow(
      `Unable to save conversation file: ${filePath}`
    )
    const entriesAfterFailure = await fs.readdir(path.join(root, 'kt'))
    expect(entriesAfterFailure.filter((name) => name.endsWith('.tmp'))).toEqual([])

    await fs.rm(filePath, { recursive: true, force: true })
    await conversations.delivered('conv-c', 'creature-c', ['c1'])
    const store = await readStore(root)
    expect(recordOf(store, 'conv-a')).toEqual({
      creatureId: 'creature-a',
      sent: [hash('a1')]
    })
    expect(recordOf(store, 'conv-b')).toBeUndefined()
    expect(recordOf(store, 'conv-c')).toEqual({
      creatureId: 'creature-c',
      sent: [hash('c1')]
    })
  })

  it('rolls back memory when a plan-clearing save fails and keeps the old record', async () => {
    const root = await makeTempRoot()
    const filePath = storePath(root)
    const conversations = new KtConversations(root)
    await conversations.delivered('conv-a', 'creature-a', ['a1'])

    await fs.rm(filePath)
    await fs.mkdir(filePath)
    await expect(conversations.plan('conv-a', ['fresh-key'])).rejects.toThrow(
      `Unable to save conversation file: ${filePath}`
    )
    await fs.rm(filePath, { recursive: true, force: true })
    expect(await conversations.plan('conv-a', ['a1', 'a2'])).toEqual({
      kind: 'continue',
      creatureId: 'creature-a',
      missed: 0
    })
  })

  it('serializes concurrent plan and delivered calls without overwriting each other', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)
    const ids = ['conv-1', 'conv-2', 'conv-3']
    await Promise.all(ids.map((id) => conversations.delivered(id, `creature-${id}`, [`${id}-k1`])))
    const plans = await Promise.all(
      ids.map((id) => conversations.plan(id, [`${id}-k1`, `${id}-k2`]))
    )
    for (const [index, id] of ids.entries()) {
      expect(plans[index]).toEqual({
        kind: 'continue',
        creatureId: `creature-${id}`,
        missed: 0
      })
    }
    await Promise.all(
      ids.map((id) => conversations.delivered(id, `creature-${id}`, [`${id}-k1`, `${id}-k2`]))
    )
    const store = await readStore(root)
    for (const id of ids) {
      expect(recordOf(store, id)).toEqual({
        creatureId: `creature-${id}`,
        sent: [hash(`${id}-k1`), hash(`${id}-k2`)]
      })
    }
  })

  it('supports prototype-like conversation ids and opaque keys without prototype pollution', async () => {
    const root = await makeTempRoot()
    const conversations = new KtConversations(root)
    const ids = ['__proto__', 'constructor', 'toString', 'hasOwnProperty']
    for (const id of ids) {
      expect(await conversations.plan(id, [`${id}-key`])).toEqual({
        kind: 'create',
        missed: 0
      })
      await conversations.delivered(id, `creature-${id}`, [`${id}-key`])
    }
    const store = await readStore(root)
    for (const id of ids) {
      expect(recordOf(store, id)).toEqual({
        creatureId: `creature-${id}`,
        sent: [hash(`${id}-key`)]
      })
    }
    const payload = await fs.readFile(storePath(root), 'utf8')
    for (const id of ids) expect(payload).not.toContain(`${id}-key`)
    const restarted = new KtConversations(root)
    for (const id of ids) {
      expect(await restarted.plan(id, [`${id}-key`, `${id}-next`])).toEqual({
        kind: 'continue',
        creatureId: `creature-${id}`,
        missed: 0
      })
    }
  })
})
