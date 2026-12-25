import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertPolicyRequest,
  createFilesToolPolicyRequest,
  createTerminalPolicyRequest,
  type PolicyRequest,
  type PolicyRule
} from '../../../shared/magicAgentPlatform2'
import { mapDriveOf } from '../../tests/mappedDriveFake'
import { MagicAgentEventStore } from '../persistence/eventStore'
import { MagicAgentPolicyAuthorizationService } from '../policy'
import {
  CommandJobsToolHost,
  FilesToolHost,
  GitToolHost,
  NotebookExecutionCoordinator,
  NotebookToolHost,
  PythonToolHost,
  TerminalRunToolHost
} from '.'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const actor = { kind: 'agent', id: 'agent-1' } as const
const approver = { kind: 'user', id: 'approver-1' } as const
const folders: string[] = []
const stores: MagicAgentEventStore[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

/** A real folder, spelled as the file system answers before the drive is "mapped". */
function makeFolder(name: string): string {
  const folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), `mapped-${name}-`)))
  folders.push(folder)
  return folder
}

function authorize(rule: Omit<PolicyRule, 'ruleId' | 'priority' | 'explanation'>) {
  const store = new MagicAgentEventStore(':memory:')
  stores.push(store)
  return new MagicAgentPolicyAuthorizationService({
    store,
    rules: [{ ruleId: 'mapped', priority: 1, explanation: 'mapped drive test', ...rule }],
    policyVersion: 'test',
    storeId: randomUUID(),
    trustedApprovers: [approver]
  })
}

function grant(authorization: MagicAgentPolicyAuthorizationService, request: PolicyRequest) {
  const grantId = `grant-${randomUUID()}`
  const now = Date.now()
  authorization.createApprovalGrant({
    grantId,
    request,
    approvedBy: approver,
    issuedAt: now,
    expiresAt: now + 60_000,
    maxUses: 1,
    idempotencyKey: grantId
  })
  return { grantId, expectedGrantUseCount: 0 }
}

const ids = () => ({ authorizationId: randomUUID(), idempotencyKey: randomUUID() })

function pathRequest(
  tool: string,
  action: 'filesystem.read' | 'filesystem.write' | 'notebook.write',
  requested: string
) {
  return createFilesToolPolicyRequest({
    requestId: randomUUID(),
    actor,
    target: { kind: 'tool', id: tool },
    action,
    toolInput: { path: requested },
    filesystem: { paths: [requested] }
  })
}

const notebookDocument = JSON.stringify({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    {
      id: 'code-1',
      cell_type: 'code',
      metadata: {},
      source: ['1 + 1'],
      execution_count: 1,
      outputs: []
    }
  ]
})

