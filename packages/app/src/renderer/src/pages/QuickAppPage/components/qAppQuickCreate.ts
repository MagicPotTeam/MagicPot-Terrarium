import type { TFunction } from 'i18next'
import type { Workflow } from '@shared/comfy/types'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import { normalizeQAppBatchConfig } from '@shared/qApp/batchConfig'
import { inferQAppCategory, type QAppCategory } from '@shared/qApp/category'
import { guessQAppInputs, type GuessQAppInputLabels } from '@shared/qApp/guessQAppInputs'
import { extractWorkflowFromImage } from '@renderer/utils/fileUtils'
import { api } from '@renderer/utils/windowUtils'
import {
  loadObjectInfosIfAvailable,
  resolveImportedWorkflow,
  ResolveImportedWorkflowError
} from '@renderer/utils/resolveImportedWorkflow'

/** What the quick "new quick app" dialog saves: the workflow, a ready form and the defaults. */
export type QAppQuickCreateDraft = {
  workflow: Workflow
  cfg: QAppCfg
  name: string
  category: QAppCategory
  /** A node is left without its key, so the app does not run until it is given one. */
  needsKey?: boolean
}

/**
 * Why no draft could be made: `unsupported` for a file of the wrong kind, `comfy_unavailable` for
 * a workflow that can only be read with ComfyUI connected, `read_failed` when the file holds no
 * workflow. `keys_not_cleared` when the keys in it could not be dealt with.
 */
export type QAppQuickCreateErrorCode =
  'unsupported' | 'read_failed' | 'comfy_unavailable' | 'keys_not_cleared'

export class QAppQuickCreateError extends Error {
  constructor(readonly code: QAppQuickCreateErrorCode) {
    super(code)
  }
}

const isJsonFile = (file: File) => file.type === 'application/json' || /\.json$/i.test(file.name)
const isImageFile = (file: File) =>
  file.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(file.name)

// Blob.text() is missing from some DOM implementations (jsdom); FileReader is everywhere.
const readFileText = (file: File): Promise<string> =>
  typeof file.text === 'function'
    ? file.text()
    : new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(file)
      })

