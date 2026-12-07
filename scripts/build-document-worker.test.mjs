import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildDocumentWorker, documentWorkerBuildStatePath } from './build-document-worker.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const documentsDir = 'packages/app/src/main/agentLocalFiles/documents'
const outputs = [
  'out/document-worker/index.cjs',
  'out/document-worker/THIRD-PARTY-NOTICES.txt',
  'out/document-worker/manifest.json'
]

// A throwaway workspace with the real worker sources and the real node_modules (junction), so
// the repository's out/ folder is never written.
function createWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-document-worker-'))
  fs.cpSync(path.join(repoRoot, documentsDir), path.join(root, documentsDir), {
    recursive: true,
    filter: (source) => !source.includes('__fixtures__')
  })
  fs.cpSync(path.join(repoRoot, 'scripts/licenses'), path.join(root, 'scripts/licenses'), {
    recursive: true
  })
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(root, 'package.json'))
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(root, 'node_modules'), 'junction')
  return root
}

async function quietly(run) {
  const lines = []
  const { log, warn } = console
  console.log = (...args) => lines.push(args.join(' '))
  console.warn = () => {}
  try {
    await run()
  } finally {
    console.log = log
    console.warn = warn
  }
  return lines.some((line) => line.includes('skipped the rebuild'))
}

const read = (root) => outputs.map((file) => fs.readFileSync(path.join(root, file)))

test('--if-changed skips only when a rebuild would write the same files', async () => {
  const root = createWorkspace()
  try {
    const build = (ifChanged) => quietly(() => buildDocumentWorker({ repoRoot: root, ifChanged }))

    assert.equal(await build(true), false, 'no build state yet')
    const first = read(root)
    const manifest = JSON.parse(first[2].toString('utf8'))
    assert.deepEqual(Object.keys(manifest), [
      'protocol',
      'pdfjsVersion',
      'saxesVersion',
      'bundledVersions',
      'files',
      'sourceFiles'
    ])
    const state = fs.readFileSync(path.join(root, documentWorkerBuildStatePath), 'utf8')
    assert.ok(!state.includes(root.replaceAll('\\', '/')) && !state.includes(root))
    assert.ok(
      JSON.parse(state).inputs.some(({ path: input }) => input.endsWith('pdfTextExtractor.ts'))
    )
    assert.ok(
      JSON.parse(state).inputs.some(({ path: input }) => input.startsWith('node_modules/zod/'))
    )

    const started = performance.now()
    assert.equal(await build(true), true)
    const skipMs = performance.now() - started
    assert.deepEqual(read(root), first)
    console.log(`document worker up-to-date check: ${skipMs.toFixed(0)} ms in-process`)

    // A plain build (packaging, build:*) always rebuilds, with identical output.
    assert.equal(await build(false), false)
    assert.deepEqual(read(root), first)
    assert.equal(await build(true), true)

    // A worker-only source edit rebuilds.
    const extractor = path.join(root, documentsDir, 'pdfTextExtractor.ts')
    const original = fs.readFileSync(extractor, 'utf8')
    fs.writeFileSync(extractor, `${original}\nexport const __probe = 1\n`)
    assert.equal(await build(true), false)
    fs.writeFileSync(extractor, original)
    assert.equal(await build(true), false)
    assert.deepEqual(read(root), first)
    assert.equal(await build(true), true)

    // A main-only file in the folder changes the manifest's sourceFiles, so it rebuilds too.
    const supervisor = path.join(root, documentsDir, 'documentProcessSupervisor.ts')
    fs.appendFileSync(supervisor, '\n')
    assert.equal(await build(true), false)
    assert.equal(await build(true), true)

    // Damaged or missing outputs rebuild.
    fs.appendFileSync(path.join(root, outputs[0]), '\n')
    assert.equal(await build(true), false)
    fs.rmSync(path.join(root, outputs[1]))
    assert.equal(await build(true), false)
    fs.rmSync(path.join(root, documentWorkerBuildStatePath))
    assert.equal(await build(true), false)
    assert.equal(await build(true), true)
  } finally {
    // Remove the junction itself first; the shared node_modules is never touched.
    fs.unlinkSync(path.join(root, 'node_modules'))
    fs.rmSync(root, { recursive: true, force: true })
  }
})
