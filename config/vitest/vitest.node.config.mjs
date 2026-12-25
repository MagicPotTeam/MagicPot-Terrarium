import os from 'node:os'
import path from 'node:path'
import viteConfig from '../vite.config.shared.mjs'
import { defineConfig } from 'vitest/config'

// Production code routes the artifacts of an automated run to the desktop (testUiPolicy.ts).
// A test run must never write there: this points that desktop at a folder per run under the system
// temp directory, which is also short enough for the deepest artifact paths (a checkout path plus
// a fixed folder is not). The global setup below creates and removes that folder. The name only
// carries the process, so the folder is the same however often this file is loaded.
const testDesktopPath = path.join(os.tmpdir(), `magicpot-vitest-node-${process.pid.toString(36)}`)

export default defineConfig({
  ...viteConfig,
  test: {
    name: 'node',
    environments: 'node',
    env: {
      MAGICPOT_TEST_DESKTOP_PATH: testDesktopPath
    },
    globalSetup: ['packages/app/src/main/tests/setup/testArtifacts.globalSetup.ts'],
    setupFiles: [
      'packages/app/src/main/tests/setup/memfs.setup.ts',
      'packages/app/src/main/tests/setup/installedCatalogStorage.setup.ts'
    ],
    exclude: [
      'scripts/prepare-embedded-staging.test.js',
      'scripts/verify-packaged-runtime-dependencies.test.js',
      'packages/app/src/main/appUpdate/safeZipExtractor.test.ts',
      'packages/app/src/main/appUpdate/artifactPreparer.test.ts'
    ],
    include: [
      'scripts/check-text-encoding.test.mjs',
      'scripts/**/*.test.{ts,js}',
      'packages/app/src/main/**/*.test.{ts,js}',
      'packages/app/src/preload/**/*.test.{ts,js}',
      'packages/app/src/shared/**/*.test.{ts,js}',
      'packages/launcher/src/**/*.test.{ts,js}',
      'packages/terrarium-core/src/**/*.test.ts'
    ],
    server: {
      deps: {
        /**
         * 当出现以下 Error 时:
         * SyntaxError: Named export 'BrowserWindow' not found. The requested module 'electron' is a CommonJS module, which may not support all module.exports as named exports.
         * 将引入 Error 的包加到以下列表中。
         * 如： 上面的 SyntaxError 为 @electron-toolkit/utils 引入 electron 时发生的，
         * 则将 @electron-toolkit/utils 加到以下列表中而不是 electron 。
         */
        inline: ['@electron-toolkit/utils']
      }
    }
  }
})
