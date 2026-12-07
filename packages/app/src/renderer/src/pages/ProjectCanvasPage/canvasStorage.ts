// packages/app/src/renderer/src/pages/ProjectCanvasPage/canvasStorage.ts
// Canvas persistence (IndexedDB) plus export/import helpers.
import type {
  CanvasFileItem,
  CanvasGroup,
  CanvasGroupBranch,
  CanvasImageItem,
  CanvasItem,
  CanvasModel3DItem,
  CanvasVideoItem
} from './types'
import type { CanvasFigmaBinding } from '@shared/figma'
import {
  isLocalFileNotFoundError,
  isLocalFileUnavailableError,
  MAX_FULL_FILE_BYTES
} from '@shared/api/svcFs'
import { restoreGlobalQAppCache } from '../QuickAppPage/components/QAppContext'
import { buildProjectStorageDirName, getProjectById } from '../MainPage/projectStore'
import { normalizeGeneratedRootDirName, unprefixGeneratedRootDirName } from '@shared/projectStorage'
import { getDownloadFileNameFromUrl, normalizeLocalMediaUrl } from '../ChatPage/chatPageShared'
import { normalizeFileMimeType } from '@renderer/utils/fileDisplay'
import { toLocalMediaUrl } from '@shared/localMediaUrl'
import { getElectronCanvasFilePath } from './canvasLocalFileSource'
import { assertCanvasImportFileSize, parseCanvasImportText } from './canvasImportPreflight'
import { sha256Hex } from './canvasSha256'
import { dropMalformedCropSource } from './canvasCropProvenance'
import {
  serializeCanvasItems as serializeItems,
  stripCanvasAssetKeyTags,
  type CanvasAssetKeyTagged,
  type SerializableCanvasItem
} from './canvasItemSerialization'

const DB_NAME = 'magicpot-canvas'
const DB_VERSION = 2 // bumped for new blob store
const STORE_NAME = 'canvas-items'
const BLOB_STORE_NAME = 'canvas-blobs' // Stores binary payloads such as 3D models and videos.
const BLOB_STORE_KEY_SEPARATOR = '::canvas::'
const KEY = 'default' // Single-canvas scene; use a fixed key.
const PROJECT_CANVAS_FILENAME = 'project.mpcanvas'
const AUTOSAVE_CANVAS_FILENAME = PROJECT_CANVAS_FILENAME
const AUTOSAVE_PROJECT_LIMIT = 8
const PROJECT_ASSET_DIRNAME = 'assets'

interface CanvasPersistedData {
  items: SerializableCanvasItem[]
  groups?: CanvasGroup[]
  groupBranches?: CanvasGroupBranch[]
  figmaBinding?: CanvasFigmaBinding | null
  /**
   * CANVAS_RECORD_ASSET_FORMAT on every record this version commits. Earlier
   * versions build their record afresh and drop it, so a record without it was
   * written (last) by a version that may have changed an image while carrying
   * the item's old `assetKey` through.
   */
  assetFormat?: number
  /**
   * Item id or model texture key -> the content key whose bytes the legacy
   * per-item blob (<storeKey>::canvas::<logicalKey>) holds. Only meaningful
   * on a record that carries `assetFormat`.
   */
  legacyBlobAssetKeys?: Record<string, string>
}

// Records with content-keyed items that also keep a per-item blob for the
// previous release (see the dual write in storeCanvasAssetBlobs).
const CANVAS_RECORD_ASSET_FORMAT = 2

function isCurrentFormatCanvasRecord(
  persisted: CanvasPersistedData | SerializableCanvasItem[] | undefined
): persisted is CanvasPersistedData {
  return (
    !!persisted &&
    !Array.isArray(persisted) &&
    (persisted as CanvasPersistedData).assetFormat === CANVAS_RECORD_ASSET_FORMAT
  )
}

function readCanvasRecordLegacyBlobAssetKeys(
  persisted: CanvasPersistedData | SerializableCanvasItem[] | undefined
): Map<string, string> {
  const keys = new Map<string, string>()
  if (!isCurrentFormatCanvasRecord(persisted)) return keys
  const raw = persisted.legacyBlobAssetKeys
  if (!raw || typeof raw !== 'object') return keys
  for (const [logicalKey, assetKey] of Object.entries(raw)) {
    if (isCanvasAssetKey(assetKey)) keys.set(logicalKey, assetKey)
  }
  return keys
}

/**
 * What a save needs from a committed record: which content key each per-item
 * blob holds, the item ids, and the content keys its items reference.
 */
type CanvasRecordSummary = {
  legacyBlobAssetKeys: ReadonlyMap<string, string>
  itemIds: ReadonlySet<string>
  assetKeys: ReadonlySet<string>
}

function summarizeCanvasRecord(
  persisted: CanvasPersistedData | SerializableCanvasItem[] | undefined
): CanvasRecordSummary {
  const items = persisted ? extractPersistedCanvasData(persisted).items : []
  const itemIds = new Set<string>()
  for (const item of items) {
    if (item && typeof item === 'object' && typeof item.id === 'string') itemIds.add(item.id)
  }
  return {
    legacyBlobAssetKeys: readCanvasRecordLegacyBlobAssetKeys(persisted),
    itemIds,
    assetKeys: new Set(countCanvasAssetKeyReferences(items).keys())
  }
}

/**
 * Every commit of this version also writes a small revision marker next to the
 * record (key <storeKey>::canvas-save-revision in the same store, the same
 * transaction). A save reads that marker instead of the whole record: when it
 * names this session's last commit, the summary of that commit stands for the
 * record. Any other value (another window's commit, a clear, no marker at all)
 * means the record is read as before. The previous release only gets and puts
 * the record by its own key, so it never sees the marker; it cannot run in the
 * same session, and the summaries live only in memory.
 */
const CANVAS_SAVE_REVISION_KEY_SUFFIX = '::canvas-save-revision'
const canvasCommittedRecordSummaries = new Map<string, CanvasRecordSummary & { revision: string }>()
let canvasSaveRevisionCounter = 0

function getCanvasSaveRevisionKey(storeKey: string): string {
  return `${storeKey}${CANVAS_SAVE_REVISION_KEY_SUFFIX}`
}

function createCanvasSaveRevision(): string {
  canvasSaveRevisionCounter += 1
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
  return `${random}:${canvasSaveRevisionCounter}`
}

/** The summary of this session's last commit, if the stored marker still names it. */
function getCanvasRecordSummaryForRevision(
  storeKey: string,
  storedRevision: unknown
): CanvasRecordSummary | null {
  const cached = canvasCommittedRecordSummaries.get(storeKey)
  return cached && typeof storedRevision === 'string' && storedRevision === cached.revision
    ? cached
    : null
}

/** How many times saves read the whole record. For tests. */
export const canvasRecordReadStats = { fullReads: 0 }

type CanvasSnapshot = {
  items: CanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  figmaBinding: CanvasFigmaBinding | null
}

type ProjectCanvasLocation = {
  projectRootDir: string
  legacyProjectRootDir?: string
  canvasFilename: string
  canvasFullPath: string
  legacyCanvasFullPath?: string
  assetDir: string
}

const normalizeCanvasStorageError = (error: unknown, fallbackMessage: string): Error => {
  if (error instanceof Error) {
    return error
  }

  if (typeof error === 'string' && error.trim()) {
    return new Error(error)
  }

  if (error && typeof error === 'object') {
    try {
      return new Error(JSON.stringify(error))
    } catch {
      return new Error(fallbackMessage)
    }
  }

  return new Error(fallbackMessage)
}

const rejectCanvasStorageError = (
  reject: (reason?: unknown) => void,
  operation: string,
  error: unknown
): void => {
  reject(normalizeCanvasStorageError(error, `[Canvas Storage] ${operation} failed.`))
}

/**
 * failWhenBlocked: an open blocked by another connection (an upgrade waiting for an
 * older connection to close) rejects at once instead of waiting; the connection, if it
 * opens later, is closed again.
 */
function openDB(options: { failWhenBlocked?: boolean } = {}): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    let gaveUp = false
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
      // Add blob storage for persisted binary assets.
      if (!db.objectStoreNames.contains(BLOB_STORE_NAME)) {
        db.createObjectStore(BLOB_STORE_NAME)
      }
    }
    request.onsuccess = () => {
      if (gaveUp) {
        request.result.close()
        return
      }
      resolve(request.result)
    }
    request.onerror = () => rejectCanvasStorageError(reject, 'IndexedDB open', request.error)
    if (options.failWhenBlocked) {
      request.onblocked = () => {
        gaveUp = true
        // request.error cannot be read while the request is still pending.
        rejectCanvasStorageError(reject, 'IndexedDB open (blocked by another connection)', null)
      }
    }
  })
}

// Blob persistence helpers.

/**
 * Normalize legacy persisted payload shapes.
 */
function extractPersistedCanvasData(
  persisted: CanvasPersistedData | SerializableCanvasItem[] | undefined
): {
  items: SerializableCanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  figmaBinding: CanvasFigmaBinding | null
} {
  if (Array.isArray(persisted)) {
    return {
      items: persisted,
      groups: [],
      groupBranches: [],
      figmaBinding: null
    }
  }

  return {
    items: persisted?.items || [],
    groups: persisted?.groups || [],
    groupBranches: persisted?.groupBranches || [],
    figmaBinding: persisted?.figmaBinding || null
  }
}

type BlobWriteEntry = {
  key: string
  data: ArrayBuffer
  mimeType: string
}

type ResolvedCanvasBinaryAsset = BlobWriteEntry & {
  fileName: string
}

type CanvasBinaryAssetResolveOptions = {
  allowIndexedDbFallback?: boolean
  /** Content key of the slot, when known: the fallback then reads the keyed blob first. */
  indexedDbAssetKey?: string
  /**
   * Only bytes that provably belong to `indexedDbAssetKey`: its keyed blob, or a
   * per-item blob whose SHA-256 is that content key. A per-item blob can hold
   * another version of the item (undo restores other sources under one id), so
   * a writer that names the bytes by the key (the mirror) must never take it on trust.
   */
  indexedDbVerifiedOnly?: boolean
}

type CanvasFileStorageMode = 'embedded' | 'project'

type CanvasFileRestoreOptions = {
  restoreQAppState?: boolean
  persistEmbeddedAssetsToIndexedDb?: boolean
  requireNewEmbeddedAssets?: boolean
  canvasBaseDir?: string
  storeKey?: string
  isCurrent?: () => boolean
}

type BlobPersistableCanvasItem =
  CanvasImageItem | CanvasModel3DItem | CanvasVideoItem | CanvasFileItem

type SerializableBlobPersistableCanvasItem = SerializableCanvasItem & {
  type: 'image' | 'model3d' | 'video' | 'file'
  src?: string
  fileName?: string
  textures?: Record<string, string>
}

function isBlobPersistableCanvasItem(
  item: CanvasItem | SerializableCanvasItem
): item is BlobPersistableCanvasItem | SerializableBlobPersistableCanvasItem {
  return (
    item.type === 'image' ||
    item.type === 'model3d' ||
    item.type === 'video' ||
    item.type === 'file'
  )
}

function hasBlobLikeCanvasSrc(
  item: BlobPersistableCanvasItem | SerializableBlobPersistableCanvasItem
): boolean {
  return typeof item.src === 'string' && item.src.startsWith('blob:')
}

function hasLocallyPersistableCanvasSrc(
  item: BlobPersistableCanvasItem | SerializableBlobPersistableCanvasItem
): boolean {
  return (
    typeof item.src === 'string' &&
    (item.src.startsWith('blob:') || resolveLocalFilePathFromSource(item.src) !== null)
  )
}

function getScopedCanvasBlobKey(storeKey: string, itemKey: string): string {
  return `${storeKey}${BLOB_STORE_KEY_SEPARATOR}${itemKey}`
}

function getScopedCanvasBlobKeyPrefix(storeKey: string): string {
  return `${storeKey}${BLOB_STORE_KEY_SEPARATOR}`
}

function getLogicalCanvasBlobKey(storeKey: string, storageKey: string): string | null {
  const prefix = getScopedCanvasBlobKeyPrefix(storeKey)
  return storageKey.startsWith(prefix) ? storageKey.slice(prefix.length) : null
}

// Content-addressed blobs live next to the legacy per-item blobs, in their own namespace.
const CANVAS_ASSET_BLOB_KEY_PREFIX = 'asset::'

function getScopedCanvasAssetBlobKey(storeKey: string, assetKey: string): string {
  return getScopedCanvasBlobKey(storeKey, `${CANVAS_ASSET_BLOB_KEY_PREFIX}${assetKey}`)
}

// ─── Content keys ────────────────────────────────────────────────────────────
// A content key names the bytes behind one asset slot (an item's `src` or one
// model texture). Path-backed sources are keyed by their file identity (path,
// size, mtime); everything else by a SHA-256 of the bytes. A key is only ever
// trusted together with the source string it was computed for, so replacing an
// item's `src` always yields a new key, however the item object was copied.
const CANVAS_ASSET_KEY_HEX_LENGTH = 40
const CANVAS_ASSET_KEY_PATTERN = /^[bfu]-[0-9a-f]{40}$/
const CANVAS_ASSET_KEY_CACHE_LIMIT = 20_000
const CANVAS_ASSET_SOURCE_SLOT = 'src'

function isCanvasAssetKey(value: unknown): value is string {
  return typeof value === 'string' && CANVAS_ASSET_KEY_PATTERN.test(value)
}

function getCanvasTextureAssetSlot(textureName: string): string {
  return `tex:${textureName}`
}

async function buildCanvasContentAssetKey(data: ArrayBuffer): Promise<string> {
  return `b-${(await sha256Hex(data)).slice(0, CANVAS_ASSET_KEY_HEX_LENGTH)}`
}

function getCanvasFileIdentityCacheId(
  canonicalPath: string,
  sizeBytes: number,
  lastModifiedMs: number
): string {
  return `file-identity\n${canonicalPath}\n${Math.floor(sizeBytes)}\n${Math.floor(lastModifiedMs)}`
}

async function buildCanvasFileIdentityAssetKey(
  canonicalPath: string,
  sizeBytes: number,
  lastModifiedMs: number
): Promise<string> {
  const identity = `canvas-asset-file-v1\n${canonicalPath}\n${Math.floor(sizeBytes)}\n${Math.floor(lastModifiedMs)}`
  const digest = await sha256Hex(new TextEncoder().encode(identity))
  return `f-${digest.slice(0, CANVAS_ASSET_KEY_HEX_LENGTH)}`
}

// Per item object: valid while the object is alive and its source is unchanged.
const canvasAssetKeyBySlot = new WeakMap<
  object,
  Map<string, { src: string; sourceFile: Blob | undefined; key: string }>
>()
// An attached source file is the authoritative content of its item.
const canvasAssetKeyBySourceFile = new WeakMap<Blob, string>()
// Sources whose bytes cannot change: object URLs and (path, size, mtime) identities.
const canvasAssetKeyByImmutableSource = new Map<string, string>()
// Object URLs seen with two different contents (only possible when an attached
// source file disagrees with its URL); these are never trusted by URL again.
const canvasAmbiguousObjectUrls = new Set<string>()
// Last key seen for a path-backed source. Only ever used to keep assets
// (a wider set is always safe), never to decide that bytes need no writing.
const canvasAssetKeyHintBySource = new Map<string, string>()
// Object URLs made from the per-item blob of one item (`<storeKey>\n<logicalKey>`
// plus the generation of that blob): their bytes are that blob's bytes, so the
// save that keys them needs no second per-item copy for the previous release.
const canvasLegacyBlobByObjectUrl = new Map<string, string>()
// Bumped whenever this session rewrites a per-item blob; older object URLs then no longer match it.
const canvasLegacyBlobGeneration = new Map<string, number>()

function getCanvasLegacyBlobId(storeKey: string, logicalKey: string): string {
  const id = `${storeKey}\n${logicalKey}`
  return `${id}\n${canvasLegacyBlobGeneration.get(id) ?? 0}`
}

function rememberCanvasLegacyBlobObjectUrl(
  url: string,
  storeKey: string,
  logicalKey: string
): void {
  rememberBoundedCanvasAssetKey(
    canvasLegacyBlobByObjectUrl,
    url,
    getCanvasLegacyBlobId(storeKey, logicalKey)
  )
}

function noteCanvasLegacyBlobRewritten(storeKey: string, logicalKey: string): void {
  const id = `${storeKey}\n${logicalKey}`
  canvasLegacyBlobGeneration.set(id, (canvasLegacyBlobGeneration.get(id) ?? 0) + 1)
}

// File-identity keys -> the size they were derived from: bytes read later with
// another size belong to another version of the file and are keyed by content.
const canvasFileIdentitySizeByKey = new Map<string, number>()

function rememberCanvasFileIdentitySize(key: string, sizeBytes: number): void {
  canvasFileIdentitySizeByKey.delete(key)
  canvasFileIdentitySizeByKey.set(key, Math.floor(sizeBytes))
  while (canvasFileIdentitySizeByKey.size > CANVAS_ASSET_KEY_CACHE_LIMIT) {
    const oldest = canvasFileIdentitySizeByKey.keys().next().value
    if (oldest === undefined) break
    canvasFileIdentitySizeByKey.delete(oldest)
  }
}

/** Image, video and model bytes are never empty: an empty read is a file still being written. */
function refusesEmptyCanvasBytes(owner: { type?: unknown }): boolean {
  return owner.type === 'image' || owner.type === 'video' || owner.type === 'model3d'
}

/**
 * Whether an empty read of this slot is treated as unreadable (not stored, tried
 * again at the next save). Only a source that can still change (a file being
 * written, a server) is retried; an immutable one (blob:, data:, bytes restored
 * from IndexedDB) holds what it holds and is stored as it is, as earlier
 * versions did, so it never blocks the save of the whole board.
 */
function refusesEmptyCanvasRead(owner: { type?: unknown }, src: string): boolean {
  return refusesEmptyCanvasBytes(owner) && !/^(blob|data):/i.test(src.trim())
}

