import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settleTransaction } from './staging'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

type Kind = 'cfg' | 'workflow' | 'manifest'
const KINDS: readonly Kind[] = ['cfg', 'workflow', 'manifest']
const OLD: Record<Kind, string> = {
  cfg: '{ "old": "cfg" }',
  workflow: '{ "old": "workflow" }',
  manifest: '{ "old": "manifest" }'
}
const NEW: Record<Kind, string> = {
  cfg: '{ "new": "cfg" }',
  workflow: '{ "new": "workflow" }',
  manifest: '{ "new": "manifest" }'
}

/** The host's order: every `.tmp` written, every file moved to `.bak`, every new file swapped in, every backup removed. */
const STEPS = [
  ...KINDS.map((kind) => `tmp ${kind}`),
  ...KINDS.map((kind) => `bak ${kind}`),
  ...KINDS.map((kind) => `in ${kind}`),
  ...KINDS.map((kind) => `rm ${kind}`)
] as const

/** A bundle on disk with its old versions (all but the ones in `fresh`, which have none) and a stopped transaction. */
async function stoppedAt(
  done: number,
  fresh: readonly Kind[]
): Promise<{ targets: string[]; suffix: string; root: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'magicpot-staging-'))
  roots.push(root)
  const suffix = '.magicpot-1-1-1'
  const targets = KINDS.map((kind) => path.join(root, `app.${kind}.json`))
  for (const [i, kind] of KINDS.entries()) {
    if (!fresh.includes(kind)) await fs.writeFile(targets[i], OLD[kind])
  }
  const tmp = (i: number) => `${targets[i]}${suffix}.tmp`
  const bak = (i: number) => `${targets[i]}${suffix}.bak`
  for (const step of STEPS.slice(0, done)) {
    const [what, kind] = step.split(' ') as [string, Kind]
    const i = KINDS.indexOf(kind)
    if (what === 'tmp') await fs.writeFile(tmp(i), NEW[kind])
    else if (what === 'bak') {
      if (!fresh.includes(kind)) await fs.rename(targets[i], bak(i))
    } else if (what === 'in') await fs.rename(tmp(i), targets[i])
    else await fs.rm(bak(i), { force: true })
  }
  return { targets, suffix, root }
}

/** What the bodies are afterwards: each file old, new or gone, and nothing staged left. */
async function bodiesOf(
  targets: readonly string[],
  suffix: string
): Promise<(string | undefined)[]> {
  const bodies = await Promise.all(
    targets.map((target) => fs.readFile(target, 'utf8').catch(() => undefined))
  )
  const left = (await fs.readdir(path.dirname(targets[0]))).filter((name) => name.includes(suffix))
  expect(left).toEqual([])
  return bodies
}

describe('settleTransaction over every state a lost save can leave', () => {
  for (const [group, fresh, freshAll] of [
    ['three old files', [], false],
    ['manifest without an old file', ['manifest'], false],
    ['no old file', KINDS, true]
  ] as const) {
    for (let done = 0; done <= STEPS.length; done++) {
      it(`leaves the app whole after step ${done} (${STEPS[done - 1] ?? 'nothing done'}), ${group}`, async () => {
        const freshKinds: readonly Kind[] = fresh
        const { targets, suffix } = await stoppedAt(done, freshKinds)
        const stuck = await settleTransaction(targets, suffix)
        expect(stuck).toEqual([])
        const bodies = await bodiesOf(targets, suffix)
        if (freshAll) {
          // A new app: nothing staged is left (checked above), and the old class saving it again
          // makes every file new; what a file without a backup shows is not judged, as it is
          // also what the host's own half putting back leaves.
          await Promise.all(KINDS.map((kind, i) => fs.writeFile(targets[i], NEW[kind])))
          expect(await bodiesOf(targets, suffix)).toEqual(KINDS.map((kind) => NEW[kind]))
          return
        }
        // Whole: every file shows its old content, or every file its new one; a file without an
        // old version is gone or new. The old class is not relied on to write over it later.
        const allOld = bodies.every((body, i) =>
          freshKinds.includes(KINDS[i]) ? body === undefined : body === OLD[KINDS[i]]
        )
        const allNew = bodies.every((body, i) => body === NEW[KINDS[i]])
        expect(allOld || allNew, JSON.stringify(bodies)).toBe(true)
      })
    }
  }
})

describe('settleTransaction after the host put back halfway', () => {
  // The host rolls a failed save back the same way, one file at a time: `.bak` to the file, then
  // the `.tmp` removed. Killed between the two, the disk shows the first file old with no backup
  // and no `.tmp`, and the others still with their backup and no file (or still their `.tmp`).
  for (const done of [1, 2] as const) {
    for (const tmpLeft of [false, true]) {
      it(`leaves the old content untouched after ${done} of 3 put back${tmpLeft ? ', .tmp of the third left' : ''}`, async () => {
        const { targets, suffix } = await stoppedAt(6, [])
        const bak = (i: number) => `${targets[i]}${suffix}.bak`
        const tmp = (i: number) => `${targets[i]}${suffix}.tmp`
        if (tmpLeft) await fs.writeFile(tmp(2), NEW.manifest)
        for (let i = 0; i < done; i++) await fs.rename(bak(i), targets[i])
        const stuck = await settleTransaction(targets, suffix)
        expect(stuck).toEqual([])
        const bodies = await bodiesOf(targets, suffix)
        expect(bodies).toEqual(KINDS.map((kind) => OLD[kind]))
      })
    }
  }
})
