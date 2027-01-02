import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  buildNativeHelper,
  getNativeHelperPaths,
  publishNativeHelper
} from './build-native-helper.mjs'

// Builds packages/magicpot-document-text and publishes it with a SHA-256 manifest to
// packages/runtime-assets/resources/bin/magicpot-document-text/, where the main process
// verifies it before every start. Unlike the Windows-only command Job Object helper this
// program is built on every host; where cargo is not installed the build is skipped and the
// application keeps using the TypeScript implementation. Windows packages must contain it.
// The steps themselves are shared with the magicpot-host build in build-native-helper.mjs.

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageName = 'magicpot-document-text'

export function getDocumentTextBuildPaths({
  repoRoot = defaultRepoRoot,
  platform = process.platform
} = {}) {
  return getNativeHelperPaths({ repoRoot, packageName, platform })
}

/** Copies the built program and writes `<program>.sha256` (64 hex digits and a line feed). */
export function publishDocumentTextHelper(sourcePath, paths, fsModule) {
  return publishNativeHelper(sourcePath, paths, fsModule)
}

/** Returns the process exit code: 0 when the helper is published or legitimately skipped. */
export function buildDocumentText({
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
    skipWithoutCargo: true,
    skipMessage: (cargo) =>
      `Skipping the document text helper: ${cargo} was not found. The application uses the TypeScript implementation.`
  })
}

export function main() {
  try {
    return buildDocumentText()
  } catch (failure) {
    console.error(
      `[magicpot-document-text] ${failure instanceof Error ? failure.message : String(failure)}`
    )
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = main()
