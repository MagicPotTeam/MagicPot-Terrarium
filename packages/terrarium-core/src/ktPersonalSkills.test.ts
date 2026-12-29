import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syncKtPersonalSkills, type KtPersonalSkillsLimits } from './ktPersonalSkills'

// The real file system, each of whose calls a test may make fail.
vi.mock('node:fs/promises', async () => {
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const calls = {
    ...real,
    readFile: vi.fn(real.readFile),
    rename: vi.fn(real.rename),
    writeFile: vi.fn(real.writeFile)
  }
  return { ...calls, default: calls }
})

let root: string
let source: string
let home: string
let messages: string[]

const at = (...parts: string[]) => path.join(root, ...parts)
const write = async (file: string, content = 'x') => {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, content)
}
const sync = (limits?: KtPersonalSkillsLimits) =>
  syncKtPersonalSkills({
    source,
    home,
    record: at('kt', 'personal-skills.json'),
    staging: at('kt', 'staging'),
    log: (message) => messages.push(message),
    limits
  })

/** Every file below a folder with what is in it; links are named, not followed. */
async function tree(folder: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  const walk = async (below: string) => {
    for (const entry of await readdir(path.join(folder, below), { withFileTypes: true })) {
      const name = below ? `${below}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) found[name] = '<link>'
      else if (entry.isDirectory()) await walk(name)
      else found[name] = await readFile(path.join(folder, name), 'utf8')
    }
  }
  await walk('')
  return found
}
const copied = () => tree(path.join(home, '.kohakuterrarium', 'skills'))

/** A link to a folder; Windows allows a junction to everyone. */
const link = async (target: string, file: string) => {
  await mkdir(path.dirname(file), { recursive: true })
  await symlink(target, file, 'junction')
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kt-skills-'))
  source = at('user', '.kohakuterrarium', 'skills')
  home = at('kt', 'home')
  messages = []
  await write(path.join(source, 'deploy', 'SKILL.md'), 'deploy v1')
  await write(path.join(source, 'deploy', 'scripts', 'run.py'), 'print(1)')
  await write(path.join(source, 'note.md'), 'a flat skill')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('the copy of the personal skills', () => {
  it('holds what KohakuTerrarium takes for a skill, and nothing else', async () => {
    await write(path.join(source, 'notes.txt'))
    await write(path.join(source, 'SKILL.md'))
    await write(path.join(source, 'not-a-skill', 'README.md'))
    await write(path.join(source, 'deploy', '.git', 'config'))

    await sync()
    expect(await copied()).toEqual({
      'deploy/SKILL.md': 'deploy v1',
      'deploy/scripts/run.py': 'print(1)',
      'note.md': 'a flat skill'
    })
    expect(messages).toEqual([])
  })

  it('only reads the originals: files, sizes and times stay as they were', async () => {
    const snapshot = async () => {
      const entries: [string, number, number][] = []
      for (const name of (await readdir(source, { recursive: true })).sort()) {
        const found = await stat(path.join(source, name))
        entries.push([name, found.size, found.mtimeMs])
      }
      return entries
    }
    const before = await snapshot()
    await sync()
    // What KohakuTerrarium does to its copy stays there.
    await write(path.join(home, '.kohakuterrarium', 'skills', 'deploy', 'SKILL.md'), 'changed')
    await sync()
    expect(await snapshot()).toEqual(before)
  })

  it('follows the originals: changed, new and removed skills', async () => {
    await sync()
    await write(path.join(source, 'deploy', 'SKILL.md'), 'deploy v2')
    await rm(path.join(source, 'deploy', 'scripts'), { recursive: true })
    await rm(path.join(source, 'note.md'))
    await write(path.join(source, 'fresh', 'SKILL.md'), 'new')

    await sync()
    expect(await copied()).toEqual({ 'deploy/SKILL.md': 'deploy v2', 'fresh/SKILL.md': 'new' })

    await rm(source, { recursive: true })
    await sync()
    expect(await copied()).toEqual({})
  })

  it('leaves alone what was made or installed inside MagicPot, also under the same name', async () => {
    const skills = path.join(home, '.kohakuterrarium', 'skills')
    await write(path.join(skills, 'own', 'SKILL.md'), 'made in the panel')
    await write(path.join(skills, 'deploy', 'SKILL.md'), 'installed in the panel')

    await sync()
    await sync()
    expect(await copied()).toEqual({
      'own/SKILL.md': 'made in the panel',
      'deploy/SKILL.md': 'installed in the panel',
      'note.md': 'a flat skill'
    })
    expect(messages.filter((message) => message.includes('has its own: deploy'))).toHaveLength(2)

    await rm(source, { recursive: true })
    await sync()
    expect(Object.keys(await copied()).sort()).toEqual(['deploy/SKILL.md', 'own/SKILL.md'])
  })

  it('follows no link in the originals, and says so', async () => {
    await write(at('elsewhere', 'secret', 'SKILL.md'), 'not a personal skill')
    await write(at('elsewhere', 'keys', 'token'), 'secret')
    await link(at('elsewhere', 'secret'), path.join(source, 'linked'))
    await link(at('elsewhere', 'keys'), path.join(source, 'deploy', 'data'))

    await sync()
    expect(Object.keys(await copied()).sort()).toEqual([
      'deploy/SKILL.md',
      'deploy/scripts/run.py',
      'note.md'
    ])
    expect(messages).toContain('Personal skill not copied, it is a link: linked')
    expect(messages).toContain(`Link left out of a personal skill: ${path.join('deploy', 'data')}`)
  })

  it('never removes through a link in the copy', async () => {
    await write(at('precious', 'keep.txt'), 'keep')
    await sync()
    const skills = path.join(home, '.kohakuterrarium', 'skills')
    // A link that makes the copy the user's, and one where no change is looked for.
    await link(at('precious'), path.join(skills, 'note.md.d'))
    await rm(path.join(skills, 'note.md'))
    await link(at('precious'), path.join(skills, 'note.md'))
    await link(at('precious'), path.join(skills, 'deploy', '__pycache__'))

    await rm(source, { recursive: true })
    await sync()
    expect(await tree(at('precious'))).toEqual({ 'keep.txt': 'keep' })
    // The unchanged copy went with its original; the link in the place of one stays.
    expect(Object.keys(await copied()).sort()).toEqual(['note.md', 'note.md.d'])
  })

  const inCopy = (...parts: string[]) => path.join(home, '.kohakuterrarium', 'skills', ...parts)
  const changed = /was changed inside MagicPot and is now left as it is: deploy$/

  it.each([
    ['a file was changed', () => write(inCopy('deploy', 'SKILL.md'), 'mine')],
    ['a file was added', () => write(inCopy('deploy', 'mine.md'), 'mine')],
    ['a file was removed', () => rm(inCopy('deploy', 'scripts', 'run.py'))],
    ['an empty folder was added', () => mkdir(inCopy('deploy', 'mine'))],
    ['a link was put in it', () => link(at('kt'), inCopy('deploy', 'mine'))],
    [
      'a new skill took its place',
      async () => {
        await rm(inCopy('deploy'), { recursive: true })
        await write(inCopy('deploy', 'SKILL.md'), 'another skill')
      }
    ]
  ])('keeps a copy for good once %s', async (_name, change) => {
    await sync()
    await change()
    const kept = await tree(inCopy('deploy'))

    await sync()
    expect(messages.filter((message) => changed.test(message))).toHaveLength(1)
    expect(await tree(inCopy('deploy'))).toEqual(kept)
    // Neither a new version of the original nor its removal reaches it any more.
    await write(path.join(source, 'deploy', 'SKILL.md'), 'deploy v2')
    await sync()
    await rm(source, { recursive: true })
    await sync()
    expect(await tree(inCopy('deploy'))).toEqual(kept)
    expect(Object.keys(await copied()).every((name) => name.startsWith('deploy/'))).toBe(true)
  })

  it('does not take what Python leaves beside the scripts for a change', async () => {
    await write(path.join(source, 'deploy', '__pycache__', 'old.pyc'))
    await sync()
    expect(Object.keys(await copied())).not.toContain('deploy/__pycache__/old.pyc')
    await write(inCopy('deploy', 'scripts', '__pycache__', 'run.cpython-312.pyc'))
    await write(path.join(source, 'deploy', 'SKILL.md'), 'deploy v2')

    await sync()
    expect((await copied())['deploy/SKILL.md']).toBe('deploy v2')
    expect(messages).toEqual([])
  })

  it('writes nothing when neither the originals nor the copies changed', async () => {
    await sync()
    vi.mocked(fsPromises.writeFile).mockClear()
    vi.mocked(fsPromises.rename).mockClear()
    await sync()
    expect(vi.mocked(fsPromises.rename)).not.toHaveBeenCalled()
    // Only the note is written.
    expect(
      vi.mocked(fsPromises.writeFile).mock.calls.map(([file]) => path.basename(String(file)))
    ).toEqual(['personal-skills.json'])
    expect(Object.keys(await copied()).sort()).toEqual([
      'deploy/SKILL.md',
      'deploy/scripts/run.py',
      'note.md'
    ])
    expect(messages).toEqual([])
  })

  it('keeps what a note without hashes names, as it may have been changed', async () => {
    await sync()
    // The note as the first version of this wrote it.
    await write(
      at('kt', 'personal-skills.json'),
      JSON.stringify({ entries: ['deploy', 'note.md'] })
    )
    await write(path.join(source, 'deploy', 'SKILL.md'), 'deploy v2')
    await rm(path.join(source, 'note.md'))

    await expect(sync()).resolves.toBeUndefined()
    await sync()
    expect((await copied())['deploy/SKILL.md']).toBe('deploy v1')
    expect((await copied())['note.md']).toBe('a flat skill')
    expect(messages.filter((message) => message.includes('may have been changed'))).toEqual([
      'A personal skill copied earlier is kept, it may have been changed: deploy',
      'A personal skill copied earlier is kept, it may have been changed: note.md'
    ])
  })

  it('leaves a copy alone while it cannot be looked at', async () => {
    await sync()
    await write(path.join(source, 'deploy', 'SKILL.md'), 'deploy v2')
    const real = (await vi.importActual<typeof fsPromises>('node:fs/promises')).readFile
    vi.mocked(fsPromises.readFile).mockImplementation((async (file: string, options?: never) => {
      if (String(file) === inCopy('deploy', 'SKILL.md'))
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return real(file, options)
    }) as typeof fsPromises.readFile)
    await sync()
    vi.mocked(fsPromises.readFile).mockImplementation(real)
    expect((await copied())['deploy/SKILL.md']).toBe('deploy v1')

    // Still known as a copy, so it follows its original again.
    await sync()
    expect((await copied())['deploy/SKILL.md']).toBe('deploy v2')
  })

  it.each([
    ['the skills folder', ['.kohakuterrarium', 'skills']],
    ['the folder above it', ['.kohakuterrarium']]
  ])('touches nothing when %s of its home is a link', async (_name, parts) => {
    await sync()
    const linked = path.join(home, ...parts)
    await rm(linked, { recursive: true })
    // As if something had pointed it at the originals.
    await link(path.join(at('user'), ...parts), linked)

    await sync()
    expect(await tree(source)).toEqual({
      'deploy/SKILL.md': 'deploy v1',
      'deploy/scripts/run.py': 'print(1)',
      'note.md': 'a flat skill'
    })
    expect(messages.at(-1)).toContain('is a link')
  })

  it('takes no name from its note that leads elsewhere', async () => {
    await sync()
    await write(at('kt', 'home', 'keep.txt'), 'keep')
    await write(
      at('kt', 'personal-skills.json'),
      JSON.stringify({ entries: ['..', '.', '../../keep.txt', 'a/b', 7] })
    )
    await sync()
    expect(await readFile(at('kt', 'home', 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('leaves out as a whole a skill that is more than the room for all', async () => {
    await write(path.join(source, 'big', 'SKILL.md'))
    await write(path.join(source, 'big', 'blob'), 'x'.repeat(200))
    await sync({ bytes: 100, entries: 100 })
    expect(Object.keys(await copied()).sort()).toEqual([
      'deploy/SKILL.md',
      'deploy/scripts/run.py',
      'note.md'
    ])
    expect(messages).toEqual(['Personal skill not copied, it is too large: big'])

    // By the number of files and folders too, counting what is already copied.
    messages = []
    await sync({ bytes: 1000, entries: 6 })
    expect(Object.keys(await copied()).sort()).toEqual(['big/SKILL.md', 'big/blob', 'note.md'])
    expect(messages).toEqual(['Personal skill not copied, it is too large: deploy'])
  })

  it('leaves out as a whole a skill with a file in use, and carries on', async () => {
    const real = (await vi.importActual<typeof fsPromises>('node:fs/promises')).readFile
    vi.mocked(fsPromises.readFile).mockImplementation((async (file: string, options?: never) => {
      if (String(file).endsWith('run.py')) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return real(file, options)
    }) as typeof fsPromises.readFile)

    await expect(sync()).resolves.toBeUndefined()
    vi.mocked(fsPromises.readFile).mockImplementation(real)
    expect(await copied()).toEqual({ 'note.md': 'a flat skill' })
    expect(messages).toEqual(['Personal skill not copied: deploy (EBUSY)'])
    expect(await readdir(at('kt', 'staging'))).toEqual([])
  })

  it('tries again later for an old copy that cannot be removed, and keeps it whole', async () => {
    await sync()
    await rm(path.join(source, 'deploy'), { recursive: true })
    const real = (await vi.importActual<typeof fsPromises>('node:fs/promises')).rename
    vi.mocked(fsPromises.rename).mockImplementation(async (from, to) => {
      if (String(from) === inCopy('deploy'))
        throw Object.assign(new Error('busy'), { code: 'EPERM' })
      return real(from, to)
    })
    await sync()
    vi.mocked(fsPromises.rename).mockImplementation(real)
    expect(await copied()).toEqual({
      'deploy/SKILL.md': 'deploy v1',
      'deploy/scripts/run.py': 'print(1)',
      'note.md': 'a flat skill'
    })

    await sync()
    expect(await copied()).toEqual({ 'note.md': 'a flat skill' })
    expect(await readdir(at('kt', 'staging'))).toEqual([])
  })

  it('takes the copies away when the folder of the originals is a file now', async () => {
    await sync()
    await rm(source, { recursive: true })
    await write(source)
    await sync()
    expect(await copied()).toEqual({})
    expect(messages).toEqual(['Personal skills were not copied: their folder is not a folder.'])
  })

  it.each([
    ['there is no personal folder', () => void (source = at('nobody'))],
    ['it is a file', () => write((source = at('a-file')))],
    // With a skill in it, which only the overlap keeps from being copied.
    ['it holds the home of KohakuTerrarium', () => write(path.join((source = root), 's.md'))]
  ])('does not fail when %s', async (_name, arrange) => {
    await arrange()
    await expect(sync()).resolves.toBeUndefined()
    expect(await copied()).toEqual({})
  })
})
