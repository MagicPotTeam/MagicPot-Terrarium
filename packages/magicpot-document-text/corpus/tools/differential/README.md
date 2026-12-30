# Differential fuzzer

Mutates the corpus into large numbers of inputs and compares the old TypeScript document text
extractor with a tested program byte for byte. The old side runs in the fuzzer process
(`runDocumentWorker` with a fake port, as the corpus builder does); the tested side is one
subprocess per input speaking the line protocol of the package: request frame + `\n` on stdin,
answer frame + `\n` on stdout, then `ACK\n` on stdin, exit 0. A broken request ends the program
with exit code 2 and nothing on stdout.

## Run

```
node packages/magicpot-document-text/corpus/tools/differential/run.mjs \
  --program <program> [--program-arg <arg>]... --count <N> --seed <int> --out <dir> \
  [--jobs 4] [--only docx|xlsx|pptx] [--keep-over-limit-rate 0.05] [--program-stderr <file>] \
  [--max-queued <jobs*4>] [--max-stored-mismatches 200] [--max-skipped 0] [--timeout-ms 8000]
```

- `--program` the executable under test (the Rust `magicpot-document-text` takes no arguments;
  `--program-arg` is for the stand-ins, e.g. `--program node --program-arg <script>.mjs`).
- `--count`/`--seed`: the same seed and count always produce the same sequence of inputs; the
  rolling SHA-256 over all request frames (in `summary.json`) proves it.
- `--out`: mismatch files, `mismatches.jsonl`, `skipped.jsonl`, `summary.json`, `skipped/`,
  `anomalies/`.
- `--jobs`: tested programs running at once (default 4). Each input gets 8 s in total.
- `--only`: restrict seeds and formats to one format.
- `--program-stderr`: file that collects the tested program's stderr (discarded by default).
- `--max-queued`: how many inputs are made, and answered by the old side, before the tested
  program gets them (default `jobs × 4`). The two take turns: the old side answers in the fuzzer
  process and holds its event loop meanwhile (for seconds with some inputs, longer on a busy
  machine), and a tested program running at that time would get its request or its receipt
  late and be counted as a hang or a broken tail it did not cause.
- `--max-stored-mismatches`: how many mismatches get their frames stored (default 200); the rest
  is counted and listed in `mismatches.jsonl` with an empty `files` list.
- `--max-skipped`: how many skipped inputs (see below) are tolerated (default 0).

Exit codes: **0** everything matched and the run was clean; **1** at least one mismatch (hangs
included); **2** the run could not proceed (bad arguments, the program does not start, a tool
error — the reason is on stderr); **3** no mismatch but not clean: more skipped
inputs than `--max-skipped`, or anomalies of the old side (reason on stderr).

Bundles of `fuzz.ts` and `helper.ts` are built with esbuild into `.cache/` (ignored by git) on
first use and whenever a source changed.

## What comes out

Per stored mismatch, named by the frame's jobId: `<jobId>.request.frame`,
`<jobId>.old.response.frame` (or `.old.exit-2`, an empty marker) and `<jobId>.new.response.frame`
(or `.new.exit-<code>` / `.new.timeout`), plus one line in `mismatches.jsonl`: `index`, `id`,
`category`, `format`, `techniques`, `seed`, `tailBroken`, `detail`, `old`, `new`, `files`. No file
contents are logged.

`skipped.jsonl`: one line per skipped input with `index`, `reason`, `old`/`new` results and
`oldDurationMs`/`newDurationMs`, to tell a busy machine from a slow program.

`summary.json`: totals (generated / compared / matched / mismatched / skipped / over-limit),
mismatches by category, the old side's result distribution, the tested side's, per mutation
category and per technique the count and the old result distribution (`old` = every input the
mutation is part of, `solo` = inputs where it was the only mutation), anomalies, zlib errors seen
by the old side (`oldFallbackErrors`), duration, inputs per second, `exitCode`, `uncleanReasons`.

To reproduce a mismatch: rerun with the same `--seed` and `--count` (and `--only`); the `index` in
`mismatches.jsonl` is the input's position in that sequence. Or just feed a stored
`.request.frame` to the program directly (the file ends with the newline the protocol wants).

## Categories

