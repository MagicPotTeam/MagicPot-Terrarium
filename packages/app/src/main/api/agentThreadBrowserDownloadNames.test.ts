import { describe, expect, it } from 'vitest'
import {
  DownloadNameError,
  MAX_NAME_UTF16_UNITS,
  MAX_PATH_UTF16_UNITS,
  WINDOWS_RESERVED_NAMES,
  protectedReservedName,
  safeCandidateName,
  validateCandidatePath,
  windowsSafeCandidateHook
} from './agentThreadBrowserDownloadNames'
import { FileExistsError, reservePath, safeFilename } from './agentThreadBrowserDownloads'
import { pyRepr } from './agentThreadBrowserSecrets'
import * as path from 'node:path'

describe('download names (Windows minimal guard)', () => {
  it('reserved names and variants get the KT download_ prefix', () => {
    const reserved = [...WINDOWS_RESERVED_NAMES]
    expect(reserved.length).toBeGreaterThanOrEqual(30)
    for (const base of reserved) {
      for (const variant of [base, base.toLowerCase(), base + '.txt', base + '.tar.gz']) {
        expect(safeCandidateName(variant), variant).toBe(`download_${variant}`)
      }
    }
    for (const variant of ['CON .txt', 'nul . .txt', 'COM1 .bin', 'lpt² .log', 'CLOCK$ .x']) {
      expect(protectedReservedName(variant), variant).toBe(`download_${variant}`)
    }
    expect(safeCandidateName('CON ')).toBe('download_CON')
    expect(safeCandidateName('CON...   ')).toBe('download_CON')
  })

  it('trailing dots and spaces are stripped repeatedly; empty falls back to download', () => {
    expect(safeCandidateName('a.txt...   ')).toBe('a.txt')
    expect(safeCandidateName('a.txt . . ')).toBe('a.txt')
    expect(safeCandidateName('...')).toBe('download')
    expect(safeCandidateName('   ')).toBe('download')
    expect(safeCandidateName('')).toBe('download')
    expect(safeCandidateName('. . .')).toBe('download')
  })

  it('safe KT names are unchanged', () => {
    for (const name of [
      'report.csv',
      'a (2).txt',
      'a-abcd1234.txt',
      '日本語.pdf',
      '😀.png',
      'download_CON.txt'
    ]) {
      expect(safeCandidateName(name)).toBe(name)
    }
    expect(safeFilename('CON.txt')).toBe('download_CON.txt')
  })

  it('reserved check only looks before the first dot (after trimming trailing space/dot)', () => {
    expect(protectedReservedName('CONSOLE.txt')).toBe('CONSOLE.txt')
    expect(protectedReservedName('COM10.txt')).toBe('COM10.txt')
    expect(protectedReservedName('x.CON')).toBe('x.CON')
    expect(protectedReservedName('  CON.txt')).toBe('  CON.txt')
    expect(protectedReservedName('con.txt.bak')).toBe('download_con.txt.bak')
  })

  it('illegal characters are rejected with fixed text', () => {
    for (const ch of ['<', '>', ':', '"', '/', '\\', '|', '?', '*', '\x00', '\x1f', '\n']) {
      const name = `a${ch}b.txt`
      expect(() => validateCandidatePath('C:/tmp', name)).toThrow(DownloadNameError)
      expect(() => validateCandidatePath('C:/tmp', name)).toThrow(
        `download file name ${pyRepr(name)} contains characters Windows does not allow`
      )
    }
    expect(() => validateCandidatePath('C:/tmp', 'ok.txt')).not.toThrow()
  })

  it('name and full path length limits use UTF-16 units without truncation', () => {
    const maxName = 'a'.repeat(MAX_NAME_UTF16_UNITS - 4) + '.txt'
    expect(maxName.length).toBe(MAX_NAME_UTF16_UNITS)
    expect(() => validateCandidatePath('C:/', maxName)).not.toThrow()
    expect(() => validateCandidatePath('C:/tmp', maxName + 'x')).toThrow(
      `download file name is longer than ${MAX_NAME_UTF16_UNITS} UTF-16 units`
    )
    const leaf = 'abc.txt'
    let dir = 'C:/'
    dir += 'd'.repeat(MAX_PATH_UTF16_UNITS - dir.length - 1 - leaf.length)
    expect(path.join(dir, leaf).length).toBe(MAX_PATH_UTF16_UNITS)
    expect(() => validateCandidatePath(dir, leaf)).not.toThrow()
    expect(() => validateCandidatePath(dir + 'x', leaf)).toThrow(
      `download path is longer than ${MAX_PATH_UTF16_UNITS} UTF-16 units`
    )
    const astral = '😀'.repeat(128)
    expect(astral.length).toBe(256)
    expect(() => validateCandidatePath('C:/tmp', astral)).toThrow(/longer than 255 UTF-16 units/)
  })

  it('hook runs on every candidate: base, numbered and random', () => {
    const seen: string[] = []
    const created: string[] = []
    const dir = 'C:/tmp/dl'
    expect(() =>
      reservePath(dir, 'a.txt', {
        tokenHex: () => 'cafe0001',
        candidateNameHook: (d, candidate) => {
          expect(d).toBe(dir)
          seen.push(candidate)
          return windowsSafeCandidateHook(d, candidate)
        },
        createFile: (full) => {
          created.push(path.basename(full))
          return false
        }
      })
    ).toThrow(/no free file name/)
    expect(seen).toEqual([
      'a.txt',
      'a (2).txt',
      'a (3).txt',
      'a (4).txt',
      'a (5).txt',
      'a-cafe0001.txt',
      'a-cafe0001.txt',
      'a-cafe0001.txt'
    ])
    expect(created).toEqual(seen)
  })

  it('hook transforms reserved candidates before createFile/open wx', () => {
    const names: string[] = []
    reservePath('C:/tmp/dl', 'NUL', {
      tokenHex: () => 'deadbeef',
      candidateNameHook: (d, c) => windowsSafeCandidateHook(d, c),
      createFile: (full) => {
        names.push(path.basename(full))
        return names.length === 1
      }
    })
    expect(names).toEqual(['download_NUL'])
    const names2: string[] = []
    expect(() =>
      reservePath('C:/tmp/dl', 'NUL', {
        tokenHex: () => 'deadbeef',
        candidateNameHook: (d, c) => windowsSafeCandidateHook(d, c),
        createFile: (full) => {
          names2.push(path.basename(full))
          return false
        }
      })
    ).toThrow(FileExistsError)
    expect(names2.slice(0, 5)).toEqual(['download_NUL', 'NUL (2)', 'NUL (3)', 'NUL (4)', 'NUL (5)'])
    expect(names2.slice(5)).toEqual(['NUL-deadbeef', 'NUL-deadbeef', 'NUL-deadbeef'])
  })

  it('hook rejects too-long candidate before any createFile call', () => {
    const calls: string[] = []
    expect(() =>
      reservePath('C:/tmp/dl', 'x'.repeat(300) + '.txt', {
        candidateNameHook: windowsSafeCandidateHook,
        createFile: (full) => {
          calls.push(full)
          return true
        }
      })
    ).toThrow(DownloadNameError)
    expect(calls).toEqual([])
  })

  it('default hook (none) keeps KT behavior unchanged for reserved names', () => {
    const names: string[] = []
    reservePath('C:/tmp/dl', 'NUL', {
      tokenHex: () => 'abcd',
      createFile: (full) => {
        names.push(path.basename(full))
        return names.length === 1
      }
    })
    expect(names).toEqual(['NUL'])
  })
})
