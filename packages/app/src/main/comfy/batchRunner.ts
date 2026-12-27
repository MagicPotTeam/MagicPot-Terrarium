import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  ComfyBatchItemTiming,
  ComfyBatchProfile,
  ComfyBatchRunningItem,
  ComfyBatchStatus,
  StartComfyBatchReq
} from '@shared/api/svcComfyBatch'
import type { ComfyHistory, FileItem, ObjectInfoMap, Workflow } from '@shared/comfy/types'
import {
  COMFY_BATCH_OBJECT_INFO_TIMEOUT_MS,
  ComfyBatchHttpClient,
  ComfyBatchHttpError
} from './batchHttp'
import {
  ModelKeyComfyUnreachableError,
  ModelKeyConsentError,
  ModelKeyNotProtectedError,
  ModelKeyNotSentError,
  modelKeyGuard
} from './llmKeyGuard'
import { maskForRecord } from './recordKeyExit'
import type { KeySendAllowance } from './llmKeyConsent'
import { mayHoldKey } from './llmKeyOutput'
import {
  addBatchPngMetadata,
  inspectBatchPng,
  inspectPng,
  isPngSignature,
  isValidPng,
  readBatchPngMetadata
} from './batchPng'
import type { BatchPngInspection, ComfyBatchOutputMetadata } from './batchPng'
import { downloadCompletedBatchPng } from './batchOutput'

export {
  addBatchPngMetadata,
  inspectBatchPng,
  inspectPng,
  isPngSignature,
  isValidPng,
  readBatchPngMetadata
} from './batchPng'
export type {
  BatchPngInspection,
  ComfyBatchOutputMetadata,
  PngInspection,
  PngValidationFailure
} from './batchPng'

export const COMFY_BATCH_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff'
])
const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MANIFEST_VERSION = 3
export const COMFY_BATCH_HISTORY_POLL_MS = 200
const HISTORY_TIMEOUT_MS = 24 * 60 * 60 * 1000
const SUPERVISOR_WAIT_MS = 100
const PROFILE_REFRESH_INTERVAL_MS = 5_000
const PROFILE_RETRY_INTERVAL_MS = 250
// Hashing is the most expensive part of source discovery on large folders.
// Keep a bounded pool so a sync/network drive is used concurrently without
// creating an unbounded read burst.
const SCAN_READ_CONCURRENCY = 4
// A few completions are needed before wall-clock throughput is more reliable
// than the configured slot count. During warm-up, keep using the capacity
// estimate so the ETA does not jump around based on one unusually fast/slow item.
const MIN_ETA_THROUGHPUT_SAMPLES = 3
// Admit up to twice the configured execution slots for each instance. ComfyUI
// can take a noticeable amount of time to accept the next prompt; the doubled
// admission window keeps a GPU busy while the client waits at the HTTP/WebSocket
// boundary.
const COMFY_BATCH_EXECUTION_MULTIPLIER = 2
// Keep one additional item in the local read/upload preparation stage. This
// lets a slow source drive or remote upload stay ahead of the GPU without
// allowing an unbounded number of prepared buffers to accumulate.
const COMFY_BATCH_PREPARATION_HEADROOM = 1
// Transport and availability failures stay in the durable input queue and retry
// until they succeed or the user cancels the batch. The delay is capped so a
// broken instance does not create a hot loop while still recovering automatically
// when it returns. Permanent item failures are recorded and let the batch move on.
const COMFY_BATCH_RETRY_BASE_DELAY_MS = 50
const COMFY_BATCH_RETRY_MAX_DELAY_MS = 1_000
const COMFY_BATCH_EXECUTION_RETRY_LIMIT = 3
// Retry the /view download for a completed prompt without submitting the
// workflow again. Local ComfyUI may finish writing the output immediately
// before it serves the first response.
// Embedded ComfyUI can take well over a minute to load custom nodes and expose
// /object_info. Keep the batch pending during that startup window instead of
// converting every source image into a permanent failure.
export const NO_RUNTIME_RETRY_WINDOW_MS = 120_000
const COMFY_BATCH_RUN_KEY_PATTERN = /^\d{14}(?:-\d+)?$/

export type BatchSourceFile = {
  absolutePath: string
  relativePath: string
  size: number
  mtimeMs: number
  sha256: string
}

export type ComfyBatchScanProgress = {
  discovered: number
  hashed: number
}

export type ComfyBatchScanOptions = {
  onProgress?: (progress: ComfyBatchScanProgress) => void
}

type ManifestItemStatus = 'success' | 'failed'
export type ComfyBatchManifestItem = {
  relativePath: string
  size: number
  mtimeMs: number
  sha256: string
  planFingerprint: string
  status: ManifestItemStatus
  outputRelativePath: string
  error?: string
  updatedAt: number
}

export type ComfyBatchManifest = {
  version: 2 | 3
  sourceDir: string
  outputDir: string
  planFingerprint: string
  updatedAt: number
  items: Record<string, ComfyBatchManifestItem>
  /** The input directory is the durable queue; this flag records its state. */
  staging?: 'copying' | 'ready'
  total?: number
  completed?: number
  skipped?: number
}

type InstanceRuntime = {
  profile: ComfyBatchProfile
  client: ComfyBatchHttpClient
  inflight: number
  preparing: number
  compatible: boolean
  available: boolean
}

type PendingBatchItem = {
  source: BatchSourceFile
  outputPath: string
  outputRelativePath: string
  staged: boolean
}

export type ComfyBatchUploadedInput = {
  profile: ComfyBatchProfile
  file: FileItem
}

type LegacyComfyBatchInputSnapshot = {
  sourceDir: string
  relativePaths: string[]
}

export class ComfyExecutionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ComfyExecutionError'
  }
}

export function isValidComfyBatchRunKey(value: unknown): value is string {
  return typeof value === 'string' && COMFY_BATCH_RUN_KEY_PATTERN.test(value)
}

function batchArtifactSuffix(runKey?: string): string {
  if (runKey === undefined) return ''
  if (!isValidComfyBatchRunKey(runKey)) {
    throw new Error(`Invalid ComfyUI batch run key: ${runKey}`)
  }
  return `.${runKey}`
}

export function getComfyBatchOutputDir(sourceDir: string, runKey?: string): string {
  const resolved = path.resolve(sourceDir)
  const parsed = path.parse(resolved)
  if (resolved === parsed.root)
    throw new Error('A filesystem root cannot be used as a batch source')
  return `${resolved}.output${batchArtifactSuffix(runKey)}`
}

export function getComfyBatchInputDir(sourceDir: string, runKey?: string): string {
  const resolved = path.resolve(sourceDir)
  const parsed = path.parse(resolved)
  if (resolved === parsed.root)
    throw new Error('A filesystem root cannot be used as a batch source')
  return `${resolved}.input${batchArtifactSuffix(runKey)}`
}

export function getComfyBatchManifestPath(sourceDir: string, runKey?: string): string {
  return path.join(getComfyBatchOutputDir(sourceDir, runKey), '.magicpot-batch', 'manifest.json')
}

export function getComfyBatchOutputRelativePath(relativeSourcePath: string): string {
  const normalized = path.normalize(relativeSourcePath)
  if (
    path.isAbsolute(normalized) ||
    normalized === '..' ||
    normalized.startsWith(`..${path.sep}`)
  ) {
    throw new Error(`Unsafe relative source path: ${relativeSourcePath}`)
  }
  const parsed = path.parse(normalized)
  return path.join(parsed.dir, `${parsed.name}.png`)
}

async function hasDirectory(filename: string): Promise<boolean> {
  try {
    return (await fs.stat(filename)).isDirectory()
  } catch {
    return false
  }
}

