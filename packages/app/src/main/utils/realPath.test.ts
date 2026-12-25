import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { realPath, realPathSync, restoreMappedDrive } from './realPath'

vi.unmock('fs')
vi.unmock('node:fs')

const SHARE = '\\\\nas\\Desktop'

afterEach(() => vi.restoreAllMocks())

describe('restoreMappedDrive', () => {
  it.each([SHARE, `${SHARE}\\`])('puts the drive letter back for a root reported as %s', (root) => {
    expect(restoreMappedDrive('G:\\', root, `${SHARE}\\repo\\a.json`)).toBe('G:\\repo\\a.json')
    expect(restoreMappedDrive('G:\\', root, '\\\\NAS\\desktop\\repo')).toBe('G:\\repo')
    expect(restoreMappedDrive('G:\\', root, SHARE)).toBe('G:\\')
    expect(restoreMappedDrive('G:\\', root, `${SHARE}\\`)).toBe('G:\\')
  })

  it.each([
    'C:\\repo\\a.json',
    `${SHARE}2\\a.json`,
    '\\\\nas\\Download\\a.json',
    // As long as the name of the mapped share.
    '\\\\nas\\Archive\\a.json',
    '\\\\other\\Desktop\\a.json'
  ])('leaves %s alone, so a link out of the drive still shows', (canonical) => {
    expect(restoreMappedDrive('G:\\', SHARE, canonical)).toBe(canonical)
  })

  it('changes nothing for a local drive, a device path or a share asked for by name', () => {
    expect(restoreMappedDrive('C:\\', 'C:\\', 'C:\\a')).toBe('C:\\a')
    expect(restoreMappedDrive('C:\\', '\\\\?\\C:\\', '\\\\?\\C:\\a')).toBe('\\\\?\\C:\\a')
    expect(restoreMappedDrive(`${SHARE}\\`, SHARE, `${SHARE}\\a`)).toBe(`${SHARE}\\a`)
  })
})

describe('realPath', () => {
  it('answers like the file system for a local file', async () => {
    const file = path.join(os.tmpdir(), `real-path-${process.pid}.txt`)
    fs.writeFileSync(file, 'x')
    try {
      expect(await realPath(file)).toBe(await fs.promises.realpath(file))
      expect(realPathSync(file)).toBe(fs.realpathSync.native(file))
    } finally {
      fs.rmSync(file, { force: true })
    }
  })

  it('passes on the error of a missing file', async () => {
    const missing = path.join(os.tmpdir(), `real-path-missing-${process.pid}`)
    await expect(realPath(missing)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(() => realPathSync(missing)).toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })

  describe.runIf(process.platform === 'win32')('on a mapped drive', () => {
    // A link on the drive: G:\repo\link leads to another folder of the same share.
    const answer = (file: unknown): string =>
      String(file) === 'G:\\repo\\link\\a.json'
        ? `${SHARE}\\elsewhere\\a.json`
        : String(file)
            .replace(/^[gG]:\\/, `${SHARE}\\`)
            .replace(/\\$/, '')

    it('keeps the requested spelling and still shows a link', async () => {
      vi.spyOn(fs.promises, 'realpath').mockImplementation(async (file) => answer(file))
      vi.spyOn(fs.realpathSync, 'native').mockImplementation((file) => answer(file))
      for (const read of [realPath, async (file: string) => realPathSync(file)]) {
        expect(await read('G:\\repo\\a.json')).toBe('G:\\repo\\a.json')
        expect(await read('g:\\repo\\a.json')).toBe('g:\\repo\\a.json')
        expect(await read('G:\\')).toBe('G:\\')
        expect(await read('G:\\repo\\link\\a.json')).toBe('G:\\elsewhere\\a.json')
        expect(await read(`${SHARE}\\repo\\a.json`)).toBe(`${SHARE}\\repo\\a.json`)
      }
    })

    it('reports the share for a local path that a link leads there', async () => {
      const local = (file: unknown): string =>
        String(file) === 'C:\\' ? 'C:\\' : `${SHARE}\\a.json`
      vi.spyOn(fs.promises, 'realpath').mockImplementation(async (file) => local(file))
      vi.spyOn(fs.realpathSync, 'native').mockImplementation((file) => local(file))
      expect(await realPath('C:\\link\\a.json')).toBe(`${SHARE}\\a.json`)
      expect(realPathSync('C:\\link\\a.json')).toBe(`${SHARE}\\a.json`)
    })
  })
})
