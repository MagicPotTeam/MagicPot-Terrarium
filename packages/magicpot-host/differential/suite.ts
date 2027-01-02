/**
 * What a suite brings to the differential fuzzer: the random starting tree of a round, its
 * actions, and the two sides that take them (the old implementation, and the new one talking to
 * the host client). The harness (main.ts) does everything around that: it makes the tree twice,
 * starts and ends the program, kills it or throws its answers away, compares the trees after
 * every action and writes the report. A service that wants the fuzzer adds one file implementing
 * `Suite` and runs `run.mjs --suite <that file> --program <exe|reference> ...`.
 */
import fs from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import path from 'node:path'
import type { RustHostClient } from '../../app/src/main/rustHost/types'
import type { Rng } from './rng'
import type { Tree } from './tree'
import type { HostHandler } from './program'

export type Item =
  { kind: 'dir'; path: string } | { kind: 'file'; path: string; text: string; readOnly?: boolean }

/** The starting tree of a round: plain data, so the same tree is made twice. */
export type Layout = { items: Item[] }

export type Facts = { name: string; code?: string; syscall?: string; message: string }
export type Outcome = { ok: true; value: string } | { ok: false; error: Facts }

/** What a suite may look at after an interrupted write, on top of the harness's own checks. */
export type CheckContext = { pre: Tree; oldTree: Tree; newTree: Tree; outcome: Outcome }

export type Action<S> = {
  /** The service the action concerns, for the report. */
  service: string
  label: string
  /** Whether the action changes anything of the user's: only those are interrupted on purpose. */
  write: boolean
  run(api: S): Promise<unknown>
  /** The key or name is one a user could never have: a bad request for it is by design. */
  allowFallback?: boolean
  /** Extra checks after an interrupted write; the harness's own come first. */
  check?(context: CheckContext): string[]
}

export type Suite<S, L extends Layout = Layout> = {
  name: string
  generate(rng: Rng): L
  actions(rng: Rng, layout: L, count: number): Action<S>[]
  /** The two sides for one round's two materialized roots, the old one and the new one talking to `client`. */
  sides(roots: { old: string; new: string }, client: RustHostClient): { old: S; next: S }
  /** Once before the rounds: engine switches and the like. */
  start?(): void
  /** Before an action that will be interrupted: the program killed or its answer lost. */
  beforeInterrupted?(): void
  /** What `--timing N` measures, when the suite has a measurement. */
  timing?(root: string, client: RustHostClient, n: number): Promise<Record<string, unknown>>
  /** The old implementation behind the host's protocol, for `--program reference`. */
  reference?(paths: { file: string; data: string }): { handler: HostHandler; methods: string[] }
}

/** Writes the layout under a root; a read-only file is made writable again by `removeTree`. */
export async function materialize(layout: Layout, root: string): Promise<void> {
  for (const item of layout.items) {
    const target = path.join(root, ...item.path.split('/'))
    if (item.kind === 'dir') {
      await fs.rm(target, { recursive: true, force: true })
      await fs.mkdir(target, { recursive: true })
    } else {
      await fs.rm(target, { recursive: true, force: true })
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, item.text, 'utf8')
      if (item.readOnly) await fs.chmod(target, 0o444)
    }
  }
}

/** Removes a tree even when some files are read-only (as on Windows). */
export async function removeTree(root: string): Promise<void> {
  const makeWritable = async (dir: string): Promise<void> => {
    let dirents: Dirent[]
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const dirent of dirents) {
      const p = path.join(dir, dirent.name)
      if (dirent.isDirectory()) await makeWritable(p)
      else await fs.chmod(p, 0o644).catch(() => undefined)
    }
  }
  await makeWritable(root)
  await fs.rm(root, { recursive: true, force: true })
}
