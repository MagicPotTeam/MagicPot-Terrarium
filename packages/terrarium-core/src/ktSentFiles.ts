/**
 * The panel's own copies of the files that a message names by a path. KohakuTerrarium reads such a
 * file when the turn of the message comes, which may be much later than the check of it: by then
 * the folder it lay in can have become a link to anywhere. So it is told of a copy, made while the
 * checked file is held open, in a folder that only MagicPot writes to.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

const CHUNK = 1024 * 1024

/** Where the copies of what one project has sent lie, under the folder of KohakuTerrarium. */
export function ktSentFolder(ktDir: string, workDir: string): string {
  const place = path.resolve(workDir)
  const key = createHash('sha256')
    .update(process.platform === 'win32' ? place.toLowerCase() : place)
    .digest('hex')
  return path.join(ktDir, 'sent-files', key.slice(0, 16))
}

const digest = async (file: string): Promise<string> =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')

/**
 * Copies the file at `real` under `folder` and answers with the path of the copy, or with nothing
 * when what was opened is not the file that was checked: `unchanged` looks at it once more. The same
 * content is kept once; a conversation goes on naming it, so nothing is taken away again.
 */
export async function ktCopySentFile(
  real: string,
  name: string,
  folder: string,
  unchanged: () => Promise<boolean>
): Promise<string | undefined> {
  const held = await open(real, 'r')
  const part = path.join(folder, `.${randomUUID()}.part`)
  try {
    const opened = await held.stat({ bigint: true })
    if (!(await unchanged())) return undefined
    const there = await stat(real, { bigint: true })
    if (opened.ino !== there.ino || opened.dev !== there.dev) return undefined
    await mkdir(folder, { recursive: true })
    const hash = createHash('sha256')
    const made = await open(part, 'wx')
    try {
      const chunk = Buffer.alloc(CHUNK)
      for (let at = 0; ;) {
        const { bytesRead } = await held.read(chunk, 0, chunk.length, at)
        if (bytesRead === 0) break
        hash.update(chunk.subarray(0, bytesRead))
        await made.write(chunk, 0, bytesRead, at)
        at += bytesRead
      }
    } finally {
      await made.close()
    }
    const content = hash.digest('hex')
    const place = path.join(folder, content.slice(0, 32))
    await mkdir(place, { recursive: true })
    const copy = path.join(place, name)
    // Also over a copy that is there, which may have been written to since. Windows does not let
    // that be done while KohakuTerrarium reads it: it will do if it still holds the same.
    await rename(part, copy).catch(async (error: unknown) => {
      if ((await digest(copy)) !== content) throw error
    })
    return copy
  } finally {
    await held.close()
    await rm(part, { force: true })
  }
}
