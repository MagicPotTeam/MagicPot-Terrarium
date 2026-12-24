import { createHash } from 'node:crypto'
import { promises as fs, type BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { realPath } from '../utils/realPath'
import { getAgentSessionKey, normalizeAgentRoute, type AgentRouteLike } from '@shared/agent'
import type { ChatAttachment } from '@shared/llm'
import { normalizeMediaReference, type MediaReference } from '@shared/mediaReference'
import type { AssistantRunToolProvider } from '../assistantRuntime/types'
import {
  canonicalTerminalDirectory,
  isInsideTerminalRoot
} from '../magicAgentPlatform2/toolHost/terminalRun'
import { inspectStillRaster } from '../utils/stillRaster'
import { inspectThreadImageGif, THREAD_IMAGE_GIF_LIMITS } from './agentThreadImageGif'
import { threadImageOutputScope } from './agentThreadImageReview'

/** Display-only local image import: the user sees the picture; nothing edits the design canvas. */
export const CANVAS_IMAGE_TOOL_NAME = 'canvas_image'
export const CANVAS_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const CANVAS_IMAGE_MAX_ATTACHMENTS = 16
export const CANVAS_IMAGE_MAX_AGGREGATE_BYTES = 64 * 1024 * 1024

const CANVAS_IMAGE_STILL_LIMITS = Object.freeze({
  maxBytes: CANVAS_IMAGE_MAX_BYTES,
  maxEdge: 16384,
  maxPixels: 64 * 1024 * 1024
})
const CANVAS_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const
const mimeExtensions: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}
const CANVAS_IMAGE_RECEIPT_PREFIX = 'Canvas: '
/** Covers the worst case of a 4096-character path (up to 3 UTF-8 bytes each) plus framing. */
const CANVAS_IMAGE_RECEIPT_MAX_BYTES = 16 * 1024
const RESTORE_FAILED_MESSAGE = 'Saved canvas image result is unavailable or invalid.'
const RESTORE_FAILED_CODE = 'CANVAS_IMAGE_RESULT_RESTORE_FAILED'

const canvasImageDefinition = {
  name: CANVAS_IMAGE_TOOL_NAME,
  description:
    'Show the user an existing local image file from this thread workspace as a display-only chat attachment. Pass one workspace-relative path, or an absolute path inside the workspace, of a PNG, JPG/JPEG, GIF or WebP file up to 20 MB; a recognised extension is required. Read-only: it never edits the design canvas; nothing is generated, uploaded or imported into the asset library, and the user may click Place on canvas, which is their own action. One file per call; returns one short line Canvas: <path> (<KB>KB, <fmt>) and attaches the image for the user.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { path: { type: 'string', minLength: 1, maxLength: 4096 } },
    required: ['path']
  }
}

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8')

const sameFilePath = (a: string, b: string): boolean =>
  path.relative(a, b) === '' && path.relative(b, a) === ''

const readBounded = async (handle: FileHandle, limit: number): Promise<Buffer> => {
  const buffer = Buffer.alloc(limit + 1)
  let total = 0
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
    if (bytesRead <= 0) break
    total += bytesRead
  }
  return buffer.subarray(0, total)
}

const validateArguments = (args: Record<string, unknown>): { path: string } => {
  const input = structuredClone(args)
  const invalid = (): never => {
    throw new Error(
      'Invalid canvas_image arguments; pass exactly one path string (1–4096 characters).'
    )
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid()
  const keys = Object.keys(input)
  if (keys.length !== 1 || keys[0] !== 'path' || typeof input.path !== 'string') return invalid()
  if (input.path.length < 1 || input.path.length > 4096) return invalid()
  return { path: input.path }
}

/**
 * Resolve one requested path (relative, or absolute only when it stays inside the workspace).
 * Drive-relative, UNC/device and foreign-platform absolute inputs are refused before touching disk.
 */
const resolveWorkspaceImagePath = (root: string, input: string): string => {
  const invalid = (): never => {
    throw new Error('canvas_image path is not a valid workspace path.')
  }
  if (input.length < 1 || input.length > 4096) return invalid()
  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return invalid()
  }
  if (/^[\\/]{2}/.test(input)) return invalid()
  if (/^[a-zA-Z]:(?![\\/])/.test(input)) return invalid()
  if (process.platform !== 'win32' && /^[a-zA-Z]:/.test(input)) return invalid()
  const target = path.isAbsolute(input) ? path.resolve(input) : path.resolve(root, input)
  if (!isInsideTerminalRoot(root, target))
    throw new Error('canvas_image path is outside this thread workspace.')
  return target
}

