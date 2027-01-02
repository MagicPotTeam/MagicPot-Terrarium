/**
 * The differential fuzzer's harness: the loop behind every suite (see suite.ts). The old
 * implementation and the new one get the same random tree and the same random actions, and after
 * every action the answer or the error and the whole tree are compared.
 *   node packages/magicpot-host/differential/run.mjs --suite <suite.ts> --program <exe|reference> --count N --seed S --out <dir>
 * With --kill the program is killed at random moments during writes, and three more things are
 * checked: the outcome is the truth, no user content is lost, no staging or backup file stays
 * behind. With --lose-answers [<p>] (default 0.5) an answer is thrown away with that probability
 * once it has arrived (the process is killed right after) and reported as lost, so the recovery
 * after every method runs, the later requests of an action included; the same three checks
 * apply. Exit code 0: everything matched; 1: a difference; 2: could not proceed.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Rng } from './rng'
import {
  materialize,
  removeTree,
  type Action,
  type Facts,
  type Layout,
  type Outcome,
  type Suite
} from './suite'
import { FAULTS } from './program'
import { snapshot, diffTrees, leftovers, type Tree } from './tree'
import { FrameClient, type ProgramOptions } from './client'

type Options = {
  program: string
  programArgs: string[]
  count: number
  seed: number
  out: string
  only?: number
  kill: boolean
  killRate: number
  /** The probability that an answered request is reported as lost; 0 is off. */
  loseAnswers: number
  keep: number
  timing?: number
  fault?: string
  trace: boolean
}

const USAGE = `usage: run.mjs --suite <suite.ts> --program <exe|reference> [--program-arg <arg>]... --count <N> --seed <S> --out <dir>
       [--only <round>] [--kill [--kill-rate <p>]] [--lose-answers [<p>]] [--keep <N>] [--fault <name>] [--timing <N>] [--trace]
       faults: ${FAULTS.join(', ')}`

