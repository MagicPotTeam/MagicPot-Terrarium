import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'fs'
import { relative, resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import viteConfig from '../vite.config.shared.mjs'
import {
  devMainNoTreeshake,
  externalizePreloadDeps,
  isBundledZodAnnotationWarning,
  rendererCacheDir,
  skipChunkTranspile
} from './devBuildPlugins.mjs'
import { createDevWatchIgnores } from './devWatchIgnores.mjs'

const normalizeModuleId = (id: string): string => id.replaceAll('\\', '/')
const MAIN_INDEX_MODULE_SUFFIX = '/main/index.ts'
const BROWSER_CHILD_MODULE_SUFFIX = '/packages/app/src/main/api/agentThreadBrowserChild.ts'
const BROWSER_PIPE_SERVER_SUFFIX = '/packages/app/src/main/api/agentThreadBrowserPipeServer.ts'
const BROWSER_PIPE_CLIENT_SUFFIX = '/packages/app/src/main/api/agentThreadBrowserPipeClient.ts'
const BROWSER_ENTRY_FORBIDDEN_MODULE_SUFFIXES = [
  BROWSER_CHILD_MODULE_SUFFIX,
  BROWSER_PIPE_CLIENT_SUFFIX,
  '/packages/app/src/main/api/agentThreadBrowserAriaScript.generated.ts',
  '/packages/app/src/main/api/agentThreadBrowserUtilityScript.generated.ts',
  '/packages/app/src/main/api/agentThreadBrowserAriaInvoke.ts',
  '/packages/app/src/main/api/agentThreadBrowserAriaFrames.ts',
  '/packages/app/src/main/api/agentThreadBrowserSnapshot.ts',
  '/packages/app/src/main/api/agentThreadBrowserCdpSession.ts',
  '/packages/app/src/main/api/agentThreadBrowserCdpPage.ts',
  '/packages/app/src/main/api/agentThreadBrowserCdpInput.ts',
  '/packages/app/src/main/api/agentThreadBrowserCdpActions.ts',
  '/packages/app/src/main/api/agentThreadBrowserCdpPlaceScript.ts',
  '/packages/app/src/main/api/agentThreadBrowserHost.ts',
  '/packages/app/src/main/api/agentThreadBrowserHostCdp.ts',
  '/packages/app/src/main/api/agentThreadBrowserHostPages.ts',
  '/packages/app/src/main/api/agentThreadBrowserHostEvents.ts',
  '/packages/app/src/main/api/agentThreadBrowserHostPorts.ts'
]

const htmlBootstrapManifest = (): Plugin => ({
  name: 'magicpot-html-bootstrap-manifest',
  generateBundle(_options, bundle) {
    const chunks = Object.values(bundle).filter((item) => item.type === 'chunk')
    const entry = chunks.find((item) => item.isEntry && item.name === 'index')
    if (
      !entry ||
      Object.keys(entry.modules).some((id) =>
        normalizeModuleId(id).endsWith(MAIN_INDEX_MODULE_SUFFIX)
      )
    )
      throw new Error('HTML bootstrap must not eagerly include normal app initialization.')
    const entryModuleIds = Object.keys(entry.modules).map(normalizeModuleId)
    if (
      entryModuleIds.some((id) =>
        BROWSER_ENTRY_FORBIDDEN_MODULE_SUFFIXES.some((suffix) => id.endsWith(suffix))
      )
    )
      throw new Error(
        'Browser child modules (child/aria/snapshot) must not be included in the main entry chunk.'
      )
    const chunksByFileName = new Map(chunks.map((item) => [item.fileName, item]))
    const browserChildChunks = chunks.filter((item) =>
      Object.keys(item.modules).some((id) =>
        normalizeModuleId(id).endsWith(BROWSER_CHILD_MODULE_SUFFIX)
      )
    )
    if (browserChildChunks.length === 0)
      throw new Error('Browser child chunk is missing from the main bundle.')
    const seen = new Set<string>()
    const queue = [...browserChildChunks]
    while (queue.length > 0) {
      const current = queue.pop()!
      if (seen.has(current.fileName)) continue
      seen.add(current.fileName)
      for (const id of Object.keys(current.modules)) {
        const moduleId = normalizeModuleId(id)
        if (
          moduleId.endsWith(MAIN_INDEX_MODULE_SUFFIX) ||
          moduleId.endsWith(BROWSER_PIPE_SERVER_SUFFIX)
        )
          throw new Error(
            'Browser child chunk closure must not include normal app initialization or PipeServer.'
          )
      }
      for (const dependency of [...current.imports, ...current.dynamicImports]) {
        const next = chunksByFileName.get(dependency)
        if (next !== undefined) queue.push(next)
      }
    }
    this.emitFile({
      type: 'asset',
      fileName: 'html-bootstrap-manifest.json',
      source: JSON.stringify({
        protocol: 'magicpot-isolated-html-bootstrap/v1',
        entry: entry.fileName,
        files: chunks.map((item) => ({
          path: item.fileName,
          bytes: Buffer.byteLength(item.code),
          sha256: createHash('sha256').update(item.code).digest('hex')
        }))
      })
    })
  }
})

const shouldAnalyzeBundle = process.env.ANALYZE_BUNDLE === 'true'

const createBundleAnalyzer = (name: string): Plugin[] => {
  if (!shouldAnalyzeBundle) {
    return []
  }

  const outDir = resolve('out/bundle-analysis')

  return [
    {
      name: `magicpot-bundle-analyzer:${name}`,
      apply: 'build',
      writeBundle(_options, bundle) {
        mkdirSync(outDir, { recursive: true })

        const chunks = Object.values(bundle)
          .filter((item) => item.type === 'chunk')
          .map((chunk) => {
            const moduleSizes = Object.entries(chunk.modules)
              .map(([id, moduleInfo]) => ({
                id: relative(process.cwd(), id) || id,
                renderedLength: moduleInfo.renderedLength,
                originalLength: moduleInfo.originalLength
              }))
              .sort((left, right) => right.renderedLength - left.renderedLength)

            return {
              fileName: chunk.fileName,
              codeLength: chunk.code.length,
              moduleCount: moduleSizes.length,
              modules: moduleSizes
            }
          })
          .sort((left, right) => right.codeLength - left.codeLength)

        const assets = Object.values(bundle)
          .filter((item) => item.type === 'asset')
          .map((asset) => ({
            fileName: asset.fileName,
            sourceLength:
              typeof asset.source === 'string' ? asset.source.length : asset.source.byteLength
          }))
          .sort((left, right) => right.sourceLength - left.sourceLength)

        const report = {
          generatedAt: new Date().toISOString(),
          name,
          chunks,
          assets
        }

        writeFileSync(resolve(outDir, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`)
      }
    }
  ]
}

// Anchored at the project root, so the private dev workspace inside .magicpot-trash still hot
// reloads (see devWatchIgnores.mjs).
const generatedRuntimeWatchIgnores = createDevWatchIgnores(resolve('.'))

// Main/preload dev watch. buildDelay debounces near-simultaneous writes (git checkout, Save All,
// a multi-file patch) into one rebuild, so electron-vite restarts Electron once, not twice.
const devRebuildWatch = () => ({ exclude: generatedRuntimeWatchIgnores, buildDelay: 300 })

// react-router's package exports map points at dist/development (its module/main fields do
// too), which includes ENABLE_DEV_WARNINGS and dev-only warning code. Production renderer
// builds resolve to the package's production ESM entries instead; dev and tests keep
// resolving the default (development) build, so their warnings and hooks stay available.
// The finds are anchored regexes: a plain string alias would also rewrite the `react-router/dom`
// subpath import into `<file>/dom`.
const productionReactRouterAlias = () => [
  {
    // Entry file mirrors the package's "module"/"import" export conditions (both builds are ESM).
    find: /^react-router$/,
    replacement: resolve('node_modules/react-router/dist/production/index.mjs')
  },
  {
    // HashRouter/RouterProvider come from the dom export; alias it too, or it would resolve
    // through the package exports to the development build and duplicate the shared chunks.
    find: /^react-router\/dom$/,
    replacement: resolve('node_modules/react-router/dist/production/dom-export.mjs')
  },
  {
    // react-router-dom re-exports react-router and adds the DOM RouterProvider; its own dist is
    // not split into development/production.
    find: /^react-router-dom$/,
    replacement: resolve('node_modules/react-router-dom/dist/index.mjs')
  }
]

export default defineConfig((configEnv) => ({
  main: {
    ...viteConfig,
    plugins: [
      externalizeDepsPlugin(),
      htmlBootstrapManifest(),
      skipChunkTranspile({ production: true }),
      devMainNoTreeshake(),
      ...createBundleAnalyzer('main')
    ],
    build: {
      watch: devRebuildWatch(),
      rollupOptions: {
        input: {
          index: resolve('packages/app/src/main/bootstrap.ts')
        },
        output: {
          // Keep normal application side effects behind the conditional bootstrap import.
          // Rollup inlining would eagerly evaluate otherwise lazy modules in the helper.
          inlineDynamicImports: false,
          // Existing main modules resolve assets/preload relative to out/main.
          chunkFileNames: '[name]-[hash].js',
          // Shared by the application and the isolated child processes: a chunk of its own, or
          // Rollup puts it into the application's chunk and the children would load that.
          manualChunks: (id) =>
            normalizeModuleId(id).endsWith('/packages/app/src/main/utils/realPath.ts')
              ? 'realPath'
              : undefined
        }
      }
    }
  },
  preload: {
    ...viteConfig,
    plugins: [externalizePreloadDeps(), skipChunkTranspile(), ...createBundleAnalyzer('preload')],
    build: {
      watch: devRebuildWatch(),
      rollupOptions: {
        // Two files: index.js requires mainFrame.js for the page of a window only, so that nothing
        // of it runs in the frames inside one (preload/index.ts).
        input: {
          index: resolve('packages/app/src/preload/index.ts'),
          mainFrame: resolve('packages/app/src/preload/mainFrame.ts')
        },
        onwarn(warning, warn) {
          if (!isBundledZodAnnotationWarning(warning)) warn(warning)
        },
        output: {
          entryFileNames: '[name].js'
        }
      }
    }
  },
  renderer: {
    ...viteConfig,
    root: resolve('packages/app/src/renderer'),
    publicDir: resolve('packages/app/src/renderer/public'),
    cacheDir: rendererCacheDir(resolve('.')),
    server: {
      // Use the same reachable loopback address for Vite and Electron on Windows.
      host: '127.0.0.1',
      port: 5173,
      strictPort: false,
      watch: {
        ignored: generatedRuntimeWatchIgnores
      }
    },
    resolve: {
      ...viteConfig.resolve,
      alias: [
        ...Object.entries(viteConfig.resolve.alias ?? {}).map(([find, replacement]) => ({
          find,
          replacement
        })),
        { find: '@renderer', replacement: resolve('packages/app/src/renderer/src') },
        ...(configEnv.command === 'build' ? productionReactRouterAlias() : [])
      ]
    },
    plugins: [react(), ...createBundleAnalyzer('renderer')],
    // Production renderer minification without renaming: whitespace and syntax only, so function
    // and component names stay readable in stacks, componentStack and error names. Build only;
    // Vite turns these flags off for the per-file dev transform.
    esbuild: { minifyIdentifiers: false },
    build: {
      minify: 'esbuild',
      // CSS stays byte-identical (it is about 8 KB).
      cssMinify: false,
      rollupOptions: {
        input: resolve('packages/app/src/renderer/index.html')
      }
    }
  }
}))
