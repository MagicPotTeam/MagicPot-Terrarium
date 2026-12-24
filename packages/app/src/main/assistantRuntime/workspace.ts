import fs from 'fs/promises'
import fsSync from 'fs'
import type { Dirent } from 'fs'
import path from 'path'
import { Config } from '@shared/config/config'
import { getBuildEnv } from '../config/buildEnv'
import { randomUUID } from 'node:crypto'
import {
  acquireMemoryFileBindingLease,
  memoryFileRouteIdentity,
  readMemoryFileBindingRecord,
  type MemoryFileBindingLease
} from './memoryFileBinding'
import { writeJsonFileAtomic } from '../magicAgentRuntime/graph/jsonPersistence'
import { realPath } from '../utils/realPath'
import {
  AssistantWorkspaceAccessMode,
  AssistantWorkspaceGovernanceAction,
  AssistantArtifactRef,
  AssistantContextSnapshot,
  AssistantPinnedContext,
  AssistantPinnedNote,
  AssistantRoute,
  AssistantReusableContextPack,
  AssistantRunOrigin,
  AssistantQualityGateState,
  AssistantTaskContext,
  AssistantTaskContextArtifact,
  AssistantTaskContextRun,
  AssistantTaskGroupAction,
  AssistantTaskGroupState,
  AssistantRunStatus,
  AssistantWorkspaceMeta,
  AssistantWorkspaceState,
  getAssistantSessionKey
} from './types'

const WORKSPACE_ROOT_DIRNAME = 'chat-workspaces'
const WORKSPACE_IDENTITY_DIRNAME = '_workspaces'
const MAX_TASK_CONTEXT_RUNS = 8
const MAX_TASK_CONTEXT_ARTIFACT_IDS = 24
const MAX_TASK_CONTEXT_ARTIFACTS = 12
const MAX_TASK_CONTEXT_TOOL_NAMES = 24
const MAX_PINNED_NOTES = 8
const MAX_WORKSPACE_SHARED_NOTES = 8
const MAX_PROMPT_MEMORY_CHARS = 2000
const MAX_PROMPT_TEXT_CHARS = 400

/**
 * Workspace context is a short-lived task index, not an archive. Keep stale
 * request/response material from surviving indefinitely while preserving an
 * active run that may still need to resume after a restart.
 */
export const ASSISTANT_WORKSPACE_RETENTION = {
  taskContextTtlMs: 7 * 24 * 60 * 60 * 1_000,
  contextSnapshotTtlMs: 7 * 24 * 60 * 60 * 1_000,
  maxTaskContextBytes: 128 * 1024,
  maxContextSnapshotBytes: 32 * 1024
} as const

const ACTIVE_TASK_STATUSES = new Set<AssistantRunStatus>(['queued', 'acknowledged', 'running'])
const QUALITY_GATE_STATUSES = new Set<AssistantQualityGateState['status']>([
  'unknown',
  'pending',
  'passing',
  'warning',
  'failed'
])

const workspaceMetaMutationQueues = new Map<string, Promise<void>>()
const contextSnapshotMutationQueues = new Map<string, Promise<void>>()
const taskContextMutationQueues = new Map<string, Promise<void>>()

const workspaceMetaKey = (workspaceMetaFile: string): string => {
  const absolute = path.resolve(workspaceMetaFile)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

type WorkspaceAuthorityListener = () => void
type WorkspaceAuthorityEntry = {
  generation: number
  publishing: boolean
  listeners: Set<WorkspaceAuthorityListener>
}
const workspaceAuthorityStates = new Map<string, WorkspaceAuthorityEntry>()

const getWorkspaceAuthorityEntry = (workspaceMetaFile: string): WorkspaceAuthorityEntry => {
  const key = workspaceMetaKey(workspaceMetaFile)
  let entry = workspaceAuthorityStates.get(key)
  if (!entry) {
    entry = { generation: 0, publishing: false, listeners: new Set() }
    workspaceAuthorityStates.set(key, entry)
  }
  return entry
}

/** In-memory authority state for a workspace metadata file; synchronous by design. */
export const readAssistantWorkspaceAuthorityState = (
  workspaceMetaFile: string
): { generation: number; publishing: boolean } => {
  const entry = getWorkspaceAuthorityEntry(workspaceMetaFile)
  return { generation: entry.generation, publishing: entry.publishing }
}

/**
 * Subscribes to authority revocations for a metadata file. If the generation already differs
 * from expectedGeneration, or a publication is in progress, revoke is invoked immediately and
 * synchronously (still returning an idempotent unsubscribe). revoke is called at most once.
 */
export const subscribeAssistantWorkspaceAuthority = (
  workspaceMetaFile: string,
  expectedGeneration: number,
  revoke: () => void
): (() => void) => {
  const entry = getWorkspaceAuthorityEntry(workspaceMetaFile)
  let active = true
  const listener = () => {
    if (!active) return
    active = false
    entry.listeners.delete(listener)
    try {
      revoke()
    } catch {
      /* Listener callbacks are isolated. */
    }
  }
  const unsubscribe = () => {
    if (!active) return
    active = false
    entry.listeners.delete(listener)
  }
  if (entry.generation !== expectedGeneration || entry.publishing) {
    listener()
    return unsubscribe
  }
  entry.listeners.add(listener)
  return unsubscribe
}

const routeAuthorityIdentity = (route: unknown): string => {
  if (!route || typeof route !== 'object') return 'null'
  const item = route as Record<string, unknown>
  const text = (value: unknown): string | null =>
    typeof value === 'string' ? value : value === null || value === undefined ? null : String(value)
  return JSON.stringify([
    text(item.channel),
    text(item.scopeType),
    text(item.scopeId),
    text(item.threadId)
  ])
}

const authorityProjectionOf = (meta: AssistantWorkspaceMeta | undefined): string => {
  if (!meta) return 'absent'
  const attachedSessionKeys = Array.from(
    new Set((Array.isArray(meta.attachedSessionKeys) ? meta.attachedSessionKeys : []).map(String))
  ).sort()
  const attachedRoutes = Array.from(
    new Set(
      (Array.isArray(meta.attachedRoutes) ? meta.attachedRoutes : []).map((route) =>
        routeAuthorityIdentity(route)
      )
    )
  ).sort()
  const ownerSessionKey = typeof meta.ownerSessionKey === 'string' ? meta.ownerSessionKey : null
  const ownerRoute = meta.ownerRoute ? routeAuthorityIdentity(meta.ownerRoute) : null
  return JSON.stringify([
    meta.workspaceId ?? '',
    meta.status ?? '',
    meta.accessMode ?? '',
    attachedSessionKeys,
    attachedRoutes,
    ownerSessionKey,
    ownerRoute
  ])
}

const writeWorkspaceMetaWithAuthority = async (
  workspaceMetaFile: string,
  previousMeta: AssistantWorkspaceMeta | undefined,
  next: AssistantWorkspaceMeta
): Promise<void> => {
  const previousProjection = authorityProjectionOf(previousMeta)
  const nextProjection = authorityProjectionOf(next)
  const entry = getWorkspaceAuthorityEntry(workspaceMetaFile)
  if (previousProjection === nextProjection) {
    await writeJsonFileAtomic(workspaceMetaFile, next, workspaceWriteOptions)
    return
  }
  entry.publishing = true
  entry.generation += 1
  for (const listener of Array.from(entry.listeners)) {
    if (!entry.listeners.has(listener)) continue
    try {
      listener()
    } catch {
      /* Listener failures are isolated. */
    }
  }
  try {
    await writeJsonFileAtomic(workspaceMetaFile, next, workspaceWriteOptions)
  } finally {
    // Generation and already-emitted revocations intentionally never roll back.
    entry.publishing = false
  }
}

/**
 * Workspace identity directories use a readable, sanitized name for backwards
 * compatibility. Different IDs can therefore map to the same directory (for
 * example `team/a` and `team_a`). Never treat metadata from a colliding
 * directory as belonging to the requested workspace.
 */
const createWorkspaceIdentityCollisionError = (requestedId: string, persistedId: string): Error =>
  new Error(
    `Workspace identity collision: requested ${JSON.stringify(requestedId)} but found ${JSON.stringify(persistedId)} in the same metadata directory.`
  )

const parseWorkspaceMeta = (
  raw: string,
  expectedWorkspaceId?: string
): AssistantWorkspaceMeta | undefined => {
  try {
    const parsed = JSON.parse(raw) as Partial<AssistantWorkspaceMeta>
    const expected = expectedWorkspaceId ? cleanString(expectedWorkspaceId, 120) : undefined
    const persisted = cleanString(parsed.workspaceId, 120)
    if (expected && persisted && persisted !== expected) {
      throw createWorkspaceIdentityCollisionError(expected, persisted)
    }
    return parsed as AssistantWorkspaceMeta
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Workspace identity collision:')) {
      throw error
    }
    throw error
  }
}

