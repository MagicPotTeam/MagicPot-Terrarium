// The requests of the figplugin center store to the resident Rust host: their parameters and the
// shape of their answers. What they mean and what follows from them is in centerStore.ts: the
// policy (zod, identity, what counts) stays in the application, the host only does the steps that
// touch the disk, and only for this first, read-only part. An `io` or `message` answer is thrown
// by the bridge as the error the TypeScript implementation would have thrown; the two answers
// that are values (`budget`, `timeout`) are handed back, their classes live in centerStore.ts.
import type { RustHostErrorDetail, RustHostClient } from '../rustHost/types'

export type HostRecordAnswer =
  { text: string; charged: number } | { budget: true } | { timeout: true }

/**
 * `figplugin.readRecord`: the text of a record file and what reading it charged. `remainingBytes`
 * and `remainingMs` go together and only with a budget, as the legacy code checked the deadline
 * only with a budget; `remainingMs` is what is left of the caller's deadline, counted from now.
 */
export async function readRecordInHost(
  client: RustHostClient,
  request: Readonly<{
    path: string
    maxBytes: number
    remainingBytes?: number
    remainingMs?: number
  }>
): Promise<HostRecordAnswer> {
  const value = (await client.call('figplugin.readRecord', {
    ...request
  })) as Record<string, unknown>
  if (value.budget === true) return { budget: true }
  if (value.timeout === true) return { timeout: true }
  if (typeof value.text !== 'string' || !Number.isInteger(value.charged))
    throw new Error('The Rust host answered a record read without a text')
  return { text: value.text, charged: value.charged as number }
}

/**
 * `figplugin.verifyOwned`: whether the folder holds exactly the package's inventory, every file
 * whole. `remainingMs` is what is left of the caller's deadline, counted from now.
 */
export async function verifyOwnedInHost(
  client: RustHostClient,
  request: Readonly<{
    directory: string
    inventory: ReadonlyArray<{ path: string; bytes: number; sha256: string }>
    allowMissing: boolean
    remainingMs: number
  }>
): Promise<'ok' | 'timeout'> {
  const value = (await client.call('figplugin.verifyOwned', {
    directory: request.directory,
    inventory: request.inventory.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256
    })),
    allowMissing: request.allowMissing,
    remainingMs: request.remainingMs
  })) as { ok?: boolean; timeout?: boolean }
  if (value.timeout === true) return 'timeout'
  if (value.ok !== true)
    throw new Error('The Rust host answered a verification neither ok nor timeout')
  return 'ok'
}

/** One record of `figplugin.listRecords`: its text, or the error the legacy read would have thrown. */
export type HostRecordPart = {
  name: string
  text?: string
  error?: RustHostErrorDetail
  charged: number
}

/**
 * `figplugin.listRecords`: one part per record file under the root, in the order the legacy loop
 * read them, handed to `onPart` as they arrive; the done says whether the listing was cut short.
 * `stopped` is `null`, `"budget"` or `"deadline"`.
 */
export async function listRecordsInHost(
  client: RustHostClient,
  request: Readonly<{ root: string; limit: number; maxBytes: number; remainingMs: number }>,
  onPart: (part: HostRecordPart) => void
): Promise<{ truncated: boolean; stopped: null | 'budget' | 'deadline' }> {
  const value = (await client.call('figplugin.listRecords', { ...request }, (part) => {
    const item = part as Partial<HostRecordPart>
    if (typeof item.name !== 'string' || !Number.isInteger(item.charged))
      throw new Error('The Rust host answered a record part without a name')
    const record: HostRecordPart = { name: item.name, charged: item.charged as number }
    if (typeof item.text === 'string') record.text = item.text
    else if (item.error !== undefined) record.error = item.error
    else throw new Error('The Rust host answered a record part without a text or an error')
    onPart(record)
  })) as { truncated?: unknown; stopped?: unknown }
  if (typeof value.truncated !== 'boolean')
    throw new Error('The Rust host answered a listing without truncated')
  const stopped = value.stopped
  if (stopped !== null && stopped !== 'budget' && stopped !== 'deadline')
    throw new Error('The Rust host answered a listing with an unknown stop')
  return { truncated: value.truncated, stopped }
}
