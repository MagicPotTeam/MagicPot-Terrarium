import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type KtConversationPlan =
  { kind: 'create'; missed: number } | { kind: 'continue'; creatureId: string; missed: number }

type StoredConversation = {
  creatureId: string
  sent: string[]
}

const SHA256_HEX = /^[0-9a-f]{64}$/
const EMPTY_USER_KEYS_ERROR = 'userKeys must include the new message.'
const PARTLY_WITHOUT_KT_ERROR =
  'Part of this conversation took place without KohakuTerrarium. Start a new conversation to use it.'
const DELIVERED_NULL_ERROR = 'userKeys must not contain null.'
const EMPTY_CREATURE_ID_ERROR = 'creatureId must be a non-empty string.'
const HISTORY_MISMATCH_ERROR =
  'The earlier messages of this conversation do not match what KohakuTerrarium has. Start a new conversation to continue.'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const ownValue = (record: Record<string, unknown>, key: string): unknown => {
  if (!Object.hasOwn(record, key)) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(record, key)
  return descriptor === undefined ? undefined : descriptor.value
}

const hasErrorCode = (error: unknown, code: string): boolean => {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code')
  return descriptor !== undefined && descriptor.value === code
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex')

export class KtConversations {
  private readonly filePath: string
  private readonly directory: string
  private state: Map<string, StoredConversation> | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(userDataDir: string) {
    this.directory = path.join(userDataDir, 'kt')
    this.filePath = path.join(this.directory, 'conversations.json')
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private corruptionError(): Error {
    return new Error(`Conversation file is corrupted: ${this.filePath}`)
  }

  private cloneState(
    source: ReadonlyMap<string, StoredConversation>
  ): Map<string, StoredConversation> {
    const copy = new Map<string, StoredConversation>()
    for (const [conversationId, record] of source) {
      copy.set(conversationId, {
        creatureId: record.creatureId,
        sent: [...record.sent]
      })
    }
    return copy
  }

  private async load(): Promise<Map<string, StoredConversation>> {
    let text: string
    try {
      text = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return new Map()
      throw new Error(`Unable to read conversation file: ${this.filePath}`)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw this.corruptionError()
    }
    if (!isRecord(parsed)) throw this.corruptionError()

    const records = new Map<string, StoredConversation>()
    for (const conversationId of Object.keys(parsed)) {
      const value = ownValue(parsed, conversationId)
      if (!isRecord(value)) throw this.corruptionError()
      const creatureId = ownValue(value, 'creatureId')
      if (typeof creatureId !== 'string' || creatureId.length === 0) {
        throw this.corruptionError()
      }
      const sentValue = ownValue(value, 'sent')
      if (!Array.isArray(sentValue)) throw this.corruptionError()
      const sent: string[] = []
      for (const item of sentValue) {
        if (typeof item !== 'string' || !SHA256_HEX.test(item)) {
          throw this.corruptionError()
        }
        sent.push(item)
      }
      records.set(conversationId, { creatureId, sent })
    }
    return records
  }

  private async ensureLoaded(): Promise<Map<string, StoredConversation>> {
    if (this.state === null) {
      this.state = await this.load()
    }
    return this.state
  }

  private serialize(state: ReadonlyMap<string, StoredConversation>): string {
    const output: Record<string, StoredConversation> = Object.fromEntries(state)
    return `${JSON.stringify(output, null, 2)}\n`
  }

  private async save(state: ReadonlyMap<string, StoredConversation>): Promise<void> {
    const tempPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`
    try {
      await mkdir(this.directory, { recursive: true })
      await writeFile(tempPath, this.serialize(state), 'utf8')
      await rename(tempPath, this.filePath)
    } catch {
      try {
        await unlink(tempPath)
      } catch {
        /* the temporary file may not exist */
      }
      throw new Error(`Unable to save conversation file: ${this.filePath}`)
    }
  }

  plan(conversationId: string, userKeys: readonly (string | null)[]): Promise<KtConversationPlan> {
    return this.enqueue(async () => {
      if (userKeys.length === 0) throw new Error(EMPTY_USER_KEYS_ERROR)
      const lastKey = userKeys[userKeys.length - 1]
      if (lastKey === null) throw new Error(EMPTY_USER_KEYS_ERROR)

      const earlierHashes: string[] = []
      for (let index = 0; index < userKeys.length - 1; index += 1) {
        const key = userKeys[index]
        if (key === null) throw new Error(PARTLY_WITHOUT_KT_ERROR)
        if (key === undefined) throw new Error(EMPTY_USER_KEYS_ERROR)
        earlierHashes.push(sha256(key))
      }

      const current = await this.ensureLoaded()
      const existing = current.get(conversationId)
      if (existing === undefined) {
        return { kind: 'create', missed: earlierHashes.length }
      }

      if (earlierHashes.length === 0) {
        const next = this.cloneState(current)
        next.delete(conversationId)
        await this.save(next)
        this.state = next
        return { kind: 'create', missed: 0 }
      }

      if (earlierHashes.length < existing.sent.length) {
        throw new Error(HISTORY_MISMATCH_ERROR)
      }
      for (let index = 0; index < existing.sent.length; index += 1) {
        if (existing.sent[index] !== earlierHashes[index]) {
          throw new Error(HISTORY_MISMATCH_ERROR)
        }
      }
      return {
        kind: 'continue',
        creatureId: existing.creatureId,
        missed: earlierHashes.length - existing.sent.length
      }
    })
  }

  delivered(
    conversationId: string,
    creatureId: string,
    userKeys: readonly (string | null)[]
  ): Promise<void> {
    if (typeof creatureId !== 'string' || creatureId.length === 0) {
      return Promise.reject(new Error(EMPTY_CREATURE_ID_ERROR))
    }
    const hashes: string[] = []
    for (const key of userKeys) {
      if (key === null) return Promise.reject(new Error(DELIVERED_NULL_ERROR))
      hashes.push(sha256(key))
    }
    return this.enqueue(async () => {
      const current = await this.ensureLoaded()
      const next = this.cloneState(current)
      next.set(conversationId, { creatureId, sent: hashes })
      await this.save(next)
      this.state = next
    })
  }
}
