import { buildSync } from 'esbuild'
import { mkdirSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
// Never writes under out/main: electron-vite clears out/main on its first main build.
const outfile = resolve(root, 'out/cpu-worker/cpuWorker.js')
mkdirSync(resolve(root, 'out/cpu-worker'), { recursive: true })
const result = buildSync({
  entryPoints: [resolve(root, 'packages/app/src/main/api/agentThreadBrowserCpuWorker.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile,
  external: ['electron'],
  metafile: true
})
const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])
const bad = []
for (const [out, info] of Object.entries(result.metafile.outputs)) {
  for (const imp of info.imports) {
    if (!imp.external || !builtins.has(imp.path)) bad.push(`output ${out} import ${imp.path}`)
  }
}
for (const [inp, info] of Object.entries(result.metafile.inputs)) {
  for (const imp of info.imports) {
    if (imp.path.includes('electron')) bad.push(`input ${inp} imports electron (${imp.path})`)
    else if (imp.external && !builtins.has(imp.path)) bad.push(`input ${inp} external ${imp.path}`)
  }
}
if (bad.length > 0) {
  for (const b of bad) console.error('FORBIDDEN METAFILE IMPORT', b)
  process.exit(1)
}
const check = spawnSync(
  process.execPath,
  [resolve(root, 'scripts/check-cpu-worker-bundle.mjs'), outfile],
  {
    stdio: 'inherit'
  }
)
process.exit(check.status ?? 1)