function rememberBoundedCanvasAssetKey(cache: Map<string, string>, id: string, key: string): void {
  cache.delete(id)
  cache.set(id, key)
  while (cache.size > CANVAS_ASSET_KEY_CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function rememberCanvasImmutableAssetKey(cacheId: string, key: string): void {
  rememberBoundedCanvasAssetKey(canvasAssetKeyByImmutableSource, cacheId, key)
}

function getCanvasAssetSlotSourceFile(owner: object, slotId: string): Blob | undefined {
  if (slotId !== CANVAS_ASSET_SOURCE_SLOT) return undefined
  const sourceFile = (owner as { sourceFile?: unknown }).sourceFile
  return typeof Blob !== 'undefined' && sourceFile instanceof Blob ? sourceFile : undefined
}

function rememberCanvasAssetKey(
  owner: object,
  slotId: string,
  src: string,
  key: string,
  derivedFrom: 'file-identity' | 'content'
): void {
  const sourceFile = getCanvasAssetSlotSourceFile(owner, slotId)
  let slots = canvasAssetKeyBySlot.get(owner)
  if (!slots) {
    slots = new Map()
    canvasAssetKeyBySlot.set(owner, slots)
  }
  slots.set(slotId, { src, sourceFile, key })
  if (derivedFrom === 'file-identity') {
    rememberBoundedCanvasAssetKey(canvasAssetKeyHintBySource, src, key)
    return
  }
  if (sourceFile) canvasAssetKeyBySourceFile.set(sourceFile, key)
  if (src.startsWith('blob:') && !canvasAmbiguousObjectUrls.has(src)) {
    const previous = canvasAssetKeyByImmutableSource.get(src)
    if (previous !== undefined && previous !== key) {
      canvasAssetKeyByImmutableSource.delete(src)
      canvasAmbiguousObjectUrls.add(src)
    } else {
      rememberCanvasImmutableAssetKey(src, key)
    }
  }
}

function readCanvasAssetKeyTag(owner: object, slotId: string, src: string): string | null {
  const tagged = owner as CanvasAssetKeyTagged
  if (slotId === CANVAS_ASSET_SOURCE_SLOT) {
    return isCanvasAssetKey(tagged.assetKey) && tagged.assetKeySource === src
      ? tagged.assetKey
      : null
  }
  const textureName = slotId.startsWith('tex:') ? slotId.slice('tex:'.length) : null
  if (
    textureName === null ||
    !tagged.textureAssetKeys ||
    typeof tagged.textureAssetKeys !== 'object' ||
    !tagged.textureAssetKeySources ||
    typeof tagged.textureAssetKeySources !== 'object'
  ) {
    return null
  }
  const keys = tagged.textureAssetKeys as Record<string, unknown>
  const sources = tagged.textureAssetKeySources as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(keys, textureName)) return null
  const key = keys[textureName]
  return isCanvasAssetKey(key) && sources[textureName] === src ? key : null
}

type CanvasLocalFileIdentity = { canonicalPath: string; sizeBytes: number; lastModifiedMs: number }

// Per identity object (undo snapshots copy an item but share its identity object) and
// source: whether the identity describes that source. Saves walk every snapshot.
const canvasLocalFileIdentityMatches = new WeakMap<
  object,
  { canonicalPath: string; src: string; matches: boolean }
>()

function getMatchingLocalFileIdentity(
  owner: object,
  slotId: string,
  src: string
): CanvasLocalFileIdentity | null {
  if (slotId !== CANVAS_ASSET_SOURCE_SLOT) return null
  const identity = (owner as { sourceIdentity?: CanvasImageItem['sourceIdentity'] }).sourceIdentity
  if (
    !identity ||
    identity.kind !== 'local-file' ||
    !identity.canonicalPath ||
    !(identity.sizeBytes > 0) ||
    !(identity.lastModifiedMs > 0)
  ) {
    return null
  }
  const matched = {
    canonicalPath: identity.canonicalPath,
    sizeBytes: identity.sizeBytes,
    lastModifiedMs: identity.lastModifiedMs
  }
  const cached = canvasLocalFileIdentityMatches.get(identity)
  if (cached && cached.src === src && cached.canonicalPath === identity.canonicalPath) {
    return cached.matches ? matched : null
  }
  const localPath = resolveLocalFilePathFromSource(src)
  const comparable = (value: string): string => normalizeComparablePath(value).replace(/^\/+/, '')
  const matches = !!localPath && comparable(localPath) === comparable(identity.canonicalPath)
  canvasLocalFileIdentityMatches.set(identity, {
    canonicalPath: identity.canonicalPath,
    src,
    matches
  })
  return matches ? matched : null
}

const CANVAS_MANAGED_MEDIA_SHA256_PATTERN = /^[0-9a-f]{64}$/

/**
 * The content key of a managed image, from the SHA-256 its media reference
 * records: it does not depend on the managed file still existing. Only for the
 * source of a managed image whose src still is that managed file (its path
 * ends with the reference's relative path).
 */
function getManagedMediaCanvasAssetKey(owner: object, slotId: string, src: string): string | null {
  if (slotId !== CANVAS_ASSET_SOURCE_SLOT) return null
  const candidate = owner as {
    type?: unknown
    media?: { kind?: unknown; sha256?: unknown; relativePath?: unknown }
  }
  const media = candidate.media
  if (
    candidate.type !== 'image' ||
    !media ||
    media.kind !== 'managed' ||
    typeof media.sha256 !== 'string' ||
    !CANVAS_MANAGED_MEDIA_SHA256_PATTERN.test(media.sha256.toLowerCase()) ||
    typeof media.relativePath !== 'string' ||
    !media.relativePath
  ) {
    return null
  }
  const localPath = resolveLocalFilePathFromSource(src)
  if (!localPath) return null
  const comparable = (value: string): string => value.replace(/[\\/]+/g, '/').toLowerCase()
  if (!comparable(localPath).endsWith(`/${comparable(media.relativePath).replace(/^\/+/, '')}`)) {
    return null
  }
  return `b-${media.sha256.toLowerCase().slice(0, CANVAS_ASSET_KEY_HEX_LENGTH)}`
}

/**
 * A key this session already knows for the slot; never reads bytes and never
 * waits. Order: the file identity of a path-backed image, the item object
 * itself, an attached source file, the tag of a restored item, the object URL.
 */
function peekCanvasAssetKey(owner: object, slotId: string, src: string): string | null {
  const managedKey = getManagedMediaCanvasAssetKey(owner, slotId, src)
  if (managedKey) return managedKey
  const identity = getMatchingLocalFileIdentity(owner, slotId, src)
  if (identity) {
    return (
      canvasAssetKeyByImmutableSource.get(
        getCanvasFileIdentityCacheId(
          identity.canonicalPath,
          identity.sizeBytes,
          identity.lastModifiedMs
        )
      ) ?? null
    )
  }
  const sourceFile = getCanvasAssetSlotSourceFile(owner, slotId)
  const cached = canvasAssetKeyBySlot.get(owner)?.get(slotId)
  if (cached && cached.src === src && cached.sourceFile === sourceFile) return cached.key
  if (sourceFile) return canvasAssetKeyBySourceFile.get(sourceFile) ?? null
  const tagged = readCanvasAssetKeyTag(owner, slotId, src)
  if (tagged) return tagged
  return src.startsWith('blob:') ? (canvasAssetKeyByImmutableSource.get(src) ?? null) : null
}

async function readCanvasLocalSourceFileIdentity(
  localPath: string
): Promise<{ canonicalPath: string; sizeBytes: number; lastModifiedMs: number } | null> {
  const thumbnailService = window.api?.svcCanvasThumbnail
  if (!thumbnailService || typeof thumbnailService.getSourceFileMetadata !== 'function') {
    return null
  }
  try {
    const metadata = await thumbnailService.getSourceFileMetadata({ fullPath: localPath })
    if (
      !metadata?.exists ||
      !metadata.canonicalPath ||
      // An empty file is treated as unreadable (it may be being written right now).
      !(metadata.sizeBytes > 0) ||
      !(metadata.lastModifiedMs > 0)
    ) {
      return null
    }
    return {
      canonicalPath: metadata.canonicalPath,
      sizeBytes: metadata.sizeBytes,
      lastModifiedMs: metadata.lastModifiedMs
    }
  } catch {
    return null
  }
}

const CANVAS_MIRROR_ASSET_PATH_PATTERN =
  /[\\/]assets[\\/]([bfu]-[0-9a-f]{40})(?:\.[a-z0-9]{1,16})?$/

/**
 * The content key of a file written by the mirror save, i.e. a path of the
 * form <autoSaveRoot>/<projectDir>/assets/<key>[.ext]. Such a file is
 * published once under its key and never replaced, so its name is its key.
 */
async function readCanvasMirrorAssetKeyFromPath(localPath: string): Promise<string | null> {
  const match = CANVAS_MIRROR_ASSET_PATH_PATTERN.exec(localPath)
  if (!match) return null
  const autoSaveRoot = await resolveAutoSaveRootPath()
  if (!autoSaveRoot) return null
  const comparable = (value: string): string =>
    value
      .replace(/[\\/]+/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase()
  const root = comparable(autoSaveRoot)
  const file = comparable(localPath)
  if (!root || !file.startsWith(`${root}/`)) return null
  const segments = file.slice(root.length + 1).split('/')
  if (
    segments.length !== 3 ||
    segments[1] !== 'assets' ||
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    return null
  }
  return match[1]
}

/**
 * The key of a path-backed slot, from the item's own local-file identity or a
 * stat of the file. Returns null for sources that are not local files (their
 * key needs the bytes) and when the file cannot be inspected.
 */
async function resolveCanvasFileIdentityAssetKey(
  owner: object,
  slotId: string,
  src: string
): Promise<string | null> {
  const localPath = resolveLocalFilePathFromSource(src)
  if (!localPath) return null

  // A board restored from the autosave mirror points at the mirror's own
  // content-keyed files: keep their keys instead of keying the copy afresh,
  // so the next save neither stores nor mirrors those bytes a second time.
  const mirrorKey = await readCanvasMirrorAssetKeyFromPath(localPath)
  if (mirrorKey) {
    rememberCanvasAssetKey(owner, slotId, src, mirrorKey, 'file-identity')
    return mirrorKey
  }

  const itemIdentity = getMatchingLocalFileIdentity(owner, slotId, src)
  if (itemIdentity) {
    const key = await buildCanvasFileIdentityAssetKey(
      itemIdentity.canonicalPath,
      itemIdentity.sizeBytes,
      itemIdentity.lastModifiedMs
    )
    rememberCanvasImmutableAssetKey(
      getCanvasFileIdentityCacheId(
        itemIdentity.canonicalPath,
        itemIdentity.sizeBytes,
        itemIdentity.lastModifiedMs
      ),
      key
    )
    rememberCanvasAssetKey(owner, slotId, src, key, 'file-identity')
    rememberCanvasFileIdentitySize(key, itemIdentity.sizeBytes)
    return key
  }

  // Without an identity on the item the file is inspected again whenever the
  // item object changed, so a file replaced on disk is never mistaken for the old one.
  const fileIdentity = await readCanvasLocalSourceFileIdentity(localPath)
  if (!fileIdentity) return null
  const key = await buildCanvasFileIdentityAssetKey(
    fileIdentity.canonicalPath,
    fileIdentity.sizeBytes,
    fileIdentity.lastModifiedMs
  )
  rememberCanvasAssetKey(owner, slotId, src, key, 'file-identity')
  rememberCanvasFileIdentitySize(key, fileIdentity.sizeBytes)
  return key
}

/** Resolves the key of one slot; `readBytes` is only called when the key needs the content. */
async function resolveCanvasAssetKey(
  owner: object,
  slotId: string,
  src: string,
  readBytes: () => Promise<ArrayBuffer | null>
): Promise<string | null> {
  const known = peekCanvasAssetKey(owner, slotId, src)
  if (known) return known
  const fromFile = await resolveCanvasFileIdentityAssetKey(owner, slotId, src)
  if (fromFile) return fromFile
  const bytes = await readBytes()
  if (!bytes) return null
  const key = await buildCanvasContentAssetKey(bytes)
  rememberCanvasAssetKey(owner, slotId, src, key, 'content')
  return key
}

async function resolveCanvasBinaryAssetFromSourceFile(
  item: BlobPersistableCanvasItem,
  key: string,
  fileName: string,
  fallbackMimeType: string
): Promise<ResolvedCanvasBinaryAsset | null> {
  const sourceFile = 'sourceFile' in item ? item.sourceFile : undefined
  if (!sourceFile) {
    return null
  }

  try {
    return {
      key,
      data: await readBlobDataAsArrayBuffer(sourceFile),
      mimeType: sourceFile.type || normalizeFileMimeType(fileName, undefined, fallbackMimeType),
      fileName
    }
  } catch (error) {
    console.warn('[Canvas Storage] Failed to read source file asset:', key, error)
    return null
  }
}

/**
 * Persist multiple blob entries in a single IndexedDB transaction.
 */
async function saveBlobEntries(
  db: IDBDatabase,
  storeKey: string,
  entries: readonly BlobWriteEntry[]
): Promise<void> {
  if (entries.length === 0) return

  return new Promise((resolve, reject) => {
    const tx = db.transaction(BLOB_STORE_NAME, 'readwrite')
    const store = tx.objectStore(BLOB_STORE_NAME)
    for (const entry of entries) {
      store.put(
        { data: entry.data, mimeType: entry.mimeType },
        getScopedCanvasBlobKey(storeKey, entry.key)
      )
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => rejectCanvasStorageError(reject, 'blob batch save transaction', tx.error)
  })
}

function cloneUint8ArrayBuffer(source: Uint8Array): ArrayBuffer {
  return source.slice().buffer
}

async function readBlobDataAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  const blobWithReaders = blob as Blob & {
    arrayBuffer?: () => Promise<ArrayBuffer>
  }
  if (typeof blobWithReaders.arrayBuffer === 'function') {
    return await blobWithReaders.arrayBuffer()
  }

  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(new TextEncoder().encode(reader.result).buffer)
        return
      }
      resolve(reader.result as ArrayBuffer)
    }
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read blob data.'))
    reader.readAsArrayBuffer(blob)
  })
}

function resolveDataUriAsset(
  dataUri: string
): { data: ArrayBuffer; mimeType: string | null } | null {
  const match = dataUri.match(/^data:([^;,]+)?(;base64)?,(.*)$/i)
  if (!match) {
    return null
  }

  const mimeType = match[1]?.trim() || null
  const payload = match[3] || ''
  if (match[2]) {
    return {
      data: base64ToArrayBuffer(payload),
      mimeType
    }
  }

  const decoded = decodeURIComponent(payload)
  return {
    data: new TextEncoder().encode(decoded).buffer,
    mimeType
  }
}

function decodeLocalFilePathPart(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * The file-system path behind a local-media / file URL or a plain absolute
 * path; null for every other source. `local-media:///C:/a.png` is a drive
 * path, `local-media:///home/a.png` a POSIX path (the leading slash belongs to
 * it) and `local-media://server/share/a.png` a UNC path.
 */
function resolveLocalFilePathFromSource(sourceUrl: string): string | null {
  const normalized = normalizeLocalMediaUrl(sourceUrl).trim()
  if (!normalized) {
    return null
  }

  const scheme = ['local-media://', 'file://'].find((prefix) => normalized.startsWith(prefix))
  if (!scheme) {
    return null
  }

  const rest = normalized.slice(scheme.length)
  if (!rest.startsWith('/')) {
    const decoded = decodeLocalFilePathPart(rest)
    if (!decoded) return null
    // Legacy two-slash drive form, otherwise host/share/...
    return /^[a-zA-Z]:([\\/]|$)/.test(decoded) ? decoded : `//${decoded}`
  }

  const decoded = decodeLocalFilePathPart(rest.slice(1))
  if (!decoded) return null
  if (/^[a-zA-Z]:([\\/]|$)/.test(decoded)) return decoded
  if (/^[\\/]/.test(decoded)) return `//${decoded.replace(/^[\\/]+/, '')}`
  return `/${decoded}`
}

async function readBinarySourceFromLocalFile(
  sourceUrl: string
): Promise<{ data: ArrayBuffer; mimeType: string | null } | null> {
  const fullPath = resolveLocalFilePathFromSource(sourceUrl)
  if (!fullPath || !window.api?.svcFs) {
    return null
  }

  try {
    const { data } = await window.api.svcFs.readFileFromPath({ fullPath })
    return {
      data: cloneUint8ArrayBuffer(data),
      mimeType: null
    }
  } catch (error) {
    console.warn('[Canvas Storage] Failed to read local file asset:', fullPath, error)
    return null
  }
}

async function fetchSourceAsArrayBuffer(
  sourceUrl: string
): Promise<{ data: ArrayBuffer; mimeType: string | null } | null> {
  try {
    const response = await fetch(normalizeLocalMediaUrl(sourceUrl))
    if (!response.ok) {
      return null
    }

    if (typeof response.blob !== 'function') {
      return {
        data: await response.arrayBuffer(),
        mimeType: null
      }
    }

    const blob = await response.blob()
    return {
      data: await readBlobDataAsArrayBuffer(blob),
      mimeType: blob.type || null
    }
  } catch {
    return null
  }
}

function readBlobStoreEntry(
  store: IDBObjectStore,
  key: string
): Promise<{ data: ArrayBuffer; mimeType: string } | undefined> {
  return new Promise((resolve, reject) => {
    const request = store.get(key)
    request.onsuccess = () =>
      resolve(request.result as { data: ArrayBuffer; mimeType: string } | undefined)
    request.onerror = () =>
      rejectCanvasStorageError(reject, `embedded asset load request for ${key}`, request.error)
  })
}

async function readIndexedDbBinaryAsset(
  key: string,
  storeKey?: string,
  assetKey?: string
): Promise<{ data: ArrayBuffer; mimeType: string } | null> {
  try {
    const db = await openDB()
    const tx = db.transaction(BLOB_STORE_NAME, 'readonly')
    const store = tx.objectStore(BLOB_STORE_NAME)
    const assetResultPromise =
      storeKey && assetKey
        ? readBlobStoreEntry(store, getScopedCanvasAssetBlobKey(storeKey, assetKey))
        : Promise.resolve(undefined)
    const scopedResultPromise = storeKey
      ? readBlobStoreEntry(store, getScopedCanvasBlobKey(storeKey, key))
      : Promise.resolve(undefined)
    const legacyResultPromise = readBlobStoreEntry(store, key)
    const [assetResult, scopedResult, legacyResult] = await Promise.all([
      assetResultPromise,
      scopedResultPromise,
      legacyResultPromise
    ])
    const result = assetResult || scopedResult || legacyResult
    db.close()

    return result ? { data: result.data, mimeType: result.mimeType } : null
  } catch {
    return null
  }
}

/**
 * The stored bytes of content key `assetKey` and nothing else: its keyed blob,
 * else (for a key derived from the bytes themselves) a per-item blob whose
 * content hashes to it. Null when no stored bytes provably belong to the key.
 */
async function readVerifiedIndexedDbBinaryAsset(
  logicalKey: string,
  storeKey: string | undefined,
  assetKey: string | undefined
): Promise<{ data: ArrayBuffer; mimeType: string } | null> {
  if (!storeKey || !assetKey || !isCanvasAssetKey(assetKey)) return null
  try {
    const db = await openDB()
    let results: Array<{ data: ArrayBuffer; mimeType: string } | undefined>
    try {
      const keyed = await readBlobStoreEntry(
        db.transaction(BLOB_STORE_NAME, 'readonly').objectStore(BLOB_STORE_NAME),
        getScopedCanvasAssetBlobKey(storeKey, assetKey)
      )
      if (keyed) return { data: keyed.data, mimeType: keyed.mimeType }
      // Only a content key can be checked against bytes; a file identity or a source
      // string key names bytes no hash can confirm.
      if (!assetKey.startsWith('b-')) return null
      const store = db.transaction(BLOB_STORE_NAME, 'readonly').objectStore(BLOB_STORE_NAME)
      results = await Promise.all([
        readBlobStoreEntry(store, getScopedCanvasBlobKey(storeKey, logicalKey)),
        readBlobStoreEntry(store, logicalKey)
      ])
    } finally {
      db.close()
    }
    for (const candidate of results) {
      if (candidate?.data && (await buildCanvasContentAssetKey(candidate.data)) === assetKey) {
        return { data: candidate.data, mimeType: candidate.mimeType }
      }
    }
    return null
  } catch {
    return null
  }
}

async function resolveCanvasBinaryAsset(
  key: string,
  sourceUrl: string | undefined,
  fileName: string,
  fallbackMimeType: string,
  storeKey?: string,
  options: CanvasBinaryAssetResolveOptions = {}
): Promise<ResolvedCanvasBinaryAsset | null> {
  if (!sourceUrl) {
    return null
  }

  const fromDataUri = sourceUrl.startsWith('data:') ? resolveDataUriAsset(sourceUrl) : null
  const fromLocalFile = fromDataUri ? null : await readBinarySourceFromLocalFile(sourceUrl)
  const fromFetch = fromDataUri || fromLocalFile ? null : await fetchSourceAsArrayBuffer(sourceUrl)
  const fromIndexedDb =
    fromDataUri || fromLocalFile || fromFetch || !options.allowIndexedDbFallback
      ? null
      : options.indexedDbVerifiedOnly
        ? await readVerifiedIndexedDbBinaryAsset(key, storeKey, options.indexedDbAssetKey)
        : await readIndexedDbBinaryAsset(key, storeKey, options.indexedDbAssetKey)
  const resolved = fromDataUri || fromLocalFile || fromFetch || fromIndexedDb

  if (!resolved) {
    return null
  }

  return {
    key,
    data: resolved.data,
    mimeType: resolved.mimeType || fallbackMimeType,
    fileName
  }
}

async function resolveCanvasBinaryAssetFromComfyFileItem(
  item: BlobPersistableCanvasItem,
  key: string,
  fileName: string,
  fallbackMimeType: string
): Promise<ResolvedCanvasBinaryAsset | null> {
  const fileItem = item.type === 'image' || item.type === 'video' ? item.fileItem : undefined
  if (!fileItem?.filename || !window.api?.svcComfy) {
    return null
  }

  try {
    const response = await window.api.svcComfy.getView(fileItem)
    return {
      key,
      data: cloneUint8ArrayBuffer(response.result),
      mimeType: normalizeFileMimeType(fileItem.filename, undefined, fallbackMimeType),
      fileName
    }
  } catch (error) {
    console.warn('[Canvas Storage] Failed to resolve Comfy-backed canvas asset:', key, error)
    return null
  }
}

async function resolveCanvasBinaryAssetForItem(
  item: BlobPersistableCanvasItem,
  key: string,
  sourceUrl: string | undefined,
  fileName: string,
  fallbackMimeType: string,
  storeKey?: string,
  options?: CanvasBinaryAssetResolveOptions
): Promise<ResolvedCanvasBinaryAsset | null> {
  return (
    (await resolveCanvasBinaryAssetFromSourceFile(item, key, fileName, fallbackMimeType)) ||
    (await resolveCanvasBinaryAsset(
      key,
      sourceUrl,
      fileName,
      fallbackMimeType,
      storeKey,
      options
    )) ||
    (await resolveCanvasBinaryAssetFromComfyFileItem(item, key, fileName, fallbackMimeType))
  )
}

async function resolveProjectStorageRootPath(): Promise<string | null> {
  if (!window.api?.svcState || !window.path || typeof window.path.join !== 'function') {
    return null
  }

  try {
    if (typeof window.api.svcState.getConfig === 'function') {
      const { config } = await window.api.svcState.getConfig({})
      const configuredDir = config.download_dir?.trim()
      if (configuredDir) {
        return configuredDir
      }
    }
  } catch (error) {
    console.warn('[Canvas Storage] Unable to resolve configured project root path:', error)
  }

  try {
    const { state } = await window.api.svcState.getUserDataDirectoryState({})
    return state.projectRoot
  } catch (error) {
    console.warn('[Canvas Storage] Unable to resolve fallback project root path:', error)
    return null
  }
}

async function resolveAutoSaveRootPath(): Promise<string | null> {
  if (!window.api?.svcState) return null
  try {
    const response = await window.api.svcState.getUserDataDirectoryState({})
    return response.state?.autoSaveRoot || null
  } catch (error) {
    console.warn('[Canvas Storage] Failed to resolve autosave root:', error)
    return null
  }
}

function resolveProjectStorageDirName(storeKey: string): string {
  const project = getProjectById(storeKey)
  const normalizedStoredDirName = project?.storageDirName
    ? normalizeGeneratedRootDirName(project.storageDirName)
    : ''
  return normalizedStoredDirName || buildProjectStorageDirName(project?.name || storeKey, storeKey)
}

function resolveLegacyProjectStorageDirName(storeKey: string): string | null {
  const currentName = resolveProjectStorageDirName(storeKey)
  const legacyName = unprefixGeneratedRootDirName(currentName)
  return legacyName && legacyName !== currentName ? legacyName : null
}

export async function getProjectCanvasLocation(
  storeKey: string
): Promise<ProjectCanvasLocation | null> {
  const rootPath = await resolveProjectStorageRootPath()
  if (!rootPath || !window.path || typeof window.path.join !== 'function') {
    return null
  }

  const projectRootDir = window.path.join(rootPath, resolveProjectStorageDirName(storeKey))
  const legacyStorageDirName = resolveLegacyProjectStorageDirName(storeKey)
  const legacyProjectRootDir = legacyStorageDirName
    ? window.path.join(rootPath, legacyStorageDirName)
    : undefined
  return {
    projectRootDir,
    ...(legacyProjectRootDir ? { legacyProjectRootDir } : {}),
    canvasFilename: PROJECT_CANVAS_FILENAME,
    canvasFullPath: window.path.join(projectRootDir, PROJECT_CANVAS_FILENAME),
    ...(legacyProjectRootDir
      ? { legacyCanvasFullPath: window.path.join(legacyProjectRootDir, PROJECT_CANVAS_FILENAME) }
      : {}),
    assetDir: window.path.join(projectRootDir, PROJECT_ASSET_DIRNAME)
  }
}

function normalizeComparablePath(value: string): string {
  return value.replace(/[\\/]+/g, '/').toLowerCase()
}

function normalizeProjectAssetRef(assetRef: string): string {
  return assetRef
    .replace(/[\\/]+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
}

function isRelativeCanvasAssetReference(sourceUrl: string): boolean {
  const normalized = sourceUrl.trim()
  if (!normalized) {
    return false
  }

  if (
    normalized.startsWith('blob:') ||
    normalized.startsWith('data:') ||
    normalized.startsWith('local-media://') ||
    normalized.startsWith('file://')
  ) {
    return false
  }

  if (/^[a-z]+:\/\//i.test(normalized) || /^[a-z]+:/i.test(normalized)) {
    return false
  }

  if (/^[a-z]:[\\/]/i.test(normalized) || /^[\\/]/.test(normalized)) {
    return false
  }

  return true
}

function resolveProjectAssetFullPath(canvasBaseDir: string, assetRef: string): string | null {
  if (!window.path || typeof window.path.join !== 'function') {
    return null
  }

  const normalizedRef = normalizeProjectAssetRef(assetRef)
  if (!normalizedRef) {
    return null
  }

  return window.path.join(canvasBaseDir, ...normalizedRef.split('/').filter(Boolean))
}

async function readCanvasItemsFromProjectFile(
  canvasFullPath: string
): Promise<CanvasSnapshot | null> {
  if (!window.api?.svcFs) {
    return null
  }

  try {
    const { content } = await window.api.svcFs.readTextFile({ fullPath: canvasFullPath })
    const parsed = JSON.parse(content) as CanvasFileData
    const canvasBaseDir =
      window.path && typeof window.path.dirname === 'function'
        ? window.path.dirname(canvasFullPath)
        : undefined
    return await restoreCanvasFileData(parsed, {
      restoreQAppState: false,
      // A fallback is a read, not an IDB commit: writing its embedded bytes
      // independently can overwrite a live canvas (or mix two snapshots).
      // Restored object URLs remain usable until the ordinary explicit save.
      persistEmbeddedAssetsToIndexedDb: false,
      canvasBaseDir
    })
  } catch (error) {
    if (isMissingMirrorFileError(error)) {
      return null
    }

    console.warn('[Canvas Storage] Failed to load project canvas file:', error)
    return null
  }
}

type CanvasStoredBinary = { data: ArrayBuffer; mimeType: string }

type CanvasBlobSnapshotRead = {
  /** Item id or model texture key: the name the restored binary is filed under. */
  logicalKey: string
  /** Content key recorded on the item, when it has one. */
  assetKey?: string
}

function queueLegacyCanvasBlobSnapshotRead(
  store: IDBObjectStore,
  storeKey: string,
  logicalKey: string,
  target: Map<string, CanvasStoredBinary>,
  onResult: (found: boolean) => void = () => {}
): void {
  const scopedRequest = store.get(getScopedCanvasBlobKey(storeKey, logicalKey))
  const legacyRequest = store.get(logicalKey)
  let scopedResult: CanvasStoredBinary | undefined
  let legacyResult: CanvasStoredBinary | undefined
  let completed = 0
  const finish = () => {
    if (++completed !== 2) return
    const result = scopedResult || legacyResult
    if (result) target.set(logicalKey, result)
    onResult(!!result)
  }
  scopedRequest.onsuccess = () => {
    scopedResult = scopedRequest.result as CanvasStoredBinary | undefined
    finish()
  }
  legacyRequest.onsuccess = () => {
    legacyResult = legacyRequest.result as CanvasStoredBinary | undefined
    finish()
  }
  // Request errors abort the transaction; do not prevent their default action.
}

// Enqueue these reads while the metadata request's transaction is active.
// Blob URLs are created only after the combined readonly transaction commits.
// A content-keyed blob is read once however many items share it; an item
// without a key, or whose keyed blob is missing, falls back to the per-item
// blobs written by earlier versions. With `preferLegacy` (a record written
// last by an earlier version, which may have changed an image while carrying
// the old key through) the per-item blob comes first and the keyed blob is
// only the fallback.
function queueCanvasBlobSnapshotReads(
  store: IDBObjectStore,
  storeKey: string,
  reads: readonly CanvasBlobSnapshotRead[],
  target: Map<string, CanvasStoredBinary>,
  resolvedByAssetKey: Set<string>,
  resolvedByLegacyBlob: Set<string>,
  preferLegacy: boolean
): void {
  const logicalKeysByAssetKey = new Map<string, string[]>()
  const queuedLegacyKeys = new Set<string>()
  const queueLegacy = (logicalKey: string, onMissing?: () => void): void => {
    if (queuedLegacyKeys.has(logicalKey)) return
    queuedLegacyKeys.add(logicalKey)
    queueLegacyCanvasBlobSnapshotRead(store, storeKey, logicalKey, target, (found) => {
      if (found) resolvedByLegacyBlob.add(logicalKey)
      else onMissing?.()
    })
  }
  const queueKeyed = (
    assetKey: string,
    logicalKeys: readonly string[],
    fallBack: boolean
  ): void => {
    const request = store.get(getScopedCanvasAssetBlobKey(storeKey, assetKey))
    request.onsuccess = () => {
      const result = request.result as CanvasStoredBinary | undefined
      if (!result) {
        if (fallBack) for (const logicalKey of logicalKeys) queueLegacy(logicalKey)
        return
      }
      for (const logicalKey of logicalKeys) {
        target.set(logicalKey, result)
        resolvedByAssetKey.add(logicalKey)
      }
    }
  }

  for (const read of reads) {
    if (!read.assetKey) {
      queueLegacy(read.logicalKey)
      continue
    }
    if (preferLegacy) {
      const assetKey = read.assetKey
      queueLegacy(read.logicalKey, () => queueKeyed(assetKey, [read.logicalKey], false))
      continue
    }
    const sharers = logicalKeysByAssetKey.get(read.assetKey)
    if (sharers) {
      if (!sharers.includes(read.logicalKey)) sharers.push(read.logicalKey)
    } else {
      logicalKeysByAssetKey.set(read.assetKey, [read.logicalKey])
    }
  }

  for (const [assetKey, logicalKeys] of logicalKeysByAssetKey) {
    queueKeyed(assetKey, logicalKeys, true)
  }
}

async function readIndexedDbCanvasSnapshot(
  db: IDBDatabase,
  storeKey: string
): Promise<{
  persisted: CanvasPersistedData | SerializableCanvasItem[] | undefined
  binaries: Map<string, CanvasStoredBinary>
  /** Logical keys whose binary was read through the content key recorded on the item. */
  resolvedByAssetKey: Set<string>
  /** Logical keys whose binary was read from the per-item blob of that very item. */
  resolvedByLegacyBlob: Set<string>
}> {
  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BLOB_STORE_NAME], 'readonly')
    const binaries = new Map<string, CanvasStoredBinary>()
    const resolvedByAssetKey = new Set<string>()
    const resolvedByLegacyBlob = new Set<string>()
    let persisted: CanvasPersistedData | SerializableCanvasItem[] | undefined
    tx.oncomplete = () => resolve({ persisted, binaries, resolvedByAssetKey, resolvedByLegacyBlob })
    tx.onabort = () =>
      rejectCanvasStorageError(reject, 'canvas snapshot read transaction', tx.error)
    tx.onerror = () =>
      rejectCanvasStorageError(reject, 'canvas snapshot read transaction', tx.error)
    try {
      const request = tx.objectStore(STORE_NAME).get(storeKey)
      request.onsuccess = () => {
        try {
          persisted = request.result as CanvasPersistedData | SerializableCanvasItem[] | undefined
          if (persisted === undefined) return
          const { items } = extractPersistedCanvasData(persisted)
          const blobBackedItems = items.filter(
            (item): item is SerializableBlobPersistableCanvasItem =>
              isBlobPersistableCanvasItem(item) &&
              (!item.src ||
                hasLocallyPersistableCanvasSrc(item) ||
                isRelativeCanvasAssetReference(item.src))
          )
          const reads = blobBackedItems.flatMap((item): CanvasBlobSnapshotRead[] => {
            const persistedKeys = readPersistedCanvasAssetKeys(item)
            return [
              { logicalKey: item.id, assetKey: persistedKeys.assetKey },
              ...(item.type === 'model3d' && item.textures
                ? Object.keys(item.textures).map((name) => ({
                    logicalKey: getModelTextureKey(item.id, name),
                    assetKey: persistedKeys.textureAssetKeys[name]
                  }))
                : [])
            ]
          })
          queueCanvasBlobSnapshotReads(
            tx.objectStore(BLOB_STORE_NAME),
            storeKey,
            reads,
            binaries,
            resolvedByAssetKey,
            resolvedByLegacyBlob,
            !isCurrentFormatCanvasRecord(persisted)
          )
        } catch (error) {
          try {
            tx.abort()
          } catch {
            /* Already inactive. */
          }
          rejectCanvasStorageError(reject, 'canvas snapshot read transaction', error)
        }
      }
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* Already inactive. */
      }
      rejectCanvasStorageError(reject, 'canvas snapshot read transaction', error)
    }
  })
}

