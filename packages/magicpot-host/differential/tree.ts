/** What is on disk: every file and folder under a root, by relative name, with type and bytes. */
import fs from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import path from 'node:path'

export type Entry = { path: string; type: 'dir' | 'file' | 'other'; bytes?: string }
export type Tree = Entry[]

const byName = (a: Dirent, b: Dirent): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/**
 * The suffix of a transaction names the process and the time, so the two sides never share it. A
 * staging or backup file left behind (the old code does that when its target is a folder) compares
 * by its wildcard spelling; how many are left is still seen.
 */
export function normalizeEntryName(name: string): string {
  return name.replace(/\.magicpot-\d+-\d+-\d+(\.(tmp|bak))$/, '.magicpot-*$1')
}

export async function snapshot(root: string): Promise<Tree> {
  const entries: Entry[] = []
  const walk = async (dir: string, relative: string): Promise<void> => {
    let dirents
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      entries.push({
        path: relative,
        type: 'other',
        bytes: `<unreadable ${(error as NodeJS.ErrnoException).code}>`
      })
      return
    }
    for (const dirent of dirents.sort(byName)) {
      const name = normalizeEntryName(dirent.name)
      const rel = relative ? `${relative}/${name}` : name
      if (dirent.isDirectory()) {
        entries.push({ path: rel, type: 'dir' })
        await walk(path.join(dir, dirent.name), rel)
      } else if (dirent.isFile()) {
        let bytes: string
        try {
          bytes = (await fs.readFile(path.join(dir, dirent.name))).toString('latin1')
        } catch (error) {
          bytes = `<unreadable ${(error as NodeJS.ErrnoException).code}>`
        }
        entries.push({ path: rel, type: 'file', bytes })
      } else {
        entries.push({ path: rel, type: 'other' })
      }
    }
  }
  await walk(root, '')
  return entries
}

/** The first differences between two trees, as readable lines. */
export function diffTrees(left: Tree, right: Tree, limit = 10): string[] {
  const lines: string[] = []
  const leftMap = new Map(left.map((entry) => [entry.path, entry]))
  const rightMap = new Map(right.map((entry) => [entry.path, entry]))
  const paths = [...new Set([...leftMap.keys(), ...rightMap.keys()])].sort()
  const describe = (entry: Entry | undefined): string =>
    entry === undefined
      ? 'absent'
      : entry.type === 'dir'
        ? 'dir'
        : entry.type === 'other'
          ? 'other'
          : `file ${entry.bytes!.length} bytes ${preview(entry.bytes!)}`
  for (const p of paths) {
    const a = leftMap.get(p)
    const b = rightMap.get(p)
    if (describe(a) !== describe(b)) {
      lines.push(`${p}: old=${describe(a)} new=${describe(b)}`)
      if (lines.length >= limit) {
        lines.push(`… ${paths.length} paths in total`)
        break
      }
    }
  }
  return lines
}

function preview(bytes: string): string {
  const text = bytes.length > 48 ? `${bytes.slice(0, 48)}…` : bytes
  return JSON.stringify(
    text.replace(/[^\x20-\x7e]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
  )
}

/** Staging and backup files a transaction left behind, anywhere under the root. */
export function leftovers(tree: Tree): string[] {
  return tree
    .filter((entry) => /\.magicpot-\*\.(tmp|bak)$/.test(entry.path))
    .map((entry) => entry.path)
}

export const contentOf = (tree: Tree, p: string): string | undefined => {
  const entry = tree.find((e) => e.path === p)
  return entry?.type === 'file' ? entry.bytes : undefined
}
