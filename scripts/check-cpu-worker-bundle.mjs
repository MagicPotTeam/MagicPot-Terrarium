import { readFileSync, statSync } from 'node:fs'
import { builtinModules } from 'node:module'
const file = process.argv[2] ?? 'out/cpu-worker/cpuWorker.js'
let text
try {
  text = readFileSync(file, 'utf8')
} catch {
  console.error('cannot read worker bundle:', file)
  process.exit(1)
}
const forbidden = []
const patterns = [
  [/require\s*\(\s*['"](\.[^'"]*)['"]\s*\)/g, 'relative require'],
  [/\bimport\s*(?:[^'";]*?\bfrom\s*)?['"](\.[^'"]*)['"]/g, 'relative import'],
  [/\bimport\s*\(\s*['"](\.[^'"]*)['"]\s*\)/g, 'relative dynamic import'],
  [/\brequire\s*\(\s*['"](electron)(?:\/[^'"]*)?['"]\s*\)/g, 'electron require'],
  [/\bfrom\s*['"]electron(?:\/[^'"]*)?['"]/g, 'electron import'],
  [/\bimport\s*\(\s*['"]electron(?:\/[^'"]*)?['"]\s*\)/g, 'electron dynamic import'],
  [/\brequire\s*\(\s*`/g, 'template literal require'],
  [/\brequire\s*\(\s*(?![`'"])/g, 'non-literal require'],
  [/\bmodule\.require\s*\(/g, 'module.require'],
  [/\bcreateRequire\s*\(/g, 'createRequire'],
  [/\bprocess\.dlopen\s*\(/g, 'process.dlopen'],
  [/\beval\s*\(/g, 'eval'],
  [/\bnew\s+Function\s*\(/g, 'new Function']
]
for (const [re, label] of patterns)
  for (const m of text.matchAll(re)) forbidden.push(`${label}: ${m[0]}`)
const reqs = [
  ...new Set([...text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]))
]
const nodeBuiltins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])
const nonBuiltin = reqs.filter((r) => !nodeBuiltins.has(r))
if (forbidden.length > 0 || nonBuiltin.length > 0) {
  for (const f of forbidden) console.error('FORBIDDEN', f)
  for (const r of nonBuiltin) console.error('NON-BUILTIN REQUIRE', r)
  process.exit(1)
}
console.log(
  'cpuWorker self-contained ok:',
  file,
  statSync(file).size,
  'bytes; requires:',
  reqs.join(', ')
)
