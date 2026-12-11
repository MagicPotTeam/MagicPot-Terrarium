import fs from 'node:fs/promises'
import path from 'node:path'
import { vol } from 'memfs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { renameTempFileWithWindowsLockRetry, writeJsonFileAtomic } from './jsonPersistence'

const ROOT = '/json-persistence'
const FILE_PATH = path.join(ROOT, 'state.json')
const TEMP_PATH = path.join(ROOT, '.state.json.tmp')
const permissionIt = process.platform === 'win32' ? it.skip : it

describe('writeJsonFileAtomic', () => {
  beforeEach(() => {
    vol.reset()
  })

  permissionIt('preserves an existing destination file mode when rewriting it', async () => {
    await fs.mkdir(ROOT, { recursive: true })
    await fs.writeFile(FILE_PATH, '{"old":true}\n', { mode: 0o640 })
    await fs.chmod(FILE_PATH, 0o640)

    await writeJsonFileAtomic(FILE_PATH, { updated: true })

    expect((await fs.stat(FILE_PATH)).mode & 0o777).toBe(0o640)
    expect(JSON.parse(await fs.readFile(FILE_PATH, 'utf8'))).toEqual({ updated: true })
  })

  permissionIt('uses a restrictive mode for a new destination file', async () => {
    await writeJsonFileAtomic(FILE_PATH, { created: true })

    expect((await fs.stat(FILE_PATH)).mode & 0o777).toBe(0o600)
  })

  it('removes a new temp file when the atomic rename fails', async () => {
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('rename failed'))

    await expect(writeJsonFileAtomic(FILE_PATH, { uncommitted: true })).rejects.toThrow(
      'rename failed'
    )

    await expect(fs.stat(FILE_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await fs.readdir(ROOT)).filter((name) => name.endsWith('.tmp'))).toEqual([])
    renameSpy.mockRestore()
  })

  it('flushes the temp file before the rename and writes the same output', async () => {
    const calls: string[] = []
    const originalOpen = fs.open.bind(fs)
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args)
      return new Proxy(handle, {
        get(target, property) {
          const value = Reflect.get(target, property)
          if (typeof value !== 'function') return value
          return (...callArgs: unknown[]) => {
            calls.push(String(property))
            return value.apply(target, callArgs)
          }
        }
      })
    })
    const originalRename = fs.rename.bind(fs)
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      calls.push('rename')
      await originalRename(from, to)
    })
    try {
      await writeJsonFileAtomic(FILE_PATH, { flushed: true }, { fsync: true })
    } finally {
      openSpy.mockRestore()
      renameSpy.mockRestore()
    }

    expect(calls).toEqual(['writeFile', 'sync', 'close', 'rename'])
    expect(await fs.readFile(FILE_PATH, 'utf8')).toBe(
      `${JSON.stringify({ flushed: true }, null, 2)}\n`
    )
    expect((await fs.readdir(ROOT)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('removes the temp file when the flush fails', async () => {
    await fs.mkdir(ROOT, { recursive: true })
    await fs.writeFile(FILE_PATH, '{"old":true}\n')
    const originalOpen = fs.open.bind(fs)
    const openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const handle = await originalOpen(...args)
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'sync') return async () => Promise.reject(new Error('flush failed'))
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
    })
    try {
      await expect(
        writeJsonFileAtomic(FILE_PATH, { uncommitted: true }, { fsync: true })
      ).rejects.toThrow('flush failed')
    } finally {
      openSpy.mockRestore()
    }

    expect(await fs.readFile(FILE_PATH, 'utf8')).toBe('{"old":true}\n')
    expect((await fs.readdir(ROOT)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  permissionIt('forces the requested mode on an existing file and on created folders', async () => {
    await fs.mkdir(ROOT, { recursive: true })
    await fs.writeFile(FILE_PATH, '{"old":true}\n', { mode: 0o644 })
    await fs.chmod(FILE_PATH, 0o644)
    const nestedPath = path.join(ROOT, 'created', 'state.json')

    await writeJsonFileAtomic(FILE_PATH, { updated: true }, { mode: 0o600 })
    await writeJsonFileAtomic(nestedPath, { created: true }, { mode: 0o600, dirMode: 0o700 })

    expect((await fs.stat(FILE_PATH)).mode & 0o777).toBe(0o600)
    expect((await fs.stat(nestedPath)).mode & 0o777).toBe(0o600)
    expect((await fs.stat(path.dirname(nestedPath))).mode & 0o777).toBe(0o700)
  })

  const windowsIt = process.platform === 'win32' ? it : it.skip

  windowsIt('retries a briefly locked rename on Windows when asked to', async () => {
    const locked = () =>
      Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    const renameSpy = vi
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(locked())
      .mockRejectedValueOnce(locked())
    try {
      await writeJsonFileAtomic(FILE_PATH, { retried: true }, { retryWindowsRename: true })
      expect(renameSpy).toHaveBeenCalledTimes(3)
    } finally {
      renameSpy.mockRestore()
    }
    expect(JSON.parse(await fs.readFile(FILE_PATH, 'utf8'))).toEqual({ retried: true })
  })

  windowsIt('gives up after a bounded number of locked renames and cleans up', async () => {
    const locked = Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValue(locked)
    try {
      await expect(
        writeJsonFileAtomic(FILE_PATH, { never: true }, { retryWindowsRename: true })
      ).rejects.toThrow('EBUSY')
      expect(renameSpy).toHaveBeenCalledTimes(5)
    } finally {
      renameSpy.mockRestore()
    }
    expect((await fs.readdir(ROOT)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  windowsIt('does not retry a locked rename by default', async () => {
    const locked = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(locked)
    try {
      await expect(writeJsonFileAtomic(FILE_PATH, { once: true })).rejects.toThrow('EPERM')
      expect(renameSpy).toHaveBeenCalledTimes(1)
    } finally {
      renameSpy.mockRestore()
    }
  })

  describe('writing in place when the target stays held open', () => {
    const toText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
    // A longer old file, so a write that does not cut off the old tail shows.
    const OLD_TEXT = toText({ refresh_token: 'rotated-away', note: 'x'.repeat(64) })
    const NEW_VALUE = { refresh_token: 'rotated' }
    const NEW_TEXT = toText(NEW_VALUE)
    const lockOptions = { fsync: true, retryWindowsRename: true, inPlaceFallbackOnLock: true }
    const errorWithCode = (code: string) =>
      Object.assign(new Error(`${code}: synthetic rename failure`), { code })
    const tempFiles = async () => (await fs.readdir(ROOT)).filter((name) => name.endsWith('.tmp'))

    let platform: PropertyDescriptor
    const setPlatform = (value: NodeJS.Platform) => {
      Object.defineProperty(process, 'platform', { ...platform, value })
    }

    beforeEach(async () => {
      platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
      setPlatform('win32')
      await fs.mkdir(ROOT, { recursive: true })
      await fs.writeFile(FILE_PATH, OLD_TEXT)
    })

    afterEach(() => {
      Object.defineProperty(process, 'platform', platform)
      vi.restoreAllMocks()
    })

    it.each(['EPERM', 'EBUSY', 'EACCES'])(
      'writes the new bytes into the target when every rename fails with %s',
      async (code) => {
        const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode(code))
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        await writeJsonFileAtomic(FILE_PATH, NEW_VALUE, lockOptions)

        expect(renameSpy).toHaveBeenCalledTimes(5)
        expect(await fs.readFile(FILE_PATH, 'utf8')).toBe(NEW_TEXT)
        expect(await tempFiles()).toEqual([])
        expect(warn).toHaveBeenCalledOnce()
        expect(warn.mock.calls[0]?.[0]).toContain('state.json')
        expect(warn.mock.calls[0]?.[0]).toContain(code)
      }
    )

    it('rejects as before and keeps the old file without the opt-in', async () => {
      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EPERM'))

      await expect(
        writeJsonFileAtomic(FILE_PATH, NEW_VALUE, { fsync: true, retryWindowsRename: true })
      ).rejects.toThrow('EPERM')

      expect(renameSpy).toHaveBeenCalledTimes(5)
      expect(await fs.readFile(FILE_PATH, 'utf8')).toBe(OLD_TEXT)
      expect(await tempFiles()).toEqual([])
    })

    it('reports the rename failure when the target cannot be written in place either', async () => {
      vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EPERM'))
      const originalOpen = fs.open.bind(fs)
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        if (args[1] === 'r+') throw errorWithCode('EBUSY')
        return originalOpen(...args)
      })

      await expect(writeJsonFileAtomic(FILE_PATH, NEW_VALUE, lockOptions)).rejects.toThrow('EPERM')

      expect(await fs.readFile(FILE_PATH, 'utf8')).toBe(OLD_TEXT)
      expect(await tempFiles()).toEqual([])
    })

    it('does not create a missing target in place', async () => {
      await fs.rm(FILE_PATH)
      vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EACCES'))

      await expect(writeJsonFileAtomic(FILE_PATH, NEW_VALUE, lockOptions)).rejects.toThrow('EACCES')

      await expect(fs.stat(FILE_PATH)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await tempFiles()).toEqual([])
    })

    it('keeps strict atomic behaviour for other errors and on other platforms', async () => {
      vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EXDEV'))
      await expect(writeJsonFileAtomic(FILE_PATH, NEW_VALUE, lockOptions)).rejects.toThrow('EXDEV')
      expect(await fs.readFile(FILE_PATH, 'utf8')).toBe(OLD_TEXT)

      setPlatform('linux')
      vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EPERM'))
      await expect(writeJsonFileAtomic(FILE_PATH, NEW_VALUE, lockOptions)).rejects.toThrow('EPERM')
      expect(await fs.readFile(FILE_PATH, 'utf8')).toBe(OLD_TEXT)
      expect(await tempFiles()).toEqual([])
    })

    it('replaces the target by rename, never in place, when the rename succeeds', async () => {
      const originalOpen = fs.open.bind(fs)
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(originalOpen)
      const renameSpy = vi.spyOn(fs, 'rename')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      await writeJsonFileAtomic(FILE_PATH, NEW_VALUE, lockOptions)

      expect(renameSpy).toHaveBeenCalledOnce()
      expect(openSpy.mock.calls.map((call) => call[1])).toEqual(['w'])
      expect(await fs.readFile(FILE_PATH, 'utf8')).toBe(NEW_TEXT)
      expect(await tempFiles()).toEqual([])
      expect(warn).not.toHaveBeenCalled()
    })

    it('runs two in-place writes to the same file one after the other', async () => {
      vi.spyOn(fs, 'rename').mockRejectedValue(errorWithCode('EPERM'))
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const shortText = toText({ refresh_token: 'short' })
      const longText = toText({ refresh_token: 'long'.repeat(64) })
      const secondWrite = Promise.withResolvers<void>()
      let inPlaceWrites = 0
      const originalOpen = fs.open.bind(fs)
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await originalOpen(...args)
        if (args[1] !== 'r+') return handle
        return new Proxy(handle, {
          get(target, property) {
            const value = Reflect.get(target, property)
            if (typeof value !== 'function') return value
            if (property === 'writeFile') {
              return async (...callArgs: unknown[]) => {
                await value.apply(target, callArgs)
                inPlaceWrites += 1
                if (inPlaceWrites === 2) secondWrite.resolve()
              }
            }
            if (property === 'truncate') {
              // Leave room for an overlapping write to land before this one cuts the file.
              return async (...callArgs: unknown[]) => {
                await Promise.race([
                  secondWrite.promise,
                  new Promise((resolve) => setTimeout(resolve, 50))
                ])
                return value.apply(target, callArgs)
              }
            }
            return value.bind(target)
          }
        })
      })
      const options = { inPlaceFallbackOnLock: true }

      await Promise.all([
        writeJsonFileAtomic(FILE_PATH, JSON.parse(shortText), options),
        writeJsonFileAtomic(FILE_PATH, JSON.parse(longText), options)
      ])

      expect(inPlaceWrites).toBe(2)
      expect([shortText, longText]).toContain(await fs.readFile(FILE_PATH, 'utf8'))
      expect(await tempFiles()).toEqual([])
    })
  })
})

