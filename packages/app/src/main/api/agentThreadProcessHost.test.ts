import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

import { mapDriveOf, SHARE } from '../tests/mappedDriveFake'
import {
  acquireThreadProcessOperation,
  ensureThreadProcessDirectory
} from './agentThreadProcessHost'

// Windows reports the real path of C:\a as \\nas\Desktop\a.
// An entry of `moved` stands for a link that leads that one path somewhere else.
const actualNative = realpathSync.native
const mapDrive = (moved: Record<string, string> = {}) =>
  vi
    .spyOn(realpathSync, 'native')
    .mockImplementation((file) =>
      (moved[String(file)] ?? String(actualNative(file))).replace(
        /^[a-z]:\\/i,
        '\\\\nas\\Desktop\\'
      )
    )

let root = ''
beforeEach(() => {
  root = String(actualNative(mkdtempSync(path.join(tmpdir(), 'thread-process-host-'))))
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

describe.runIf(process.platform === 'win32')(
  'process metadata directories on a mapped network drive',
  () => {
    it('reuses ordinary directories', () => {
      const made = ensureThreadProcessDirectory(root, '.magicpot/command-jobs')
      mapDrive()
      expect(ensureThreadProcessDirectory(root, '.magicpot/command-jobs')).toBe(made)
    })

    it('still refuses a directory whose real path leads elsewhere', () => {
      mkdirSync(path.join(root, '.magicpot'))
      mapDrive({ [path.join(root, '.magicpot')]: path.join(root, 'other') })
      expect(() => ensureThreadProcessDirectory(root, '.magicpot/command-jobs')).toThrow(
        'Linked script metadata directories'
      )
    })

    it('gives one lock to a folder named by the drive letter and by the share', () => {
      mapDriveOf(root)
      const byShare = path.join(SHARE, root.slice(path.parse(root).root.length))
      const release = acquireThreadProcessOperation(root, 'conversation')
      try {
        expect(() => acquireThreadProcessOperation(byShare, 'conversation')).toThrow(
          'Another process mutation'
        )
      } finally {
        release()
      }
      acquireThreadProcessOperation(byShare, 'conversation')()
    })
  }
)
