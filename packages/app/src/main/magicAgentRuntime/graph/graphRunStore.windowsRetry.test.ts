import fs from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createNodeTestArtifactDir } from '../../testSupport/nodeTestArtifacts'
import { MagicAgentGraphRunStore } from './graphRunStore'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

const SESSION_KEY = 'agent:agent-retry:thread:thread-retry'
const RUN_ID = 'run-windows-retry'

const run = () => ({
  runId: RUN_ID,
  graphId: 'graph-windows-retry',
  status: 'completed' as const,
  createdAt: 1,
  updatedAt: 2,
  route: {
    scopeType: 'agent' as const,
    scopeId: 'agent-retry',
    threadId: 'thread-retry',
    channel: 'chat'
  },
  sessionKey: SESSION_KEY,
  request: { graphId: 'graph-windows-retry', input: {} },
  input: '{}',
  channels: [],
  outputs: [],
  nodeRuns: []
})

const locked = (code: 'EPERM' | 'EBUSY' | 'EACCES') =>
  Object.assign(new Error(`${code}: operation not permitted, rename`), { code })

describe('MagicAgentGraphRunStore Windows rename lock retries', () => {
  it('retries a briefly locked rename through the save call site and keeps the run file atomic', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const root = await createNodeTestArtifactDir('magic-agent-run-store-windows-retry')
    dirs.push(root)
    const store = new MagicAgentGraphRunStore(root)
    try {
      await store.save(run())
      const runPath = store['runFilePath'](SESSION_KEY, RUN_ID)
      const runDir = path.dirname(runPath)
      const committed = await fs.readFile(runPath, 'utf8')
      const renameSpy = vi
        .spyOn(fs, 'rename')
        .mockRejectedValueOnce(locked('EPERM'))
        .mockRejectedValueOnce(locked('EBUSY'))

      await store.save({ ...run(), updatedAt: 3 })

      expect(renameSpy).toHaveBeenCalledTimes(3)
      const after = await fs.readFile(runPath, 'utf8')
      expect(JSON.parse(after)).toMatchObject({ runId: RUN_ID, updatedAt: 3 })
      expect(after).not.toBe(committed)
      expect((await fs.readdir(runDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, 'platform', platformDescriptor)
      }
    }
  })

  it('rejects visibly after exhausting the bounded retries and keeps the previous valid run bytes', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    const root = await createNodeTestArtifactDir('magic-agent-run-store-windows-exhaust')
    dirs.push(root)
    const store = new MagicAgentGraphRunStore(root)
    try {
      await store.save(run())
      const runPath = store['runFilePath'](SESSION_KEY, RUN_ID)
      const runDir = path.dirname(runPath)
      const committed = await fs.readFile(runPath, 'utf8')
      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValue(locked('EBUSY'))

      await expect(store.save({ ...run(), updatedAt: 3 })).rejects.toThrow('EBUSY')

      expect(renameSpy).toHaveBeenCalledTimes(5)
      expect(await fs.readFile(runPath, 'utf8')).toBe(committed)
      expect((await fs.readdir(runDir)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, 'platform', platformDescriptor)
      }
    }
  })
})
