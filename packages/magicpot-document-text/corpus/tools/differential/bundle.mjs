// Bundles one TypeScript entry with esbuild into .cache/ (never committed) unless an up-to-date
// bundle is already there. The old implementation gets one in-memory tweak while bundling: its two
// generic error fallbacks report every error they swallow to globalThis.__differentialOldError, so
// the fuzzer can tell DocumentParserError (expected) from anything else. The files stay untouched.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const NOTE = `const noteOldError = (error: unknown) => { (globalThis as any).__differentialOldError?.(error); return error }\n`
// The two generic error fallbacks of the old implementation, as they are written in the source.
// When either one cannot be found any more (the old code changed), bundling fails loudly instead
// of silently dropping the hook.
const HOOKS = {
  'zipXmlReader.ts': {
    find: 'return error instanceof DocumentParserError ? error : parserFailure(fallback)',
    replace:
      'return error instanceof DocumentParserError ? error : parserFailure(((globalThis as any).__differentialOldError?.(error), fallback))'
  },
  'ooxmlTextExtractor.ts': {
    find: 'mapParserFailure(error))',
    replace: 'mapParserFailure(noteOldError(error)))',
    prelude: NOTE
  }
}

function hookInto(name, text) {
  const hook = HOOKS[name]
  const occurrences = text.split(hook.find).length - 1
  if (occurrences !== 1) {
    throw new Error(
      `bundle.mjs: cannot hook the error fallback of ${name}: ${occurrences} occurrences of ${JSON.stringify(hook.find)} (expected 1); the old implementation changed, update HOOKS in bundle.mjs`
    )
  }
  return (hook.prelude ?? '') + text.replace(hook.find, hook.replace)
}

function newestMtime(paths) {
  let newest = 0
  for (const item of paths) {
    const stat = fs.statSync(item, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(item))
        newest = Math.max(newest, newestMtime([path.join(item, name)]))
    } else newest = Math.max(newest, stat.mtimeMs)
  }
  return newest
}

export async function ensureBundle({ entry, outfile, watch }) {
  const sources = [entry, ...watch]
  const bundleTime = fs.statSync(outfile, { throwIfNoEntry: false })?.mtimeMs ?? 0
  if (bundleTime > newestMtime(sources)) return outfile
  fs.mkdirSync(path.dirname(outfile), { recursive: true })
  const { build } = await import('esbuild')
  const result = await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['zod', 'saxes', 'pdfjs-dist'],
    logLevel: 'error',
    write: false,
    plugins: [
      {
        name: 'note-old-errors',
        setup(bundler) {
          bundler.onLoad(
            { filter: /documents[/\\](ooxmlTextExtractor|zipXmlReader)\.ts$/ },
            async ({ path: file }) => {
              const text = await fs.promises.readFile(file, 'utf8')
              return { contents: hookInto(path.basename(file), text), loader: 'ts' }
            }
          )
        }
      }
    ]
  })
  // Several helpers may start at once and each finds the bundle stale: write a private copy and
  // swap it in atomically, so nobody imports a half-written file.
  const temp = `${outfile}.${process.pid}.tmp`
  fs.writeFileSync(temp, result.outputFiles[0].contents)
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temp, outfile)
      return outfile
    } catch (error) {
      if (attempt >= 40) throw error
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
}

export function here(file) {
  return path.dirname(fileURLToPath(file))
}

export async function importFresh(outfile) {
  return import(`${pathToFileURL(outfile).href}?${Date.now()}`)
}
