/**
 * Finds the model keys in a workflow that is about to be given to ComfyUI, and which of them the
 * relay can stand for: a key with the address it is used at. Nothing here changes what it is given.
 */
import os from 'node:os'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'
import type { KeySendReason } from '@shared/api/svcModelKeyConsent'
import { SHORTEST_KEY } from './llmKeyRelay'
import {
  followInput,
  KEY_INPUT,
  linkedNode,
  nodeInputs,
  PASSING_INPUTS,
  URL_INPUT,
  type Slot
} from '@shared/comfy/llmInputs'

export { KEY_INPUT, PASSING_INPUTS, type Slot }

/** The reasons are those the user is asked about; see `svcModelKeyConsent`. */
export type ExposedKeyWhy = KeySendReason

/** A key that will be in the pictures as it is. No value: this is for showing and logging. */
export type ExposedKey = {
  nodeId: string
  input: string
  why: ExposedKeyWhy
  /** The nodes that get this key and have no model address; with one they could be protected. */
  unaddressed?: string[]
}

/** A key and the address it goes to: both are replaced, or neither. */
export type KeySwap = {
  url: Slot
  key: Slot
  address: string
  apiKey: string
  /** `Bearer ` where the value had it. */
  prefix: string
}

export type KeyPlan = { swaps: KeySwap[]; blanks: Slot[]; exposed: ExposedKey[] }

/** Stand-ins that services without keys are given. */
export const PLACEHOLDERS = new Set([
  'none',
  'null',
  'empty',
  'ollama',
  'lm-studio',
  'not-needed',
  'no-key-required',
  'sk-no-key-required',
  'placeholder',
  'api_key',
  'your_api_key',
  'your-api-key'
])
const BEARER = /^Bearer\s+/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const split = (value: string): { prefix: string; key: string } => {
  const trimmed = value.trim()
  const prefix = BEARER.exec(trimmed)?.[0] ?? ''
  return { prefix, key: trimmed.slice(prefix.length) }
}

export const couldBeKey = (key: string): boolean =>
  key.length >= SHORTEST_KEY && !PLACEHOLDERS.has(key.toLowerCase()) && !/\s/.test(key)

/** Whether a key can be searched for without hitting a word or a number that is meant otherwise. */
export const searchable = (key: string): boolean =>
  !PLACEHOLDERS.has(key.toLowerCase()) &&
  (key.length >= 2 * SHORTEST_KEY ||
    (key.length >= SHORTEST_KEY && /[a-z]/i.test(key) && /\d/.test(key)))

/** Letters alone, as what is typed in for a server that asks for no key. */
export const isWord = (key: string): boolean => /^[a-z_-]+$/i.test(key)

/** Every key that MagicPot holds for a model, however it is used. */
export function configuredModelKeys(config: Config | undefined): string[] {
  const profiles: LLMAPIProfile[] = [
    ...(config?.llm_config?.api_profiles ?? []),
    ...(config?.plugin_config?.api_profiles ?? [])
  ]
  const values = [
    ...profiles.flatMap((profile) => [profile.api_key, ...(profile.backup_api_keys ?? [])]),
    config?.remote_llm_server_config?.access_token,
    config?.local_llm_server_config?.access_token,
    ...(config?.local_llm_server_config?.access_tokens ?? []).map((entry) => entry.token)
  ]
  return [
    ...new Set(
      values.flatMap((value) => {
        const key = typeof value === 'string' ? split(value).key : ''
        return couldBeKey(key) ? [key] : []
      })
    )
  ]
}

/** Whether a ComfyUI at this address can reach what listens on 127.0.0.1 here. */
export function isThisComputer(baseUrl: string, interfaces = os.networkInterfaces()): boolean {
  let name: string
  try {
    name = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase()
  } catch {
    return false
  }
  if (name === 'localhost' || name === '::1' || name === '0.0.0.0') return true
  if (/^127\.\d+\.\d+\.\d+$/.test(name)) return true
  return Object.values(interfaces).some((list) =>
    list?.some((one) => one.address.toLowerCase() === name)
  )
}

type Found = Slot & {
  value: string
  /** The inputs whose links led here. */
  through: Slot[]
}
type Candidate = {
  identity: string
  slots: Found[]
  swap?: KeySwap
  blank?: Slot
}

/** What is written where a key would go, short of those of `PLACEHOLDERS`. */
const SHORT_STAND_INS = new Set([
  'null',
  'test',
  'token',
  'apikey',
  'api_key',
  'sk-xxx',
  'sk-...',
  'dummy',
  'fake',
  'local',
  'demo',
  'vllm'
])

/** `1234`, `abcdef`, `sk-1234`: digits or letters, each the one after the one before. */
const isCounting = (key: string): boolean => {
  const text = key.toLowerCase().replace(/^sk-/, '')
  return (
    /^(\d+|[a-z]+)$/.test(text) &&
    [...text].every((one, at) => at === 0 || one.charCodeAt(0) === text.charCodeAt(at - 1) + 1)
  )
}

