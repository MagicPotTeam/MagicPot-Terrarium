import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createIsolatedImageConfigSource } from './isolatedImageDesktopBuild.mjs'
import { createIsolatedCppConfigSource } from './native/isolatedCppPreviewBuild.mjs'

const moduleUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`

for (const name of ['./isolatedImageDesktopBuild.mjs', './native/isolatedCppPreviewBuild.mjs']) {
  test(
    `executes ${name} when invoked with lowercase drive spelling`,
    { skip: process.platform !== 'win32' },
    () => {
      const script = fileURLToPath(new URL(name, import.meta.url)).replace(/^[A-Z]:/, (drive) =>
        drive.toLowerCase()
      )
      const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 10000 })
      assert.equal(result.status, 1)
      assert.match(result.stderr, /Pass .*run root/)
    }
  )
}

for (const builder of ['image', 'cpp']) {
  for (const configKind of ['object', 'function', 'async function']) {
    test(`${builder} resolves ${configKind} config before applying isolation`, async () => {
      const original = '{ main: {}, preload: {}, renderer: { plugins: ["original"] } }'
      const sourceConfig = moduleUrl(
        configKind !== 'object'
          ? `export default ${configKind === 'async function' ? 'async' : ''} (env) => {
            if (env.command !== 'build' || env.mode !== 'pure') throw Error('Wrong build environment');
            return ${original};
          }`
          : `export default ${original};`
      )
      const plugin = moduleUrl('export const createIsolatedCppPreviewPlugin = () => "preview";')
      const appRoot = path.resolve('fixture-app')
      const emptyEnvDir = path.join(appRoot, 'empty-env')
      const source =
        builder === 'image'
          ? createIsolatedImageConfigSource(sourceConfig, appRoot, emptyEnvDir)
          : createIsolatedCppConfigSource(
              (name) => (name.endsWith('.ts') ? sourceConfig : plugin),
              appRoot,
              emptyEnvDir
            )
      const { default: config } = await import(moduleUrl(source))
      for (const target of ['main', 'preload', 'renderer']) {
        assert.equal(config[target].envDir, emptyEnvDir)
        assert.equal(config[target].cacheDir, path.join(appRoot, 'cache') + '/' + target)
        assert.equal(config[target].define['import.meta.env.VITE_BUILD_MODE'], '"pure"')
        assert.equal(config[target].define['import.meta.env.VITE_PACKAGE_MODE'], '"pure"')
        assert.equal(
          config[target].define['import.meta.env.VITE_MAGICPOT_AUTO_START_COMFYUI'],
          '"false"'
        )
      }
      assert.deepEqual(
        config.renderer.plugins,
        builder === 'cpp' ? ['original', 'preview'] : ['original']
      )
    })
  }
}