function parse(argv: string[]): Options {
  const options: Options = {
    program: '',
    programArgs: [],
    count: 50,
    seed: 1,
    out: '',
    kill: false,
    killRate: 0.5,
    loseAnswers: 0,
    keep: 5,
    trace: false
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = (): string => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`)
      return argv[++i]
    }
    switch (arg) {
      case '--program':
        options.program = value()
        break
      case '--program-arg':
        options.programArgs.push(value())
        break
      case '--count':
        options.count = Number(value())
        break
      case '--seed':
        options.seed = Number(value())
        break
      case '--out':
        options.out = value()
        break
      case '--only':
        options.only = Number(value())
        break
      case '--kill':
        options.kill = true
        break
      case '--kill-rate':
        options.killRate = Number(value())
        break
      case '--lose-answers': {
        // A probability follows when one is given; on its own the mode takes every second answer.
        const next = argv[i + 1]
        const rate = next !== undefined && /^\d+(\.\d+)?$/.test(next) ? Number(argv[++i]) : 0.5
        options.loseAnswers = Math.min(Math.max(rate, 0), 1)
        break
      }
      case '--keep':
        options.keep = Number(value())
        break
      case '--timing':
        options.timing = Number(value())
        break
      case '--fault':
        options.fault = value()
        break
      case '--trace':
        options.trace = true
        break
      case '--help':
      case '-h':
        console.log(USAGE)
        process.exit(0)
        break
      default:
        throw new Error(`unknown argument ${arg}\n${USAGE}`)
    }
  }
  if (!options.program) throw new Error(`--program is required\n${USAGE}`)
  if (!options.out) throw new Error(`--out is required\n${USAGE}`)
  if (!Number.isInteger(options.count) || options.count < 1)
    throw new Error('--count must be a positive integer')
  if (!Number.isInteger(options.seed)) throw new Error('--seed must be an integer')
  if (options.only !== undefined && (!Number.isInteger(options.only) || options.only < 0)) {
    throw new Error('--only must be a non-negative integer')
  }
  if (options.fault && !(FAULTS as readonly string[]).includes(options.fault)) {
    throw new Error(`--fault must be one of ${FAULTS.join(', ')}`)
  }
  return options
}

function programOptions(options: Options, referenceBundle: string | undefined): ProgramOptions {
  if (options.program === 'reference') {
    if (!referenceBundle) {
      throw new Error('--program reference needs a suite with a reference')
    }
    return {
      program: process.execPath,
      args: [referenceBundle],
      envFor: (root) => ({
        ...process.env,
        MAGICPOT_REFERENCE_FILE: path.join(root, 'file'),
        MAGICPOT_REFERENCE_DATA: path.join(root, 'data'),
        ...(options.fault ? { MAGICPOT_REFERENCE_FAULT: options.fault } : {})
      })
    }
  }
  return { program: options.program, args: options.programArgs }
}

/**
 * Whether two answers hold the same things in another order: every array is sorted by its items'
 * canonical spelling, deep down. A listing read again after a lost answer comes in the disk's
 * order, which a migration done by the host may have changed; that is not a difference of the two
 * implementations.
 */
function sameSet(left: string, right: string): boolean {
  const sortDeep = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sortDeep).sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1))
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sortDeep(v)]))
        : value
  try {
    return canonical(sortDeep(JSON.parse(left))) === canonical(sortDeep(JSON.parse(right)))
  } catch {
    return false
  }
}

/** A value with every object key sorted, so two equal answers compare equal whatever their order. */
export function canonical(value: unknown): string {
  return (
    JSON.stringify(value === undefined ? '<undefined>' : value, (_key, item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
        : item
    ) ?? String(value)
  )
}

function factsOf(error: unknown, root: string): Facts {
  const err = error as NodeJS.ErrnoException
  return {
    name: err?.name ?? String(error),
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
    ...(typeof err?.syscall === 'string' ? { syscall: err.syscall } : {}),
    message: String(err?.message ?? error)
      .split(root)
      .join('<root>')
  }
}

async function settle(root: string, run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return {
      ok: true,
      value: canonical(await run())
        .split(root)
        .join('<root>')
    }
  } catch (error) {
    if (process.env.MAGICPOT_DIFFERENTIAL_STACKS && error instanceof Error)
      process.stderr.write(`STACK ${error.stack}\n`)
    return { ok: false, error: factsOf(error, root) }
  }
}

const quiet = { log: console.log, error: console.error, warn: console.warn, info: console.info }
function silence(): void {
  for (const name of Object.keys(quiet) as Array<keyof typeof quiet>) {
    console[name] = () => undefined
  }
}
function restore(): void {
  for (const name of Object.keys(quiet) as Array<keyof typeof quiet>) {
    console[name] = quiet[name]
  }
}

/**
 * What must hold after an interrupted write, for every suite: success means the action was done
 * exactly as the old implementation does it; failure means nothing is lost that the old
 * implementation would have kept; and no staging or backup file stays behind that the old one
 * does not leave. The action's own checks come after these.
 */
function invariantProblems<S>(
  action: Action<S>,
  pre: Tree,
  oldTree: Tree,
  newTree: Tree,
  outcome: Outcome
): string[] {
  const problems: string[] = []
  const at = (tree: Tree, p: string) => tree.find((entry) => entry.path === p)
  if (outcome.ok) {
    const d = diffTrees(oldTree, newTree, 3)
    if (d.length)
      problems.push(`success but the tree differs from the old implementation's: ${d.join('; ')}`)
  } else {
    for (const entry of pre) {
      const now = at(newTree, entry.path)
      const old = at(oldTree, entry.path)
      if (!now && old)
        problems.push(`${entry.path} is gone after a failed action; the old implementation kept it`)
      if (
        now &&
        entry.type === 'file' &&
        now.type === 'file' &&
        now.bytes !== entry.bytes &&
        now.bytes !== old?.bytes
      ) {
        problems.push(
          `${entry.path} holds content that is neither the old nor the intended new one`
        )
      }
    }
  }
  // What the old implementation leaves behind too (a backup of a folder it cannot remove) is its way.
  const oldPaths = new Set(oldTree.map((entry) => entry.path))
  const left = leftovers(newTree).filter((p) => !oldPaths.has(p))
  if (left.length) problems.push(`staging or backup files left behind: ${left.join(', ')}`)
  problems.push(...(action.check?.({ pre, oldTree, newTree, outcome }) ?? []))
  return problems
}

type Mismatch = {
  seed: number
  round: number
  action: number
  label: string
  kinds: string[]
  hostAnswers: string[]
  old: Outcome
  new: Outcome
  tree: string[]
  invariants: string[]
  lost: boolean
  killDelayMs?: number
}

const showAnswer = (a: { method: string; outcome: string; note?: string }): string =>
  a.note ? `${a.method}=${a.outcome} (${a.note})` : `${a.method}=${a.outcome}`

const countBy = (items: string[]): Record<string, number> => {
  const counts: Record<string, number> = {}
  for (const item of items) counts[item] = (counts[item] ?? 0) + 1
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)))
}