async function ensureComfyBatchInputDirectory(inputDir: string): Promise<boolean> {
  if (await hasDirectory(inputDir)) return false
  try {
    await fs.stat(inputDir)
    throw new Error(`Batch input path exists but is not a directory: ${inputDir}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  try {
    await fs.mkdir(inputDir)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (!(await hasDirectory(inputDir))) {
      throw new Error(`Batch input path exists but is not a directory: ${inputDir}`)
    }
    return false
  }
}

type PreparedBatchSource = {
  bytes: Uint8Array
  sha256: string
}

function resolveBatchInputPath(inputDir: string, relativePath: string): string {
  const resolvedInputDir = path.resolve(inputDir)
  const candidate = path.resolve(resolvedInputDir, relativePath)
  const relation = path.relative(resolvedInputDir, candidate)
  if (!relation || relation.startsWith('..') || path.isAbsolute(relation)) {
    throw new Error(`Unsafe relative input path: ${relativePath}`)
  }
  return candidate
}

async function copyComfyBatchInputFile(source: BatchSourceFile, inputDir: string): Promise<void> {
  const destination = resolveBatchInputPath(inputDir, source.relativePath)
  await fs.mkdir(path.dirname(destination), { recursive: true })
  const temporaryPath = `${destination}.${randomUUID()}.tmp`
  try {
    await fs.copyFile(source.absolutePath, temporaryPath)
    await fs.rename(temporaryPath, destination)
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

async function discoverComfyBatchImagePaths(
  sourceDir: string,
  options: ComfyBatchScanOptions = {}
): Promise<BatchSourceFile[]> {
  const root = path.resolve(sourceDir)
  const rootStats = await fs.stat(root)
  if (!rootStats.isDirectory()) throw new Error('Batch source must be a directory')

  const result: BatchSourceFile[] = []
  const visit = async (directory: string): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolutePath)
        continue
      }
      if (
        !entry.isFile() ||
        !COMFY_BATCH_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        continue
      }
      result.push({
        absolutePath,
        relativePath: path.relative(root, absolutePath),
        // Discovery intentionally does not open the image. Workers fill in
        // metadata and the content hash immediately before upload.
        size: -1,
        mtimeMs: -1,
        sha256: ''
      })
      options.onProgress?.({ discovered: result.length, hashed: 0 })
    }
  }
  await visit(root)
  return result
}

async function readLegacyComfyBatchInputSnapshot(
  inputDir: string,
  sourceDir: string
): Promise<LegacyComfyBatchInputSnapshot | null> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(path.join(inputDir, '.magicpot-batch-input.json'), 'utf8')
    ) as {
      version?: unknown
      sourceDir?: unknown
      relativePaths?: unknown
    }
    if (parsed.version !== 1 || typeof parsed.sourceDir !== 'string') return null
    if (path.resolve(parsed.sourceDir) !== path.resolve(sourceDir)) {
      throw new Error(`Batch input belongs to a different source folder: ${inputDir}`)
    }
    if (!Array.isArray(parsed.relativePaths)) return null
    const relativePaths = parsed.relativePaths.filter((relativePath): relativePath is string => {
      if (typeof relativePath !== 'string') return false
      try {
        getComfyBatchOutputRelativePath(relativePath)
        return true
      } catch {
        return false
      }
    })
    return { sourceDir: path.resolve(parsed.sourceDir), relativePaths: [...new Set(relativePaths)] }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Batch input belongs')) throw error
    return null
  }
}

/** Materialize the source snapshot as the durable filesystem queue. */
async function stageComfyBatchInputs(
  sources: BatchSourceFile[],
  inputDir: string,
  onProgress?: (staged: number, total: number) => void
): Promise<BatchSourceFile[]> {
  const stagedSources = await discoverComfyBatchImagePaths(inputDir)
  const currentPaths = new Set(sources.map((source) => source.relativePath))
  for (const staged of stagedSources) {
    if (currentPaths.has(staged.relativePath)) continue
    await fs.rm(resolveBatchInputPath(inputDir, staged.relativePath), { force: true })
  }
  const stagedPaths = new Set(stagedSources.map((source) => source.relativePath))
  let nextIndex = 0
  let stagedCount = stagedPaths.size
  const copyNext = async (): Promise<void> => {
    while (nextIndex < sources.length) {
      const source = sources[nextIndex]
      nextIndex += 1
      if (stagedPaths.has(source.relativePath)) continue
      await copyComfyBatchInputFile(source, inputDir)
      stagedPaths.add(source.relativePath)
      stagedCount += 1
      onProgress?.(stagedCount, sources.length)
    }
  }
  const workerCount = Math.min(4, Math.max(1, sources.length))
  await Promise.all(Array.from({ length: workerCount }, () => copyNext()))
  return discoverComfyBatchImagePaths(inputDir)
}

function normalizeCollisionKey(value: string): string {
  const normalized = path.normalize(value).replaceAll('\\', '/')
  return process.platform === 'linux' ? normalized : normalized.toLocaleLowerCase()
}

export function assertNoComfyBatchOutputCollisions(sources: BatchSourceFile[]): void {
  const sourceByOutput = new Map<string, string>()
  for (const source of sources) {
    const outputRelativePath = getComfyBatchOutputRelativePath(source.relativePath)
    const key = normalizeCollisionKey(outputRelativePath)
    const existing = sourceByOutput.get(key)
    if (existing) {
      throw new Error(
        `Output filename collision: ${existing} and ${source.relativePath} both map to ${outputRelativePath}`
      )
    }
    sourceByOutput.set(key, source.relativePath)
  }
}

export async function scanComfyBatchImages(
  sourceDir: string,
  options: ComfyBatchScanOptions = {}
): Promise<BatchSourceFile[]> {
  const root = path.resolve(sourceDir)
  const rootStats = await fs.stat(root)
  if (!rootStats.isDirectory()) throw new Error('Batch source must be a directory')

  const candidates: Array<{ absolutePath: string; relativePath: string }> = []
  const visit = async (directory: string): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolutePath)
        continue
      }
      if (
        !entry.isFile() ||
        !COMFY_BATCH_IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())
      ) {
        continue
      }
      candidates.push({ absolutePath, relativePath: path.relative(root, absolutePath) })
      options.onProgress?.({ discovered: candidates.length, hashed: 0 })
    }
  }
  await visit(root)

  const result = new Array<BatchSourceFile>(candidates.length)
  let nextIndex = 0
  let hashed = 0
  const readNext = async (): Promise<void> => {
    while (nextIndex < candidates.length) {
      const index = nextIndex
      nextIndex += 1
      const candidate = candidates[index]
      result[index] = await readComfyBatchSourceFile(candidate.absolutePath, candidate.relativePath)
      hashed += 1
      options.onProgress?.({ discovered: candidates.length, hashed })
    }
  }
  const workerCount = Math.min(SCAN_READ_CONCURRENCY, candidates.length)
  await Promise.all(Array.from({ length: workerCount }, () => readNext()))
  return result
}

async function readComfyBatchSourceFile(
  absolutePath: string,
  relativePath: string
): Promise<BatchSourceFile> {
  const before = await fs.stat(absolutePath)
  const bytes = await fs.readFile(absolutePath)
  const after = await fs.stat(absolutePath)
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error(`Batch source changed while scanning: ${absolutePath}`)
  }
  return {
    absolutePath,
    relativePath,
    size: after.size,
    mtimeMs: after.mtimeMs,
    sha256: createHash('sha256').update(bytes).digest('hex')
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export function buildComfyBatchPlanFingerprint(input: {
  qAppKey: string
  workflow: Workflow
  imageInputSlot: string
  outputNodeIds: string[]
}): string {
  return createHash('sha256').update(stableJson(input)).digest('hex')
}

async function readBatchPngInspection(filename: string): Promise<BatchPngInspection> {
  try {
    return inspectBatchPng(new Uint8Array(await fs.readFile(filename)))
  } catch {
    return { valid: false, byteLength: 0, failure: 'truncated', metadata: null }
  }
}

async function findGeneratedBatchOutputs(
  outputDir: string,
  expectedOutputPaths = new Set<string>()
): Promise<string[]> {
  const result: string[] = []
  const visit = async (directory: string, relativeDirectory = ''): Promise<void> => {
    let entries
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.magicpot-batch') continue
      const absolutePath = path.join(directory, entry.name)
      const relativePath = path.join(relativeDirectory, entry.name)
      if (entry.isDirectory()) {
        await visit(absolutePath, relativePath)
        continue
      }
      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.png') continue
      // Expected files are inspected once below. Avoid reading each one here
      // and then reading it again while deciding whether it can be skipped.
      if (expectedOutputPaths.has(relativePath)) continue
      try {
        const metadata = readBatchPngMetadata(new Uint8Array(await fs.readFile(absolutePath)))
        if (metadata) result.push(relativePath)
      } catch {
        // Ignore files that are not complete batch outputs.
      }
    }
  }
  await visit(outputDir)
  return result
}

export async function hasValidPngFile(filename: string): Promise<boolean> {
  try {
    return isValidPng(new Uint8Array(await fs.readFile(filename)))
  } catch {
    return false
  }
}

function isSafeOutputRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || path.isAbsolute(value)) return false
  const normalized = path.normalize(value)
  return (
    normalized !== '..' &&
    !normalized.startsWith(`..${path.sep}`) &&
    path.extname(normalized).toLowerCase() === '.png'
  )
}

function resolveManifestOutputPath(outputDir: string, relativePath: unknown): string | null {
  if (!isSafeOutputRelativePath(relativePath)) return null
  const resolvedOutputDir = path.resolve(outputDir)
  const candidate = path.resolve(resolvedOutputDir, relativePath)
  const relation = path.relative(resolvedOutputDir, candidate)
  return relation && !relation.startsWith('..') && !path.isAbsolute(relation) ? candidate : null
}

async function readManifest(
  sourceDir: string,
  runKey?: string
): Promise<ComfyBatchManifest | null> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(getComfyBatchManifestPath(sourceDir, runKey), 'utf8')
    )
    if (
      ![2, MANIFEST_VERSION].includes(parsed?.version) ||
      !parsed.items ||
      typeof parsed.items !== 'object' ||
      Array.isArray(parsed.items)
    ) {
      return null
    }
    return parsed as ComfyBatchManifest
  } catch {
    return null
  }
}

async function fsyncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    handle = await fs.open(directory, 'r')
    await handle.sync()
  } catch (error) {
    if (process.platform !== 'win32') throw error
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

async function replaceFile(tempPath: string, filename: string): Promise<void> {
  const attempts = process.platform === 'win32' ? 4 : 1
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await fs.rename(tempPath, filename)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const retryable = ['EACCES', 'EBUSY', 'EEXIST', 'EPERM'].includes(code || '')
      if (!retryable) throw error
      if (process.platform === 'win32' && attempt === attempts) {
        await fs.rm(filename, { force: true })
        await fs.rename(tempPath, filename)
        return
      }
      if (attempt === attempts) throw error
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt))
    }
  }
}

async function atomicWriteFile(filename: string, bytes: Uint8Array | string): Promise<void> {
  const directory = path.dirname(filename)
  await fs.mkdir(directory, { recursive: true })
  const tempPath = path.join(directory, `.${path.basename(filename)}.${randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined
  try {
    handle = await fs.open(tempPath, 'wx')
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    await replaceFile(tempPath, filename)
    await fsyncDirectory(directory)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function atomicCommitPng(
  filename: string,
  bytes: Uint8Array,
  metadata?: ComfyBatchOutputMetadata
): Promise<void> {
  const committedBytes = metadata ? addBatchPngMetadata(bytes, metadata) : bytes
  if (!isValidPng(committedBytes)) throw new Error('ComfyUI output is not a valid PNG')
  await atomicWriteFile(filename, committedBytes)
}

async function writeManifest(manifest: ComfyBatchManifest): Promise<void> {
  manifest.version = MANIFEST_VERSION
  manifest.updatedAt = Date.now()
  await atomicWriteFile(
    path.join(manifest.outputDir, '.magicpot-batch', 'manifest.json'),
    JSON.stringify(manifest, null, 2)
  )
}

export function requiredWorkflowClassTypes(workflow: Workflow): string[] {
  return Array.from(
    new Set(
      Object.values(workflow)
        .map((node) => node?.class_type)
        .filter((classType): classType is string => Boolean(classType))
    )
  ).sort()
}

export function hasCompatibleNodeClasses(
  workflow: Workflow,
  objectInfo: Record<string, unknown>
): boolean {
  return requiredWorkflowClassTypes(workflow).every((classType) =>
    Object.prototype.hasOwnProperty.call(objectInfo, classType)
  )
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor'])
const IMAGE_INPUT_SLOT_PATTERN = /^\$\.([^.[\]]+)\.inputs\.([^.[\]]+)$/

type ImageInputBinding = { nodeId: string; field: string }

export function validateComfyBatchBindings(
  workflow: Workflow,
  imageInputSlot: string,
  outputNodeIds: string[],
  objectInfo?: ObjectInfoMap
): ImageInputBinding {
  const match = IMAGE_INPUT_SLOT_PATTERN.exec(imageInputSlot)
  if (!match) {
    throw new Error('imageInputSlot must match $.<node id>.inputs.<field>')
  }
  const [, nodeId, field] = match
  if (FORBIDDEN_PATH_SEGMENTS.has(nodeId) || FORBIDDEN_PATH_SEGMENTS.has(field)) {
    throw new Error('imageInputSlot contains a forbidden path segment')
  }
  if (!Object.prototype.hasOwnProperty.call(workflow, nodeId)) {
    throw new Error(`imageInputSlot node does not exist: ${nodeId}`)
  }
  const node = workflow[nodeId]
  if (!node || !Object.prototype.hasOwnProperty.call(node, 'inputs') || !node.inputs) {
    throw new Error(`imageInputSlot node has no own inputs object: ${nodeId}`)
  }
  if (!Object.prototype.hasOwnProperty.call(node.inputs, field)) {
    throw new Error(`imageInputSlot field does not exist: ${field}`)
  }

  if (!outputNodeIds.length) throw new Error('Quick App outputNodeIds must not be empty')
  if (new Set(outputNodeIds).size !== outputNodeIds.length) {
    throw new Error('Quick App outputNodeIds must be unique')
  }
  for (const outputNodeId of outputNodeIds) {
    if (FORBIDDEN_PATH_SEGMENTS.has(outputNodeId)) {
      throw new Error('outputNodeIds contains a forbidden node id')
    }
    if (!Object.prototype.hasOwnProperty.call(workflow, outputNodeId)) {
      throw new Error(`Output node does not exist: ${outputNodeId}`)
    }
  }

  if (objectInfo) {
    const inputNodeInfo = objectInfo[node.class_type]
    const fieldInfo =
      inputNodeInfo?.input?.required?.[field] ?? inputNodeInfo?.input?.optional?.[field]
    const fieldType = fieldInfo?.[0]
    const fieldOptions = fieldInfo?.[1]
    const isImageUpload =
      Array.isArray(fieldInfo) &&
      Array.isArray(fieldType) &&
      typeof fieldOptions === 'object' &&
      fieldOptions !== null &&
      (fieldOptions as { image_upload?: unknown }).image_upload === true
    if (!isImageUpload) {
      throw new Error(`imageInputSlot must bind an image upload field: ${node.class_type}.${field}`)
    }
    for (const outputNodeId of outputNodeIds) {
      const outputNode = workflow[outputNodeId]
      const outputInfo = objectInfo[outputNode.class_type]
      if (
        !outputInfo ||
        (outputInfo.output_node !== true &&
          !outputInfo.output?.some((outputType) => outputType === 'IMAGE'))
      ) {
        throw new Error(`Configured output node is not an output-producing node: ${outputNodeId}`)
      }
    }
  }

  return { nodeId, field }
}

function bindUploadedImage(workflow: Workflow, binding: ImageInputBinding, value: string): void {
  workflow[binding.nodeId].inputs[binding.field] = value
}

export function selectBoundOutputImage(
  history: Pick<ComfyHistory, 'outputs'>,
  outputNodeIds: string[]
): FileItem {
  if (!outputNodeIds.length) throw new Error('Quick App outputNodeIds must not be empty')
  const images = outputNodeIds.flatMap((nodeId) => history.outputs?.[nodeId]?.images || [])
  const outputImages = images.filter(
    (item): item is FileItem & { filename: string } =>
      (item?.type === 'output' || item?.type === 'temp') && !!item.filename
  )
  if (outputImages.length !== 1) {
    throw new Error(
      outputImages.length === 0
        ? 'No output or preview image was produced by the bound output nodes'
        : 'Expected exactly one image from the bound output nodes'
    )
  }
  return outputImages[0]
}

export class LeastLoadRoundRobinScheduler<
  T extends {
    inflight: number
    preparing?: number
    profile: { maxConcurrency: number; enabled?: boolean }
  }
> {
  private cursor = 0

  pick(instances: T[], excluded = new Set<T>()): T | null {
    if (!instances.length) return null
    const available = instances.filter((instance) => {
      if (
        excluded.has(instance) ||
        instance.profile.enabled === false ||
        ('available' in instance && instance.available === false) ||
        ('compatible' in instance && instance.compatible === false)
      ) {
        return false
      }
      const executionCapacity =
        Math.max(1, instance.profile.maxConcurrency) * COMFY_BATCH_EXECUTION_MULTIPLIER
      const admitted = instance.inflight + (instance.preparing || 0)
      // Only use the extra preparation slot while no prompt has reached
      // ComfyUI yet. Once execution is admitted, retain the original total
      // queue bound so retries and profile discovery stay deterministic.
      const preparationCapacity =
        instance.preparing === undefined
          ? executionCapacity
          : executionCapacity + COMFY_BATCH_PREPARATION_HEADROOM
      return (
        admitted < executionCapacity || (instance.inflight === 0 && admitted < preparationCapacity)
      )
    })
    if (!available.length) return null
    const ratios = available.map(
      (instance) => instance.inflight / Math.max(1, instance.profile.maxConcurrency)
    )
    const minimum = Math.min(...ratios)
    const tied = available.filter(
      (instance) => instance.inflight / Math.max(1, instance.profile.maxConcurrency) === minimum
    )
    const start = this.cursor % instances.length
    const picked =
      [...instances.slice(start), ...instances.slice(0, start)].find((instance) =>
        tied.includes(instance)
      ) || tied[0]
    this.cursor = (instances.indexOf(picked) + 1) % instances.length
    return picked
  }
}

function cloneWorkflow(workflow: Workflow): Workflow {
  return JSON.parse(JSON.stringify(workflow)) as Workflow
}

function uploadedValue(file: FileItem): string {
  return file.subfolder ? `${file.subfolder}/${file.filename} [input]` : file.filename || ''
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRetryableInstanceError(error: unknown): boolean {
  if (error instanceof ComfyExecutionError) return true
  if (error instanceof ModelKeyComfyUnreachableError) return true
  if (error instanceof ComfyBatchHttpError) {
    // A reverse proxy or a stale AutoDL port can answer ComfyUI requests with
    // an HTML 404 page. Treat that as an instance failure so another profile
    // gets a chance instead of converting every item into a permanent error.
    return error.retryable || error.status === 404
  }
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof Error) {
    const message = error.message.toLowerCase()
    return (
      message.includes('timeout') ||
      message.includes('timed out') ||
      message.includes('network') ||
      message.includes('connection') ||
      message.includes('fetch failed') ||
      message.includes('econn') ||
      message.includes('socket')
    )
  }
  return false
}

function isPermanentBatchError(error: unknown, attempt: number): boolean {
  if (error instanceof ModelKeyNotProtectedError) return true
  const message = error instanceof Error ? error.message.toLowerCase() : ''
  const permanentMessageHint = [
    'no output or preview image was produced',
    'expected exactly one image from the bound output nodes',
    'comfyui output png download failed',
    'comfyui output is not a valid png',
    'png is missing iend',
    'comfyui output must be png',
    'comfyui upload response has no filename',
    'comfyui prompt response has no prompt_id'
  ].some((hint) => message.includes(hint))
  if (permanentMessageHint) return true

  if (error instanceof ComfyBatchHttpError) {
    return !error.retryable && error.status !== 404
  }

  if (error instanceof ComfyExecutionError) {
    const message = error.message.toLowerCase()
    const permanentHint = [
      'invalid workflow',
      'invalid node',
      'unknown node',
      'validation',
      'out of memory',
      'out-of-memory',
      'cuda',
      'oom',
      'does not exist',
      'not found'
    ].some((hint) => message.includes(hint))
    return permanentHint || attempt >= COMFY_BATCH_EXECUTION_RETRY_LIMIT
  }

  if (error instanceof Error) {
    const message = error.message.toLowerCase()
    if (message.includes('batch source image changed')) return true
    if (message.includes('source image') && message.includes('missing')) return true
  }

  if (error && typeof error === 'object' && 'code' in error) {
    return ['ENOENT', 'EISDIR', 'ENOTDIR'].includes(String(error.code))
  }

  return false
}

async function waitForHistory(
  client: ComfyBatchHttpClient,
  promptId: string,
  signal: AbortSignal
): Promise<ComfyHistory> {
  const deadline = Date.now() + HISTORY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('Batch cancelled')
    const response = await client.history(promptId, signal)
    const result = response[promptId]
    if (result) {
      if (result.status?.status_str === 'error') {
        const executionMessage = result.status.messages?.find(
          (message) => message[0] === 'execution_error'
        )
        const detail = executionMessage?.[1]
        const told =
          typeof detail === 'object' && detail && 'exception_message' in detail
            ? maskForRecord(String(detail.exception_message), [result])?.value
            : undefined
        throw new ComfyExecutionError(told ?? 'ComfyUI execution failed')
      }
      if (result.status?.completed || result.status?.status_str === 'success') return result
    }
    await new Promise((resolve) => setTimeout(resolve, COMFY_BATCH_HISTORY_POLL_MS))
  }
  throw new Error('Timed out waiting for ComfyUI history')
}

export type ComfyBatchRunnerOptions = {
  createClient?: (baseUrl: string) => ComfyBatchHttpClient
  /** What the user allowed about model keys for this batch. */
  keySend?: KeySendAllowance
  /** This batch was taken up again from disk: "this time" answers did not come with it. */
  afterRestart?: boolean
  onStatus?: (status: ComfyBatchStatus) => void
  /** Remove a temporary file uploaded to a locally managed ComfyUI instance. */
  deleteUploadedInput?: (input: ComfyBatchUploadedInput) => Promise<void>
  jobId?: string
  getProfiles?: () => ComfyBatchProfile[]
  runKey?: string
}

export class ComfyBatchRunner {
  readonly jobId: string
  readonly abortController = new AbortController()
  private manifest!: ComfyBatchManifest
  private imageInputBinding!: ImageInputBinding
  private queue: PendingBatchItem[] = []
  private runtimes: InstanceRuntime[] = []
  private scheduler = new LeastLoadRoundRobinScheduler<InstanceRuntime>()
  private manifestWriteQueue: Promise<void> = Promise.resolve()
  private readonly createClient: (baseUrl: string) => ComfyBatchHttpClient
  private readonly activePrompts = new Map<string, ComfyBatchHttpClient>()
  private readonly runningItems = new Map<string, ComfyBatchRunningItem>()
  private readonly recentItems: ComfyBatchItemTiming[] = []
  private readonly itemAttempts = new Map<string, number>()
  private readonly retryQueuedPaths = new Set<string>()
  private readonly uploadedInputs = new Map<string, ComfyBatchUploadedInput>()
  private inputDir!: string
  private readonly profileProbePromises = new Map<string, Promise<void>>()
  private lastProfileFingerprint = ''
  private lastProfileRefreshAt = 0
  private statusValue: ComfyBatchStatus
  private nextQueueIndex = 0
  private yieldRequested = false
  /** Why nothing more is started: no instance may be given a key of this workflow. */
  private keyStop: string | undefined
  /**
   * Instances that the user has not allowed a key of this workflow for, by id since a probe may
   * replace the object. Nothing of this batch goes to them until the user retries.
   */
  private readonly keyDenied = new Set<string>()

  constructor(
    private readonly request: StartComfyBatchReq,
    private readonly profiles: ComfyBatchProfile[],
    private readonly options: ComfyBatchRunnerOptions = {}
  ) {
    this.jobId = options.jobId || randomUUID()
    this.createClient = options.createClient ?? ((baseUrl) => new ComfyBatchHttpClient(baseUrl))
    this.statusValue = {
      jobId: this.jobId,
      state: 'idle',
      sourceDir: path.resolve(request.sourceDir),
      outputDir: getComfyBatchOutputDir(request.sourceDir, options.runKey),
      qAppKey: request.qAppKey,
      total: 0,
      success: 0,
      failed: 0,
      skipped: 0,
      running: 0,
      pending: 0,
      failedFiles: []
    }
  }

  get status(): ComfyBatchStatus {
    const now = Date.now()
    const startedAt = this.statusValue.startedAt
    const elapsedMs = startedAt ? (this.statusValue.finishedAt || now) - startedAt : undefined
    const measuredItems = this.recentItems.filter(
      (item) => Number.isFinite(item.durationMs) && item.durationMs >= 0
    )
    const totalMeasuredMs = measuredItems.reduce((sum, item) => sum + item.durationMs, 0)
    const averageItemMs = measuredItems.length ? totalMeasuredMs / measuredItems.length : undefined
    const remainingItems = Math.max(0, this.statusValue.pending + this.statusValue.running)
    // Estimate wall-clock time in waves across currently usable instance slots.
    // Keep a one-slot fallback while runtime probing is still in progress.
    const availableConcurrency = this.runtimes.reduce((sum, runtime) => {
      if (!runtime.compatible || !runtime.available || runtime.profile.enabled === false) return sum
      return sum + Math.max(1, runtime.profile.maxConcurrency)
    }, 0)
    const estimatedBatches = Math.ceil(remainingItems / Math.max(1, availableConcurrency))
    const capacityEtaMs = averageItemMs !== undefined ? averageItemMs * estimatedBatches : undefined
    const throughputSamples = measuredItems.filter(
      (item) =>
        Number.isFinite(item.startedAt) &&
        Number.isFinite(item.finishedAt) &&
        item.finishedAt >= item.startedAt
    )
    let etaMs = capacityEtaMs
    if (throughputSamples.length >= MIN_ETA_THROUGHPUT_SAMPLES) {
      const observationStart = Math.min(...throughputSamples.map((item) => item.startedAt))
      const observationEnd = Math.max(...throughputSamples.map((item) => item.finishedAt))
      const observationMs = Math.max(1, observationEnd - observationStart)
      const observedThroughputPerMs = throughputSamples.length / observationMs
      etaMs = remainingItems > 0 ? remainingItems / observedThroughputPerMs : 0
    }
    return {
      ...this.statusValue,
      yielding: this.yieldRequested ? true : undefined,
      elapsedMs,
      averageItemMs,
      etaMs,
      recentItems: [...this.recentItems],
      runningItems: [...this.runningItems.values()],
      lastItem: this.recentItems.at(-1),
      failedFiles: [...this.statusValue.failedFiles]
    }
  }

  startingStatus(): ComfyBatchStatus {
    if (this.statusValue.state === 'idle') {
      this.statusValue.state = 'running'
      this.statusValue.startedAt = Date.now()
    }
    return this.status
  }

  cancel(): void {
    this.abortController.abort()
    for (const [promptId, client] of this.activePrompts) {
      void client.cancelPrompt(promptId).catch(() => undefined)
    }
    this.emit()
  }

  requestYield(): void {
    if (this.abortController.signal.aborted) return
    if (
      this.statusValue.state === 'completed' ||
      this.statusValue.state === 'cancelled' ||
      this.statusValue.state === 'error'
    )
      return
    if (this.yieldRequested) return
    this.yieldRequested = true
    this.emit()
  }

  clearYield(): void {
    if (!this.yieldRequested) return
    this.yieldRequested = false
    this.emit()
  }

  private emit(): void {
    this.options.onStatus?.(this.status)
  }

  private uploadedInputKey(input: ComfyBatchUploadedInput): string {
    return [
      input.profile.id,
      input.profile.baseUrl,
      input.file.subfolder || '',
      input.file.filename || ''
    ].join('\u0000')
  }

  private trackUploadedInput(
    profile: ComfyBatchProfile,
    requestedFilename: string,
    file: FileItem
  ): void {
    // ComfyUI should return the exact filename requested by the upload. If it
    // does not, or places it in a subfolder, leave it alone rather than risk
    // deleting a user-provided file.
    if (
      file.filename !== requestedFilename ||
      Boolean(file.subfolder) ||
      (file.type !== undefined && file.type !== 'input')
    ) {
      return
    }
    const input = { profile, file }
    this.uploadedInputs.set(this.uploadedInputKey(input), input)
  }

  private async deleteTrackedUploadedInput(input: ComfyBatchUploadedInput): Promise<boolean> {
    const deleteUploadedInput = this.options.deleteUploadedInput
    if (!deleteUploadedInput) return true
    try {
      await deleteUploadedInput(input)
      return true
    } catch (error) {
      console.warn(
        `[ComfyBatchRunner] Failed to clean uploaded input ${input.file.filename || '<unknown>'}:`,
        errorMessage(error)
      )
      return false
    }
  }

  private async cleanupUploadedInput(input: ComfyBatchUploadedInput): Promise<void> {
    if (await this.deleteTrackedUploadedInput(input)) {
      this.uploadedInputs.delete(this.uploadedInputKey(input))
    }
  }

  private async cleanupTrackedUploadedInputs(): Promise<void> {
    for (const input of [...this.uploadedInputs.values()]) {
      await this.cleanupUploadedInput(input)
    }
  }

  private persistManifest(): Promise<void> {
    const write = this.manifestWriteQueue.then(() => writeManifest(this.manifest))
    this.manifestWriteQueue = write.catch(() => undefined)
    return write
  }

  private currentProfiles(): ComfyBatchProfile[] {
    return this.options.getProfiles?.() ?? this.profiles
  }

  private profileKey(profile: ComfyBatchProfile): string {
    return JSON.stringify([profile.id, profile.baseUrl])
  }

  private currentProfileForKey(key: string): ComfyBatchProfile | undefined {
    return this.currentProfiles().find(
      (profile) => profile.enabled !== false && this.profileKey(profile) === key
    )
  }

  private async probeProfile(profile: ComfyBatchProfile): Promise<InstanceRuntime> {
    const client = this.createClient(profile.baseUrl)
    await client.probe()
    // object_info is a large response on remote/custom-node instances. Keep
    // this slow request isolated to its profile and allow one bounded attempt
    // instead of holding up the whole scheduler with repeated retries.
    const objectInfo = await client.objectInfo(this.abortController.signal, {
      timeoutMs: COMFY_BATCH_OBJECT_INFO_TIMEOUT_MS,
      retry: false
    })
    if (!hasCompatibleNodeClasses(this.request.workflow, objectInfo)) {
      return {
        profile,
        client,
        inflight: 0,
        preparing: 0,
        compatible: false,
        available: false
      }
    }
    validateComfyBatchBindings(
      this.request.workflow,
      this.request.imageInputSlot,
      this.request.outputNodeIds,
      objectInfo
    )
    return {
      profile,
      client,
      inflight: 0,
      preparing: 0,
      compatible: true,
      available: true
    }
  }

  private quarantineProfile(profile: ComfyBatchProfile): void {
    const key = this.profileKey(profile)
    const existingIndex = this.runtimes.findIndex(
      (runtime) => this.profileKey(runtime.profile) === key
    )
    if (existingIndex < 0) return
    const existing = this.runtimes[existingIndex]
    // A transient endpoint/object-info failure must not interrupt work that
    // was already admitted, but it must stop new items using that endpoint.
    if (existing.inflight > 0) {
      existing.profile = profile
      existing.compatible = false
      existing.available = false
    } else {
      this.runtimes.splice(existingIndex, 1)
    }
    this.emit()
  }

  private scheduleProfileProbe(profile: ComfyBatchProfile): void {
    const key = this.profileKey(profile)
    if (this.profileProbePromises.has(key)) return

    const probePromise = (async () => {
      try {
        const probed = await this.probeProfile(profile)
        const current = this.currentProfileForKey(key)
        // A profile may be removed or disabled while its large object_info
        // response is in flight. Never resurrect such a stale endpoint.
        if (!current) return
        probed.profile = current
        this.publishProbedRuntime(probed)
      } catch {
        const current = this.currentProfileForKey(key)
        if (current) this.quarantineProfile(current)
      } finally {
        this.profileProbePromises.delete(key)
      }
    })()
    this.profileProbePromises.set(key, probePromise)
    void probePromise.catch(() => undefined)
  }

  private publishProbedRuntime(probed: InstanceRuntime): void {
    const key = this.profileKey(probed.profile)
    const existingIndex = this.runtimes.findIndex(
      (runtime) => this.profileKey(runtime.profile) === key
    )
    const existing = existingIndex >= 0 ? this.runtimes[existingIndex] : undefined

    if (probed.compatible && probed.available) {
      if (existing) {
        existing.profile = probed.profile
        existing.compatible = true
        existing.available = true
      } else {
        this.runtimes.push(probed)
      }
      this.emit()
      return
    }

    if (!existing) return
    if (existing.inflight > 0) {
      existing.profile = probed.profile
      existing.compatible = false
      existing.available = false
    } else {
      this.runtimes.splice(existingIndex, 1)
    }
    this.emit()
  }

  private async refreshProfilesIfNeeded(force = false): Promise<void> {
    const profiles = this.currentProfiles()
    const fingerprint = stableJson(profiles)
    const now = Date.now()
    if (
      !force &&
      fingerprint === this.lastProfileFingerprint &&
      now - this.lastProfileRefreshAt < PROFILE_REFRESH_INTERVAL_MS
    ) {
      return
    }

    // Record the refresh immediately. Each profile now owns its own probe
    // promise, so a slow remote response cannot prevent the next refresh from
    // retrying a local ComfyUI that has just finished starting.
    this.lastProfileFingerprint = fingerprint
    this.lastProfileRefreshAt = now

    const configuredKeys = new Set(profiles.map((profile) => this.profileKey(profile)))
    for (const profile of profiles) {
      if (profile.enabled !== false) {
        this.scheduleProfileProbe(profile)
        continue
      }
      const key = this.profileKey(profile)
      const existingIndex = this.runtimes.findIndex(
        (runtime) => this.profileKey(runtime.profile) === key
      )
      if (existingIndex < 0) continue
      const existing = this.runtimes[existingIndex]
      if (existing.inflight > 0) {
        existing.profile = { ...profile, enabled: false }
        existing.compatible = false
        existing.available = false
      } else {
        this.runtimes.splice(existingIndex, 1)
      }
    }

    // Removed profiles and profiles whose URL/id changed are retained only
    // long enough for already admitted work to drain, and are never reused.
    for (let index = this.runtimes.length - 1; index >= 0; index -= 1) {
      const existing = this.runtimes[index]
      const key = this.profileKey(existing.profile)
      if (configuredKeys.has(key)) continue
      if (existing.inflight > 0) {
        existing.profile = { ...existing.profile, enabled: false }
        existing.compatible = false
        existing.available = false
      } else {
        this.runtimes.splice(index, 1)
      }
    }
    this.emit()
  }

  private async initialize(): Promise<void> {
    if (!this.request.qAppKey.trim()) throw new Error('qAppKey is required')
    if (!this.request.imageInputSlot.trim())
      throw new Error('batchProcess.imageInputSlot is required')
    this.imageInputBinding = validateComfyBatchBindings(
      this.request.workflow,
      this.request.imageInputSlot,
      this.request.outputNodeIds
    )
    const sourceDir = path.resolve(this.request.sourceDir)
    const outputDir = getComfyBatchOutputDir(sourceDir, this.options.runKey)
    const inputDir = getComfyBatchInputDir(sourceDir, this.options.runKey)
    this.inputDir = inputDir
    const planFingerprint = buildComfyBatchPlanFingerprint(this.request)
    this.statusValue.planFingerprint = planFingerprint
    const sourceStats = await fs.stat(sourceDir)
    if (!sourceStats.isDirectory()) throw new Error('Batch source must be a directory')

    const previous = await readManifest(sourceDir, this.options.runKey)
    const previousPlanMatches = previous?.planFingerprint === planFingerprint
    let inputWasCreated = await ensureComfyBatchInputDirectory(inputDir)
    const legacyInputSnapshot = await readLegacyComfyBatchInputSnapshot(inputDir, sourceDir)
    // Old releases wrote a second JSON file inside .input. It is no longer
    // needed: the files on disk are the queue and the output manifest is the
    // only checkpoint. Remove the legacy file during migration.
    await fs
      .rm(path.join(inputDir, '.magicpot-batch-input.json'), { force: true })
      .catch(() => undefined)
    if (previous && !previousPlanMatches) {
      await fs.rm(inputDir, { recursive: true, force: true })
      await ensureComfyBatchInputDirectory(inputDir)
      inputWasCreated = true
    }

    this.manifest =
      previous && previousPlanMatches
        ? previous
        : ({
            version: MANIFEST_VERSION,
            sourceDir,
            outputDir,
            planFingerprint,
            updatedAt: Date.now(),
            items: {},
            completed: 0,
            skipped: 0
          } satisfies ComfyBatchManifest)
    this.manifest.version = MANIFEST_VERSION
    this.manifest.sourceDir = sourceDir
    this.manifest.outputDir = outputDir
    this.manifest.planFingerprint = planFingerprint

    const scanOptions: ComfyBatchScanOptions = {
      onProgress: ({ discovered }) => {
        this.statusValue.total = Math.max(this.statusValue.total, discovered)
        this.statusValue.pending = discovered
      }
    }
    const canUseLegacySnapshot = Boolean(previous && previousPlanMatches && legacyInputSnapshot)
    const needsSourceSnapshot =
      inputWasCreated ||
      !previous ||
      !previousPlanMatches ||
      (previous.staging !== 'ready' && !canUseLegacySnapshot)
    let sourceSnapshot: BatchSourceFile[] = []
    let sources = await discoverComfyBatchImagePaths(inputDir)
    const legacyRelativePaths = canUseLegacySnapshot ? legacyInputSnapshot?.relativePaths || [] : []
    if (canUseLegacySnapshot) {
      // The old manifest already captured the complete source snapshot. Keep
      // it only long enough to migrate the counts; never write it back.
      this.manifest.total = legacyRelativePaths.length
      this.manifest.staging = 'ready'
      this.manifest.skipped = Math.max(
        this.manifest.skipped ?? 0,
        legacyRelativePaths.length - sources.length
      )
    }
    if (needsSourceSnapshot) {
      sourceSnapshot = await discoverComfyBatchImagePaths(sourceDir, scanOptions)
      if (!sourceSnapshot.length) {
        await fs.rm(inputDir, { recursive: true, force: true })
        throw new Error('No supported images were found in the selected folder')
      }
      // A missing input directory means this is a fresh evaluation of the
      // source (normally a new timestamped run). Do not carry counters from a
      // completed queue into the new pass.
      if (inputWasCreated) {
        this.manifest.items = {}
        this.manifest.completed = 0
        this.manifest.skipped = 0
      }
      this.manifest.total = sourceSnapshot.length
      this.manifest.staging = 'copying'
      await this.persistManifest()
      sources = await stageComfyBatchInputs(sourceSnapshot, inputDir, (staged, total) => {
        this.statusValue.total = total
        this.statusValue.pending = Math.max(0, total - staged)
        this.emit()
      })
      this.manifest.staging = 'ready'
      await this.persistManifest()
    }

    const snapshotRelativePaths = sourceSnapshot.length
      ? sourceSnapshot.map((source) => source.relativePath)
      : [
          ...new Set([
            ...sources.map((source) => source.relativePath),
            ...legacyRelativePaths,
            ...Object.keys(this.manifest.items)
          ])
        ]
    if (!snapshotRelativePaths.length && !this.manifest.total) {
      await fs.rm(inputDir, { recursive: true, force: true })
      throw new Error('No supported images were found in the selected folder')
    }

    const sourceByPath = new Map(sources.map((source) => [source.relativePath, source]))
    assertNoComfyBatchOutputCollisions(
      snapshotRelativePaths.map(
        (relativePath) =>
          sourceByPath.get(relativePath) ?? {
            absolutePath: resolveBatchInputPath(inputDir, relativePath),
            relativePath,
            size: 0,
            mtimeMs: 0,
            sha256: ''
          }
      )
    )

    const currentSourcePaths = new Set(snapshotRelativePaths)
    for (const [relativePath, item] of Object.entries(this.manifest.items)) {
      // Version 3 no longer persists terminal item failures. A legacy failed
      // entry is still represented by its file in the durable input queue and
      // will be retried automatically after restart.
      if (item.status === 'failed') {
        delete this.manifest.items[relativePath]
        continue
      }
      if (currentSourcePaths.has(relativePath)) continue
      const staleOutputPath = resolveManifestOutputPath(outputDir, item.outputRelativePath)
      if (staleOutputPath) await fs.rm(staleOutputPath, { force: true })
      delete this.manifest.items[relativePath]
    }
    if (sourceSnapshot.length) {
      const expectedOutputPaths = new Set(
        snapshotRelativePaths.map((relativePath) => getComfyBatchOutputRelativePath(relativePath))
      )
      for (const generatedOutput of await findGeneratedBatchOutputs(
        outputDir,
        expectedOutputPaths
      )) {
        if (!expectedOutputPaths.has(generatedOutput)) {
          await fs.rm(path.join(outputDir, generatedOutput), { force: true })
        }
      }
    }

    this.queue = sources.map((source) => {
      const outputRelativePath = getComfyBatchOutputRelativePath(source.relativePath)
      return {
        source,
        outputPath: path.join(outputDir, outputRelativePath),
        outputRelativePath,
        staged: true
      }
    })
    const priorCompleted = previousPlanMatches ? (this.manifest.completed ?? 0) : 0
    const priorSkipped = previousPlanMatches ? (this.manifest.skipped ?? 0) : 0
    const total = Math.max(
      this.manifest.total ?? 0,
      priorCompleted + priorSkipped + this.queue.length
    )
    this.statusValue = {
      ...this.statusValue,
      state: 'running',
      total,
      success: priorCompleted,
      failed: 0,
      skipped: priorSkipped,
      running: 0,
      pending: this.queue.length,
      error: undefined,
      failedFiles: [],
      startedAt: Date.now(),
      finishedAt: undefined
    }

    await fs.mkdir(path.join(outputDir, '.magicpot-batch'), { recursive: true })
    await this.persistManifest()
    this.emit()
    if (!this.queue.length) return

    void this.refreshProfilesIfNeeded(true).catch(() => undefined)
  }

  private async prepareItem(item: PendingBatchItem): Promise<PreparedBatchSource> {
    if (!item.staged) {
      const sourcePath = item.source.absolutePath
      const before = await fs.stat(sourcePath)
      if (
        (item.source.size >= 0 && before.size !== item.source.size) ||
        (item.source.mtimeMs >= 0 && before.mtimeMs !== item.source.mtimeMs)
      ) {
        throw new Error('Batch source image changed after discovery')
      }
      await copyComfyBatchInputFile(item.source, this.inputDir)
      const after = await fs.stat(sourcePath)
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new Error('Batch source image changed while it was being staged')
      }
      item.source.absolutePath = resolveBatchInputPath(this.inputDir, item.source.relativePath)
      item.staged = true
    }
    return this.readVerifiedSource(item)
  }

  private async readVerifiedSource(item: PendingBatchItem): Promise<PreparedBatchSource> {
    const before = await fs.stat(item.source.absolutePath)
    if (
      (item.source.size >= 0 && before.size !== item.source.size) ||
      (item.source.mtimeMs >= 0 && before.mtimeMs !== item.source.mtimeMs)
    ) {
      throw new Error('Batch source image changed after scanning')
    }
    const bytes = new Uint8Array(await fs.readFile(item.source.absolutePath))
    const after = await fs.stat(item.source.absolutePath)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (
      (item.source.size >= 0 && after.size !== item.source.size) ||
      (item.source.mtimeMs >= 0 && after.mtimeMs !== item.source.mtimeMs) ||
      (item.source.sha256 && sha256 !== item.source.sha256)
    ) {
      throw new Error('Batch source image changed while it was being read')
    }
    item.source.size = after.size
    item.source.mtimeMs = after.mtimeMs
    item.source.sha256 = sha256
    return { bytes, sha256 }
  }

  private async runOneOnInstance(
    item: PendingBatchItem,
    runtime: InstanceRuntime,
    prepared: PreparedBatchSource,
    onExecutionStarted?: () => void,
    onExecutionFinished?: () => void
  ): Promise<boolean> {
    const bytes = prepared.bytes
    const extension = path.extname(item.source.relativePath).toLowerCase()
    const uploadName = `magicpot-batch-${this.jobId}-${randomUUID()}${extension || '.png'}`
    // Track the requested name before awaiting the upload. ComfyUI may have
    // written the file even when the HTTP request later times out, so a retry
    // must still be able to remove that orphan once the batch completes.
    this.trackUploadedInput(runtime.profile, uploadName, {
      filename: uploadName,
      subfolder: '',
      type: 'input'
    })
    const uploaded = await runtime.client.uploadImage(
      uploadName,
      bytes,
      this.abortController.signal
    )
    this.trackUploadedInput(runtime.profile, uploadName, uploaded)
    // A worker may have been preparing this item when the service asked the
    // runner to yield. Do not publish a new prompt after that request; the
    // staged input remains durable and will be retried by the next runner.
    if (this.yieldRequested) {
      await this.cleanupUploadedInput({ profile: runtime.profile, file: uploaded })
      return false
    }
    const workflow = cloneWorkflow(this.request.workflow)
    bindUploadedImage(workflow, this.imageInputBinding, uploadedValue(uploaded))
    const requestedPromptId = randomUUID()
    const clientId = `magicpot-batch-${this.jobId}-${requestedPromptId}`
    let promptId: string = requestedPromptId
    this.activePrompts.set(promptId, runtime.client)
    // Reserve the execution slot while the prompt admission request is in
    // flight. This prevents the preparation headroom from admitting another
    // item behind a prompt that is already waiting on ComfyUI.
    onExecutionStarted?.()
    // Whether ComfyUI is known to be done with the prompt; else its passphrases stay a while.
    let over = false
    try {
      promptId = await runtime.client.prompt(
        workflow,
        clientId,
        requestedPromptId,
        this.abortController.signal,
        this.options.keySend
      )
      if (promptId !== requestedPromptId) {
        this.activePrompts.delete(requestedPromptId)
        this.activePrompts.set(promptId, runtime.client)
      }
    } catch (error) {
      // Nothing was sent: there is nothing to look for.
      if (error instanceof ModelKeyNotSentError) {
        this.activePrompts.delete(requestedPromptId)
        throw error
      }
      const recovery = await runtime.client.waitForPromptAdmission(
        requestedPromptId,
        this.abortController.signal,
        5_000,
        clientId
      )
      if (!recovery.admitted) {
        this.activePrompts.delete(requestedPromptId)
        modelKeyGuard.end(requestedPromptId, this.abortController.signal.aborted)
        throw error
      }
      promptId = recovery.promptId
      if (promptId !== requestedPromptId) {
        this.activePrompts.delete(requestedPromptId)
        this.activePrompts.set(promptId, runtime.client)
      }
    }
    try {
      const history = await waitForHistory(runtime.client, promptId, this.abortController.signal)
      modelKeyGuard.end(requestedPromptId, true)
      // ComfyUI has finished using the GPU once history is complete. Release
      // the execution slot before downloading/committing the output so a slow
      // remote filesystem or /view response cannot leave the GPU idle.
      onExecutionFinished?.()
      const output = selectBoundOutputImage(history, this.request.outputNodeIds)
      const outputBytes = await downloadCompletedBatchPng(
        () => runtime.client.view(output, this.abortController.signal),
        { profileId: runtime.profile.id, promptId, file: output },
        { delayMs: 75 }
      )
      // Kept in the status, for who looks later: nobody may be watching now.
      if (mayHoldKey(outputBytes)) {
        this.statusValue.mayHoldKeyFiles = [
          ...(this.statusValue.mayHoldKeyFiles ?? []),
          item.source.relativePath
        ]
      }
      await atomicCommitPng(item.outputPath, outputBytes, {
        sourceSha256: item.source.sha256,
        planFingerprint: this.manifest.planFingerprint
      })
      await this.cleanupUploadedInput({ profile: runtime.profile, file: uploaded })
      over = true
      return true
    } catch (error) {
      // ComfyUI reported the end of it, or the user cancelled.
      over = error instanceof ComfyExecutionError || this.abortController.signal.aborted
      throw error
    } finally {
      this.activePrompts.delete(promptId)
      modelKeyGuard.end(requestedPromptId, over)
    }
  }

  private async logItemRetry(
    item: PendingBatchItem,
    error: unknown,
    context?: { runtime?: InstanceRuntime; startedAt?: number; attempt?: number }
  ): Promise<void> {
    const message = errorMessage(error)
    await fs.rm(item.outputPath, { force: true }).catch(() => undefined)
    if (this.manifest.items[item.source.relativePath]?.status === 'failed') {
      delete this.manifest.items[item.source.relativePath]
      await this.persistManifest()
    }
    console.warn(
      `[ComfyBatchRunner] Retrying ${item.source.relativePath} after attempt ${context?.attempt ?? this.itemAttempts.get(item.source.relativePath) ?? 1}` +
        `${context?.runtime ? ` on ${context.runtime.profile.id}` : ''}: ${message}`
    )
  }

  private async recordItemFailure(
    item: PendingBatchItem,
    error: unknown,
    context?: { runtime?: InstanceRuntime; startedAt?: number; attempt?: number }
  ): Promise<void> {
    const message = errorMessage(error)
    await fs.rm(item.outputPath, { force: true }).catch(() => undefined)
    this.manifest.items[item.source.relativePath] = {
      relativePath: item.source.relativePath,
      size: item.source.size,
      mtimeMs: item.source.mtimeMs,
      sha256: item.source.sha256,
      planFingerprint: this.manifest.planFingerprint,
      status: 'failed',
      outputRelativePath: item.outputRelativePath,
      error: message,
      updatedAt: Date.now()
    }
    await this.persistManifest()
    this.statusValue.failed += 1
    this.statusValue.error ??= message
    this.statusValue.failedFiles.push(item.source.relativePath)
    const finishedAt = Date.now()
    const startedAt = context?.startedAt ?? finishedAt
    const timing: ComfyBatchItemTiming = {
      relativePath: item.source.relativePath,
      durationMs: Math.max(0, finishedAt - startedAt),
      startedAt,
      finishedAt,
      profileId: context?.runtime?.profile.id,
      attempt: context?.attempt ?? (this.itemAttempts.get(item.source.relativePath) || 1),
      state: 'failed'
    }
    this.recentItems.push(timing)
    if (this.recentItems.length > 100) this.recentItems.shift()
  }

  private async skipIfOutputCurrent(item: PendingBatchItem): Promise<boolean> {
    const previousItem = this.manifest.items[item.source.relativePath]
    const outputInspection = await readBatchPngInspection(item.outputPath)
    const outputHasCurrentMarker =
      outputInspection.metadata?.sourceSha256 === item.source.sha256 &&
      outputInspection.metadata?.planFingerprint === this.manifest.planFingerprint
    const legacySuccess =
      previousItem?.status === 'success' &&
      previousItem.size === item.source.size &&
      previousItem.mtimeMs === item.source.mtimeMs &&
      previousItem.sha256 === item.source.sha256 &&
      previousItem.planFingerprint === this.manifest.planFingerprint &&
      previousItem.outputRelativePath === item.outputRelativePath
    if (!outputInspection.valid || (!outputHasCurrentMarker && !legacySuccess)) return false

    await fs.rm(item.source.absolutePath, { force: true }).catch(() => undefined)
    if (previousItem?.status === 'success') delete this.manifest.items[item.source.relativePath]
    this.manifest.skipped = (this.manifest.skipped ?? 0) + 1
    this.statusValue.skipped += 1
    await this.persistManifest()
    this.emit()
    return true
  }

  private async processItem(
    item: PendingBatchItem,
    initialRuntime?: InstanceRuntime
  ): Promise<void> {
    this.retryQueuedPaths.delete(item.source.relativePath)
    const tried = new Set<InstanceRuntime>()
    let runtime = initialRuntime
    let prepared: PreparedBatchSource | undefined
    while (!this.abortController.signal.aborted) {
      if (this.yieldRequested || this.keyStop !== undefined) {
        this.statusValue.pending += 1
        this.emit()
        return
      }
      if (!runtime) {
        try {
          await this.refreshProfilesIfNeeded()
        } catch {
          // A failed refresh is transient; keep retrying while the item is
          // still pending instead of converting the whole job to an error.
        }
        const excluded = new Set([...tried, ...this.deniedRuntimes()])
        runtime = this.scheduler.pick(this.runtimes, excluded) ?? undefined
        if (!runtime) {
          tried.clear()
          runtime = this.scheduler.pick(this.runtimes, this.deniedRuntimes()) ?? undefined
        }
        if (!runtime) {
          await new Promise((resolve) => setTimeout(resolve, SUPERVISOR_WAIT_MS))
          continue
        }
      }

      const activeRuntime = runtime
      tried.add(activeRuntime)
      const attempt = (this.itemAttempts.get(item.source.relativePath) || 0) + 1
      this.itemAttempts.set(item.source.relativePath, attempt)
      const startedAt = Date.now()
      this.runningItems.set(item.source.relativePath, {
        relativePath: item.source.relativePath,
        startedAt,
        profileId: activeRuntime.profile.id,
        attempt
      })
      activeRuntime.preparing += 1
      this.statusValue.running += 1
      this.emit()
      let executionStarted = false
      const markExecutionStarted = (): void => {
        if (executionStarted) return
        executionStarted = true
        activeRuntime.preparing -= 1
        activeRuntime.inflight += 1
      }
      let executionSlotReleased = false
      const releaseExecutionSlot = (): void => {
        if (executionSlotReleased || !executionStarted) return
        executionSlotReleased = true
        activeRuntime.inflight -= 1
      }
      try {
        prepared ??= await this.prepareItem(item)
        if (await this.skipIfOutputCurrent(item)) return
        if (this.yieldRequested) {
          this.statusValue.pending += 1
          this.emit()
          return
        }
        const dispatched = await this.runOneOnInstance(
          item,
          activeRuntime,
          prepared,
          markExecutionStarted,
          releaseExecutionSlot
        )
        if (!dispatched) {
          this.statusValue.pending += 1
          this.emit()
          return
        }
        delete this.manifest.items[item.source.relativePath]
        this.manifest.completed = (this.manifest.completed ?? 0) + 1
        await this.persistManifest()
        // Persist the completion counter before deleting the queue file. If
        // the app is closed between these operations, the PNG marker causes a
        // cheap skip on resume and the counters remain consistent.
        await fs.rm(item.source.absolutePath, { force: true }).catch(() => undefined)
        this.statusValue.success += 1
        const finishedAt = Date.now()
        const timing: ComfyBatchItemTiming = {
          relativePath: item.source.relativePath,
          durationMs: finishedAt - startedAt,
          startedAt,
          finishedAt,
          profileId: activeRuntime.profile.id,
          attempt,
          state: 'success'
        }
        this.recentItems.push(timing)
        if (this.recentItems.length > 100) this.recentItems.shift()
        return
      } catch (error) {
        if (this.abortController.signal.aborted) return
        if (error instanceof ModelKeyConsentError) {
          this.keyDenied.add(activeRuntime.profile.id)
          const another = (): boolean =>
            this.runtimes.some(
              (one) => !this.keyDenied.has(one.profile.id) && one.available && one.compatible
            )
          if (!another()) {
            await this.refreshProfilesIfNeeded(true).catch(() => undefined)
            await new Promise((resolve) => setTimeout(resolve, 0))
          }
          if (another()) {
            runtime = undefined
            continue
          }
          await this.stopForKeys(error.message)
          this.statusValue.pending += 1
          this.emit()
          return
        }
        const permanentError = isPermanentBatchError(error, attempt)
        if (isRetryableInstanceError(error)) {
          let hasUntriedRuntime = this.runtimes.some(
            (candidate) =>
              candidate !== activeRuntime &&
              !tried.has(candidate) &&
              !this.keyDenied.has(candidate.profile.id)
          )
          if (!hasUntriedRuntime) {
            // The fallback may have been unavailable during the last probe. A
            // connection failure is the signal to refresh all profiles now so
            // an instance that just came online can take over this item.
            try {
              await this.refreshProfilesIfNeeded(true)
              // Profile probes are published independently. Give fast
              // fallbacks one event-loop turn to become visible without
              // waiting for a slow remote object_info response.
              await new Promise((resolve) => setTimeout(resolve, 0))
            } catch {
              // Keep the failed runtime error as the item result if the
              // fallback probe itself is unavailable.
            }
            hasUntriedRuntime = this.runtimes.some(
              (candidate) =>
                candidate !== activeRuntime &&
                !tried.has(candidate) &&
                !this.keyDenied.has(candidate.profile.id)
            )
          }
          if (hasUntriedRuntime) {
            runtime = undefined
            continue
          }

          if (permanentError) {
            await this.recordItemFailure(item, error, {
              runtime: activeRuntime,
              startedAt,
              attempt
            })
            return
          }
        } else if (permanentError) {
          await this.recordItemFailure(item, error, {
            runtime: activeRuntime,
            startedAt,
            attempt
          })
          return
        }
        const retryDelay = Math.min(
          COMFY_BATCH_RETRY_MAX_DELAY_MS,
          COMFY_BATCH_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
        )
        await this.logItemRetry(item, error, { runtime: activeRuntime, attempt })
        if (isRetryableInstanceError(error)) runtime = undefined
        await new Promise((resolve) => setTimeout(resolve, retryDelay))
        continue
      } finally {
        if (!executionStarted) activeRuntime.preparing -= 1
        releaseExecutionSlot()
        this.runningItems.delete(item.source.relativePath)
        this.statusValue.running -= 1
        this.emit()
      }
    }
  }

  /**
   * No instance may be given the key: nothing more is started. What was not run stays in the queue
   * on disk, and a retry goes on with it.
   */
  private async stopForKeys(reason: string): Promise<void> {
    const { mainText } = await import('../i18n/mainText')
    const why = this.options.afterRestart
      ? mainText('comfyKeys.reason.join', {
          first: mainText('comfyKeys.batch.afterRestart'),
          next: reason
        })
      : reason
    this.keyStop ??= mainText('comfyKeys.batch.stopped', { why })
  }

  private deniedRuntimes(): Set<InstanceRuntime> {
    return new Set(this.runtimes.filter((one) => this.keyDenied.has(one.profile.id)))
  }

  /** `keySend` holds what the user has answered just before this retry. */
  retryFailedItems(keySend?: KeySendAllowance): ComfyBatchStatus {
    if (this.statusValue.state !== 'running') {
      throw new Error('Cannot retry a batch that is not running')
    }
    if (keySend) this.options.keySend = keySend
    // The user may have allowed it now: each instance is asked again.
    this.keyDenied.clear()

    const failedPaths = [...new Set(this.statusValue.failedFiles)].filter(
      (relativePath) => !this.retryQueuedPaths.has(relativePath)
    )
    const retryItems = failedPaths
      .map((relativePath) =>
        this.queue.find((candidate) => candidate.source.relativePath === relativePath)
      )
      .filter((item): item is PendingBatchItem => Boolean(item))
    if (!retryItems.length) return this.status

    retryItems.forEach((item) => this.retryQueuedPaths.add(item.source.relativePath))
    this.queue.splice(this.nextQueueIndex, 0, ...retryItems)
    const retriedPaths = new Set(retryItems.map((item) => item.source.relativePath))
    this.statusValue.failed = Math.max(0, this.statusValue.failed - retryItems.length)
    this.statusValue.failedFiles = this.statusValue.failedFiles.filter(
      (relativePath) => !retriedPaths.has(relativePath)
    )
    this.statusValue.pending += retryItems.length
    this.statusValue.error = undefined
    this.emit()
    return this.status
  }

  private async supervise(): Promise<void> {
    this.nextQueueIndex = 0
    const workers = new Set<Promise<void>>()
    let lastSupervisorRefreshAt = 0
    while (
      !this.abortController.signal.aborted &&
      (workers.size > 0 ||
        (!this.yieldRequested &&
          this.keyStop === undefined &&
          this.nextQueueIndex < this.queue.length))
    ) {
      if (Date.now() - lastSupervisorRefreshAt >= PROFILE_RETRY_INTERVAL_MS) {
        // Successful probes publish incrementally; don't block dispatch on a
        // slower profile or a temporarily unavailable endpoint.
        void this.refreshProfilesIfNeeded().catch(() => undefined)
        lastSupervisorRefreshAt = Date.now()
      }

      while (
        !this.abortController.signal.aborted &&
        !this.yieldRequested &&
        this.keyStop === undefined &&
        this.nextQueueIndex < this.queue.length
      ) {
        const runtime = this.scheduler.pick(this.runtimes, this.deniedRuntimes())
        if (!runtime) break
        const item = this.queue[this.nextQueueIndex]
        this.nextQueueIndex += 1
        this.statusValue.pending = Math.max(0, this.statusValue.pending - 1)
        const task = this.processItem(item, runtime).catch(async (error) => {
          // processItem normally catches item-level errors itself. If its
          // bookkeeping unexpectedly throws, put the durable queue item back
          // instead of converting it into a terminal failure.
          if (!this.abortController.signal.aborted) {
            await this.logItemRetry(item, error).catch(() => undefined)
            this.queue.splice(this.nextQueueIndex, 0, item)
            this.statusValue.pending += 1
            this.emit()
          }
        })
        workers.add(task)
        void task.then(
          () => workers.delete(task),
          () => workers.delete(task)
        )
      }

      if (
        !workers.size &&
        !this.yieldRequested &&
        this.keyStop === undefined &&
        this.nextQueueIndex < this.queue.length
      ) {
        // No usable instance is also a retryable condition. Keep the queued
        // files pending and continue probing until an instance becomes ready
        // or the user cancels the batch.
        await new Promise((resolve) => setTimeout(resolve, SUPERVISOR_WAIT_MS))
        continue
      }
      if (workers.size) {
        await Promise.race([
          ...workers,
          new Promise((resolve) => setTimeout(resolve, SUPERVISOR_WAIT_MS))
        ])
      }
    }
    await Promise.allSettled(workers)
    // Where items were handed back to the queue, `pending` already counts them.
    if (!this.yieldRequested && this.keyStop === undefined) {
      this.statusValue.pending = Math.max(0, this.queue.length - this.nextQueueIndex)
    }
  }

  private async cleanupCompletedInput(): Promise<void> {
    await fs.rm(this.inputDir, { recursive: true, force: true }).catch(() => undefined)
  }

  async run(): Promise<ComfyBatchStatus> {
    this.startingStatus()
    this.emit()
    try {
      await this.initialize()
      await this.supervise()
      await this.manifestWriteQueue
      if (this.abortController.signal.aborted) {
        this.statusValue.state = 'cancelled'
      } else if (this.keyStop !== undefined) {
        this.statusValue.state = 'error'
        this.statusValue.error = this.keyStop
      } else if (this.yieldRequested) {
        this.statusValue.state = 'queued'
        this.statusValue.finishedAt = undefined
      } else if (
        this.statusValue.failed > 0 ||
        this.statusValue.pending > 0 ||
        this.statusValue.running > 0
      ) {
        // The batch loop can finish processing every item while some items
        // still failed. Do not report that outcome as a green success: the
        // failure-only manifest is precisely what the user must retry.
        this.statusValue.state = 'error'
        this.statusValue.error ??= `${this.statusValue.failed} batch item(s) failed`
      } else {
        this.statusValue.state = 'completed'
        await this.cleanupCompletedInput()
        await this.cleanupTrackedUploadedInputs()
      }
      if (this.statusValue.state !== 'queued') this.statusValue.finishedAt = Date.now()
      this.emit()
      return this.status
    } catch (error) {
      this.statusValue.state = this.abortController.signal.aborted ? 'cancelled' : 'error'
      this.statusValue.error = errorMessage(error)
      this.statusValue.finishedAt = Date.now()
      this.emit()
      return this.status
    }
  }
}
