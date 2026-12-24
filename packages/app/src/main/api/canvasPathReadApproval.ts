import type { AgentThreadInteractionScope } from '@shared/api/agentThreadInteraction'
import { authorizeAgentThreadScope } from './agentThreadScope'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { BrowserWindow, webContents } from 'electron'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import { AGENT_LOCAL_FILE_LIMITS, AgentLocalFileError } from '@shared/api/svcAgentLocalFiles'
import { LocalFileReadGrants } from '../agentLocalFiles/readGrants'
import { isInChosenFolder } from '../agentLocalFiles/chosenFolders'
import { createDocumentUtilityExtractor } from '../agentLocalFiles/documents/documentUtilityProcess'
import { authorizeMagicAgentApprovalRenderer } from '../magicAgentRuntime/trustedRouteBinding'
import { withCanvasFileTools } from './canvasFileTools'
import { watchSenderDocument } from '@shared/api/createServer/senderDocumentWatch'
import { selectTextLines, wantsTextLineWindow } from '@shared/utils/textLineWindow'
import {
  validateFilesReadGlob,
  matchesFilesReadGlob,
  selectFilesReadJson,
  boundFilesReadJson
} from '../magicAgentPlatform2/toolHost/files'
import {
  GITIGNORE_MAX_BYTES,
  GitIgnoreFilter,
  isAlwaysSkippedDirectory
} from '../magicAgentPlatform2/toolHost/gitignore'

export type CanvasPathReadLimits = {
  maxBytes?: number
  maxStringLength?: number
  timeoutMs?: number
  /** Main-owned routing for read-only tools; never sourced from remote request flags. */
  operation?: 'tree' | 'glob' | 'json'
  pattern?: string
  pointer?: string
  maxFiles?: number
  maxDepth?: number
  maxEntries?: number
  /** tree/glob filtering; absent keeps the unfiltered listing. */
  hidden?: boolean
  gitignore?: boolean
  skipCommonDirectories?: boolean
  /** glob only: drop directories and/or order by modification time, newest first. */
  filesOnly?: boolean
  order?: 'path' | 'mtime'
  /** Plain-text line window: 0-based first line and line count. */
  offset?: number
  limit?: number
}
export type CanvasPathReadHandler = (
  filePath: string,
  signal?: AbortSignal,
  limits?: CanvasPathReadLimits
) => Promise<{ content: string; metadata?: Record<string, unknown> }>

// Bound concurrent local reads per renderer, not a user-confirmation gate.
const pendingSenders = new Set<number>()

/** Main-only capability for the desktop's default read-only local filesystem access.
 * No per-path prompt or path mention is required. Renderer/route validation, OS
 * permissions, cancellation, file identity and bounded output checks still apply.
 * The legacy factory name is retained for existing main-process call sites.
 */
