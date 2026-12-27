/**
 * Takes model keys out of what comes back from ComfyUI: the files it made, its history and its
 * error events. Only what comes back is changed; what ComfyUI keeps itself, and what already is on
 * this computer, is left alone. Where nothing holds a key, what comes back is what was sent.
 */
import { createHash } from 'node:crypto'
import type { Config } from '@shared/config/config'
import { configuredModelKeys, couldBeKey, KEY_INPUT } from './llmKeySwap'
import { cleanPictureKeys } from './pictureKeyCleaner'
import { isLink } from './recordKeyMask'

/** A shorter key is only taken out of the box it stands in: elsewhere it may be part of a word. */
const SEARCHED_FROM = 8

/** The keys of what was submitted in this run, typed ones included. Memory only, never logged. */
type Submitted = { delivered: boolean; waiting: number }

/** Keys that ComfyUI was given as they are, the longest unused first. Only ever in memory. */
const submitted = new Map<string, Submitted>()
export const SUBMITTED_KEYS_MAX = 500

/**
 * Notes keys that are about to be given to ComfyUI as they are, for cleaning what comes back, which
 * is fetched after the task is over. The answer is told whether they got there: `false` only where
 * it is certain that they did not, and they are forgotten unless another submission holds them.
 */
export const rememberKeys = (keys: Iterable<string>): ((delivered: boolean) => void) => {
  const mine: Array<[string, Submitted]> = []
  for (const key of new Set(keys)) {
    if (key === '') continue
    const held = submitted.get(key) ?? { delivered: false, waiting: 0 }
    held.waiting += 1
    submitted.delete(key)
    submitted.set(key, held)
    mine.push([key, held])
  }
  for (const oldest of submitted.keys()) {
    if (submitted.size <= SUBMITTED_KEYS_MAX) break
    submitted.delete(oldest)
  }
  let told = false
  return (delivered) => {
    if (told) return
    told = true
    for (const [key, held] of mine) {
      held.waiting -= 1
      held.delivered ||= delivered
      if (!held.delivered && held.waiting === 0 && submitted.get(key) === held)
        submitted.delete(key)
    }
  }
}

export const forgetSubmittedKeys = (): void => submitted.clear()

export const forgetKeysForTests = (): void => {
  forgetSubmittedKeys()
  warned.clear()
}

const configuredKeys = async (): Promise<string[]> => {
  try {
    const { getConfig } = await import('../config/config')
    return configuredModelKeys(getConfig())
  } catch {
    return []
  }
}

const keysToClean = async (): Promise<string[]> => [
  ...new Set([...(await configuredKeys()), ...submitted.keys()])
]

export type KeyWarning = { fileName: string }

const listeners = new Set<(warning: KeyWarning) => void>()
const flagged = new WeakSet<object>()
/** What a warning has been given for: the same file fetched again says nothing new. */
const warned = new Set<string>()

/** The passphrase that `llmKeyRelay` gives ComfyUI in place of a key. */
const PASSPHRASE = /^mp-relay-[A-Za-z0-9_-]{32}/
const PASSPHRASE_LENGTH = 41

/**
 * A file that is not taken apart is reported as soon as anything stands in a field named like a key
 * box, and behind the relay that is the passphrase. Whether, without the passphrases, there is
 * nothing to report.
 */
const holdsPassphrasesOnly = (bytes: Uint8Array, keys: string[], mimeType: string): boolean => {
  const copy = Buffer.from(bytes)
  let blanked = false
  for (let at = copy.indexOf('mp-relay-'); at >= 0; at = copy.indexOf('mp-relay-', at + 1)) {
    if (!PASSPHRASE.test(copy.toString('latin1', at, at + PASSPHRASE_LENGTH))) continue
    copy.fill(' ', at, at + PASSPHRASE_LENGTH)
    blanked = true
  }
  return blanked && !cleanPictureKeys(copy, { keys, mimeType }).stillThere
}

