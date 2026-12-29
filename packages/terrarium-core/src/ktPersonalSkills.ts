/**
 * The user's personal skills, for the KohakuTerrarium inside MagicPot.
 *
 * KohakuTerrarium reads them from its home, which is MagicPot's own. So the user's folder is
 * copied there before each start: a copy, never a link, so that nothing KohakuTerrarium or a
 * creature does can reach the originals. The originals are only read.
 *
 * Only a copy that is still what was copied is ever removed or replaced. A skill the user made,
 * installed or changed inside MagicPot stays, also when it has the name of a personal one.
 */

import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import path from 'node:path'

export type KtPersonalSkillsLimits = Readonly<{ bytes: number; entries: number }>

export type KtPersonalSkillsInput = Readonly<{
  /** The user's own folder of skills. */
  source: string
  /** The home MagicPot gives KohakuTerrarium. */
  home: string
  /** The file that notes what was copied and how it looked, outside `home`. */
  record: string
  /** A folder, outside `home` and on its drive, to put a copy together in. */
  staging: string
  log(message: string): void
  limits?: KtPersonalSkillsLimits
}>

/** For all personal skills together: a start must not wait for a tree that is no skill. */
export const KT_PERSONAL_SKILLS_LIMITS: KtPersonalSkillsLimits = {
  bytes: 100 * 1024 * 1024,
  entries: 5000
}

const reason = (error: unknown): string =>
  (error as NodeJS.ErrnoException)?.code ?? (error instanceof Error ? error.message : String(error))

const statOrNull = async (file: string) => {
  try {
    return await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

const isWithin = (folder: string, file: string): boolean => {
  const below = path.relative(folder, file)
  return below === '' || (!path.isAbsolute(below) && below.split(path.sep)[0] !== '..')
}

/** One plain name, so that a note that was changed cannot point anywhere else. */
const isName = (value: unknown): value is string =>
  typeof value === 'string' && value !== '.' && value !== '..' && path.basename(value) === value

/** The hash of each file of a skill; its folders have none. */
type Files = Record<string, string | null>
/** What was copied, by name. `null` where an earlier version noted the name alone. */
type Copies = Map<string, Files | null>

const isFiles = (value: unknown): value is Files =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((hash) => hash === null || typeof hash === 'string')

async function readRecord(file: string): Promise<Copies> {
  const copies: Copies = new Map()
  try {
    const noted = JSON.parse(await readFile(file, 'utf8')) as {
      entries?: unknown
      copies?: unknown
    }
    if (Array.isArray(noted.entries))
      for (const name of noted.entries.filter(isName)) copies.set(name, null)
    if (Array.isArray(noted.copies))
      for (const copy of noted.copies as { name?: unknown; files?: unknown }[])
        if (isName(copy?.name)) copies.set(copy.name, isFiles(copy.files) ? copy.files : null)
  } catch {
    // No note, or one that cannot be read: nothing is known to be a copy.
  }
  return copies
}

const writeRecord = (file: string, copies: Copies): Promise<void> => {
  const noted = [...copies].map(([name, files]) => ({ name, files }))
  return writeFile(file, `${JSON.stringify({ copies: noted })}\n`, 'utf8')
}

/** What Python puts beside the files of a skill: not part of it, and no change to it. */
const isNoPart = (name: string): boolean => name === '__pycache__'

const hashOf = (content: Buffer): string => createHash('sha256').update(content).digest('hex')

/** A skill as it lies there now; null when there is something in it that no copy would have. */
async function filesOf(root: string): Promise<Files | null> {
  const files: Files = {}
  const waiting = ['']
  while (waiting.length > 0) {
    const name = waiting.pop() as string
    const found = await lstat(path.join(root, name))
    const key = name.split(path.sep).join('/')
    if (found.isDirectory()) {
      files[key] = null
      for (const child of await readdir(path.join(root, name)))
        if (!isNoPart(child)) waiting.push(path.join(name, child))
    } else if (found.isFile()) {
      files[key] = hashOf(await readFile(path.join(root, name)))
    } else {
      return null
    }
  }
  return files
}

const sameFiles = (one: Files | null, other: Files | null): boolean => {
  if (one === null || other === null) return false
  const names = Object.keys(one)
  return (
    names.length === Object.keys(other).length &&
    names.every((name) => Object.hasOwn(other, name) && other[name] === one[name])
  )
}

/**
 * The folder the copies go to, or null when it is not surely inside `home`: a link there could
 * lead anywhere, also back to the originals, and then nothing may be removed or written.
 */
async function targetFolder(home: string): Promise<string | null> {
  let folder = home
  for (const part of ['.kohakuterrarium', 'skills']) {
    folder = path.join(folder, part)
    const found = await statOrNull(folder)
    if (found === null) await mkdir(folder)
    else if (!found.isDirectory()) return null
  }
  return isWithin(await realpath(home), await realpath(folder)) ? folder : null
}

/** What KohakuTerrarium takes for a skill: a folder with a SKILL.md, or a Markdown file. */
async function skillsOf(source: string, log: (message: string) => void): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      log(`Personal skill not copied, it is a link: ${entry.name}`)
    } else if (entry.isDirectory()) {
      const manifest = await statOrNull(path.join(source, entry.name, 'SKILL.md'))
      if (manifest?.isFile()) found.push(entry.name)
      else if (manifest?.isSymbolicLink())
        log(`Personal skill not copied, its SKILL.md is a link: ${entry.name}`)
    } else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'SKILL.md') {
      found.push(entry.name)
    }
  }
  return found.sort()
}