function createCanvasBlobUrlMap(
  binaries: ReadonlyMap<string, CanvasStoredBinary>
): Map<string, string> {
  const urls = new Map<string, string>()
  // Items that share one stored binary share one object URL (and one Blob).
  const urlByBinary = new Map<CanvasStoredBinary, string>()
  try {
    for (const [key, value] of binaries) {
      let url = urlByBinary.get(value)
      if (url === undefined) {
        url = URL.createObjectURL(new Blob([value.data], { type: value.mimeType }))
        urlByBinary.set(value, url)
      }
      urls.set(key, url)
    }
    return urls
  } catch (error) {
    for (const url of urlByBinary.values()) URL.revokeObjectURL(url)
    throw error
  }
}

/** The content keys recorded on a persisted item; anything malformed is ignored. */
function readPersistedCanvasAssetKeys(item: object): {
  assetKey?: string
  textureAssetKeys: Record<string, string>
} {
  const tagged = item as CanvasAssetKeyTagged
  const textureAssetKeys: Record<string, string> = {}
  if (tagged.textureAssetKeys && typeof tagged.textureAssetKeys === 'object') {
    for (const [name, key] of Object.entries(tagged.textureAssetKeys as Record<string, unknown>)) {
      if (isCanvasAssetKey(key)) textureAssetKeys[name] = key
    }
  }
  return {
    ...(isCanvasAssetKey(tagged.assetKey) ? { assetKey: tagged.assetKey } : {}),
    textureAssetKeys
  }
}

/**
 * Binds the content keys of a restored item to the object URLs just created
 * from those keyed blobs, so the next save recognises the assets without
 * reading them. A key whose binary came from anywhere else is dropped.
 */
function tagRestoredCanvasItemAssetKeys(
  item: CanvasItem,
  restoredBlobUrls: ReadonlyMap<string, string>,
  resolvedByAssetKey: ReadonlySet<string>
): CanvasItem {
  if (!isBlobPersistableCanvasItem(item)) return item
  const persistedKeys = readPersistedCanvasAssetKeys(item)
  const untagged = stripCanvasAssetKeyTags(item)
  const tags: CanvasAssetKeyTagged = {}
  if (
    persistedKeys.assetKey &&
    resolvedByAssetKey.has(item.id) &&
    item.src &&
    restoredBlobUrls.get(item.id) === item.src
  ) {
    tags.assetKey = persistedKeys.assetKey
    tags.assetKeySource = item.src
  }
  if (item.type === 'model3d' && item.textures) {
    const textureAssetKeys: Record<string, string> = {}
    const textureAssetKeySources: Record<string, string> = {}
    for (const [textureName, textureUrl] of Object.entries(item.textures)) {
      const textureKey = getModelTextureKey(item.id, textureName)
      const assetKey = persistedKeys.textureAssetKeys[textureName]
      if (
        assetKey &&
        resolvedByAssetKey.has(textureKey) &&
        restoredBlobUrls.get(textureKey) === textureUrl
      ) {
        textureAssetKeys[textureName] = assetKey
        textureAssetKeySources[textureName] = textureUrl
      }
    }
    if (Object.keys(textureAssetKeys).length > 0) {
      tags.textureAssetKeys = textureAssetKeys
      tags.textureAssetKeySources = textureAssetKeySources
    }
  }
  return Object.keys(tags).length > 0 || untagged !== item
    ? ({ ...untagged, ...tags } as CanvasItem)
    : item
}

async function deleteBlobData(db: IDBDatabase, itemId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(BLOB_STORE_NAME, 'readwrite')
    const store = tx.objectStore(BLOB_STORE_NAME)
    store.delete(itemId)
    tx.oncomplete = () => resolve()
    tx.onerror = () =>
      rejectCanvasStorageError(reject, `blob delete transaction for ${itemId}`, tx.error)
    tx.onabort = () =>
      rejectCanvasStorageError(reject, `blob delete transaction for ${itemId}`, tx.error)
  })
}

function restorePersistedCanvasItems(
  data: readonly SerializableCanvasItem[],
  restoredBlobUrls: ReadonlyMap<string, string>
): CanvasItem[] {
  const restored: CanvasItem[] = []

  for (const storedItem of data) {
    // IndexedDB, the project mirror and .mpcanvas imports all restore here; the
    // import preflight has no allow-list on item keys, so a record that does
    // not have the exact shape is dropped here and its crop stays unverified.
    const item = dropMalformedCropSource(storedItem)
    const embeddedUrl = isBlobPersistableCanvasItem(item)
      ? (restoredBlobUrls.get(item.id) ?? null)
      : null
    if (
      isBlobPersistableCanvasItem(item) &&
      (embeddedUrl || !item.src || hasBlobLikeCanvasSrc(item))
    ) {
      try {
        if (embeddedUrl) {
          let restoredItem = { ...item, src: embeddedUrl } as CanvasItem

          if (item.type === 'model3d' && item.textures) {
            const restoredTextures: Record<string, string> = {}
            for (const texName of Object.keys(item.textures)) {
              const texKey = getModelTextureKey(item.id, texName)
              const texUrl = restoredBlobUrls.get(texKey) ?? null
              if (texUrl) {
                restoredTextures[texName] = texUrl
              }
            }

            if (Object.keys(restoredTextures).length > 0) {
              restoredItem = { ...restoredItem, textures: restoredTextures } as CanvasItem
            }
          }

          restored.push(restoredItem)
        } else {
          console.warn(`[Canvas Storage] Missing binary data for ${item.type}, skipping:`, item.id)
        }
      } catch {
        console.warn(`[Canvas Storage] Failed to restore ${item.type} blob:`, item.id)
      }
      continue
    }

    restored.push(item as CanvasItem)
  }

  return restored
}

/**
 * The file is not there. Never a read main could not answer now (a disk that did not answer
 * in time, every slot held by calls that did not): that file may still exist, and the mirror
 * prunes what only the files it reads still name.
 */
function isMissingMirrorFileError(error: unknown): boolean {
  return isLocalFileNotFoundError(error)
}

async function loadCanvasItemsFromAutoSaveFile(storeKey: string): Promise<CanvasSnapshot | null> {
  if (!window.path) return null
  const autoSaveRoot = await resolveAutoSaveRootPath()
  if (!autoSaveRoot) return null
  const projectDir = window.path.join(autoSaveRoot, resolveProjectStorageDirName(storeKey))
  return readCanvasItemsFromProjectFile(window.path.join(projectDir, AUTOSAVE_CANVAS_FILENAME))
}

async function loadCanvasFallback(storeKey: string): Promise<CanvasSnapshot | null> {
  return (
    (await loadCanvasItemsFromAutoSaveFile(storeKey)) || loadCanvasItemsFromProjectFile(storeKey)
  )
}

async function loadCanvasItemsFromProjectFile(storeKey: string): Promise<CanvasSnapshot | null> {
  const location = await getProjectCanvasLocation(storeKey)
  if (!location) {
    return null
  }

  return (
    (await readCanvasItemsFromProjectFile(location.canvasFullPath)) ||
    (location.legacyCanvasFullPath
      ? await readCanvasItemsFromProjectFile(location.legacyCanvasFullPath)
      : null)
  )
}

// Guess MIME types.
function guessMimeType(fileName: string): string {
  return normalizeFileMimeType(fileName)
}

function guessTextureMimeType(fileName: string): string {
  const ext = fileName.toLowerCase().split('.').pop() || ''
  return (
    {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      tga: 'image/x-tga',
      bmp: 'image/bmp',
      webp: 'image/webp',
      gif: 'image/gif',
      tiff: 'image/tiff',
      dds: 'image/vnd-ms.dds',
      hdr: 'image/vnd.radiance',
      exr: 'image/x-exr',
      mtl: 'text/plain',
      mat: 'text/plain'
    }[ext] || 'application/octet-stream'
  )
}

function getModelTextureKey(itemId: string, textureName: string): string {
  return `${itemId}::tex::${textureName}`
}

// ─── Content-addressed blob store ────────────────────────────────────────────

/** One binary a save has to keep: an item's source or one blob-backed model texture. */
type CanvasBlobStoreSlot = {
  owner: BlobPersistableCanvasItem
  slotId: string
  /** Item id or model texture key; names the slot in errors and in mirror seeds. */
  logicalKey: string
  src: string
  fileName: string
  fallbackMimeType: string
}

type CanvasBlobKeyIndex = {
  /** Content keys stored for this canvas. */
  assetKeys: Set<string>
  /** Per-item blob keys written by earlier versions (logical form, without the scope prefix). */
  legacyKeys: Set<string>
}

const CANVAS_BLOB_WRITE_CONCURRENCY = 3
const CANVAS_BLOB_BATCH_MAX_ENTRIES = 16
const CANVAS_BLOB_BATCH_MAX_BYTES = 32 * 1024 * 1024

function collectCanvasBlobStoreSlots(items: readonly CanvasItem[]): CanvasBlobStoreSlot[] {
  const slots: CanvasBlobStoreSlot[] = []
  for (const item of items) {
    if (!isBlobPersistableCanvasItem(item)) continue
    const blobItem = item as BlobPersistableCanvasItem
    if (
      hasLocallyPersistableCanvasSrc(blobItem) &&
      !(blobItem.type === 'image' && blobItem.media?.kind === 'managed')
    ) {
      const fileName = blobItem.fileName || blobItem.id
      slots.push({
        owner: blobItem,
        slotId: CANVAS_ASSET_SOURCE_SLOT,
        logicalKey: blobItem.id,
        src: blobItem.src,
        fileName,
        fallbackMimeType: guessMimeType(fileName)
      })
    }
    if (blobItem.type === 'model3d' && blobItem.textures) {
      for (const [textureName, textureUrl] of Object.entries(blobItem.textures)) {
        if (!textureUrl.startsWith('blob:')) continue
        slots.push({
          owner: blobItem,
          slotId: getCanvasTextureAssetSlot(textureName),
          logicalKey: getModelTextureKey(blobItem.id, textureName),
          src: textureUrl,
          fileName: textureName,
          fallbackMimeType: guessTextureMimeType(textureName)
        })
      }
    }
  }
  return slots
}

async function readCanvasBlobStoreSlotBytes(
  slot: CanvasBlobStoreSlot,
  storeKey: string
): Promise<ResolvedCanvasBinaryAsset | null> {
  return slot.slotId === CANVAS_ASSET_SOURCE_SLOT
    ? await resolveCanvasBinaryAssetForItem(
        slot.owner,
        slot.logicalKey,
        slot.src,
        slot.fileName,
        slot.fallbackMimeType,
        storeKey
      )
    : await resolveCanvasBinaryAsset(
        slot.logicalKey,
        slot.src,
        slot.fileName,
        slot.fallbackMimeType,
        storeKey
      )
}

function getCanvasBlobKeyRange(storeKey: string): IDBKeyRange | undefined {
  try {
    if (typeof IDBKeyRange === 'undefined') return undefined
    const prefix = getScopedCanvasBlobKeyPrefix(storeKey)
    return IDBKeyRange.bound(prefix, `${prefix}￿`)
  } catch {
    return undefined
  }
}

/**
 * Lists the blob keys of one canvas inside the caller's transaction. Calls back
 * with null where key enumeration is not available; callers then behave as if
 * nothing were known about the store (write everything, delete nothing).
 */
function listCanvasBlobKeys(
  store: IDBObjectStore,
  storeKey: string,
  onKeys: (index: CanvasBlobKeyIndex | null) => void
): void {
  if (typeof (store as Partial<IDBObjectStore>).getAllKeys !== 'function') {
    onKeys(null)
    return
  }
  let request: IDBRequest<IDBValidKey[]>
  try {
    const range = getCanvasBlobKeyRange(storeKey)
    request = range ? store.getAllKeys(range) : store.getAllKeys()
  } catch {
    onKeys(null)
    return
  }
  request.onsuccess = () => {
    const index: CanvasBlobKeyIndex = { assetKeys: new Set(), legacyKeys: new Set() }
    for (const rawKey of request.result || []) {
      const logicalKey = getLogicalCanvasBlobKey(storeKey, String(rawKey))
      if (logicalKey === null) continue
      const assetKey = logicalKey.startsWith(CANVAS_ASSET_BLOB_KEY_PREFIX)
        ? logicalKey.slice(CANVAS_ASSET_BLOB_KEY_PREFIX.length)
        : null
      if (assetKey !== null && isCanvasAssetKey(assetKey)) index.assetKeys.add(assetKey)
      else index.legacyKeys.add(logicalKey)
    }
    onKeys(index)
  }
  // Request errors abort the transaction; do not prevent their default action.
}

type CanvasSaveBaseline = {
  index: CanvasBlobKeyIndex | null
  /** From the committed record: which content key each per-item blob holds. */
  legacyBlobAssetKeys: ReadonlyMap<string, string>
  /** Ids of the items of the committed record; null when it could not be read. */
  recordItemIds: ReadonlySet<string> | null
}

async function readCanvasSaveBaseline(
  db: IDBDatabase,
  storeKey: string
): Promise<CanvasSaveBaseline> {
  return await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BLOB_STORE_NAME], 'readonly')
    let index: CanvasBlobKeyIndex | null = null
    let legacyBlobAssetKeys: ReadonlyMap<string, string> = new Map<string, string>()
    let recordItemIds: ReadonlySet<string> | null = null
    tx.oncomplete = () => resolve({ index, legacyBlobAssetKeys, recordItemIds })
    tx.onabort = () => rejectCanvasStorageError(reject, 'blob key index transaction', tx.error)
    tx.onerror = () => rejectCanvasStorageError(reject, 'blob key index transaction', tx.error)
    try {
      listCanvasBlobKeys(tx.objectStore(BLOB_STORE_NAME), storeKey, (result) => {
        index = result
      })
      const itemStore = tx.objectStore(STORE_NAME)
      if (typeof (itemStore as Partial<IDBObjectStore>).get === 'function') {
        const revisionRequest = itemStore.get(getCanvasSaveRevisionKey(storeKey))
        revisionRequest.onsuccess = () => {
          try {
            // This session's last commit is still the stored one: its summary stands for it.
            const cached = getCanvasRecordSummaryForRevision(storeKey, revisionRequest.result)
            if (cached) {
              legacyBlobAssetKeys = cached.legacyBlobAssetKeys
              recordItemIds = cached.itemIds
              return
            }
            canvasRecordReadStats.fullReads += 1
            const request = itemStore.get(storeKey)
            request.onsuccess = () => {
              const summary = summarizeCanvasRecord(
                request.result as CanvasPersistedData | SerializableCanvasItem[] | undefined
              )
              legacyBlobAssetKeys = summary.legacyBlobAssetKeys
              recordItemIds = summary.itemIds
            }
          } catch (error) {
            try {
              tx.abort()
            } catch {
              /* Already inactive. */
            }
            rejectCanvasStorageError(reject, 'blob key index transaction', error)
          }
        }
      }
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* Already inactive. */
      }
      rejectCanvasStorageError(reject, 'blob key index transaction', error)
    }
  })
}

type CanvasAssetBlobWrite = {
  assetKey: string
  data: ArrayBuffer
  mimeType: string
  /** Per-item blobs written from the same bytes (items the committed record does not hold). */
  legacyLogicalKeys?: readonly string[]
}
/** A per-item blob of the previous release, copied from the keyed blob of `assetKey`. */
type CanvasLegacyBlobWrite = { logicalKey: string; assetKey: string }

function putCanvasBlobEntries(
  db: IDBDatabase,
  puts: ReadonlyArray<{ key: string; data: ArrayBuffer; mimeType: string }>
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction([BLOB_STORE_NAME], 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => rejectCanvasStorageError(reject, 'canvas asset save transaction', tx.error)
    tx.onerror = () => rejectCanvasStorageError(reject, 'canvas asset save transaction', tx.error)
    try {
      const store = tx.objectStore(BLOB_STORE_NAME)
      for (const put of puts) store.put({ data: put.data, mimeType: put.mimeType }, put.key)
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* Already inactive. */
      }
      rejectCanvasStorageError(reject, 'canvas asset save transaction', error)
    }
  })
}

/**
 * Writes the keyed blobs of one batch, then, once that transaction has
 * committed, the per-item copies of the same bytes in a second one. Every put
 * clones its value when it is issued; one transaction at a time keeps a single
 * clone of an asset alive, not one per copy. A failure of either rejects the
 * save before its record is committed, so no committed record ever names a
 * per-item blob that was not written.
 */
async function writeCanvasAssetBlobBatch(
  db: IDBDatabase,
  storeKey: string,
  batch: readonly CanvasAssetBlobWrite[]
): Promise<void> {
  if (batch.length === 0) return
  await putCanvasBlobEntries(
    db,
    batch.map((entry) => ({
      key: getScopedCanvasAssetBlobKey(storeKey, entry.assetKey),
      data: entry.data,
      mimeType: entry.mimeType
    }))
  )
  const legacyPuts = batch.flatMap((entry) =>
    (entry.legacyLogicalKeys ?? []).map((logicalKey) => ({
      key: getScopedCanvasBlobKey(storeKey, logicalKey),
      data: entry.data,
      mimeType: entry.mimeType
    }))
  )
  if (legacyPuts.length === 0) return
  await putCanvasBlobEntries(db, legacyPuts)
  for (const entry of batch) {
    for (const logicalKey of entry.legacyLogicalKeys ?? []) {
      noteCanvasLegacyBlobRewritten(storeKey, logicalKey)
    }
  }
}

/**
 * Makes sure the bytes of every slot are stored under their content key and
 * returns the key of each slot. Bytes are read only for keys the store does
 * not hold yet; they are written in small transactions of their own, ahead of
 * the metadata. That is safe because a key is never rewritten: the record that
 * is still committed cannot point at any of them, and a save that fails later
 * only leaves unreferenced blobs for the next prune.
 *
 * Dual write for the previous release (remove one release after this one,
 * together with the protection of legacy keys in pruneCanvasAssetBlobs): that
 * release looks binaries up only by item id (<storeKey>::canvas::<itemId>, and
 * <itemId>::tex::<name> for model textures). Every slot therefore also gets
 * that per-item blob, written once when it is missing or holds other bytes:
 * from the bytes in hand, next to the keyed blob, for a new item the committed
 * record does not hold; otherwise copied from the keyed blob by
 * commitCanvasMetadata together with the record (`legacyWrites`). A later save
 * of the unchanged slot moves nothing.
 */
