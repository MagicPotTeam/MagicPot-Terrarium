/**
 * The user's word that a model key may be given to ComfyUI as it is. "Always" is kept in a file of
 * its own that only this module reads and writes: no key and no hash of one is in it. "This time"
 * is kept in memory. Only the window of the app can give either (`svcModelKeyConsentImpl`).
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import {
  KEY_SEND_REASONS,
  type KeySendConsent,
  type KeySendReason
} from '@shared/api/svcModelKeyConsent'
import { authorizeMagicAgentApprovalRenderer } from '../magicAgentRuntime/trustedRouteBinding'

const CONSENTS_FILENAME = 'model-key-consents.json'
const VERSION = 1
/** Questions and answers that nothing came of are forgotten past this many. */
const MOST_PENDING = 100

/** What was asked about, and allowed, for one ComfyUI. */
export type KeySendTarget = {
  comfyBaseUrl: string
  reasons: KeySendReason[]
  modelConfigIds: string[]
  /** Origins of the model addresses; `none` and `unknown` where there is none to name. */
  destinations: string[]
}

/** What one submission may rely on. Made in main; nothing a page sends is taken over as it is. */
export type KeySendAllowance = {
  qAppKey?: string
  /** Whether an earlier "always" counts for it. */
  standing: boolean
  /** What the user allowed for this run. */
  once?: KeySendTarget[]
}

export type KeySendWanted = KeySendTarget & { unrecognized: boolean }

export const comfyAddress = (url: string): string => {
  try {
    return new URL(url).href.replace(/\/+$/, '')
  } catch {
    return url.replace(/\/+$/, '')
  }
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isText)

const FIELDS = ['id', 'qAppKey', 'comfyBaseUrl', 'reasons', 'modelConfigIds', 'destinations', 'at']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isReason = (value: string): boolean => KEY_SEND_REASONS.some((reason) => reason === value)

const isReasonList = (value: unknown): value is KeySendReason[] =>
  isTextList(value) && value.every(isReason)

const isConsent = (value: unknown): value is KeySendConsent =>
  isRecord(value) &&
  Object.keys(value).every((name) => FIELDS.includes(name)) &&
  isText(value.id) &&
  isText(value.qAppKey) &&
  isText(value.comfyBaseUrl) &&
  isReasonList(value.reasons) &&
  isTextList(value.modelConfigIds) &&
  (value.destinations === undefined || isTextList(value.destinations)) &&
  value.modelConfigIds.length > 0 &&
  typeof value.at === 'number'

/** Anything but exactly what this module writes is no consent at all. */
const parse = (text: string): KeySendConsent[] | null => {
  try {
    const stored: unknown = JSON.parse(text)
    if (!isRecord(stored)) return null
    const { version, consents } = stored
    return Object.keys(stored).every((name) => name === 'version' || name === 'consents') &&
      version === VERSION &&
      Array.isArray(consents) &&
      consents.every(isConsent)
      ? consents
      : null
  } catch {
    return null
  }
}

/** What a newer "always" takes the place of: the same quick app, ComfyUI and model configurations. */
const groupOf = (
  one: Pick<KeySendConsent, 'qAppKey' | 'comfyBaseUrl' | 'modelConfigIds' | 'destinations'>
): string =>
  JSON.stringify([
    one.qAppKey,
    one.comfyBaseUrl,
    [...one.modelConfigIds].sort(),
    [...(one.destinations ?? [])].sort()
  ])

const within = (wanted: string[], allowed: string[] | undefined): boolean =>
  allowed !== undefined && wanted.every((one) => allowed.includes(one))

export function createModelKeyConsentStore(dependencies: { file(): Promise<string> }) {
  let writing: Promise<unknown> = Promise.resolve()

  const load = async (): Promise<{ consents: KeySendConsent[]; broken: boolean }> => {
    let text: string
    try {
      text = await fs.readFile(await dependencies.file(), 'utf8')
    } catch (error) {
      const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      return { consents: [], broken: !missing }
    }
    const consents = parse(text)
    return consents === null ? { consents: [], broken: true } : { consents, broken: false }
  }

  const change = (to: (consents: KeySendConsent[]) => KeySendConsent[]): Promise<void> => {
    const next = writing.then(async () => {
      const file = await dependencies.file()
      const { consents, broken } = await load()
      await fs.mkdir(path.dirname(file), { recursive: true })
      // What cannot be read is put aside, not written over.
      if (broken) await fs.rename(file, `${file}.${Date.now()}.bad`)
      const temporary = `${file}.${randomUUID()}.tmp`
      await fs.writeFile(
        temporary,
        JSON.stringify({ version: VERSION, consents: to(consents) }, null, 2),
        'utf8'
      )
      // A file that cannot be read back would pass for no consent at all, with everything in it.
      if (parse(await fs.readFile(temporary, 'utf8')) === null) {
        await fs.rm(temporary, { force: true })
        throw new Error('What was to be stored about model keys cannot be read back.')
      }
      await fs.rename(temporary, file)
    })
    writing = next.catch(() => undefined)
    return next
  }

  return {
    list: async (): Promise<KeySendConsent[]> => (await load()).consents,
    async add(records: Array<Omit<KeySendConsent, 'id' | 'at'>>): Promise<void> {
      // Records are never put together: that would add up to something the user never said.
      // Only these fields: with one that is not known, the whole file would count as broken.
      const kept = records.map(
        ({ qAppKey, comfyBaseUrl, reasons, modelConfigIds, destinations }) => ({
          id: randomUUID(),
          at: Date.now(),
          qAppKey,
          comfyBaseUrl: comfyAddress(comfyBaseUrl),
          reasons,
          modelConfigIds,
          destinations
        })
      )
      const replaced = new Set(kept.map(groupOf))
      await change((consents) => [
        ...consents.filter((old) => !replaced.has(groupOf(old))),
        ...kept
      ])
    },
    revoke: (id: string): Promise<void> =>
      change((consents) => consents.filter((one) => one.id !== id)),
    /**
     * Whether an earlier "always" covers this: the same quick app and ComfyUI, no reason that was
     * not there then, and only keys of model configurations that were in use then.
     */
    async covers(qAppKey: string, wanted: KeySendWanted): Promise<boolean> {
      if (wanted.unrecognized || wanted.destinations.includes('unknown')) return false
      const address = comfyAddress(wanted.comfyBaseUrl)
      return (await load()).consents.some(
        (one) =>
          one.qAppKey === qAppKey &&
          one.comfyBaseUrl === address &&
          wanted.reasons.every((reason) => one.reasons.includes(reason)) &&
          wanted.modelConfigIds.every((id) => one.modelConfigIds.includes(id)) &&
          within(wanted.destinations, one.destinations)
      )
    }
  }
}