type Listing = { folders: string[]; files: { name: string; size: number }[]; bytes: number }

/** Everything of one skill, without links; null as soon as it is more than `room` holds. */
async function listSkill(
  root: string,
  room: KtPersonalSkillsLimits,
  log: (message: string) => void
): Promise<Listing | null> {
  const listing: Listing = { folders: [], files: [], bytes: 0 }
  // The skill itself has the empty name, be it a folder or a single file.
  const waiting = ['']
  while (waiting.length > 0) {
    const name = waiting.pop() as string
    const found = await lstat(path.join(root, name))
    if (found.isSymbolicLink()) {
      log(`Link left out of a personal skill: ${path.join(path.basename(root), name)}`)
      continue
    }
    if (found.isDirectory()) {
      listing.folders.push(name)
      for (const child of await readdir(path.join(root, name)))
        if (child !== '.git' && !isNoPart(child)) waiting.push(path.join(name, child))
    } else if (found.isFile()) {
      listing.files.push({ name, size: found.size })
      listing.bytes += found.size
    }
    const entries = listing.folders.length + listing.files.length + waiting.length
    if (entries > room.entries || listing.bytes > room.bytes) return null
  }
  return listing
}

type Content = { files: Files; contents: [string, Buffer][] }

/** The files of a skill as they are now, with their hashes. */
async function readSkill(from: string, listing: Listing): Promise<Content> {
  const key = (name: string): string => name.split(path.sep).join('/')
  const files: Files = {}
  const contents: [string, Buffer][] = []
  for (const folder of listing.folders) files[key(folder)] = null
  for (const { name, size } of listing.files) {
    const content = await readFile(path.join(from, name))
    if (content.length > size) throw new Error('it grew while it was read')
    files[key(name)] = hashOf(content)
    contents.push([name, content])
  }
  return { files, contents }
}

/** Written anew, not copied with its attributes: a read-only copy could not be replaced. */
async function writeSkill(to: string, listing: Listing, { contents }: Content): Promise<void> {
  // Outer folders were listed before the ones in them.
  for (const folder of listing.folders) await mkdir(path.join(to, folder))
  for (const [name, content] of contents) await writeFile(path.join(to, name), content)
}

/**
 * Looks over what was copied last time. A copy that is no longer what was copied has become the
 * user's: it is taken off the note and never touched again. One that cannot be looked at now
 * stays noted and is left alone this time.
 */
async function ownCopies(
  target: string,
  noted: Copies,
  log: (message: string) => void
): Promise<{ copies: Copies; unsure: Set<string> }> {
  const copies: Copies = new Map()
  const unsure = new Set<string>()
  for (const [name, files] of noted) {
    try {
      const place = path.join(target, name)
      if ((await statOrNull(place)) === null) continue
      if (files === null)
        log(`A personal skill copied earlier is kept, it may have been changed: ${name}`)
      else if (!sameFiles(files, await filesOf(place)))
        log(`A personal skill was changed inside MagicPot and is now left as it is: ${name}`)
      else copies.set(name, files)
    } catch (error) {
      log(`A copy of a personal skill could not be looked at: ${name} (${reason(error)})`)
      copies.set(name, files)
      unsure.add(name)
    }
  }
  return { copies, unsure }
}

