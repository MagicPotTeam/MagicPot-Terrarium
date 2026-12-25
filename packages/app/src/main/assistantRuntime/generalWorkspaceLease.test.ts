import fs from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'
import path from 'node:path'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const h = vi.hoisted(() => ({
  data: '',
  writeGate: undefined as
    { entered: () => void; release: Promise<void>; failError?: Error } | undefined,
  afterMetaRead: undefined as (() => Promise<void>) | undefined,
  revocations: [] as Array<ReturnType<typeof vi.fn>>
}))

vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => ({ pathMap: { data: h.data } })
}))

vi.mock('../config/config', () => ({
  getConfig: vi.fn(() => ({
    client_id: 'lease-test-client',
    workflow_dir: '',
    output_dir: '',
    download_dir: '',
    use_remote_comfyui: false,
    use_remote_llm: false
  }))
}))

vi.mock('../magicAgentRuntime/graph/jsonPersistence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../magicAgentRuntime/graph/jsonPersistence')>()
  return {
    ...actual,
    writeJsonFileAtomic: async (file: unknown, data: unknown, options?: unknown) => {
      const gate = h.writeGate
      if (gate) {
        h.writeGate = undefined
        gate.entered()
        await gate.release
        if (gate.failError) throw gate.failError
      }
      return await actual.writeJsonFileAtomic(file as never, data as never, options as never)
    }
  }
})

vi.mock('./workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./workspace')>()
  return {
    ...actual,
    subscribeAssistantWorkspaceAuthority: (
      metaFile: string,
      expectedGeneration: number,
      revoke: () => void
    ) => {
      const spy = vi.fn(revoke)
      h.revocations.push(spy)
      return actual.subscribeAssistantWorkspaceAuthority(metaFile, expectedGeneration, spy)
    }
  }
})

vi.mock('../customSkill/workspaceRecord', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../customSkill/workspaceRecord')>()
  return {
    ...actual,
    readSkillWorkspaceRecord: async (file: string, maxBytes: number, signal: AbortSignal) => {
      const result = await actual.readSkillWorkspaceRecord(file, maxBytes, signal)
      const hook = h.afterMetaRead
      if (hook && file.replace(/\\/g, '/').endsWith('/workspace.json')) {
        h.afterMetaRead = undefined
        await hook()
      }
      return result
    }
  }
})

import {
  buildAssistantContextSnapshot,
  detachAssistantWorkspaceBinding,
  ensureAssistantWorkspaceBinding,
  ensureAssistantWorkspaceState,
  getAssistantWorkspaceState,
  manageAssistantWorkspaceGovernance,
  persistAssistantContextSnapshot,
  readAssistantWorkspaceAuthorityState,
  subscribeAssistantWorkspaceAuthority,
  updateAssistantWorkspaceMeta
} from './workspace'
import { getConfig } from '../config/config'
import { captureGeneralWorkspaceLease, type GeneralWorkspaceLease } from './generalWorkspaceLease'

const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'lease-authority-scope',
  threadId: 'lease-authority-thread'
} as const

const UNAVAILABLE = 'The workspace binding is unavailable or changed. Start a fresh request.'

// A mapped network drive: Windows reports the real path of C:\a as \\nas\Desktop\a.
// An entry of `moved` stands for a link that leads that one path somewhere else.
const actualRealpath = fs.realpath.bind(fs)
const mapDrive = (moved: Record<string, string> = {}) =>
  vi.spyOn(fs, 'realpath').mockImplementation(async (file) => {
    const real = moved[String(file)] ?? String(await actualRealpath(file))
    return real.replace(/^[a-z]:\\/i, '\\\\nas\\Desktop\\')
  })

