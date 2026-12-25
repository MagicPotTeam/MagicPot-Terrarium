import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  KT_LICENSE_PATH,
  KT_REQUIRED_FILES,
  assertKtArchive,
  buildKtPackage,
  parseArchiveListing
} from './build-kt-package.mjs'
import { MAX_ASSET_BYTES } from './release/release-contract.mjs'

vi.unmock('node:fs')

const tempRoots = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function createTempRoot() {
  const trashRoot = path.join(process.cwd(), '.magicpot-trash')
  fs.mkdirSync(trashRoot, { recursive: true })
  const root = fs.mkdtempSync(path.join(trashRoot, 'build-kt-package-'))
  tempRoots.push(root)
  return root
}

const file = (name) => ({ path: name, directory: false })
const directory = (name) => ({ path: name, directory: true })

/** What 7-Zip lists for a package that is in order. */
const goodEntries = () => [
  ...['kohakuterrarium', 'kt_python', 'packages', 'packages/runtime-assets'].map(directory),
  ...['packages/runtime-assets/resources', 'packages/runtime-assets/resources/licenses'].map(
    directory
  ),
  ...KT_REQUIRED_FILES.map(file),
  file('kt_python/Lib/site-packages/yaml/__init__.py')
]

/** The output of `7za l -slt -ba` on Windows for these entries. */
const listing = (entries) =>
  entries
    .map(({ path: name, directory: isDirectory }) =>
      [
        `Path = ${name.replaceAll('/', '\\')}`,
        `Size = ${isDirectory ? 0 : 3}`,
        'Packed Size = 0',
        'Modified = 2026-12-25 03:01:44.9918986',
        `Attributes = ${isDirectory ? 'D' : 'A'}`,
        'CRC = ',
        'Encrypted = -',
        'Method = ',
        'Block = ',
        ''
      ].join('\r\n')
    )
    .join('\r\n')

/** Runs the builder on a staged license file only; 7-Zip is replaced by the given listing. */
async function build(root, { entries = goodEntries(), bytes = 10, ...options } = {}) {
  const calls = []
  const run = (executable, args, cwd) => {
    calls.push({ executable, args, cwd })
    if (args[0] !== 'a') return listing(entries)
    fs.writeFileSync(args[args.indexOf('-t7z') + 1], Buffer.alloc(bytes))
    return ''
  }
  const result = await buildKtPackage({
    stagingDir: path.join(root, 'staging'),
    outDir: path.join(root, 'dist'),
    version: '9.8.7',
    timestamp: '20261214T090730Z',
    prepare: async (staging) => {
      fs.mkdirSync(staging, { recursive: true })
      fs.writeFileSync(path.join(staging, 'THIRD_PARTY_KT'), 'inventory')
    },
    getSevenZip: async () => 'fake-7za',
    run,
    ...options
  })
  return { ...result, calls }
}

const outputs = (root) =>
  fs.existsSync(path.join(root, 'dist')) ? fs.readdirSync(path.join(root, 'dist')) : []

