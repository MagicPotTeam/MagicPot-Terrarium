/**
 * Whether the Python libraries that KohakuTerrarium's extensions need go into its data folder,
 * not into the Python it runs on.
 */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

const PIP_INI = '[install]\nignore-installed = true'

/**
 * Three things say so together: the two files MagicPot packs beside its Python
 * (scripts/prepare-embedded-kt.mjs), and a KohakuTerrarium new enough to read them. A Python
 * MagicPot did not pack, as the one a run from source is pointed at, may be the user's own.
 * Anything missing, unreadable or written otherwise is a no.
 */
export async function ktHasOwnLibraries(
  pythonPath: string,
  ktSourceRoot: string
): Promise<boolean> {
  // A bare command name would have the files of the current folder speak for it.
  if (!path.isAbsolute(pythonPath)) return false
  const read = (name: string): Promise<string> =>
    readFile(path.join(path.dirname(pythonPath), name), 'utf8')
  try {
    // KohakuTerrarium takes a byte order mark here; pip does not take one in its own file.
    const mark = JSON.parse((await read('installed-by.json')).replace(/^\uFEFF/, '')) as {
      manager?: unknown
      package?: unknown
    } | null
    // It ignores a mark of a manager it does not know, and then installs into its Python.
    if (mark?.manager !== 'winget' || mark.package !== 'MagicPot') return false
    // Without this, pip removes a library of KohakuTerrarium that a package wants otherwise.
    // Not `trim`: that would take a byte order mark away, which pip does not.
    const settings = (await read('pip.ini')).replace(/\r\n/g, '\n').replace(/\n+$/, '')
    if (settings !== PIP_INI) return false
    const reader = ['src', 'kohakuterrarium', 'launcher', 'package_install.py']
    return (await stat(path.join(ktSourceRoot, ...reader))).isFile()
  } catch {
    return false
  }
}
