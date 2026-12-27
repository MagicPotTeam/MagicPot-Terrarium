/**
 * Takes the keys out of what is recorded about a task (a queue item, a history entry, an event, a
 * failure archive) before it is shown, written or logged. What it is given is not changed.
 *
 * - An input named for a key (`KEY_INPUT`, and the two of Comfy.org), and any other input that
 *   `planKeySwap` finds a key written in: what stands there is replaced, however short, unless it is
 *   a stand-in.
 * - A quick app's entry whose `slot` leads to such an input: its default and preset values.
 * - The same text elsewhere: MagicPot's own keys and those found above are replaced inside any
 *   string when they can be searched for (`searchable`); a shorter one that is not a word only where
 *   it is the whole string. Numbers are never touched.
 * - Not found: outside a key input, a key shorter than 16 characters of nothing but letters, `-` and
 *   `_`; and a key that a workflow puts together from pieces, in the pieces.
 */
import { COMFY_ORG_SECRET_FIELDS, MASKED_KEY } from '@shared/comfy/maskedKey'
import type { Workflow } from '@shared/comfy/types'
import {
  isWord,
  KEY_INPUT,
  PASSING_INPUTS,
  PLACEHOLDERS,
  planKeySwap,
  searchable
} from './llmKeySwap'

const MAX_DEPTH = 100
const MAX_VALUES = 1_000_000
const MAX_KEYS = 500
const BEARER = /^\s*Bearer\s+/i

type Known = {
  /** Every key met, without `Bearer`. */
  keys: Set<string>
  /** The `inputs` objects that hold a key under a name that does not say so. */
  boxes: Map<object, Set<string>>
  /** Node id to the keys written in that node, for the `widgets_values` of the same node. */
  byNode: Map<string, Set<string>>
  /** `<node>.inputs.<name>` of those boxes, as a quick app's `slot` names them. */
  slots: Set<string>
  /** Entries with a `slot`, gone through once every box is known. */
  slotted: Set<Record<string, unknown>>
  /** Keys that are to stay where they are. */
  keep: ReadonlySet<string>
}

/**
 * The fields of a quick app's entry that hold what its box starts with. The entry types of today
 * have no such field (a box starts with what the workflow holds); a package written by hand or a
 * later type may have one, so it is looked at all the same.
 */
const SLOT_VALUE = /^(default|initial|preset|value|option)/i
const SLOT = /^(?:\$\.)?([^.]+)\.inputs\.([^.]+)$/

const leadsToKey = (slot: unknown, known: Known): boolean => {
  const parts = typeof slot === 'string' ? SLOT.exec(slot) : null
  return (
    parts !== null && (isSecretName(parts[2]!) || known.slots.has(`${parts[1]}.inputs.${parts[2]}`))
  )
}

type Change = (text: string) => string

/** Counts what has been gone through; a record beyond these is not one of ComfyUI's. */
type Budget = { left: number }