type CanvasImageFormat = {
  mimeType: string
  /** Dimensions the raw decoder reports for the encoded, un-rotated pixels. */
  rawWidth: number
  rawHeight: number
  gif: boolean
}

const inspectCanvasImage = (bytes: Buffer): CanvasImageFormat => {
  try {
    if (bytes.length >= 6) {
      const signature = bytes.toString('latin1', 0, 6)
      if (signature === 'GIF87a' || signature === 'GIF89a') {
        const info = inspectThreadImageGif(bytes, { minFrames: 1 })
        return { mimeType: 'image/gif', rawWidth: info.width, rawHeight: info.height, gif: true }
      }
    }
    const still = inspectStillRaster(bytes, CANVAS_IMAGE_STILL_LIMITS)
    // inspectStillRaster reports display-oriented dimensions. The raw decoder runs without
    // auto-orientation and sees the encoded orientation, so orientations 5..8 swap them back:
    // the imported bytes stay exactly as they are (no rotation or re-encoding).
    const rotated = still.orientation >= 5
    return {
      mimeType: still.mimeType,
      rawWidth: rotated ? still.height : still.width,
      rawHeight: rotated ? still.width : still.height,
      gif: false
    }
  } catch {
    throw new Error('canvas_image file is not a valid PNG, JPEG, GIF or WebP image.')
  }
}

export type AgentThreadCanvasImageToolsOptions = {
  route: AgentRouteLike
  conversationId: string
  signal: AbortSignal
  /** MAIN-only resolver of the thread workspace bound for this turn (general lease or turn workspace). */
  resolveWorkspace(signal: AbortSignal): Promise<string>
  assertInvocation(name: string): void
  assertLive(): void
}

/**
 * Request-owned provider for display-only local image import. Only MAIN admission calls
 * acceptCompletedResult with the durable tool result (fresh or replayed); model arguments,
 * receipt URLs and renderer claims never publish an attachment.
 */
