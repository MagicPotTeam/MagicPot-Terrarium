// Renderer-only admission for explicit append-import, not a complete canvas codec.
// Post-read/parse checks do not bound prior file.text()/JSON.parse native work or provide rollback.
// A canvas that MagicPot wrote must open again. Export writes a board as one string, over
// MAX_FULL_FILE_BYTES through a download, so the engine's longest string is the longest file.
// Embedded assets need no limit of their own: decoded base64 is smaller than the text that holds it.
const MAX_CANVAS_TEXT_BYTES = 2 ** 29 - 24

// The canvas itself does not limit these counts (every pen stroke is an item), so they only have to
// stop a hostile file; maxNodes bounds the memory that inspecting one takes.
export const CANVAS_IMPORT_PREFLIGHT_LIMITS = Object.freeze({
  maxFileBytes: MAX_CANVAS_TEXT_BYTES,
  maxTextBytes: MAX_CANVAS_TEXT_BYTES,
  maxItems: 100000,
  maxGroups: 100000,
  maxGroupBranches: 100000,
  maxBlobEntries: 100000,
  maxTexturesPerItem: 4096,
  maxDepth: 64,
  // Freehand annotations store two numbers per point, so a drawing holds far more values than items.
  maxNodes: 5000000,
  maxIdentityCodeUnits: 1024,
  maxMimeCodeUnits: 1024
})

export type CanvasImportPreflightLimits = { readonly [K in keyof typeof CANVAS_IMPORT_PREFLIGHT_LIMITS]: number }

const limits = CANVAS_IMPORT_PREFLIGHT_LIMITS
const invalid = (): never => { throw new Error('Invalid or oversized MagicPot canvas import') }

export function assertCanvasImportFileSize(size: unknown): void {
  if (size === undefined) return
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > limits.maxFileBytes) invalid()
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return invalid()
  return value as Record<string, unknown>
}

function array(value: unknown, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) return invalid()
  return value
}

function identity(value: unknown, budgets: CanvasImportPreflightLimits): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > budgets.maxIdentityCodeUnits) invalid()
}

function primitiveLabel(value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') invalid()
}

function inspectParsedGraph(root: unknown, budgets: CanvasImportPreflightLimits): void {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }]
  // Cumulative scheduled values = visited + pending, including every primitive/null value.
  let scheduled = 1
  while (pending.length) {
    const { value, depth } = pending.pop()!
    if (depth > budgets.maxDepth) invalid()
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) invalid()
      continue
    }
    if (typeof value !== 'object') invalid()
    const keys = Object.keys(value as object)
    // Reject broad fanout before enqueuing any children, not after allocating its pending frames.
    if (scheduled + keys.length > budgets.maxNodes || (keys.length > 0 && depth === budgets.maxDepth)) invalid()
    scheduled += keys.length
    for (const key of keys) pending.push({ value: (value as Record<string, unknown>)[key], depth: depth + 1 })
  }
}

function inspectItem(value: unknown, budgets: CanvasImportPreflightLimits): void {
  const item = record(value)
  identity(item.id, budgets)
  switch (item.type) {
    case 'image':
    case 'model3d':
    case 'video':
    case 'file':
      if (item.src !== undefined && item.src !== null && typeof item.src !== 'string') invalid()
      break
    case 'text':
    case 'annotation':
    case 'html':
      break
    default:
      invalid()
  }
  if (item.type === 'model3d' && item.textures !== undefined && item.textures !== null) {
    const textures = record(item.textures), keys = Object.keys(textures)
    if (keys.length > budgets.maxTexturesPerItem) invalid()
    for (const key of keys) {
      identity(key, budgets)
      if (typeof textures[key] !== 'string') invalid()
    }
  }
}

function inspectGroups(value: unknown, branches: boolean, budgets: CanvasImportPreflightLimits): void {
  if (value === undefined || value === null) return
  const entries = array(value, branches ? budgets.maxGroupBranches : budgets.maxGroups)
  const ids = new Set<unknown>()
  for (const entry of entries) {
    const group = record(entry)
    identity(group.id, budgets)
    if (ids.has(group.id)) invalid()
    ids.add(group.id)
    if (group.name !== undefined && typeof group.name !== 'string') invalid()
    primitiveLabel(group.createdAt)
    if (!branches) for (const id of array(group.itemIds, budgets.maxItems)) identity(id, budgets)
  }
}

function assertBase64(text: string): void {
  let alphabet = 0, padding = 0
  // Match forgiving atob syntax without decoding, stripping whitespace or copying the payload.
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 9 || code === 10 || code === 12 || code === 13 || code === 32) continue
    if (code === 61) {
      if (++padding > 2) invalid()
      continue
    }
    if (padding || !((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 43 || code === 47)) invalid()
    alphabet++
  }
  const remainder = alphabet % 4
  if (remainder === 1 || (padding > 0 && ((alphabet + padding) % 4 !== 0 || (padding === 1 ? remainder !== 3 : remainder !== 2)))) invalid()
}

function inspectBlobs(value: unknown, budgets: CanvasImportPreflightLimits): void {
  if (value === undefined || value === null) return
  const blobs = record(value), keys = Object.keys(blobs)
  if (keys.length > budgets.maxBlobEntries) invalid()
  for (const key of keys) {
    identity(key, budgets)
    const embedded = record(blobs[key])
    if (typeof embedded.base64 !== 'string' || typeof embedded.mimeType !== 'string' || embedded.mimeType.length > budgets.maxMimeCodeUnits) invalid()
    assertBase64(embedded.base64 as string)
  }
}

export function parseCanvasImportText(text: unknown): unknown {
  return parseCanvasImportTextWithLimits(text, limits)
}

// Budgets are injectable so tests can exercise exact boundaries without building multi-megabyte fixtures.
export function parseCanvasImportTextWithLimits(text: unknown, budgets: CanvasImportPreflightLimits): unknown {
  if (typeof text !== 'string' || text.length > budgets.maxTextBytes) return invalid()
  if (new TextEncoder().encode(text).byteLength > budgets.maxTextBytes) invalid()
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return invalid() }
  inspectParsedGraph(parsed, budgets)
  const data = record(parsed)
  if (data.magic !== 'MAGICPOT_CANVAS') invalid()
  primitiveLabel(data.version)
  primitiveLabel(data.createdAt)
  const itemIds = new Set<unknown>()
  for (const item of array(data.items, budgets.maxItems)) {
    inspectItem(item, budgets)
    const id = record(item).id
    if (itemIds.has(id)) invalid()
    itemIds.add(id)
  }
  inspectGroups(data.groups, false, budgets)
  inspectGroups(data.groupBranches, true, budgets)
  inspectBlobs(data.blobs, budgets)
  // Preserve unknown fields, version labels and storage-mode fallback; no full subtype certificate.
  return parsed
}
