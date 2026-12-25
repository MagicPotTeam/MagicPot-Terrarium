import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')
const h = vi.hoisted(() => ({ data: '' }))
vi.mock('electron', () => ({
  webContents: { fromId: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() }
}))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: () => ({ pathMap: { data: h.data } }) }))
vi.mock('../config/config', () => ({ getConfig: () => ({ project_trace_config: {} }) }))
// The stores only need a reversible codec here, not the operating system's key store.
vi.mock('../figplugin/checkpointEncryption', () => ({
  checkpointCodec: {
    available: () => true,
    encrypt: (text: string) => Buffer.from(text, 'utf8'),
    decrypt: (data: Buffer) => data.toString('utf8')
  }
}))

import { closeAgentThreadGoalStore, getAgentThreadGoalStore } from './agentThreadGoals'
import { getAgentThreadHtmlRuntime } from './agentThreadHtmlRuntime'

// Windows reports the real path of C:\a as \\nas\Desktop\a.
const actualNative = realpathSync.native
beforeEach(() => {
  h.data = String(actualNative(mkdtempSync(path.join(tmpdir(), 'mapped-storage-root-'))))
  vi.spyOn(realpathSync, 'native').mockImplementation((file) =>
    String(actualNative(file)).replace(/^[a-z]:\\/i, '\\\\nas\\Desktop\\')
  )
})
afterEach(async () => {
  await closeAgentThreadGoalStore()
  vi.restoreAllMocks()
  rmSync(h.data, { recursive: true, force: true })
})

describe.runIf(process.platform === 'win32')(
  'stores under a data folder on a mapped network drive',
  () => {
    it('opens the goal store there', async () => {
      await expect(getAgentThreadGoalStore()).resolves.toBeDefined()
      expect(existsSync(path.join(h.data, 'agent-thread-goals', 'goals-v1.sqlite'))).toBe(true)
    })

    it('reports usable HTML execution storage there', async () => {
      expect((await getAgentThreadHtmlRuntime()).status()).toMatchObject({
        available: true,
        canInitialize: true
      })
    })
  }
)