async function storeCanvasAssetBlobs(
  db: IDBDatabase,
  storeKey: string,
  slots: readonly CanvasBlobStoreSlot[],
  baseline: CanvasSaveBaseline | null,
  allowByteReads = true
): Promise<{
  assetKeyByLogicalKey: Map<string, string>
  /** Logical key -> content key whose bytes its per-item blob holds after this save. */
  legacyBlobAssetKeys: Map<string, string>
  /** Per-item blobs to copy from their keyed blob in the commit. */
  legacyWrites: CanvasLegacyBlobWrite[]
  missingLogicalKeys: string[]
  /** Only with `allowByteReads` false: a slot needs its bytes read, nothing was written. */
  needsBytes: boolean
  /** Bytes read during this save, by logical key, for the mirror that follows. */
  readEntries: ResolvedCanvasBinaryAsset[]
}> {
  const existing = baseline?.index ?? null
  const previousLegacyBlobAssetKeys = baseline?.legacyBlobAssetKeys ?? new Map<string, string>()
  const assetKeyByLogicalKey = new Map<string, string>()
  const legacyBlobAssetKeys = new Map<string, string>()
  const missingLogicalKeys: string[] = []
  const readEntries: ResolvedCanvasBinaryAsset[] = []
  const storedKeys = new Set(existing?.assetKeys ?? [])
  let needsBytes = false
  const pendingByAssetKey = new Map<string, Promise<string | null>>()
  const legacyWrites: CanvasLegacyBlobWrite[] = []
  /** Per-item blobs written in the asset batches, from the bytes read for their keyed blob. */
  const legacyWrittenWithAsset = new Set<string>()
  // A per-item blob that does not exist yet, of an item the committed record does not
  // hold, can be written right away from the bytes in hand: whatever happens to this
  // save, the previous release never reads it for the committed record. Every other
  // per-item copy is made inside the commit, so it never holds bytes the committed
  // record does not name.
  const canWriteLegacyWithAsset = (slot: CanvasBlobStoreSlot): boolean =>
    existing !== null &&
    baseline?.recordItemIds != null &&
    !existing.legacyKeys.has(slot.logicalKey) &&
    !baseline.recordItemIds.has(getLegacyCanvasBlobItemId(slot.logicalKey))

  let batch: CanvasAssetBlobWrite[] = []
  let batchBytes = 0
  let flushChain: Promise<void> = Promise.resolve()
  const flush = (): Promise<void> => {
    const current = batch
    batch = []
    batchBytes = 0
    flushChain = flushChain.then(() => writeCanvasAssetBlobBatch(db, storeKey, current))
    return flushChain
  }
  const enqueue = async (entry: CanvasAssetBlobWrite): Promise<void> => {
    batch.push(entry)
    // Keyed blobs and their per-item copies are written in separate transactions.
    batchBytes += entry.data.byteLength * Math.max(1, entry.legacyLogicalKeys?.length ?? 0)
    if (
      batch.length >= CANVAS_BLOB_BATCH_MAX_ENTRIES ||
      batchBytes >= CANVAS_BLOB_BATCH_MAX_BYTES
    ) {
      await flush()
    }
  }
  /** Does the per-item blob of this slot already hold the bytes of `assetKey`? */
  const legacyBlobHolds = (slot: CanvasBlobStoreSlot, assetKey: string): boolean => {
    if (!existing?.legacyKeys.has(slot.logicalKey)) return false
    const recorded = previousLegacyBlobAssetKeys.get(slot.logicalKey)
    if (recorded !== undefined) return recorded === assetKey
    // A slot restored from that very blob in this session (a board of an earlier version).
    return (
      !getCanvasAssetSlotSourceFile(slot.owner, slot.slotId) &&
      canvasLegacyBlobByObjectUrl.get(slot.src) === getCanvasLegacyBlobId(storeKey, slot.logicalKey)
    )
  }

  const storeSlot = async (slot: CanvasBlobStoreSlot): Promise<void> => {
    let bytes: ResolvedCanvasBinaryAsset | null | undefined
    let readEmpty = false
    const readBytes = async (): Promise<ArrayBuffer | null> => {
      if (!allowByteReads) {
        needsBytes = true
        return null
      }
      if (bytes === undefined) {
        bytes = await readCanvasBlobStoreSlotBytes(slot, storeKey)
        if (bytes && bytes.data.byteLength === 0 && refusesEmptyCanvasRead(slot.owner, slot.src)) {
          readEmpty = true
          bytes = null
        }
        if (bytes) readEntries.push(bytes)
      }
      return bytes ? bytes.data : null
    }

    let assetKey = await resolveCanvasAssetKey(slot.owner, slot.slotId, slot.src, readBytes)
    if (!assetKey) {
      // The source can no longer be read (a file that was moved or deleted). If this
      // canvas already stores the bytes last saved for that very source, keep using
      // them instead of refusing every further save of the board.
      const lastKnownKey = canvasAssetKeyHintBySource.get(slot.src)
      if (lastKnownKey && storedKeys.has(lastKnownKey)) assetKey = lastKnownKey
    }
    const leaveOnSource = (): void => {
      // An empty local file (still being written): the item keeps its source in the
      // record and the slot is tried again at the next save. Anything else unreadable
      // refuses the save, as the record would point at bytes it does not hold.
      if (readEmpty && resolveLocalFilePathFromSource(slot.src) !== null) return
      missingLogicalKeys.push(slot.logicalKey)
    }
    if (!assetKey) {
      leaveOnSource()
      return
    }
    if (!storedKeys.has(assetKey)) {
      let pending = pendingByAssetKey.get(assetKey)
      if (!pending) {
        const key = assetKey
        pending = (async () => {
          const data = await readBytes()
          if (!data || !bytes) return null
          let storedKey = key
          const expectedSize = canvasFileIdentitySizeByKey.get(key)
          if (expectedSize !== undefined && expectedSize !== data.byteLength) {
            // The file changed between its stat and the read: these bytes are another
            // version than the key names. Key them by their content instead.
            storedKey = await buildCanvasContentAssetKey(data)
            rememberCanvasAssetKey(slot.owner, slot.slotId, slot.src, storedKey, 'content')
            // The item's own (stale) identity now stands for these bytes, so copies of
            // the item do not read the file again.
            const identity = getMatchingLocalFileIdentity(slot.owner, slot.slotId, slot.src)
            if (identity && identity.sizeBytes === expectedSize) {
              rememberCanvasImmutableAssetKey(
                getCanvasFileIdentityCacheId(
                  identity.canonicalPath,
                  identity.sizeBytes,
                  identity.lastModifiedMs
                ),
                storedKey
              )
            }
            if (storedKeys.has(storedKey)) return storedKey
          }
          const withLegacy = canWriteLegacyWithAsset(slot)
          if (withLegacy) legacyWrittenWithAsset.add(slot.logicalKey)
          await enqueue({
            assetKey: storedKey,
            data,
            mimeType: bytes.mimeType,
            legacyLogicalKeys: withLegacy ? [slot.logicalKey] : undefined
          })
          return storedKey
        })()
        pendingByAssetKey.set(assetKey, pending)
      }
      const storedKey = await pending
      if (!storedKey) {
        leaveOnSource()
        return
      }
      assetKey = storedKey
    }
    assetKeyByLogicalKey.set(slot.logicalKey, assetKey)

    if (!legacyBlobHolds(slot, assetKey) && !legacyWrittenWithAsset.has(slot.logicalKey)) {
      if (!allowByteReads) {
        needsBytes = true
        return
      }
      legacyWrites.push({ logicalKey: slot.logicalKey, assetKey })
    }
    legacyBlobAssetKeys.set(slot.logicalKey, assetKey)
  }

  // Slots that share one object URL wait for the first of them: its key is then known
  // and the bytes are read once, however many copies of the item the board holds.
  const firstBySharedSource = new Map<string, Promise<void>>()
  const storeSlotOnce = async (slot: CanvasBlobStoreSlot): Promise<void> => {
    if (slot.src.startsWith('blob:') && !getCanvasAssetSlotSourceFile(slot.owner, slot.slotId)) {
      const first = firstBySharedSource.get(slot.src)
      if (!first) {
        const started = storeSlot(slot)
        firstBySharedSource.set(slot.src, started)
        return started
      }
      await first.catch(() => undefined)
    }
    return storeSlot(slot)
  }

  let nextSlot = 0
  const workers = Array.from(
    { length: Math.min(CANVAS_BLOB_WRITE_CONCURRENCY, slots.length) },
    async () => {
      while (nextSlot < slots.length) {
        const slot = slots[nextSlot]
        nextSlot += 1
        await storeSlotOnce(slot)
      }
    }
  )
  await Promise.all(workers)

  await flush()
  // Per-item blobs of items that are not saved now (deleted, still in the undo
  // history) keep their entry while the blob exists, so an undo moves nothing.
  for (const [logicalKey, assetKey] of previousLegacyBlobAssetKeys) {
    if (!legacyBlobAssetKeys.has(logicalKey) && existing?.legacyKeys.has(logicalKey)) {
      legacyBlobAssetKeys.set(logicalKey, assetKey)
    }
  }
  return {
    assetKeyByLogicalKey,
    legacyBlobAssetKeys,
    legacyWrites,
    missingLogicalKeys,
    readEntries,
    needsBytes
  }
}

type CanvasCommitOutcome =
  { committed: false } | { committed: true; replaced: CanvasRecordSummary | undefined }

/**
 * Commits the metadata record. Inside the same transaction it re-checks that
 * every content key the record points at is still stored (another window may
 * have pruned it since this save looked); if one is gone nothing is written
 * and the caller stores the bytes again. Resolves `committed: false` in that
 * case; otherwise with the record it replaced.
 * The per-item blobs of the previous release (`legacyWrites`) are copied from
 * their keyed blobs in this transaction too, so a per-item blob never holds
 * bytes the committed record does not name.
 */
async function commitCanvasMetadata(
  db: IDBDatabase,
  storeKey: string,
  payload: CanvasPersistedData,
  requiredAssetKeys: ReadonlySet<string>,
  verifyAssetKeys: boolean,
  legacyWrites: readonly CanvasLegacyBlobWrite[] = []
): Promise<CanvasCommitOutcome> {
  return await new Promise<CanvasCommitOutcome>((resolve, reject) => {
    const tx = db.transaction([BLOB_STORE_NAME, STORE_NAME], 'readwrite')
    let assetKeyVanished = false
    let replaced: CanvasRecordSummary | undefined
    const revision = createCanvasSaveRevision()
    let revisionWritten = false
    tx.oncomplete = () => {
      if (assetKeyVanished) {
        resolve({ committed: false })
        return
      }
      for (const write of legacyWrites) noteCanvasLegacyBlobRewritten(storeKey, write.logicalKey)
      if (revisionWritten) {
        canvasCommittedRecordSummaries.set(storeKey, {
          ...summarizeCanvasRecord(payload),
          revision
        })
      } else {
        canvasCommittedRecordSummaries.delete(storeKey)
      }
      resolve({ committed: true, replaced })
    }
    tx.onabort = () => {
      if (assetKeyVanished) resolve({ committed: false })
      else rejectCanvasStorageError(reject, 'canvas snapshot save transaction', tx.error)
    }
    tx.onerror = () => {
      if (assetKeyVanished) resolve({ committed: false })
      else rejectCanvasStorageError(reject, 'canvas snapshot save transaction', tx.error)
    }
    const fail = (error: unknown): void => {
      try {
        tx.abort()
      } catch {
        /* Already inactive. */
      }
      rejectCanvasStorageError(reject, 'canvas snapshot save transaction', error)
    }
    const vanish = (): void => {
      if (assetKeyVanished) return
      assetKeyVanished = true
      try {
        tx.abort()
      } catch {
        /* Completes without the metadata write. */
      }
    }
    try {
      const blobStore = tx.objectStore(BLOB_STORE_NAME)
      const putMetadata = (): void => {
        // The previous release reads these per-item blobs (remove one release after this one).
        // Each keyed blob is read once; the puts are issued from its request callback,
        // while the transaction is still active.
        const logicalKeysByAssetKey = new Map<string, string[]>()
        for (const write of legacyWrites) {
          const logicalKeys = logicalKeysByAssetKey.get(write.assetKey)
          if (logicalKeys) logicalKeys.push(write.logicalKey)
          else logicalKeysByAssetKey.set(write.assetKey, [write.logicalKey])
        }
        for (const [assetKey, logicalKeys] of logicalKeysByAssetKey) {
          const request = blobStore.get(getScopedCanvasAssetBlobKey(storeKey, assetKey))
          request.onsuccess = () => {
            try {
              const binary = request.result as CanvasStoredBinary | undefined
              if (!binary) {
                vanish()
                return
              }
              // One put at a time: each put clones the value, so issuing them together
              // would hold one clone per item that shares these bytes.
              const putNext = (index: number): void => {
                if (index >= logicalKeys.length) return
                const put = blobStore.put(
                  { data: binary.data, mimeType: binary.mimeType },
                  getScopedCanvasBlobKey(storeKey, logicalKeys[index])
                )
                put.onsuccess = () => {
                  try {
                    putNext(index + 1)
                  } catch (error) {
                    fail(error)
                  }
                }
                // Request errors abort the transaction; do not prevent their default action.
              }
              putNext(0)
            } catch (error) {
              fail(error)
            }
          }
          // Request errors abort the transaction; do not prevent their default action.
        }
        const itemStore = tx.objectStore(STORE_NAME)
        const putRecord = (): void => {
          itemStore.put(payload, storeKey)
          itemStore.put(revision, getCanvasSaveRevisionKey(storeKey))
          revisionWritten = true
        }
        // The record this commit replaces, read in the same transaction before the put:
        // the prune keeps what it references for one more save.
        if (typeof (itemStore as Partial<IDBObjectStore>).get !== 'function') {
          putRecord()
          return
        }
        const storedRevision = itemStore.get(getCanvasSaveRevisionKey(storeKey))
        storedRevision.onsuccess = () => {
          try {
            // It is this session's last commit: its summary is what it referenced.
            const cached = getCanvasRecordSummaryForRevision(storeKey, storedRevision.result)
            if (cached) {
              replaced = cached
              putRecord()
              return
            }
            canvasRecordReadStats.fullReads += 1
            const previous = itemStore.get(storeKey)
            previous.onsuccess = () => {
              try {
                const record = previous.result as
                  CanvasPersistedData | SerializableCanvasItem[] | undefined
                replaced = record === undefined ? undefined : summarizeCanvasRecord(record)
                putRecord()
              } catch (error) {
                fail(error)
              }
            }
          } catch (error) {
            fail(error)
          }
        }
        // Request errors abort the transaction; do not prevent their default action.
      }
      if (!verifyAssetKeys || requiredAssetKeys.size === 0) {
        putMetadata()
        return
      }
      listCanvasBlobKeys(blobStore, storeKey, (index) => {
        try {
          if (index) {
            for (const assetKey of requiredAssetKeys) {
              if (index.assetKeys.has(assetKey)) continue
              vanish()
              return
            }
          }
          putMetadata()
        } catch (error) {
          fail(error)
        }
      })
    } catch (error) {
      fail(error)
    }
  })
}

/**
 * How many times each content key is referenced by a persisted item list
 * (items sharing one asset count once each). A key that is absent here and
 * not protected by the caller is unreferenced and may be deleted.
 */
export function countCanvasAssetKeyReferences(items: readonly unknown[]): Map<string, number> {
  const counts = new Map<string, number>()
  const add = (key: string): void => {
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const keys = readPersistedCanvasAssetKeys(item)
    if (keys.assetKey) add(keys.assetKey)
    for (const key of Object.values(keys.textureAssetKeys)) add(key)
  }
  return counts
}

export type SaveCanvasItemsOptions = {
  /**
   * In-memory item lists that can still bring an asset back (the undo history
   * and the redo stack). Their assets are kept even though the saved items no
   * longer reference them.
   */
  getProtectedItems?: () => Iterable<readonly CanvasItem[]>
  /**
   * Save only if no asset byte has to be read or written, neither for
   * IndexedDB nor for the mirror. Otherwise nothing at all is written and the
   * save resolves with 'needs-bytes'.
   */
  metadataOnly?: boolean
}

/** `undefined`: saved. 'needs-bytes': a metadata-only save was asked for and was not possible. */
export type CanvasSaveOutcome = void | 'needs-bytes'

/** What the saved, live, undo and redo items can still need, computed once per save. */
type ProtectedCanvasState = {
  /** Content keys this session knows for them, without reading anything. */
  assetKeys: Set<string>
  itemIds: Set<string>
  /** Entries directly under the mirror's assets/ folder that their sources point into or that hold their last mirrored copy. */
  mirrorEntryNames: Set<string>
  /** Their slots whose last mirrored copy this session does not know yet (see CanvasMirrorSlotEntries). */
  unknownMirrorSlots: Array<{ logicalKey: string; src: string }>
}

/** The last mirrored copy of one slot ("assets/..." reference and its entry under assets/; null: the mirror holds none). */
type CanvasMirrorSlotEntry = { ref: string | null; entryName: string | null; seen: number }

/**
 * For one mirror project folder: where the last mirrored copy of each slot is,
 * by logical key (item id or model texture key) and source. An item that is
 * only in the undo or redo history keeps that copy, so it is never pruned while
 * an undo can still bring the item back, even when its source (a remote server,
 * a managed file) cannot be read any more. `seen` is the save generation that
 * last needed the entry; entries no save needs any more are dropped.
 */
type CanvasMirrorSlotEntries = {
  generation: number
  bySlot: Map<string, Map<string, CanvasMirrorSlotEntry>>
}

const CANVAS_MIRROR_SLOT_ENTRIES_PROJECT_LIMIT = 16
const canvasMirrorSlotEntriesByProjectDir = new Map<string, CanvasMirrorSlotEntries>()

function getCanvasMirrorSlotEntries(projectDir: string): CanvasMirrorSlotEntries {
  let entries = canvasMirrorSlotEntriesByProjectDir.get(projectDir)
  if (entries) {
    canvasMirrorSlotEntriesByProjectDir.delete(projectDir)
  } else {
    entries = { generation: 0, bySlot: new Map() }
  }
  canvasMirrorSlotEntriesByProjectDir.set(projectDir, entries)
  while (canvasMirrorSlotEntriesByProjectDir.size > CANVAS_MIRROR_SLOT_ENTRIES_PROJECT_LIMIT) {
    const oldest = canvasMirrorSlotEntriesByProjectDir.keys().next().value
    if (oldest === undefined) break
    canvasMirrorSlotEntriesByProjectDir.delete(oldest)
  }
  return entries
}

function recordCanvasMirrorSlotEntry(
  entries: CanvasMirrorSlotEntries,
  logicalKey: string,
  src: string,
  ref: string | null
): void {
  let bySource = entries.bySlot.get(logicalKey)
  if (!bySource) {
    bySource = new Map()
    entries.bySlot.set(logicalKey, bySource)
  }
  const entryName = ref ? getCanvasMirrorRefEntryName(ref) : null
  bySource.set(src, { ref: entryName ? ref : null, entryName, seen: entries.generation })
}

/** Drops the entries that the current save generation did not need. */
function sweepCanvasMirrorSlotEntries(entries: CanvasMirrorSlotEntries): void {
  for (const [logicalKey, bySource] of entries.bySlot) {
    for (const [src, entry] of bySource) {
      if (entry.seen !== entries.generation) bySource.delete(src)
    }
    if (bySource.size === 0) entries.bySlot.delete(logicalKey)
  }
}

/**
 * Unique item objects visited by the last collectProtectedCanvasState call, and
 * how many of them it had to examine (the others were copies of one already
 * examined). For tests.
 */
export const canvasProtectedStateWalkStats = { visitedItems: 0, examinedItems: 0 }

// Everything the walk reads from an item that has no key remembered for the object
// itself. Two such items with the same values protect exactly the same things.
const CANVAS_PROTECTION_SIGNATURE_FIELDS = [
  'type',
  'src',
  'sourceIdentity',
  'media',
  'sourceFile',
  'textures',
  'assetKey',
  'assetKeySource',
  'textureAssetKeys',
  'textureAssetKeySources'
] as const

function hasSameCanvasProtectionSignature(item: object, other: object): boolean {
  const a = item as Record<string, unknown>
  const b = other as Record<string, unknown>
  for (const field of CANVAS_PROTECTION_SIGNATURE_FIELDS) {
    if (a[field] !== b[field]) return false
  }
  return true
}

// Per item object: the mirror entries its sources point into, for one asset folder.
const canvasMirrorEntryNamesByItem = new WeakMap<
  object,
  { assetDir: string; src: string | undefined; textures: unknown; entryNames: readonly string[] }
>()

// By asset folder and source: undo snapshots copy their items, so the per-object
// cache above misses once per snapshot while the sources repeat. Only short local
// sources are remembered: a key holds a flat copy of its source, and no data: URL
// may be kept alive here.
const canvasMirrorEntryNameBySource = new Map<string, string | null>()

/** Test hook: how many sources the entry-name cache holds and its longest key. */
export function getCanvasMirrorEntryNameCacheStats(): {
  entries: number
  longestKeyLength: number
} {
  let longestKeyLength = 0
  for (const key of canvasMirrorEntryNameBySource.keys()) {
    longestKeyLength = Math.max(longestKeyLength, key.length)
  }
  return { entries: canvasMirrorEntryNameBySource.size, longestKeyLength }
}

const CANVAS_LOCAL_FILE_SOURCE_PREFIX_PATTERN =
  /^\s*(?:local-media:\/\/|file:\/\/|\/|\\\\|[a-zA-Z]:[\\/])/

/**
 * Whether a source can name a local file at all (local-media://, file:// or an
 * absolute path), from its first characters only: data:, blob: and remote URLs
 * never point into the mirror folder.
 */
function mayBeLocalFileSource(source: string): boolean {
  return CANVAS_LOCAL_FILE_SOURCE_PREFIX_PATTERN.test(source.slice(0, 32))
}

function getCachedCanvasMirrorEntryName(assetDir: string, source: string): string | null {
  if (!mayBeLocalFileSource(source)) return null
  if (source.length > CANVAS_SOURCE_STRING_KEY_CACHE_MAX_LENGTH) {
    return getCanvasMirrorEntryForSource(assetDir, source)?.entryName ?? null
  }
  const id = `${assetDir}\n${source}`
  const cached = canvasMirrorEntryNameBySource.get(id)
  if (cached !== undefined) return cached
  const entryName = getCanvasMirrorEntryForSource(assetDir, source)?.entryName ?? null
  canvasMirrorEntryNameBySource.set(id, entryName)
  while (canvasMirrorEntryNameBySource.size > CANVAS_ASSET_KEY_CACHE_LIMIT) {
    const oldest = canvasMirrorEntryNameBySource.keys().next().value
    if (oldest === undefined) break
    canvasMirrorEntryNameBySource.delete(oldest)
  }
  return entryName
}

function getCanvasItemMirrorEntryNames(
  item: BlobPersistableCanvasItem,
  assetDir: string
): readonly string[] {
  const textures = item.type === 'model3d' ? item.textures : undefined
  const cached = canvasMirrorEntryNamesByItem.get(item)
  if (
    cached &&
    cached.assetDir === assetDir &&
    cached.src === item.src &&
    cached.textures === textures
  ) {
    return cached.entryNames
  }
  const entryNames: string[] = []
  const add = (source: string | undefined): void => {
    if (!source) return
    const entryName = getCachedCanvasMirrorEntryName(assetDir, source)
    if (entryName && !entryNames.includes(entryName)) entryNames.push(entryName)
  }
  add(item.src)
  for (const textureUrl of Object.values(textures ?? {})) add(textureUrl)
  canvasMirrorEntryNamesByItem.set(item, { assetDir, src: item.src, textures, entryNames })
  return entryNames
}

/**
 * One walk over every item of the given lists. The undo and redo lists share
 * almost all of their item objects, so each object is visited once (about
 * N + H visits for N items and H history steps, not N x H).
 */