describe('buildKtPackage', () => {
  it.each([
    ['20261214T090730Z', 'magicpot-9.8.7-20261214T090730Z-kohakuterrarium.7z'],
    [undefined, 'magicpot-9.8.7-kohakuterrarium.7z'],
    ['', 'magicpot-9.8.7-kohakuterrarium.7z']
  ])('names the package like the other release files (timestamp %j)', async (timestamp, name) => {
    const root = createTempRoot()
    const result = await build(root, { timestamp })

    expect(result.outFile).toBe(path.join(root, 'dist', name))
    expect(outputs(root)).toEqual([name])
    expect(result.bytes).toBe(10)
    expect(result.fileCount).toBe(5)
  })

  it('packs the three paths from the staging folder, without a folder around them', async () => {
    const root = createTempRoot()
    const { calls } = await build(root)
    const [add, list] = calls

    expect(calls.map((call) => call.executable)).toEqual(['fake-7za', 'fake-7za'])
    expect(add.cwd).toBe(path.join(root, 'staging'))
    expect(add.args.slice(add.args.indexOf('-t7z') + 2)).toEqual([
      'kohakuterrarium',
      'kt_python',
      'packages',
      '-xr!__pycache__',
      '-xr!*.pyc',
      '-xr!.DS_Store',
      '-xr!.gitkeep'
    ])
    expect(list.args.slice(0, 3)).toEqual(['l', '-slt', '-ba'])
    // The license inventory got its path inside the application folder.
    expect(fs.readFileSync(path.join(root, 'staging', KT_LICENSE_PATH), 'utf8')).toBe('inventory')
  })

  it.each(KT_REQUIRED_FILES)('fails without %s and leaves no package', async (missing) => {
    const root = createTempRoot()
    const entries = goodEntries().filter((entry) => entry.path !== missing)

    await expect(build(root, { entries })).rejects.toThrow(`KT package is missing: ${missing}`)
    expect(outputs(root)).toEqual([])
  })

  it.each([
    ['another folder at the top', directory('extra')],
    ['another file at the top', file('README.md')],
    ['another file under packages', file('packages/app/index.js')],
    ['another folder under packages', directory('packages/app')],
    ['a file beside the license inventory', file(`${KT_LICENSE_PATH}.txt`)],
    ['a file in place of a folder', file('kt_python')],
    ['a Python cache', file('kohakuterrarium/src/__pycache__/a.cpython-313.pyc')],
    ['a compiled file', file('kt_python/Lib/a.pyc')],
    ['a placeholder electron-builder skips', file('kohakuterrarium/src/.gitkeep')],
    ['a macOS metadata file', file('kt_python/.DS_Store')]
  ])('fails with %s and leaves no package', async (_label, extra) => {
    const root = createTempRoot()

    await expect(build(root, { entries: [...goodEntries(), extra] })).rejects.toThrow(
      `KT package has unexpected entries: ${extra.path}`
    )
    expect(outputs(root)).toEqual([])
  })

  it('fails when the package is not below the size limit, and leaves none', async () => {
    const root = createTempRoot()

    await expect(build(root, { bytes: 100, maxBytes: 100 })).rejects.toThrow(
      'is not below the 100 byte asset limit'
    )
    expect(outputs(root)).toEqual([])
    await expect(build(root, { bytes: 99, maxBytes: 100 })).resolves.toMatchObject({ bytes: 99 })
  })

  it('takes the limit of a GitHub release asset by default', () => {
    expect(MAX_ASSET_BYTES).toBe(2 * 1024 * 1024 * 1024)
    expect(() => assertKtArchive(goodEntries(), MAX_ASSET_BYTES)).toThrow('asset limit')
    expect(() => assertKtArchive(goodEntries(), MAX_ASSET_BYTES - 1)).not.toThrow()
    expect(() => assertKtArchive(goodEntries(), 0)).toThrow('asset limit')
  })

  it('does not leave the package of an earlier run when this one fails', async () => {
    const root = createTempRoot()
    await build(root)

    await expect(
      build(root, {
        prepare: async () => {
          throw new Error('no network')
        }
      })
    ).rejects.toThrow('no network')
    expect(outputs(root)).toEqual([])
  })

  it('deletes nothing else under packages/ in the staging folder', async () => {
    const root = createTempRoot()
    const keep = path.join(root, 'staging', 'packages', 'app', 'keep.ts')
    fs.mkdirSync(path.dirname(keep), { recursive: true })
    fs.writeFileSync(keep, 'source')

    await build(root)

    expect(fs.readFileSync(keep, 'utf8')).toBe('source')
  })

  it('leaves nothing behind when 7-Zip fails halfway', async () => {
    const root = createTempRoot()
    const run = (_executable, args) => {
      fs.writeFileSync(args[args.indexOf('-t7z') + 1], 'half')
      throw new Error('disk full')
    }

    await expect(build(root, { run })).rejects.toThrow('disk full')
    expect(outputs(root)).toEqual([])
  })
})

describe('parseArchiveListing', () => {
  it('reads paths with forward slashes and tells folders from files', () => {
    const entries = [directory('a'), directory('a/sub'), file('a/sub/f.txt')]

    expect(parseArchiveListing(listing(entries))).toEqual(entries)
    expect(parseArchiveListing('Path = a\nFolder = +\n\nPath = a\\b\nFolder = -\n')).toEqual([
      directory('a'),
      file('a/b')
    ])
    expect(parseArchiveListing('')).toEqual([])
  })
})
