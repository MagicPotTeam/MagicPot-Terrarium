/**
 * A quick app without its keys, for what leaves this computer or comes from somewhere else: an
 * exported package, the quick app a remote client asks for, and one made from a picture or a file.
 * A key is emptied, not replaced by a stand-in: what is left is a quick app that still has to be
 * given one.
 */
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import { KEY_INPUT, PASSING_INPUTS } from '../comfy/llmKeySwap'
import { isLink, maskRecordKeys } from '../comfy/recordKeyMask'

export type QAppContent = { cfg?: unknown; workflow?: unknown; manifest?: unknown }

export type KeyFreeQApp<T> = {
  content: T
  /** How many texts had a key taken out of them. */
  removed: number
  /** Whether a node is left with an empty key that nothing fills in when the app runs. */
  needsKey: boolean
  /** The same of the quick app as it was given, before anything was taken out. */
  lacksKey: boolean
}

/** Parameters of a download link that hand out access. */
const SECRET_PARAMETER = /token|key|secret|(^|[-_.])sig(nature)?$/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** The link with the values of its access parameters emptied; the rest stays as written. */
const withoutAccess = (url: string): string =>
  url.replace(/([?&])([^=&#]*)=([^&#]+)/g, (all, mark: string, name: string) =>
    SECRET_PARAMETER.test(name) ? `${mark}${name}=` : all
  )

/** `requiredModels[].url` and `customNodeUrls`, whose keys nothing else would recognise. */
function withoutAccessInLinks(cfg: unknown, count: () => void): unknown {
  if (!isRecord(cfg)) return cfg
  const link = (url: unknown): unknown => {
    if (typeof url !== 'string') return url
    const clean = withoutAccess(url)
    if (clean !== url) count()
    return clean
  }
  const out = { ...cfg }
  if (Array.isArray(out.customNodeUrls)) out.customNodeUrls = out.customNodeUrls.map(link)
  if (Array.isArray(out.requiredModels))
    out.requiredModels = out.requiredModels.map((model) =>
      isRecord(model) ? { ...model, url: link(model.url) } : model
    )
  return out
}

/** A copy with every stand-in for a key emptied. */
function emptied(value: unknown, count: () => void): unknown {
  if (typeof value === 'string') {
    if (!value.includes(MASKED_KEY)) return value
    count()
    return value.split(MASKED_KEY).join('')
  }
  if (Array.isArray(value)) return value.map((item) => emptied(item, count))
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, emptied(item, count)])
  )
}

/** Key inputs that the app fills from a model configuration each time it runs. */
function filledAtRun(cfg: unknown): Set<string> {
  const { inputs, autoInputs } = (isRecord(cfg) ? cfg : {}) as Partial<QAppCfg>
  const slots = [...(inputs ?? []), ...(autoInputs ?? [])].flatMap((entry) => {
    if (entry.component !== 'InputLLMAPI' && entry.component !== 'AutoLLMAPI') return []
    return [entry.seperateSlots ? entry.apiKeySlot : `${entry.nodeSlot}.inputs.api_key`]
  })
  return new Set(slots.map((slot) => String(slot).replace(/^\$\./, '')))
}

function needsKey(cfg: unknown, workflow: unknown): boolean {
  if (!isRecord(workflow)) return false
  const inputsOf = (id: string): Record<string, unknown> => {
    const node = workflow[id]
    return isRecord(node) && isRecord(node.inputs) ? node.inputs : {}
  }
  const isEmpty = (value: unknown, seen: Set<string>): boolean => {
    if (value === '') return true
    if (!Array.isArray(value) || !isLink(value) || seen.has(String(value[0]))) return false
    seen.add(String(value[0]))
    const source = inputsOf(String(value[0]))
    return PASSING_INPUTS.some((name) => name in source && isEmpty(source[name], seen))
  }
  const filled = filledAtRun(cfg)
  return Object.keys(workflow).some((id) =>
    Object.entries(inputsOf(id)).some(
      ([name, value]) =>
        KEY_INPUT.test(name) && !filled.has(`${id}.inputs.${name}`) && isEmpty(value, new Set())
    )
  )
}

/**
 * `null` when the keys could not be taken out; then nothing of the quick app is to be handed on.
 * `keep` names keys that stay, which only a quick app made on this computer may have.
 */
export function clearQAppKeys<T extends QAppContent>(
  content: T,
  from: { configured: readonly string[]; keep?: readonly string[] }
): KeyFreeQApp<T> | null {
  const masked = maskRecordKeys(content, from)
  if (!masked) return null
  let removed = 0
  const count = (): void => void (removed += 1)
  const out = emptied(masked.value, count) as T
  if (out.cfg !== undefined) out.cfg = withoutAccessInLinks(out.cfg, count)
  return {
    content: out,
    removed,
    needsKey: needsKey(out.cfg, out.workflow),
    lacksKey: needsKey(content.cfg, content.workflow)
  }
}