const serializeWorkspaceMetaMutation = async <T>(
  workspaceMetaFile: string,
  mutation: () => Promise<T>
): Promise<T> => {
  const key = workspaceMetaKey(workspaceMetaFile)
  const previous = workspaceMetaMutationQueues.get(key) || Promise.resolve()
  const operation = previous.catch(() => undefined).then(mutation)
  const tail = operation.then(
    () => undefined,
    () => undefined
  )
  workspaceMetaMutationQueues.set(key, tail)

  try {
    return await operation
  } finally {
    if (workspaceMetaMutationQueues.get(key) === tail) {
      workspaceMetaMutationQueues.delete(key)
    }
  }
}

const serializeTaskContextMutation = async <T>(
  taskContextFile: string,
  mutation: () => Promise<T>
): Promise<T> => {
  const key = path.resolve(taskContextFile)
  const previous = taskContextMutationQueues.get(key) || Promise.resolve()
  const operation = previous.catch(() => undefined).then(mutation)
  const tail = operation.then(
    () => undefined,
    () => undefined
  )
  taskContextMutationQueues.set(key, tail)

  try {
    return await operation
  } finally {
    if (taskContextMutationQueues.get(key) === tail) {
      taskContextMutationQueues.delete(key)
    }
  }
}

const sanitizePathSegment = (value: string): string =>
  String(value || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || 'default'

const normalizeQualityGateState = (
  qualityGate?: Partial<AssistantQualityGateState> | null
): AssistantQualityGateState | undefined => {
  const gateId = cleanString(qualityGate?.gateId, 120)
  if (!gateId) return undefined

  const status = cleanString(qualityGate?.status, 32)
  const checks = Array.isArray(qualityGate?.checks)
    ? qualityGate.checks
        .map((check) => {
          const checkId = cleanString(check?.checkId, 120)
          const checkStatus = cleanString(check?.status, 32)
          if (
            !checkId ||
            !checkStatus ||
            !QUALITY_GATE_STATUSES.has(checkStatus as AssistantQualityGateState['status'])
          ) {
            return undefined
          }

          return {
            checkId,
            ...(cleanString(check?.label, 120) ? { label: cleanString(check?.label, 120) } : {}),
            status: checkStatus as AssistantQualityGateState['status'],
            ...(cleanString(check?.detail, 400) ? { detail: cleanString(check?.detail, 400) } : {}),
            updatedAt: Number.isFinite(check?.updatedAt) ? Number(check?.updatedAt) : Date.now()
          }
        })
        .filter((check): check is NonNullable<typeof check> => Boolean(check))
    : []

  return {
    gateId,
    status:
      status && QUALITY_GATE_STATUSES.has(status as AssistantQualityGateState['status'])
        ? (status as AssistantQualityGateState['status'])
        : 'unknown',
    updatedAt: Number.isFinite(qualityGate?.updatedAt)
      ? Number(qualityGate?.updatedAt)
      : Date.now(),
    ...(cleanString(qualityGate?.summary, 400)
      ? { summary: cleanString(qualityGate?.summary, 400) }
      : {}),
    ...(checks.length ? { checks } : {})
  }
}

export const getAssistantWorkspaceBaseDir = (): string => {
  const baseDir = getBuildEnv().pathMap.data
  return path.join(baseDir, WORKSPACE_ROOT_DIRNAME)
}

const getDefaultWorkspaceId = (route: AssistantRoute): string =>
  `workspace-${sanitizePathSegment(getAssistantSessionKey(route))}`

export const getDefaultAssistantWorkspaceId = (route: AssistantRoute): string =>
  getDefaultWorkspaceId(route)

export const isDefaultAssistantWorkspaceId = (
  route: AssistantRoute,
  workspaceId?: string
): boolean => cleanString(workspaceId, 120) === getDefaultWorkspaceId(route)

const getAssistantWorkspaceIdentityDir = (workspaceId: string): string =>
  path.join(
    getAssistantWorkspaceBaseDir(),
    WORKSPACE_IDENTITY_DIRNAME,
    sanitizePathSegment(workspaceId)
  )

export const getAssistantWorkspaceIdentityState = (
  workspaceId: string
): Pick<AssistantWorkspaceState, 'workspaceId' | 'workspaceRootDir' | 'workspaceMetaFile'> => {
  const resolvedWorkspaceId = cleanString(workspaceId, 120) || 'workspace-default'
  const workspaceRootDir = getAssistantWorkspaceIdentityDir(resolvedWorkspaceId)
  return {
    workspaceId: resolvedWorkspaceId,
    workspaceRootDir,
    workspaceMetaFile: path.join(workspaceRootDir, 'workspace.json')
  }
}

export const getAssistantWorkspaceState = (
  route: AssistantRoute,
  workspaceId?: string
): AssistantWorkspaceState => {
  const sessionKey = getAssistantSessionKey(route)
  const rootDir = path.join(getAssistantWorkspaceBaseDir(), sanitizePathSegment(sessionKey))
  const resolvedWorkspaceId = cleanString(workspaceId, 120) || getDefaultWorkspaceId(route)
  const workspaceRootDir = getAssistantWorkspaceIdentityDir(resolvedWorkspaceId)
  const memoryDir = path.join(rootDir, 'memory')
  const dateToken = new Date().toISOString().slice(0, 10)

  return {
    workspaceId: resolvedWorkspaceId,
    workspaceRootDir,
    workspaceMetaFile: path.join(workspaceRootDir, 'workspace.json'),
    rootDir,
    memoryDir,
    memoryFile: path.join(memoryDir, `${dateToken}.md`),
    contextFile: path.join(rootDir, 'context.json'),
    taskContextFile: path.join(rootDir, 'task-context.json'),
    pinnedContextFile: path.join(rootDir, 'pinned-context.json')
  }
}

export const ensureAssistantWorkspaceState = async (
  route: AssistantRoute,
  workspaceId?: string
): Promise<AssistantWorkspaceState> => {
  const workspace = getAssistantWorkspaceState(route, workspaceId)
  await fs.mkdir(workspace.memoryDir, { recursive: true })
  await fs.mkdir(workspace.workspaceRootDir, { recursive: true })
  return workspace
}

// Antivirus and the search indexer can briefly hold these files open on Windows; retry the
// atomic rename with the shared bounded policy, never an in-place overwrite.
const workspaceWriteOptions = { retryWindowsRename: true } as const

export const createManagedFirstRunWorkspace = async (
  workspace: AssistantWorkspaceState,
  route: AssistantRoute
): Promise<void> => {
  // First-run writes share the per-file mutation queue and authority publication flow. Only the
  // actual runtime's freshly prepared namespace uses this path; never adopt existing metadata.
  await serializeWorkspaceMetaMutation(workspace.workspaceMetaFile, async () => {
    await fs.mkdir(path.dirname(workspace.rootDir), { recursive: true })
    await fs.mkdir(workspace.rootDir)
    await fs.mkdir(workspace.memoryDir)
    await fs.mkdir(path.dirname(workspace.workspaceRootDir), { recursive: true })
    await fs.mkdir(workspace.workspaceRootDir)
    const now = Date.now()
    const sessionKey = getAssistantSessionKey(route)
    const next: AssistantWorkspaceMeta = {
      workspaceId: workspace.workspaceId,
      createdAt: now,
      updatedAt: now,
      status: 'active',
      accessMode: 'private',
      attachedSessionKeys: [sessionKey],
      attachedRoutes: [route],
      ownerSessionKey: sessionKey,
      ownerRoute: route
    }
    // The prior projection of a brand-new first-run workspace is treated as absent, so this
    // always advances the generation once.
    await writeWorkspaceMetaWithAuthority(workspace.workspaceMetaFile, undefined, next)
  })
}

export const buildAssistantContextSnapshot = (
  route: AssistantRoute,
  config: Config,
  workspaceId?: string
): AssistantContextSnapshot => ({
  clientId: config.client_id,
  sessionKey: getAssistantSessionKey(route),
  workspaceId: cleanString(workspaceId, 120) || getDefaultWorkspaceId(route),
  route,
  generatedAt: Date.now(),
  workflowDir: config.workflow_dir,
  outputDir: config.output_dir,
  downloadDir: config.download_dir,
  useRemoteComfyUI: Boolean(config.use_remote_comfyui),
  useRemoteLLM: Boolean(config.use_remote_llm),
  localLLMServerEnabled: Boolean(config.local_llm_server_config?.enable_server)
})

const serializeContextMutation = async <T>(
  contextFile: string,
  operation: () => Promise<T>
): Promise<T> => {
  const absolute = path.resolve(contextFile),
    key = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const previous = contextSnapshotMutationQueues.get(key) ?? Promise.resolve(),
    next = previous.catch(() => undefined).then(operation)
  const tail = next.then(
    () => undefined,
    () => undefined
  )
  contextSnapshotMutationQueues.set(key, tail)
  try {
    return await next
  } finally {
    if (contextSnapshotMutationQueues.get(key) === tail) contextSnapshotMutationQueues.delete(key)
  }
}
const withMemoryBindingLease = async <T>(
  workspace: { rootDir: string },
  operation: (lease: MemoryFileBindingLease) => Promise<T>
): Promise<T> => {
  const lease = acquireMemoryFileBindingLease(workspace)
  try {
    const result = await operation(lease)
    lease.release()
    return result
  } catch (error) {
    try {
      if ((error as NodeJS.ErrnoException).code === 'TOOL_EXECUTION_OUTCOME_UNKNOWN')
        lease.abandon()
      else lease.release()
    } catch (cleanup) {
      throw Object.assign(
        new Error('Memory binding mutation/cleanup requires review.', {
          cause: new AggregateError([error, cleanup])
        }),
        { code: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' }
      )
    }
    throw error
  }
}
const invalidateMemoryBinding = (
  workspace: { rootDir: string },
  lease: MemoryFileBindingLease
): void => {
  const prior = readMemoryFileBindingRecord(workspace)
  lease.setRecord({
    present: false,
    ...(prior?.routeIdentity ? { routeIdentity: prior.routeIdentity } : {}),
    ...(prior?.workspaceId ? { workspaceId: prior.workspaceId } : {})
  })
}

export const persistAssistantContextSnapshot = async (
  workspace: AssistantWorkspaceState,
  snapshot: AssistantContextSnapshot
): Promise<void> => {
  const captured = structuredClone(snapshot)
  return serializeContextMutation(workspace.contextFile, async () => {
    await fs.mkdir(workspace.rootDir, { recursive: true })
    return withMemoryBindingLease(workspace, async (lease) => {
      let prior: Partial<AssistantContextSnapshot> | undefined
      try {
        const stat = await fs.lstat(workspace.contextFile)
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size > ASSISTANT_WORKSPACE_RETENTION.maxContextSnapshotBytes
        )
          throw new Error('Invalid MAIN workspace context binding.')
        prior = JSON.parse(await fs.readFile(workspace.contextFile, 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const record = readMemoryFileBindingRecord(workspace),
        routeIdentity = memoryFileRouteIdentity(captured.route)
      const unchanged =
        prior?.route &&
        JSON.stringify(memoryFileRouteIdentity(prior.route)) === JSON.stringify(routeIdentity) &&
        prior.workspaceId === captured.workspaceId
      const sameRecord =
        record?.present &&
        JSON.stringify(record.routeIdentity) === JSON.stringify(routeIdentity) &&
        record.workspaceId === captured.workspaceId &&
        record.revision === prior?.memoryBindingRevision
      const revision = unchanged && sameRecord ? record.revision : randomUUID()
      // Hold the cross-MAIN lease across context publication and the independent
      // incarnation. A crash in between leaves the lease for explicit review.
      await writeJsonFileAtomic(
        workspace.contextFile,
        { ...captured, memoryBindingRevision: revision },
        workspaceWriteOptions
      )
      lease.setRecord({ present: true, routeIdentity, workspaceId: captured.workspaceId }, revision)
    })
  })
}

export const readAssistantWorkspaceMeta = async (
  workspace: Pick<AssistantWorkspaceState, 'workspaceId' | 'workspaceMetaFile'>
): Promise<AssistantWorkspaceMeta | undefined> => {
  const raw = await readOptionalTextFile(workspace.workspaceMetaFile)
  if (!raw) return undefined

  try {
    return parseWorkspaceMeta(raw, workspace.workspaceId)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Workspace identity collision:')) {
      throw error
    }
    console.warn('[AssistantWorkspace] Failed to parse workspace metadata:', error)
    return undefined
  }
}

export const readAssistantWorkspaceMetaById = async (
  workspaceId: string
): Promise<AssistantWorkspaceMeta | undefined> => {
  const workspace = getAssistantWorkspaceIdentityState(workspaceId)
  const raw = await readOptionalTextFile(workspace.workspaceMetaFile)
  if (!raw) return undefined

  try {
    return parseWorkspaceMeta(raw, workspace.workspaceId)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Workspace identity collision:')) {
      throw error
    }
    console.warn('[AssistantWorkspace] Failed to parse workspace metadata by id:', error)
    return undefined
  }
}

export const listAssistantWorkspaceMetas = async (
  limit?: number
): Promise<AssistantWorkspaceMeta[]> => {
  const identityRoot = path.join(getAssistantWorkspaceBaseDir(), WORKSPACE_IDENTITY_DIRNAME)
  let entries: Dirent[]
  try {
    entries = await fs.readdir(identityRoot, { withFileTypes: true })
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err?.code === 'ENOENT') return []
    throw error
  }

  const metas = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const raw = await readOptionalTextFile(
          path.join(identityRoot, entry.name, 'workspace.json')
        )
        if (!raw) return undefined
        try {
          const parsed = parseWorkspaceMeta(raw)
          if (!parsed?.workspaceId || sanitizePathSegment(parsed.workspaceId) !== entry.name) {
            return undefined
          }
          return parsed
        } catch (error) {
          console.warn('[AssistantWorkspace] Failed to parse workspace metadata entry:', error)
          return undefined
        }
      })
  )

  const normalized = metas
    .filter((meta): meta is AssistantWorkspaceMeta => Boolean(meta?.workspaceId))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))

  if (!Number.isFinite(limit) || !limit || limit <= 0) {
    return normalized
  }

  return normalized.slice(0, Math.trunc(Number(limit)))
}

