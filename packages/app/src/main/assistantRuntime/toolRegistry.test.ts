import { createHash } from 'node:crypto'
import fs from 'fs/promises'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import { AGENT_LOCAL_FILE_LIMITS } from '@shared/api/svcAgentLocalFiles'
import { buildProjectStorageDirName } from '@shared/projectStorage'
import type { ProjectTraceProjectRef } from '@shared/projectTrace'
import * as configModule from '../config/config'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'

// This suite invokes a real child process. Validation, cwd creation and spawn must
// observe the same filesystem; memfs canonicalization can otherwise change Windows drives.
vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const { buildDataDirRef } = vi.hoisted(() => ({
  buildDataDirRef: { current: process.cwd() }
}))

vi.mock(import('../config/config'), async (original) => ({
  ...(await original()),
  getConfig: vi.fn()
}))

vi.mock('../config/buildEnv', () => ({
  getBuildEnv: () => ({
    pathMap: {
      data: buildDataDirRef.current
    }
  })
}))

// The approval-flow tests below use a fake interpreter path; the probe itself never matters
// there, because approval is denied before any execution. PythonToolHost is replaced wholesale
// so no real interpreter is ever probed or spawned.
vi.mock('../magicAgentPlatform2/toolHost', async (original) => ({
  ...(await original<typeof import('../magicAgentPlatform2/toolHost')>()),
  PythonToolHost: {
    create: async () => ({
      createPolicyRequest: (input: { target: string; route?: unknown }) =>
        ({
          requestId: 'python-request',
          action: 'python.execute',
          target: { kind: 'tool', id: input.target },
          input: { target: input.target }
        }) as never,
      prepare: () => ({
        args: ['-c'],
        cwd: 'C:\\',
        artifacts: [] as string[],
        interpreter: 'C:\\fake\\python.exe'
      })
    })
  }
}))

import { AssistantSessionStore } from './sessionStore'
import { AssistantToolRegistry } from './toolRegistry'
import { getAssistantSessionKey } from './types'
import { getAssistantTerminalPolicyRuntime } from '../magicAgentPlatform2/productionRuntime'
import { ProjectTraceFSCli } from '../projectTrace/fs'
import {
  appendAssistantMemoryLog,
  getAssistantWorkspaceState,
  persistAssistantContextSnapshot,
  updateAssistantTaskContext
} from './workspace'