async function sync(input: KtPersonalSkillsInput): Promise<void> {
  const { source, home, record, staging, log } = input
  await mkdir(home, { recursive: true })
  const target = await targetFolder(home)
  if (target === null) {
    log("Personal skills left alone: the skills folder of MagicPot's KohakuTerrarium is a link.")
    return
  }

  // Left from a start that was cut off, or from a removal that could not finish.
  await rm(staging, { recursive: true, force: true }).catch(() => undefined)
  const { copies, unsure } = await ownCopies(target, await readRecord(record), log)
  await writeRecord(record, copies)

  let removed = 0
  /**
   * Takes one of our copies away. It is moved out whole before it is removed: half a copy would
   * pass for one the user changed. What cannot be moved stays noted for the next start.
   */
  const drop = async (name: string): Promise<boolean> => {
    const trash = path.join(staging, `removed-${(removed += 1)}`)
    try {
      await mkdir(staging, { recursive: true })
      await rename(path.join(target, name), trash)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log(`An old copy of a personal skill is still there: ${name} (${reason(error)})`)
        return false
      }
    }
    copies.delete(name)
    await writeRecord(record, copies)
    // `rm` takes a link itself away and never follows it.
    await rm(trash, { recursive: true, force: true }).catch(() => undefined)
    return true
  }

  const found = await statOrNull(source)
  let real = found === null ? null : await realpath(source)
  if (real !== null && !(await stat(real)).isDirectory()) {
    log('Personal skills were not copied: their folder is not a folder.')
    real = null
  }
  if (real !== null) {
    const own = await realpath(home)
    if (isWithin(own, real) || isWithin(real, own)) {
      log('Personal skills not copied: their folder and the home of KohakuTerrarium overlap.')
      return
    }
  }
  const names = real === null ? [] : await skillsOf(real, log)
  // The originals that are gone take their copies with them.
  for (const name of [...copies.keys()])
    if (!names.includes(name) && !unsure.has(name)) await drop(name)

  const room = { ...(input.limits ?? KT_PERSONAL_SKILLS_LIMITS) }
  for (const name of names) {
    if (unsure.has(name)) continue
    const place = path.join(target, name)
    const built = path.join(staging, name)
    const ours = copies.has(name)
    try {
      if (!ours && (await statOrNull(place)) !== null) {
        log(`Personal skill not copied, MagicPot's KohakuTerrarium has its own: ${name}`)
        continue
      }
      const from = path.join(real as string, name)
      const listing = await listSkill(from, room, log)
      if (listing === null) {
        log(`Personal skill not copied, it is too large: ${name}`)
        if (ours) await drop(name)
        continue
      }
      const content = await readSkill(from, listing)
      room.bytes -= listing.bytes
      room.entries -= listing.folders.length + listing.files.length
      // The copy that lies there is already this one: nothing to write.
      if (ours && sameFiles(copies.get(name) ?? null, content.files)) continue
      await mkdir(staging, { recursive: true })
      await writeSkill(built, listing, content)
      if (ours && !(await drop(name))) continue
      // Noted before it is put there: a copy that is not noted would never be replaced.
      copies.set(name, content.files)
      await writeRecord(record, copies)
      await rename(built, place)
    } catch (error) {
      log(`Personal skill not copied: ${name} (${reason(error)})`)
      // An original that cannot be read leaves no outdated copy behind.
      if (ours) await drop(name)
      else if (copies.delete(name)) await writeRecord(record, copies)
    } finally {
      await rm(built, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

/** Brings the copy in line with the user's folder. Never fails: KohakuTerrarium starts anyway. */
export async function syncKtPersonalSkills(input: KtPersonalSkillsInput): Promise<void> {
  try {
    await sync(input)
  } catch (error) {
    input.log(`Personal skills were not brought up to date (${reason(error)}).`)
  }
}