export const ensureAssistantWorkspaceBinding = async (
  workspace: AssistantWorkspaceState,
  route: AssistantRoute,
  options?: {
    accessMode?: AssistantWorkspaceAccessMode
  }
): Promise<AssistantWorkspaceMeta> =>
  serializeWorkspaceMetaMutation(workspace.workspaceMetaFile, async () => {
    const existing = await readAssistantWorkspaceMeta(workspace)
    const now = Date.now()
    const sessionKey = getAssistantSessionKey(route)
    const accessMode: AssistantWorkspaceAccessMode =
      options?.accessMode ||
      existing?.accessMode ||
      (isDefaultAssistantWorkspaceId(route, workspace.workspaceId) ? 'private' : 'shared')
    const ownerSessionKey = cleanString(existing?.ownerSessionKey, 200) || sessionKey
    const ownerRoute = existing?.ownerRoute || route
    const foreignAttachedSessionKeys = (existing?.attachedSessionKeys || []).filter(
      (key) => key !== ownerSessionKey
    )
    if (accessMode === 'private' && ownerSessionKey !== sessionKey) {
      throw new Error(
        `Workspace ${workspace.workspaceId} is private to ${ownerSessionKey}. Reattach its owner route with accessMode "shared" before attaching a different route.`
      )
    }
    if (accessMode === 'private' && foreignAttachedSessionKeys.length > 0) {
      throw new Error(
        `Workspace ${workspace.workspaceId} cannot become private while other routes remain attached. Detach the other routes first.`
      )
    }
    const attachedSessionKeys = Array.from(
      new Set(
        accessMode === 'private'
          ? [ownerSessionKey]
          : [...(existing?.attachedSessionKeys || []), sessionKey]
      )
    )
    const routeKeys = new Set<string>()
    const attachedRoutes =
      accessMode === 'private'
        ? [ownerRoute]
        : [...(existing?.attachedRoutes || []), route].filter((candidate) => {
            const key = getAssistantSessionKey(candidate)
            if (routeKeys.has(key)) return false
            routeKeys.add(key)
            return true
          })
    const next: AssistantWorkspaceMeta = {
      workspaceId: workspace.workspaceId,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      status: 'active',
      accessMode,
      attachedSessionKeys,
      attachedRoutes,
      ownerSessionKey,
      ownerRoute,
      ...(cleanString(existing?.title, 160) ? { title: cleanString(existing?.title, 160) } : {}),
      ...(cleanString(existing?.description, 600)
        ? { description: cleanString(existing?.description, 600) }
        : {}),
      ...(Array.isArray(existing?.sharedNotes) && existing?.sharedNotes.length
        ? {
            sharedNotes: dedupeStrings(
              existing.sharedNotes.map((note) => cleanString(note, MAX_PROMPT_TEXT_CHARS)),
              MAX_WORKSPACE_SHARED_NOTES
            )
          }
        : {})
    }

    await writeWorkspaceMetaWithAuthority(workspace.workspaceMetaFile, existing, next)
    return next
  })

