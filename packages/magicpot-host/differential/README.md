# Differential fuzzer

Compares an old implementation with a new one that does its disk work through the resident host
behind the frame protocol of `packages/magicpot-host` (4 bytes little endian length, then UTF-8
JSON; hello first). The harness (`main.ts`) is the same for every service; what is specific to a
service is one file, its _suite_ (see "Adding a suite"). The suite at `stores/` is the three stores
(`TargetSchemeStore`, `CustomSkillStore`, `QAppStore`) against the old TypeScript classes
(`TargetSchemeFSCli`, `CustomSkillFSCli`, `QAppFSCli`).

Every round makes a random tree twice, applies 5–30 random actions on each copy — the old
implementation on one, the new one on the other — and compares after every action the answer or
the error (`name`, `code`, `syscall`, `message`) and the whole tree (every name, type and byte). A
difference ends the round; its two trees are kept.

## Run

```
node packages/magicpot-host/differential/run.mjs [--suite <suite.ts>] --program <exe|reference>
    --count <N> --seed <S> --out <dir> [--program-arg <arg>]... [--only <round>]
    [--kill [--kill-rate <p>]] [--lose-answers [<p>]] [--keep <N>] [--fault <name>] [--timing <N>] [--trace]
```

- `--suite`: the suite file (default `stores/suite.ts`). It is read before anything is bundled.
- `--program`: the executable under test (`packages/runtime-assets/resources/bin/magicpot-host/
magicpot-host.exe`), or `reference`: the suite's own reference — the old implementation behind
  the same protocol — started with `node`. The reference must give zero mismatches; that proves
  the fuzzer and the new implementation's plumbing before the real program exists.
- `--count`/`--seed`: the same seed and count always produce the same trees and actions; the
  SHA-256 over all request frames (in `summary.json`) proves it. `--only <round>` replays one
  round with the same seed.
- `--out`: `summary.json`, `mismatches.jsonl`, `rounds/<n>/{old,new,actions.json}` of the kept
  rounds (`--keep`, default 5).
- `--kill`: for writes, the program is killed at a random moment (0–30 ms after the request was
  sent, with probability `--kill-rate`, default 0.5).
- `--lose-answers [<p>]` (default 0.5): an answer is thrown away with probability p once it has
  arrived (the process is killed right after) and reported as lost, so the recovery after every
  method runs, the later requests of an action included. `summary.json` lists the methods that
  were hit. A listing read again after a lost answer comes in the disk's order, which a migration
  done by the host may have changed: the same items in another order are not a difference, they are
  counted as `listingsReordered`.

  After an interrupted write (`--kill` or `--lose-answers`) three more things are checked: the
  outcome is the truth (a success leaves exactly the tree the old implementation leaves; a
  failure loses nothing the old one keeps, and no file holds content that is neither the old nor
  the intended new one), and no `.tmp`/`.bak` of a transaction stays behind that the old
  implementation would not have left too. A suite may add checks of its own to an action.

- `--fault <name>` (with `--program reference`): a deliberate defect the fuzzer must report, to
  prove it notices: `no-delete` (deletions do nothing), `reverse-order` (listing parts reversed),
  `short-byte` (every text loses its last byte), `wrong-code` (io errors say `EPERM`), `drop-part`
  (the first quick app part of a listing is dropped).
- `--timing <N>`: what the suite times (the stores: `listQAppKeys()` over N quick apps, 15 runs
  each after a warm-up; median, mean, min in `timing.json`).
- `--trace`: prints every action with both outcomes, the host's answers and the tree difference.

Exit codes: **0** everything matched; **1** at least one mismatch (or a `--fault` went unnoticed);
**2** the run could not proceed (bad arguments, the program does not start or greet — the reason
is on stderr).

## What counts as a mismatch

- `outcome` (one side fails, the other does not), `value`, `error`: after an action.
- `tree`: names, types or bytes differ. The suffix of a transaction file names the process and
  the time, so `.magicpot-<pid>-<ms>-<n>` compares as `.magicpot-*` (how many are left is seen).
- `fallback`: the host answered `bad-request` or `too-large` for a key a user could have, so the
  old implementation did the work instead of the host. For a hostile key (`../x`, `a\b`, …) the
  refusal is by design (the action says `allowFallback`) and not counted. `unsupported` is the
  protocol's own way of handing a whole folder's migration to the old implementation and is
  never counted; the summary lists every answer by kind anyway.
- `invariant` (after an interrupted write): one of the rules above.
- `initial-tree`: the two materialized copies differ before any action (a tool error).

## Files

- `main.ts`: the harness — arguments, rounds, comparison, the checks after an interrupted write,
  outputs. `suite.ts`: what a suite is (types) and how a layout is written to disk.
- `client.ts`: the frame client of the tool (one process per round, restarted after a loss, every
  answer recorded, `killAfterSend`, `loseAnswers`). `program.ts`: a reference as a program — the
  frame loop around any handler, with the faults.
- `tree.ts`: snapshot, diff, leftovers. `rng.ts`: mulberry32.
- `bundle.mjs` / `run.mjs`: esbuild bundling into `.cache/` (ignored by git). The stores'
  `./rustHost` import is replaced by a shim that returns `globalThis.__differentialRustHostClient`,
  and the application's config and build-environment modules by stubs (the tool passes both
  explicitly; the real ones need Electron).
- `tsconfig.json`: type-checks this folder with the application's settings
  (`tsc -p packages/magicpot-host/differential/tsconfig.json`).

## Adding a suite

One file exporting a `Suite` (see `suite.ts`): `generate` the random tree of a round as plain
data, `actions` its random actions, `sides` the two implementations for a round's two roots (the
new one reaches the program through the client the harness hands in). Optional: `start`,
`beforeInterrupted`, `timing`, and `reference` — the old implementation behind the protocol, which
is what `--program reference` runs. `stores/suite.ts` is the example; `stores/generate.ts`,
`stores/actions.ts` and `stores/referenceHost.ts` are its parts.

`../../app/src/main/rustHost/stores.contract.test.ts` is the same idea as a vitest file with fixed
scenarios on real temporary folders, against the stores suite's reference and, when built, the
program.
