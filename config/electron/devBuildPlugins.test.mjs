import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { build } from 'vite'
import {
  devMainNoTreeshake,
  externalizePreloadDeps,
  isBundledZodAnnotationWarning,
  isElectronViteDevWatch,
  rendererCacheDir,
  skipChunkTranspile
} from './devBuildPlugins.mjs'

const devEnv = { NODE_ENV_ELECTRON_VITE: 'development' }
const prodEnv = { NODE_ENV_ELECTRON_VITE: 'production' }
const watchConfig = { build: { watch: { exclude: [], buildDelay: 300 } } }
// electron-vite build/preview null build.watch before vite.build sees the config.
const buildConfig = { build: { watch: null } }
const resolved = (build) => ({
  build: { minify: false, target: 'node22.19', watch: null, ...build },
  logger: { warn: () => {} }
})

test('dev-only plugins apply to electron-vite dev watch builds only', () => {
  assert.equal(isElectronViteDevWatch(watchConfig, devEnv), true)
  assert.equal(isElectronViteDevWatch(buildConfig, devEnv), false)
  assert.equal(isElectronViteDevWatch(watchConfig, prodEnv), false)
  assert.equal(isElectronViteDevWatch(watchConfig, {}), false)
  assert.equal(isElectronViteDevWatch(undefined, devEnv), false)

  const noTreeshake = devMainNoTreeshake({ env: devEnv })
  assert.equal(noTreeshake.apply(watchConfig, { command: 'build' }), true)
  assert.equal(noTreeshake.apply(buildConfig, { command: 'build' }), false)
  assert.equal(devMainNoTreeshake({ env: prodEnv }).apply(watchConfig, { command: 'build' }), false)
  assert.equal(
    devMainNoTreeshake({ env: { ...devEnv, MAGICPOT_DEV_TREESHAKE: '1' } }).apply(watchConfig, {
      command: 'build'
    }),
    false
  )
  assert.deepEqual(noTreeshake.config(), { build: { rollupOptions: { treeshake: false } } })
})

test('chunk transpile skip: dev watch for main and preload, production for main only', () => {
  const preloadDev = skipChunkTranspile({ env: devEnv })
  assert.equal(preloadDev.apply(watchConfig, { command: 'build' }), true)
  assert.equal(skipChunkTranspile({ env: prodEnv }).apply(buildConfig, { command: 'build' }), false)

  const mainProd = skipChunkTranspile({ production: true, env: prodEnv })
  assert.equal(mainProd.apply(buildConfig, { command: 'build' }), true)
  assert.equal(mainProd.apply(buildConfig, { command: 'serve' }), false)

  const optOut = { ...devEnv, MAGICPOT_MAIN_TRANSPILE: '1' }
  assert.equal(
    skipChunkTranspile({ production: true, env: optOut }).apply(watchConfig, { command: 'build' }),
    false
  )
  assert.equal(
    skipChunkTranspile({ production: true, env: optOut }).apply(buildConfig, { command: 'build' }),
    false
  )
})

test('chunk transpile skip sets the Vite flag only while minify is off and targets are node', () => {
  const plugin = skipChunkTranspile({ production: true, env: prodEnv })
  plugin.configResolved(resolved())
  const output = {}
  plugin.renderStart(output)
  assert.equal(output.__vite_skip_esbuild__, true)

  for (const build of [{ minify: 'esbuild' }, { target: ['node22.19', 'chrome140'] }]) {
    const warnings = []
    const guarded = skipChunkTranspile({ production: true, env: prodEnv })
    guarded.configResolved({ ...resolved(build), logger: { warn: (text) => warnings.push(text) } })
    const guardedOutput = {}
    guarded.renderStart(guardedOutput)
    assert.equal(guardedOutput.__vite_skip_esbuild__, undefined)
    assert.equal(warnings.length, 1)
  }
})