/** Told of every file that may still hold a key. Returns how to stop being told. */
export const onKeyWarning = (listener: (warning: KeyWarning) => void): (() => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Whether these bytes, or this response, may still hold a key. */
export const mayHoldKey = (output: object): boolean => flagged.has(output)

const MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

export const mimeTypeOf = (fileName: string | undefined): string =>
  MIME_TYPES[(fileName ?? '').split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'

export async function cleanOutputBytes(
  bytes: Uint8Array,
  mimeType: string,
  fileName: string
): Promise<Uint8Array> {
  const keys = await keysToClean()
  const result = cleanPictureKeys(bytes, { keys, mimeType })
  const output = result.changed ? result.bytes : bytes
  if (result.stillThere && !holdsPassphrasesOnly(output, keys, mimeType)) {
    flagged.add(output)
    const id = `${createHash('sha256').update(output).digest('hex')} ${fileName}`
    // Not counted as said while nobody listens.
    if (listeners.size > 0 && !warned.has(id)) {
      warned.add(id)
      for (const listener of listeners) listener({ fileName })
    }
  }
  return output
}

/**
 * For a picture that is saved as it arrives: read whole, cleaned, and handed on as a response of
 * the same kind. Anything else is passed through untouched.
 */
export async function cleanOutputResponse(response: Response, fileName: string): Promise<Response> {
  const type = String(response.headers.get('content-type') || '')
    .split(';', 1)[0]!
    .trim()
    .toLowerCase()
  if (!response.ok || !response.body || !type.startsWith('image/')) return response
  const { DEFAULT_MANAGED_MEDIA_MAX_BYTES: most } = await import('../llmProxy/managedMediaStore')
  const declared = response.headers.get('content-length')
  // What the caller refuses anyway is left for it to refuse.
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > most)) return response
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > most) {
      await reader.cancel()
      throw new Error(`ComfyUI output exceeds the ${most} byte limit`)
    }
    chunks.push(value)
  }
  const original = Buffer.concat(chunks)
  const bytes = await cleanOutputBytes(original, type, fileName)
  const headers = new Headers(response.headers)
  // The length the server gave is that of what it sent.
  if (bytes !== original && headers.has('content-length'))
    headers.set('content-length', String(bytes.byteLength))
  const handedOn = new Response(new Uint8Array(bytes), {
    status: response.status,
    statusText: response.statusText,
    headers
  })
  if (flagged.has(bytes)) flagged.add(handedOn)
  return handedOn
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object'

/**
 * Changes `value` where it stands. `inKeyBox`: it stands in an input that is named like a key.
 * `emptied`: whatever stands in such an input goes, recognised or not.
 */
const scrub = (value: unknown, keys: string[], inKeyBox: boolean, emptied = false): unknown => {
  if (typeof value === 'string') {
    const held = value.trim().replace(/^Bearer\s+/i, '')
    if (inKeyBox && (emptied || couldBeKey(held) || keys.includes(held))) return ''
    return keys.reduce(
      (text, key) => (key.length >= SEARCHED_FROM ? text.split(key).join('') : text),
      value
    )
  }
  if (Array.isArray(value)) {
    // A link names a node, and a node in a subgraph has a name as long as a key.
    if (inKeyBox && isLink(value)) return value
    value.forEach((one, at) => {
      value[at] = scrub(one, keys, inKeyBox, emptied)
    })
  } else if (isRecord(value)) {
    for (const [name, one] of Object.entries(value))
      value[name] = scrub(one, keys, KEY_INPUT.test(name), emptied)
  }
  return value
}

/** For JSON that was just read: its history holds the prompt, and its errors the node inputs. */
export async function scrubKeys<T>(value: T): Promise<T> {
  scrub(value, await keysToClean(), false)
  return value
}

/**
 * For the events of ComfyUI, without waiting, since they must keep their order. Takes the keys that
 * were submitted in this run and those that are configured now; `config` is read for each event.
 */
export function scrubEventKeys<T>(value: T, config: () => Config | undefined): T {
  let configured: string[] = []
  try {
    configured = configuredModelKeys(config())
  } catch {
    // The boxes and the submitted keys are still taken out.
  }
  scrub(value, [...new Set([...configured, ...submitted.keys()])], false, true)
  return value
}
