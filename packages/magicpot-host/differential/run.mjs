// Entry of the differential fuzzer. Bundles the harness (main.ts) with the suite named by
// `--suite` (stores/suite.ts when none is named) and, for `--program reference`, the suite's
// reference as a program (program.ts), with esbuild into .cache/ (ignored by git), and runs it.
//   node packages/magicpot-host/differential/run.mjs [--suite <suite.ts>] --program <exe|reference> --count <N> --seed <S> --out <dir>
// Exit code 0: everything matched; 1: a difference; 2: the run could not proceed. See main.ts.
import fs from 'node:fs'
import path from 'node:path'
import { ensureBundle, hereDir, importFresh } from './bundle.mjs'

const dir = hereDir()

// The stores' client module is replaced by this shim, which hands out the client the suite set.
const CLIENT_SHIM = `
export function getRustHostClient() {
  const client = globalThis.__differentialRustHostClient
  if (!client) throw new Error('The differential tool has no Rust host client yet.')
  return client
}
export async function closeRustHost() {}
export function reopenRustHostForTest() {}
`

const watched = [
  dir,
  path.resolve(dir, '../../app/src/main/rustHost'),
  path.resolve(dir, '../../app/src/main/targetScheme'),
  path.resolve(dir, '../../app/src/main/customSkill'),
  path.resolve(dir, '../../app/src/main/qApp'),
  path.resolve(dir, '../../app/src/main/utils'),
  path.resolve(dir, '../../app/src/shared')
]

// `--suite` is read before anything is bundled: it decides what goes into the bundles.
const argv = process.argv.slice(2)
const suiteAt = argv.indexOf('--suite')
const suitePath = path.resolve(dir, suiteAt >= 0 ? argv[suiteAt + 1] : 'stores/suite.ts')
const suiteName = path.basename(suitePath).replace(/\.ts$/, '')

try {
  if (!fs.existsSync(suitePath)) throw new Error(`no suite at ${suitePath}`)
  const suiteImport = `./${path.relative(dir, suitePath).replace(/\\/g, '/')}`
  let referenceBundle
  const programAt = argv.indexOf('--program')
  if (programAt >= 0 && argv[programAt + 1] === 'reference') {
    referenceBundle = await ensureBundle({
      stdin: {
        contents: [
          "import { serve } from './program.ts'",
          `import suite from '${suiteImport}'`,
          "const reference = suite.reference?.({ file: process.env.MAGICPOT_REFERENCE_FILE ?? '', data: process.env.MAGICPOT_REFERENCE_DATA ?? '' })",
          'if (!reference) throw new Error(`the suite ${suite.name} has no reference`)',
          'serve(reference.handler, reference.methods).catch((error) => {',
          '  process.stderr.write(`reference program failed: ${String(error?.stack ?? error)}\\n`)',
          '  process.exit(3)',
          '})',
          ''
        ].join('\n'),
        resolveDir: dir,
        loader: 'ts',
        sourcefile: `${suiteName}.reference.entry.ts`
      },
      outfile: path.join(dir, '.cache', `reference-${suiteName}.bundle.mjs`),
      watch: watched,
      clientShim: CLIENT_SHIM
    })
  }
  const outfile = await ensureBundle({
    stdin: {
      contents: [
        "import { run } from './main.ts'",
        `import suite from '${suiteImport}'`,
        `process.exitCode = await run(suite, process.argv.slice(2), ${JSON.stringify(referenceBundle ?? null) ?? 'null'})`,
        ''
      ].join('\n'),
      resolveDir: dir,
      loader: 'ts',
      sourcefile: `${suiteName}.harness.entry.ts`
    },
    outfile: path.join(dir, '.cache', `${suiteName}.bundle.mjs`),
    watch: watched,
    clientShim: CLIENT_SHIM
  })
  await importFresh(outfile)
} catch (error) {
  process.stderr.write(`differential run could not proceed: ${String(error?.stack ?? error)}\n`)
  process.exitCode = 2
}