/**
 * A key that is too short to be relayed, and is not a stand-in. What has fewer than four
 * characters, or one character over and over, is no secret.
 */
const isShortKey = (key: string): boolean =>
  key.length >= 4 &&
  key.length < SHORTEST_KEY &&
  !PLACEHOLDERS.has(key.toLowerCase()) &&
  !SHORT_STAND_INS.has(key.toLowerCase()) &&
  !isCounting(key) &&
  !/^(.)\1*$/.test(key) &&
  !/\s/.test(key)

/** Upper and lower case and digits: what a piece of a key looks like, and a name or a path rarely. */
const RANDOM_LOOKING = /^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9_-]{8,}$/

const idOf = (slot: Slot): string => JSON.stringify([slot.nodeId, slot.input])

export function planKeySwap(
  workflow: Workflow,
  options: { configured: readonly string[]; local: boolean }
): KeyPlan {
  const nodes = nodeInputs(workflow)

  const linked = (value: unknown): string | null => linkedNode(nodes, value)

  const holdsConfigured = (value: unknown): boolean => {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
    return options.configured.some((key) => text.includes(key))
  }

  const looksLikePartOfKey = (text: string): boolean =>
    text.length >= 4 &&
    !/\s/.test(text) &&
    !PLACEHOLDERS.has(text.toLowerCase()) &&
    (/^sk-/i.test(text) ||
      RANDOM_LOOKING.test(text) ||
      options.configured.some((key) => key.includes(text)))

  /** Every text written in the nodes that lead to this input. */
  const textsAbove = (value: unknown, seen = new Set<string>()): string[] => {
    const source = linked(value)
    if (source === null || seen.has(source)) return []
    seen.add(source)
    return Object.values(nodes.get(source) ?? {}).flatMap((one) =>
      typeof one === 'string' ? [one.trim()] : textsAbove(one, seen)
    )
  }

  /** A node input that gets a key, wherever that key is written. */
  type Use = Slot & { through: Slot[]; candidate: boolean; noAddress: boolean }

  const labelOf = (id: string): string => {
    const node = (workflow as Record<string, unknown>)[id]
    const type = isRecord(node) && typeof node.class_type === 'string' ? node.class_type : ''
    return type === '' ? `#${id}` : `${type} #${id}`
  }

  /** By the place where the key is written. */
  const uses = new Map<string, Use[]>()
  const reasons = new Map<string, ExposedKeyWhy>()
  const short = new Set<string>()
  const lost: ExposedKey[] = []
  const candidates: Candidate[] = []

  for (const [nodeId, inputs] of nodes) {
    const urlInputs = Object.keys(inputs).filter((name) => URL_INPUT.test(name))
    const keyInputs = Object.entries(inputs).filter(([name, value]) => {
      if (KEY_INPUT.test(name)) return true
      return typeof value === 'string' && options.configured.includes(split(value).key)
    })
    const ollama = inputs.is_ollama === true
    for (const [name] of keyInputs) {
      const key = followInput(nodes, nodeId, name, KEY_INPUT)
      if (key === null) {
        // A key that is put together from pieces. A node may also read one from a file or from
        // the environment, and then nothing above it looks like a key.
        if (textsAbove(inputs[name]).some(looksLikePartOfKey))
          lost.push({ nodeId, input: name, why: 'unclear' })
        continue
      }
      const { prefix, key: apiKey } = split(key.value)
      if (!couldBeKey(apiKey) && !isShortKey(apiKey)) continue
      const use: Use = {
        nodeId,
        input: name,
        through: key.through,
        candidate: false,
        noAddress: false
      }
      uses.set(idOf(key), [...(uses.get(idOf(key)) ?? []), use])
      const why = (reason: ExposedKeyWhy): void => void reasons.set(idOf(key), reason)
      // The node talks to Ollama on this computer and reads neither address nor key.
      if (ollama) {
        use.candidate = true
        candidates.push({ identity: 'blank', slots: [key], blank: key })
        continue
      }
      if (isShortKey(apiKey)) {
        short.add(idOf(key))
        continue
      }
      if (urlInputs.length === 0) {
        use.noAddress = true
        continue
      }
      const url =
        urlInputs.length === 1 ? followInput(nodes, nodeId, urlInputs[0]!, URL_INPUT) : null
      if (url === null) {
        why('unclear')
        continue
      }
      const address = url.value.trim()
      if (!/^https?:\/\//i.test(address)) {
        use.noAddress = true
        continue
      }
      if (/openai\.azure\.com/i.test(address)) {
        why('azure')
        continue
      }
      if (!options.local) {
        why('remote')
        continue
      }
      use.candidate = true
      candidates.push({
        identity: JSON.stringify([address, apiKey, prefix]),
        slots: [url, key],
        swap: { url, key, address, apiKey, prefix }
      })
    }
  }

  // One value can stand for one thing. What would leave a value with two meanings is dropped, and
  // then whatever shares a value with what was dropped.
  const identities = new Map<string, Set<string>>()
  for (const { identity, slots } of candidates)
    for (const slot of slots) {
      // An address is the same for every key that goes there; the key tells the grants apart.
      const set = identities.get(idOf(slot)) ?? new Set<string>()
      identities.set(idOf(slot), set.add(identity))
    }
  const dropped = new Set<string>(
    [...identities].filter(([, set]) => set.size > 1).map(([slot]) => slot)
  )
  // A written address that is also read somewhere without a key would lose its way.
  const followed = new Set(
    candidates.flatMap(({ slots }) => slots.flatMap((slot) => slot.through.map(idOf)))
  )
  for (const { swap } of candidates) {
    if (swap === undefined) continue
    const url = swap.url as Found
    if (url.through.length === 0) continue
    for (const [nodeId, inputs] of nodes)
      for (const [input, value] of Object.entries(inputs))
        if (linked(value) === url.nodeId && !followed.has(idOf({ nodeId, input })))
          dropped.add(idOf(url))
  }
  // One passphrase stands where the key is written, so everyone who gets the key would get it,
  // and a node that cannot have it sends it to the model's own server. Then the key stays as it is.
  const handingOn = new Set([...uses.values()].flat().flatMap((u) => u.through.slice(1).map(idOf)))
  const unaddressed = new Map<string, string[]>()
  const stranded = new Map<string, ExposedKeyWhy>()
  for (const [slot, all] of uses) {
    // Where a node takes the key over a link, the one that holds it is its source, not a user.
    const followedHere = all.filter((use) => use.through.length > 0)
    const ends = (followedHere.length > 0 ? followedHere : all).filter(
      (use) => !handingOn.has(idOf(use))
    )
    const without = ends.filter((use) => use.noAddress).map((use) => labelOf(use.nodeId))
    if (without.length > 0) unaddressed.set(slot, [...new Set(without)])
    if (ends.some((use) => !use.candidate)) {
      dropped.add(slot)
      stranded.set(slot, reasons.get(slot) ?? 'no-address')
    }
  }

  let alive = candidates
  for (;;) {
    const next = alive.filter((one) => !one.slots.some((slot) => dropped.has(idOf(slot))))
    if (next.length === alive.length) break
    for (const one of alive)
      if (!next.includes(one))
        for (const slot of one.slots) {
          dropped.add(idOf(slot))
          reasons.set(idOf(slot), 'shared')
        }
    alive = next
  }
  for (const [slot, why] of stranded) reasons.set(slot, why)

  const replaced = new Set(alive.flatMap(({ slots }) => slots.map(idOf)))
  const exposed: ExposedKey[] = [...lost]
  for (const [nodeId, inputs] of nodes)
    for (const [input, value] of Object.entries(inputs)) {
      if (linked(value) !== null || replaced.has(idOf({ nodeId, input }))) continue
      const written = typeof value === 'string' ? split(value).key : ''
      const named = KEY_INPUT.test(input) && couldBeKey(written)
      const tooShort =
        short.has(idOf({ nodeId, input })) || (KEY_INPUT.test(input) && isShortKey(written))
      // What a key input takes over a link is a key, whatever the input that holds it is named.
      const slot = idOf({ nodeId, input })
      const taken = uses.has(slot)
      if (!named && !tooShort && !taken && !holdsConfigured(value)) continue
      const whole = named || taken || options.configured.includes(written)
      const without = unaddressed.get(slot)
      exposed.push({
        nodeId,
        input,
        ...(without ? { unaddressed: without } : {}),
        why: tooShort
          ? 'short'
          : (reasons.get(idOf({ nodeId, input })) ?? (whole ? 'no-address' : 'unclear'))
      })
    }

  return {
    swaps: alive.flatMap(({ swap }) => (swap === undefined ? [] : [swap])),
    blanks: alive.flatMap(({ blank }) => (blank === undefined ? [] : [blank])),
    exposed
  }
}