const baseName = (fileName: string) =>
  fileName
    .replace(/\.[^./\\]+$/, '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .trim()

/**
 * Reads a ComfyUI workflow from a .json file or an image that carries one, and turns it into a
 * quick app draft. An APP Mode workflow keeps the inputs it declares; any other workflow gets its
 * likely inputs (loaded media, prompts, seeds) picked out, so the app is usable without opening
 * the designer. The category is guessed from the workflow, falling back to the open tab.
 */
export async function buildQAppQuickCreateDraft(
  file: File,
  options: { labels: GuessQAppInputLabels; fallbackCategory: QAppCategory }
): Promise<QAppQuickCreateDraft> {
  let loaded: unknown
  if (isJsonFile(file)) {
    try {
      loaded = JSON.parse(await readFileText(file))
    } catch {
      throw new QAppQuickCreateError('read_failed')
    }
  } else if (isImageFile(file)) {
    const extracted = await extractWorkflowFromImage(file).catch(() => null)
    if (!extracted) throw new QAppQuickCreateError('read_failed')
    loaded = extracted.workflow
  } else {
    throw new QAppQuickCreateError('unsupported')
  }

  let resolved: Awaited<ReturnType<typeof resolveImportedWorkflow>>
  try {
    resolved = await resolveImportedWorkflow(loaded)
  } catch (error) {
    throw new QAppQuickCreateError(
      error instanceof ResolveImportedWorkflowError && error.code === 'object_info_unavailable'
        ? 'comfy_unavailable'
        : 'read_failed'
    )
  }

  let cfg = resolved.cfg
  if (cfg.inputs.length === 0) {
    // Node definitions let the guess find prompt boxes on custom nodes; it works without them.
    const objectInfos = resolved.objectInfos ?? (await loadObjectInfosIfAvailable()) ?? {}
    const guessed = {
      ...cfg,
      inputs: guessQAppInputs(resolved.workflow, options.labels, objectInfos)
    }
    cfg = normalizeQAppBatchConfig(guessed, resolved.workflow, objectInfos).cfg
  }

  // A picture or a file may be someone else's: a key of theirs is not to be saved, and used,
  // without anyone noticing. What is in this computer's model configurations is the user's own
  // and stays.
  const own = await api()
    .svcQApp.clearQAppKeys({ cfg, workflow: resolved.workflow, keepConfigured: true })
    .catch(() => {
      throw new QAppQuickCreateError('keys_not_cleared')
    })

  const name = baseName(file.name)
  const inferred = inferQAppCategory({ cfg: own.cfg, workflow: own.workflow, name })
  return {
    workflow: own.workflow,
    cfg: own.cfg,
    needsKey: own.needsKey,
    name,
    // Inference only ever says "image" when it finds no stronger signal, so keep the open tab then.
    category: inferred === 'image' ? options.fallbackCategory : inferred
  }
}

/** The message for a name check's error; empty when the name is fine. */
export const describeQAppNameError = (t: TFunction, check: QAppQuickCreateNameCheck): string => {
  switch (check.error) {
    case 'required':
      return t('qapp.create.name_required')
    case 'invalid':
      return t('qapp.create.name_invalid')
    case 'reserved':
      return t('qapp.create.name_reserved')
    case 'taken':
      return t('qapp.create.name_taken')
    case 'taken_folder':
      return t('qapp.create.name_taken_folder')
    case 'taken_parent':
      return t('qapp.create.name_taken_parent', { name: check.conflict })
    default:
      return ''
  }
}

export type QAppQuickCreateNameCheck = {
  /** The key the app is saved under: `\` becomes `/`, and a folder keeps the case it has. */
  key: string
  error?: 'required' | 'invalid' | 'reserved' | 'taken' | 'taken_folder' | 'taken_parent'
  /** For `taken_parent`: the existing quick app the name would turn into a folder. */
  conflict?: string
}

// The same rules the main process applies to each part of a quick app key.
const isInvalidKeySegment = (segment: string) =>
  !segment ||
  segment === '.' ||
  segment === '..' ||
  /[<>:"|?*]/.test(segment) ||
  Array.from(segment).some((char) => char.charCodeAt(0) < 32) ||
  segment.endsWith('.')

/**
 * Checks a name typed for a new quick app against the ones there are. Quick apps are files, and
 * the file systems people use most ignore case, so "portrait" would overwrite "Portrait". An app
 * named like a folder would be hidden by that folder in the list, and a folder named like an app
 * would hide the app, so both are refused too.
 */
export function checkQAppQuickCreateName(
  name: string,
  existing: { appKeys: Iterable<string>; folderKeys: Iterable<string> }
): QAppQuickCreateNameCheck {
  const trimmed = name.trim()
  if (!trimmed) return { key: '', error: 'required' }
  const segments = trimmed.split(/[\\/]/).map((segment) => segment.trim())
  if (segments.some(isInvalidKeySegment)) return { key: trimmed, error: 'invalid' }
  // The main process keeps names starting with ~ for the built-in and remote quick apps.
  if (segments[0].startsWith('~')) return { key: trimmed, error: 'reserved' }

  const byLowerCase = (keys: Iterable<string>) =>
    new Map(Array.from(keys, (key) => [key.toLowerCase(), key] as const))
  const apps = byLowerCase(existing.appKeys)
  const folders = byLowerCase(existing.folderKeys)
  // Saving into an existing folder writes there whatever the case typed; keep the folder's.
  for (let depth = segments.length - 1; depth > 0; depth -= 1) {
    const folder = folders.get(segments.slice(0, depth).join('/').toLowerCase())
    if (folder) {
      segments.splice(0, depth, ...folder.split('/'))
      break
    }
  }
  const key = segments.join('/')

  for (let depth = 1; depth < segments.length; depth += 1) {
    const app = apps.get(segments.slice(0, depth).join('/').toLowerCase())
    if (app) return { key, error: 'taken_parent', conflict: app }
  }
  if (apps.has(key.toLowerCase())) return { key, error: 'taken' }
  if (folders.has(key.toLowerCase())) return { key, error: 'taken_folder' }
  return { key }
}