function collectProtectedCanvasState(
  itemLists: Iterable<readonly CanvasItem[]>,
  assetDir: string | null,
  mirrorSlotEntries?: CanvasMirrorSlotEntries
): ProtectedCanvasState {
  const state: ProtectedCanvasState = {
    assetKeys: new Set(),
    itemIds: new Set(),
    mirrorEntryNames: new Set(),
    unknownMirrorSlots: []
  }
  // History snapshots copy their image items, so the same slot comes back once per
  // snapshot: each visit costs two map look-ups and nothing is parsed or allocated.
  const unknownSeen = new Set<string>()
  const lookUpMirrorCopy = (logicalKey: string, src: string | undefined): void => {
    if (!mirrorSlotEntries || !src) return
    const entry = mirrorSlotEntries.bySlot.get(logicalKey)?.get(src)
    if (!entry) {
      const id = `${logicalKey}\n${src}`
      if (unknownSeen.has(id)) return
      unknownSeen.add(id)
      state.unknownMirrorSlots.push({ logicalKey, src })
      return
    }
    entry.seen = mirrorSlotEntries.generation
    if (entry.entryName) state.mirrorEntryNames.add(entry.entryName)
  }
  const visited = new WeakSet<object>()
  // Undo snapshots copy every image item (createCanvasHistorySnapshot), so object
  // identity alone does not deduplicate them: a copy whose fields are the same values
  // as an item already examined (and that has no key remembered for itself) is skipped.
  const examinedById = new Map<string, object[]>()
  let visitedItems = 0
  let examinedItems = 0
  for (const list of itemLists) {
    for (const item of list) {
      if (!item || typeof item !== 'object' || visited.has(item)) continue
      visited.add(item)
      visitedItems += 1
      state.itemIds.add(item.id)
      if (!isBlobPersistableCanvasItem(item)) continue
      const blobItem = item as BlobPersistableCanvasItem
      if (!canvasAssetKeyBySlot.has(blobItem)) {
        const examined = examinedById.get(blobItem.id)
        if (examined?.some((other) => hasSameCanvasProtectionSignature(blobItem, other))) continue
        if (examined) examined.push(blobItem)
        else examinedById.set(blobItem.id, [blobItem])
      }
      examinedItems += 1
      if (blobItem.src) {
        const key = peekCanvasAssetKey(blobItem, CANVAS_ASSET_SOURCE_SLOT, blobItem.src)
        if (key) state.assetKeys.add(key)
        const hint = canvasAssetKeyHintBySource.get(blobItem.src)
        if (hint) state.assetKeys.add(hint)
        const bySourceString = canvasAssetKeyByShortSource.get(blobItem.src)
        if (bySourceString) state.assetKeys.add(bySourceString)
      }
      if (blobItem.type === 'model3d' && blobItem.textures) {
        for (const [textureName, textureUrl] of Object.entries(blobItem.textures)) {
          const key = peekCanvasAssetKey(
            blobItem,
            getCanvasTextureAssetSlot(textureName),
            textureUrl
          )
          if (key) state.assetKeys.add(key)
        }
      }
      if (assetDir) {
        for (const entryName of getCanvasItemMirrorEntryNames(blobItem, assetDir)) {
          state.mirrorEntryNames.add(entryName)
        }
      }
      lookUpMirrorCopy(blobItem.id, blobItem.src)
      if (blobItem.type === 'model3d' && blobItem.textures) {
        for (const [textureName, textureUrl] of Object.entries(blobItem.textures)) {
          lookUpMirrorCopy(getModelTextureKey(blobItem.id, textureName), textureUrl)
        }
      }
    }
  }
  canvasProtectedStateWalkStats.visitedItems = visitedItems
  canvasProtectedStateWalkStats.examinedItems = examinedItems
  return state
}

/** The item id a per-item blob key belongs to (an item id or `<itemId>::tex::<name>`). */
function getLegacyCanvasBlobItemId(logicalKey: string): string {
  const textureSeparator = logicalKey.indexOf('::tex::')
  return textureSeparator === -1 ? logicalKey : logicalKey.slice(0, textureSeparator)
}

/**
 * Deletes the blobs of one canvas that nothing can need any more. The
 * referenced set is read from the committed record inside the same
 * transaction, so a blob the stored canvas needs can never be removed; keys of
 * `protectedAssetKeys` (the items just saved, undo history, redo stack) are
 * kept as well (the caller adds what the record replaced by this save named:
 * one save of grace against a writer that saved a stale snapshot). Per-item
 * blobs (the previous release's keys) are kept for every item of the committed
 * record and every item of `protectedItemIds`; only the blobs of items that are
 * in neither are swept. Without a committed record, or
 * where the store cannot be enumerated, nothing is deleted.
 */
async function pruneCanvasAssetBlobs(
  db: IDBDatabase,
  storeKey: string,
  protectedAssetKeys: ReadonlySet<string>,
  protectedItemIds: ReadonlySet<string>
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_NAME, BLOB_STORE_NAME], 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => rejectCanvasStorageError(reject, 'canvas asset prune transaction', tx.error)
    tx.onerror = () => rejectCanvasStorageError(reject, 'canvas asset prune transaction', tx.error)
    try {
      const itemStore = tx.objectStore(STORE_NAME)
      const blobStore = tx.objectStore(BLOB_STORE_NAME)
      if (
        typeof (itemStore as Partial<IDBObjectStore>).get !== 'function' ||
        typeof (blobStore as Partial<IDBObjectStore>).delete !== 'function'
      ) {
        return
      }
      const sweep = (record: CanvasRecordSummary): void => {
        const referenced = record.assetKeys
        const liveItemIds = new Set(protectedItemIds)
        for (const id of record.itemIds) liveItemIds.add(id)
        listCanvasBlobKeys(blobStore, storeKey, (index) => {
          if (!index) return
          for (const assetKey of index.assetKeys) {
            if (referenced.has(assetKey) || protectedAssetKeys.has(assetKey)) continue
            blobStore.delete(getScopedCanvasAssetBlobKey(storeKey, assetKey))
          }
          // The previous release reads these (remove one release after this one).
          for (const legacyKey of index.legacyKeys) {
            if (legacyKey.startsWith(CANVAS_ASSET_BLOB_KEY_PREFIX)) continue
            if (liveItemIds.has(getLegacyCanvasBlobItemId(legacyKey))) continue
            blobStore.delete(getScopedCanvasBlobKey(storeKey, legacyKey))
          }
        })
      }
      const storedRevision = itemStore.get(getCanvasSaveRevisionKey(storeKey))
      storedRevision.onsuccess = () => {
        try {
          // The stored record is still this session's last commit: sweep by its summary.
          const cached = getCanvasRecordSummaryForRevision(storeKey, storedRevision.result)
          if (cached) {
            sweep(cached)
            return
          }
          canvasRecordReadStats.fullReads += 1
          const request = itemStore.get(storeKey)
          request.onsuccess = () => {
            try {
              const persisted = request.result as
                CanvasPersistedData | SerializableCanvasItem[] | undefined
              if (persisted === undefined) return
              sweep(summarizeCanvasRecord(persisted))
            } catch (error) {
              try {
                tx.abort()
              } catch {
                /* Already inactive. */
              }
              rejectCanvasStorageError(reject, 'canvas asset prune transaction', error)
            }
          }
        } catch (error) {
          try {
            tx.abort()
          } catch {
            /* Already inactive. */
          }
          rejectCanvasStorageError(reject, 'canvas asset prune transaction', error)
        }
      }
    } catch (error) {
      try {
        tx.abort()
      } catch {
        /* Already inactive. */
      }
      rejectCanvasStorageError(reject, 'canvas asset prune transaction', error)
    }
  })
}

// ─── Autosave mirror ─────────────────────────────────────────────────────────
// The mirror is a second copy of the board outside IndexedDB:
// <autoSaveRoot>/<project>/project.mpcanvas plus assets/<content key><ext>.
// An asset file is written once and never rewritten, so the project file that
// is on disk always points at complete files; a save writes only the assets
// the folder does not hold yet, then the project file, and only then removes
// what nothing references any more.
const CANVAS_MIRROR_STAGE_CONCURRENCY = 3
const CANVAS_MIRROR_ASSET_FILE_NAME_PATTERN = /^[bfu]-[0-9a-f]{40}(?:\.[a-z0-9]{1,16})?$/
const CANVAS_SOURCE_STRING_KEY_CACHE_MAX_LENGTH = 2048
/**
 * Main refused an asset for lack of free disk space. Final for the save that
 * asked: the slot stays unsafe (its previous copy is carried) and the bytes are
 * not sent again through another call; the next save asks once more.
 */
const CANVAS_MIRROR_NO_SPACE = 'no-space' as const

/**
 * A file at least this large is copied by main in a job the save does not wait
 * for: on a slow disk the copy can take minutes, and the IndexedDB saves queued
 * behind it (pasted images that exist only in the renderer) must not wait. Its
 * slot stays unsafe until the file is in the folder, so it carries the copy the
 * mirror held before (or keeps the save from pruning).
 */
export const canvasMirrorDetachedCopyConfig = {
  minBytes: 64 * 1024 * 1024,
  /**
   * The next detached copy starts once the one before it settled, or after this
   * long: a copy that never settles (a source on a share that stopped answering)
   * keeps its own slot unsafe but does not hold up the copies queued behind it.
   */
  queueReleaseMs: 5 * 60 * 1000
}

type CanvasMirrorDetachedCopy = {
  status: 'running' | 'done' | 'failed'
  /** The plan serial at the time the job settled; plans after it listed its result. */
  settledAtPlanSerial: number
}

// Detached copies by mirror asset folder, then by asset file name. A job is
// remembered until a save that planned after it settled has run, so the prune of
// any save in between keeps its file, and a failed job's next attempt waits for
// the copy (and its fallback through the renderer) like any other asset.
const canvasMirrorDetachedCopies = new Map<string, Map<string, CanvasMirrorDetachedCopy>>()
// One detached copy at a time, across folders: a slow disk is not asked for two
// (unless one of them has run for longer than queueReleaseMs).
let canvasMirrorDetachedCopyTail: Promise<void> = Promise.resolve()
const canvasMirrorDetachedCopiesInFlight = new Set<Promise<void>>()
let canvasMirrorPlanSerial = 0

/** Detached copies of one canvas: running, and remembered in all. For tests. */
export function getCanvasMirrorDetachedCopyStats(storeKey: string): {
  running: number
  remembered: number
} {
  let running = 0
  let remembered = 0
  const projectDirName = resolveProjectStorageDirName(storeKey)
  for (const [assetDir, jobs] of canvasMirrorDetachedCopies) {
    if (!assetDir.split(/[\\/]/).includes(projectDirName)) continue
    for (const job of jobs.values()) {
      remembered += 1
      if (job.status === 'running') running += 1
    }
  }
  return { running, remembered }
}

/** Resolves once every detached copy queued so far has settled. For tests. */
export async function waitForCanvasMirrorDetachedCopies(): Promise<void> {
  while (canvasMirrorDetachedCopiesInFlight.size > 0) {
    await Promise.all([...canvasMirrorDetachedCopiesInFlight])
  }
}

// Keys of sources identified by their string (remote URLs, data: URLs); only
// short strings are remembered so that no large data: URL is kept alive here.
const canvasAssetKeyByShortSource = new Map<string, string>()
// Asset files written in this session, per mirror folder, for bridges that cannot list a folder.
const canvasMirrorWrittenAssetsByDir = new Map<string, Set<string>>()

type CanvasMirrorSlot = {
  owner: BlobPersistableCanvasItem
  slotId: string
  /** Item id or model texture key. */
  logicalKey: string
  src: string
  fileName: string
  fallbackMimeType: string
}

type CanvasMirrorSlotPlan = {
  slot: CanvasMirrorSlot
  /** File name under assets/, or null when the slot cannot be mirrored. */
  assetFileName: string | null
  /** Set once the file is known to be in the mirror folder. */
  staged: boolean
}

type CanvasMirrorTransport = {
  /** Asset file names in the folder. */
  list(): Promise<Set<string>>
  /**
   * File-to-file copy in the main process: the size of the published file,
   * CANVAS_MIRROR_NO_SPACE when main refused it for lack of free disk space, or
   * null when it failed otherwise. The member is null when the bridge has no such call.
   */
  copy:
    | ((
        assetFileName: string,
        sourcePath: string
      ) => Promise<number | typeof CANVAS_MIRROR_NO_SPACE | null>)
    | null
  /** Resolves CANVAS_MIRROR_NO_SPACE when main refused the bytes for lack of free disk space. */
  write(assetFileName: string, data: ArrayBuffer): Promise<void | typeof CANVAS_MIRROR_NO_SPACE>
  prune: ((keepAssetKeys: string[], keepEntryNames: string[]) => Promise<void>) | null
}

type CanvasMirrorPlan = {
  projectDir: string
  assetDir: string
  transport: CanvasMirrorTransport
  slotPlans: CanvasMirrorSlotPlan[]
  /** Asset files the folder does not hold yet, each with one slot that can provide the bytes. */
  missing: Map<string, CanvasMirrorSlotPlan>
  /** True when the save has to read or move asset bytes. */
  needsBytes: boolean
  /** Bytes read while planning (to compute a content key), by logical key. */
  bytesByLogicalKey: Map<string, ResolvedCanvasBinaryAsset>
  /** Taken before the folder was listed; orders the plan against detached copies. */
  serial: number
}

function collectCanvasMirrorSlots(items: readonly CanvasItem[]): CanvasMirrorSlot[] {
  const slots: CanvasMirrorSlot[] = []
  for (const item of items) {
    if (!isBlobPersistableCanvasItem(item)) continue
    const blobItem = item as BlobPersistableCanvasItem
    if (blobItem.src) {
      const fileName = resolveCanvasAssetFileName(blobItem)
      slots.push({
        owner: blobItem,
        slotId: CANVAS_ASSET_SOURCE_SLOT,
        logicalKey: blobItem.id,
        src: blobItem.src,
        fileName,
        fallbackMimeType: guessMimeType(fileName)
      })
    }
    if (blobItem.type === 'model3d' && blobItem.textures) {
      for (const [textureName, textureUrl] of Object.entries(blobItem.textures)) {
        if (!textureUrl) continue
        slots.push({
          owner: blobItem,
          slotId: getCanvasTextureAssetSlot(textureName),
          logicalKey: getModelTextureKey(blobItem.id, textureName),
          src: textureUrl,
          fileName: textureName,
          fallbackMimeType: guessTextureMimeType(textureName)
        })
      }
    }
  }
  return slots
}

function getCanvasMirrorAssetExtension(fileName: string): string {
  const match = /\.([A-Za-z0-9]{1,16})$/.exec(fileName.trim())
  return match ? `.${match[1].toLowerCase()}` : ''
}

/** Key of a source that is identified by its string: a remote URL or a data: URL. */
async function resolveCanvasSourceStringAssetKey(
  owner: object,
  slotId: string,
  src: string
): Promise<string> {
  // Long data: URLs are not kept in the string cache; the slot cache saves hashing them on every save.
  const cachedSlot = canvasAssetKeyBySlot.get(owner)?.get(slotId)
  if (
    cachedSlot &&
    cachedSlot.src === src &&
    cachedSlot.sourceFile === getCanvasAssetSlotSourceFile(owner, slotId)
  ) {
    return cachedSlot.key
  }
  const cacheable = src.length <= CANVAS_SOURCE_STRING_KEY_CACHE_MAX_LENGTH
  let key = cacheable ? canvasAssetKeyByShortSource.get(src) : undefined
  if (!key) {
    const digest = await sha256Hex(new TextEncoder().encode(`canvas-asset-source-v1\n${src}`))
    key = `u-${digest.slice(0, CANVAS_ASSET_KEY_HEX_LENGTH)}`
    if (cacheable) rememberBoundedCanvasAssetKey(canvasAssetKeyByShortSource, src, key)
  }
  let slots = canvasAssetKeyBySlot.get(owner)
  if (!slots) {
    slots = new Map()
    canvasAssetKeyBySlot.set(owner, slots)
  }
  slots.set(slotId, { src, sourceFile: getCanvasAssetSlotSourceFile(owner, slotId), key })
  return key
}

async function readCanvasMirrorSlotBytes(
  slot: CanvasMirrorSlot,
  storeKey: string,
  assetKey: string | undefined
): Promise<ResolvedCanvasBinaryAsset | null> {
  // The mirror names these bytes by `assetKey`: stored bytes count only when they
  // provably are that key's. Without a key (it is being derived from the bytes) no
  // stored copy is used at all, as nothing could tell which version of the item it holds.
  const options: CanvasBinaryAssetResolveOptions = {
    allowIndexedDbFallback: assetKey !== undefined,
    indexedDbAssetKey: assetKey,
    indexedDbVerifiedOnly: true
  }
  const resolved =
    slot.slotId === CANVAS_ASSET_SOURCE_SLOT
      ? await resolveCanvasBinaryAssetForItem(
          slot.owner,
          slot.logicalKey,
          slot.src,
          slot.fileName,
          slot.fallbackMimeType,
          storeKey,
          options
        )
      : await resolveCanvasBinaryAsset(
          slot.logicalKey,
          slot.src,
          slot.fileName,
          slot.fallbackMimeType,
          storeKey,
          options
        )
  // An empty image, video or model is a file still being written: not mirrored now.
  return resolved && resolved.data.byteLength === 0 && refusesEmptyCanvasRead(slot.owner, slot.src)
    ? null
    : resolved
}

/**
 * Where a source points inside the mirror's own asset folder: the name of the
 * entry directly under assets/ and whether the source is that entry itself.
 * Null for every source outside the folder.
 */
function getCanvasMirrorEntryForSource(
  assetDir: string,
  src: string
): { entryName: string; isTopLevelFile: boolean; relativePath: string } | null {
  const localPath = resolveLocalFilePathFromSource(src)
  return localPath ? getCanvasMirrorEntryForPath(assetDir, localPath) : null
}

/** {@link getCanvasMirrorEntryForSource} for a file-system path. */
function getCanvasMirrorEntryForPath(
  assetDir: string,
  localPath: string
): { entryName: string; isTopLevelFile: boolean; relativePath: string } | null {
  // Compared without the leading separators: URLs written by earlier versions lost them.
  const trim = (value: string): string => value.replace(/[\\/]+/g, '/').replace(/^\/+|\/+$/g, '')
  // Compared segment by segment: a lower-case form can have another length than the original.
  const dirSegments = trim(assetDir).split('/')
  const fileSegments = trim(localPath).split('/')
  if (
    !dirSegments[0] ||
    fileSegments.length <= dirSegments.length ||
    dirSegments.some(
      (segment, index) => segment.toLowerCase() !== fileSegments[index].toLowerCase()
    )
  ) {
    return null
  }
  const segments = fileSegments.slice(dirSegments.length)
  if (
    segments.length === 0 ||
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    return null
  }
  return {
    entryName: segments[0],
    isTopLevelFile: segments.length === 1,
    relativePath: segments.join('/')
  }
}

function createCanvasMirrorTransport(
  projectDirName: string,
  assetDir: string
): CanvasMirrorTransport | null {
  const svcFs = window.api?.svcFs
  if (!svcFs) return null

  if (
    typeof svcFs.copyCanvasMirrorAsset === 'function' &&
    typeof svcFs.writeCanvasMirrorAsset === 'function' &&
    typeof svcFs.listCanvasMirrorAssets === 'function' &&
    typeof svcFs.pruneCanvasMirrorAssets === 'function'
  ) {
    return {
      list: async () =>
        new Set((await svcFs.listCanvasMirrorAssets({ projectDirName })).assetFileNames),
      copy: async (assetFileName, sourcePath) => {
        try {
          const receipt = await svcFs.copyCanvasMirrorAsset({
            projectDirName,
            assetFileName,
            sourcePath
          })
          if (receipt?.status === CANVAS_MIRROR_NO_SPACE) return CANVAS_MIRROR_NO_SPACE
          return receipt?.status === 'written' || receipt?.status === 'exists'
            ? receipt.sizeBytes
            : null
        } catch {
          // Not authorized for a direct copy, or unreadable: the bytes go through the renderer.
          return null
        }
      },
      write: async (assetFileName, data) => {
        const receipt = await svcFs.writeCanvasMirrorAsset({
          projectDirName,
          assetFileName,
          data: new Uint8Array(data)
        })
        if (receipt?.status === CANVAS_MIRROR_NO_SPACE) return CANVAS_MIRROR_NO_SPACE
        if (receipt?.status !== 'written' && receipt?.status !== 'exists') {
          throw new Error('CANVAS_PROJECT_ASSET_WRITE_UNACKNOWLEDGED')
        }
        return undefined
      },
      prune: async (keepAssetKeys, keepEntryNames) => {
        await svcFs.pruneCanvasMirrorAssets({ projectDirName, keepAssetKeys, keepEntryNames })
      }
    }
  }

  // A bridge without the mirror calls: the same layout through the generic file calls.
  if (typeof svcFs.saveImageToPath !== 'function') return null
  let written = canvasMirrorWrittenAssetsByDir.get(assetDir)
  if (!written) {
    written = new Set()
    canvasMirrorWrittenAssetsByDir.set(assetDir, written)
  }
  const writtenInSession = written
  return {
    list: async () => {
      if (typeof svcFs.listFilesInFolder !== 'function') return new Set(writtenInSession)
      const { files } = await svcFs.listFilesInFolder({ folderPath: assetDir })
      const names = new Set<string>()
      for (const file of files) {
        const entry = getCanvasMirrorEntryForPath(assetDir, file.fullPath)
        if (entry?.isTopLevelFile && CANVAS_MIRROR_ASSET_FILE_NAME_PATTERN.test(entry.entryName)) {
          names.add(entry.entryName)
        }
      }
      return names
    },
    copy: null,
    write: async (assetFileName, data) => {
      const receipt = await svcFs.saveImageToPath({
        image: new Uint8Array(data),
        outputPath: assetDir,
        filename: assetFileName
      })
      if (receipt?.success !== true) {
        throw new Error('CANVAS_PROJECT_ASSET_WRITE_UNACKNOWLEDGED')
      }
      writtenInSession.add(assetFileName)
    },
    prune: null
  }
}

/**
 * Works out which asset files the mirror needs for these items and which of
 * them are missing. With `allowByteReads` false nothing is read: a slot whose
 * key would need its bytes only marks the plan as needing bytes.
 * Returns null when there is no mirror in this environment.
 */
async function planCanvasMirrorSave(
  storeKey: string,
  items: readonly CanvasItem[],
  assetKeyByLogicalKey: ReadonlyMap<string, string>,
  allowByteReads: boolean
): Promise<CanvasMirrorPlan | null> {
  if (!window.api?.svcFs || !window.path || typeof window.path.join !== 'function') return null
  const autoSaveRoot = await resolveAutoSaveRootPath()
  if (!autoSaveRoot) return null
  const projectDirName = resolveProjectStorageDirName(storeKey)
  const projectDir = window.path.join(autoSaveRoot, projectDirName)
  const assetDir = window.path.join(projectDir, PROJECT_ASSET_DIRNAME)
  const transport = createCanvasMirrorTransport(projectDirName, assetDir)
  if (!transport) return null

  const slots = collectCanvasMirrorSlots(items)
  canvasMirrorPlanSerial += 1
  const serial = canvasMirrorPlanSerial
  const existing = slots.length > 0 ? await transport.list() : new Set<string>()
  const plan: CanvasMirrorPlan = {
    projectDir,
    assetDir,
    transport,
    slotPlans: [],
    missing: new Map(),
    needsBytes: false,
    bytesByLogicalKey: new Map(),
    serial
  }

  for (const slot of slots) {
    const slotPlan: CanvasMirrorSlotPlan = { slot, assetFileName: null, staged: false }
    plan.slotPlans.push(slotPlan)

    // A source that already is an asset file of this mirror is referenced where it is.
    const ownEntry = getCanvasMirrorEntryForSource(assetDir, slot.src)
    if (
      ownEntry?.isTopLevelFile &&
      CANVAS_MIRROR_ASSET_FILE_NAME_PATTERN.test(ownEntry.entryName) &&
      existing.has(ownEntry.entryName)
    ) {
      slotPlan.assetFileName = ownEntry.entryName
      slotPlan.staged = true
      continue
    }

    let assetKey: string | null = assetKeyByLogicalKey.get(slot.logicalKey) ?? null
    if (!assetKey) {
      const isLocalFile = resolveLocalFilePathFromSource(slot.src) !== null
      if (isLocalFile || slot.src.startsWith('blob:')) {
        assetKey = await resolveCanvasAssetKey(slot.owner, slot.slotId, slot.src, async () => {
          if (!allowByteReads) {
            plan.needsBytes = true
            return null
          }
          const bytes = await readCanvasMirrorSlotBytes(slot, storeKey, undefined)
          if (bytes) plan.bytesByLogicalKey.set(slot.logicalKey, bytes)
          return bytes ? bytes.data : null
        })
      } else {
        assetKey = await resolveCanvasSourceStringAssetKey(slot.owner, slot.slotId, slot.src)
      }
    }
    if (!assetKey) continue

    const assetFileName = `${assetKey}${getCanvasMirrorAssetExtension(slot.fileName)}`
    slotPlan.assetFileName = assetFileName
    if (existing.has(assetFileName)) {
      slotPlan.staged = true
    } else if (!plan.missing.has(assetFileName)) {
      plan.missing.set(assetFileName, slotPlan)
    }
  }

  if (plan.missing.size > 0) plan.needsBytes = true
  return plan
}

