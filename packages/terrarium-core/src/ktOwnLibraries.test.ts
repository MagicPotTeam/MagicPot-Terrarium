import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ktHasOwnLibraries } from './ktOwnLibraries'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const MARK = '{"manager":"winget","package":"MagicPot"}\n'
const PIP_INI = '[install]\nignore-installed = true\n'

let root: string
let python: string
let source: string

const write = async (file: string, content = '') => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}
const beside = (name: string) => path.join(path.dirname(python), name)
const reader = () => path.join(source, 'src', 'kohakuterrarium', 'launcher', 'package_install.py')
const answer = () => ktHasOwnLibraries(python, source)

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kt-own-'))
  python = path.join(root, 'kt_python', 'python.exe')
  source = path.join(root, 'kohakuterrarium')
  await write(python)
  await write(beside('installed-by.json'), MARK)
  await write(beside('pip.ini'), PIP_INI)
  await write(reader())
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('whether extensions may install their libraries', () => {
  it('is yes for the Python MagicPot packed with a KohakuTerrarium that reads the mark', async () => {
    expect(await answer()).toBe(true)
  })

  it('takes line ends of Windows and a byte order mark in the mark', async () => {
    await write(beside('pip.ini'), PIP_INI.replaceAll('\n', '\r\n'))
    await write(beside('installed-by.json'), `\uFEFF${MARK}`)
    expect(await answer()).toBe(true)
  })

  it.each([
    ['the mark', () => beside('installed-by.json')],
    ['pip.ini', () => beside('pip.ini')],
    ['the reader of the mark, as in KohakuTerrarium 2.2.7', reader]
  ])('is no without %s', async (_name, file) => {
    await rm(file())
    expect(await answer()).toBe(false)
  })

  it.each([
    ['is not JSON', 'winget MagicPot'],
    ['is empty', ''],
    ['is null', 'null'],
    ['is a list', '["winget","MagicPot"]'],
    ['names another package', '{"manager":"winget","package":"KohakuTerrarium"}'],
    ['names a manager KohakuTerrarium ignores', '{"manager":"us","package":"MagicPot"}'],
    ['names no manager', '{"package":"MagicPot"}']
  ])('is no when the mark %s', async (_name, content) => {
    await write(beside('installed-by.json'), content)
    expect(await answer()).toBe(false)
  })

  it.each([
    ['empty', ''],
    ['of the opposite', '[install]\nignore-installed = false\n'],
    ['under another command', '[global]\nignore-installed = true\n'],
    ['with more in it', `${PIP_INI}target = C:/elsewhere\n`],
    // pip finds no section header then and refuses to run.
    ['with a byte order mark', `\uFEFF${PIP_INI}`]
  ])('is no when pip.ini is %s', async (_name, content) => {
    await write(beside('pip.ini'), content)
    expect(await answer()).toBe(false)
  })

  it('is no for a Python that MagicPot did not pack, and for a bare command', async () => {
    const theirs = path.join(root, 'KohakuTerrarium', 'python', 'python.exe')
    await write(theirs)
    expect(await ktHasOwnLibraries(theirs, source)).toBe(false)
    const from = process.cwd()
    try {
      process.chdir(path.dirname(python))
      expect(await ktHasOwnLibraries('python', source)).toBe(false)
    } finally {
      process.chdir(from)
    }
  })

  it('is no when a file cannot be read', async () => {
    await rm(beside('pip.ini'))
    await mkdir(beside('pip.ini'))
    expect(await answer()).toBe(false)
  })
})
