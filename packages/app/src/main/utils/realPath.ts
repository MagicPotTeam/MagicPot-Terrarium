import fs from 'node:fs'
import path from 'node:path'

const DRIVE_ROOT = /^[a-z]:\\$/i
const SHARE = /^\\\\[^\\?.]/

/**
 * Windows reports the real path of a file on a mapped network drive by the name of the share:
 * `G:\a` becomes `\\server\share\a`. Code that compares the real path with the requested one to
 * notice links would then take every file on such a drive for a link.
 *
 * Given the real path of the drive's root, this puts the drive letter back. The two spellings name
 * the same folder one to one, so a path that a link leads elsewhere, in the share or out of it,
 * still differs from the requested one.
 */
export function restoreMappedDrive(root: string, canonicalRoot: string, canonical: string): string {
  if (!DRIVE_ROOT.test(root) || !SHARE.test(canonicalRoot)) return canonical
  const share = canonicalRoot.replace(/\\+$/, '')
  if (canonical.slice(0, share.length).toLowerCase() !== share.toLowerCase()) return canonical
  const rest = canonical.slice(share.length)
  if (rest === '') return root
  return rest.startsWith('\\') ? root + rest.slice(1) : canonical
}

/** The requested path's drive root when the answer names a share, otherwise nothing to restore. */
function mappedRootOf(requested: string, canonical: string): string | null {
  if (process.platform !== 'win32' || !SHARE.test(canonical)) return null
  const { root } = path.parse(path.resolve(requested))
  return DRIVE_ROOT.test(root) ? root : null
}

/**
 * fs.promises.realpath in the spelling of the requested path: a file asked for on a mapped drive
 * keeps its drive letter. Use this to compare a path with its real path, or to keep a path inside
 * a root.
 *
 * Not for a check that refuses what is inside a folder, or that asks whether two paths are the same
 * place: one file has several spellings here (G:\a, \\server\share\a, another mapped letter), and
 * only the unchanged answer of fs.promises.realpath is the same for all of them. The same goes for
 * code that must know whether a file is on the network.
 */
export async function realPath(file: string): Promise<string> {
  return inSpellingOf(file, await fs.promises.realpath(file))
}

/** A real path found for the requested one, with the drive letter it was requested by. */
export async function inSpellingOf(requested: string, canonical: string): Promise<string> {
  const root = mappedRootOf(requested, canonical)
  return root ? restoreMappedDrive(root, await fs.promises.realpath(root), canonical) : canonical
}

/** The same as realPath, for fs.realpathSync.native. */
export function realPathSync(file: string): string {
  const canonical = fs.realpathSync.native(file)
  const root = mappedRootOf(file, canonical)
  return root ? restoreMappedDrive(root, fs.realpathSync.native(root), canonical) : canonical
}
