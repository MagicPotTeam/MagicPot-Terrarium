import fs from 'node:fs/promises'
import path from 'node:path'

let sequence = 0

/**
 * The suffix of a transaction and the stage of a request: `.magicpot-<pid>-<ms>-<n>`, the way the
 * old code names the files of its own transactions. The host puts the stage after the name of
 * every file it copies before it renames the copy into place.
 */
export function transactionSuffix(): string {
  sequence += 1
  return `.magicpot-${process.pid}-${Date.now()}-${sequence}`
}

/**
 * Whether the target is there, strictly, for every decision that takes a missing file for a
 * finished deletion or a missing backup for nothing to put back: only ENOENT and ENOTDIR mean
 * "not there". Any other error (a network drive that dropped says EBUSY or EIO) is thrown, so
 * the caller stops instead of concluding from a guess.
 */
export async function isThere(target: string): Promise<boolean> {
  try {
    await fs.stat(target)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

/** `isThere` for a regular file (a link counts as what it points to). */
export async function isRegularFile(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isFile()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  }
}

/**
 * Removes what a lost request left under its stage: the regular files whose names end exactly
 * with `<stage>.tmp`, below the folders (or at their level only). Nothing else is touched: the
 * data may be on a network drive that other computers write to as well, so a file is known to be
 * this request's by its stage alone, never by its age or its process number.
 */
export async function sweepStage(
  dirs: Iterable<string>,
  stage: string,
  recursive: boolean
): Promise<void> {
  const suffix = `${stage}.tmp`
  const walk = async (dir: string, depth: number): Promise<void> => {
    let dirents: import('node:fs').Dirent[]
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const dirent of dirents) {
      if (dirent.isFile() && dirent.name.endsWith(suffix)) {
        await fs.rm(path.join(dir, dirent.name), { force: true }).catch(() => undefined)
      } else if (recursive && dirent.isDirectory() && depth < 16) {
        await walk(path.join(dir, dirent.name), depth + 1)
      }
    }
  }
  for (const dir of new Set(dirs)) await walk(dir, 0)
}

/** Runs the recovery of a lost request, then removes what it left under its stage. */
export async function settleAfterLoss<T>(
  dirs: string[],
  stage: string | undefined,
  recursive: boolean,
  redo: () => Promise<T>
): Promise<T> {
  try {
    return await redo()
  } finally {
    if (stage) await sweepStage(dirs, stage, recursive)
  }
}

/**
 * Settles the transaction of a lost request after the fact; nothing else touches these files,
 * the process is gone. The host writes every `.tmp`, moves every file to its `.bak`, swaps every
 * new file in one by one, and removes the backups, in that order. Broke halfway, and files
 * already swapped in show new content next to files that show old or none: every backup is put
 * back over its file first, then the `.tmp` files go, and an app that had old files is the old
 * one whole. Halfway is a `.tmp` left (the swapping in, or the host's own putting back, had not
 * reached it), or a backup there while its file is not (the host's putting back stopped between
 * the two). Not broke, the backups only go. A file without a backup is never touched either way.
 * That leaves a new file next to nothing for an app that had no old files, which is what the
 * host's own half putting back looks like too; the old class writes over it right after. A
 * backup that cannot be looked at (any error but "not there") counts as present and is left
 * alone. A backup that stays is returned: it is the only copy of what was there.
 */
export async function settleTransaction(
  targets: readonly string[],
  suffix: string
): Promise<string[]> {
  const tmpOf = (target: string): string => `${target}${suffix}.tmp`
  const bakOf = (target: string): string => `${target}${suffix}.bak`
  const stuck: string[] = []
  const plans = await Promise.all(
    targets.map(async (target) => {
      const tmp = await isRegularFile(tmpOf(target))
      const body = await isThere(target)
      let backup: boolean
      try {
        backup = await isThere(bakOf(target))
      } catch (error) {
        console.warn(`[RustHost] Could not look at ${path.basename(bakOf(target))}:`, error)
        backup = true
        stuck.push(bakOf(target))
      }
      return { target, tmp, body, backup }
    })
  )
  const broke = plans.some((plan) => plan.tmp || (plan.backup && !plan.body))
  for (const { target, body, backup } of plans) {
    if (!backup) continue
    if (!body || broke) {
      try {
        await fs.rename(bakOf(target), target)
      } catch (error) {
        console.warn(`[RustHost] Could not put back ${path.basename(bakOf(target))}:`, error)
        if (!stuck.includes(bakOf(target))) stuck.push(bakOf(target))
      }
    }
  }
  for (const { target } of plans) {
    await fs.rm(tmpOf(target), { force: true }).catch(() => undefined)
    if (!stuck.includes(bakOf(target))) {
      await fs.rm(bakOf(target), { force: true }).catch((error) => {
        console.warn(`[RustHost] Could not remove ${path.basename(bakOf(target))}:`, error)
      })
    }
  }
  return stuck
}

/** Removes files the recovery could not use right away; a failure to remove them is not theirs. */
export async function removeBestEffort(files: readonly string[]): Promise<void> {
  for (const file of files) await fs.rm(file, { force: true }).catch(() => undefined)
}
