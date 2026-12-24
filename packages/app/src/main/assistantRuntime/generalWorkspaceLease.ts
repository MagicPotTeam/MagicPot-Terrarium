import fs from 'node:fs/promises'
import path from 'node:path'
import { getAgentSessionKey, type AgentRouteLike } from '@shared/agent'
import { getConfig } from '../config/config'
import { readSkillWorkspaceRecord } from '../customSkill/workspaceRecord'
import { realPath } from '../utils/realPath'
import {
  memoryFileBindingLockPath,
  memoryFileRouteIdentity,
  readMemoryFileBindingRecord
} from './memoryFileBinding'
import {
  ASSISTANT_WORKSPACE_RETENTION,
  buildAssistantContextSnapshot,
  ensureAssistantWorkspaceBinding,
  ensureAssistantWorkspaceState,
  getAssistantWorkspaceState,
  persistAssistantContextSnapshot,
  readAssistantWorkspaceAuthorityState,
  subscribeAssistantWorkspaceAuthority
} from './workspace'

export type GeneralWorkspaceLease = Readonly<{
  workspaceId: string
  root: string
  assertCurrent(signal: AbortSignal): Promise<void>
  dispose(): void
}>

const unavailable = () =>
  new Error('The workspace binding is unavailable or changed. Start a fresh request.')

const sameRoute = (value: unknown, route: AgentRouteLike): boolean => {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  return (
    item.channel === route.channel &&
    item.scopeType === route.scopeType &&
    item.scopeId === route.scopeId &&
    item.threadId === route.threadId
  )
}

const canAutoInitializeEmptyWorkspace = async (
  fallback: ReturnType<typeof getAssistantWorkspaceState>,
  signal: AbortSignal
): Promise<boolean> => {
  signal.throwIfAborted()
  try {
    await fs.lstat(fallback.workspaceMetaFile)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
  }
  try {
    const entries = await fs.readdir(fallback.workspaceRootDir)
    return entries.length === 0
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/** An absent saved binding is text-only at entry unless autoInitializeEmpty is enabled for a
 * genuinely empty brand-new thread. A previously captured binding cannot downgrade, including
 * to the route default. Pre-existing unowned files are never adopted. */
export async function captureGeneralWorkspaceLease(
  input: AgentRouteLike,
  signal: AbortSignal,
  options?: { autoInitializeEmpty?: boolean }
): Promise<GeneralWorkspaceLease | undefined> {
  if (input.channel !== 'canvas' || input.scopeType !== 'thread' || !input.threadId)
    throw unavailable()
  const route = Object.freeze({ ...input, scopeType: 'thread' as const })
  const fallback = getAssistantWorkspaceState(route)
  const key = getAgentSessionKey(route)
  const owner = JSON.stringify(memoryFileRouteIdentity(route))
  const readGeneration = async () => {
    try {
      await fs.lstat(memoryFileBindingLockPath(fallback))
      throw unavailable()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return readMemoryFileBindingRecord(fallback)
  }
  const inspect = async (current: AbortSignal) => {
    current.throwIfAborted()
    const generation = await readGeneration()
    const context = await readSkillWorkspaceRecord(fallback.contextFile, 32768, current)
    if (!context && !generation?.present) return undefined
    if (
      !context ||
      context.sessionKey !== key ||
      !sameRoute(context.route, route) ||
      typeof context.workspaceId !== 'string' ||
      !context.workspaceId.trim() ||
      context.workspaceId.trim() !== context.workspaceId ||
      context.workspaceId.length > 120 ||
      typeof context.generatedAt !== 'number' ||
      !Number.isFinite(context.generatedAt)
    )
      throw unavailable()
    // Expiry before admission is text-only. Expiry of an already bound lease below is a conflict.
    if (context.generatedAt < Date.now() - ASSISTANT_WORKSPACE_RETENTION.contextSnapshotTtlMs)
      return undefined
    const id = context.workspaceId
    if (
      !generation?.present ||
      JSON.stringify(generation.routeIdentity) !== owner ||
      generation.workspaceId !== id ||
      generation.revision !== context.memoryBindingRevision
    )
      throw unavailable()
    const workspace = getAssistantWorkspaceState(route, id)
    const authorityStart = readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile)
    if (authorityStart.publishing) throw unavailable()
    const meta = await readSkillWorkspaceRecord(workspace.workspaceMetaFile, 65536, current)
    if (
      !meta ||
      meta.workspaceId !== id ||
      meta.status !== 'active' ||
      !Array.isArray(meta.attachedSessionKeys) ||
      !meta.attachedSessionKeys.includes(key) ||
      !Array.isArray(meta.attachedRoutes) ||
      !meta.attachedRoutes.some((r) => sameRoute(r, route)) ||
      (meta.accessMode !== 'shared' &&
        (meta.accessMode !== 'private' ||
          meta.ownerSessionKey !== key ||
          !sameRoute(meta.ownerRoute, route)))
    )
      throw unavailable()
    const stat = await fs.lstat(workspace.workspaceRootDir, { bigint: true })
    if (
      !stat.isDirectory() ||
      stat.ino === 0n ||
      stat.birthtimeNs <= 0n ||
      path.relative(workspace.workspaceRootDir, await realPath(workspace.workspaceRootDir)) !==
        '' ||
      JSON.stringify(generation) !== JSON.stringify(await readGeneration())
    )
      throw unavailable()
    current.throwIfAborted()
    const authorityEnd = readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile)
    if (authorityEnd.publishing || authorityEnd.generation !== authorityStart.generation)
      throw unavailable()
    return {
      id,
      metaFile: workspace.workspaceMetaFile,
      root: workspace.workspaceRootDir,
      generation: authorityStart.generation,
      token: JSON.stringify([
        id,
        generation.revision,
        meta.accessMode,
        `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
      ])
    }
  }
  let initial = await inspect(signal)
  if (
    !initial &&
    options?.autoInitializeEmpty &&
    (await canAutoInitializeEmptyWorkspace(fallback, signal))
  ) {
    const ws = await ensureAssistantWorkspaceState(route)
    await ensureAssistantWorkspaceBinding(ws, route)
    await persistAssistantContextSnapshot(
      ws,
      buildAssistantContextSnapshot(route, getConfig(), ws.workspaceId)
    )
    initial = await inspect(signal)
  }
  if (!initial) return undefined
  let revoked = false
  // Subscribe before returning the lease: if the generation already changed or a write is
  // publishing, this invokes revoke synchronously right here.
  const unsubscribe = subscribeAssistantWorkspaceAuthority(
    initial.metaFile,
    initial.generation,
    () => {
      revoked = true
    }
  )
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    unsubscribe()
  }
  return Object.freeze({
    workspaceId: initial.id,
    root: initial.root,
    dispose,
    async assertCurrent(current: AbortSignal) {
      if (revoked) throw unavailable()
      const inspected = await inspect(current)
      if (
        revoked ||
        !inspected ||
        inspected.token !== initial.token ||
        inspected.generation !== initial.generation
      )
        throw unavailable()
    }
  })
}