export function createCanvasPathReadHandler(
  request: LLMChatReq,
  invocation?: ServiceInvocationContext
): CanvasPathReadHandler | undefined {
  if (!invocation || withCanvasFileTools(request, invocation) === request) return undefined
  try {
    return createScopedCanvasPathReadHandler(
      { route: request.route!, conversationId: request.conversationId! },
      invocation
    )
  } catch {
    return undefined
  } // Legacy optional-chat callback declines stale identity; side entry remains strict.
}
/** Reuses bounded passive file access after exact service/scope authorization. */
export function createScopedCanvasPathReadHandler(
  thread: AgentThreadInteractionScope,
  invocation: ServiceInvocationContext
): CanvasPathReadHandler | undefined {
  authorizeAgentThreadScope(thread, invocation, invocation.methodName.split('.').at(-1)!)
  const senderId = invocation.senderId!
  const sender = webContents.fromId(senderId)
  const parent = sender && BrowserWindow.fromWebContents(sender)
  if (
    !sender ||
    !parent ||
    sender.id !== senderId ||
    parent.webContents !== sender ||
    sender.isDestroyed() ||
    parent.isDestroyed()
  )
    return undefined
  const originalUrl = sender.getURL()
  if (originalUrl !== invocation.frameUrl || originalUrl !== invocation.senderUrl) return undefined
  const identity = { ...invocation }
  const scope = {
    projectId: thread.route.scopeId!,
    paneId: thread.route.threadId!,
    sessionId: thread.conversationId
  }

  return async (filePath, signal, limits = {}) => {
    if (
      typeof filePath !== 'string' ||
      !filePath ||
      filePath.length > 4096 ||
      !path.isAbsolute(filePath) ||
      /^[\\/]{2}/.test(filePath) ||
      /[\p{Cc}\p{Cs}]/u.test(filePath) ||
      filePath.split(/[\\/]/).includes('..') ||
      (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(filePath))
    )
      throw new AgentLocalFileError('PATH_DENIED')
    // All absolute local paths use the same default read-only policy.
    filePath = path.resolve(filePath)
    const glob = limits.operation === 'glob'
    const json = limits.operation === 'json'
    const tree = limits.operation === 'tree' || glob
    const pattern = glob ? validateFilesReadGlob(limits.pattern || '') : undefined
    const maxFiles = Math.max(
      1,
      Math.min(
        AGENT_LOCAL_FILE_LIMITS.listEntries,
        Math.floor(
          Number.isFinite(limits.maxFiles) ? limits.maxFiles! : AGENT_LOCAL_FILE_LIMITS.listEntries
        )
      )
    )
    // Directory listing is deliberately smaller than workspace traversal and
    // cannot read file bodies. These ceilings apply to the whole invocation.
    const maxDepth = Math.max(
      0,
      Math.min(3, Math.floor(Number.isFinite(limits.maxDepth) ? limits.maxDepth! : glob ? 3 : 0))
    )
    const maxEntries = Math.max(
      1,
      Math.min(
        AGENT_LOCAL_FILE_LIMITS.listEntries,
        Math.floor(
          Number.isFinite(limits.maxEntries)
            ? limits.maxEntries!
            : AGENT_LOCAL_FILE_LIMITS.listEntries
        )
      )
    )
    // Keep file/document byte limits unchanged while removing per-path prompts.
    const documentPath = /\.(?:pdf|docx|xlsx|pptx)$/i.test(filePath)
    const byteCeiling = documentPath
      ? AGENT_LOCAL_FILE_LIMITS.documentBytes
      : AGENT_LOCAL_FILE_LIMITS.fileBytes
    const maxBytes = Math.max(
      1,
      Math.min(
        byteCeiling,
        Math.floor(Number.isFinite(limits.maxBytes) ? limits.maxBytes! : byteCeiling)
      )
    )
    const maxChars = Math.max(
      1,
      Math.min(
        tree ? AGENT_LOCAL_FILE_LIMITS.returnedBytes : 1024 * 1024,
        Math.floor(
          Number.isFinite(limits.maxStringLength)
            ? limits.maxStringLength!
            : tree
              ? AGENT_LOCAL_FILE_LIMITS.returnedBytes
              : 1024 * 1024
        )
      )
    )
    const timeoutMs = Math.max(
      1,
      Math.min(10_000, Math.floor(Number.isFinite(limits.timeoutMs) ? limits.timeoutMs! : 10_000))
    )
    if (pendingSenders.has(senderId)) throw new AgentLocalFileError('BUSY')
    const controller = new AbortController()
    let grants: LocalFileReadGrants | undefined
    let documents: ReturnType<typeof createDocumentUtilityExtractor> | undefined
    const abort = () => {
      controller.abort(new AgentLocalFileError('CANCELLED'))
      grants?.revokeSender(senderId)
    }
    const changed = () => {
      controller.abort(new AgentLocalFileError('SCOPE_CHANGED'))
      grants?.revokeSender(senderId)
    }
    const check = () => {
      if (signal?.aborted && !controller.signal.aborted) abort()
      if (controller.signal.aborted) throw controller.signal.reason
      if (
        sender.isDestroyed() ||
        parent.isDestroyed() ||
        parent.webContents !== sender ||
        sender.getURL() !== originalUrl
      )
        throw new AgentLocalFileError('SCOPE_CHANGED')
      authorizeMagicAgentApprovalRenderer({
        ...identity,
        senderUrl: sender.getURL(),
        frameUrl: sender.getURL()
      })
    }
    // Any navigation start (also a sub-frame or same-document one), a renderer exit and the
    // destruction end the read, as before; the listeners are the sender's shared ones. A sender
    // that cannot be watched refuses the read here, before it holds anything.
    const unwatchSender = watchSenderDocument(sender, {
      navigation: changed,
      gone: changed,
      destroyed: changed
    })
    pendingSenders.add(senderId)
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => {
      controller.abort(new AgentLocalFileError('TIMEOUT'))
      grants?.revokeSender(senderId)
    }, timeoutMs)
    try {
      check()
      if (!tree) documents = createDocumentUtilityExtractor()
      // This main-owned instance is never shared with the grant-based chooser IPC.
      // Local canvas Agent tools can view ordinary local paths, including hidden
      // project/config directories, without a filename allowlist or a prompt.
      // A mapped network drive only counts where the user keeps the data or the projects: the
      // model names these paths, and must not make the app contact any other server.
      grants = new LocalFileReadGrants(documents, {
        allLocalPaths: true,
        mappedDrives: isInChosenFolder
      })
      const grant = await grants.authorize(senderId, scope, filePath, tree ? 'directory' : 'file', {
        maxBytes,
        checkCurrent: check
      })
      check()
      if (tree) {
        const entries: Array<{ path: string; type: 'file' | 'directory' }> = []
        const started = Date.now()
        let truncated = false
        let characters = filePath.length + 160
        // Filtering only narrows the listing; .gitignore files are read for rules, never returned.
        const ignore =
          limits.gitignore === true
            ? // The approved directory is the whole scope: nothing above it is probed or read,
              // and each .gitignore is read through the same grant (regular file, no links,
              // GITIGNORE_MAX_BYTES at most).
              await GitIgnoreFilter.create(filePath, filePath, (file) =>
                grants!
                  .read(
                    senderId,
                    scope,
                    {
                      grantId: grant.id,
                      requestId: randomUUID(),
                      relativePath: path.relative(filePath, file).split(path.sep).join('/')
                    },
                    { maxBytes: GITIGNORE_MAX_BYTES }
                  )
                  .then(
                    (read) => (read.truncated || read.document ? undefined : read.content),
                    () => undefined
                  )
              )
            : undefined
        check()
        const walk = async (relativePath: string, depth: number): Promise<void> => {
          check()
          const listed = await grants!.list(
            senderId,
            scope,
            {
              grantId: grant.id,
              requestId: randomUUID(),
              relativePath
            },
            { maxEntries: maxEntries - entries.length }
          )
          check()
          truncated ||= listed.truncated
          for (const entry of listed.entries) {
            check()
            if (entries.length >= maxEntries) {
              truncated = true
              break
            }
            if (limits.hidden === false && entry.name.startsWith('.')) continue
            if (limits.skipCommonDirectories && isAlwaysSkippedDirectory(entry.name)) continue
            const relative = relativePath ? `${relativePath}/${entry.name}` : entry.name
            if (
              ignore &&
              (await ignore.isIgnored(path.join(filePath, relative), entry.kind === 'directory'))
            )
              continue
            check()
            const item = { path: relative, type: entry.kind }
            const size = JSON.stringify(item).length + 1
            if (characters + size > maxChars) {
              truncated = true
              break
            }
            entries.push(item)
            characters += size
            if (entry.kind === 'directory' && depth < maxDepth && entries.length < maxEntries) {
              await walk(relative, depth + 1)
            } else if (entry.kind === 'directory') truncated = true
          }
        }
        await walk('', 0)
        check()
        grants.assertDeliveryAuthorized(senderId, scope, grant.id)
        const results = pattern
          ? entries.filter(
              (entry) =>
                (!limits.filesOnly || entry.type === 'file') &&
                matchesFilesReadGlob(pattern, entry.path)
            )
          : entries
        if (glob && limits.order === 'mtime') {
          // Most recently modified first; a vanished file sorts oldest (KohakuTerrarium glob.py:98-103).
          const mtimes = new Map<string, number>()
          for (const entry of results) {
            check()
            mtimes.set(entry.path, await regularFileMtime(filePath, entry.path))
          }
          check()
          results.sort((a, b) => mtimes.get(b.path)! - mtimes.get(a.path)!)
        }
        const returned = glob ? results.slice(0, maxFiles) : results
        const content = JSON.stringify({
          root: filePath,
          ...(glob ? { pattern } : { path: '.' }),
          entries: returned,
          entryCount: returned.length,
          truncated: truncated || returned.length < results.length,
          nameFiltering: limits.hidden === false || !!limits.skipCommonDirectories || !!ignore,
          linksSkipped: true,
          durationMs: Date.now() - started
        })
        if (
          content.length > maxChars ||
          Buffer.byteLength(content, 'utf8') > AGENT_LOCAL_FILE_LIMITS.returnedBytes
        )
          throw new AgentLocalFileError('TEXT_TOO_LARGE')
        return { content, metadata: { source: 'local-directory', readOnly: true } }
      }
      const result = await grants.read(
        senderId,
        scope,
        {
          grantId: grant.id,
          requestId: randomUUID(),
          relativePath: ''
        },
        { maxBytes }
      )
      check()
      grants.assertDeliveryAuthorized(senderId, scope, grant.id)
      const lineWindow = !json && wantsTextLineWindow(limits)
      if (lineWindow && result.document)
        throw new Error('offset and limit apply only to plain UTF-8 text.')
      const window = lineWindow ? selectTextLines(result.content, limits) : undefined
      if (!json && (window?.content ?? result.content).length > maxChars)
        throw new AgentLocalFileError('TEXT_TOO_LARGE')
      if (window)
        return {
          content: JSON.stringify({
            ...result,
            content: window.content,
            returnedBytes: Buffer.byteLength(window.content, 'utf8'),
            lineOffset: window.lineOffset,
            lineCount: window.lineCount,
            totalLines: window.totalLines,
            totalLinesComplete: true
          }),
          metadata: { source: 'local-file', readOnly: true }
        }
      if (json) {
        let parsed: unknown
        try {
          parsed = JSON.parse(result.content.replace(/^\uFEFF/, ''), (key, value) => {
            if (['__proto__', 'prototype', 'constructor'].includes(key))
              throw new Error('JSON prototype keys are not allowed.')
            return value
          })
        } catch {
          throw new Error('File does not contain valid safe JSON.')
        }
        const selected = selectFilesReadJson(parsed, limits.pointer)
        const bounded = boundFilesReadJson(
          selected,
          Math.max(
            0,
            Math.min(12, Math.floor(Number.isFinite(limits.maxDepth) ? limits.maxDepth! : 12))
          ),
          Math.max(
            1,
            Math.min(
              10000,
              Math.floor(Number.isFinite(limits.maxEntries) ? limits.maxEntries! : 10000)
            )
          ),
          limits.maxStringLength === undefined ? 16384 : maxChars
        )
        const content = JSON.stringify({
          path: filePath,
          pointer: limits.pointer,
          value: bounded.value,
          bytes: result.sizeBytes,
          truncated: bounded.truncated,
          sha256: createHash('sha256').update(result.content).digest('hex')
        })
        if (Buffer.byteLength(content, 'utf8') > AGENT_LOCAL_FILE_LIMITS.responseBytes)
          throw new AgentLocalFileError('TEXT_TOO_LARGE')
        return { content, metadata: { source: 'local-file', readOnly: true } }
      }
      return {
        content: JSON.stringify(result),
        metadata: { source: 'local-file', readOnly: true }
      }
    } catch (error) {
      // The inner grant is revoked for all three events. Preserve the actual outer cause
      // (stop, deadline or navigation), rather than presenting every interruption as a scope change.
      if (controller.signal.aborted) throw controller.signal.reason
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      unwatchSender()
      grants?.revokeSender(senderId)
      documents?.dispose()
      pendingSenders.delete(senderId)
    }
  }
}

/**
 * mtime of a listed file without following links: every component below the approved root is
 * lstat-ed, so a file or directory swapped for a link (or anything not a regular file) after
 * listing sorts as oldest (0) instead of being followed.
 */
export async function regularFileMtime(root: string, relative: string): Promise<number> {
  let current = root
  const parts = relative.split('/')
  try {
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index])
      const stat = await fs.lstat(current)
      const last = index === parts.length - 1
      if (last ? !stat.isFile() : !stat.isDirectory()) return 0
      if (last) return stat.mtimeMs
    }
  } catch {
    // A vanished file sorts oldest (KohakuTerrarium glob.py:98-103).
  }
  return 0
}