const spend = (budget: Budget, depth: number): void => {
  budget.left -= 1
  if (budget.left < 0 || depth > MAX_DEPTH) throw new Error('record too large to mask')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Bytes and dates are no JSON: they are handed on as they are. */
const isOpaque = (value: object): boolean => ArrayBuffer.isView(value) || value instanceof Date

/** An error's name, message and stack are not among its own enumerable properties. */
const entriesOf = (value: Record<string, unknown>): Array<[string, unknown]> =>
  value instanceof Error
    ? Object.entries({
        ...value,
        name: (value as Error).name,
        message: (value as Error).message,
        stack: (value as Error).stack
      })
    : Object.entries(value)

const isSecretName = (name: string): boolean =>
  KEY_INPUT.test(name) || COMFY_ORG_SECRET_FIELDS.has(name)

/** `["5", 0]`: an input that takes another node's output. */
export const isLink = (value: unknown[]): boolean =>
  value.length === 2 &&
  (typeof value[0] === 'string' || typeof value[0] === 'number') &&
  Number.isInteger(value[1])

const heldIn = (value: string): string => value.replace(BEARER, '').trim()

const isKey = (held: string): boolean =>
  held !== '' && !PLACEHOLDERS.has(held.toLowerCase()) && !held.includes(MASKED_KEY)

const masked = (value: string): string => `${BEARER.exec(value)?.[0] ?? ''}${MASKED_KEY}`

const emptyKey: Change = (text) => (isKey(heldIn(text)) ? masked(text) : text)

/** A copy of what stands in a key input, with `change` applied to every text in it. */
function inBox(value: unknown, change: Change, budget: Budget, depth: number): unknown {
  spend(budget, depth)
  if (typeof value === 'string') return change(value)
  if (Array.isArray(value))
    return isLink(value) ? [...value] : value.map((v) => inBox(v, change, budget, depth + 1))
  if (!isRecord(value) || isOpaque(value)) return value
  return Object.fromEntries(
    entriesOf(value).map(([name, v]) => [name, inBox(v, change, budget, depth + 1)])
  )
}

const addTo = <K>(map: Map<K, Set<string>>, at: K, one: string): void => {
  map.set(at, (map.get(at) ?? new Set()).add(one))
}

/** The keys that a workflow (ComfyUI's `prompt` form) has written in its nodes. */
function learnWorkflow(
  workflow: Record<string, unknown>,
  configured: readonly string[],
  known: Known,
  budget: Budget
): void {
  const inputsOf = (id: string): Record<string, unknown> | undefined => {
    const node = workflow[id]
    return isRecord(node) && isRecord(node.inputs) ? node.inputs : undefined
  }
  const learn = (id: string, value: unknown): void => {
    inBox(
      value,
      (text) => {
        const held = heldIn(text)
        if (isKey(held)) {
          known.keys.add(held)
          addTo(known.byNode, id, held)
        }
        return text
      },
      budget,
      0
    )
  }

  // Where a key box is fed from, empty as yet perhaps: a quick app may start it with a value.
  const followed = new Set<string>()
  const follow = (value: unknown): void => {
    if (!Array.isArray(value) || !isLink(value) || followed.has(String(value[0]))) return
    const id = String(value[0])
    followed.add(id)
    for (const name of PASSING_INPUTS) {
      known.slots.add(`${id}.inputs.${name}`)
      follow(inputsOf(id)?.[name])
    }
  }

  for (const id of Object.keys(workflow))
    for (const [name, value] of Object.entries(inputsOf(id) ?? {}))
      if (isSecretName(name)) {
        learn(id, value)
        follow(value)
      }

  // Keys that are written somewhere else and handed to a key input over a link.
  const plan = planKeySwap(workflow as unknown as Workflow, {
    configured: [...configured],
    local: false
  })
  for (const { nodeId, input } of [
    ...plan.exposed,
    ...plan.blanks,
    ...plan.swaps.map((swap) => swap.key)
  ]) {
    const inputs = inputsOf(nodeId)
    if (!inputs) continue
    addTo<object>(known.boxes, inputs, input)
    known.slots.add(`${nodeId}.inputs.${input}`)
    learn(nodeId, inputs[input])
  }
}

function learnFrom(
  value: unknown,
  configured: readonly string[],
  known: Known,
  budget: Budget,
  depth: number
): void {
  spend(budget, depth)
  if (value === null || typeof value !== 'object' || isOpaque(value)) return
  if (Array.isArray(value)) {
    for (const item of value) learnFrom(item, configured, known, budget, depth + 1)
    return
  }
  const record = value as Record<string, unknown>
  const isWorkflow = Object.values(record).some(
    (node) => isRecord(node) && typeof node.class_type === 'string' && isRecord(node.inputs)
  )
  if (isWorkflow) learnWorkflow(record, configured, known, budget)
  if (typeof record.slot === 'string') known.slotted.add(record)
  const add: Change = (text) => {
    if (isKey(heldIn(text))) known.keys.add(heldIn(text))
    return text
  }
  // `node_errors` tells of a refused value beside the name of its input.
  const refused = typeof record.input_name === 'string' && isSecretName(record.input_name)
  for (const [name, inner] of entriesOf(record)) {
    if (isSecretName(name) || (refused && name === 'received_value')) inBox(inner, add, budget, 0)
    else learnFrom(inner, configured, known, budget, depth + 1)
  }
}

/** Whether a `node_errors` entry is about a key input: its words may quote the key. */
const isAboutKey = (info: unknown): boolean =>
  isRecord(info) && typeof info.input_name === 'string' && isSecretName(info.input_name)

/** What becomes of a text that is not in a key input. */
function replacer(keys: ReadonlySet<string>): Change {
  const long = [...keys]
    .filter(searchable)
    // As it is, and as it stands in JSON that is inside a string.
    .flatMap((key) => [...new Set([key, JSON.stringify(key).slice(1, -1)])])
    .sort((a, b) => b.length - a.length)
  const whole = new Set([...keys].filter((key) => !searchable(key) && !isWord(key)))
  return (text) => {
    if (whole.has(heldIn(text))) return masked(text)
    return long.reduce(
      (out, key) => (out.includes(key) ? out.split(key).join(MASKED_KEY) : out),
      text
    )
  }
}

function copy(
  value: unknown,
  known: Known,
  replace: Change,
  budget: Budget,
  depth: number
): unknown {
  spend(budget, depth)
  if (typeof value === 'string') return replace(value)
  if (value === null || typeof value !== 'object' || isOpaque(value)) return value
  if (Array.isArray(value)) return value.map((v) => copy(v, known, replace, budget, depth + 1))

  const record = value as Record<string, unknown>
  // There every known key goes, however short it is.
  const within: Change = !isAboutKey(record.extra_info)
    ? replace
    : (text) =>
        replace(
          [...known.keys]
            .sort((a, b) => b.length - a.length)
            .reduce((out, key) => out.split(key).join(MASKED_KEY), text)
        )
  const boxes = known.boxes.get(record)
  const refused = typeof record.input_name === 'string' && isSecretName(record.input_name)
  const inNode =
    record.widgets_values === undefined ? undefined : known.byNode.get(String(record.id))
  const forKey = leadsToKey(record.slot, known)
  return Object.fromEntries(
    entriesOf(record).map(([name, inner]) => {
      if (
        isSecretName(name) ||
        boxes?.has(name) ||
        (refused && name === 'received_value') ||
        (forKey && SLOT_VALUE.test(name))
      )
        return [
          name,
          inBox(
            inner,
            (text) => (known.keep.has(heldIn(text)) ? text : emptyKey(text)),
            budget,
            depth + 1
          )
        ]
      if (name === 'widgets_values' && inNode) {
        const here: Change = (text) =>
          inNode.has(heldIn(text)) && !known.keep.has(heldIn(text)) ? masked(text) : within(text)
        return [name, inBox(inner, here, budget, depth + 1)]
      }
      return [name, copy(inner, known, within, budget, depth + 1)]
    })
  )
}

/**
 * A copy of the record with its keys taken out, or `null` when that could not be done; then nothing
 * of the record is to be shown or written. `alsoFrom` is where keys may be learnt besides the record
 * itself, such as the task's workflow when only its result is masked. `keep` names keys that stay.
 */
export function maskRecordKeys<T>(
  record: T,
  from: {
    configured?: readonly string[]
    alsoFrom?: readonly unknown[]
    keep?: readonly string[]
  } = {}
): { value: T } | null {
  try {
    const keep = new Set((from.keep ?? []).map(heldIn))
    // A key that stays is not one to look for.
    const configured = (from.configured ?? []).filter((key) => !keep.has(heldIn(key)))
    const known: Known = {
      keys: new Set(),
      boxes: new Map(),
      byNode: new Map(),
      slots: new Set(),
      slotted: new Set(),
      keep
    }
    for (const key of configured) if (isKey(heldIn(key))) known.keys.add(heldIn(key))
    const learning = { left: 4 * MAX_VALUES }
    for (const source of [record, ...(from.alsoFrom ?? [])])
      learnFrom(source, configured, known, learning, 0)
    for (const entry of known.slotted)
      if (leadsToKey(entry.slot, known))
        for (const [name, value] of Object.entries(entry))
          if (SLOT_VALUE.test(name))
            inBox(
              value,
              (text) => {
                if (isKey(heldIn(text))) known.keys.add(heldIn(text))
                return text
              },
              learning,
              0
            )
    if (known.keys.size > MAX_KEYS) return null
    for (const key of known.keep) known.keys.delete(key)
    return { value: copy(record, known, replacer(known.keys), { left: MAX_VALUES }, 0) as T }
  } catch {
    // What went wrong may quote the record, so it is not passed on.
    return null
  }
}