| category  | meaning                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outcome` | one side `ok: true`, the other a failure                                                                                                                                                                            |
| `code`    | both failed with different `code`                                                                                                                                                                                   |
| `text`    | both `ok`, same segment count, different segment text                                                                                                                                                               |
| `other`   | same parsed text (or unparseable JSON) but different bytes, e.g. key order or locators                                                                                                                              |
| `exit`    | one side ended with exit code 2 without answering, the other answered                                                                                                                                               |
| `tail`    | the answer was right but the ending was not: exit code other than 0 after the ACK, or extra bytes on stdout after the answer; also bytes on stdout before an exit 2, or an exit code other than 2 without an answer |
| `hang`    | no answer within the input timeout (the process is killed)                                                                                                                                                          |

Answers with code `TIMEOUT` or `CANCELLED` on either side depend on machine speed: they are
neither a match nor a mismatch, are counted as skipped, listed in `skipped.jsonl`, and the request
frame is stored under `skipped/`. Unless `--max-skipped` allows them, they make the run exit 3.

## Mutations

Each input takes one to three mutations from three layers, applied in this order:

- **ZIP container** (about 25% of inputs): bit flips, truncation, garbage before/after, every
  header field of local headers, the central directory and the EOCD (sizes, CRC, method, flags,
  name lengths, offsets, counts, disks, comments), duplicated, shuffled and case-colliding
  entries, path tricks (`..`, `\`, absolute, NFD, control characters), long names, ZIP64 markers,
  data descriptors, extra fields (unknown, Unicode path, bad length), dropped entries, entries
  merged from another corpus sample, comments, recompression.
- **Corrupt deflate streams** (`zip-deflate-*`, at least 5% of inputs, applied first to an intact
  container and only to a part the old implementation really inflates): bit flips in the
  compressed data (mostly in the first 48 bytes), truncation with the compressed size following
  or stale (then zero-padded so the container stays consistent), 1–8 bytes after the end of the
  stream within the compressed size, declared sizes of real −2 … +1, 0 or half, and hand-built raw
  DEFLATE streams that are wrong in exactly one place (stored LEN/NLEN, block type 3, invalid
  fixed codes 286/287/30/31, distance before the output, HLIT/HDIST too large, incomplete or
  over-full code tables, missing end-of-block, repeat code first, no final block, output beyond
  the declared size followed by a broken block, two fixed byte strings), optionally followed by a
  valid block. See `deflate.ts`.
- **XML part** (about 70%): the package is unpacked, one part is changed as text and repacked
  with correct CRC and sizes, STORED or DEFLATE. Elements are deleted, duplicated, swapped,
  renamed; namespaces, attribute names and values (`r:id`, `t`, `s`, `r`, `xml:space`, `Target`,
  `TargetMode`, `Type`, `ContentType`, `PartName`, ...) are changed; comments, CDATA, processing
  instructions, DOCTYPE, entities and character references (`&#13;`, `&#0;`, surrogates, out of
  range), BOMs and raw invalid UTF-8 are inserted; text gets CJK, emoji, combining marks,
  control characters, U+007F, U+2028/2029; nesting depth and element counts sit around the old
  limits (64 deep, 100000 elements); text lengths sit around the 48 KiB budget and the 1024
  segment limit; number spellings, cell references, shared-string indexes, relationship and
  content-type tables are varied; parts are re-encoded (UTF-16, Latin-1, BOM).
- **Frame** (at most 5%): jobId, format, protocol, key order, whitespace, base64 padding and
  characters, added/removed/duplicated fields, truncation, non-UTF-8 bytes, and rarely an 8 MiB +
  1 random payload (kept at `--keep-over-limit-rate`, the default 5%, like every input above the
  limits; the rest is resampled).

## Stand-ins

- `reference-helper.mjs`: the old implementation behind the line protocol. As `--program` it must
  give zero mismatches.
- `broken-helper.mjs --fault <name>`: the same with one deliberate defect, to show each category
  is caught: `text` (drops the last character of the first segment of successful answers), `code`
  (says `INVALID` for `UNSUPPORTED`), `order` (swaps the `truncated` and `warnings` keys of
  successful answers), `exit` (one frame in ten, by the frame's SHA-256, ends with exit code 2
  instead of answering), `tail` (exit code 3 after the ACK), `hang` (one frame in fifty never
  answers nor exits), `stdout` (writes 23 bytes without a newline before every exit 2), `cancel`
  (answers every accepted request with `CANCELLED`, which must end as exit code 3).

## Anomalies of the old side

The fuzzer runs the old side twice per input and records, under `anomalies/` and
`anomalies.jsonl`: non-identical answers for the same input, runs longer than 5 s, exit codes other
than 0 after the ACK, and errors that reach the old code's two generic `INVALID` fallbacks. zlib
data errors (`Z_*`, from corrupt deflate streams) are expected there and only counted in
`summary.json` (`oldFallbackErrors`); anything else is an anomaly. For that the bundle notes every
error at those two fallbacks through `globalThis.__differentialOldError` (see `bundle.mjs`); the
source files are not changed. Bundling fails when either fallback cannot be found in the old code
any more, so the hook cannot silently disappear.