export async function run<S, L extends Layout>(
  suite: Suite<S, L>,
  argv: string[],
  referenceBundle?: string
): Promise<number> {
  const options = parse(argv)
  const out = path.resolve(options.out)
  await fs.mkdir(out, { recursive: true })
  const roundsDir = path.join(out, 'rounds')
  await removeTree(roundsDir).catch(() => undefined)
  await fs.mkdir(roundsDir, { recursive: true })

  suite.start?.()
  const program = programOptions(options, referenceBundle)
  const client = new FrameClient(program)
  const loseRng = new Rng((options.seed * 7919 + 17) >>> 0)
  client.loseAnswers = () => options.loseAnswers > 0 && loseRng.chance(options.loseAnswers)

  if (options.timing) {
    if (!suite.timing) throw new Error(`the suite ${suite.name} has no --timing measurement`)
    return timing(suite, options.timing, client, out)
  }

  // The program has to start and greet once before any round counts; that process knew no
  // tree, so it is ended and every round starts its own.
  try {
    await client.call('ping', {})
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'RustHostMethodError') {
      await console.error(`could not start the program: ${String(error)} ${client.lastStderr()}`)
      return 2
    }
  }
  await client.finish()
  client.answers.length = 0
  client.endCodes.length = 0

  const mismatches: Mismatch[] = []
  const kept: string[] = []
  const byKind = new Map<string, number>()
  let compared = 0
  let kills = 0
  let lostAnswers = 0
  let reordered = 0
  const lostMethods = new Set<string>()
  const started = Date.now()
  const first = options.only ?? 0
  const last = options.only ?? options.count - 1

  for (let round = first; round <= last; round++) {
    const seed = (options.seed * 1_000_003 + round) >>> 0
    const rng = new Rng(seed)
    const killRng = new Rng((seed ^ 0x5bd1e995) >>> 0)
    const layout = suite.generate(rng)
    const actions = suite.actions(rng, layout, rng.range(5, 30))
    const roundDir = path.join(roundsDir, String(round))
    const oldRoot = path.join(roundDir, 'old')
    const newRoot = path.join(roundDir, 'new')
    await materialize(layout, oldRoot)
    await materialize(layout, newRoot)
    const sides = suite.sides({ old: oldRoot, new: newRoot }, client.client(newRoot))
    const apiOld = sides.old
    const apiNew = sides.next
    silence()
    let roundMismatch: Mismatch | undefined
    try {
      const initial = diffTrees(await snapshot(oldRoot), await snapshot(newRoot), 10)
      if (initial.length) {
        roundMismatch = {
          seed,
          round,
          action: -1,
          label: 'the two materialized trees differ before any action',
          kinds: ['initial-tree'],
          hostAnswers: [],
          old: { ok: true, value: '' },
          new: { ok: true, value: '' },
          tree: initial,
          invariants: [],
          lost: false
        }
      }
      for (let index = 0; index < actions.length && !roundMismatch; index++) {
        const action = actions[index]
        const pre = await snapshot(newRoot)
        const kill = options.kill && action.write && killRng.chance(options.killRate)
        const killDelayMs = kill ? killRng.pick([0, 0, 1, 2, 3, 5, 8, 15, 30]) : undefined
        // Every answer of the round may be lost on purpose, or this one is killed: a suite's engine
        // counting consecutive losses would otherwise stop asking the host after a few actions.
        const interrupted = options.loseAnswers > 0 || kill
        if (interrupted) {
          suite.beforeInterrupted?.()
          client.killAfterSend = killDelayMs
        }
        const oldOutcome = await settle(oldRoot, () => action.run(apiOld))
        const answersBefore = client.answers.length
        const newOutcome = await settle(newRoot, () => action.run(apiNew))
        const answers = client.answers.slice(answersBefore)
        // `unsupported` is the protocol's own way of handing a whole folder's migration to the old
        // implementation, so it is a legitimate answer for any action, not a fallback to report.
        const fallback = answers.filter((a) =>
          /^(error:(bad-request|too-large)|unavailable:not-started)$/.test(a.outcome)
        )
        if (kill) kills += 1
        if (interrupted && answers.some((a) => /^(lost|lost-answer)/.test(a.outcome))) {
          lostAnswers += 1
        }
        for (const a of answers) {
          if (a.outcome.startsWith('lost-answer')) lostMethods.add(a.method)
        }
        const oldTree = await snapshot(oldRoot)
        const newTree = await snapshot(newRoot)
        compared += 1
        if (options.trace) {
          restore()
          console.log(
            `--- round ${round} action ${index} ${action.label}${kill ? ` (kill after ${killDelayMs} ms)` : ''} [frames sent so far: ${client.sentFrames.length}]`
          )
          const lines = diffTrees(oldTree, newTree, 50)
          for (const line of lines.length ? lines : ['trees agree']) console.log(`    ${line}`)
          console.log(`    old: ${JSON.stringify(oldOutcome).slice(0, 400)}`)
          console.log(`    new: ${JSON.stringify(newOutcome).slice(0, 400)}`)
          console.log(`    host: ${answers.map(showAnswer).join(', ') || 'not called'}`)
          if (process.env.MAGICPOT_DIFFERENTIAL_DUMP_TREES) {
            for (const entry of newTree)
              console.log(
                `      ${entry.type.padEnd(5)} ${entry.path}${entry.bytes !== undefined ? ` (${entry.bytes.length})` : ''}`
              )
          }
          silence()
        }
        const kinds: string[] = []
        if (oldOutcome.ok !== newOutcome.ok) kinds.push('outcome')
        else if (oldOutcome.ok && newOutcome.ok && oldOutcome.value !== newOutcome.value) {
          if (interrupted && sameSet(oldOutcome.value, newOutcome.value)) reordered += 1
          else kinds.push('value')
        } else if (
          !oldOutcome.ok &&
          !newOutcome.ok &&
          canonical(oldOutcome.error) !== canonical(newOutcome.error)
        )
          kinds.push('error')
        const tree = diffTrees(oldTree, newTree)
        if (tree.length) kinds.push('tree')
        if (fallback.length && !action.allowFallback) kinds.push('fallback')
        const invariants =
          interrupted && action.write
            ? invariantProblems(action, pre, oldTree, newTree, newOutcome)
            : []
        if (invariants.length) kinds.push('invariant')
        for (const kind of kinds) byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
        if (kinds.length) {
          roundMismatch = {
            seed,
            round,
            action: index,
            label: action.label,
            kinds,
            hostAnswers: answers.map(showAnswer),
            old: oldOutcome,
            new: newOutcome,
            tree,
            invariants,
            lost: newOutcome.ok ? false : newOutcome.error.name === 'RustHostLostError',
            killDelayMs
          }
          break
        }
      }
    } finally {
      restore()
      await client.finish()
    }
    if (roundMismatch) {
      mismatches.push(roundMismatch)
      if (kept.length < options.keep) {
        kept.push(roundDir)
        await fs.writeFile(
          path.join(roundDir, 'actions.json'),
          JSON.stringify(
            actions.map((a) => a.label),
            null,
            2
          )
        )
      } else {
        await removeTree(roundDir)
      }
      await fs.writeFile(
        path.join(out, 'mismatches.jsonl'),
        mismatches.map((m) => JSON.stringify(m)).join('\n') + '\n'
      )
      console.error(
        `round ${round} (seed ${seed}) action ${roundMismatch.action} ${roundMismatch.label}: ${roundMismatch.kinds.join(', ')}`
      )
    } else {
      await removeTree(roundDir)
    }
  }

  if (compared > 0 && client.answers.length === 0) {
    // Both sides ran the old implementation: nothing was compared. The engine runs the host only
    // on Windows, so this is what a suite's `start` forgot, or a program that was never reached.
    await console.error('the new side never asked the host: nothing was compared')
    return 2
  }

  const rolling = createHash('sha256')
  for (const frame of client.sentFrames) rolling.update(frame)
  const summary = {
    suite: suite.name,
    program: options.program,
    programArgs: options.programArgs,
    fault: options.fault ?? null,
    seed: options.seed,
    only: options.only ?? null,
    rounds: last - first + 1,
    comparedActions: compared,
    hostAnswers: client.answers.length
      ? countBy(client.answers.map((a) => `${a.method}=${a.outcome}`))
      : {},
    mismatches: mismatches.length,
    mismatchesByKind: Object.fromEntries(byKind),
    loseAnswers: options.loseAnswers
      ? { rate: options.loseAnswers, methods: [...lostMethods].sort() }
      : null,
    killMode:
      options.kill || options.loseAnswers
        ? { kills, lostAnswers, listingsReordered: reordered }
        : null,
    programEnds: client.endCodes,
    requestFrames: client.sentFrames.length,
    requestFramesSha256: rolling.digest('hex'),
    keptRounds: kept.map((dir) => path.relative(out, dir)),
    durationMs: Date.now() - started,
    exitCode: mismatches.length ? 1 : 0
  }
  await fs.writeFile(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(JSON.stringify(summary))
  return mismatches.length ? 1 : 0
}

/** `--timing N`: the suite's measurement, old implementation against the new one. */
async function timing<S, L extends Layout>(
  suite: Suite<S, L>,
  n: number,
  client: FrameClient,
  out: string
): Promise<number> {
  const root = path.join(out, 'timing')
  await removeTree(root)
  silence()
  try {
    const result = await suite.timing!(root, client.client(root), n)
    restore()
    console.log(JSON.stringify(result))
    await fs.writeFile(path.join(out, 'timing.json'), JSON.stringify(result, null, 2))
    await removeTree(root)
    return 0
  } finally {
    restore()
    await client.finish()
  }
}