/**
 * A content key names exact bytes. When this save already holds them (a file
 * whose size changed was re-keyed by its content), they are written as they
 * are: a copy by path could publish a version the file changed to since.
 */
function writesCanvasMirrorSeedAsIs(
  assetKey: string,
  seeded: ResolvedCanvasBinaryAsset | undefined
): boolean {
  return (
    !!seeded &&
    assetKey.startsWith('b-') &&
    seeded.data.byteLength > 0 &&
    seeded.data.byteLength <= MAX_FULL_FILE_BYTES
  )
}

/** Whether the main process copies this slot's file itself (the file is the slot's content). */
function copiesCanvasMirrorSlotByPath(slot: CanvasMirrorSlot): boolean {
  return (
    !getCanvasAssetSlotSourceFile(slot.owner, slot.slotId) ||
    !!getMatchingLocalFileIdentity(slot.owner, slot.slotId, slot.src)
  )
}

/**
 * The bytes read by the IndexedDB save that the mirror will use, by logical
 * key: only for asset files the mirror is missing, and only where it writes
 * them from the renderer (a source without a file main can copy, or a content
 * key it writes as it is). Everything else (a path-backed file main copies, an
 * asset the mirror already holds or one too large to send) is let go before
 * the copies start.
 */
/** How many bytes read for IndexedDB the last save kept for its mirror copies. For tests. */
export const canvasMirrorSeedStats = { readEntries: 0, keptEntries: 0, keptBytes: 0 }

function selectCanvasMirrorSeeds(
  plan: CanvasMirrorPlan,
  readEntries: readonly ResolvedCanvasBinaryAsset[]
): Map<string, ResolvedCanvasBinaryAsset> {
  const seeds = new Map<string, ResolvedCanvasBinaryAsset>()
  if (readEntries.length === 0 || plan.missing.size === 0) return seeds
  const byLogicalKey = new Map(readEntries.map((entry) => [entry.key, entry]))
  for (const [assetFileName, slotPlan] of plan.missing) {
    const { slot } = slotPlan
    const entry = byLogicalKey.get(slot.logicalKey)
    if (!entry || entry.data.byteLength > MAX_FULL_FILE_BYTES) continue
    const copiedByPath =
      !!plan.transport.copy &&
      resolveLocalFilePathFromSource(slot.src) !== null &&
      copiesCanvasMirrorSlotByPath(slot)
    if (copiedByPath && !writesCanvasMirrorSeedAsIs(assetFileName.split('.')[0], entry)) continue
    seeds.set(slot.logicalKey, entry)
  }
  return seeds
}

function noteCanvasMirrorSeeds(
  readEntries: readonly ResolvedCanvasBinaryAsset[],
  seeds: ReadonlyMap<string, ResolvedCanvasBinaryAsset> | null
): void {
  canvasMirrorSeedStats.readEntries = readEntries.length
  canvasMirrorSeedStats.keptEntries = seeds?.size ?? 0
  canvasMirrorSeedStats.keptBytes = 0
  for (const entry of seeds?.values() ?? [])
    canvasMirrorSeedStats.keptBytes += entry.data.byteLength
}

/**
 * Whether this asset is (or was just) copied by a detached job: true while the
 * job runs or once it has copied the file, so the save treats the slot as not
 * staged yet without waiting. A job that failed is forgotten here and the save
 * copies the file itself (with its fallback through the renderer).
 */
function startOrJoinDetachedCanvasMirrorCopy(
  plan: CanvasMirrorPlan,
  assetFileName: string,
  localPath: string,
  sizeBytes: number | undefined
): boolean {
  const copy = plan.transport.copy
  if (!copy) return false
  let jobs = canvasMirrorDetachedCopies.get(plan.assetDir)
  const known = jobs?.get(assetFileName)
  if (known?.status === 'running' || known?.status === 'done') return true
  if (known?.status === 'failed') {
    jobs!.delete(assetFileName)
    return false
  }
  if (sizeBytes === undefined || sizeBytes < canvasMirrorDetachedCopyConfig.minBytes) return false
  if (!jobs) {
    jobs = new Map()
    canvasMirrorDetachedCopies.set(plan.assetDir, jobs)
  }
  const job: CanvasMirrorDetachedCopy = { status: 'running', settledAtPlanSerial: 0 }
  jobs.set(assetFileName, job)
  const run = async (): Promise<void> => {
    let copiedBytes: number | typeof CANVAS_MIRROR_NO_SPACE | null = null
    try {
      copiedBytes = await copy(assetFileName, localPath)
    } catch {
      copiedBytes = null
    }
    if (copiedBytes === CANVAS_MIRROR_NO_SPACE) {
      console.warn('[Canvas Storage] Not enough free disk space to mirror asset:', assetFileName)
    }
    // No room: final for this job; a later save starts another one (one statfs, no bytes).
    job.status = typeof copiedBytes === 'number' && copiedBytes > 0 ? 'done' : 'failed'
    job.settledAtPlanSerial = canvasMirrorPlanSerial
    if (copiedBytes === CANVAS_MIRROR_NO_SPACE && jobs!.get(assetFileName) === job) {
      jobs!.delete(assetFileName)
    }
  }
  let settled!: () => void
  const finished = new Promise<void>((resolve) => {
    settled = resolve
  })
  canvasMirrorDetachedCopiesInFlight.add(finished)
  void finished.then(() => canvasMirrorDetachedCopiesInFlight.delete(finished))
  canvasMirrorDetachedCopyTail = canvasMirrorDetachedCopyTail.then(
    () =>
      new Promise<void>((release) => {
        const timer = setTimeout(release, canvasMirrorDetachedCopyConfig.queueReleaseMs)
        void run().finally(() => {
          clearTimeout(timer)
          release()
          settled()
        })
      })
  )
  return true
}

/** Entry names the prune of this save keeps for detached copies. */
function collectDetachedCanvasMirrorEntryNames(plan: CanvasMirrorPlan): string[] {
  const jobs = canvasMirrorDetachedCopies.get(plan.assetDir)
  return jobs ? [...jobs.keys()] : []
}

/**
 * Forgets the jobs whose result this save's plan has seen (the folder was listed
 * after they settled). Called once the project file of that save is written: it
 * names a copied file of every slot that still has one, and the history walk
 * protects the rest.
 */
function forgetSeenDetachedCanvasMirrorCopies(plan: CanvasMirrorPlan): void {
  const jobs = canvasMirrorDetachedCopies.get(plan.assetDir)
  if (!jobs) return
  for (const [assetFileName, job] of jobs) {
    // A failed job of a slot this save still has was consumed by its staging above.
    if (job.status !== 'running' && job.settledAtPlanSerial < plan.serial)
      jobs.delete(assetFileName)
  }
  if (jobs.size === 0) canvasMirrorDetachedCopies.delete(plan.assetDir)
}

async function stageCanvasMirrorAsset(
  plan: CanvasMirrorPlan,
  slotPlan: CanvasMirrorSlotPlan,
  assetFileName: string,
  storeKey: string,
  seedEntries: ReadonlyMap<string, ResolvedCanvasBinaryAsset>
): Promise<boolean> {
  // One asset that cannot be staged never fails the whole mirror save: its slot is
  // left unsafe (it keeps its previous reference; see executeCanvasMirrorSave).
  try {
    const { slot } = slotPlan
    const localPath = resolveLocalFilePathFromSource(slot.src)
    const assetKey = assetFileName.split('.')[0]
    const seeded = seedEntries.get(slot.logicalKey) ?? plan.bytesByLogicalKey.get(slot.logicalKey)
    const writesSeededContent = writesCanvasMirrorSeedAsIs(assetKey, seeded)
    // A file the main process may read is copied there; its bytes never enter the renderer.
    if (
      localPath &&
      plan.transport.copy &&
      !writesSeededContent &&
      copiesCanvasMirrorSlotByPath(slot)
    ) {
      // A large file is copied without holding up this save (and the IndexedDB saves after it).
      const detachable = canvasMirrorDetachedCopies.get(plan.assetDir)?.has(assetFileName)
        ? undefined
        : (getMatchingLocalFileIdentity(slot.owner, slot.slotId, slot.src)?.sizeBytes ??
          (await readCanvasLocalSourceFileIdentity(localPath))?.sizeBytes)
      if (startOrJoinDetachedCanvasMirrorCopy(plan, assetFileName, localPath, detachable)) {
        return false
      }
      const copiedBytes = await plan.transport.copy(assetFileName, localPath)
      // No room on the mirror's volume: final for this save, the bytes are not sent again.
      if (copiedBytes === CANVAS_MIRROR_NO_SPACE) {
        console.warn(
          '[Canvas Storage] Not enough free disk space to mirror asset:',
          slot.logicalKey
        )
        return false
      }
      // An empty copy of an image, video or model is listed as missing and redone later.
      if (
        copiedBytes !== null &&
        (copiedBytes > 0 || !refusesEmptyCanvasRead(slot.owner, slot.src))
      ) {
        return true
      }
    }

    if (!seeded && localPath) {
      // Never pull a file through the renderer (and IPC) that main refuses to take back.
      const sizeBytes =
        getMatchingLocalFileIdentity(slot.owner, slot.slotId, slot.src)?.sizeBytes ??
        (await readCanvasLocalSourceFileIdentity(localPath))?.sizeBytes
      if (sizeBytes !== undefined && sizeBytes > MAX_FULL_FILE_BYTES) {
        console.warn(
          '[Canvas Storage] Project asset is too large to send through the renderer:',
          slot.logicalKey
        )
        return false
      }
    }
    const bytes = seeded ?? (await readCanvasMirrorSlotBytes(slot, storeKey, assetKey))
    if (!bytes || bytes.data.byteLength > MAX_FULL_FILE_BYTES) {
      console.error('[Canvas Storage] Failed to stage project asset:', slot.logicalKey)
      return false
    }
    if ((await plan.transport.write(assetFileName, bytes.data)) === CANVAS_MIRROR_NO_SPACE) {
      console.warn('[Canvas Storage] Not enough free disk space to mirror asset:', slot.logicalKey)
      return false
    }
    return true
  } catch (error) {
    console.warn('[Canvas Storage] Failed to stage project asset:', slotPlan.slot.logicalKey, error)
    return false
  }
}

/** Main could not read the previous project file now; it may well be there. */
const CANVAS_MIRROR_PREVIOUS_FILE_UNAVAILABLE = 'unavailable'

/**
 * The "assets/..." reference of every slot in the project file currently on
 * disk, by item id or model texture key (absolute references into the asset
 * folder are turned into that form). Null when the file cannot be read; an
 * empty map when there is none; CANVAS_MIRROR_PREVIOUS_FILE_UNAVAILABLE when
 * main could not tell now (a disk that did not answer in time).
 */
async function readPreviousCanvasMirrorRefs(
  plan: CanvasMirrorPlan
): Promise<Map<string, string> | null | typeof CANVAS_MIRROR_PREVIOUS_FILE_UNAVAILABLE> {
  const refs = new Map<string, string>()
  const toRef = (value: unknown): string | null => {
    if (typeof value !== 'string' || !value) return null
    const normalized = value.replace(/[\\/]+/g, '/').replace(/^\.\//, '')
    if (normalized.startsWith(`${PROJECT_ASSET_DIRNAME}/`)) return normalized
    const entry = getCanvasMirrorEntryForSource(plan.assetDir, value)
    return entry ? `${PROJECT_ASSET_DIRNAME}/${entry.relativePath}` : null
  }
  let content: string
  try {
    content = (
      await window.api.svcFs.readTextFile({
        fullPath: window.path.join(plan.projectDir, AUTOSAVE_CANVAS_FILENAME)
      })
    ).content
  } catch (error) {
    if (isMissingMirrorFileError(error)) return refs
    return isLocalFileUnavailableError(error) ? CANVAS_MIRROR_PREVIOUS_FILE_UNAVAILABLE : null
  }
  try {
    const parsed = JSON.parse(content) as { items?: unknown }
    if (!Array.isArray(parsed?.items)) return null
    for (const item of parsed.items as Array<Record<string, unknown>>) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue
      const sourceRef = toRef(item.src)
      if (sourceRef) refs.set(item.id, sourceRef)
      if (item.textures && typeof item.textures === 'object') {
        for (const [textureName, textureUrl] of Object.entries(
          item.textures as Record<string, unknown>
        )) {
          const textureRef = toRef(textureUrl)
          if (textureRef) refs.set(getModelTextureKey(item.id, textureName), textureRef)
        }
      }
    }
    return refs
  } catch {
    return null
  }
}

/** The entry directly under assets/ that an "assets/..." reference names. */
function getCanvasMirrorRefEntryName(ref: string): string | null {
  const segments = ref.split('/')
  if (
    segments.length < 2 ||
    segments[0] !== PROJECT_ASSET_DIRNAME ||
    segments.slice(1).some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    return null
  }
  return segments[1]
}

/**
 * Writes the missing asset files, then the project file that references them,
 * and after that write is acknowledged removes what is no longer referenced.
 * Returns false when the mirror could not be written; the previous project
 * file and everything it references are then still in place.
 */
async function executeCanvasMirrorSave(
  plan: CanvasMirrorPlan,
  storeKey: string,
  items: CanvasItem[],
  groups: CanvasGroup[],
  groupBranches: CanvasGroupBranch[],
  figmaBinding: CanvasFigmaBinding | null,
  /** Taken over: each entry is dropped once its asset has been staged. */
  seedEntries: Map<string, ResolvedCanvasBinaryAsset>,
  getProtectedState: (() => ProtectedCanvasState) | undefined
): Promise<boolean> {
  try {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0))

    // 1. Asset files first; they are new names, nothing on disk points at them yet.
    const stagedFileNames = new Set<string>()
    const pending = [...plan.missing.entries()]
    let next = 0
    const workers = Array.from(
      { length: Math.min(CANVAS_MIRROR_STAGE_CONCURRENCY, pending.length) },
      async () => {
        while (next < pending.length) {
          const [assetFileName, slotPlan] = pending[next]
          next += 1
          if (await stageCanvasMirrorAsset(plan, slotPlan, assetFileName, storeKey, seedEntries)) {
            stagedFileNames.add(assetFileName)
          }
          // Its bytes are not needed any more in this save.
          seedEntries.delete(slotPlan.slot.logicalKey)
          plan.bytesByLogicalKey.delete(slotPlan.slot.logicalKey)
        }
      }
    )
    await Promise.all(workers)

    // 2. The project file. A slot whose asset could not be staged (its key cannot be
    // computed now, or its bytes cannot be read) is unsafe: the copy the mirror last
    // held for it may be the last one. It keeps that reference (the one this session
    // last wrote or carried for the same source, else the one the previous project
    // file names), and the entry it names is kept; with no such reference it keeps
    // its original source and nothing is pruned in this save.
    const slotEntries = getCanvasMirrorSlotEntries(plan.projectDir)
    slotEntries.generation += 1
    const refBySlot = new Map<string, string>()
    const unsafeSlotPlans: CanvasMirrorSlotPlan[] = []
    for (const slotPlan of plan.slotPlans) {
      if (
        slotPlan.assetFileName &&
        (slotPlan.staged || stagedFileNames.has(slotPlan.assetFileName))
      ) {
        const ref = `${PROJECT_ASSET_DIRNAME}/${slotPlan.assetFileName}`
        refBySlot.set(slotPlan.slot.logicalKey, ref)
        recordCanvasMirrorSlotEntry(slotEntries, slotPlan.slot.logicalKey, slotPlan.slot.src, ref)
      } else {
        unsafeSlotPlans.push(slotPlan)
      }
    }
    const carriedEntryNames = new Set<string>()
    let pruneIsSafe = true
    let previousRefs: Map<string, string> | null | undefined
    const readPreviousRefsOnce = async (): Promise<Map<string, string> | null> => {
      if (previousRefs === undefined) {
        const read = await readPreviousCanvasMirrorRefs(plan)
        // The previous project file may name the only copy of what the history can bring
        // back: it stays as it is, and the next save tries again. IndexedDB holds the board.
        if (read === CANVAS_MIRROR_PREVIOUS_FILE_UNAVAILABLE) {
          throw new Error('CANVAS_MIRROR_PREVIOUS_PROJECT_FILE_UNAVAILABLE')
        }
        previousRefs = read
      }
      return previousRefs
    }
    for (const slotPlan of unsafeSlotPlans) {
      const { logicalKey, src } = slotPlan.slot
      const known = slotEntries.bySlot.get(logicalKey)?.get(src)
      const ref = known ? known.ref : ((await readPreviousRefsOnce())?.get(logicalKey) ?? null)
      const entryName = ref ? getCanvasMirrorRefEntryName(ref) : null
      if (ref && entryName) {
        refBySlot.set(logicalKey, ref)
        carriedEntryNames.add(entryName)
        recordCanvasMirrorSlotEntry(slotEntries, logicalKey, src, ref)
      } else {
        pruneIsSafe = false
        if (previousRefs !== null) recordCanvasMirrorSlotEntry(slotEntries, logicalKey, src, null)
      }
    }

    // What the saved, live, undo and redo items can still need. An item that is only in
    // the history keeps the last mirrored copy of each of its slots: its source may be
    // unreachable now, so that copy can be the only one an undo can bring back.
    let protectedState: ProtectedCanvasState | null = null
    if (plan.transport.prune && pruneIsSafe) {
      try {
        protectedState =
          getProtectedState?.() ?? collectProtectedCanvasState([items], plan.assetDir, slotEntries)
      } catch (error) {
        console.warn(
          '[Canvas Storage] Failed to read the canvas history; the mirror is not pruned:',
          error
        )
        pruneIsSafe = false
      }
    }
    if (protectedState && protectedState.unknownMirrorSlots.length > 0) {
      // Not saved in this session yet (deleted before the first save): the previous
      // project file names their copy.
      const refs = await readPreviousRefsOnce()
      if (refs === null) {
        pruneIsSafe = false
      } else {
        for (const { logicalKey, src } of protectedState.unknownMirrorSlots) {
          const ref = refs.get(logicalKey) ?? null
          const entryName = ref ? getCanvasMirrorRefEntryName(ref) : null
          if (entryName) carriedEntryNames.add(entryName)
          recordCanvasMirrorSlotEntry(slotEntries, logicalKey, src, entryName ? ref : null)
        }
      }
    }
    const projectItems = serializeItems(items).map((serializedItem) => {
      if (!isBlobPersistableCanvasItem(serializedItem)) return serializedItem
      let nextItem = serializedItem as SerializableBlobPersistableCanvasItem
      const sourceRef = serializedItem.src ? refBySlot.get(serializedItem.id) : undefined
      if (sourceRef) nextItem = { ...nextItem, src: sourceRef }
      if (serializedItem.type === 'model3d' && serializedItem.textures) {
        const nextTextures: Record<string, string> = {}
        for (const [textureName, textureUrl] of Object.entries(serializedItem.textures)) {
          nextTextures[textureName] =
            refBySlot.get(getModelTextureKey(serializedItem.id, textureName)) ?? textureUrl
        }
        nextItem = { ...nextItem, textures: nextTextures }
      }
      return nextItem as SerializableCanvasItem
    })
    const canvasFileData: CanvasFileData = {
      magic: CANVAS_FILE_MAGIC,
      version: CANVAS_FILE_VERSION,
      createdAt: new Date().toISOString(),
      storageMode: 'project',
      items: projectItems,
      groups,
      groupBranches,
      figmaBinding
    }
    const svcFs = window.api.svcFs
    const receipt = await svcFs.writeTextFile({
      outputPath: plan.projectDir,
      filename: AUTOSAVE_CANVAS_FILENAME,
      content: JSON.stringify(canvasFileData)
    })
    if (receipt?.success !== true) {
      throw new Error('CANVAS_PROJECT_METADATA_WRITE_UNACKNOWLEDGED')
    }
    forgetSeenDetachedCanvasMirrorCopies(plan)
    if (typeof svcFs.pruneAutoSaveProjects === 'function') {
      void svcFs.pruneAutoSaveProjects({
        currentProjectDirName: resolveProjectStorageDirName(storeKey),
        maxProjects: AUTOSAVE_PROJECT_LIMIT
      })
    }

    // 3. Cleanup, only now. Main keeps whatever the project file on disk references;
    // on top of that: everything the saved, live, undo and redo items can still need.
    if (plan.transport.prune && pruneIsSafe && protectedState) {
      // Entries of slots that no list holds any more are forgotten.
      sweepCanvasMirrorSlotEntries(slotEntries)
      try {
        const keepAssetKeys = new Set<string>()
        const keepEntryNames = new Set<string>(carriedEntryNames)
        // A detached copy may publish its file before any project file names it.
        for (const entryName of collectDetachedCanvasMirrorEntryNames(plan))
          keepEntryNames.add(entryName)
        for (const fileName of refBySlot.values()) {
          keepAssetKeys.add(fileName.slice(PROJECT_ASSET_DIRNAME.length + 1).split('.')[0])
        }
        for (const key of protectedState.assetKeys) keepAssetKeys.add(key)
        for (const entryName of protectedState.mirrorEntryNames) keepEntryNames.add(entryName)
        await plan.transport.prune(
          [...keepAssetKeys].filter((key) => isCanvasAssetKey(key)),
          [...keepEntryNames]
        )
      } catch (error) {
        console.warn('[Canvas Storage] Failed to prune unreferenced autosave assets:', error)
      }
    }
    return true
  } catch (error) {
    console.warn('[Canvas Storage] Failed to write autosave:', error)
    return false
  }
}

// Saves, clears and prunes of one canvas run one after another: a prune must
// never interleave with the asset writes of a save that is still in flight.
const canvasStoreOperationTails = new Map<string, Promise<unknown>>()

function runExclusiveCanvasStoreOperation<T>(
  storeKey: string,
  operation: () => Promise<T>
): Promise<T> {
  const previous = canvasStoreOperationTails.get(storeKey)
  const result = previous ? previous.then(operation, operation) : operation()
  const tail = result.then(
    () => undefined,
    () => undefined
  )
  canvasStoreOperationTails.set(storeKey, tail)
  void tail.then(() => {
    if (canvasStoreOperationTails.get(storeKey) === tail) {
      canvasStoreOperationTails.delete(storeKey)
    }
  })
  return result
}

const CANVAS_SAVE_MAX_ATTEMPTS = 2

/**
 * Persist canvas items to IndexedDB.
 * Drop non-serializable fields such as HTMLImageElement.
 * Binary data of blob-backed image, model, video, and file items is stored once
 * under its content key; a save only moves the bytes of assets it has not stored yet.
 */
export function saveCanvasItems(
  items: CanvasItem[],
  storeKey: string = KEY,
  groups: CanvasGroup[] = [],
  groupBranches: CanvasGroupBranch[] = [],
  figmaBinding: CanvasFigmaBinding | null = null,
  options: SaveCanvasItemsOptions = {}
): Promise<CanvasSaveOutcome> {
  return runExclusiveCanvasStoreOperation(storeKey, () =>
    saveCanvasItemsExclusive(items, storeKey, groups, groupBranches, figmaBinding, options)
  )
}

