/**
 * Which inputs of a workflow hold a model's address, key and name, and how a link to one is
 * followed. The check before sending and the filling of a form both go by these.
 */
export const URL_INPUT = /(^|_)(base_?url|api_base|api_url)$/i
export const KEY_INPUT = /(api_?key|access_?token|auth_token|secret_?key)$/i
/** Of the inputs of the node a link comes from, those that hand a text on. */
export const PASSING_INPUTS = ['value', 'string', 'text']
export const MODEL_INPUT = /(^|_)model(_?name)?$/i

export type Slot = { nodeId: string; input: string }
export type NodeInputs = Map<string, Record<string, unknown>>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function nodeInputs(workflow: unknown): NodeInputs {
  const nodes: NodeInputs = new Map()
  for (const [id, node] of Object.entries(isRecord(workflow) ? workflow : {}))
    if (isRecord(node) && isRecord(node.inputs)) nodes.set(id, node.inputs)
  return nodes
}

export const linkedNode = (nodes: NodeInputs, value: unknown): string | null =>
  Array.isArray(value) &&
  value.length === 2 &&
  (typeof value[0] === 'string' || typeof value[0] === 'number') &&
  typeof value[1] === 'number' &&
  nodes.has(String(value[0]))
    ? String(value[0])
    : null

/** The text an input comes to, and the inputs it was followed through. */
export function followInput(
  nodes: NodeInputs,
  nodeId: string,
  input: string,
  like: RegExp,
  through: Slot[] = [],
  depth = 5
): (Slot & { value: string; through: Slot[] }) | null {
  const value = nodes.get(nodeId)?.[input]
  if (typeof value === 'string') return { nodeId, input, value, through }
  const source = linkedNode(nodes, value)
  if (source === null || through.length >= depth) return null
  const inputs = Object.keys(nodes.get(source) ?? {})
  const alike = inputs.filter((name) => like.test(name))
  const passing = inputs.filter((name) => PASSING_INPUTS.includes(name))
  // The same name first: that of a key before the text beside it.
  const next = inputs.includes(input)
    ? input
    : alike.length === 1
      ? alike[0]
      : passing.length === 1
        ? passing[0]
        : undefined
  return next === undefined
    ? null
    : followInput(nodes, source, next, like, [...through, { nodeId, input }], depth)
}

/** The nodes an input takes its value from, however far up. */
export function nodesAbove(nodes: NodeInputs, value: unknown, seen = new Set<string>()): string[] {
  const source = linkedNode(nodes, value)
  if (source === null || seen.has(source)) return [...seen]
  seen.add(source)
  for (const one of Object.values(nodes.get(source) ?? {})) nodesAbove(nodes, one, seen)
  return [...seen]
}

/** An address the relay of MagicPot gave out for one task. It means nothing afterwards. */
export const isRelayAddress = (value: string): boolean =>
  /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/r\/[0-9a-f]{32}(\/|$)/i.test(value.trim())

export const hasRelayAddress = (workflow: unknown): boolean =>
  [...nodeInputs(workflow).values()].some((inputs) =>
    Object.values(inputs).some((value) => typeof value === 'string' && isRelayAddress(value))
  )

export type ModelSlot = {
  /** The nodes whose model this is a part of. */
  of: string[]
  address: boolean
}

/**
 * Says of a slot of a form, such as `$.1.inputs.base_url`, whether it holds part of the address,
 * key or name of a model, by the name of the input it leads to and never by what fills it.
 */
export function modelSlots(template: unknown): (slot: string) => ModelSlot | null {
  const nodes = nodeInputs(template)
  const parts: Array<{ path: string; of: string; address: boolean }> = []
  for (const [id, inputs] of nodes) {
    const names = Object.keys(inputs)
    if (!names.some((name) => URL_INPUT.test(name) || KEY_INPUT.test(name))) continue
    for (const name of names) {
      const address = URL_INPUT.test(name)
      if (!address && !KEY_INPUT.test(name) && !MODEL_INPUT.test(name)) continue
      parts.push({ path: `${id}.inputs.${name}`, of: id, address })
      for (const above of nodesAbove(nodes, inputs[name]))
        for (const from of Object.keys(nodes.get(above) ?? {}))
          parts.push({ path: `${above}.inputs.${from}`, of: id, address })
    }
  }
  return (slot) => {
    const path = slot.replace(/^\$\./, '')
    const found = parts.filter((part) => part.path === path || part.path.startsWith(`${path}.`))
    // Whatever the workflow has there now, the name says what would be written.
    const [, nodeId, , name = ''] = /^([^.]+)\.(inputs)\.([^.]+)$/.exec(path) ?? []
    const address = URL_INPUT.test(name)
    if (nodeId !== undefined && (address || KEY_INPUT.test(name)))
      found.push({ path, of: nodeId, address })
    if (found.length === 0) return null
    return {
      of: [...new Set(found.map((part) => part.of))],
      address: found.some((part) => part.address)
    }
  }
}