export const manageAssistantWorkspaceGovernance = async (
  workspace: Pick<AssistantWorkspaceState, 'workspaceId' | 'workspaceMetaFile'>,
  route: AssistantRoute,
  action: AssistantWorkspaceGovernanceAction
): Promise<AssistantWorkspaceMeta> =>
  serializeWorkspaceMetaMutation(workspace.workspaceMetaFile, async () => {
    const existing = await readAssistantWorkspaceMetaById(workspace.workspaceId)
    if (!existing) {
      throw new Error(
        `Workspace ${workspace.workspaceId} has no recorded governance metadata yet. Attach it before managing policy.`
      )
    }

    const sessionKey = getAssistantSessionKey(route)
    const ownerSessionKey = cleanString(existing.ownerSessionKey, 200) || sessionKey
    const ownerRoute = existing.ownerRoute || route

    if (ownerSessionKey !== sessionKey) {
      throw new Error(
        `Only the workspace owner (${ownerSessionKey}) can ${action} workspace ${workspace.workspaceId}.`
      )
    }

    const attachedSessionKeys = Array.from(new Set(existing.attachedSessionKeys || []))
    const attachedRoutes = (existing.attachedRoutes || []).filter(Boolean)
    const foreignAttachedSessionKeys = attachedSessionKeys.filter((key) => key !== ownerSessionKey)

    const next: AssistantWorkspaceMeta = {
      workspaceId: workspace.workspaceId,
      createdAt: existing.createdAt || Date.now(),
      updatedAt: Date.now(),
      status: existing.status || (attachedSessionKeys.length > 0 ? 'active' : 'archived'),
      accessMode: existing.accessMode || 'shared',
      attachedSessionKeys,
      attachedRoutes,
      ownerSessionKey,
      ownerRoute,
      ...(existing.archivedAt !== undefined ? { archivedAt: existing.archivedAt } : {}),
      ...(cleanString(existing.title, 160) ? { title: cleanString(existing.title, 160) } : {}),
      ...(cleanString(existing.description, 600)
        ? { description: cleanString(existing.description, 600) }
        : {}),
      ...(Array.isArray(existing.sharedNotes) && existing.sharedNotes.length
        ? {
            sharedNotes: dedupeStrings(
              existing.sharedNotes.map((note) => cleanString(note, MAX_PROMPT_TEXT_CHARS)),
              MAX_WORKSPACE_SHARED_NOTES
            )
          }
        : {})
    }

    switch (action) {
      case 'share':
        next.accessMode = 'shared'
        break
      case 'privatize':
        if (foreignAttachedSessionKeys.length > 0) {
          throw new Error(
            `Workspace ${workspace.workspaceId} cannot become private while other routes remain attached. Detach the other routes first.`
          )
        }
        next.accessMode = 'private'
        next.attachedSessionKeys = attachedSessionKeys.includes(ownerSessionKey)
          ? [ownerSessionKey]
          : []
        next.attachedRoutes = attachedRoutes.filter(
          (candidate) => getAssistantSessionKey(candidate) === ownerSessionKey
        )
        if (next.attachedSessionKeys.length > 0 && next.attachedRoutes.length === 0) {
          next.attachedRoutes = [ownerRoute]
        }
        break
      case 'archive':
        if (attachedSessionKeys.length > 0) {
          throw new Error(
            `Workspace ${workspace.workspaceId} cannot be archived while routes remain attached. Detach the routes first.`
          )
        }
        next.status = 'archived'
        next.archivedAt = Date.now()
        break
      case 'revive':
        next.status = 'active'
        delete next.archivedAt
        break
    }

    await writeWorkspaceMetaWithAuthority(workspace.workspaceMetaFile, existing, next)
    return next
  })

export const detachAssistantWorkspaceBinding = async (
  workspaceId: string,
  route: AssistantRoute
): Promise<AssistantWorkspaceMeta | undefined> => {
  const normalizedWorkspaceId = cleanString(workspaceId, 120)
  if (!normalizedWorkspaceId) return undefined

  const workspace = getAssistantWorkspaceIdentityState(normalizedWorkspaceId)
  return serializeWorkspaceMetaMutation(workspace.workspaceMetaFile, async () => {
    const existing = await readAssistantWorkspaceMetaById(normalizedWorkspaceId)
    if (!existing) return undefined

    const sessionKey = getAssistantSessionKey(route)
    const attachedSessionKeys = (existing.attachedSessionKeys || []).filter(
      (key) => key !== sessionKey
    )
    const attachedRoutes = (existing.attachedRoutes || []).filter(
      (candidate) => getAssistantSessionKey(candidate) !== sessionKey
    )
    const archivedAt = attachedSessionKeys.length === 0 ? Date.now() : undefined
    const next: AssistantWorkspaceMeta = {
      workspaceId: normalizedWorkspaceId,
      createdAt: existing.createdAt || Date.now(),
      updatedAt: Date.now(),
      status: attachedSessionKeys.length === 0 ? 'archived' : 'active',
      accessMode: existing.accessMode || 'shared',
      attachedSessionKeys,
      attachedRoutes,
      ...(cleanString(existing.ownerSessionKey, 200)
        ? { ownerSessionKey: cleanString(existing.ownerSessionKey, 200) }
        : {}),
      ...(existing.ownerRoute ? { ownerRoute: existing.ownerRoute } : {}),
      ...(archivedAt !== undefined ? { archivedAt } : {}),
      ...(cleanString(existing.title, 160) ? { title: cleanString(existing.title, 160) } : {}),
      ...(cleanString(existing.description, 600)
        ? { description: cleanString(existing.description, 600) }
        : {}),
      ...(Array.isArray(existing.sharedNotes) && existing.sharedNotes.length
        ? {
            sharedNotes: dedupeStrings(
              existing.sharedNotes.map((note) => cleanString(note, MAX_PROMPT_TEXT_CHARS)),
              MAX_WORKSPACE_SHARED_NOTES
            )
          }
        : {})
    }

    await writeWorkspaceMetaWithAuthority(workspace.workspaceMetaFile, existing, next)
    return next
  })
}

export const updateAssistantWorkspaceMeta = async (
  workspace: Pick<AssistantWorkspaceState, 'workspaceId' | 'workspaceMetaFile'>,
  updates: {
    title?: string
    description?: string
    setSharedNotes?: string[]
    appendSharedNote?: string
    accessMode?: AssistantWorkspaceAccessMode
  }
): Promise<AssistantWorkspaceMeta> =>
  serializeWorkspaceMetaMutation(workspace.workspaceMetaFile, async () => {
    const existing = await readAssistantWorkspaceMetaById(workspace.workspaceId)
    if (updates.accessMode === 'private' && new Set(existing?.attachedSessionKeys || []).size > 1) {
      throw new Error(
        `Workspace ${workspace.workspaceId} cannot become private while other routes remain attached. Detach the other routes first.`
      )
    }
    const nextSharedNotes = dedupeStrings(
      [
        ...(updates.setSharedNotes || existing?.sharedNotes || []).map((note) =>
          cleanString(note, MAX_PROMPT_TEXT_CHARS)
        ),
        cleanString(updates.appendSharedNote, MAX_PROMPT_TEXT_CHARS)
      ],
      MAX_WORKSPACE_SHARED_NOTES
    )

    const next: AssistantWorkspaceMeta = {
      workspaceId: workspace.workspaceId,
      createdAt: existing?.createdAt || Date.now(),
      updatedAt: Date.now(),
      status:
        (existing?.attachedSessionKeys?.length || 0) > 0
          ? 'active'
          : existing?.status === 'archived'
            ? 'archived'
            : 'active',
      accessMode:
        updates.accessMode ||
        existing?.accessMode ||
        (existing?.attachedSessionKeys?.length === 1 ? 'private' : 'shared'),
      attachedSessionKeys: existing?.attachedSessionKeys || [],
      attachedRoutes: existing?.attachedRoutes || [],
      ...(cleanString(existing?.ownerSessionKey, 200)
        ? { ownerSessionKey: cleanString(existing?.ownerSessionKey, 200) }
        : {}),
      ...(existing?.ownerRoute ? { ownerRoute: existing.ownerRoute } : {}),
      ...(existing?.status === 'archived' && existing?.archivedAt !== undefined
        ? { archivedAt: existing.archivedAt }
        : {}),
      ...(cleanString(updates.title, 160) || cleanString(existing?.title, 160)
        ? { title: cleanString(updates.title, 160) || cleanString(existing?.title, 160) }
        : {}),
      ...(cleanString(updates.description, 600) || cleanString(existing?.description, 600)
        ? {
            description:
              cleanString(updates.description, 600) || cleanString(existing?.description, 600)
          }
        : {}),
      ...(nextSharedNotes.length ? { sharedNotes: nextSharedNotes } : {})
    }

    await writeWorkspaceMetaWithAuthority(workspace.workspaceMetaFile, existing, next)
    return next
  })

