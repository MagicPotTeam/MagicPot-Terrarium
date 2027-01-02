import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildNativeHelper, getNativeHelperPaths } from './build-native-helper.mjs'

// Builds packages/magicpot-host, the resident Rust process behind the generic bridge, and
// publishes it with a SHA-256 manifest to packages/runtime-assets/resources/bin/magicpot-host/,
// where the main process verifies it before every start. Windows only: on any other host nothing
// is built or looked for, and the services keep using their TypeScript implementation.
// Windows packages must contain it. The steps are shared with the document text build.

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageName = 'magicpot-host'
const WINDOWS_ONLY_MESSAGE =
  'Skipping magicpot-host build on non-Windows host: the services use the TypeScript implementation.'

export function getRustHostBuildPaths({
  repoRoot = defaultRepoRoot,
  platform = process.platform
} = {}) {
  return getNativeHelperPaths({ repoRoot, packageName, platform })
}

/** Returns the process exit code: 0 when the helper is published or legitimately skipped. */
export function buildRustHost({
  repoRoot = defaultRepoRoot,
  platform = process.platform,
  env = process.env,
  spawn,
  fsModule,
  log = console.log,
  error = console.error
} = {}) {
  return buildNativeHelper({
    packageName,
    repoRoot,
    platform,
    env,
    ...(spawn === undefined ? {} : { spawn }),
    ...(fsModule === undefined ? {} : { fsModule }),
    log,
    error,
    windowsOnly: true,
    windowsOnlyMessage: WINDOWS_ONLY_MESSAGE
  })
}

export function main() {
  try {
    return buildRustHost()
  } catch (failure) {
    console.error(`[magicpot-host] ${failure instanceof Error ? failure.message : String(failure)}`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = main()
