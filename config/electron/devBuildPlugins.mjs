import { createHash } from 'node:crypto'
import path from 'node:path'
import vm from 'node:vm'
import { externalizeDepsPlugin } from 'electron-vite'

// Build-speed plugins for the electron-vite main and preload builds. None of them changes what
// the app does.

/**
 * True only for the main/preload builds of `electron-vite dev -w`. electron-vite sets
 * NODE_ENV_ELECTRON_VITE before it loads this config, and its `build`/`preview` commands also
 * null `build.watch`, so production output never sees a dev-only plugin.
 *
 * @param {{ build?: { watch?: unknown } } | undefined} config Vite inline/user config
 * @param {NodeJS.ProcessEnv} [env]
 */
export const isElectronViteDevWatch = (config, env = process.env) =>
  Boolean(config && config.build && config.build.watch) &&
  env.NODE_ENV_ELECTRON_VITE === 'development'

/**
 * Skips Vite 7's `vite:esbuild-transpile` renderChunk pass (the private `__vite_skip_esbuild__`
 * output flag, also set by @vitejs/plugin-legacy). For electron-vite's node22 target with minify
 * off, that pass only re-prints each finished chunk: three `\p{...}/u` regex literals become
 * `new RegExp(...)`, which Electron 42 (Node 24) runs the same either way. esbuild's transform()
 * API sends chunks over 1 MB through temp files, which costs 4-50 s per 6 MB main chunk on
 * Windows. The per-module TypeScript transform still runs.
 *
 * Applies to `electron-vite dev` watch builds, and with `production: true` also to production
 * builds. Set MAGICPOT_MAIN_TRANSPILE=1 to restore the esbuild pass (for bisecting). If minify is
 * turned on or a non-node target is set later, the pass is kept and a warning is printed, so the
 * flag never silently drops minification or lowering.
 *
 * Caveat: syntax the target cannot parse (e.g. TC39 decorators) is no longer lowered. Production
 * builds therefore parse every CommonJS chunk once with this Node (an older V8 than Electron's, so
 * the check is stricter than needed) and fail the build on a syntax error. If a future Vite drops the flag, builds only get slower.
 *
 * @param {{ production?: boolean, env?: NodeJS.ProcessEnv }} [options]
 * @returns {import('vite').Plugin}
 */
export function skipChunkTranspile({ production = false, env = process.env } = {}) {
  let enabled = false
  let parseCheck = false
  return {
    name: 'magicpot-skip-chunk-transpile',
    apply: (config, { command }) =>
      env.MAGICPOT_MAIN_TRANSPILE !== '1' &&
      (isElectronViteDevWatch(config, env) || (production && command === 'build')),
    configResolved(config) {
      const targets = [config.build.target].flat()
      enabled =
        !config.build.minify &&
        targets.every((target) => typeof target === 'string' && target.startsWith('node'))
      parseCheck = enabled && !config.build.watch
      if (!enabled)
        config.logger.warn(
          'magicpot-skip-chunk-transpile: build.minify or a non-node target is set; keeping the esbuild chunk pass'
        )
    },
    renderStart(outputOptions) {
      if (enabled) outputOptions.__vite_skip_esbuild__ = true
    },
    generateBundle(outputOptions, bundle) {
      if (!parseCheck || outputOptions.format !== 'cjs') return
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        // Throws a SyntaxError naming the chunk; nothing runs.
        vm.compileFunction(
          chunk.code,
          ['exports', 'require', 'module', '__filename', '__dirname'],
          {
            filename: chunk.fileName
          }
        )
      }
    }
  }
}

/**
 * Main only, dev watch only: no Rollup tree-shaking, so the "mark included statements" passes over
 * the 6 MB main graph are skipped on every rebuild (about 1.5 s). Dev keeps side-effect-free code
 * that production drops, so the dev main chunk layout differs from production (for example
 * backupRestore is eager in dev and lazy in prod): do not use dev builds to check lazy loading or
 * startup chunks. Set MAGICPOT_DEV_TREESHAKE=1 to get production-identical bundling in dev.
 *
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {import('vite').Plugin}
 */
export function devMainNoTreeshake({ env = process.env } = {}) {
  return {
    name: 'magicpot-dev-main-no-treeshake',
    apply: (config) => env.MAGICPOT_DEV_TREESHAKE !== '1' && isElectronViteDevWatch(config, env),
    config: () => ({ build: { rollupOptions: { treeshake: false } } })
  }
}

/**
 * Preload externals. Production bundles zod into the preload, so each window load runs one module
 * instead of require()-ing zod's ~95 CommonJS files (about 55-70 ms per preload run). Dev watch
 * keeps zod external: bundling it would make every preload rebuild about 0.85 s slower.
 *
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {import('vite').Plugin}
 */
export function externalizePreloadDeps({ env = process.env } = {}) {
  const devPlugin = externalizeDepsPlugin()
  const buildPlugin = externalizeDepsPlugin({ exclude: ['zod'] })
  return {
    name: 'magicpot-externalize-preload-deps',
    enforce: 'pre',
    config(config, configEnv) {
      const plugin = isElectronViteDevWatch(config, env) ? devPlugin : buildPlugin
      return plugin.config.call(this, config, configEnv)
    }
  }
}

/**
 * Renderer dev-server cache, one per project root. Vite's default is node_modules/.vite, and
 * node_modules is a junction shared with other workspaces, which then wipe each other's
 * dependency pre-bundle (a full re-optimize on every switch). The path stays below node_modules,
 * so plugin-react and Vite's watcher keep skipping the optimized deps.
 *
 * @param {string} projectRoot absolute project root
 * @param {NodeJS.Platform} [platform]
 */
export function rendererCacheDir(projectRoot, platform = process.platform) {
  const key = createHash('sha256')
    .update(platform === 'win32' ? projectRoot.toLowerCase() : projectRoot)
    .digest('hex')
    .slice(0, 10)
  return path.join(projectRoot, 'node_modules', '.vite', `renderer-${key}`)
}

/** Rollup's harmless notes about zod's misplaced pure annotations, printed once zod is bundled. */
export const isBundledZodAnnotationWarning = (warning) =>
  warning.code === 'INVALID_ANNOTATION' &&
  typeof warning.id === 'string' &&
  warning.id.replaceAll('\\', '/').includes('/node_modules/zod/')
