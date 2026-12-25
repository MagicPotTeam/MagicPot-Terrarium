import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mapDriveOf } from '../tests/mappedDriveFake'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const app = vi.hoisted(() => ({ data: '' }))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: () => ({ pathMap: { data: app.data } }) }))
vi.mock('../figplugin/checkpointEncryption', () => ({
  checkpointCodec: {
    available: () => true,
    encrypt: (text: string) => Buffer.from(text),
    decrypt: (data: Buffer) => data.toString('utf8')
  }
}))

describe.runIf(process.platform === 'win32')(
  'dispatch owner with app data on a mapped drive',
  () => {
    let factory: typeof import('./providerDispatchOwner')

    beforeEach(async () => {
      app.data = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'mp-owner-mapped-')))
      vi.resetModules()
      factory = await import('./providerDispatchOwner')
    })

    afterEach(async () => {
      await factory.shutdownProviderDispatchOwner().catch(() => {})
      vi.restoreAllMocks()
      rmSync(app.data, { recursive: true, force: true })
    })

    it('opens under the drive letter', async () => {
      mkdirSync(path.join(app.data, 'agent-thread-dispatch'))
      mapDriveOf(app.data)
      const owner = await factory.getProviderDispatchOwner()
      expect((owner as unknown as { root: string }).root).toBe(
        path.join(app.data, 'agent-thread-dispatch')
      )
    })

    it('still refuses an owner folder that is a link', async () => {
      const other = path.join(app.data, 'other')
      mkdirSync(other)
      symlinkSync(other, path.join(app.data, 'agent-thread-dispatch'), 'junction')
      mapDriveOf(app.data)
      await expect(factory.getProviderDispatchOwner()).rejects.toThrow('unsafe ownership path')
    })
  }
)
