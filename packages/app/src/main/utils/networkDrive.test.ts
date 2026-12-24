import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isOnNetworkDrive } from './networkDrive'

vi.unmock('node:fs')

const reports = (real: string) => vi.spyOn(realpathSync, 'native').mockReturnValue(real)

afterEach(() => vi.restoreAllMocks())

describe('isOnNetworkDrive', () => {
  it('is false for a local folder and for an in-memory database', () => {
    expect(isOnNetworkDrive(path.join(os.tmpdir(), 'db.sqlite'))).toBe(false)
    expect(isOnNetworkDrive(':memory:')).toBe(false)
  })

  describe.runIf(process.platform === 'win32')('on Windows', () => {
    it.each(['\\\\nas\\share\\folder', '\\\\?\\UNC\\nas\\share', '\\\\192.168.1.2\\share'])(
      'is true when the real path is %s',
      (real) => {
        reports(real)
        expect(isOnNetworkDrive(os.tmpdir())).toBe(true)
      }
    )

    it.each(['C:\\folder', '\\\\?\\C:\\folder', '\\\\.\\pipe\\name'])(
      'is false when the real path is %s',
      (real) => {
        reports(real)
        expect(isOnNetworkDrive(os.tmpdir())).toBe(false)
      }
    )

    it('asks about the nearest folder that exists', () => {
      const real = reports('\\\\nas\\share')
      const missing = path.join(os.tmpdir(), 'no-such-folder-here', 'deeper', 'db.sqlite')
      expect(isOnNetworkDrive(missing)).toBe(true)
      expect(real).toHaveBeenCalledWith(path.resolve(os.tmpdir()))
    })

    it('is false when the real path cannot be read', () => {
      vi.spyOn(realpathSync, 'native').mockImplementation(() => {
        throw new Error('unreachable')
      })
      expect(isOnNetworkDrive(os.tmpdir())).toBe(false)
    })
  })

  it('is false on other systems', () => {
    reports('\\\\nas\\share')
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    try {
      expect(isOnNetworkDrive(os.tmpdir())).toBe(false)
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform)
    }
  })
})
