// Rebuilds the whole corpus: capture -> generate -> build.
//   node tools/build-corpus.mjs            all three steps
//   node tools/build-corpus.mjs --build    only the last step (needs .work/records.json and .work/generated/)
// The Python interpreter is taken from MAGICPOT_CORPUS_PYTHON (default: python); it needs
// python-docx, openpyxl, python-pptx and msoffcrypto-tool.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const tools = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(tools, '../../../..')
const work = path.join(tools, '.work')
const steps = process.argv.includes('--build') ? ['build'] : ['capture', 'generate', 'build']

for (const step of steps) {
  const started = Date.now()
  if (step === 'capture')
    execFileSync(process.execPath, [path.join(tools, 'capture.mjs')], {
      cwd: root,
      stdio: 'inherit'
    })
  if (step === 'generate') {
    fs.rmSync(path.join(work, 'generated'), { recursive: true, force: true })
    execFileSync(
      process.env.MAGICPOT_CORPUS_PYTHON ?? 'python',
      [path.join(tools, 'generate/generate_files.py'), path.join(work, 'generated')],
      { cwd: root, stdio: 'inherit' }
    )
  }
  if (step === 'build') {
    fs.mkdirSync(work, { recursive: true })
    const outfile = path.join(work, 'build-corpus.bundle.mjs')
    await build({
      entryPoints: [path.join(tools, 'build-corpus.ts')],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      external: ['zod', 'saxes', 'pdfjs-dist'],
      logLevel: 'error'
    })
    await import(`${pathToFileURL(outfile).href}?${Date.now()}`)
  }
  process.stdout.write(`[${step}] ${((Date.now() - started) / 1000).toFixed(1)} s\n`)
}
