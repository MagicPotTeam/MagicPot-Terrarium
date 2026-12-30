// Broken stand-in: the reference helper with exactly one deliberate fault (--fault <name>), used
// to show the fuzzer catches each class of defect. Bundles helper.ts into .cache/ like the
// reference helper. See README.md for the faults.
//   node packages/magicpot-document-text/corpus/tools/differential/broken-helper.mjs --fault text
import fs from 'node:fs'
import path from 'node:path'
import { ensureBundle, here, importFresh } from './bundle.mjs'

const dir = here(import.meta.url)
if (!process.argv.slice(2).includes('--fault')) {
  process.stderr.write(
    'broken-helper.mjs needs --fault <text|code|order|exit|tail|hang|stdout|cancel>\n'
  )
  process.exit(64)
}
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