describe.runIf(process.platform === 'win32')('tool hosts on a mapped drive', () => {
  it('files: reads and writes by the drive letter, and a junction out stays shut', async () => {
    const root = makeFolder('files')
    const outside = makeFolder('files-outside')
    writeFileSync(path.join(root, 'note.txt'), 'on the drive')
    writeFileSync(path.join(outside, 'secret.txt'), 'outside')
    symlinkSync(outside, path.join(root, 'link'), 'junction')
    const authorization = authorize({
      effect: 'allow-with-constraints',
      constraints: { allowedRoots: [root], allowedToolNames: ['files.read', 'files.write'] }
    })
    mapDriveOf(root)
    const host = await FilesToolHost.create(authorization, { allowedRoots: [root] })
    const read = (file: string) =>
      host.read({
        ...ids(),
        request: pathRequest('files.read', 'filesystem.read', file),
        input: { path: file }
      })
    const write = (file: string) => {
      const request = pathRequest('files.write', 'filesystem.write', file)
      return host.write({
        ...ids(),
        request,
        input: { path: file, content: 'written', create: true },
        ...grant(authorization, request)
      })
    }

    await expect(read('note.txt')).resolves.toMatchObject({ content: 'on the drive' })
    await write('new.txt')
    expect(readFileSync(path.join(root, 'new.txt'), 'utf8')).toBe('written')
    await expect(read('link/secret.txt')).rejects.toThrow('not readable')
    await expect(write('link/new.txt')).rejects.toThrow('not writable')
    expect(existsSync(path.join(outside, 'new.txt'))).toBe(false)
  })

  it('git: runs in the drive folder, also for a worktree that names its git dir by the share', async () => {
    const root = makeFolder('git')
    const outside = makeFolder('git-outside')
    // Git writes the share name into the .git file of a worktree made on a mapped drive.
    const written = (folder: string) =>
      `gitdir: //nas/Desktop/${folder.slice(path.parse(folder).root.length).replace(/\\/g, '/')}\n`
    const worktree = (name: string, gitDir: string) => {
      mkdirSync(gitDir, { recursive: true })
      mkdirSync(path.join(root, name))
      writeFileSync(path.join(root, name, '.git'), written(gitDir))
    }
    worktree('wt', path.join(root, '.git', 'worktrees', 'wt'))
    worktree('stray', path.join(outside, 'gitdir'))
    const authorization = authorize({
      effect: 'allow-with-constraints',
      constraints: {
        allowedRoots: [root],
        allowedToolNames: ['git.status'],
        requireNoShell: true
      }
    })
    mapDriveOf(root)
    const directories: unknown[] = []
    const answerHead = `if (process.argv.includes('rev-parse')) console.log('1'.repeat(40))`
    const host = await GitToolHost.create(authorization, {
      allowedRoots: [root],
      // Stands in for git, and like git needs a working directory that exists.
      spawn: (_command, args, options) => {
        directories.push(options.cwd)
        return spawn(process.execPath, ['-e', answerHead, '--', ...args], {
          ...options,
          env: { ...options.env, SystemRoot: process.env.SystemRoot }
        })
      }
    })
    const status = (repository: string) =>
      host.status({
        ...ids(),
        request: assertPolicyRequest({
          discriminator: 'magic-agent.policy-request.v1',
          version: 1,
          requestId: randomUUID(),
          actor,
          origin: 'assistant',
          action: 'git.status',
          target: { kind: 'tool', id: 'git.status' },
          input: {},
          effects: [{ kind: 'filesystem.read', risk: 'read' }]
        }),
        input: { repository }
      })

    await expect(status('wt')).resolves.toMatchObject({ head: '1'.repeat(40) })
    expect(new Set(directories)).toEqual(new Set([path.join(root, 'wt')]))
    await expect(status('stray')).rejects.toThrow('escapes the workspace')
  })

  it('notebook: reads and rewrites by the drive letter, and a junction out stays shut', async () => {
    const root = makeFolder('notebook')
    const outside = makeFolder('notebook-outside')
    const file = path.join(root, 'a.ipynb')
    writeFileSync(file, notebookDocument)
    writeFileSync(path.join(outside, 'b.ipynb'), notebookDocument)
    symlinkSync(outside, path.join(root, 'link'), 'junction')
    const authorization = authorize({
      effect: 'allow-with-constraints',
      constraints: { allowedRoots: [root], allowedToolNames: ['notebook.read', 'notebook.write'] }
    })
    mapDriveOf(root)
    const host = await NotebookToolHost.create(authorization, { allowedRoots: [root] })
    const read = (requested: string) =>
      host.read({
        ...ids(),
        request: pathRequest('notebook.read', 'filesystem.read', requested),
        input: { path: requested }
      })

    await expect(read('a.ipynb')).resolves.toMatchObject({ kernelPersistent: false })
    const request = pathRequest('notebook.write', 'notebook.write', 'a.ipynb')
    // Rewriting takes a snapshot first, which checks that its folder is not a link.
    await host.clearOutputs({
      ...ids(),
      request,
      input: {
        path: 'a.ipynb',
        expectedSha256: createHash('sha256').update(notebookDocument).digest('hex'),
        cellIds: ['code-1']
      },
      ...grant(authorization, request)
    })
    expect(readFileSync(file, 'utf8')).toContain('"execution_count":null')
    await expect(read('link/b.ipynb')).rejects.toThrow('Symlinks are not allowed')
  })

  it('notebook execution: works in the drive folder, and a junction out stays shut', async () => {
    const root = makeFolder('execution')
    const outside = makeFolder('execution-outside')
    writeFileSync(path.join(root, 'a.ipynb'), notebookDocument)
    writeFileSync(path.join(outside, 'b.ipynb'), notebookDocument)
    symlinkSync(outside, path.join(root, 'link'), 'junction')
    mapDriveOf(root)
    const coordinator = new NotebookExecutionCoordinator(
      authorize({ effect: 'deny' }),
      { start: vi.fn(), status: vi.fn(), read: vi.fn(), stop: vi.fn() },
      {
        workspaceRoot: root,
        provenance: {
          executable: 'python',
          sha256: 'a'.repeat(64),
          implementation: 'CPython',
          version: '3.test',
          platform: process.platform
        }
      }
    )
    const request = (notebook: string) =>
      coordinator.createPolicyRequest({
        target: 'notebook.execute-all',
        routeKey: 'r',
        sessionId: 's',
        path: notebook
      })

    const execute = (notebook: string) =>
      coordinator.executeAll({
        ...ids(),
        request: request(notebook),
        path: notebook,
        routeKey: 'r',
        sessionId: 's',
        expectedSha256: 'b'.repeat(64),
        expectedGeneration: 0
      })

    expect(request('a.ipynb').filesystem?.cwd).toBe(root)
    // The file is found and read; only the stale hash stops the run.
    await expect(execute('a.ipynb')).rejects.toThrow('expectedSha256 is stale')
    await expect(execute('link/b.ipynb')).rejects.toThrow('Symlinks are not allowed')
  })

  it('python: works in the drive folder, and a junction out stays shut', () => {
    const root = makeFolder('python')
    const outside = makeFolder('python-outside')
    mkdirSync(path.join(root, 'sub'))
    writeFileSync(path.join(root, 'sub', 'run.py'), 'print(1)')
    symlinkSync(outside, path.join(root, 'link'), 'junction')
    mapDriveOf(root)
    const python = new PythonToolHost({
      workspaceRoot: root,
      interpreter: 'python',
      manager: { background: vi.fn(), status: vi.fn(), read: vi.fn(), stop: vi.fn() },
      probe: () => ({
        executable: 'python',
        sha256: 'a'.repeat(64),
        implementation: 'CPython',
        version: '3.test',
        platform: process.platform
      })
    })
    const request = (input: { code?: string; file?: string; cwd?: string }) =>
      python.createPolicyRequest({
        target: 'python.run',
        routeKey: 'r',
        sessionId: 's',
        ...input
      })

    expect(request({ file: 'sub/run.py', cwd: 'sub' }).filesystem?.cwd).toBe(path.join(root, 'sub'))
    expect(request({ code: 'print(1)' }).filesystem?.cwd).toBe(root)
    expect(() => request({ code: 'print(1)', cwd: 'link' })).toThrow('Linked Python paths')
  })

  it('terminal: starts the command in the drive folder, and a junction out stays shut', async () => {
    const root = makeFolder('terminal')
    const outside = makeFolder('terminal-outside')
    symlinkSync(outside, path.join(root, 'link'), 'junction')
    const authorization = authorize({
      effect: 'require-approval',
      approvalRequirement: {
        scopeKind: 'request',
        scopeValue: '*',
        maxUses: 1,
        expiresInMs: 60_000,
        reason: 'test approval'
      }
    })
    mapDriveOf(root)
    const host = new TerminalRunToolHost(authorization, {
      allowedRoots: [root],
      allowedCommands: [process.execPath]
    })
    const run = (cwd: string) => {
      const args = ['-e', 'process.stdout.write(process.cwd())']
      const request = createTerminalPolicyRequest({
        requestId: randomUUID(),
        actor,
        target: { kind: 'tool', id: 'terminal.run' },
        command: process.execPath,
        args,
        cwd,
        filesystem: { cwd, allowedRoots: [root] }
      })
      return host.run({
        ...ids(),
        request,
        command: process.execPath,
        args,
        cwd,
        ...grant(authorization, request)
      })
    }

    // The command reports its own working directory: a drive folder, never \\server\share.
    await expect(run(root)).resolves.toMatchObject({ exitCode: 0, stdout: root })
    await expect(run(path.join(root, 'link'))).rejects.toThrow('outside Tool Host allowed roots')
  }, 30_000)

  it('command jobs: keeps records in the drive workspace and not behind a junction', () => {
    const root = makeFolder('jobs')
    const linked = makeFolder('jobs-linked')
    const outside = makeFolder('jobs-outside')
    symlinkSync(outside, path.join(linked, '.magicpot'), 'junction')
    const authorization = authorize({ effect: 'deny' })
    mapDriveOf(root)

    expect(() => new CommandJobsToolHost(authorization, { workspaceRoot: root })).not.toThrow()
    expect(() => new CommandJobsToolHost(authorization, { workspaceRoot: linked })).toThrow(
      'escapes the workspace'
    )
  })
})