async function saveCanvasItemsExclusive(
  items: CanvasItem[],
  storeKey: string,
  groups: CanvasGroup[],
  groupBranches: CanvasGroupBranch[],
  figmaBinding: CanvasFigmaBinding | null,
  options: SaveCanvasItemsOptions
): Promise<CanvasSaveOutcome> {
  const metadataOnly = options.metadataOnly === true
  let db: IDBDatabase | undefined
  try {
    db = await openDB()

    // 1. Store the bytes of every asset this canvas does not hold yet.
    const slots = collectCanvasBlobStoreSlots(items)
    let assetKeyByLogicalKey = new Map<string, string>()
    let readEntries: ResolvedCanvasBinaryAsset[] = []
    let mirrorPlan: CanvasMirrorPlan | null | undefined
    let replacedRecord: CanvasRecordSummary | undefined
    for (let attempt = 1; ; attempt += 1) {
      // Also read with no slot to store: a board emptied by delete-all keeps the record of
      // which per-item blobs it still holds, so an undo moves nothing.
      const baseline = await readCanvasSaveBaseline(db, storeKey)
      const existing = baseline?.index ?? null
      const stored = await storeCanvasAssetBlobs(db, storeKey, slots, baseline, !metadataOnly)
      if (stored.needsBytes) return 'needs-bytes'
      if (stored.missingLogicalKeys.length > 0) {
        throw new Error(
          `[Canvas Storage] Refusing to save canvas metadata because binary data could not be persisted: ${stored.missingLogicalKeys.join(', ')}`
        )
      }
      assetKeyByLogicalKey = stored.assetKeyByLogicalKey
      readEntries = stored.readEntries

      if (metadataOnly && mirrorPlan === undefined) {
        // Decided before anything is written: the mirror must not need bytes either.
        try {
          mirrorPlan = await planCanvasMirrorSave(storeKey, items, assetKeyByLogicalKey, false)
        } catch {
          return 'needs-bytes'
        }
        if (mirrorPlan?.needsBytes) return 'needs-bytes'
      }

      // 2. Commit the metadata; it names each stored binary by its content key.
      const persistedItems = serializeItems(items).map((item) => {
        if (!isBlobPersistableCanvasItem(item)) return item
        let persistedItem = item as SerializableCanvasItem
        if (item.type === 'model3d' && item.textures) {
          const textureAssetKeys: Record<string, string> = {}
          for (const textureName of Object.keys(item.textures)) {
            const assetKey = assetKeyByLogicalKey.get(getModelTextureKey(item.id, textureName))
            if (assetKey) textureAssetKeys[textureName] = assetKey
          }
          if (Object.keys(textureAssetKeys).length > 0) {
            persistedItem = {
              ...persistedItem,
              textureAssetKeys
            } as unknown as SerializableCanvasItem
          }
        }
        const assetKey = assetKeyByLogicalKey.get(item.id)
        return assetKey
          ? ({ ...persistedItem, src: '', assetKey } as unknown as SerializableCanvasItem)
          : persistedItem
      })
      const payload: CanvasPersistedData = {
        items: persistedItems,
        groups,
        groupBranches,
        figmaBinding,
        assetFormat: CANVAS_RECORD_ASSET_FORMAT,
        legacyBlobAssetKeys: Object.fromEntries(stored.legacyBlobAssetKeys)
      }
      const commit = await commitCanvasMetadata(
        db,
        storeKey,
        payload,
        new Set(assetKeyByLogicalKey.values()),
        existing !== null,
        stored.legacyWrites
      )
      if (commit.committed) {
        replacedRecord = commit.replaced
        break
      }
      if (attempt >= CANVAS_SAVE_MAX_ATTEMPTS) {
        throw new Error(
          '[Canvas Storage] Refusing to save canvas metadata because stored binary data disappeared during the save.'
        )
      }
    }

    // What the saved items, the live items and the undo / redo lists can still need:
    // one walk, shared by the mirror's cleanup and the IndexedDB sweep. A history that
    // cannot be read fails both, so neither deletes anything.
    let protectedState: ProtectedCanvasState | undefined
    let protectedStateError: unknown
    const getProtectedState = (): ProtectedCanvasState => {
      if (protectedStateError !== undefined) throw protectedStateError
      if (!protectedState) {
        try {
          protectedState = collectProtectedCanvasState(
            [items, ...(options.getProtectedItems?.() ?? [])],
            mirrorPlan?.assetDir ?? null,
            mirrorPlan ? getCanvasMirrorSlotEntries(mirrorPlan.projectDir) : undefined
          )
        } catch (error) {
          protectedStateError = error ?? new Error('protected items unavailable')
          throw protectedStateError
        }
      }
      return protectedState
    }

    // 3. The mirror: missing asset files, the project file, then its own cleanup.
    // Its failure does not fail the save; IndexedDB already holds the board.
    try {
      if (mirrorPlan === undefined) {
        mirrorPlan = await planCanvasMirrorSave(storeKey, items, assetKeyByLogicalKey, true)
      }
      // Only the bytes the mirror writes from the renderer stay; the rest are released here.
      const seedEntries = mirrorPlan ? selectCanvasMirrorSeeds(mirrorPlan, readEntries) : null
      noteCanvasMirrorSeeds(readEntries, seedEntries)
      readEntries = []
      if (mirrorPlan && seedEntries) {
        await executeCanvasMirrorSave(
          mirrorPlan,
          storeKey,
          items,
          groups,
          groupBranches,
          figmaBinding,
          seedEntries,
          getProtectedState
        )
      }
    } catch (error) {
      console.warn('[Canvas Storage] Failed to write autosave:', error)
    }

    // 4. Drop the blobs nothing references any more. Best effort: a failure here
    // only delays the cleanup to a later save.
    try {
      const protectedAssetKeys = new Set(assetKeyByLogicalKey.values())
      const protectedItemIds = new Set(items.map((item) => item.id))
      // One save of grace: what the replaced record referenced survives this save, so a
      // writer that saved a stale snapshot over newer work cannot take its bytes at once.
      for (const assetKey of replacedRecord?.assetKeys ?? []) protectedAssetKeys.add(assetKey)
      for (const id of replacedRecord?.itemIds ?? []) protectedItemIds.add(id)
      const known = getProtectedState()
      for (const key of known.assetKeys) protectedAssetKeys.add(key)
      for (const id of known.itemIds) protectedItemIds.add(id)
      await pruneCanvasAssetBlobs(db, storeKey, protectedAssetKeys, protectedItemIds)
    } catch (error) {
      console.warn('[Canvas Storage] Failed to prune unreferenced canvas assets:', error)
    }
    return undefined
  } catch (err) {
    const normalizedError = normalizeCanvasStorageError(err, '[Canvas Storage] Save failed.')
    console.error('[Canvas Storage] 保存失败:', normalizedError)
    throw normalizedError
  } finally {
    db?.close()
  }
}

/**
 * The items of a stored board as they are persisted, for scans that read item
 * metadata only (managed-media references). No binary is read and no object
 * URL is created. A board with no IndexedDB record (or an empty one) is read
 * from the files loadCanvasItems falls back to, so a scan never sees fewer items
 * than a load. A read error rejects: the scan must not take the board for empty.
 */
export function loadCanvasItemsMetadata(storeKey: string = KEY): Promise<{ items: unknown[] }> {
  return runExclusiveCanvasStoreOperation(storeKey, async () => {
    let persisted: CanvasPersistedData | SerializableCanvasItem[] | undefined
    let db: IDBDatabase | undefined
    try {
      db = await openDB()
      const openDb = db
      persisted = await new Promise((resolve, reject) => {
        const tx = openDb.transaction(STORE_NAME, 'readonly')
        const request = tx.objectStore(STORE_NAME).get(storeKey)
        tx.oncomplete = () =>
          resolve(request.result as CanvasPersistedData | SerializableCanvasItem[] | undefined)
        tx.onabort = () =>
          rejectCanvasStorageError(reject, 'canvas metadata read transaction', tx.error)
        tx.onerror = () =>
          rejectCanvasStorageError(reject, 'canvas metadata read transaction', tx.error)
      })
    } finally {
      db?.close()
    }
    const items = persisted === undefined ? [] : extractPersistedCanvasData(persisted).items
    if (items.length > 0) {
      // As restored: a malformed crop record is dropped, like restorePersistedCanvasItems does.
      return {
        items: items.map((item) =>
          item && typeof item === 'object' ? dropMalformedCropSource(item) : item
        )
      }
    }
    return { items: await readCanvasFallbackItemsMetadata(storeKey) }
  })
}

/** A file loadCanvasItemsMetadata falls back to could not be read or parsed. */
export class CanvasMetadataFileError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('[Canvas Storage] A canvas file could not be read.', options)
    this.name = 'CanvasMetadataFileError'
  }
}

/**
 * The items of the autosave and project files loadCanvasFallback restores a board
 * from, as stored in them: nothing is decoded or restored. Every one of these files
 * is read (a load stops at the first it can restore). The folders are resolved as the
 * loader resolves them, except that an IPC error fails the read instead of leaving a
 * folder out. A file main reports as not found is skipped; main reports any failure
 * to reach a file that way (an unreachable folder included), so such a board still
 * reads as empty. Any other read or parse error rejects with a CanvasMetadataFileError.
 */
async function readCanvasFallbackItemsMetadata(storeKey: string): Promise<unknown[]> {
  const svcState = window.api?.svcState
  if (!window.api?.svcFs || !svcState || !window.path || typeof window.path.join !== 'function') {
    return []
  }
  const path = window.path
  const { state } = await svcState.getUserDataDirectoryState({})
  let projectRoot: string | null | undefined = state?.projectRoot
  if (typeof svcState.getConfig === 'function') {
    const configuredDir = (await svcState.getConfig({})).config.download_dir?.trim()
    if (configuredDir) projectRoot = configuredDir
  }
  const dirName = resolveProjectStorageDirName(storeKey)
  const paths: string[] = []
  if (state?.autoSaveRoot) {
    paths.push(path.join(state.autoSaveRoot, dirName, AUTOSAVE_CANVAS_FILENAME))
  }
  if (projectRoot) {
    paths.push(path.join(projectRoot, dirName, PROJECT_CANVAS_FILENAME))
    const legacyDirName = resolveLegacyProjectStorageDirName(storeKey)
    if (legacyDirName) paths.push(path.join(projectRoot, legacyDirName, PROJECT_CANVAS_FILENAME))
  }
  const items: unknown[] = []
  for (const fullPath of paths) {
    let content: string
    try {
      ;({ content } = await window.api.svcFs.readTextFile({ fullPath }))
    } catch (error) {
      if (isMissingMirrorFileError(error)) continue
      throw new CanvasMetadataFileError({ cause: error })
    }
    let parsed: Partial<CanvasFileData> | null
    try {
      parsed = JSON.parse(content) as Partial<CanvasFileData> | null
    } catch (error) {
      throw new CanvasMetadataFileError({ cause: error })
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
      throw new CanvasMetadataFileError()
    }
    items.push(...parsed.items)
  }
  return items
}

/**
 * Load canvas items from IndexedDB.
 * Image items still need their HTMLImageElement rebuilt later.
 * image / model3d / video / file items restore object URLs from the blob store.
 */
export function loadCanvasItems(storeKey: string = KEY): Promise<{
  items: CanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  figmaBinding: CanvasFigmaBinding | null
}> {
  // After any save of this canvas already queued: a snapshot that is written back
  // (a Figma binding, a restore) must never be older than a save in flight.
  return runExclusiveCanvasStoreOperation(storeKey, () => loadCanvasItemsExclusive(storeKey))
}

async function loadCanvasItemsExclusive(storeKey: string): Promise<{
  items: CanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  figmaBinding: CanvasFigmaBinding | null
}> {
  let db: IDBDatabase | undefined
  let createdUrls: Map<string, string> | undefined
  // A load starts from what is stored: the next save reads the record once more
  // instead of trusting the summary of an earlier commit.
  canvasCommittedRecordSummaries.delete(storeKey)
  try {
    db = await openDB()
    const { persisted, binaries, resolvedByAssetKey, resolvedByLegacyBlob } =
      await readIndexedDbCanvasSnapshot(db, storeKey)
    db.close()
    db = undefined

    if (persisted === undefined) {
      const projectSnapshot = await loadCanvasFallback(storeKey)
      return projectSnapshot ?? { items: [], groups: [], groupBranches: [], figmaBinding: null }
    }

    const {
      items: data,
      groups,
      groupBranches,
      figmaBinding
    } = extractPersistedCanvasData(persisted)
    const resolvedIndexedDbItems = await resolveIndexedDbProjectCanvasAssetUrls(storeKey, data)

    if (resolvedIndexedDbItems.length === 0) {
      const projectSnapshot = await loadCanvasFallback(storeKey)
      return projectSnapshot ?? { items: [], groups, groupBranches, figmaBinding }
    }

    // Resolve external project paths after the transaction. Only use binary
    // keys whose resolved item source was eligible under the legacy loader;
    // an unresolved relative path must not acquire a stale same-ID blob.
    const eligibleKeys = new Set<string>()
    for (const item of resolvedIndexedDbItems) {
      if (!isBlobPersistableCanvasItem(item) || (item.src && !hasLocallyPersistableCanvasSrc(item)))
        continue
      eligibleKeys.add(item.id)
      if (item.type === 'model3d' && item.textures) {
        for (const name of Object.keys(item.textures))
          eligibleKeys.add(getModelTextureKey(item.id, name))
      }
    }
    createdUrls = createCanvasBlobUrlMap(
      new Map([...binaries].filter(([key]) => eligibleKeys.has(key)))
    )
    // Every stored image is restored from its IndexedDB bytes, as a blob: URL this window
    // holds. Its file in the autosave mirror is not used as its source: that file lives in
    // a cache the mirror (and the autosave project limit) prunes, so a source pointing into
    // it could outlive the bytes it names (in a conversation it was handed to, or on a
    // board another writer saved meanwhile).
    const restoredBlobUrls = createdUrls
    const restoredItems = restorePersistedCanvasItems(resolvedIndexedDbItems, restoredBlobUrls).map(
      (item) => tagRestoredCanvasItemAssetKeys(item, restoredBlobUrls, resolvedByAssetKey)
    )

    if (restoredItems.length === 0 && resolvedIndexedDbItems.length > 0) {
      for (const url of createdUrls.values()) URL.revokeObjectURL(url)
      createdUrls = undefined
      const projectSnapshot = await loadCanvasFallback(storeKey)
      return projectSnapshot ?? { items: [], groups, groupBranches, figmaBinding }
    }
    for (const logicalKey of resolvedByLegacyBlob) {
      const url = restoredBlobUrls.get(logicalKey)
      if (url) rememberCanvasLegacyBlobObjectUrl(url, storeKey, logicalKey)
    }
    createdUrls = undefined // Ownership passes to the returned canvas items.
    return { items: restoredItems, groups, groupBranches, figmaBinding }
  } catch (err) {
    if (createdUrls) {
      for (const url of createdUrls.values()) URL.revokeObjectURL(url)
    }
    db?.close()
    db = undefined
    console.error(
      '[Canvas Storage] 加载失败:',
      normalizeCanvasStorageError(err, '[Canvas Storage] Load failed.')
    )
    const projectSnapshot = await loadCanvasFallback(storeKey)
    return projectSnapshot ?? { items: [], groups: [], groupBranches: [], figmaBinding: null }
  } finally {
    db?.close()
  }
}

/**
 * Clear canvas data in IndexedDB, including blob payloads.
 */
export function clearCanvasItems(storeKey: string = KEY): Promise<void> {
  return runExclusiveCanvasStoreOperation(storeKey, () => clearCanvasItemsExclusive(storeKey))
}

/**
 * Removes a canvas that never became a project (a dropped .mpcanvas whose import failed
 * part way): its IndexedDB record, save revision and blobs. Unlike clearCanvasItems it never
 * writes the autosave mirror. Best effort: a failure is logged, never thrown.
 */
export function purgeCanvasStorage(storeKey: string): Promise<void> {
  return runExclusiveCanvasStoreOperation(storeKey, async () => {
    try {
      await deleteCanvasIndexedDbRecords(storeKey)
    } catch (err) {
      console.warn(
        '[Canvas Storage] Purge failed:',
        normalizeCanvasStorageError(err, '[Canvas Storage] Purge failed.')
      )
    }
  })
}

/**
 * Deletes the IndexedDB metadata record, save revision and scoped blobs of one canvas.
 * Always settles: an aborted transaction rejects, and so does an open blocked by another
 * connection, instead of waiting for it.
 */
async function deleteCanvasIndexedDbRecords(storeKey: string): Promise<void> {
  const db = await openDB({ failWhenBlocked: true })
  try {
    // Clear canvas metadata.
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    store.delete(storeKey)
    store.delete(getCanvasSaveRevisionKey(storeKey))
    canvasCommittedRecordSummaries.delete(storeKey)

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onerror = () =>
        rejectCanvasStorageError(reject, 'canvas metadata clear transaction', tx.error)
      // An aborted transaction never completes, and fires error only when a request failed.
      tx.onabort = () =>
        rejectCanvasStorageError(reject, 'canvas metadata clear transaction', tx.error)
    })

    try {
      const scopedBlobKeys = await new Promise<string[]>((resolve, reject) => {
        const blobTx = db.transaction(BLOB_STORE_NAME, 'readonly')
        const blobStore = blobTx.objectStore(BLOB_STORE_NAME)
        const req = blobStore.getAllKeys()
        req.onsuccess = () =>
          resolve(
            req.result
              .map((key) => String(key))
              .filter((key) => getLogicalCanvasBlobKey(storeKey, key) !== null)
          )
        req.onerror = () =>
          rejectCanvasStorageError(reject, 'blob key enumeration request', req.error)
        blobTx.onabort = () =>
          rejectCanvasStorageError(reject, 'blob key enumeration transaction', blobTx.error)
      })

      for (const key of scopedBlobKeys) {
        await deleteBlobData(db, key)
      }
    } catch {
      // getAllKeys may not be available in very old environments; keep metadata clearing intact.
    }
  } finally {
    db.close()
  }
}

async function clearCanvasItemsExclusive(storeKey: string): Promise<void> {
  try {
    await deleteCanvasIndexedDbRecords(storeKey)

    const mirrorPlan = await planCanvasMirrorSave(storeKey, [], new Map(), true)
    if (mirrorPlan) {
      // Nothing is pruned here: the cleared items are still in the undo history.
      await executeCanvasMirrorSave(
        { ...mirrorPlan, transport: { ...mirrorPlan.transport, prune: null } },
        storeKey,
        [],
        [],
        [],
        null,
        new Map(),
        undefined
      )
    }
  } catch (err) {
    console.error(
      '[Canvas Storage] 清空失败:',
      normalizeCanvasStorageError(err, '[Canvas Storage] Clear failed.')
    )
  }
}

// Canvas file export/import helpers.
const CANVAS_FILE_MAGIC = 'MAGICPOT_CANVAS'
export const CANVAS_FILE_VERSION = 8 // v8: default exports omit quick-app state.
export const CANVAS_FILE_EXT = '.mpcanvas'

/** Embedded blob payload entry. */
interface EmbeddedBlob {
  /** Base64-encoded binary data. */
  base64: string
  /** MIME type. */
  mimeType: string
}

interface CanvasFileData {
  magic: typeof CANVAS_FILE_MAGIC
  version: number
  createdAt: string
  storageMode?: CanvasFileStorageMode
  items: SerializableCanvasItem[]
  groups?: CanvasGroup[]
  groupBranches?: CanvasGroupBranch[]
  figmaBinding?: CanvasFigmaBinding | null
  // Legacy qapp state from older .mpcanvas exports. Default exports no longer include it.
  currentQAppKey?: string
  qAppCache?: Record<string, unknown>
  // v2: Embedded blob payloads keyed by item.id.
  blobs?: Record<string, EmbeddedBlob>
}

type RestoredCanvasFileSnapshot = CanvasSnapshot & {
  qAppKey?: string
}

// Base64 helpers.

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

function resolveCanvasAssetFileName(
  item: BlobPersistableCanvasItem | SerializableBlobPersistableCanvasItem
): string {
  const explicitName = item.fileName?.trim()
  if (explicitName) {
    return explicitName
  }

  if (item.src) {
    const fallback = `${item.type}-${item.id}`
    return getDownloadFileNameFromUrl(item.src, fallback)
  }

  const fallbackExtension =
    item.type === 'image'
      ? '.png'
      : item.type === 'video'
        ? '.mp4'
        : item.type === 'model3d'
          ? '.glb'
          : '.bin'
  return `${item.type}-${item.id}${fallbackExtension}`
}

type CollectedCanvasEmbeddedAssets = {
  assets: ResolvedCanvasBinaryAsset[]
  /** Keys of assets with a source that could not be read; the file is saved without them. */
  unreadableKeys: string[]
}

async function collectCanvasEmbeddedAssets(
  items: CanvasItem[],
  excludeKeys: ReadonlySet<string> = new Set(),
  storeKey?: string
): Promise<CollectedCanvasEmbeddedAssets> {
  const tasks: Array<{
    key: string
    hasSource: boolean
    asset: Promise<ResolvedCanvasBinaryAsset | null>
  }> = []

  for (const item of items) {
    if (!isBlobPersistableCanvasItem(item) || !item.src) {
      continue
    }

    const resolvedFileName = resolveCanvasAssetFileName(item)
    if (!excludeKeys.has(item.id)) {
      tasks.push({
        key: item.id,
        hasSource: !!item.src.trim(),
        asset: resolveCanvasBinaryAssetForItem(
          item,
          item.id,
          item.src,
          resolvedFileName,
          guessMimeType(resolvedFileName),
          storeKey,
          {
            allowIndexedDbFallback: true,
            indexedDbAssetKey:
              peekCanvasAssetKey(item, CANVAS_ASSET_SOURCE_SLOT, item.src) ?? undefined
          }
        )
      })
    }

    if (item.type === 'model3d' && item.textures) {
      for (const [textureName, textureUrl] of Object.entries(item.textures)) {
        const textureKey = getModelTextureKey(item.id, textureName)
        if (excludeKeys.has(textureKey)) {
          continue
        }

        tasks.push({
          key: textureKey,
          hasSource: typeof textureUrl === 'string' && !!textureUrl.trim(),
          asset: resolveCanvasBinaryAsset(
            textureKey,
            textureUrl,
            textureName,
            guessTextureMimeType(textureName),
            storeKey,
            {
              allowIndexedDbFallback: true,
              indexedDbAssetKey:
                peekCanvasAssetKey(item, getCanvasTextureAssetSlot(textureName), textureUrl) ??
                undefined
            }
          )
        })
      }
    }
  }

  const resolved = await Promise.all(tasks.map((task) => task.asset))
  const assets: ResolvedCanvasBinaryAsset[] = []
  const unreadableKeys: string[] = []
  resolved.forEach((asset, index) => {
    if (asset) assets.push(asset)
    else if (tasks[index].hasSource) unreadableKeys.push(tasks[index].key)
  })
  return { assets, unreadableKeys }
}

function buildCanvasAssetFileNameMap(items: CanvasItem[]): Map<string, string> {
  const assetFileNames = new Map<string, string>()

  for (const item of items) {
    if (!isBlobPersistableCanvasItem(item) || !item.src) {
      continue
    }

    assetFileNames.set(item.id, resolveCanvasAssetFileName(item))

    if (item.type === 'model3d' && item.textures) {
      for (const textureName of Object.keys(item.textures)) {
        assetFileNames.set(getModelTextureKey(item.id, textureName), textureName)
      }
    }
  }

  return assetFileNames
}

function getCanvasSavePathCacheKey(canvasId?: string): string | null {
  return canvasId ? `canvas.savePath.${canvasId}` : null
}

export function getCanvasSaveTargetPath(canvasId?: string): string | null {
  const cacheKey = getCanvasSavePathCacheKey(canvasId)
  if (!cacheKey) {
    return null
  }

  try {
    const cachedPath = localStorage.getItem(cacheKey)?.trim()
    return cachedPath || null
  } catch {
    return null
  }
}

