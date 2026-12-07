import type { QAppCfgInput } from './cfgTypes'
import type {
  ObjectInfoMap,
  Workflow,
  WorkflowInputRef,
  WorkflowInputValue,
  WorkflowNode
} from '../comfy/types'

/** Form labels for the guessed inputs; the caller passes them in the user's language. */
export type GuessQAppInputLabels = {
  image: string
  mask: string
  video: string
  prompt: string
  negativePrompt: string
  seed: string
}

const IMAGE_LOADERS = new Set(['LoadImage', 'LoadImageOutput', 'ETN_LoadImageBase64'])
const MASK_LOADERS = new Set(['LoadImageMask'])
/** Video loaders and the input that names the file: ComfyUI's own Load Video calls it `file`. */
const VIDEO_LOADERS: Record<string, readonly string[]> = {
  LoadVideo: ['file', 'video'],
  VHS_LoadVideo: ['video'],
  VHS_LoadVideoPath: ['video']
}
const PROMPT_NODE = /(TextEncode|Prompt)/i
const PROMPT_FIELD = /^(text|text_g|text_l|prompt|positive|positive_prompt)$/i
/** A text box named for the negative prompt, as on loaders that encode both (Efficient Loader). */
const NEGATIVE_FIELD = /^(negative|negative_prompt)$/i
/** The SDXL halves of a prompt, which some encoders carry next to their main `text`. */
const SDXL_SPLIT_FIELD = /^text_[gl]$/i
const SEED_FIELD = /^(seed|noise_seed)$/i
const CONDITIONING_FIELD = /^conditioning/i
/** ComfyUI's Primitive nodes (PrimitiveStringMultiline, PrimitiveInt...) hold one `value`. */
const PRIMITIVE_NODE = /^Primitive/

type PromptRole = 'positive' | 'negative'

const isLink = (value: WorkflowInputValue | undefined): value is WorkflowInputRef =>
  Array.isArray(value) &&
  value.length === 2 &&
  (typeof value[0] === 'string' || typeof value[0] === 'number') &&
  typeof value[1] === 'number'

/** The options of a field the node definitions declare as a multiline text box, if it is one. */
const multilineBoxOptions = (objectInfos: ObjectInfoMap, classType: string, field: string) => {
  const info =
    objectInfos[classType]?.input?.required?.[field] ??
    objectInfos[classType]?.input?.optional?.[field]
  const cfg = Array.isArray(info) ? info[1] : undefined
  if (info?.[0] !== 'STRING' || !cfg || typeof cfg !== 'object') return undefined
  const options = cfg as { multiline?: unknown; dynamicPrompts?: unknown }
  return options.multiline === true ? options : undefined
}

/**
 * Whether a field of a node holds a prompt. Without node definitions only the usual encoder
 * fields count. With them, a multiline box on any node counts when it takes dynamic prompts (as
 * ComfyUI's own prompt boxes do) or is named like a prompt; other multiline boxes hold code,
 * notes or settings. An encoder with a main `text` reads its SDXL halves only when told to
 * (smZ's with_SDXL), so those are never offered on their own.
 */
const isPromptField = (objectInfos: ObjectInfoMap, node: WorkflowNode, field: string): boolean => {
  if (
    SDXL_SPLIT_FIELD.test(field) &&
    node.inputs.text !== undefined &&
    node.inputs.with_SDXL !== true
  ) {
    return false
  }
  const promptNode = PROMPT_NODE.test(node.class_type)
  const box = multilineBoxOptions(objectInfos, node.class_type, field)
  if (!box) return promptNode && PROMPT_FIELD.test(field)
  return (
    box.dynamicPrompts === true ||
    PROMPT_FIELD.test(field) ||
    NEGATIVE_FIELD.test(field) ||
    (promptNode && box.dynamicPrompts !== false)
  )
}

/** The literal `value` a Primitive node holds, when it is of the wanted type. */
const primitiveValueSource = (
  workflow: Workflow,
  link: WorkflowInputRef,
  type: 'string' | 'number'
): string | null => {
  const id = String(link[0])
  const node = workflow[id]
  return node && PRIMITIVE_NODE.test(node.class_type) && typeof node.inputs?.value === type
    ? id
    : null
}

/**
 * The nodes that feed a sampler's positive and its negative conditioning, followed back through
 * conditioning nodes (ControlNet apply, guidance, reference latents) to the text encoders and to
 * the nodes their text comes from.
 */
const findPromptRoles = (workflow: Workflow): Record<PromptRole, Set<string>> => {
  const reached: Record<PromptRole, Set<string>> = { positive: new Set(), negative: new Set() }
  for (const role of ['positive', 'negative'] as const) {
    const roleField = role === 'positive' ? /positive/i : /negative/i
    const queue: WorkflowInputRef[] = []
    for (const node of Object.values(workflow)) {
      for (const [field, value] of Object.entries(node?.inputs ?? {})) {
        if (roleField.test(field) && isLink(value)) queue.push(value)
      }
    }
    const seen = new Set<string>()
    for (let link = queue.pop(); link; link = queue.pop()) {
      const id = String(link[0])
      const visit = `${id}:${link[1]}`
      if (seen.has(visit)) continue
      seen.add(visit)
      reached[role].add(id)
      const inputs: WorkflowNode['inputs'] = workflow[id]?.inputs ?? {}
      // A node taking both conditionings (ControlNet apply) passes each to its own output.
      if (isLink(inputs.positive) && isLink(inputs.negative)) {
        queue.push(link[1] === 1 ? inputs.negative : inputs.positive)
        continue
      }
      for (const [field, value] of Object.entries(inputs)) {
        if (isLink(value) && (CONDITIONING_FIELD.test(field) || PROMPT_FIELD.test(field))) {
          queue.push(value)
        }
      }
    }
  }
  return reached
}

