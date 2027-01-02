// Bundles one entry of the differential tool with esbuild into .cache/ (ignored by git) whenever
// a source is newer than the bundle: a file (`entry`) or a short module written here (`stdin`),
// which is how run.mjs combines the harness with a suite. The application's config and
// build-environment modules are replaced by empty stubs: the tool passes both explicitly, and the
// real ones need Electron. The bridge's client module is replaced by the tool's shim so the stores
// talk to the program under test instead of the application's own client.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const shared = path.resolve(here, '../../app/src/shared')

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

/** The stubs and the shim, as esbuild plugins. */
export function plugins({ clientShim }) {
  const stub = {
    name: 'stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /[/\\]config[/\\](config|buildEnv)$/ }, (args) => {
        if (
          !args.path.startsWith('.') ||
          !args.importer.replace(/\\/g, '/').includes('/app/src/main/')
        ) {
          return null
        }
        return { path: `\0stub-${path.basename(args.path)}`, namespace: 'stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
        contents: args.path.endsWith('config')
          ? 'export function getConfig() { throw new Error("getConfig is not available in the differential tool") }\nexport function saveConfig() { throw new Error("saveConfig is not available") }\n'
          : 'export function getBuildEnv() { throw new Error("getBuildEnv is not available in the differential tool") }\n',
        loader: 'js'
      }))
      bundler.onResolve({ filter: /rustHost$/ }, (args) => {
        if (!/[/\\]rustHost[/\\]engine\.ts$/.test(args.importer)) return null
        return { path: '\0client-shim', namespace: 'shim' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
        contents: clientShim,
        loader: 'js'
      }))
    }
  }
  return [stub]
}

export async function ensureBundle({ entry, stdin, outfile, watch = [], clientShim }) {
  const sources = [...(entry ? [entry] : []), ...watch, ...clientShimSourceFiles()]
  const bundleTime = fs.statSync(outfile, { throwIfNoEntry: false })?.mtimeMs ?? 0
  if (bundleTime > newestMtime(sources)) return outfile
  fs.mkdirSync(path.dirname(outfile), { recursive: true })
  const { build } = await import('esbuild')
  const result = await build({
    ...(entry ? { entryPoints: [entry] } : { stdin }),
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    alias: { '@shared': shared },
    external: ['electron'],
    logLevel: 'error',
    write: false,
    plugins: plugins({ clientShim }),
    define: { 'import.meta.env.PACKAGE_VERSION': '"0.0.0"' }
  })
  const temp = `${outfile}.${process.pid}.tmp`
  fs.writeFileSync(temp, result.outputFiles[0].contents)
  fs.renameSync(temp, outfile)
  return outfile
}

function clientShimSourceFiles() {
  return [path.join(here, 'client.ts')]
}

export function hereDir() {
  return here
}

export async function importFresh(outfile) {
  return import(`${pathToFileURL(outfile).href}?${Date.now()}`)
}