describe('AssistantToolRegistry', () => {
  let tempDir = ''
  let store: AssistantSessionStore

  type ToolCallContext = Parameters<AssistantToolRegistry['callTool']>[2]

  const createToolContext = (
    route: ToolCallContext['route'],
    taskState: ToolCallContext['taskState'],
    overrides: Partial<ToolCallContext> = {}
  ): ToolCallContext => ({
    config: DEFAULT_CONFIG,
    route,
    sessionStore: store,
    taskState,
    ...overrides
  })

  const createTaskState = (
    route: ToolCallContext['route'],
    overrides: Partial<ToolCallContext['taskState']> = {}
  ): ToolCallContext['taskState'] => ({
    sessionKey: getAssistantSessionKey(route),
    running: false,
    queuedCount: 0,
    updatedAt: Date.now(),
    ...overrides
  })

  const createWorkspaceToolContext = (
    route: ToolCallContext['route'],
    taskState: ToolCallContext['taskState'],
    workspace: ReturnType<typeof getAssistantWorkspaceState>,
    overrides: Partial<ToolCallContext> = {}
  ): ToolCallContext =>
    createToolContext(route, taskState, {
      workspaceMemoryFile: workspace.memoryFile,
      workspaceTaskContextFile: workspace.taskContextFile,
      workspaceContextFile: workspace.contextFile,
      workspacePinnedContextFile: workspace.pinnedContextFile,
      workspaceMetaFile: workspace.workspaceMetaFile,
      ...overrides
    })

  beforeEach(async () => {
    vi.mocked(configModule.getConfig).mockReturnValue(structuredClone(DEFAULT_CONFIG))
    tempDir = await createNodeTestArtifactDir('chat-tool-registry')
    buildDataDirRef.current = tempDir
    store = new AssistantSessionStore(path.join(tempDir, 'chat-sessions.json'))
  })

  afterEach(async () => {
    await store.flush()
    await fs.rm(tempDir, { recursive: true, force: true })
    buildDataDirRef.current = process.cwd()
    vi.clearAllMocks()
  })

  const createProjectTraceToolFixture = async () => {
    const downloadDir = path.join(tempDir, 'trace-projects')
    const projectId = 'trace-tool-project'
    const projectName = 'Trace Tool Project'
    const projectStorageDirName = buildProjectStorageDirName(projectName, projectId)
    const projectRootDir = path.join(downloadDir, projectStorageDirName)
    const project: ProjectTraceProjectRef = {
      projectId,
      projectName,
      projectStorageDirName,
      projectRootDir
    }
    const config: Config = {
      ...DEFAULT_CONFIG,
      download_dir: downloadDir
    }
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'trace-tooling'
    }
    await fs.mkdir(projectRootDir, { recursive: true })

    return {
      cli: new ProjectTraceFSCli(config),
      config,
      project,
      route,
      context: createToolContext(route, createTaskState(route, { updatedAt: 1 }), { config })
    }
  }

  it('lists built-in tools and exposes session, memory, run, and artifact data', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-1'
    }
    const workspace = getAssistantWorkspaceState(route)

    await store.appendTurn(
      route,
      [
        {
          role: 'user',
          content: 'hello'
        },
        {
          role: 'assistant',
          content: 'world'
        }
      ],
      12,
      {
        workspace,
        contextSnapshot: {
          clientId: DEFAULT_CONFIG.client_id,
          sessionKey: 'generic:dm:tooling-1',
          workspaceId: workspace.workspaceId,
          route,
          generatedAt: 1,
          workflowDir: DEFAULT_CONFIG.workflow_dir,
          outputDir: DEFAULT_CONFIG.output_dir,
          downloadDir: DEFAULT_CONFIG.download_dir,
          useRemoteComfyUI: false,
          useRemoteLLM: false,
          localLLMServerEnabled: false
        },
        run: {
          runId: 'run-1',
          sessionKey: 'generic:dm:tooling-1',
          workspaceId: workspace.workspaceId,
          route,
          status: 'completed',
          runOrigin: 'new',
          rootRunId: 'run-1',
          createdAt: 1,
          updatedAt: 2,
          artifactIds: ['artifact-1'],
          taskGroup: {
            taskGroupId: 'task-group-1',
            title: 'Draft launch kit',
            description: 'Prepare and review the launch kit.',
            status: 'running',
            workspaceRunId: 'run-1',
            rootRunId: 'run-1',
            updatedAt: 2
          }
        },
        artifacts: [
          {
            artifactId: 'artifact-1',
            runId: 'run-1',
            kind: 'image',
            url: 'file:///tmp/out.png',
            createdAt: 2,
            source: 'reply'
          }
        ],
        events: [
          {
            eventId: 'event-1',
            runId: 'run-1',
            sessionKey: 'generic:dm:tooling-1',
            route,
            type: 'completed',
            level: 'info',
            message: 'Run completed successfully.',
            createdAt: 2,
            metadata: {
              profileId: 'profile-1'
            }
          }
        ]
      }
    )
    await appendAssistantMemoryLog(workspace, {
      title: 'hello',
      requestText: 'hello',
      responseText: 'world',
      status: 'completed',
      profileId: 'profile-1'
    })
    await persistAssistantContextSnapshot(workspace, {
      clientId: DEFAULT_CONFIG.client_id,
      sessionKey: 'generic:dm:tooling-1',
      workspaceId: workspace.workspaceId,
      route,
      generatedAt: 2,
      workflowDir: DEFAULT_CONFIG.workflow_dir,
      outputDir: DEFAULT_CONFIG.output_dir,
      downloadDir: DEFAULT_CONFIG.download_dir,
      useRemoteComfyUI: false,
      useRemoteLLM: false,
      localLLMServerEnabled: false
    })
    await updateAssistantTaskContext(workspace, {
      route,
      runId: 'run-1',
      workspaceId: workspace.workspaceId,
      status: 'completed',
      runOrigin: 'new',
      rootRunId: 'run-1',
      updatedAt: 3,
      profileId: 'profile-1',
      requestText: 'hello',
      responseText: 'world',
      artifactIds: ['artifact-1'],
      artifacts: [
        {
          artifactId: 'artifact-1',
          runId: 'run-1',
          kind: 'image',
          url: 'file:///tmp/out.png',
          fileName: 'out.png',
          mimeType: 'image/png',
          createdAt: 2,
          source: 'reply'
        }
      ],
      toolCalls: [{ toolName: 'session.status' }]
    })

    const taskState = createTaskState(route)
    const callTool = (name: string, args: Record<string, unknown>) =>
      registry.callTool(name, args, createWorkspaceToolContext(route, taskState, workspace))

    const addPinned = await callTool('context.pinned', {
      action: 'add',
      text: 'Prefer CSV exports for tabular results.'
    })
    const pinned = await callTool('context.pinned', {})
    const status = await callTool('session.status', {})
    const sessionSummary = await callTool('session.summary', {})
    const sessionHistory = await callTool('session.history', { limit: 2 })
    const sessionsList = await callTool('sessions.list', { limit: 5 })
    const workspacesList = await callTool('workspaces.list', { limit: 5 })
    const workspaceInspect = await callTool('workspace.inspect', {
      workspaceId: workspace.workspaceId,
      runLimit: 5
    })
    const events = await callTool('events.list', { limit: 5 })
    const memory = await callTool('memory.recent', {})
    const workspaceContext = await callTool('workspace.context', {})
    const workspaceAttach = await callTool('workspace.attach', {
      workspaceId: workspace.workspaceId,
      accessMode: 'shared',
      title: 'Shared Tool Workspace',
      description: 'Shared tool-facing metadata.',
      sharedNote: 'Prefer stable CSV exports.'
    })
    const workspaceContextAfterAttach = await callTool('workspace.context', {})
    const mcpStatus = await callTool('mcp.status', {})
    const runs = await callTool('runs.list', { limit: 5 })
    const run = await callTool('runs.get', { runId: 'run-1' })
    const runInspect = await callTool('run.inspect', { runId: 'run-1' })
    const workflowInspect = await callTool('workflow.inspect', { workflowId: 'run-1', runLimit: 5 })
    const taskGroupInspect = await callTool('task.group.inspect', {
      taskGroupId: 'task-group-1',
      runLimit: 5
    })
    const runTrace = await callTool('run.trace', { runId: 'run-1' })
    const runLineage = await callTool('run.lineage', { runId: 'run-1' })
    const artifacts = await callTool('artifacts.list', { limit: 5 })
    const artifact = await callTool('artifacts.get', { artifactId: 'artifact-1' })
    const auditTimeline = await callTool('audit.timeline', { limit: 5 })
    const opsStatus = await callTool('ops.status', { limit: 5 })
    const limitsStatus = await callTool('limits.status', {})
    const cleanup = await callTool('session.cleanup', { mode: 'clear' })

    expect(registry.listTools().map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'web_search',
        'web_fetch',
        'session.status',
        'files.write',
        'files.edit',
        'files.patch',
        'files.multi-edit',
        'files.json.write',
        'files.diff',
        'files.snapshot.list',
        'files.snapshot.restore',
        'session.summary',
        'session.history',
        'session.cleanup',
        'sessions.list',
        'workspaces.list',
        'workspace.inspect',
        'workspace.attach',
        'workspace.detach',
        'workspace.manage',
        'events.list',
        'workspace.context',
        'memory.recent',
        'context.pinned',
        'agent.terminal.run',
        'runs.list',
        'runs.get',
        'run.inspect',
        'run.trace',
        'run.lineage',
        'task.group.resume',
        'task.group.retry',
        'run.resume',
        'run.retry',
        'run.replay',
        'project.trace.list',
        'project.trace.read',
        'project.trace.references',
        'project.trace.replay',
        'project.trace.verify',
        'artifacts.list',
        'artifacts.get',
        'audit.timeline',
        'ops.status',
        'limits.status',
        'mcp.status'
      ])
    )
    expect(addPinned.content).toContain('Pinned note saved.')
    expect(pinned.content).toContain('Prefer CSV exports for tabular results.')
    expect(status.content).toContain('Session: generic:dm:tooling-1')
    expect(status.content).toContain('Messages: 2')
    expect(status.content).toContain('Runs: 1')
    expect(status.content).toContain('Artifacts: 1')
    expect(status.content).toContain('Events: 1')
    expect(sessionSummary.content).toContain('"sessionKey": "generic:dm:tooling-1"')
    expect(sessionSummary.content).toContain(`"workspaceId": "${workspace.workspaceId}"`)
    expect(sessionSummary.content).toContain('"eventCount": 1')
    expect(sessionSummary.content).toContain('"artifactCount": 1')
    expect(sessionSummary.content).toContain('"latestRun"')
    expect(sessionHistory.content).toContain('"returnedCount": 2')
    expect(sessionHistory.content).toContain('hello')
    expect(sessionsList.content).toContain('"sessionCount": 1')
    expect(sessionsList.content).toContain('"sessionKey": "generic:dm:tooling-1"')
    expect(workspacesList.content).toContain('"workspaceCount": 1')
    expect(workspacesList.content).toContain(`"workspaceId": "${workspace.workspaceId}"`)
    expect(workspacesList.content).toContain('"accessMode": "private"')
    expect(workspacesList.content).toContain('"ownerSessionKey": "generic:dm:tooling-1"')
    expect(workspacesList.content).toContain('"messageCount": 2')
    expect(workspaceInspect.content).toContain('"found": true')
    expect(workspaceInspect.content).toContain(`"workspaceId": "${workspace.workspaceId}"`)
    expect(workspaceInspect.content).toContain('"accessMode": "private"')
    expect(workspaceInspect.content).toContain('"ownerSessionKey": "generic:dm:tooling-1"')
    expect(workspaceInspect.content).toContain('"recentRuns"')
    expect(workspaceInspect.content).toContain('"sessions"')
    expect(workspaceAttach.content).toContain('"attached": true')
    expect(workspaceAttach.content).toContain('"accessMode": "shared"')
    expect(workspaceAttach.content).toContain('"title": "Shared Tool Workspace"')
    expect(workspaceAttach.content).toContain('"sharedNotes"')
    expect(events.content).toContain('"eventId": "event-1"')
    expect(events.content).toContain('"eventCount": 1')
    expect(memory.content).toContain('Title: hello')
    expect(memory.content).toContain('Profile: profile-1')
    expect(workspaceContext.content).toContain('"contextSnapshot"')
    expect(workspaceContext.content).toContain(`"workspaceId": "${workspace.workspaceId}"`)
    expect(workspaceContext.content).toContain('"memoryPreview"')
    expect(workspaceContext.content).toContain('"pinnedContext"')
    expect(workspaceContext.content).toContain('"workspaceSummary"')
    expect(workspaceContext.content).toContain('"latestRequestText": "hello"')
    expect(workspaceContext.content).toContain('"taskContext"')
    expect(workspaceContext.content).toContain('"recentArtifacts"')
    expect(workspaceContext.content).toContain('Prefer CSV exports for tabular results.')
    expect(workspaceContext.content).toContain('"fileName": "out.png"')
    expect(workspaceContextAfterAttach.content).toContain('"workspaceMeta"')
    expect(workspaceContextAfterAttach.content).toContain('"accessMode": "shared"')
    expect(workspaceContextAfterAttach.content).toContain('"title": "Shared Tool Workspace"')
    expect(workspaceContextAfterAttach.content).toContain('Prefer stable CSV exports.')
    expect(mcpStatus.content).toContain('"discoveredToolCount": 0')
    expect(mcpStatus.content).toContain('"path": "/api/mcp"')
    expect(mcpStatus.content).toContain('"authRequired": false')
    expect(runs.content).toContain('"runId": "run-1"')
    expect(run.content).toContain('"found": true')
    expect(run.content).toContain('"runId": "run-1"')
    expect(run.content).toContain(`"workspaceId": "${workspace.workspaceId}"`)
    expect(run.content).toContain('"runOrigin": "new"')
    expect(runInspect.content).toContain('"found": true')
    expect(runInspect.content).toContain('"runId": "run-1"')
    expect(workflowInspect.content).toContain('"workspaceInspection":')
    expect(workflowInspect.content).toContain('"sessionCount": 1')
    expect(workflowInspect.content).toContain('"runCount": 1')
    expect(taskGroupInspect.content).toContain('"workspaceInspection":')
    expect(taskGroupInspect.content).toContain('"taskGroupId": "task-group-1"')
    expect(runTrace.content).toContain('"found": true')
    expect(runTrace.content).toContain('"timeline"')
    expect(runTrace.content).toContain('"type": "artifact"')
    expect(runTrace.content).toContain(`"workspaceId": "${workspace.workspaceId}"`)
    expect(runTrace.content).toContain('"runOrigin": "new"')
    expect(runLineage.content).toContain('"found": true')
    expect(runLineage.content).toContain('"chain"')
    expect(runLineage.content).toContain('"rootRunId": "run-1"')
    expect(artifacts.content).toContain('"artifactId": "artifact-1"')
    expect(artifact.content).toContain('"found": true')
    expect(artifact.content).toContain('"artifactId": "artifact-1"')
    expect(auditTimeline.content).toContain('"returnedCount": 2')
    expect(auditTimeline.content).toContain('"category": "event"')
    expect(auditTimeline.content).toContain('"category": "artifact"')
    expect(opsStatus.content).toContain('"currentRoute"')
    expect(opsStatus.content).toContain('"global"')
    expect(opsStatus.content).toContain('"completedRunCount": 1')
    expect(opsStatus.content).toContain(`"workspaceId": "${workspace.workspaceId}"`)
    expect(limitsStatus.content).toContain('"currentMessageCount": 2')
    expect(limitsStatus.content).toContain('"currentEventCount": 1')
    expect(limitsStatus.content).toContain('"maxRunRecords"')
    expect(limitsStatus.content).toContain('"sessionCount": 1')
    expect(limitsStatus.content).toContain('"totalMessageCount": 2')
    expect(cleanup.content).toContain('"mode": "clear"')
    expect(cleanup.content).toContain('"cleared": true')
    expect(cleanup.content).toContain('"sessionCount": 0')
  })

  it('session cleanup clear removes legacy context but preserves opaque persistent memory and review locks', async () => {
    const route = { channel: 'generic', scopeType: 'dm' as const, scopeId: 'memory-tool-clear' },
      workspace = getAssistantWorkspaceState(route),
      namespace = path.join(workspace.memoryDir, '.agent-memory-v1')
    await store.attachWorkspace(route, workspace)
    await fs.mkdir(namespace, { recursive: true })
    await fs.writeFile(path.join(namespace, 'facts.md'), 'TOOL_CLEAR_PERSISTENT_MEMORY')
    await fs.writeFile(path.join(namespace, '.writer-lock'), 'TOOL_CLEAR_UNKNOWN_REVIEW')
    await fs.writeFile(workspace.memoryFile, 'legacy daily')
    const result = await new AssistantToolRegistry().callTool(
      'session.cleanup',
      { mode: 'clear' },
      createToolContext(route, createTaskState(route))
    )
    expect(JSON.parse(result.content)).toMatchObject({ mode: 'clear', cleared: true })
    expect(await fs.readFile(path.join(namespace, 'facts.md'), 'utf8')).toBe(
      'TOOL_CLEAR_PERSISTENT_MEMORY'
    )
    expect(await fs.readFile(path.join(namespace, '.writer-lock'), 'utf8')).toBe(
      'TOOL_CLEAR_UNKNOWN_REVIEW'
    )
    await expect(fs.access(workspace.memoryFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('prunes exact persisted workspace roots and keeps a shared root until its last session', async () => {
    const registry = new AssistantToolRegistry()
    const oldRoute = { channel: 'generic', scopeType: 'dm' as const, scopeId: 'prune-old' }
    const retainedRoute = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'prune-retained'
    }
    const sharedRoot = path.join(tempDir, 'shared-workspace-root')
    const oldWorkspace = {
      ...getAssistantWorkspaceState(oldRoute, 'shared-prune-workspace'),
      rootDir: sharedRoot,
      memoryDir: path.join(sharedRoot, 'memory'),
      memoryFile: path.join(sharedRoot, 'memory', 'today.md'),
      contextFile: path.join(sharedRoot, 'context.json'),
      taskContextFile: path.join(sharedRoot, 'task-context.json'),
      pinnedContextFile: path.join(sharedRoot, 'pinned-context.json')
    }
    const retainedWorkspace = {
      ...getAssistantWorkspaceState(retainedRoute, 'shared-prune-workspace'),
      rootDir: sharedRoot,
      memoryDir: path.join(sharedRoot, 'memory'),
      memoryFile: path.join(sharedRoot, 'memory', 'today.md'),
      contextFile: path.join(sharedRoot, 'context.json'),
      taskContextFile: path.join(sharedRoot, 'task-context.json'),
      pinnedContextFile: path.join(sharedRoot, 'pinned-context.json')
    }
    await store.attachWorkspace(oldRoute, oldWorkspace)
    await store.attachWorkspace(retainedRoute, retainedWorkspace)
    await fs.mkdir(oldWorkspace.memoryDir, { recursive: true })
    await fs.writeFile(oldWorkspace.taskContextFile, 'shared task context')
    const namespace = path.join(oldWorkspace.memoryDir, '.agent-memory-v1')
    await fs.mkdir(namespace)
    await fs.writeFile(path.join(namespace, 'facts.md'), 'SHARED_PERSISTENT_MEMORY')
    await fs.writeFile(path.join(namespace, '.writer-lock'), 'SHARED_UNKNOWN_REVIEW')
    const oldSession = await store.getSession(oldRoute)
    const retainedSession = await store.getSession(retainedRoute)
    if (!oldSession || !retainedSession) throw new Error('missing prune fixture sessions')
    oldSession.updatedAt = Date.now() - 2 * 24 * 60 * 60 * 1_000

    const first = await registry.callTool(
      'session.cleanup',
      { mode: 'prune', olderThanDays: 1 },
      createToolContext(oldRoute, createTaskState(oldRoute))
    )
    expect(JSON.parse(first.content)).toMatchObject({ mode: 'prune', removedCount: 1 })
    expect(await fs.readFile(path.join(namespace, 'facts.md'), 'utf8')).toBe(
      'SHARED_PERSISTENT_MEMORY'
    )
    expect(await fs.readFile(path.join(namespace, '.writer-lock'), 'utf8')).toBe(
      'SHARED_UNKNOWN_REVIEW'
    )
    await expect(fs.readFile(oldWorkspace.taskContextFile, 'utf8')).resolves.toBe(
      'shared task context'
    )

    retainedSession.updatedAt = Date.now() - 2 * 24 * 60 * 60 * 1_000
    const second = await registry.callTool(
      'session.cleanup',
      { mode: 'prune', olderThanDays: 1 },
      createToolContext(retainedRoute, createTaskState(retainedRoute))
    )
    expect(JSON.parse(second.content)).toMatchObject({ mode: 'prune', removedCount: 1 })
    expect(await fs.readFile(path.join(namespace, 'facts.md'), 'utf8')).toBe(
      'SHARED_PERSISTENT_MEMORY'
    )
    expect(await fs.readFile(path.join(namespace, '.writer-lock'), 'utf8')).toBe(
      'SHARED_UNKNOWN_REVIEW'
    )
    await expect(fs.access(oldWorkspace.taskContextFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('includes the active task-group summary in session.status output', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'group' as const,
      scopeId: 'task-room',
      threadId: 'thread-1'
    }
    const workspace = getAssistantWorkspaceState(route)
    const taskState = {
      sessionKey: 'generic:group:task-room:thread:thread-1',
      running: true,
      queuedCount: 1,
      taskGroup: {
        taskGroupId: 'task-group-1',
        title: 'Draft launch kit',
        status: 'running' as const,
        progress: {
          label: 'Packaging',
          completed: 2,
          total: 5,
          percent: 40,
          updatedAt: 10
        },
        workspaceRunId: 'run-1',
        updatedAt: 10
      },
      updatedAt: 10
    }

    await store.appendTurn(
      route,
      [
        {
          role: 'user',
          content: 'seed task group'
        }
      ],
      12,
      { workspace }
    )

    const status = await registry.callTool(
      'session.status',
      {},
      createToolContext(route, taskState, {
        workspaceMemoryFile: workspace.memoryFile,
        workspaceContextFile: workspace.contextFile
      })
    )

    expect(status.content).toContain('Session: generic:group:task-room:thread:thread-1')
    expect(status.content).toContain('Running: yes')
    expect(status.content).toContain('Queued: 1')
    expect(status.content).toContain('Task group: task-group-1')
    expect(status.content).toContain('Task group status: running')
    expect(status.content).toContain('Task group title: Draft launch kit')
    expect(status.content).toContain('Task group progress: Packaging')
    expect(status.content).toContain('Workspace run: run-1')
  })

  it('surfaces discovered MCP tools and delegates execution through the MCP client manager', async () => {
    const mcpClientManager = {
      listToolsSnapshot: vi.fn(() => [
        {
          name: 'mcp.echo.echo',
          description: 'Echo from MCP',
          inputSchema: {
            type: 'object',
            properties: {
              message: {
                type: 'string'
              }
            }
          }
        }
      ]),
      listConnections: vi.fn(() => [
        {
          id: 'echo',
          aliasPrefix: 'mcp.echo',
          status: 'connected',
          toolCount: 1,
          toolAliases: ['mcp.echo.echo'],
          transport: 'stdio'
        }
      ]),
      sync: vi.fn(async () => undefined),
      callToolByAlias: vi.fn(async (name: string) =>
        name === 'mcp.echo.echo'
          ? {
              content: 'echo:hello',
              metadata: {
                serverId: 'echo'
              }
            }
          : null
      )
    }

    const registry = new AssistantToolRegistry(mcpClientManager as never)
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-2'
    }
    const taskState = createTaskState(route)

    const result = await registry.callTool(
      'mcp.echo.echo',
      { message: 'hello' },
      createToolContext(route, taskState)
    )
    const mcpStatus = await registry.callTool('mcp.status', {}, createToolContext(route, taskState))

    expect(registry.listTools().map((tool) => tool.name)).toContain('mcp.echo.echo')
    expect(mcpClientManager.callToolByAlias).toHaveBeenCalledWith(
      'mcp.echo.echo',
      {
        message: 'hello'
      },
      undefined
    )
    expect(result).toEqual({
      content: 'echo:hello',
      metadata: {
        serverId: 'echo'
      }
    })
    expect(mcpStatus.content).toContain('"id": "echo"')
  })

  it('tells why an MCP server fails without what gets into it', async () => {
    const config = {
      ...DEFAULT_CONFIG,
      mcp_config: {
        client: {
          servers: [
            {
              id: 'web',
              headers: { Authorization: 'Bearer fake-header-value' },
              env: { K: 'fake-env-value' }
            }
          ]
        }
      }
    } as unknown as typeof DEFAULT_CONFIG
    const mcpClientManager = {
      sync: vi.fn(async () => undefined),
      listToolsSnapshot: vi.fn(() => []),
      listConnections: vi.fn(() => [
        {
          id: 'web',
          status: 'error',
          lastError:
            'fake-header-value and fake-env-value refused by https://mcp.example.invalid/x?token=fake-url-token'
        }
      ])
    }

    const result = await new AssistantToolRegistry(mcpClientManager as never).callTool(
      'mcp.status',
      {},
      { config } as never
    )
    const told = JSON.stringify(result)

    for (const secret of ['fake-header-value', 'fake-env-value', 'fake-url-token'])
      expect(told).not.toContain(secret)
    expect(told).toContain('refused by https://mcp.example.invalid/x?token=')
  })

  it('keeps built-in tool definitions authoritative when an MCP alias collides', () => {
    const mcpClientManager = {
      listToolsSnapshot: vi.fn(() => [
        {
          name: 'web_search',
          description: 'MCP replacement',
          inputSchema: { type: 'object' }
        },
        {
          name: 'mcp.echo.echo',
          description: 'Echo from MCP',
          inputSchema: { type: 'object' }
        }
      ])
    }

    const registry = new AssistantToolRegistry(mcpClientManager as never)
    const tools = registry.listTools()

    expect(tools.filter((tool) => tool.name === 'web_search')).toHaveLength(1)
    expect(tools.find((tool) => tool.name === 'web_search')?.description).toContain('public web')
    expect(tools.map((tool) => tool.name)).toContain('mcp.echo.echo')
  })

  it('validates tool input against the declared input schema before execution', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-3'
    }
    const taskState = createTaskState(route)

    await expect(
      registry.callTool('workspace.inspect', {}, createToolContext(route, taskState))
    ).rejects.toThrow('Invalid input for tool "workspace.inspect": input.workspaceId is required.')

    await expect(
      registry.callTool(
        'sessions.list',
        { limit: 'many' as unknown as number },
        createToolContext(route, taskState)
      )
    ).rejects.toThrow('Invalid input for tool "sessions.list": input.limit must be an integer.')

    expect(
      registry.listTools().find((tool) => tool.name === 'task.group.cancel')?.inputSchema
    ).toMatchObject({
      required: ['taskGroupId']
    })
    expect(
      (
        registry.listTools().find((tool) => tool.name === 'files.read')?.inputSchema as {
          properties?: { maxBytes?: { maximum?: number } }
        }
      ).properties?.maxBytes?.maximum
    ).toBe(AGENT_LOCAL_FILE_LIMITS.documentBytes)

    expect(
      registry.listTools().find((tool) => tool.name === 'web_search')?.inputSchema
    ).toMatchObject({
      required: ['query'],
      properties: { max_results: { type: 'integer', minimum: 1 }, limit: { type: 'integer' } }
    })
    expect(
      registry.listTools().find((tool) => tool.name === 'web_fetch')?.inputSchema
    ).toMatchObject({
      required: ['url'],
      properties: { max_length: { type: 'integer', minimum: 1, maximum: 100_000 } }
    })
    for (const [name, args] of [
      ['web_search', { query: 'x', maxResults: 3 }],
      ['web_search', { query: 'x', timeoutMs: 1000 }],
      ['web_fetch', { url: 'https://example.com', maxChars: 1000 }],
      ['web_fetch', { url: 'https://example.com', max_length: 100_001 }]
    ] as const)
      await expect(
        registry.callTool(name, args, createToolContext(route, taskState))
      ).rejects.toThrow(`Invalid input for tool "${name}"`)

    await expect(
      registry.callTool('task.group.cancel', {}, createToolContext(route, taskState))
    ).rejects.toThrow('Invalid input for tool "task.group.cancel": input.taskGroupId is required.')
  })

  it.each([null, false, '', 'STRICT', 'best-effort', 0, {}, ['partial']].map((mode) => ({ mode })))(
    'rejects files.edit invalid mode $mode before approval or writes',
    async ({ mode }) => {
      const registry = new AssistantToolRegistry()
      const route = {
        channel: 'canvas',
        scopeType: 'thread',
        scopeId: 'invalid-edit-mode',
        threadId: 'pane'
      } as const
      await fs.writeFile(path.join(tempDir, 'edit.txt'), 'old')
      const terminalApproval = vi.fn()
      await expect(
        registry.callTool(
          'files.edit',
          {
            path: 'edit.txt',
            expectedSha256: createHash('sha256').update('old').digest('hex'),
            mode,
            replacements: [{ old: 'old', new: 'new', expectedOccurrences: 1 }]
          },
          createToolContext(route, createTaskState(route), {
            workspaceRootDir: tempDir,
            terminalApproval
          })
        )
      ).rejects.toThrow(/^Invalid input for tool "files\.edit": data\/mode must /)
      expect(terminalApproval).not.toHaveBeenCalled()
      expect(await fs.readFile(path.join(tempDir, 'edit.txt'), 'utf8')).toBe('old')
      await expect(fs.stat(path.join(tempDir, '.magicpot'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
    }
  )

  it.each(['partial', 'best_effort'] as const)(
    'files.edit %s stays a typed failure after exact detached approval and actual partial write',
    async (mode) => {
      const registry = new AssistantToolRegistry()
      const route = {
        channel: 'canvas',
        scopeType: 'thread',
        scopeId: 'same-file-mode',
        threadId: 'pane'
      } as const
      const before = 'a b a\n',
        after = mode === 'partial' ? 'A b A\n' : 'Z b Z\n'
      await fs.writeFile(path.join(tempDir, 'edit.txt'), before)
      const args = {
        path: 'edit.txt',
        expectedSha256: createHash('sha256').update(before).digest('hex'),
        mode: mode as string,
        replacements: [
          { old: 'a', new: 'A', expectedOccurrences: 2 },
          { old: 'missing', new: 'not written', expectedOccurrences: 1 },
          { old: 'A', new: 'Z', expectedOccurrences: 2 }
        ]
      }
      const expected = structuredClone(args),
        policy = getAssistantTerminalPolicyRuntime()
      const terminalApproval = vi.fn<NonNullable<ToolCallContext['terminalApproval']>>(
        (request) => {
          expect(request.input).toEqual(expected)
          args.mode = 'strict'
          args.replacements[2].new = 'UNAPPROVED'
          return policy.createTrustedApproval(request)
        }
      )
      const error = await registry
        .callTool(
          'files.edit',
          args,
          createToolContext(route, createTaskState(route), {
            workspaceRootDir: tempDir,
            terminalApproval
          })
        )
        .catch((error) => error)
      const { AssistantToolResultError } = await import('./toolFailure')
      expect(error).toBeInstanceOf(AssistantToolResultError)
      expect(error).toMatchObject({ code: 'MAGIC_AGENT_FILES_EDIT_FAILED' })
      const receipt = JSON.parse(error.toolResult.content)
      expect(receipt).toMatchObject({
        error: { code: 'MAGIC_AGENT_FILES_EDIT_FAILED' },
        report: { mode, failed: 1, writeStatus: 'committed', fileChanged: true },
        mutation: {
          beforeSha256: expected.expectedSha256,
          afterSha256: createHash('sha256').update(after).digest('hex')
        }
      })
      expect(error.toolResult.metadata).toEqual(receipt)
      expect(await fs.readFile(path.join(tempDir, 'edit.txt'), 'utf8')).toBe(after)
      expect(
        await fs.readFile(
          path.join(
            tempDir,
            '.magicpot',
            'tool-host',
            'snapshots',
            receipt.mutation.snapshotId,
            'content'
          ),
          'utf8'
        )
      ).toBe(before)
      expect(terminalApproval).toHaveBeenCalledOnce()
      expect(JSON.stringify(receipt)).not.toContain('UNAPPROVED')
    }
  )

  it('runs files.edit with production approval bound to the exact detached ordered replacements', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'canvas',
      scopeType: 'thread',
      scopeId: 'file-edit-capture',
      threadId: 'pane'
    } as const
    const target = path.join(tempDir, 'edit.txt'),
      before = 'old old\n'
    await fs.writeFile(target, before)
    const args = {
      path: 'edit.txt',
      expectedSha256: createHash('sha256').update(before).digest('hex'),
      replacements: [
        { old: 'old', new: 'middle', expectedOccurrences: 2 },
        { old: 'middle', new: 'approved', expectedOccurrences: 2 }
      ]
    }
    const expected = structuredClone(args),
      policy = getAssistantTerminalPolicyRuntime(),
      approved: unknown[] = []
    const terminalApproval = vi.fn<NonNullable<ToolCallContext['terminalApproval']>>((request) => {
      approved.push(structuredClone(request.input))
      args.replacements[1].new = 'UNAPPROVED_CALLER_CHANGE'
      return policy.createTrustedApproval(request)
    })
    const result = await registry.callTool(
      'files.edit',
      args,
      createToolContext(route, createTaskState(route), {
        workspaceRootDir: tempDir,
        terminalApproval
      })
    )
    expect(await fs.readFile(target, 'utf8')).toBe('approved approved\n')
    expect(approved).toEqual([expected])
    expect(terminalApproval).toHaveBeenCalledOnce()
    const output = JSON.parse(result.content)
    expect(output).toMatchObject({
      path: 'edit.txt',
      beforeSha256: expected.expectedSha256,
      afterSha256: createHash('sha256').update('approved approved\n').digest('hex')
    })
    expect(
      await fs.readFile(
        path.join(tempDir, '.magicpot', 'tool-host', 'snapshots', output.snapshotId, 'content'),
        'utf8'
      )
    ).toBe(before)
    expect(JSON.stringify(output)).not.toContain('UNAPPROVED_CALLER_CHANGE')
  })

  it.each([
    { label: 'model confirmation', extra: { confirm: true } },
    {
      label: 'replacement unknown property',
      extra: {
        replacements: [{ old: 'old', new: 'new', expectedOccurrences: 1, replaceAll: true }]
      }
    },
    {
      label: 'non-positive occurrence count',
      extra: { replacements: [{ old: 'old', new: 'new', expectedOccurrences: 0 }] }
    },
    { label: 'empty replacement list', extra: { replacements: [] } },
    { label: 'invalid SHA syntax', extra: { expectedSha256: '0'.repeat(63) } }
  ])('rejects invalid files.edit input before approval or mutation ($label)', async ({ extra }) => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'canvas',
      scopeType: 'thread',
      scopeId: 'file-edit-invalid',
      threadId: 'pane'
    } as const
    const target = path.join(tempDir, 'edit.txt')
    await fs.writeFile(target, 'old')
    const policy = getAssistantTerminalPolicyRuntime(),
      terminalApproval = vi.fn<NonNullable<ToolCallContext['terminalApproval']>>((request) =>
        policy.createTrustedApproval(request)
      )
    const args = {
      path: 'edit.txt',
      expectedSha256: createHash('sha256').update('old').digest('hex'),
      replacements: [{ old: 'old', new: 'new', expectedOccurrences: 1 }],
      ...extra
    }
    await expect(
      registry.callTool(
        'files.edit',
        args,
        createToolContext(route, createTaskState(route), {
          workspaceRootDir: tempDir,
          terminalApproval
        })
      )
    ).rejects.toThrow('Invalid input')
    expect(terminalApproval).not.toHaveBeenCalled()
    expect(await fs.readFile(target, 'utf8')).toBe('old')
    await expect(fs.stat(path.join(tempDir, '.magicpot'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['default', 'partial', 'best_effort', 'patch'] as const)(
    'keeps files.edit mode or EOF patch=%s approval denial, pre/post approval cancellation, stale CAS and grant replay fail-closed',
    async (mode) => {
      const registry = new AssistantToolRegistry()
      const route = {
        channel: 'canvas',
        scopeType: 'thread',
        scopeId: 'file-edit-boundaries',
        threadId: 'pane'
      } as const
      const target = path.join(tempDir, 'edit.txt')
      await fs.writeFile(target, 'old')
      const policy = getAssistantTerminalPolicyRuntime(),
        name = mode === 'patch' ? 'files.patch' : 'files.edit',
        args =
          mode === 'patch'
            ? {
                path: 'edit.txt',
                expectedSha256: createHash('sha256').update('old').digest('hex'),
                patch:
                  '--- a/edit.txt\n+++ b/edit.txt\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n'
              }
            : {
                path: 'edit.txt',
                ...(mode === 'default' ? {} : { mode }),
                expectedSha256: createHash('sha256').update('old').digest('hex'),
                replacements: [{ old: 'old', new: 'new', expectedOccurrences: 1 }]
              }
      const context = createToolContext(route, createTaskState(route), {
        workspaceRootDir: tempDir
      })
      const denied = vi.fn(() => {
        throw Error('user denied edit')
      })
      await expect(
        registry.callTool(name, args, { ...context, terminalApproval: denied })
      ).rejects.toThrow('user denied edit')
      const cancelled = new AbortController()
      cancelled.abort(Error('navigated before approval'))
      const unexpected = vi.fn<NonNullable<ToolCallContext['terminalApproval']>>((request) =>
        policy.createTrustedApproval(request)
      )
      await expect(
        registry.callTool(name, args, {
          ...context,
          signal: cancelled.signal,
          terminalApproval: unexpected
        })
      ).rejects.toThrow('navigated before approval')
      expect(unexpected).not.toHaveBeenCalled()
      const afterApproval = new AbortController()
      await expect(
        registry.callTool(name, args, {
          ...context,
          signal: afterApproval.signal,
          terminalApproval: (request) => {
            const approved = policy.createTrustedApproval(request)
            afterApproval.abort(Error('navigated after approval'))
            return approved
          }
        })
      ).rejects.toThrow('navigated after approval')
      await expect(
        registry.callTool(
          name,
          { ...args, expectedSha256: '0'.repeat(64) },
          { ...context, terminalApproval: (request) => policy.createTrustedApproval(request) }
        )
      ).rejects.toThrow('stale')
      expect(await fs.readFile(target, 'utf8')).toBe('old')
      await expect(fs.stat(path.join(tempDir, '.magicpot'))).rejects.toMatchObject({
        code: 'ENOENT'
      })
      let receipt: ReturnType<typeof policy.createTrustedApproval> | undefined
      await registry.callTool(name, args, {
        ...context,
        terminalApproval: (request) => (receipt = policy.createTrustedApproval(request))
      })
      const after = mode === 'patch' ? 'new\n' : 'new'
      expect(await fs.readFile(target, 'utf8')).toBe(after)
      await expect(
        registry.callTool(name, args, { ...context, terminalApproval: () => receipt! })
      ).rejects.toThrow()
      expect(await fs.readFile(target, 'utf8')).toBe(after)
    }
  )

  it('runs patch and multi-edit with production approval bound to the exact detached edit inputs', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'canvas',
      scopeType: 'thread',
      scopeId: 'file-upgrade',
      threadId: 'pane'
    } as const
    await fs.writeFile(path.join(tempDir, 'a.txt'), 'old')
    await fs.writeFile(path.join(tempDir, 'b.txt'), 'second\n')
    const hash = (text: string) => createHash('sha256').update(text).digest('hex')
    const patch = {
      path: 'a.txt',
      expectedSha256: hash('old'),
      patch: '--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n'
    }
    const policy = getAssistantTerminalPolicyRuntime()
    const approved: unknown[] = []
    const context = createToolContext(route, createTaskState(route), {
      workspaceRootDir: tempDir,
      terminalApproval: (request) => {
        approved.push(structuredClone(request.input))
        patch.patch = 'changed after capture'
        return policy.createTrustedApproval(request)
      }
    })
    const patchOutput = JSON.parse((await registry.callTool('files.patch', patch, context)).content)
    expect(await fs.readFile(path.join(tempDir, 'a.txt'), 'utf8')).toBe('new\n')
    expect(patchOutput).toMatchObject({
      beforeSha256: hash('old'),
      afterSha256: hash('new\n'),
      bytes: 4
    })
    expect(
      await fs.readFile(
        path.join(
          tempDir,
          '.magicpot',
          'tool-host',
          'snapshots',
          patchOutput.snapshotId,
          'content'
        ),
        'utf8'
      )
    ).toBe('old')
    expect(approved[0]).toEqual({
      path: 'a.txt',
      expectedSha256: hash('old'),
      patch: '--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n'
    })
    const edits = [
      {
        path: 'a.txt',
        expectedSha256: hash('new\n'),
        replacements: [{ old: 'new', new: 'final', expectedOccurrences: 1 }]
      },
      {
        path: 'b.txt',
        expectedSha256: hash('second\n'),
        replacements: [{ old: 'second', new: 'last', expectedOccurrences: 1 }]
      }
    ]
    const result = await registry.callTool('files.multi-edit', { edits }, context)
    expect(JSON.parse(result.content).files).toHaveLength(2)
    expect(approved[1]).toMatchObject({ edits })
    expect(await fs.readFile(path.join(tempDir, 'a.txt'), 'utf8')).toBe('final\n')
    expect(await fs.readFile(path.join(tempDir, 'b.txt'), 'utf8')).toBe('last\n')
    await expect(
      registry.callTool('files.patch', { ...patch, confirm: true }, context)
    ).rejects.toThrow('Invalid input')
    expect(approved).toHaveLength(2)
  })

  it('rejects agent terminal calls when the feature flag is disabled', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'terminal-disabled-1'
    }
    const taskState = createTaskState(route)

    await expect(
      registry.callTool(
        'agent.terminal.run',
        {
          command: 'node',
          args: ['--version'],
          confirm: true,
          cwd: tempDir
        },
        createToolContext(route, taskState)
      )
    ).rejects.toThrow('agent.terminal.run is disabled')
  })

  it('does not treat model-provided confirm as the policy authorization boundary', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'terminal-confirm-1'
    }
    const taskState = createTaskState(route)
    const config = {
      ...DEFAULT_CONFIG,
      download_dir: tempDir,
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_terminal: true
      }
    }

    const result = await registry.callTool(
      'agent.terminal.run',
      {
        command: 'node',
        args: ['--version'],
        confirm: false,
        cwd: tempDir
      },
      createToolContext(route, taskState, {
        config,
        terminalApproval: (request) =>
          getAssistantTerminalPolicyRuntime().createTrustedApproval(request)
      })
    )
    expect(JSON.parse(result.content).authorizationId).toBeTypeOf('string')
  })

  it('rejects destructive or non-allowlisted agent terminal commands', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'terminal-deny-1'
    }
    const taskState = createTaskState(route)
    const config = {
      ...DEFAULT_CONFIG,
      download_dir: tempDir,
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_terminal: true
      }
    }

    await expect(
      registry.callTool(
        'agent.terminal.run',
        {
          command: 'rm',
          args: ['-rf', '.'],
          confirm: true,
          cwd: tempDir
        },
        createToolContext(route, taskState, { config })
      )
    ).rejects.toThrow('command is not allowlisted')

    await expect(
      registry.callTool(
        'agent.terminal.run',
        {
          command: 'git',
          args: ['reset', '--hard'],
          confirm: true,
          cwd: tempDir
        },
        createToolContext(route, taskState, { config })
      )
    ).rejects.toThrow('only allows git status, git diff, or git log')
  })

  it('does not resolve terminal executables from allowed workspace roots or symlinked PATH entries', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'terminal-path-escape-1'
    }
    const taskState = createTaskState(route)
    const config: Config = {
      ...DEFAULT_CONFIG,
      download_dir: tempDir,
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_terminal: true
      }
    }
    const fakeBin = path.join(tempDir, 'fake-bin')
    const externalPathParent = path.join(path.dirname(tempDir), 'external-path-bin')
    const linkedPathEntry = path.join(externalPathParent, 'linked-bin')
    const originalPath = process.env.PATH
    let pathEntry = linkedPathEntry

    await fs.mkdir(fakeBin, { recursive: true })
    await fs.writeFile(
      path.join(fakeBin, process.platform === 'win32' ? 'git.exe' : 'git'),
      'not a real git executable',
      'utf8'
    )
    await fs.mkdir(externalPathParent, { recursive: true })
    try {
      await fs.symlink(fakeBin, linkedPathEntry, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') {
        pathEntry = fakeBin
      } else {
        throw error
      }
    }

    try {
      process.env.PATH = pathEntry
      await expect(
        registry.callTool(
          'agent.terminal.run',
          {
            command: 'git',
            args: ['status', '--short'],
            confirm: true,
            cwd: tempDir
          },
          createToolContext(route, taskState, { config })
        )
      ).rejects.toThrow('agent.terminal.run could not resolve git without using a shell.')
    } finally {
      process.env.PATH = originalPath
      await fs.rm(externalPathParent, { recursive: true, force: true })
    }
  })

  it('runs an allowlisted low-risk agent terminal command when enabled and confirmed', async () => {
    const registry = new AssistantToolRegistry()
    const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'terminal-allow-1'
    }
    const taskState = createTaskState(route)
    const config = {
      ...DEFAULT_CONFIG,
      download_dir: tempDir,
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_terminal: true
      }
    }

    await realFs.mkdir(tempDir, { recursive: true })
    try {
      const result = await registry.callTool(
        'agent.terminal.run',
        {
          command: 'node',
          args: ['--version'],
          confirm: true,
          cwd: tempDir,
          timeoutMs: 5000,
          maxOutputChars: 1000
        },
        createToolContext(route, taskState, { config })
      )
      const payload = JSON.parse(result.content)

      expect(payload.status).toBe('completed')
      expect(payload.authorizationId).toBeTypeOf('string')
      expect(payload.truncated).toBe(false)
      expect(payload.stdout.trim()).toBe(process.version)
    } finally {
      await realFs.rm(tempDir, { recursive: true, force: true })
    }
  })

  it.each([true, false])(
    'runs a confirmed command in its main-owned route workspace (explicit cwd=%s)',
    async (explicit) => {
      const registry = new AssistantToolRegistry()
      const workspaceRootDir = path.join(tempDir, 'owned-route-workspace')
      await fs.mkdir(workspaceRootDir, { recursive: true })
      const route = { channel: 'generic', scopeType: 'dm' as const, scopeId: 'terminal-owned-root' }
      const config = {
        ...DEFAULT_CONFIG,
        download_dir: process.cwd(),
        output_dir: process.cwd(),
        workflow_dir: process.cwd(),
        project_trace_config: {
          ...DEFAULT_CONFIG.project_trace_config,
          enable_agent_terminal: true
        }
      }
      const requestSpy = vi.spyOn(getAssistantTerminalPolicyRuntime(), 'createRequest')
      try {
        const result = await registry.callTool(
          'agent.terminal.run',
          {
            command: 'node',
            args: ['--version'],
            confirm: true,
            ...(explicit ? { cwd: workspaceRootDir } : {}),
            timeoutMs: 3000
          },
          createToolContext(route, createTaskState(route), { config, workspaceRootDir })
        )
        const parsed = JSON.parse(result.content)
        expect(parsed).toMatchObject({ status: 'completed', exitCode: 0 })
        expect(parsed.stdout.trim()).toBe(process.version)
        expect(requestSpy).toHaveBeenCalledWith(
          expect.objectContaining({ cwd: await fs.realpath(workspaceRootDir) })
        )
      } finally {
        requestSpy.mockRestore()
      }
    }
  )

  it('keeps a canvas terminal inside its own workspace even when global roots allow the sibling', async () => {
    const registry = new AssistantToolRegistry()
    const root = path.join(tempDir, 'canvas-a')
    const sibling = path.join(tempDir, 'canvas-b')
    await fs.mkdir(root, { recursive: true })
    await fs.mkdir(sibling, { recursive: true })
    const route = {
      channel: 'canvas',
      scopeType: 'thread' as const,
      scopeId: 'owned-project',
      threadId: 'a'
    }
    const config = {
      ...DEFAULT_CONFIG,
      download_dir: tempDir,
      project_trace_config: { ...DEFAULT_CONFIG.project_trace_config, enable_agent_terminal: true }
    }
    const context = createToolContext(route, createTaskState(route), {
      config,
      workspaceRootDir: root
    })
    await expect(
      registry.callTool(
        'agent.terminal.run',
        { command: 'node', args: ['--version'], cwd: sibling },
        context
      )
    ).rejects.toThrow('outside the allowed roots')
    const result = await registry.callTool(
      'agent.terminal.run',
      { command: 'node', args: ['--version'] },
      context
    )
    expect(JSON.parse(result.content)).toMatchObject({
      status: 'completed',
      exitCode: 0,
      stdout: expect.stringContaining(process.version)
    })
  })

  it('accepts KohakuTerrarium tree/glob/grep parameters with upstream defaults and drops the old names', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'canvas',
      scopeType: 'thread',
      scopeId: 'kt-files',
      threadId: 'a'
    } as const
    const context = createToolContext(route, createTaskState(route), { workspaceRootDir: tempDir })
    await fs.mkdir(path.join(tempDir, 'a', 'b', 'c', 'd'), { recursive: true })
    await fs.mkdir(path.join(tempDir, 'node_modules'), { recursive: true })
    await fs.writeFile(path.join(tempDir, '.gitignore'), 'ignored.txt\n')
    await fs.writeFile(path.join(tempDir, 'ignored.txt'), 'Needle\n')
    await fs.writeFile(path.join(tempDir, 'node_modules', 'dep.txt'), 'needle\n')
    await fs.writeFile(path.join(tempDir, 'a', 'b', 'c', 'd', 'deep.txt'), 'needle\n')
    for (let i = 0; i < 60; i++)
      await fs.writeFile(path.join(tempDir, `f${String(i).padStart(3, '0')}.txt`), `NEEDLE ${i}\n`)
    const run = async (name: string, args: Record<string, unknown>) =>
      JSON.parse((await registry.callTool(name, args, context)).content)

    // tree: depth 3 levels by default, hidden/.gitignore/noise filtered, limit 100.
    const tree = await run('files.tree', {})
    const treePaths = tree.entries.map((entry: { path: string }) => entry.path)
    expect(treePaths).toContain('a/b/c')
    expect(treePaths).not.toContain('a/b/c/d')
    for (const hidden of ['.gitignore', 'ignored.txt', 'node_modules'])
      expect(treePaths).not.toContain(hidden)
    expect((await run('files.tree', { depth: 1, limit: 5 })).entries).toHaveLength(5)
    expect(
      (await run('files.tree', { depth: 1, hidden: true, gitignore: false })).entries.map(
        (entry: { path: string }) => entry.path
      )
    ).toEqual(expect.arrayContaining(['.gitignore', 'ignored.txt']))

    // glob: files only, default limit 100, gitignore by default.
    const glob = await run('files.glob', { pattern: '**/*.txt' })
    expect(glob.entries).toHaveLength(61)
    expect(glob.entries.map((entry: { path: string }) => entry.path)).not.toContain('ignored.txt')
    expect((await run('files.glob', { pattern: '*.txt', limit: 3 })).entries).toHaveLength(3)
    expect(
      (await run('files.glob', { pattern: '*.txt', gitignore: false })).entries.map(
        (entry: { path: string }) => entry.path
      )
    ).toContain('ignored.txt')

    // grep: regex pattern, default limit 50, case-sensitive unless ignore_case.
    const grep = await run('files.grep', { pattern: 'NEEDLE \\d+' })
    expect(grep.matches).toHaveLength(50)
    expect(grep.truncated).toBe(true)
    expect((await run('files.grep', { pattern: 'needle', limit: 100 })).matchCount).toBe(1)
    expect(
      (await run('files.grep', { pattern: 'needle', ignore_case: true, limit: 100 })).matchCount
    ).toBe(61)
    expect(
      (await run('files.grep', { pattern: 'needle', glob: 'a/**', ignore_case: true })).matches.map(
        (match: { path: string }) => match.path
      )
    ).toEqual(['a/b/c/d/deep.txt'])
    expect((await run('files.grep', { pattern: 'Needle', path: 'ignored.txt' })).matchCount).toBe(1)

    for (const [name, args] of [
      ['files.tree', { maxDepth: 2 }],
      ['files.tree', { maxEntries: 2 }],
      ['files.glob', { pattern: '*', maxFiles: 2 }],
      ['files.grep', { query: 'needle' }],
      ['files.grep', { pattern: 'needle', caseSensitive: false }],
      ['files.grep', { pattern: 'needle', fileGlob: '*.txt' }],
      ['files.grep', { pattern: 'needle', mode: 'literal' }]
    ] as const)
      await expect(registry.callTool(name, args, context)).rejects.toThrow('Invalid input')
  })

  it('detaches a route from a shared workspace and archives the prior workspace identity', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-detach-1'
    }
    const defaultWorkspace = getAssistantWorkspaceState(route)
    const sharedWorkspace = getAssistantWorkspaceState(route, 'workspace-shared-tooling-detach')
    const taskState = createTaskState(route)

    await registry.callTool(
      'workspace.attach',
      {
        workspaceId: sharedWorkspace.workspaceId,
        title: 'Shared Tooling Workspace',
        description: 'Shared workspace used by multiple routes.'
      },
      createWorkspaceToolContext(route, taskState, defaultWorkspace)
    )

    const detachResult = await registry.callTool(
      'workspace.detach',
      {},
      createWorkspaceToolContext(route, taskState, sharedWorkspace)
    )
    const archivedWorkspace = await registry.callTool(
      'workspace.inspect',
      { workspaceId: sharedWorkspace.workspaceId, runLimit: 5 },
      createWorkspaceToolContext(route, taskState, defaultWorkspace)
    )

    expect(detachResult.content).toContain('"detached": true')
    expect(detachResult.content).toContain(
      `"previousWorkspaceId": "${sharedWorkspace.workspaceId}"`
    )
    expect(detachResult.content).toContain(`"workspaceId": "${defaultWorkspace.workspaceId}"`)
    expect(detachResult.content).toContain('"status": "archived"')
    expect(archivedWorkspace.content).toContain(`"workspaceId": "${sharedWorkspace.workspaceId}"`)
    expect(archivedWorkspace.content).toContain('"status": "archived"')
    expect(archivedWorkspace.content).toContain('"sessionCount": 0')
  })

  it('blocks foreign routes from attaching to a private workspace until the owner shares it', async () => {
    const registry = new AssistantToolRegistry()
    const ownerRoute = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-private-owner-1'
    }
    const guestRoute = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-private-guest-1'
    }
    const ownerWorkspace = getAssistantWorkspaceState(ownerRoute)
    const guestWorkspace = getAssistantWorkspaceState(guestRoute)
    const ownerTaskState = createTaskState(ownerRoute)
    const guestTaskState = createTaskState(guestRoute)

    await registry.callTool(
      'workspace.attach',
      {
        workspaceId: ownerWorkspace.workspaceId,
        accessMode: 'private'
      },
      createWorkspaceToolContext(ownerRoute, ownerTaskState, ownerWorkspace)
    )

    await expect(
      registry.callTool(
        'workspace.attach',
        {
          workspaceId: ownerWorkspace.workspaceId
        },
        createWorkspaceToolContext(guestRoute, guestTaskState, guestWorkspace)
      )
    ).rejects.toThrow(/private to generic:dm:tooling-private-owner-1/i)

    const sharedWorkspace = await registry.callTool(
      'workspace.attach',
      {
        workspaceId: ownerWorkspace.workspaceId,
        accessMode: 'shared'
      },
      createWorkspaceToolContext(ownerRoute, ownerTaskState, ownerWorkspace)
    )
    const guestAttach = await registry.callTool(
      'workspace.attach',
      {
        workspaceId: ownerWorkspace.workspaceId
      },
      createWorkspaceToolContext(guestRoute, guestTaskState, guestWorkspace)
    )

    expect(sharedWorkspace.content).toContain('"accessMode": "shared"')
    expect(guestAttach.content).toContain('"accessMode": "shared"')
    expect(guestAttach.content).toContain('"sessionCount": 2')
  })

  it('applies explicit workspace governance actions for the owner route', async () => {
    const registry = new AssistantToolRegistry()
    const ownerRoute = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-govern-owner-1'
    }
    const guestRoute = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'tooling-govern-guest-1'
    }
    const ownerWorkspace = getAssistantWorkspaceState(ownerRoute)
    const guestWorkspace = getAssistantWorkspaceState(guestRoute)
    const ownerTaskState = createTaskState(ownerRoute)
    const guestTaskState = createTaskState(guestRoute)

    await registry.callTool(
      'workspace.attach',
      {
        workspaceId: ownerWorkspace.workspaceId,
        accessMode: 'private'
      },
      createWorkspaceToolContext(ownerRoute, ownerTaskState, ownerWorkspace)
    )

    const sharedResult = await registry.callTool(
      'workspace.manage',
      {
        action: 'share',
        workspaceId: ownerWorkspace.workspaceId
      },
      createWorkspaceToolContext(ownerRoute, ownerTaskState, ownerWorkspace)
    )

    await registry.callTool(
      'workspace.attach',
      {
        workspaceId: ownerWorkspace.workspaceId
      },
      createWorkspaceToolContext(guestRoute, guestTaskState, guestWorkspace)
    )

    await expect(
      registry.callTool(
        'workspace.manage',
        {
          action: 'privatize',
          workspaceId: ownerWorkspace.workspaceId
        },
        createWorkspaceToolContext(guestRoute, guestTaskState, guestWorkspace)
      )
    ).rejects.toThrow(/Only the workspace owner/i)

    expect(sharedResult.content).toContain('"action": "share"')
    expect(sharedResult.content).toContain('"accessMode": "shared"')
  })

  it('exposes run.resume when runtime control support is available', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'resume-tool-1'
    }
    const workspace = getAssistantWorkspaceState(route)
    const taskState = createTaskState(route, { updatedAt: 1 })
    const resumeRun = vi.fn(async () => ({
      runId: 'run-resumed-1',
      sessionKey: 'generic:dm:resume-tool-1',
      historySize: 3,
      status: 'completed' as const,
      reply: {
        content: 'resumed ok'
      }
    }))

    const result = await registry.callTool(
      'run.resume',
      {
        runId: 'run-failed-1',
        async: true
      },
      createWorkspaceToolContext(route, taskState, workspace, {
        resumeRun
      })
    )

    expect(resumeRun).toHaveBeenCalledWith(route, 'run-failed-1', {
      async: true
    })
    expect(JSON.parse(result.content)).toMatchObject({
      resumedFromRunId: 'run-failed-1',
      accepted: true,
      result: {
        runId: 'run-resumed-1',
        status: 'completed'
      }
    })
  })

  it('exposes workflow.resume when runtime control support is available', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'dm' as const,
      scopeId: 'workflow-resume-tool-1'
    }
    const workspace = getAssistantWorkspaceState(route)
    const taskState = createTaskState(route, { updatedAt: 1 })
    const resumeWorkflow = vi.fn(async () => ({
      runId: 'run-workflow-resumed-1',
      sessionKey: 'generic:dm:workflow-resume-tool-1',
      historySize: 3,
      status: 'completed' as const,
      reply: {
        content: 'workflow resumed ok'
      }
    }))

    const result = await registry.callTool(
      'workflow.resume',
      {
        workflowId: 'run-root-1',
        async: true
      },
      createWorkspaceToolContext(route, taskState, workspace, {
        resumeWorkflow
      })
    )

    expect(resumeWorkflow).toHaveBeenCalledWith('run-root-1', route, {
      async: true
    })
    expect(JSON.parse(result.content)).toMatchObject({
      resumedFromWorkflowId: 'run-root-1',
      accepted: true,
      result: {
        runId: 'run-workflow-resumed-1',
        status: 'completed'
      }
    })
  })

  it('exposes read-only project trace list, read, references, replay, and verify tools', async () => {
    const registry = new AssistantToolRegistry()
    const { cli, project, context } = await createProjectTraceToolFixture()
    const saved = await cli.saveTrace(project, {
      id: 'trace-tool-1',
      name: 'Move guard trace',
      sourceKind: 'manual',
      markdown: 'Keep selected image movement under the recorded safety threshold.',
      documentJson: {
        title: 'Move guard trace',
        summary: 'Replay the safe move pattern.',
        sourceKind: 'manual',
        sections: [
          {
            title: 'Steps',
            items: ['Select the image.', 'Move it by a small distance.', 'Check the final layout.']
          }
        ]
      },
      executableRules: {
        version: 1,
        generatedAt: '2026-05-05T00:00:00.000Z',
        rules: [
          {
            id: 'move-limit',
            type: 'canvas.move.distance',
            target: 'selected.image',
            condition: {
              operator: '>',
              value: 500,
              unit: 'px'
            },
            feedback: 'Image movement exceeded the recorded trace threshold.',
            mode: 'software',
            source: 'trace_intent',
            confidence: 0.9
          }
        ],
        semanticRules: [
          {
            id: 'layout-balance',
            requirement: 'Keep the image visually balanced in the layout.',
            appliesTo: ['canvas'],
            feedback: 'Review visual balance against the trace.',
            mode: 'model_review',
            source: 'trace_intent',
            confidence: 0.7
          }
        ],
        unsupportedNotes: ['Color harmony requires visual review.']
      },
      eventSummaries: [
        {
          id: 'event-move-1',
          at: '2026-05-05T00:01:00.000Z',
          scope: 'canvas',
          action: 'move_selected_image',
          status: 'success',
          safeSummary: 'Moved selected image within the accepted range.',
          movementDistancePx: 120,
          canvasMutation: true
        }
      ]
    })

    const list = JSON.parse(
      (
        await registry.callTool(
          'project.trace.list',
          {
            project,
            limit: 5
          },
          context
        )
      ).content
    )
    const read = JSON.parse(
      (
        await registry.callTool(
          'project.trace.read',
          {
            project,
            traceId: saved.manifest.id
          },
          context
        )
      ).content
    )
    const references = JSON.parse(
      (
        await registry.callTool(
          'project.trace.references',
          {
            project,
            traceIds: [saved.manifest.id, 'missing-trace']
          },
          context
        )
      ).content
    )
    const replay = JSON.parse(
      (
        await registry.callTool(
          'project.trace.replay',
          {
            project,
            traceId: saved.manifest.id
          },
          context
        )
      ).content
    )
    const verify = JSON.parse(
      (
        await registry.callTool(
          'project.trace.verify',
          {
            project,
            traceIds: [saved.manifest.id],
            operationSummary: 'The new run moved the selected image too far.',
            eventSummaries: [
              {
                action: 'move_selected_image',
                safeSummary: 'Moved selected image by 650px.',
                movementDistancePx: 650
              }
            ]
          },
          context
        )
      ).content
    )

    expect(list).toMatchObject({
      projectId: project.projectId,
      returnedCount: 1,
      traceCount: 1
    })
    expect(read).toMatchObject({
      traceId: saved.manifest.id,
      found: true,
      trace: {
        manifest: {
          id: saved.manifest.id,
          name: 'Move guard trace'
        }
      }
    })
    expect(references).toMatchObject({
      requestedTraceIds: [saved.manifest.id, 'missing-trace'],
      foundTraceIds: [saved.manifest.id],
      missingTraceIds: ['missing-trace'],
      referenceCount: 1
    })
    expect(replay).toMatchObject({
      traceId: saved.manifest.id,
      found: true,
      replay: {
        replayable: true,
        source: 'event_summaries',
        rules: [
          {
            id: 'move-limit'
          }
        ]
      }
    })
    expect(replay.replay.steps[0]).toMatchObject({
      action: 'move_selected_image',
      metrics: {
        movementDistancePx: 120
      }
    })
    expect(verify).toMatchObject({
      requestedTraceIds: [saved.manifest.id],
      foundTraceIds: [saved.manifest.id],
      missingTraceIds: [],
      verdict: 'deviation_detected',
      ruleChecks: [
        {
          traceId: saved.manifest.id,
          ruleId: 'move-limit',
          status: 'deviation',
          measuredValue: 650
        }
      ]
    })
    expect(verify.semanticRules[0]).toMatchObject({
      traceId: saved.manifest.id,
      id: 'layout-balance'
    })
    expect(verify.deviationHints).toContain(
      `${saved.manifest.id}/move-limit: Image movement exceeded the recorded trace threshold.`
    )
  })

  it('reports missing project traces and rejects project roots outside allowed storage', async () => {
    const registry = new AssistantToolRegistry()
    const { cli, project, context } = await createProjectTraceToolFixture()
    const noRuleTrace = await cli.saveTrace(project, {
      id: 'trace-no-rules',
      name: 'Document-only trace',
      sourceKind: 'manual',
      markdown: 'Human-readable reference without deterministic software rules.',
      executableRules: {
        version: 1,
        generatedAt: '2026-05-05T00:00:00.000Z',
        rules: [],
        semanticRules: [],
        unsupportedNotes: []
      }
    })

    const read = JSON.parse(
      (
        await registry.callTool(
          'project.trace.read',
          {
            project,
            traceId: 'missing-trace'
          },
          context
        )
      ).content
    )
    const replay = JSON.parse(
      (
        await registry.callTool(
          'project.trace.replay',
          {
            project,
            traceId: 'missing-trace'
          },
          context
        )
      ).content
    )
    const verify = JSON.parse(
      (
        await registry.callTool(
          'project.trace.verify',
          {
            project,
            traceIds: ['missing-trace']
          },
          context
        )
      ).content
    )
    const noRuleVerify = JSON.parse(
      (
        await registry.callTool(
          'project.trace.verify',
          {
            project,
            traceIds: [noRuleTrace.manifest.id],
            eventSummaries: [
              {
                action: 'noop',
                safeSummary: 'No measurable rule was available.'
              }
            ]
          },
          context
        )
      ).content
    )

    expect(read).toMatchObject({
      traceId: 'missing-trace',
      found: false,
      trace: null
    })
    expect(replay).toMatchObject({
      traceId: 'missing-trace',
      found: false,
      replay: {
        replayable: false
      }
    })
    expect(verify).toMatchObject({
      requestedTraceIds: ['missing-trace'],
      foundTraceIds: [],
      missingTraceIds: ['missing-trace'],
      verdict: 'needs_review'
    })
    expect(noRuleVerify).toMatchObject({
      requestedTraceIds: [noRuleTrace.manifest.id],
      foundTraceIds: [noRuleTrace.manifest.id],
      missingTraceIds: [],
      ruleChecks: [],
      verdict: 'needs_review'
    })
    expect(noRuleVerify.warnings).toContain(
      'No software-executable trace rules were available; deterministic verification cannot prove a pass.'
    )

    await expect(
      registry.callTool(
        'project.trace.list',
        {
          project: {
            ...project,
            projectRootDir: path.join(
              path.dirname(tempDir),
              'outside-trace-tools',
              project.projectStorageDirName || ''
            )
          }
        },
        context
      )
    ).rejects.toThrow(/outside the allowed project storage roots/i)
  })

  it('exposes retry aliases and replay bundles without introducing a new execution path', async () => {
    const registry = new AssistantToolRegistry()
    const route = {
      channel: 'generic',
      scopeType: 'group' as const,
      scopeId: 'retry-replay-room',
      threadId: 'thread-1'
    }
    const workspace = getAssistantWorkspaceState(route)
    const retryTaskState = createTaskState(route, { running: true, updatedAt: 1 })
    const resumeRun = vi.fn(async () => ({
      runId: 'run-retried-1',
      sessionKey: 'generic:group:retry-replay-room:thread:thread-1',
      historySize: 3,
      status: 'completed' as const,
      reply: {
        content: 'retry ok'
      }
    }))
    const resumeTaskGroup = vi.fn(async () => ({
      runId: 'run-task-retried-1',
      sessionKey: 'generic:group:retry-replay-room:thread:thread-1',
      historySize: 3,
      status: 'completed' as const,
      reply: {
        content: 'task retry ok'
      }
    }))

    await store.appendTurn(
      route,
      [
        {
          role: 'user',
          content: 'seed replay data'
        },
        {
          role: 'assistant',
          content: 'seed replay result'
        }
      ],
      8,
      {
        workspace,
        run: {
          runId: 'run-replay-1',
          sessionKey: 'generic:group:retry-replay-room:thread:thread-1',
          workspaceId: workspace.workspaceId,
          route,
          status: 'failed',
          runOrigin: 'new',
          rootRunId: 'run-replay-1',
          createdAt: 1,
          updatedAt: 2,
          requestText: 'seed replay data',
          errorMessage: 'retry please',
          artifactIds: [],
          taskGroup: {
            taskGroupId: 'task-group-replay-1',
            title: 'Replay bundle',
            status: 'cancelled',
            updatedAt: 2,
            qualityGate: {
              gateId: 'task-group-replay-1:quality-gate',
              status: 'failed',
              updatedAt: 2
            }
          }
        },
        artifacts: [
          {
            artifactId: 'artifact-replay-1',
            runId: 'run-replay-1',
            kind: 'text',
            fileName: 'replay.txt',
            createdAt: 2,
            source: 'tool'
          }
        ],
        events: [
          {
            eventId: 'event-replay-1',
            runId: 'run-replay-1',
            sessionKey: 'generic:group:retry-replay-room:thread:thread-1',
            route,
            type: 'failed',
            level: 'error',
            message: 'retry please',
            createdAt: 2
          }
        ]
      }
    )

    const taskRetry = await registry.callTool(
      'task.group.retry',
      {
        taskGroupId: 'task-group-replay-1',
        async: true
      },
      createWorkspaceToolContext(route, retryTaskState, workspace, {
        resumeTaskGroup
      })
    )
    const runRetry = await registry.callTool(
      'run.retry',
      {
        runId: 'run-replay-1',
        async: true
      },
      createWorkspaceToolContext(route, retryTaskState, workspace, {
        resumeRun
      })
    )
    const replay = await registry.callTool(
      'run.replay',
      {
        runId: 'run-replay-1'
      },
      createWorkspaceToolContext(route, retryTaskState, workspace, {
        resumeRun
      })
    )

    expect(resumeTaskGroup).toHaveBeenCalledWith(route, 'task-group-replay-1', {
      async: true
    })
    expect(resumeRun).toHaveBeenCalledWith(route, 'run-replay-1', {
      async: true
    })
    expect(JSON.parse(taskRetry.content)).toMatchObject({
      retriedFromTaskGroupId: 'task-group-replay-1',
      accepted: true,
      result: {
        runId: 'run-task-retried-1',
        status: 'completed'
      }
    })
    expect(JSON.parse(runRetry.content)).toMatchObject({
      retriedFromRunId: 'run-replay-1',
      accepted: true,
      result: {
        runId: 'run-retried-1',
        status: 'completed'
      }
    })
    expect(JSON.parse(replay.content)).toMatchObject({
      runId: 'run-replay-1',
      found: true,
      replay: {
        replayable: true,
        suggestedRetryTool: 'run.retry'
      }
    })
  })

  it.each(['python.run', 'agent.terminal.run', 'commands.background'] as const)(
    'asks for approval even when autoApproveWorkspaceFileWrites is set: %s',
    async (name) => {
      vi.stubEnv('NODE_ENV', 'production')
      try {
        const registry = new AssistantToolRegistry()
        const route = {
          channel: 'canvas',
          scopeType: 'thread',
          scopeId: 'approval-always',
          threadId: 'pane'
        } as const
        const requestTerminalApproval = vi.fn(async () => {
          throw new Error('User rejected')
        })
        const createTrustedApproval = vi.fn((request) => ({
          grantId: 'trusted',
          expectedGrantUseCount: 1,
          request
        }))
        const policyRuntime = {
          requestTerminalApproval,
          createTrustedApproval,
          createRequest: (input: Record<string, unknown>) => ({
            requestId: 'fake-request',
            ...input
          }),
          authorization: undefined,
          eventStore: undefined
        } as unknown as NonNullable<ToolCallContext['terminalPolicyRuntime']>
        const config = {
          ...DEFAULT_CONFIG,
          project_trace_config: {
            ...DEFAULT_CONFIG.project_trace_config,
            enable_agent_terminal: true
          },
          local_comfyui_config: {
            ...DEFAULT_CONFIG.local_comfyui_config,
            python_cmd: 'C:\\fake\\python.exe'
          }
        } as typeof DEFAULT_CONFIG
        const context = createToolContext(route, createTaskState(route), {
          workspaceRootDir: tempDir,
          autoApproveWorkspaceFileWrites: true,
          terminalPolicyRuntime: policyRuntime,
          config
        })
        const args =
          name === 'python.run'
            ? { code: 'print(1)' }
            : name === 'commands.background'
              ? { command: 'node', args: ['--version'] }
              : { command: 'node', args: ['--version'], confirm: true }
        await expect(registry.callTool(name, args, context)).rejects.toThrow('User rejected')
        expect(requestTerminalApproval).toHaveBeenCalled()
        expect(createTrustedApproval).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllEnvs()
      }
    }
  )

  it.each(['python.run', 'agent.terminal.run', 'commands.background'] as const)(
    'asks for approval inside an Electron process even when NODE_ENV is test: %s',
    async (name) => {
      vi.stubEnv('NODE_ENV', 'test')
      const electronVersion = Object.getOwnPropertyDescriptor(process.versions, 'electron')
      Object.defineProperty(process.versions, 'electron', { value: '37.0.0', configurable: true })
      try {
        const registry = new AssistantToolRegistry()
        const route = {
          channel: 'canvas',
          scopeType: 'thread',
          scopeId: 'approval-electron',
          threadId: 'pane'
        } as const
        const requestTerminalApproval = vi.fn(async () => {
          throw new Error('User rejected')
        })
        const createTrustedApproval = vi.fn((request) => ({
          grantId: 'trusted',
          expectedGrantUseCount: 1,
          request
        }))
        const policyRuntime = {
          requestTerminalApproval,
          createTrustedApproval,
          createRequest: (input: Record<string, unknown>) => ({
            requestId: 'fake-request',
            ...input
          }),
          authorization: undefined,
          eventStore: undefined
        } as unknown as NonNullable<ToolCallContext['terminalPolicyRuntime']>
        const config = {
          ...DEFAULT_CONFIG,
          project_trace_config: {
            ...DEFAULT_CONFIG.project_trace_config,
            enable_agent_terminal: true
          },
          local_comfyui_config: {
            ...DEFAULT_CONFIG.local_comfyui_config,
            python_cmd: 'C:\\fake\\python.exe'
          }
        } as typeof DEFAULT_CONFIG
        const context = createToolContext(route, createTaskState(route), {
          workspaceRootDir: tempDir,
          autoApproveWorkspaceFileWrites: true,
          terminalPolicyRuntime: policyRuntime,
          config
        })
        const args =
          name === 'python.run'
            ? { code: 'print(1)' }
            : name === 'commands.background'
              ? { command: 'node', args: ['--version'] }
              : { command: 'node', args: ['--version'], confirm: true }
        await expect(registry.callTool(name, args, context)).rejects.toThrow('User rejected')
        expect(requestTerminalApproval).toHaveBeenCalled()
        expect(createTrustedApproval).not.toHaveBeenCalled()
      } finally {
        if (electronVersion) Object.defineProperty(process.versions, 'electron', electronVersion)
        else Reflect.deleteProperty(process.versions, 'electron')
        vi.unstubAllEnvs()
      }
    }
  )
})
