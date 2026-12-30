// Reference stand-in: the old implementation behind the line protocol. Used as --program it must
// produce zero mismatches. Bundles helper.ts into .cache/ on first use (or when a source changed).
//   node packages/magicpot-document-text/corpus/tools/differential/reference-helper.mjs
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
  entry: path.join(dir, 'helper.ts'),
  outfile: path.join(dir, '.cache', 'helper.bundle.mjs'),
  watch: [...sources, documents]
})
const bundle = await importFresh(outfile)
process.exitCode = await bundle.helperMain(process.argv.slice(2))
