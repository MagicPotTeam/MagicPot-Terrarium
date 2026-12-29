/**
 * The list of MCP servers KohakuTerrarium reads. MagicPot owns one entry of it, `magicpot`,
 * the canvas. The others are the user's and stay as they are.
 */

import { constants } from 'node:fs'
import { copyFile, readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { isSeq, parse, parseDocument, stringify } from 'yaml'
import { renderKtMcpServersYaml } from './ktEnvironment'
import { replaceFile } from './ktModelProfiles'

// KohakuTerrarium reads and writes the file with PyYAML, which is YAML 1.1: a plain `on` or
// `yes` is a boolean there, so the same rules are used here.
const YAML = { version: '1.1', uniqueKeys: false } as const
const WRITTEN = { version: '1.1', lineWidth: 0 } as const
/** The keys under which KohakuTerrarium also finds servers in a mapping (mcp_shapes.py). */
const TABLES = ['mcpServers', 'mcp_servers', 'servers', 'context_servers']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Any spelling of our name is taken for ours, so that no other server can pass for it. */
const isMagicPot = (entry: unknown): boolean =>
  isRecord(entry) &&
  String(entry.name ?? '')
    .replace(/\s/g, '')
    .toLowerCase() === 'magicpot'

/** The entries of a mapping from names, as KohakuTerrarium takes them; null for anything else. */
function entriesOfMapping(value: unknown): unknown[] | null {
  if (!isRecord(value)) return null
  for (const key of TABLES) {
    const table = value[key]
    if (Array.isArray(table)) return table
    if (isRecord(table)) return entriesOfMapping(table)
  }
  if (!Object.values(value).every(isRecord)) return null
  return Object.entries(value).map(([name, one]) => ({ ...(one as object), name }))
}

type Merged = { text: string; keepOld: boolean } | { unreadable: string }

/** The file with our entry first and every other one kept. */
function merge(content: Buffer): Merged {
  const ours = renderKtMcpServersYaml()
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
  } catch {
    return { unreadable: 'it is not UTF-8' }
  }
  const document = parseDocument(text, YAML)
  // The code only: the message quotes the file, which may hold keys.
  if (document.errors.length > 0) return { unreadable: document.errors[0]!.code }
  let value: unknown
  try {
    value = document.toJS()
  } catch {
    return { unreadable: 'its aliases cannot be followed' }
  }
  // Comments are the user's too, a server put out of use for one; some ways of writing drop them.
  const commented = /(?:^|\s)#/m.test(text)
  if (value === null || value === undefined) return { text: ours, keepOld: commented }

  const [own] = parse(ours, YAML) as unknown[]
  if (!Array.isArray(value)) {
    const entries = entriesOfMapping(value)
    if (entries === null) return { unreadable: 'it is not a list of servers' }
    // Written as the list KohakuTerrarium itself writes; other keys of the mapping would go.
    const others = entries.filter((entry) => !isMagicPot(entry))
    return { text: stringify([own, ...others], WRITTEN), keepOld: true }
  }

  const others = value.filter((entry) => !isMagicPot(entry))
  // What is taken out and is not exactly what we write was written by the user. A normal start
  // only renews our own entry, so that copies do not pile up.
  const theirs = value.some((entry) => isMagicPot(entry) && !isDeepStrictEqual(entry, own))
  if (others.length === 0) return { text: ours, keepOld: theirs || commented }
  const wanted = [own, ...others]
  try {
    // The nodes of the user's entries are kept, with their comments and their way of writing.
    const list = document.contents
    if (!isSeq(list)) throw new Error('not a list')
    list.items = list.items.filter((_item, index) => !isMagicPot((value as unknown[])[index]))
    list.items.unshift(parseDocument(ours, YAML).get(0, true) as never)
    list.flow = false
    const written = document.toString({ lineWidth: 0 })
    if (isDeepStrictEqual(parse(written, YAML), wanted)) return { text: written, keepOld: theirs }
  } catch {
    // An entry of the user leans on one that was taken out, for one.
  }
  // Written anew from the values: comments and the way of writing go.
  return { text: stringify(wanted, WRITTEN), keepOld: true }
}

/** Sets the file aside as it is, under a name with the time. False when that did not work. */
async function setAside(file: string, log: (message: string) => void): Promise<boolean> {
  const copy = `${file}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`
  try {
    await copyFile(file, copy, constants.COPYFILE_EXCL)
  } catch (error) {
    log(`The MCP server list could not be set aside (${(error as NodeJS.ErrnoException).code}).`)
    return false
  }
  log(`The MCP server list as it was is kept in ${copy}`)
  return true
}

/**
 * Brings MagicPot's entry of the list up to date. A file that cannot be read is set aside first;
 * when that fails too it is left alone, and nothing of the user's is lost.
 */
export async function writeKtMcpServers(
  file: string,
  log: (message: string) => void
): Promise<void> {
  let content: Buffer | null = null
  try {
    content = await readFile(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      log(`The MCP server list cannot be read (${code}); only MagicPot's entry is kept in it.`)
      if (!(await setAside(file, log))) return
    }
  }

  const merged =
    content === null ? { text: renderKtMcpServersYaml(), keepOld: false } : merge(content)
  if ('unreadable' in merged) {
    log(`The MCP server list cannot be understood (${merged.unreadable}).`)
    if (!(await setAside(file, log))) return
    await replaceFile(file, renderKtMcpServersYaml(), 'MCP server list')
    return
  }
  if (content !== null && content.equals(Buffer.from(merged.text, 'utf8'))) return
  if (merged.keepOld && !(await setAside(file, log))) return
  await replaceFile(file, merged.text, 'MCP server list')
}