describe('renameTempFileWithWindowsLockRetry', () => {
  beforeEach(async () => {
    vol.reset()
    await fs.mkdir(ROOT, { recursive: true })
    await fs.writeFile(TEMP_PATH, 'committed', 'utf8')
  })

  const locked = (code: string) =>
    Object.assign(new Error(`${code}: operation not permitted, rename`), { code })

  it('retries a briefly locked rename and leaves nothing behind', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const renameSpy = vi
        .spyOn(fs, 'rename')
        .mockRejectedValueOnce(locked('EPERM'))
        .mockRejectedValueOnce(locked('EACCES'))

      await renameTempFileWithWindowsLockRetry(TEMP_PATH, FILE_PATH)

      expect(renameSpy).toHaveBeenCalledTimes(3)
      expect(await fs.readFile(FILE_PATH, 'utf8')).toBe('committed')
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, 'platform', platformDescriptor)
      }
      vi.restoreAllMocks()
    }
  })

  it('retries by default, reusing the bounded writeJsonFileAtomic policy: five attempts, then the last error', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValue(locked('EBUSY'))

      await expect(renameTempFileWithWindowsLockRetry(TEMP_PATH, FILE_PATH)).rejects.toThrow(
        'EBUSY'
      )

      expect(renameSpy).toHaveBeenCalledTimes(5)
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, 'platform', platformDescriptor)
      }
      vi.restoreAllMocks()
    }
  })

  it('does not retry when explicitly disabled, failing immediately like writeJsonFileAtomic', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(locked('EPERM'))

      await expect(
        renameTempFileWithWindowsLockRetry(TEMP_PATH, FILE_PATH, { retryWindowsRename: false })
      ).rejects.toThrow('EPERM')

      expect(renameSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, 'platform', platformDescriptor)
      }
      vi.restoreAllMocks()
    }
  })

  it('does not retry other platforms or non-transient errors', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const exdev = Object.assign(new Error('EXDEV: cross-device link'), { code: 'EXDEV' })
      const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(exdev)
      await expect(
        renameTempFileWithWindowsLockRetry(TEMP_PATH, FILE_PATH, { retryWindowsRename: true })
      ).rejects.toThrow('EXDEV')
      expect(renameSpy).toHaveBeenCalledTimes(1)
      vi.restoreAllMocks()

      Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
      const renameSpyLinux = vi.spyOn(fs, 'rename').mockRejectedValueOnce(locked('EPERM'))
      await expect(
        renameTempFileWithWindowsLockRetry(TEMP_PATH, FILE_PATH, { retryWindowsRename: true })
      ).rejects.toThrow('EPERM')
      expect(renameSpyLinux).toHaveBeenCalledTimes(1)
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, 'platform', platformDescriptor)
      }
      vi.restoreAllMocks()
    }
  })
})