describe('general workspace lease authority generation', () => {
  let workspace: ReturnType<typeof getAssistantWorkspaceState>
  const leases: GeneralWorkspaceLease[] = []

  const capture = async (
    signal?: AbortSignal,
    options?: { autoInitializeEmpty?: boolean }
  ): Promise<GeneralWorkspaceLease | undefined> => {
    const lease = await captureGeneralWorkspaceLease(
      route,
      signal ?? new AbortController().signal,
      options
    )
    if (lease) leases.push(lease)
    return lease
  }

  beforeEach(async () => {
    h.writeGate = undefined
    h.afterMetaRead = undefined
    h.revocations.length = 0
    h.data = await fs.realpath(await createNodeTestArtifactDir('general-workspace-lease'))
    workspace = getAssistantWorkspaceState(route)
    await ensureAssistantWorkspaceState(route)
    await ensureAssistantWorkspaceBinding(workspace, route)
    await persistAssistantContextSnapshot(
      workspace,
      buildAssistantContextSnapshot(route, getConfig(), workspace.workspaceId)
    )
  })

  afterEach(async () => {
    for (const lease of leases.splice(0)) lease.dispose?.()
    await fs.rm(h.data, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  describe.runIf(process.platform === 'win32')('on a mapped network drive', () => {
    it('captures a lease', async () => {
      mapDrive()
      expect(await capture()).toBeDefined()
    })

    it('still refuses a workspace root whose real path leads elsewhere', async () => {
      mapDrive({ [workspace.workspaceRootDir]: path.join(h.data, 'elsewhere') })
      await expect(capture()).rejects.toThrow('unavailable or changed')
    })
  })

  it('captures a lease with generation and dispose is idempotent', async () => {
    const lease = await capture()
    expect(lease).toBeDefined()
    expect(lease!.dispose).toBeTypeOf('function')
    const signal = new AbortController().signal
    await expect(lease!.assertCurrent(signal)).resolves.toBeUndefined()
    expect(() => {
      lease!.dispose()
      lease!.dispose()
    }).not.toThrow()
    await expect(lease!.assertCurrent(signal)).resolves.toBeUndefined()

    const state = readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile)
    const listener = vi.fn()
    const unsubscribe = subscribeAssistantWorkspaceAuthority(
      workspace.workspaceMetaFile,
      state.generation,
      listener
    )
    unsubscribe()
    unsubscribe()
    await updateAssistantWorkspaceMeta(workspace, { accessMode: 'shared' })
    expect(listener).not.toHaveBeenCalled()
  })

  it('revokes the old lease across detach and reattach even when the token returns', async () => {
    const lease = await capture()
    const signal = new AbortController().signal
    await lease!.assertCurrent(signal)

    await detachAssistantWorkspaceBinding(workspace.workspaceId, route)
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)

    await ensureAssistantWorkspaceBinding(workspace, route)
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)
  })

  it('revokes the old lease across shared -> private -> shared', async () => {
    await manageAssistantWorkspaceGovernance(workspace, route, 'share')
    const lease = await capture()
    const signal = new AbortController().signal
    await lease!.assertCurrent(signal)

    await manageAssistantWorkspaceGovernance(workspace, route, 'privatize')
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)

    await manageAssistantWorkspaceGovernance(workspace, route, 'share')
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)
  })

  it('revokes before the atomic write and rejects capture while publishing', async () => {
    const lease = await capture()
    const signal = new AbortController().signal
    const entered = deferred<void>()
    const release = deferred<void>()
    h.writeGate = { entered: () => entered.resolve(), release: release.promise }
    const mutation = manageAssistantWorkspaceGovernance(workspace, route, 'share')

    await entered.promise
    const publishingState = readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile)
    expect(publishingState.publishing).toBe(true)
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)
    await expect(captureGeneralWorkspaceLease(route, signal)).rejects.toThrow(UNAVAILABLE)

    const late = vi.fn()
    const unsubscribeLate = subscribeAssistantWorkspaceAuthority(
      workspace.workspaceMetaFile,
      publishingState.generation,
      late
    )
    expect(late).toHaveBeenCalledTimes(1)
    unsubscribeLate()

    release.resolve()
    await mutation
    expect(readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile).publishing).toBe(false)
  })

  it('rejects capture when the generation changes during inspection', async () => {
    h.afterMetaRead = async () => {
      await updateAssistantWorkspaceMeta(workspace, { accessMode: 'shared' })
    }
    await expect(captureGeneralWorkspaceLease(route, new AbortController().signal)).rejects.toThrow(
      UNAVAILABLE
    )
  })

  it('keeps revocation and generation after a failed write and clears publishing', async () => {
    const lease = await capture()
    const signal = new AbortController().signal
    const before = readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile)
    const entered = deferred<void>()
    const release = deferred<void>()
    h.writeGate = {
      entered: () => entered.resolve(),
      release: release.promise,
      failError: new Error('disk full')
    }
    const mutation = manageAssistantWorkspaceGovernance(workspace, route, 'share')

    await entered.promise
    expect(readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile).publishing).toBe(true)
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)
    release.resolve()
    await expect(mutation).rejects.toThrow('disk full')

    const after = readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile)
    expect(after.publishing).toBe(false)
    expect(after.generation).toBe(before.generation + 1)
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)

    const late = vi.fn()
    const unsubscribeLate = subscribeAssistantWorkspaceAuthority(
      workspace.workspaceMetaFile,
      before.generation,
      late
    )
    expect(late).toHaveBeenCalledTimes(1)
    unsubscribeLate()

    await manageAssistantWorkspaceGovernance(workspace, route, 'share')
    expect(readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile).generation).toBe(
      after.generation + 1
    )
  })

  it('subscribes with the post-initialization inspect generation for autoInitializeEmpty', async () => {
    const freshRoute = {
      channel: 'canvas',
      scopeType: 'thread',
      scopeId: 'auto-init-scope',
      threadId: 'auto-init-thread'
    } as const
    const signal = new AbortController().signal
    const lease = await captureGeneralWorkspaceLease(freshRoute, signal, {
      autoInitializeEmpty: true
    })
    expect(lease).toBeDefined()
    leases.push(lease!)
    const freshWorkspace = getAssistantWorkspaceState(freshRoute)
    const stateAfterInit = readAssistantWorkspaceAuthorityState(freshWorkspace.workspaceMetaFile)
    expect(stateAfterInit.generation).toBeGreaterThanOrEqual(1)
    await expect(lease!.assertCurrent(signal)).resolves.toBeUndefined()

    await updateAssistantWorkspaceMeta(freshWorkspace, { title: 'no revoke' })
    await expect(lease!.assertCurrent(signal)).resolves.toBeUndefined()

    await updateAssistantWorkspaceMeta(freshWorkspace, { accessMode: 'shared' })
    await expect(lease!.assertCurrent(signal)).rejects.toThrow(UNAVAILABLE)
  })

  it('does not accumulate lease callbacks after dispose across repeated captures', async () => {
    const leaseCount = 5
    const captured: GeneralWorkspaceLease[] = []
    for (let index = 0; index < leaseCount; index += 1) {
      const lease = await captureGeneralWorkspaceLease(route, new AbortController().signal)
      expect(lease).toBeDefined()
      captured.push(lease!)
    }
    const leaseCallbacks = h.revocations.slice(-leaseCount)
    expect(leaseCallbacks).toHaveLength(leaseCount)
    for (const lease of captured) lease.dispose()

    h.revocations.length = 0
    await updateAssistantWorkspaceMeta(workspace, { accessMode: 'shared' })
    expect(h.revocations).toHaveLength(0)
    for (const callback of leaseCallbacks) expect(callback).not.toHaveBeenCalled()

    const live = vi.fn()
    const current = readAssistantWorkspaceAuthorityState(workspace.workspaceMetaFile)
    const unsubscribe = subscribeAssistantWorkspaceAuthority(
      workspace.workspaceMetaFile,
      current.generation,
      live
    )
    await updateAssistantWorkspaceMeta(workspace, { accessMode: 'private' })
    expect(live).toHaveBeenCalledTimes(1)
    unsubscribe()
  })
})