/**
 * Picks the inputs a person most likely wants to change in a plain ComfyUI workflow: loaded
 * images, masks and videos, the prompt boxes (positive before negative) and the sampler seeds.
 * Only literal values can be set from a form, so a prompt or seed fed by another node is offered
 * only when that node is a Primitive holding the value; several fields fed by one Primitive give
 * one input. A Primitive counts only when it feeds a prompt or seed field directly, or the
 * sampler's conditioning leads back to it. When a workflow keeps a kind of prompt (positive or
 * negative) in a Primitive, the empty literal boxes of that kind are left out: they are
 * left-overs, such as the prompt of a placeholder pass. Node definitions, when given, also find
 * prompt boxes on custom nodes. This is the starting point for a new quick app; the designer
 * can refine it.
 */
export function guessQAppInputs(
  workflow: Workflow,
  labels: GuessQAppInputLabels,
  objectInfos: ObjectInfoMap = {}
): QAppCfgInput[] {
  const nodeIds = Object.keys(workflow).sort((a, b) => {
    const na = Number(a)
    const nb = Number(b)
    return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.localeCompare(b)
  })
  const roles = findPromptRoles(workflow)
  const reached = (id: string) => roles.positive.has(id) || roles.negative.has(id)
  const isNegative = (id: string) => roles.negative.has(id) && !roles.positive.has(id)
  const media: QAppCfgInput[] = []
  const prompts = new Map<string, { negative: boolean; held: boolean; empty: boolean }>()
  const seeds: QAppCfgInput[] = []
  const seedSlots = new Set<string>()
  const used = new Map<string, number>()
  const label = (base: string) => {
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    return count === 1 ? base : `${base} ${count}`
  }
  const slotOf = (id: string, field: string) => `$.${id}.inputs.${field}`
  const addPrompt = (id: string, field: string, negative: boolean) => {
    const slot = slotOf(id, field)
    if (prompts.has(slot)) return
    const held = PRIMITIVE_NODE.test(workflow[id]?.class_type ?? '')
    const value = workflow[id]?.inputs?.[field]
    prompts.set(slot, { negative, held, empty: typeof value === 'string' && !value.trim() })
  }
  const addSeed = (id: string, field: string) => {
    const slot = slotOf(id, field)
    if (seedSlots.has(slot)) return
    seedSlots.add(slot)
    seeds.push({ label: label(labels.seed), component: 'InputSeed', slot })
  }

  for (const id of nodeIds) {
    const node = workflow[id]
    if (!node?.class_type || !node.inputs) continue
    const classType = node.class_type
    const literal = (field: string) =>
      node.inputs[field] !== undefined && !isLink(node.inputs[field])

    if (MASK_LOADERS.has(classType) && literal('image')) {
      media.push({
        label: label(labels.mask),
        component: 'InputComfyImageMask',
        slot: slotOf(id, 'image')
      })
      continue
    }
    if (IMAGE_LOADERS.has(classType) && literal('image')) {
      media.push({
        label: label(labels.image),
        component: 'InputComfyImage',
        slot: slotOf(id, 'image')
      })
      continue
    }
    const videoField = VIDEO_LOADERS[classType]?.find(literal)
    if (videoField) {
      media.push({
        label: label(labels.video),
        component: 'InputComfyVideo',
        slot: slotOf(id, videoField)
      })
      continue
    }

    // A Primitive holding text is a prompt when the conditioning leads back to it. One feeding a
    // prompt or seed field is found from that field; any other (notes, text for string nodes)
    // is left alone.
    if (PRIMITIVE_NODE.test(classType)) {
      if (typeof node.inputs.value === 'string' && reached(id)) {
        addPrompt(id, 'value', isNegative(id))
      }
      continue
    }

    for (const [field, value] of Object.entries(node.inputs)) {
      const promptField = isPromptField(objectInfos, node, field)
      if (isLink(value)) {
        const source = promptField
          ? primitiveValueSource(workflow, value, 'string')
          : SEED_FIELD.test(field)
            ? primitiveValueSource(workflow, value, 'number')
            : null
        // A Primitive the conditioning does not lead back to takes the role of the box it feeds.
        if (source && promptField) {
          addPrompt(source, 'value', isNegative(reached(source) ? source : id))
        } else if (source) addSeed(source, 'value')
        continue
      }
      if (typeof value === 'string' && promptField) {
        addPrompt(id, field, NEGATIVE_FIELD.test(field) || isNegative(id))
        continue
      }
      if (typeof value === 'number' && SEED_FIELD.test(field)) addSeed(id, field)
    }
  }

  const candidates = Array.from(prompts, ([slot, prompt]) => ({ slot, ...prompt }))
  // Empty boxes of a kind kept in a Primitive are left-overs; boxes holding text are kept.
  const heldKinds = new Set(candidates.filter((p) => p.held).map((p) => p.negative))
  const kept = candidates.filter((p) => p.held || !p.empty || !heldKinds.has(p.negative))
  // Prompts are labelled after sorting so the positive ones come first and number from 1.
  const promptInputs = (negative: boolean): QAppCfgInput[] =>
    kept
      .filter((p) => p.negative === negative)
      .map((p): QAppCfgInput => ({
        label: label(negative ? labels.negativePrompt : labels.prompt),
        component: 'InputPrompt',
        slot: p.slot
      }))
  const positivePrompts = promptInputs(false)
  const negativePrompts = promptInputs(true)
  return [...media, ...positivePrompts, ...negativePrompts, ...seeds]
}