export const appendAssistantMemoryLog = async (
  workspace: AssistantWorkspaceState,
  entry: {
    title: string
    requestText?: string
    responseText?: string
    status: string
    profileId?: string
  }
): Promise<void> => {
  await fs.mkdir(workspace.memoryDir, { recursive: true })
  const lines = [
    `## ${new Date().toISOString()}`,
    `- Title: ${entry.title}`,
    `- Status: ${entry.status}`,
    ...(entry.profileId ? [`- Profile: ${entry.profileId}`] : []),
    ...(entry.requestText ? [`- Request: ${entry.requestText}`] : []),
    ...(entry.responseText ? [`- Response: ${entry.responseText}`] : []),
    ''
  ]
  await fs.appendFile(workspace.memoryFile, `${lines.join('\n')}\n`, 'utf8')
}

const readOptionalTextFile = async (filePath: string): Promise<string | undefined> => {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const trimmed = raw.trim()
    return trimmed || undefined
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err?.code === 'ENOENT') return undefined
    throw error
  }
}

const readBoundedTextFile = async (
  filePath: string,
  maxBytes: number
): Promise<string | undefined> => {
  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile()) return undefined
    if (stat.size > maxBytes) {
      await fs.rm(filePath, { force: true })
      return undefined
    }
    return readOptionalTextFile(filePath)
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    if (err?.code === 'ENOENT') return undefined
    throw error
  }
}

const removeExpiredOrOversizedFile = async (filePath: string): Promise<void> => {
  await fs.rm(filePath, { force: true }).catch((error: NodeJS.ErrnoException) => {
    if (error?.code !== 'ENOENT') throw error
  })
}

// Older persisted fixtures used small relative counters rather than epoch ms.
// Keep those records readable while enforcing TTL for real wall-clock values.
const MIN_PLAUSIBLE_EPOCH_MS = Date.UTC(2000, 0, 1)

const isFreshEnough = (updatedAt: number, ttlMs: number, now = Date.now()): boolean =>
  Number.isFinite(updatedAt) && (updatedAt < MIN_PLAUSIBLE_EPOCH_MS || updatedAt >= now - ttlMs)

const hasActiveTask = (taskContext: AssistantTaskContext): boolean =>
  ACTIVE_TASK_STATUSES.has(taskContext.latestStatus as AssistantRunStatus) ||
  taskContext.recentRuns.some((run) => ACTIVE_TASK_STATUSES.has(run.status)) ||
  taskContext.taskGroup?.status === 'running' ||
  taskContext.taskGroup?.status === 'waiting-approval'