export function createAgentThreadCanvasImageTools(
  options: AgentThreadCanvasImageToolsOptions
): AssistantRunToolProvider & {
  completedAttachments(): ChatAttachment[]
  acceptCompletedResult(result: unknown, signal?: AbortSignal): Promise<void>
} {
  const route = Object.freeze(normalizeAgentRoute(options.route))
  const key = getAgentSessionKey(route)
  const scope = threadImageOutputScope(route, options.conversationId)
  const completed: ChatAttachment[] = []
  const publishedShas = new Set<string>()
  let publishedBytes = 0
  // Request-owned continuity: the first successfully canonicalized workspace root of THIS provider
  // stays pinned for every later call and acceptance (including replay acceptance). A root that
  // differs from the pinned one fails even when the document/interaction lease did not abort.
  let pinnedRoot: string | undefined

  const restoreFailed = (): never => {
    throw Object.assign(new Error(RESTORE_FAILED_MESSAGE), {
      code: RESTORE_FAILED_CODE,
      retryBlocked: true
    })
  }

  const stableRoot = async (signal: AbortSignal, live: () => void): Promise<string> => {
    let reported: string
    try {
      reported = await options.resolveWorkspace(signal)
    } catch (error) {
      if (signal.aborted) throw signal.reason
      throw error
    }
    live()
    if (typeof reported !== 'string' || !reported)
      throw new Error('canvas_image requires a bound thread workspace.')
    let root: string
    try {
      root = canonicalTerminalDirectory(reported)
    } catch {
      throw new Error('canvas_image requires a bound thread workspace.')
    }
    if (pinnedRoot === undefined) pinnedRoot = root
    else if (!sameFilePath(pinnedRoot, root))
      throw new Error('canvas_image workspace changed during the call.')
    return root
  }

  return {
    listTools: () => [structuredClone(canvasImageDefinition)],
    completedAttachments: () => structuredClone(completed),
    async acceptCompletedResult(value, invocationSignal) {
      // Only the MAIN admission wrapper calls this with the durable runtime's successful
      // result. Model messages/args never reach this publication seam.
      const signal = AbortSignal.any([
        options.signal,
        ...(invocationSignal ? [invocationSignal] : [])
      ])
      const live = () => {
        signal.throwIfAborted()
        options.assertLive()
        options.assertInvocation(CANVAS_IMAGE_TOOL_NAME)
      }
      live()
      try {
        if (!value || typeof value !== 'object') return restoreFailed()
        const workspaceBefore = await stableRoot(signal, live)
        const result = value as { content?: unknown; metadata?: Record<string, unknown> }
        if (
          typeof result.content !== 'string' ||
          !result.content.startsWith(CANVAS_IMAGE_RECEIPT_PREFIX) ||
          byteLength(result.content) > CANVAS_IMAGE_RECEIPT_MAX_BYTES ||
          result.metadata?.source !== 'agent-thread-canvas-image'
        )
          return restoreFailed()
        const reference = normalizeMediaReference(result.metadata.media)
        const mimeType = reference?.mimeType ?? ''
        const extension = mimeExtensions[mimeType]
        const sha = reference?.sha256 ?? ''
        if (
          !reference ||
          reference.kind !== 'managed' ||
          !extension ||
          !/^[a-f0-9]{64}$/u.test(sha) ||
          !reference.sizeBytes ||
          reference.sizeBytes > CANVAS_IMAGE_MAX_BYTES ||
          (reference.status && reference.status !== 'ready') ||
          reference.originalUrl !== undefined ||
          reference.derivatives !== undefined ||
          reference.originalFileName !== `canvas-image.${extension}` ||
          reference.relativePath !==
            `user-output/${scope}/originals/${sha.slice(0, 2)}/${sha}.${extension}`
        )
          return restoreFailed()
        const [
          { getChatMediaDir, resolveChatMediaNamespaceDir },
          { resolveManagedMediaReference, readManagedMediaBytes }
        ] = await Promise.all([
          import('../llmProxy/chatMediaDir'),
          import('../llmProxy/managedMediaStore')
        ])
        live()
        const authorizedRoot = getChatMediaDir()
        const root = resolveChatMediaNamespaceDir('user-output', scope)
        const resolved = await resolveManagedMediaReference(root, reference, { authorizedRoot })
        live()
        const bytes = await readManagedMediaBytes(resolved.storeRoot!, resolved.metadata, {
          authorizedRoot,
          maxBytes: CANVAS_IMAGE_MAX_BYTES
        })
        live()
        // The stored bytes must still parse as the claimed format and size.
        let verified: MediaReference | undefined
        try {
          const info = inspectCanvasImage(bytes)
          verified =
            info.mimeType === mimeType ? normalizeMediaReference(resolved.reference) : undefined
        } catch {
          verified = undefined
        }
        if (!verified || verified.sha256 !== sha || verified.sizeBytes !== reference.sizeBytes)
          return restoreFailed()
        // The workspace lease may have switched while the managed copy was being verified:
        // an already saved artifact stays, but it must not publish after detachment.
        if ((await stableRoot(signal, live)) !== workspaceBefore) return restoreFailed()
        const attachment: ChatAttachment = {
          type: 'image',
          url: resolved.localMediaUrl,
          media: verified,
          mimeType: verified.mimeType,
          sizeBytes: verified.sizeBytes,
          fileName: verified.originalFileName,
          metadata: { source: 'canvas_image', displayOnly: true }
        }
        if (!completed.some((old) => old.url === attachment.url)) {
          if (completed.length >= CANVAS_IMAGE_MAX_ATTACHMENTS) return restoreFailed()
          if (publishedBytes + (verified.sizeBytes ?? 0) > CANVAS_IMAGE_MAX_AGGREGATE_BYTES)
            return restoreFailed()
          completed.push(attachment)
          publishedShas.add(sha)
          publishedBytes += verified.sizeBytes ?? 0
        }
      } catch (error) {
        if (signal.aborted) throw signal.reason
        if (error instanceof Error && 'code' in error && error.code === RESTORE_FAILED_CODE)
          throw error
        return restoreFailed()
      }
    },
    async callTool(name, args, context) {
      const signal = AbortSignal.any([options.signal, ...(context.signal ? [context.signal] : [])])
      const live = () => {
        signal.throwIfAborted()
        options.assertLive()
        options.assertInvocation(name)
      }
      live()
      if (name !== CANVAS_IMAGE_TOOL_NAME || getAgentSessionKey(context.route) !== key)
        throw new Error('Canvas image tool is outside this Agent thread.')
      const input = validateArguments(args)
      const root = await stableRoot(signal, live)
      const target = resolveWorkspaceImagePath(root, input.path)
      const extension = path.extname(target).toLowerCase()
      if (!(CANVAS_IMAGE_EXTENSIONS as readonly string[]).includes(extension))
        throw new Error('canvas_image accepts only .png, .jpg, .jpeg, .gif or .webp files.')
      let info: BigIntStats
      try {
        info = await fs.lstat(target, { bigint: true })
      } catch {
        throw new Error('canvas_image path does not exist.')
      }
      live()
      if (info.isSymbolicLink())
        throw new Error(
          'canvas_image path must stay inside this thread workspace and must not be a link.'
        )
      if (!info.isFile()) throw new Error('canvas_image path is not a regular file.')
      if (info.size > BigInt(CANVAS_IMAGE_MAX_BYTES))
        throw new Error('canvas_image file exceeds the 20 MB limit.')
      let canonical: string
      try {
        canonical = await realPath(target)
      } catch {
        throw new Error('canvas_image path does not exist.')
      }
      live()
      if (!sameFilePath(canonical, target) || !isInsideTerminalRoot(root, canonical))
        throw new Error(
          'canvas_image path must stay inside this thread workspace and must not be a link.'
        )
      let raw: Buffer
      const handle = await fs.open(target, 'r')
      try {
        live()
        const opened = await handle.stat({ bigint: true })
        if (!(
          opened.isFile() &&
          opened.dev === info.dev &&
          opened.ino === info.ino &&
          opened.size === info.size &&
          opened.mtimeNs === info.mtimeNs
        ))
          throw new Error('canvas_image file changed before it was read; try again.')
        live()
        raw = await readBounded(handle, CANVAS_IMAGE_MAX_BYTES)
        live()
        const after = await handle.stat({ bigint: true })
        if (
          after.size !== opened.size ||
          after.mtimeNs !== opened.mtimeNs ||
          BigInt(raw.length) !== opened.size
        )
          throw new Error('canvas_image file changed while it was being read; try again.')
      } finally {
        await handle.close()
      }
      live()
      if (raw.length > CANVAS_IMAGE_MAX_BYTES)
        throw new Error('canvas_image file exceeds the 20 MB limit.')
      if ((await stableRoot(signal, live)) !== root)
        throw new Error('canvas_image workspace changed during the call.')
      const format = inspectCanvasImage(raw)
      const { default: sharp } = await import('sharp')
      live()
      let decoded: { info: { width?: number; height?: number } }
      try {
        decoded = await sharp(raw, {
          pages: 1,
          failOn: 'warning',
          limitInputPixels: format.gif
            ? THREAD_IMAGE_GIF_LIMITS.maxCanvasPixels
            : CANVAS_IMAGE_STILL_LIMITS.maxPixels
        })
          .raw()
          .toBuffer({ resolveWithObject: true })
      } catch {
        live()
        throw new Error('canvas_image file could not be decoded as a supported image.')
      }
      live()
      if (decoded.info.width !== format.rawWidth || decoded.info.height !== format.rawHeight)
        throw new Error('canvas_image image did not decode to the inspected dimensions.')
      if ((await stableRoot(signal, live)) !== root)
        throw new Error('canvas_image workspace changed during the call.')
      const extensionOut = mimeExtensions[format.mimeType]
      const content = `${CANVAS_IMAGE_RECEIPT_PREFIX}${input.path} (${Math.floor(raw.length / 1024)}KB, ${extensionOut})`
      // Defence: the durable receipt this call would return must stay acceptable to
      // acceptCompletedResult; nothing is imported when its own content cannot be taken back.
      if (byteLength(content) > CANVAS_IMAGE_RECEIPT_MAX_BYTES)
        throw new Error('canvas_image path is too long for its receipt.')
      const sha = createHash('sha256').update(raw).digest('hex')
      const alreadyPublished = publishedShas.has(sha)
      // The cap counts distinct published images: repeating an already published reference is
      // deduplicated and not blocked by the cap.
      if (!alreadyPublished && completed.length >= CANVAS_IMAGE_MAX_ATTACHMENTS)
        throw new Error('canvas_image limit reached for this request: at most 16 images.')
      if (!alreadyPublished && publishedBytes + raw.length > CANVAS_IMAGE_MAX_AGGREGATE_BYTES)
        throw new Error('canvas_image limit reached for this request: at most 64 MB in total.')
      const [{ getChatMediaDir, resolveChatMediaNamespaceDir }, { importManagedMedia }] =
        await Promise.all([
          import('../llmProxy/chatMediaDir'),
          import('../llmProxy/managedMediaStore')
        ])
      live()
      const authorizedRoot = getChatMediaDir()
      const mediaRoot = resolveChatMediaNamespaceDir('user-output', scope)
      const imported = await importManagedMedia(
        mediaRoot,
        {
          bytes: raw,
          mimeType: format.mimeType,
          originalFileName: `canvas-image.${extensionOut}`,
          provenance: {
            source: 'canvas_image',
            conversationId: options.conversationId,
            runId: context.runId,
            toolCallId: context.toolCallId
          },
          maxBytes: CANVAS_IMAGE_MAX_BYTES,
          signal
        },
        { authorizedRoot }
      )
      live()
      // A workspace that changed while the bytes were staged may not produce a receipt.
      if ((await stableRoot(signal, live)) !== root)
        throw new Error('canvas_image workspace changed during the call.')
      return {
        content,
        metadata: {
          source: 'agent-thread-canvas-image',
          media: imported.reference
        }
      }
    }
  }
}