export function rememberCanvasSaveTargetPath(
  canvasId: string | undefined,
  targetPath: string
): void {
  const cacheKey = getCanvasSavePathCacheKey(canvasId)
  if (!cacheKey) {
    return
  }

  try {
    localStorage.setItem(cacheKey, targetPath)
  } catch {
    // Ignore localStorage write failures.
  }
}

export function clearCanvasSaveTargetPath(canvasId?: string): void {
  const cacheKey = getCanvasSavePathCacheKey(canvasId)
  if (!cacheKey) {
    return
  }

  try {
    localStorage.removeItem(cacheKey)
  } catch {
    // Ignore localStorage write failures.
  }
}

async function writeCanvasExportToPath(targetPath: string, bytes: Uint8Array): Promise<void> {
  if (!window.api?.svcFs || !window.path) {
    throw new Error('Native canvas save is unavailable.')
  }

  const dirPath = window.path.dirname(targetPath)
  const outFilename = window.path.basename(targetPath)

  const receipt = await window.api.svcFs.saveImageToPath({
    image: bytes,
    outputPath: dirPath,
    filename: outFilename
  })
  if (receipt?.success !== true) {
    throw new Error('Native canvas save was not acknowledged.')
  }
}

async function buildCanvasFileData(
  items: CanvasItem[],
  groups: CanvasGroup[] = [],
  groupBranches: CanvasGroupBranch[] = [],
  figmaBinding: CanvasFigmaBinding | null = null,
  seededAssetEntries: readonly BlobWriteEntry[] = [],
  storeKey?: string
): Promise<{
  canvasFileData: CanvasFileData
  assetEntries: ResolvedCanvasBinaryAsset[]
  unreadableAssetKeys: string[]
}> {
  const serialized = serializeItems(items)
  const assetFileNames = buildCanvasAssetFileNameMap(items)
  const seededAssets = Array.from(
    new Map(
      seededAssetEntries.map((entry) => [
        entry.key,
        {
          ...entry,
          fileName: assetFileNames.get(entry.key) || entry.key
        } satisfies ResolvedCanvasBinaryAsset
      ])
    ).values()
  )
  const collected = await collectCanvasEmbeddedAssets(
    items,
    new Set(seededAssets.map((entry) => entry.key)),
    storeKey
  )
  const assetEntries = [...seededAssets, ...collected.assets]
  const blobs =
    assetEntries.length > 0
      ? Object.fromEntries(
          assetEntries.map((entry) => [
            entry.key,
            {
              base64: arrayBufferToBase64(entry.data),
              mimeType: entry.mimeType
            } satisfies EmbeddedBlob
          ])
        )
      : undefined

  return {
    canvasFileData: {
      magic: CANVAS_FILE_MAGIC,
      version: CANVAS_FILE_VERSION,
      createdAt: new Date().toISOString(),
      storageMode: 'embedded',
      items: serialized,
      groups,
      groupBranches,
      figmaBinding,
      blobs
    },
    assetEntries,
    unreadableAssetKeys: collected.unreadableKeys
  }
}

function resolveCanvasFileStorageMode(data: CanvasFileData): CanvasFileStorageMode {
  return data.storageMode === 'project' ? 'project' : 'embedded'
}

function resolveProjectCanvasAssetUrls(
  items: readonly SerializableCanvasItem[],
  canvasBaseDir: string | undefined,
  storageMode: CanvasFileStorageMode
): SerializableCanvasItem[] {
  if (!canvasBaseDir || storageMode !== 'project') {
    return [...items]
  }

  return items.map((item) => {
    if (!isBlobPersistableCanvasItem(item)) {
      return item
    }

    let nextItem: SerializableBlobPersistableCanvasItem = item
    if (item.src && isRelativeCanvasAssetReference(item.src)) {
      const fullPath = resolveProjectAssetFullPath(canvasBaseDir, item.src)
      // Encoded: a '#', space or '%' in the folder name must not change the requested path.
      const localMediaUrl = fullPath ? toLocalMediaUrl(fullPath) : null
      if (localMediaUrl) {
        nextItem = { ...nextItem, src: localMediaUrl }
      }
    }

    if (item.type === 'model3d' && item.textures) {
      const nextTextures = Object.fromEntries(
        Object.entries(item.textures).map(([textureName, textureSource]) => {
          if (!isRelativeCanvasAssetReference(textureSource)) {
            return [textureName, textureSource]
          }

          const fullPath = resolveProjectAssetFullPath(canvasBaseDir, textureSource)
          return [textureName, (fullPath && toLocalMediaUrl(fullPath)) || textureSource]
        })
      )
      nextItem = { ...nextItem, textures: nextTextures }
    }

    return nextItem as SerializableCanvasItem
  })
}

function hasRelativeProjectCanvasAssetRefs(items: readonly SerializableCanvasItem[]): boolean {
  return items.some((item) => {
    if (!isBlobPersistableCanvasItem(item)) {
      return false
    }

    if (item.src && isRelativeCanvasAssetReference(item.src)) {
      return true
    }

    return Boolean(
      item.type === 'model3d' &&
      item.textures &&
      Object.values(item.textures).some((textureSource) =>
        isRelativeCanvasAssetReference(textureSource)
      )
    )
  })
}

async function resolveIndexedDbProjectCanvasAssetUrls(
  storeKey: string,
  items: readonly SerializableCanvasItem[]
): Promise<SerializableCanvasItem[]> {
  if (!hasRelativeProjectCanvasAssetRefs(items)) {
    return [...items]
  }

  const location = await getProjectCanvasLocation(storeKey)
  return resolveProjectCanvasAssetUrls(items, location?.projectRootDir, 'project')
}

async function validateProjectCanvasAssetRefs(
  items: readonly SerializableCanvasItem[],
  canvasBaseDir: string | undefined,
  storageMode: CanvasFileStorageMode
): Promise<void> {
  if (
    !canvasBaseDir ||
    storageMode !== 'project' ||
    !window.api?.svcFs ||
    typeof window.api.svcFs.listFilesInFolder !== 'function'
  ) {
    return
  }

  const expectedAssetPaths = new Set<string>()
  for (const item of items) {
    if (!isBlobPersistableCanvasItem(item)) {
      continue
    }

    if (item.src && isRelativeCanvasAssetReference(item.src)) {
      const fullPath = resolveProjectAssetFullPath(canvasBaseDir, item.src)
      if (fullPath) {
        expectedAssetPaths.add(normalizeComparablePath(fullPath))
      }
    }

    if (item.type === 'model3d' && item.textures) {
      for (const textureSource of Object.values(item.textures)) {
        if (!isRelativeCanvasAssetReference(textureSource)) {
          continue
        }

        const fullPath = resolveProjectAssetFullPath(canvasBaseDir, textureSource)
        if (fullPath) {
          expectedAssetPaths.add(normalizeComparablePath(fullPath))
        }
      }
    }
  }

  if (expectedAssetPaths.size === 0) {
    return
  }

  const { files } = await window.api.svcFs.listFilesInFolder({
    folderPath: canvasBaseDir,
    recursive: true
  })
  const existingFiles = new Set(files.map((file) => normalizeComparablePath(file.fullPath)))

  for (const expectedPath of expectedAssetPaths) {
    if (!existingFiles.has(expectedPath)) {
      console.error('[Canvas Storage] Project asset missing:', expectedPath)
    }
  }
}

const canvasImportAssetPersistenceError = (): Error =>
  new Error('Unable to persist MagicPot canvas import assets without overwriting existing data')

function closeCanvasImportAssetDatabase(db: IDBDatabase): void {
  try {
    db.close()
  } catch {
    // Closing must not replace a settled write outcome or inspect native diagnostics.
  }
}

// Explicit append only. Ordinary openDB intentionally retains its separate legacy error policy.
function openCanvasImportAssetDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch {
      reject(canvasImportAssetPersistenceError())
      return
    }
    let upgradeFailed = false
    request.onupgradeneeded = () => {
      if (upgradeFailed) return
      try {
        const db = request.result
        if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME)
        if (!db.objectStoreNames.contains(BLOB_STORE_NAME)) db.createObjectStore(BLOB_STORE_NAME)
      } catch {
        upgradeFailed = true
        try {
          request.transaction?.abort()
        } catch {
          // Abort invocation is not the terminal open outcome; keep waiting for error/success.
        }
      }
    }
    request.onerror = () => reject(canvasImportAssetPersistenceError())
    request.onsuccess = () => {
      const db = request.result
      if (upgradeFailed) {
        closeCanvasImportAssetDatabase(db)
        reject(canvasImportAssetPersistenceError())
      } else {
        resolve(db)
      }
    }
  })
}

async function persistNewCanvasFileEmbeddedAssets(
  blobs: Record<string, EmbeddedBlob> | undefined,
  storeKey: string,
  isCurrent?: () => boolean
): Promise<void> {
  if (isCurrent?.() === false || !blobs || Object.keys(blobs).length === 0) return
  let db: IDBDatabase | undefined
  try {
    // Finish all decoding before acquiring a write transaction, including unused embedded keys.
    const entries = Object.entries(blobs).map(([key, embedded]) => ({
      key,
      data: base64ToArrayBuffer(embedded.base64),
      mimeType: embedded.mimeType
    }))
    db = await openCanvasImportAssetDatabase()
    if (isCurrent?.() === false) return
    const database = db
    await new Promise<void>((resolve, reject) => {
      let tx: IDBTransaction
      try {
        tx = database.transaction(BLOB_STORE_NAME, 'readwrite')
      } catch {
        reject(canvasImportAssetPersistenceError())
        return
      }
      let failed = false
      let abortRequested = false
      const fail = (): void => {
        failed = true
        if (abortRequested) return
        abortRequested = true
        try {
          tx.abort()
        } catch {
          // Keep ownership until a real terminal event even when abort throws.
        }
      }
      tx.oncomplete = () => {
        if (failed) reject(canvasImportAssetPersistenceError())
        else resolve()
      }
      tx.onabort = () => reject(canvasImportAssetPersistenceError())
      tx.onerror = fail
      try {
        const store = tx.objectStore(BLOB_STORE_NAME)
        for (const entry of entries) {
          const request = store.add(
            { data: entry.data, mimeType: entry.mimeType },
            getScopedCanvasBlobKey(storeKey, entry.key)
          )
          request.onerror = fail
        }
      } catch {
        // Stop synchronous queueing. Request errors may arrive after other adds were queued.
        fail()
      }
    })
  } catch {
    // Never normalize, log, inspect or retain native failures, keys or payloads.
    throw canvasImportAssetPersistenceError()
  } finally {
    if (db) closeCanvasImportAssetDatabase(db)
  }
}

async function persistCanvasFileEmbeddedAssets(
  blobs: Record<string, EmbeddedBlob> | undefined,
  storeKey: string = KEY
): Promise<void> {
  if (!blobs || Object.keys(blobs).length === 0) {
    return
  }

  try {
    const db = await openDB()
    const entries = Object.entries(blobs).map(([key, embedded]) => ({
      key,
      data: base64ToArrayBuffer(embedded.base64),
      mimeType: embedded.mimeType
    }))
    await saveBlobEntries(db, storeKey, entries)
    db.close()
    console.log(`[Canvas Import] Persisted ${entries.length} embedded assets to IndexedDB`)
  } catch (error) {
    console.warn('[Canvas Import] Failed to persist embedded assets', error)
  }
}

const emptyCanvasFileSnapshot = (): RestoredCanvasFileSnapshot => ({
  items: [],
  groups: [],
  groupBranches: [],
  figmaBinding: null
})

async function restoreCanvasFileData(
  data: CanvasFileData,
  options: CanvasFileRestoreOptions = {}
): Promise<RestoredCanvasFileSnapshot> {
  if (data.magic !== CANVAS_FILE_MAGIC) {
    throw new Error('Invalid MagicPot canvas file')
  }

  const {
    restoreQAppState = true,
    persistEmbeddedAssetsToIndexedDb = true,
    requireNewEmbeddedAssets = false,
    canvasBaseDir,
    storeKey = KEY,
    isCurrent
  } = options
  const storageMode = resolveCanvasFileStorageMode(data)

  if (restoreQAppState) {
    if (data.qAppCache) {
      restoreGlobalQAppCache(data.qAppCache)
    }
    if (data.currentQAppKey) {
      localStorage.setItem('qapp.currentQAppKey', data.currentQAppKey)
      window.dispatchEvent(
        new CustomEvent('qapp:switch', {
          detail: { qAppKey: data.currentQAppKey }
        })
      )
    }
  }

  const restoredBlobUrls = new Map<string, string>()

  try {
    if (isCurrent?.() === false) return emptyCanvasFileSnapshot()
    for (const [blobKey, embedded] of Object.entries(data.blobs || {})) {
      const buffer = base64ToArrayBuffer(embedded.base64)
      const blob = new Blob([buffer], { type: embedded.mimeType })
      restoredBlobUrls.set(blobKey, URL.createObjectURL(blob))
    }

    if (isCurrent?.() === false) {
      for (const url of restoredBlobUrls.values()) URL.revokeObjectURL(url)
      return emptyCanvasFileSnapshot()
    }
    if (persistEmbeddedAssetsToIndexedDb) {
      if (requireNewEmbeddedAssets)
        await persistNewCanvasFileEmbeddedAssets(data.blobs, storeKey, isCurrent)
      else await persistCanvasFileEmbeddedAssets(data.blobs, storeKey)
    }
    if (isCurrent?.() === false) {
      for (const url of restoredBlobUrls.values()) URL.revokeObjectURL(url)
      return emptyCanvasFileSnapshot()
    }

    if (storageMode === 'project' && !canvasBaseDir) {
      console.error('[Canvas Import] Project canvas file is missing its base directory context.')
    }

    await validateProjectCanvasAssetRefs(data.items, canvasBaseDir, storageMode)
    if (isCurrent?.() === false) {
      for (const url of restoredBlobUrls.values()) URL.revokeObjectURL(url)
      return emptyCanvasFileSnapshot()
    }
    const resolvedItems = resolveProjectCanvasAssetUrls(data.items, canvasBaseDir, storageMode)
    const restoredItems = restorePersistedCanvasItems(resolvedItems, restoredBlobUrls)
    const blobCount = data.blobs ? Object.keys(data.blobs).length : 0
    console.log(
      `[Canvas Import] Version ${data.version}, mode ${storageMode}, created at ${data.createdAt}, restored ${data.items.length} items` +
        (blobCount > 0 ? ` (${blobCount} embedded assets)` : '')
    )

    return {
      items: restoredItems as CanvasItem[],
      groups: data.groups || [],
      groupBranches: data.groupBranches || [],
      qAppKey: restoreQAppState ? data.currentQAppKey : undefined,
      figmaBinding: data.figmaBinding || null
    }
  } catch (error) {
    for (const url of restoredBlobUrls.values()) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // Preserve the restore failure while still attempting to revoke every created URL.
      }
    }
    throw error
  }
}

// Native acknowledgement is not a durability/readback certificate; a browser click is only a request.
// omittedAssetCount (only present when above 0) counts assets that could not be read and are
// missing from the written file. A 'too-large' download is a board over the native save limit:
// Electron asks where to save it.
export type CanvasFileSaveOutcome =
  | Readonly<{ status: 'native-written'; omittedAssetCount?: number }>
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{
      status: 'download-requested'
      reason?: 'too-large'
      omittedAssetCount?: number
    }>

/**
 * Why an .mpcanvas save failed: 'too-large' when the board cannot even be encoded as one
 * file, 'write-failed' when the file chosen in the Save dialog could not be written.
 */
export type CanvasFileSaveErrorReason = 'too-large' | 'write-failed'

export class CanvasFileSaveError extends Error {
  readonly reason: CanvasFileSaveErrorReason

  constructor(reason: CanvasFileSaveErrorReason, options?: { cause?: unknown }) {
    super(
      reason === 'too-large'
        ? '[Canvas Export] The canvas is too large to save as one file.'
        : '[Canvas Export] The canvas file could not be written.',
      options
    )
    this.name = 'CanvasFileSaveError'
    this.reason = reason
  }
}

function stringifyCanvasFileData(canvasFileData: CanvasFileData): string {
  try {
    return JSON.stringify(canvasFileData)
  } catch (error) {
    // The engine's string length limit: no single file can hold this board.
    if (error instanceof RangeError) throw new CanvasFileSaveError('too-large', { cause: error })
    throw error
  }
}

/**
 * The UTF-8 bytes of json, or null when they would exceed the native save limit or
 * cannot be allocated: such a board is downloaded instead ('too-large').
 */
function encodeCanvasFileForNativeSave(json: string): Uint8Array | null {
  // UTF-8 never takes fewer bytes than UTF-16 code units: a longer string is over the limit.
  if (json.length > MAX_FULL_FILE_BYTES) return null
  let bytes: Uint8Array
  try {
    bytes = new TextEncoder().encode(json)
  } catch (error) {
    // The buffer could not be allocated: no native save can take this board.
    if (error instanceof RangeError) return null
    throw error
  }
  return bytes.byteLength > MAX_FULL_FILE_BYTES ? null : bytes
}

/**
 * Export canvas items to an .mpcanvas file.
 * v6 embeds all canvas binary assets so exports stay restorable on a fresh device.
 * onRememberedPathFailed runs when the remembered file could not be written, before the
 * Save dialog reopens (never when there is no Save dialog and the board is downloaded).
 * A failed write to the file chosen in that dialog rejects with a CanvasFileSaveError;
 * only a missing native file API falls back to a download.
 */
export async function exportCanvasFile(
  items: CanvasItem[],
  fileName?: string,
  canvasId?: string,
  forceSaveAs: boolean = false,
  groups: CanvasGroup[] = [],
  figmaBinding: CanvasFigmaBinding | null = null,
  groupBranches: CanvasGroupBranch[] = [],
  updateCurrentDocumentPath: boolean = true,
  onSaveDialogOpened?: () => void,
  onRememberedPathFailed?: (targetPath: string, error: unknown) => void
): Promise<CanvasFileSaveOutcome> {
  const name =
    fileName ||
    `canvas_${new Date().toLocaleDateString('zh-CN').replace(/\//g, '-')}${CANVAS_FILE_EXT}`

  const { canvasFileData, unreadableAssetKeys } = await buildCanvasFileData(
    items,
    groups,
    groupBranches,
    figmaBinding,
    [],
    canvasId
  )
  if (unreadableAssetKeys.length > 0) {
    console.warn(
      `[Canvas Export] Saving without ${unreadableAssetKeys.length} unreadable asset(s)`,
      unreadableAssetKeys
    )
  }
  const omitted =
    unreadableAssetKeys.length > 0 ? { omittedAssetCount: unreadableAssetKeys.length } : {}
  const json = stringifyCanvasFileData(canvasFileData)
  const blobCount = Object.keys(canvasFileData.blobs || {}).length
  const hasNativeFileApi = !!(window.api?.svcFs && window.path)
  // Over the native IPC limit the write is bound to fail: only a download can save this board.
  const nativeBytes = hasNativeFileApi ? encodeCanvasFileForNativeSave(json) : null
  const tooLargeForNativeSave = hasNativeFileApi && !nativeBytes
  const cachedTargetPath = tooLargeForNativeSave ? null : getCanvasSaveTargetPath(canvasId)
  // The same test as the native save flow below: without a Save dialog the board is downloaded.
  const canOpenSaveDialog = !!(nativeBytes && window.api?.svcDialog && window.path)

  if (!forceSaveAs && cachedTargetPath && nativeBytes) {
    try {
      await writeCanvasExportToPath(cachedTargetPath, nativeBytes)
      console.log(
        `[Canvas Export] Saved ${items.length} items to ${cachedTargetPath}` +
          (blobCount > 0 ? ` (${blobCount} embedded assets)` : '')
      )
      return { status: 'native-written', ...omitted }
    } catch (err) {
      clearCanvasSaveTargetPath(canvasId)
      console.error('[Canvas Export] Cached save target failed, reopening Save As flow', err)
      // Its message promises the Save dialog: only when that dialog opens next.
      if (canOpenSaveDialog) onRememberedPathFailed?.(cachedTargetPath, err)
    }
  }

  // Try the native Electron save flow first.
  if (nativeBytes && window.api?.svcDialog && window.path) {
    let targetPath: string | null = null

    if (!targetPath) {
      const projectCanvasLocation = canvasId ? await getProjectCanvasLocation(canvasId) : null
      const saveDialogPromise = window.api.svcDialog.showSaveDialog({
        title: forceSaveAs ? 'Save Canvas As' : 'Save Canvas',
        defaultPath: cachedTargetPath || projectCanvasLocation?.canvasFullPath || name,
        filters: [{ name: 'MPCANVAS File', extensions: ['mpcanvas'] }]
      })
      onSaveDialogOpened?.()
      const res = await saveDialogPromise
      if (res.canceled || !res.filePath) {
        return { status: 'cancelled' }
      }
      targetPath = res.filePath
      // Preserve the existing pre-write target selection; the cache does not certify persistence.
      if (updateCurrentDocumentPath) {
        rememberCanvasSaveTargetPath(canvasId, targetPath)
      }
    }

    try {
      await writeCanvasExportToPath(targetPath, nativeBytes)
    } catch (err) {
      // A download would only open a second Save dialog for the same failure.
      console.error('[Canvas Export] Native save failed', err)
      throw new CanvasFileSaveError('write-failed', { cause: err })
    }
    console.log(
      `[Canvas Export] Saved ${items.length} items to ${targetPath}` +
        (blobCount > 0 ? ` (${blobCount} embedded assets)` : '')
    )
    // saveImageToPath handles arbitrary binary payloads, so no extra extension fixup is needed.
    return { status: 'native-written', ...omitted }
  }

  // A browser download when native save is unavailable, or when the board is too large for it.
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)

  console.log(
    `[Canvas Export] Exported ${items.length} items to ${name}` +
      (blobCount > 0 ? ` (${blobCount} embedded assets)` : '')
  )
  return tooLargeForNativeSave
    ? { status: 'download-requested', reason: 'too-large', ...omitted }
    : { status: 'download-requested', ...omitted }
}

/**
 * Import canvas items from an .mpcanvas file.
 * v2 restores embedded blob payloads back into object URLs.
 * Default imports restore canvas data only; legacy qapp state is ignored.
 * Placement metadata is preserved exactly as exported.
 */
export async function exportCanvasFileAsStandalone(
  items: CanvasItem[],
  fileName?: string,
  canvasId?: string,
  groups: CanvasGroup[] = [],
  figmaBinding: CanvasFigmaBinding | null = null,
  groupBranches: CanvasGroupBranch[] = []
): Promise<CanvasFileSaveOutcome> {
  return await exportCanvasFile(
    items,
    fileName,
    canvasId,
    true,
    groups,
    figmaBinding,
    groupBranches,
    false
  )
}

export async function importCanvasFile(
  file: File,
  targetStoreKey: string = KEY,
  isCurrent?: () => boolean
): Promise<{
  items: CanvasItem[]
  groups: CanvasGroup[]
  groupBranches: CanvasGroupBranch[]
  qAppKey?: string
  figmaBinding: CanvasFigmaBinding | null
}> {
  assertCanvasImportFileSize(file.size)
  const text = await file.text()
  if (isCurrent?.() === false) return emptyCanvasFileSnapshot()
  const data = parseCanvasImportText(text) as CanvasFileData
  const canvasFilePath = getElectronCanvasFilePath(file)
  const canvasBaseDir =
    canvasFilePath && window.path && typeof window.path.dirname === 'function'
      ? window.path.dirname(canvasFilePath)
      : undefined
  return await restoreCanvasFileData(data, {
    restoreQAppState: false,
    persistEmbeddedAssetsToIndexedDb: true,
    requireNewEmbeddedAssets: true,
    storeKey: targetStoreKey,
    canvasBaseDir,
    isCurrent
  })
}

/**
 * Detect whether a file is an .mpcanvas export.
 */
export function isCanvasFile(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(CANVAS_FILE_EXT)
}