export type ModelKeyConsentStore = ReturnType<typeof createModelKeyConsentStore>

export const modelKeyConsentStore: ModelKeyConsentStore = createModelKeyConsentStore({
  file: async () =>
    path.join((await import('../config/buildEnv')).getBuildEnv().pathMap.data, CONSENTS_FILENAME)
})

const sameIds = (some: string[], other: string[]): boolean =>
  JSON.stringify([...some].sort()) === JSON.stringify([...other].sort())

export async function isKeySendAllowed(
  store: Pick<ModelKeyConsentStore, 'covers'>,
  allowance: KeySendAllowance | undefined,
  wanted: KeySendWanted
): Promise<boolean> {
  if (allowance === undefined) return false
  const address = comfyAddress(wanted.comfyBaseUrl)
  const forThisRun = allowance.once?.some(
    (one) =>
      comfyAddress(one.comfyBaseUrl) === address &&
      wanted.reasons.every((reason) => one.reasons.includes(reason)) &&
      sameIds(one.modelConfigIds, wanted.modelConfigIds) &&
      within(wanted.destinations, one.destinations)
  )
  if (forThisRun) return true
  return (
    allowance.standing &&
    allowance.qAppKey !== undefined &&
    (await store.covers(allowance.qAppKey, wanted))
  )
}

const remember = <T>(map: Map<string, T>, value: T): string => {
  const id = randomUUID()
  map.set(id, value)
  for (const oldest of map.keys()) {
    if (map.size <= MOST_PENDING) break
    map.delete(oldest)
  }
  return id
}

export type PendingKeyAsk = {
  qAppKey?: string
  canAlways: boolean
  targets: KeySendTarget[]
}

const asks = new Map<string, PendingKeyAsk>()
const grants = new Map<string, { qAppKey?: string; targets: KeySendTarget[] }>()

export const holdKeyAsk = (ask: PendingKeyAsk): string => remember(asks, ask)

/** A question is answered once. */
export const takeKeyAsk = (askId: string): PendingKeyAsk | undefined => {
  const ask = asks.get(askId)
  asks.delete(askId)
  return ask
}

export const grantKeySendOnce = (qAppKey: string | undefined, targets: KeySendTarget[]): string =>
  remember(grants, { qAppKey, targets })

/** Whether the call comes from the main frame of the window of the app. */
export function isFromAppWindow(invocation: ServiceInvocationContext | undefined): boolean {
  if (invocation === undefined) return false
  try {
    authorizeMagicAgentApprovalRenderer(invocation)
    return true
  } catch {
    return false
  }
}

const savedQuickAppRequests = new WeakSet<object>()

/**
 * For code of main that submits without a page: says that the workflow of this request is the one
 * that is saved in the quick app it names. A page cannot say this: it is the object that is marked.
 */
export const markSavedQuickAppRequest = (request: object): void => {
  savedQuickAppRequests.add(request)
}

export function keySendAllowance(from: {
  invocation: ServiceInvocationContext | undefined
  request: object
  qAppKey: string | undefined
  consentId: string | undefined
}): KeySendAllowance {
  const { invocation, request, qAppKey, consentId } = from
  const inWindow = isFromAppWindow(invocation)
  let once: KeySendTarget[] | undefined
  if (inWindow && consentId !== undefined) {
    const grant = grants.get(consentId)
    if (grant !== undefined && grant.qAppKey === qAppKey) {
      once = grant.targets
      grants.delete(consentId)
    }
  }
  return {
    ...(qAppKey ? { qAppKey } : {}),
    standing: inWindow || (invocation === undefined && savedQuickAppRequests.has(request)),
    ...(once ? { once } : {})
  }
}

/** What is stored beside a batch job: "this time" ends with the app, so it is left out. */
export const storedKeySendAllowance = (
  allowance: KeySendAllowance | undefined
): KeySendAllowance | undefined =>
  allowance === undefined ? undefined : readKeySendAllowance(allowance)

/** Reads back what was stored beside a batch job; anything else allows nothing. */
export function readKeySendAllowance(value: unknown): KeySendAllowance | undefined {
  if (!isRecord(value)) return undefined
  return {
    ...(isText(value.qAppKey) ? { qAppKey: value.qAppKey } : {}),
    standing: value.standing === true
  }
}