/** A copy of the workflow with these values in it; the workflow itself when there are none. */
export function withValues(
  workflow: Workflow,
  values: ReadonlyArray<Slot & { value: string }>
): Workflow {
  if (values.length === 0) return workflow
  const copy = structuredClone(workflow) as unknown as Record<
    string,
    { inputs: Record<string, unknown> }
  >
  for (const { nodeId, input, value } of values) copy[nodeId]!.inputs[input] = value
  return copy as unknown as Workflow
}

/** A key as it is stored, without the `Bearer ` a workflow may put before it. */
export const bareKey = (value: string): string => split(value).key

/**
 * Of the nodes asked about, those whose every key, followed up its links, is one of the model
 * configurations here. A key that cannot be followed counts as someone else's.
 */
export function ownKeyNodes(
  workflow: unknown,
  nodeIds: readonly string[],
  configured: readonly string[]
): string[] {
  const nodes = nodeInputs(workflow)
  return nodeIds.filter((id) => {
    const names = Object.keys(nodes.get(id) ?? {}).filter((name) => KEY_INPUT.test(name))
    return (
      names.length > 0 &&
      names.every((name) => {
        const key = followInput(nodes, id, name, KEY_INPUT)
        return key !== null && configured.includes(bareKey(key.value))
      })
    )
  })
}