test('production builds fail on chunk syntax this Node cannot parse; dev watch does not check', () => {
  const bundle = {
    'index.js': { type: 'chunk', fileName: 'index.js', code: '"use strict";\nexports.a = 1;\n' },
    'decorated.js': {
      type: 'chunk',
      fileName: 'decorated.js',
      code: '"use strict";\n@dec class A {}\n'
    },
    'manifest.json': { type: 'asset', fileName: 'manifest.json', source: '{' }
  }
  const prod = skipChunkTranspile({ production: true, env: prodEnv })
  prod.configResolved(resolved())
  assert.throws(() => prod.generateBundle({ format: 'cjs' }, bundle), SyntaxError)
  prod.generateBundle({ format: 'cjs' }, { 'index.js': bundle['index.js'] })

  const dev = skipChunkTranspile({ env: devEnv })
  dev.configResolved(resolved({ watch: {} }))
  dev.generateBundle({ format: 'cjs' }, bundle)
})

test('the installed Vite still honours __vite_skip_esbuild__, and the skipped pass only re-prints', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magicpot-skip-esbuild-'))
  try {
    const entry = path.join(dir, 'entry.js')
    fs.writeFileSync(
      entry,
      "export const control = (value) => /\\p{Cc}/u.test(value) ? 'has-control' : 'plain'\n"
    )
    const run = async (plugins) => {
      const [result] = [
        await build({
          root: dir,
          configFile: false,
          logLevel: 'silent',
          plugins,
          build: {
            write: false,
            target: 'node22.19',
            minify: false,
            lib: { entry, formats: ['cjs'], fileName: () => 'index.cjs' }
          }
        })
      ].flat()
      return result.output[0].code
    }
    const transpiled = await run([])
    const skipped = await run([skipChunkTranspile({ production: true, env: prodEnv })])
    assert.match(transpiled, /new RegExp\(/)
    assert.match(skipped, /\/\\p\{Cc\}\/u/)
    assert.doesNotMatch(skipped, /new RegExp\(/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('preload keeps zod external in dev watch and bundles it in production builds', () => {
  const externals = (env, config) => {
    const copy = structuredClone(config)
    externalizePreloadDeps({ env }).config(copy, { command: 'build', mode: 'production' })
    return copy.build.rollupOptions.external
  }
  const dev = externals(devEnv, watchConfig)
  const prod = externals(prodEnv, buildConfig)
  assert.ok(dev.includes('zod'))
  assert.ok(!prod.includes('zod'))
  const devRest = dev.filter((item) => typeof item === 'string' && item !== 'zod')
  assert.deepEqual(
    prod.filter((item) => typeof item === 'string'),
    devRest
  )
  const prodPattern = prod.find((item) => item instanceof RegExp)
  assert.equal(prodPattern.test('zod/v4'), false)
  assert.equal(prod.length, dev.length - 1)
})

test('only zod annotation warnings from node_modules are dropped', () => {
  const id = 'C:\\repo\\node_modules\\zod\\v4\\core\\util.js'
  assert.equal(isBundledZodAnnotationWarning({ code: 'INVALID_ANNOTATION', id }), true)
  assert.equal(isBundledZodAnnotationWarning({ code: 'CIRCULAR_DEPENDENCY', id }), false)
  assert.equal(
    isBundledZodAnnotationWarning({ code: 'INVALID_ANNOTATION', id: 'C:/repo/src/a.ts' }),
    false
  )
  assert.equal(isBundledZodAnnotationWarning({ code: 'INVALID_ANNOTATION' }), false)
})

test('renderer cache is per project root and stays below node_modules', () => {
  const open = 'C:\\Users\\me\\repo\\open\\MagicPot-Terrarium'
  const privateDev = 'C:\\Users\\me\\repo\\.magicpot-trash\\magicpot-private-dev'
  const openDir = rendererCacheDir(open, 'win32')
  assert.notEqual(openDir, rendererCacheDir(privateDev, 'win32'))
  assert.equal(
    path.win32.basename(openDir),
    path.win32.basename(rendererCacheDir(open.replace('C:', 'c:'), 'win32'))
  )
  assert.match(openDir.replaceAll('\\', '/'), /\/node_modules\/\.vite\/renderer-[0-9a-f]{10}$/)
  assert.ok(openDir.startsWith(open))
})
