// Entry of the differential fuzzer. Bundles fuzz.ts into .cache/ (ignored by git) and runs it.
//   node packages/magicpot-document-text/corpus/tools/differential/run.mjs --program <program> \
//     [--program-arg <arg>]... --count <N> --seed <int> --out <dir> [--jobs 4] [--only docx|xlsx|pptx]
// Exit code 0: everything matched and the run was clean; 1: a mismatch or a hang; 2: the run could
// not proceed; 3: no mismatch, but skipped inputs or anomalies of the old side. See README.md.
import fs from 'node:fs'
import path from 'node:path'
import { ensureBundle, here, importFresh } from './bundle.mjs'

const dir = here(import.meta.url)
const sources = fs
  .readdirSync(dir)
  .filter((name) => name.endsWith('.ts'))
  .map((name) => path.join(dir, name))
const documents = path.resolve(dir, '../../../../../app/src/main/agentLocalFiles/documents')

const outfile = await ensureBundle({
  entry: path.join(dir, 'fuzz.ts'),
  outfile: path.join(dir, '.cache', 'fuzz.bundle.mjs'),
  watch: [...sources, documents]
})
const bundle = await importFresh(outfile)
process.exitCode = await bundle.main(process.argv.slice(2))
