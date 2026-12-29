import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

import { ktCopySentFile, ktSentFolder } from './ktSentFiles'

describe('the copies of the files that a message names', () => {
  let root: string
  let folder: string
  const file = (name: string, content: string | Buffer): string => {
    const at = path.join(root, name)
    fs.mkdirSync(path.dirname(at), { recursive: true })
    fs.writeFileSync(at, content)
    return fs.realpathSync(at)
  }
  const yes = async (): Promise<boolean> => true
  const left = (): string[] =>
    fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => name.endsWith('.part')) : []

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-sent-test-'))
    folder = ktSentFolder(path.join(root, 'kt'), path.join(root, 'project'))
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('keeps those of each project apart', () => {
    const other = ktSentFolder(path.join(root, 'kt'), path.join(root, 'another'))
    expect(path.dirname(other)).toBe(path.join(root, 'kt', 'sent-files'))
    expect(path.dirname(folder)).toBe(path.dirname(other))
    expect(other).not.toBe(folder)
  })

  it('holds what the file held, whatever becomes of the folder it lay in', async () => {
    // Larger than one piece of the copy.
    const content = Buffer.alloc(3 * 1024 * 1024 + 7, 'abcdefg')
    const real = file('project/attachments/big.log', content)
    const copy = (await ktCopySentFile(real, 'big.log', folder, yes))!
    expect(path.basename(copy)).toBe('big.log')
    expect(path.dirname(path.dirname(copy))).toBe(folder)
    fs.rmSync(path.join(root, 'project'), { recursive: true })
    file('elsewhere/big.log', 'somebody else’s')
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'project'), 'junction')
    expect(fs.readFileSync(copy).equals(content)).toBe(true)
    expect(left()).toEqual([])
  })

  it('keeps the same content once, and puts right a copy that was written to', async () => {
    const real = file('project/attachments/a.txt', 'one')
    const first = await ktCopySentFile(real, 'a.txt', folder, yes)
    fs.writeFileSync(first!, 'changed')
    expect(await ktCopySentFile(real, 'a.txt', folder, yes)).toBe(first)
    expect(fs.readFileSync(first!, 'utf8')).toBe('one')
    fs.writeFileSync(real, 'two')
    const second = await ktCopySentFile(real, 'a.txt', folder, yes)
    expect(second).not.toBe(first)
    expect(left()).toEqual([])
  })

  it('copies nothing when the file is not the checked one any more', async () => {
    const real = file('project/attachments/a.txt', 'one')
    expect(await ktCopySentFile(real, 'a.txt', folder, async () => false)).toBeUndefined()
    // Another file takes its place between the opening and the look at it.
    const swapped = await ktCopySentFile(real, 'a.txt', folder, async () => {
      fs.renameSync(real, `${real}.was`)
      fs.writeFileSync(real, 'other')
      return true
    })
    expect(swapped).toBeUndefined()
    expect(fs.existsSync(folder) ? fs.readdirSync(folder) : []).toEqual([])
  })
})