const cleanString = (
  value?: string | null,
  maxLength = MAX_PROMPT_TEXT_CHARS
): string | undefined => {
  const normalized = String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!normalized) return undefined
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 3)}...` : normalized
}

const dedupeStrings = (values: Array<string | undefined>, limit: number): string[] => {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const normalized = cleanString(value, 200)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
    if (result.length >= limit) break
  }
  return result
}

export const normalizeArtifactLineage = (
  lineage?: Partial<AssistantArtifactRef['lineage']> | null
): AssistantArtifactRef['lineage'] | undefined => {
  if (!lineage) return undefined

  const taskGroupId = cleanString(lineage.taskGroupId, 120)
  const taskGroupAction = cleanString(lineage.taskGroupAction, 32) as
    AssistantTaskGroupAction | undefined
  const workspaceRunId = cleanString(lineage.workspaceRunId, 120)
  const workspaceId = cleanString(lineage.workspaceId, 120)
  const rootRunId = cleanString(lineage.rootRunId, 120)
  const parentArtifactId = cleanString(lineage.parentArtifactId, 120)

  if (
    !taskGroupId &&
    !taskGroupAction &&
    !workspaceRunId &&
    !workspaceId &&
    !rootRunId &&
    !parentArtifactId
  ) {
    return undefined
  }

  return {
    ...(taskGroupId ? { taskGroupId } : {}),
    ...(taskGroupAction ? { taskGroupAction } : {}),
    ...(workspaceRunId ? { workspaceRunId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(rootRunId ? { rootRunId } : {}),
    ...(parentArtifactId ? { parentArtifactId } : {})
  }
}

export const normalizeTaskGroupState = (
  taskGroup?: Partial<AssistantTaskGroupState> | null
): AssistantTaskGroupState | undefined => {
  const taskGroupId = cleanString(taskGroup?.taskGroupId, 120)
  if (!taskGroupId) return undefined

  const status = cleanString(taskGroup?.status, 32)
  const approvedBy = cleanString(taskGroup?.approvedBy, 120)
  const exportTarget = cleanString(taskGroup?.exportTarget, 400)
  const workspaceRunId = cleanString(taskGroup?.workspaceRunId, 120)
  const rootRunId = cleanString(taskGroup?.rootRunId, 120)
  const approvedAt = Number.isFinite(taskGroup?.approvedAt)
    ? Number(taskGroup?.approvedAt)
    : undefined
  const exportedAt = Number.isFinite(taskGroup?.exportedAt)
    ? Number(taskGroup?.exportedAt)
    : undefined
  const exportArtifactIds = Array.isArray(taskGroup?.exportArtifactIds)
    ? dedupeStrings(taskGroup.exportArtifactIds, MAX_TASK_CONTEXT_ARTIFACT_IDS)
    : []
  const updatedAt = Number.isFinite(taskGroup?.updatedAt)
    ? Number(taskGroup?.updatedAt)
    : Date.now()
  const qualityGate =
    normalizeQualityGateState(taskGroup?.qualityGate) ||
    normalizeQualityGateState({
      gateId: `${taskGroupId}:quality-gate`,
      status:
        status && ['approved', 'exported'].includes(status)
          ? 'passing'
          : status === 'cancelled'
            ? 'failed'
            : status === 'running'
              ? 'pending'
              : 'unknown',
      updatedAt,
      ...(cleanString(taskGroup?.title, 160)
        ? { summary: `${cleanString(taskGroup?.title, 160)} quality gate` }
        : {}),
      checks: [
        {
          checkId: `${taskGroupId}:status`,
          ...(cleanString(taskGroup?.title, 160)
            ? { label: cleanString(taskGroup?.title, 160) }
            : {}),
          status:
            status && ['approved', 'exported'].includes(status)
              ? 'passing'
              : status === 'cancelled'
                ? 'failed'
                : status === 'running'
                  ? 'pending'
                  : 'unknown',
          ...(cleanString(taskGroup?.description, 600)
            ? { detail: cleanString(taskGroup?.description, 600) }
            : {}),
          updatedAt
        }
      ]
    })
  return {
    taskGroupId,
    ...(cleanString(taskGroup?.title, 160) ? { title: cleanString(taskGroup?.title, 160) } : {}),
    ...(cleanString(taskGroup?.description, 600)
      ? { description: cleanString(taskGroup?.description, 600) }
      : {}),
    status:
      status &&
      ['draft', 'running', 'waiting-approval', 'approved', 'exported', 'cancelled'].includes(status)
        ? (status as AssistantTaskGroupState['status'])
        : 'draft',
    ...(taskGroup?.progress
      ? {
          progress: {
            ...(Number.isFinite(taskGroup.progress.completed)
              ? { completed: Number(taskGroup.progress.completed) }
              : {}),
            ...(Number.isFinite(taskGroup.progress.total)
              ? { total: Number(taskGroup.progress.total) }
              : {}),
            ...(Number.isFinite(taskGroup.progress.percent)
              ? { percent: Number(taskGroup.progress.percent) }
              : {}),
            ...(cleanString(taskGroup.progress.label, 160)
              ? { label: cleanString(taskGroup.progress.label, 160) }
              : {}),
            updatedAt: Number.isFinite(taskGroup.progress.updatedAt)
              ? Number(taskGroup.progress.updatedAt)
              : Date.now()
          }
        }
      : {}),
    ...(approvedAt !== undefined ? { approvedAt } : {}),
    ...(approvedBy ? { approvedBy } : {}),
    ...(exportedAt !== undefined ? { exportedAt } : {}),
    ...(exportTarget ? { exportTarget } : {}),
    ...(exportArtifactIds.length ? { exportArtifactIds } : {}),
    ...(workspaceRunId ? { workspaceRunId } : {}),
    ...(rootRunId ? { rootRunId } : {}),
    qualityGate,
    updatedAt
  }
}

const normalizeTaskContextArtifact = (
  artifact?: Partial<AssistantTaskContextArtifact> | Partial<AssistantArtifactRef> | null
): AssistantTaskContextArtifact | undefined => {
  const artifactId = cleanString(artifact?.artifactId, 120)
  const runId = cleanString(artifact?.runId, 120)
  const kind = cleanString(artifact?.kind, 32) as AssistantTaskContextArtifact['kind'] | undefined
  const source = cleanString(artifact?.source, 32) as
    AssistantTaskContextArtifact['source'] | undefined

  if (!artifactId || !runId || !kind || !source) return undefined

  return {
    artifactId,
    runId,
    kind,
    ...(cleanString(artifact?.url, 400) ? { url: cleanString(artifact?.url, 400) } : {}),
    ...(cleanString(artifact?.mimeType, 120)
      ? { mimeType: cleanString(artifact?.mimeType, 120) }
      : {}),
    ...(cleanString(artifact?.fileName, 160)
      ? { fileName: cleanString(artifact?.fileName, 160) }
      : {}),
    createdAt: Number.isFinite(artifact?.createdAt) ? Number(artifact?.createdAt) : Date.now(),
    source,
    ...(artifact?.lineage ? { lineage: normalizeArtifactLineage(artifact.lineage) } : {})
  }
}

const dedupeArtifacts = (
  artifacts: Array<Partial<AssistantTaskContextArtifact> | Partial<AssistantArtifactRef> | null>,
  limit: number
): AssistantTaskContextArtifact[] => {
  const seen = new Set<string>()
  const result: AssistantTaskContextArtifact[] = []

  for (const artifact of artifacts) {
    const normalized = normalizeTaskContextArtifact(artifact)
    if (!normalized || seen.has(normalized.artifactId)) continue
    seen.add(normalized.artifactId)
    result.push(normalized)
    if (result.length >= limit) break
  }

  return result
}

const normalizePinnedNote = (
  note?: Partial<AssistantPinnedNote> | null
): AssistantPinnedNote | undefined => {
  const noteId = cleanString(note?.noteId, 120)
  const text = cleanString(note?.text, MAX_PROMPT_TEXT_CHARS)

  if (!noteId || !text) return undefined

  return {
    noteId,
    text,
    createdAt: Number.isFinite(note?.createdAt) ? Number(note?.createdAt) : Date.now(),
    updatedAt: Number.isFinite(note?.updatedAt) ? Number(note?.updatedAt) : Date.now()
  }
}

const normalizePinnedContext = (
  route: AssistantRoute,
  pinnedContext?: Partial<AssistantPinnedContext> | null
): AssistantPinnedContext => {
  const sessionKey = getAssistantSessionKey(route)
  const notes = Array.isArray(pinnedContext?.notes)
    ? pinnedContext.notes
        .map((note) => normalizePinnedNote(note))
        .filter((note): note is AssistantPinnedNote => Boolean(note))
        .slice(0, MAX_PINNED_NOTES)
    : []

  return {
    sessionKey,
    route,
    createdAt: Number.isFinite(pinnedContext?.createdAt)
      ? Number(pinnedContext?.createdAt)
      : Date.now(),
    updatedAt: Number.isFinite(pinnedContext?.updatedAt)
      ? Number(pinnedContext?.updatedAt)
      : Date.now(),
    notes
  }
}

export const readAssistantMemoryPreview = async (
  workspace: AssistantWorkspaceState
): Promise<string | undefined> => {
  return readOptionalTextFile(workspace.memoryFile)
}

export const readAssistantMemoryPreviewFromFile = async (
  memoryFile: string
): Promise<string | undefined> => readOptionalTextFile(memoryFile)

const normalizeTaskContext = (
  route: AssistantRoute,
  taskContext?: Partial<AssistantTaskContext> | null
): AssistantTaskContext => {
  const sessionKey = getAssistantSessionKey(route)
  const recentRuns = Array.isArray(taskContext?.recentRuns)
    ? taskContext.recentRuns
        .filter((run): run is AssistantTaskContextRun => Boolean(run?.runId))
        .slice(0, MAX_TASK_CONTEXT_RUNS)
    : []

  return {
    sessionKey,
    workspaceId: cleanString(taskContext?.workspaceId, 120) || getDefaultWorkspaceId(route),
    route,
    createdAt: Number.isFinite(taskContext?.createdAt)
      ? Number(taskContext?.createdAt)
      : Date.now(),
    updatedAt: Number.isFinite(taskContext?.updatedAt)
      ? Number(taskContext?.updatedAt)
      : Date.now(),
    latestStatus: taskContext?.latestStatus,
    latestProfileId: cleanString(taskContext?.latestProfileId),
    latestRequestText: cleanString(taskContext?.latestRequestText),
    latestResponseText: cleanString(taskContext?.latestResponseText),
    latestErrorMessage: cleanString(taskContext?.latestErrorMessage),
    recentArtifactIds: dedupeStrings(
      taskContext?.recentArtifactIds || [],
      MAX_TASK_CONTEXT_ARTIFACT_IDS
    ),
    recentArtifacts: dedupeArtifacts(
      taskContext?.recentArtifacts || [],
      MAX_TASK_CONTEXT_ARTIFACTS
    ),
    recentToolNames: dedupeStrings(taskContext?.recentToolNames || [], MAX_TASK_CONTEXT_TOOL_NAMES),
    ...(taskContext?.taskGroup
      ? { taskGroup: normalizeTaskGroupState(taskContext.taskGroup) }
      : {}),
    recentRuns: recentRuns.map((run) => ({
      runId: run.runId,
      workspaceId:
        cleanString((run as { workspaceId?: string } | undefined)?.workspaceId, 120) ||
        getDefaultWorkspaceId(route),
      status: run.status as AssistantRunStatus,
      runOrigin:
        (cleanString(
          (run as { runOrigin?: string } | undefined)?.runOrigin,
          32
        ) as AssistantRunOrigin) || 'new',
      updatedAt: Number.isFinite(run.updatedAt) ? Number(run.updatedAt) : Date.now(),
      rootRunId:
        cleanString((run as { rootRunId?: string } | undefined)?.rootRunId, 120) || run.runId,
      ...(cleanString((run as { parentRunId?: string } | undefined)?.parentRunId, 120)
        ? {
            parentRunId: cleanString(
              (run as { parentRunId?: string } | undefined)?.parentRunId,
              120
            )
          }
        : {}),
      ...(cleanString((run as { resumeSourceRunId?: string } | undefined)?.resumeSourceRunId, 120)
        ? {
            resumeSourceRunId: cleanString(
              (run as { resumeSourceRunId?: string } | undefined)?.resumeSourceRunId,
              120
            )
          }
        : {}),
      ...(Number.isFinite((run as { resumeAttempt?: number } | undefined)?.resumeAttempt)
        ? {
            resumeAttempt: Number((run as { resumeAttempt?: number } | undefined)?.resumeAttempt)
          }
        : {}),
      ...(cleanString((run as { resumeMode?: string } | undefined)?.resumeMode, 32)
        ? {
            resumeMode: cleanString(
              (run as { resumeMode?: string } | undefined)?.resumeMode,
              32
            ) as 'requeue'
          }
        : {}),
      profileId: cleanString(run.profileId),
      requestText: cleanString(run.requestText),
      responseText: cleanString(run.responseText),
      errorMessage: cleanString(run.errorMessage),
      artifactIds: dedupeStrings(run.artifactIds || [], MAX_TASK_CONTEXT_ARTIFACT_IDS),
      toolNames: dedupeStrings(run.toolNames || [], MAX_TASK_CONTEXT_TOOL_NAMES),
      ...(run.taskGroup ? { taskGroup: normalizeTaskGroupState(run.taskGroup) } : {})
    }))
  }
}

export const readAssistantTaskContext = async (
  workspace: AssistantWorkspaceState
): Promise<AssistantTaskContext | undefined> =>
  readAssistantTaskContextFromFile(workspace.taskContextFile)

export const readAssistantPinnedContext = async (
  workspace: AssistantWorkspaceState
): Promise<AssistantPinnedContext | undefined> =>
  readAssistantPinnedContextFromFile(workspace.pinnedContextFile)

export const readAssistantContextSnapshot = async (
  workspace: AssistantWorkspaceState
): Promise<AssistantContextSnapshot | undefined> =>
  readAssistantContextSnapshotFromFile(workspace.contextFile)

export const readAssistantContextSnapshotFromFile = async (
  contextFile: string
): Promise<AssistantContextSnapshot | undefined> => {
  const inspect = async (): Promise<
    | { kind: 'valid'; value: AssistantContextSnapshot }
    | { kind: 'missing' | 'malformed' | 'remove' }
  > => {
    try {
      const stat = await fs.lstat(contextFile)
      if (!stat.isFile() || stat.isSymbolicLink()) return { kind: 'malformed' }
      if (stat.size > ASSISTANT_WORKSPACE_RETENTION.maxContextSnapshotBytes)
        return { kind: 'remove' }
      const raw = await fs.readFile(contextFile, 'utf8')
      if (!raw.trim()) return { kind: 'malformed' }
      let parsed: Partial<AssistantContextSnapshot>
      try {
        parsed = JSON.parse(raw)
      } catch {
        return { kind: 'malformed' }
      }
      return isFreshEnough(
        Number(parsed.generatedAt),
        ASSISTANT_WORKSPACE_RETENTION.contextSnapshotTtlMs
      )
        ? { kind: 'valid', value: parsed as AssistantContextSnapshot }
        : { kind: 'remove' }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
      throw error
    }
  }
  const observed = await inspect()
  if (observed.kind !== 'remove') return observed.kind === 'valid' ? observed.value : undefined
  return serializeContextMutation(contextFile, async () => {
    const workspace = { rootDir: path.dirname(contextFile) }
    return withMemoryBindingLease(workspace, async (lease) => {
      // Never delete a fresh replacement based on the earlier unleased read.
      const current = await inspect()
      if (current.kind !== 'remove') return current.kind === 'valid' ? current.value : undefined
      invalidateMemoryBinding(workspace, lease)
      await fs.rm(contextFile, { force: true })
      return undefined
    })
  })
}

export const readAssistantTaskContextFromFile = async (
  taskContextFile: string
): Promise<AssistantTaskContext | undefined> => {
  const raw = await readBoundedTextFile(
    taskContextFile,
    ASSISTANT_WORKSPACE_RETENTION.maxTaskContextBytes
  )
  if (!raw) return undefined

  try {
    const parsed = JSON.parse(raw) as Partial<AssistantTaskContext>
    if (!parsed?.route) return undefined
    // Never refresh a missing or malformed persisted timestamp during
    // normalization: doing so would turn an untrusted old record into a fresh
    // one and bypass the retention boundary.
    if (!Number.isFinite(parsed.updatedAt)) {
      await removeExpiredOrOversizedFile(taskContextFile)
      return undefined
    }
    if (
      Array.isArray(parsed.recentRuns) &&
      parsed.recentRuns.some((run) => !run || !Number.isFinite(run.updatedAt))
    ) {
      await removeExpiredOrOversizedFile(taskContextFile)
      return undefined
    }
    const normalized = normalizeTaskContext(parsed.route, parsed)
    if (
      !isFreshEnough(normalized.updatedAt, ASSISTANT_WORKSPACE_RETENTION.taskContextTtlMs) &&
      !hasActiveTask(normalized)
    ) {
      await removeExpiredOrOversizedFile(taskContextFile)
      return undefined
    }
    return normalized
  } catch (error) {
    console.warn('[AssistantWorkspace] Failed to parse task context:', error)
    return undefined
  }
}

export const readAssistantPinnedContextFromFile = async (
  pinnedContextFile: string
): Promise<AssistantPinnedContext | undefined> => {
  const raw = await readOptionalTextFile(pinnedContextFile)
  if (!raw) return undefined

  try {
    const parsed = JSON.parse(raw) as Partial<AssistantPinnedContext>
    if (!parsed?.route) return undefined
    return normalizePinnedContext(parsed.route, parsed)
  } catch (error) {
    console.warn('[AssistantWorkspace] Failed to parse pinned context:', error)
    return undefined
  }
}

export const updateAssistantTaskContext = async (
  workspace: AssistantWorkspaceState,
  entry: {
    route: AssistantRoute
    runId: string
    workspaceId: string
    status: AssistantRunStatus
    runOrigin?: AssistantRunOrigin
    updatedAt?: number
    parentRunId?: string
    rootRunId?: string
    resumeSourceRunId?: string
    resumeAttempt?: number
    resumeMode?: 'requeue'
    profileId?: string
    requestText?: string
    responseText?: string
    errorMessage?: string
    artifactIds?: string[]
    artifacts?: AssistantArtifactRef[]
    toolCalls?: Array<{
      toolName: string
    }>
    taskGroup?: Partial<AssistantTaskGroupState> | null
  }
): Promise<AssistantTaskContext> => {
  return serializeTaskContextMutation(workspace.taskContextFile, async () => {
    const previous = await readAssistantTaskContext(workspace)
    const updatedAt = Number.isFinite(entry.updatedAt) ? Number(entry.updatedAt) : Date.now()
    const nextRun: AssistantTaskContextRun = {
      runId: entry.runId,
      workspaceId: cleanString(entry.workspaceId, 120) || getDefaultWorkspaceId(entry.route),
      status: entry.status,
      runOrigin: entry.runOrigin || 'new',
      updatedAt,
      ...(cleanString(entry.parentRunId, 120)
        ? { parentRunId: cleanString(entry.parentRunId, 120) }
        : {}),
      rootRunId: cleanString(entry.rootRunId, 120) || entry.runId,
      ...(cleanString(entry.resumeSourceRunId, 120)
        ? { resumeSourceRunId: cleanString(entry.resumeSourceRunId, 120) }
        : {}),
      ...(Number.isFinite(entry.resumeAttempt)
        ? { resumeAttempt: Number(entry.resumeAttempt) }
        : {}),
      ...(cleanString(entry.resumeMode, 32)
        ? { resumeMode: cleanString(entry.resumeMode, 32) as 'requeue' }
        : {}),
      ...(cleanString(entry.profileId) ? { profileId: cleanString(entry.profileId) } : {}),
      ...(cleanString(entry.requestText) ? { requestText: cleanString(entry.requestText) } : {}),
      ...(cleanString(entry.responseText) ? { responseText: cleanString(entry.responseText) } : {}),
      ...(cleanString(entry.errorMessage) ? { errorMessage: cleanString(entry.errorMessage) } : {}),
      artifactIds: dedupeStrings(entry.artifactIds || [], MAX_TASK_CONTEXT_ARTIFACT_IDS),
      toolNames: dedupeStrings(
        (entry.toolCalls || []).map((toolCall) => toolCall.toolName),
        MAX_TASK_CONTEXT_TOOL_NAMES
      ),
      ...(entry.taskGroup ? { taskGroup: normalizeTaskGroupState(entry.taskGroup) } : {})
    }

    const normalized = normalizeTaskContext(entry.route, {
      ...(previous || {}),
      workspaceId: cleanString(entry.workspaceId, 120) || previous?.workspaceId,
      updatedAt,
      latestStatus: entry.status,
      latestProfileId: cleanString(entry.profileId) || previous?.latestProfileId,
      latestRequestText: cleanString(entry.requestText) || previous?.latestRequestText,
      latestResponseText: cleanString(entry.responseText) || previous?.latestResponseText,
      latestErrorMessage: cleanString(entry.errorMessage),
      recentArtifactIds: [...nextRun.artifactIds, ...(previous?.recentArtifactIds || [])],
      recentArtifacts: [...(entry.artifacts || []), ...(previous?.recentArtifacts || [])],
      recentToolNames: [...nextRun.toolNames, ...(previous?.recentToolNames || [])],
      recentRuns: [
        nextRun,
        ...(previous?.recentRuns || []).filter((run) => run.runId !== entry.runId)
      ]
    })

    await writeJsonFileAtomic(workspace.taskContextFile, normalized, workspaceWriteOptions)
    return normalized
  })
}

export const updateAssistantPinnedContext = async (
  workspace: AssistantWorkspaceState,
  entry: {
    route: AssistantRoute
    action: 'add' | 'remove' | 'clear'
    text?: string
    noteId?: string
    index?: number
    updatedAt?: number
  }
): Promise<AssistantPinnedContext> => {
  const previous = await readAssistantPinnedContext(workspace)
  const updatedAt = Number.isFinite(entry.updatedAt) ? Number(entry.updatedAt) : Date.now()
  const normalizedRoute = entry.route
  const current = normalizePinnedContext(normalizedRoute, previous)
  let notes = [...current.notes]

  if (entry.action === 'add') {
    const text = cleanString(entry.text, MAX_PROMPT_TEXT_CHARS)
    if (!text) {
      throw new Error('Pinned note text is required.')
    }
    notes = [
      {
        noteId: crypto.randomUUID(),
        text,
        createdAt: updatedAt,
        updatedAt
      },
      ...notes
    ].slice(0, MAX_PINNED_NOTES)
  } else if (entry.action === 'remove') {
    const noteId = cleanString(entry.noteId, 120)
    const index =
      Number.isFinite(entry.index) && Number(entry.index) > 0 ? Math.trunc(Number(entry.index)) : 0
    const nextNotes = noteId
      ? notes.filter((note) => note.noteId !== noteId)
      : index > 0
        ? notes.filter((_note, noteIndex) => noteIndex !== index - 1)
        : notes

    if (nextNotes.length === notes.length) {
      throw new Error('Pinned note not found.')
    }
    notes = nextNotes
  } else {
    notes = []
  }

  const normalized = normalizePinnedContext(normalizedRoute, {
    ...(previous || {}),
    updatedAt,
    notes
  })

  await fs.mkdir(path.dirname(workspace.pinnedContextFile), { recursive: true })
  await fs.writeFile(workspace.pinnedContextFile, JSON.stringify(normalized, null, 2), 'utf8')
  return normalized
}

export const formatAssistantPinnedContext = (pinnedContext?: AssistantPinnedContext): string => {
  if (!pinnedContext?.notes.length) {
    return 'No pinned context notes for this session yet.'
  }

  return [
    'Pinned context notes:',
    ...pinnedContext.notes.map((note, index) => `${index + 1}. [${note.noteId}] ${note.text}`)
  ].join('\n')
}

export const readAssistantReusableContextPack = async (
  workspace: AssistantWorkspaceState
): Promise<AssistantReusableContextPack> =>
  readAssistantReusableContextPackFromFiles({
    contextFile: workspace.contextFile,
    taskContextFile: workspace.taskContextFile,
    pinnedContextFile: workspace.pinnedContextFile,
    memoryFile: workspace.memoryFile,
    workspaceMetaFile: workspace.workspaceMetaFile
  })

export const readAssistantReusableContextPackFromFiles = async (files: {
  contextFile?: string
  taskContextFile?: string
  pinnedContextFile?: string
  memoryFile?: string
  workspaceMetaFile?: string
}): Promise<AssistantReusableContextPack> => {
  const [contextSnapshot, taskContext, pinnedContext, memoryPreview, workspaceMeta] =
    await Promise.all([
      files.contextFile
        ? readAssistantContextSnapshotFromFile(files.contextFile)
        : Promise.resolve(undefined),
      files.taskContextFile
        ? readAssistantTaskContextFromFile(files.taskContextFile)
        : Promise.resolve(undefined),
      files.pinnedContextFile
        ? readAssistantPinnedContextFromFile(files.pinnedContextFile)
        : Promise.resolve(undefined),
      files.memoryFile
        ? readAssistantMemoryPreviewFromFile(files.memoryFile)
        : Promise.resolve(undefined),
      files.workspaceMetaFile
        ? readOptionalWorkspaceMetaFile(files.workspaceMetaFile)
        : Promise.resolve(undefined)
    ])

  return {
    ...(contextSnapshot ? { contextSnapshot } : {}),
    ...(taskContext ? { taskContext } : {}),
    ...(pinnedContext ? { pinnedContext } : {}),
    ...(memoryPreview ? { memoryPreview } : {}),
    ...(workspaceMeta ? { workspaceMeta } : {})
  }
}

export const clearAssistantReusableContext = async (
  workspace: AssistantWorkspaceState
): Promise<void> =>
  serializeContextMutation(workspace.contextFile, async () => {
    const root = await fs.lstat(workspace.rootDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (!root) return
    if (!root.isDirectory() || root.isSymbolicLink())
      throw new Error('Refuse reusable-context cleanup through a replaced route directory.')
    await withMemoryBindingLease(workspace, async (lease) => {
      invalidateMemoryBinding(workspace, lease)
      await fs.rm(workspace.contextFile, { force: true })
      await fs.rm(workspace.taskContextFile, { force: true })
      await fs.rm(workspace.pinnedContextFile, { force: true })
      // Persistent agent memory has its own owner/incarnation, approval and recovery
      // boundary. Routine context cleanup must neither traverse it nor replace its
      // ancestors (including malformed/unowned or review-locked namespaces).
      try {
        const memoryStat = await fs.lstat(workspace.memoryDir)
        if (
          !memoryStat.isDirectory() ||
          memoryStat.isSymbolicLink() ||
          (process.platform === 'win32'
            ? path.resolve(await realPath(workspace.memoryDir)).toLowerCase() !==
              path.resolve(workspace.memoryDir).toLowerCase()
            : path.resolve(await realPath(workspace.memoryDir)) !==
              path.resolve(workspace.memoryDir))
        )
          throw new Error(
            `Refuse reusable-context cleanup through a replaced memory directory: ${workspace.memoryDir}, canonical=${await realPath(workspace.memoryDir)}.`
          )
        const directory = await fs.opendir(workspace.memoryDir)
        for await (const entry of directory) {
          const reserved =
            process.platform === 'win32'
              ? entry.name.toLowerCase() === '.agent-memory-v1'
              : entry.name === '.agent-memory-v1'
          if (!reserved)
            await fs.rm(path.join(workspace.memoryDir, entry.name), {
              recursive: true,
              force: true
            })
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    })
  })

export const buildAssistantReusableContextPrompt = (
  pack: AssistantReusableContextPack
): string | undefined => {
  const contextSnapshot = pack.contextSnapshot
  const taskContext = pack.taskContext
  const pinnedContext = pack.pinnedContext
  const memoryPreview = cleanString(pack.memoryPreview, MAX_PROMPT_MEMORY_CHARS)
  const workspaceMeta = pack.workspaceMeta

  if (!contextSnapshot && !taskContext && !pinnedContext && !memoryPreview && !workspaceMeta) {
    return undefined
  }

  const promptPayload = taskContext
    ? {
        sessionKey: taskContext.sessionKey,
        latestStatus: taskContext.latestStatus,
        latestProfileId: taskContext.latestProfileId,
        latestRequestText: taskContext.latestRequestText,
        latestResponseText: taskContext.latestResponseText,
        latestErrorMessage: taskContext.latestErrorMessage,
        recentToolNames: taskContext.recentToolNames,
        recentArtifactIds: taskContext.recentArtifactIds,
        recentArtifacts: taskContext.recentArtifacts,
        recentRuns: taskContext.recentRuns,
        ...(taskContext.taskGroup ? { taskGroup: taskContext.taskGroup } : {})
      }
    : undefined

  const pinnedPayload = pinnedContext?.notes.length
    ? {
        sessionKey: pinnedContext.sessionKey,
        notes: pinnedContext.notes
      }
    : undefined
  const workspacePayload = workspaceMeta
    ? {
        workspaceId: workspaceMeta.workspaceId,
        ...(workspaceMeta.title ? { title: workspaceMeta.title } : {}),
        ...(workspaceMeta.description ? { description: workspaceMeta.description } : {}),
        ...(workspaceMeta.sharedNotes?.length ? { sharedNotes: workspaceMeta.sharedNotes } : {})
      }
    : undefined

  return [
    'MagicPot reusable session context. Treat this as background workspace state rather than a user message.',
    ...(workspacePayload
      ? [
          JSON.stringify(
            {
              workspaceMeta: workspacePayload
            },
            null,
            2
          )
        ]
      : []),
    ...(contextSnapshot ? [JSON.stringify(contextSnapshot, null, 2)] : []),
    ...(pinnedPayload
      ? [
          JSON.stringify(
            {
              pinnedContext: pinnedPayload
            },
            null,
            2
          )
        ]
      : []),
    ...(promptPayload ? [JSON.stringify(promptPayload, null, 2)] : []),
    ...(memoryPreview ? [`Recent workspace memory:\n${memoryPreview}`] : []),
    'Use this context when it clarifies the current request, but do not quote it back unless it is directly relevant.'
  ].join('\n\n')
}

const readOptionalWorkspaceMetaFile = async (
  workspaceMetaFile: string
): Promise<AssistantWorkspaceMeta | undefined> => {
  const raw = await readOptionalTextFile(workspaceMetaFile)
  if (!raw) return undefined

  try {
    return JSON.parse(raw) as AssistantWorkspaceMeta
  } catch (error) {
    console.warn('[AssistantWorkspace] Failed to parse reusable workspace metadata:', error)
    return undefined
  }
}
