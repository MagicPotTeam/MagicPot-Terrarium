import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getNativeBuildOptions } from './native-build-options.mjs'

// Builds packages/magicpot-document-text and publishes it with a SHA-256 manifest to
// packages/runtime-assets/resources/bin/magicpot-document-text/, where the main process
// verifies it before every start. Unlike the Windows-only command Job Object helper this
// program is built on every host; where cargo is not installed the build is skipped and the
// application keeps using the TypeScript implementation. Windows packages must contain it.

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageName = 'magicpot-document-text'

export function getDocumentTextBuildPaths({
  repoRoot = defaultRepoRoot,
  platform = process.platform
} = {}) {
  const binaryName = `${packageName}${platform === 'win32' ? '.exe' : ''}`
  const cargoTargetDir = path.join(repoRoot, '.cache', 'cargo-target', packageName)
  const outputDir = path.join(
    repoRoot,
    'packages',
    'runtime-assets',
    'resources',
    'bin',
    packageName
  )
  const output = path.join(outputDir, binaryName)
  return {
    manifestPath: path.join(repoRoot, 'packages', packageName, 'Cargo.toml'),
    cargoTargetDir,
    outputDir,
    output,
    manifest: `${output}.sha256`
  }
}

/** Copies the built program and writes `<program>.sha256` (64 hex digits and a line feed). */
export function publishDocumentTextHelper(sourcePath, paths, fsModule = fs) {
  if (!fsModule.existsSync(sourcePath) || !fsModule.statSync(sourcePath).isFile())
    throw new Error(`cargo build completed but the program is not a regular file: ${sourcePath}`)
  fsModule.mkdirSync(paths.outputDir, { recursive: true })
  fsModule.copyFileSync(sourcePath, paths.output)
  if (process.platform !== 'win32') fsModule.chmodSync(paths.output, 0o755)
  const digest = createHash('sha256').update(fsModule.readFileSync(paths.output)).digest('hex')
  fsModule.writeFileSync(paths.manifest, `${digest}\n`, { encoding: 'ascii' })
  return digest
}

function isReproducible(env, platform) {
  return Object.entries(env).some(
    ([key, value]) =>
      (platform === 'win32' ? key.toUpperCase() : key) === 'MAGICPOT_REPRODUCIBLE_NATIVE' &&
      value === '1'
  )
}

/** Returns the process exit code: 0 when the helper is published or legitimately skipped. */
export function buildDocumentText({
  repoRoot = defaultRepoRoot,
  platform = process.platform,
  env = process.env,
  spawn = spawnSync,
  fsModule = fs,
  log = console.log,
  error = console.error
} = {}) {
  const paths = getDocumentTextBuildPaths({ repoRoot, platform })
  const reproducible = isReproducible(env, platform)
  let build
  try {
    // The opt-in reproducible preflight is shared with the other native packages and fails closed.
    build = getNativeBuildOptions({
      repoRoot,
      manifestPath: paths.manifestPath,
      platform,
      env: { ...env, CARGO_TARGET_DIR: paths.cargoTargetDir },
      spawn
    })
  } catch (failure) {
    error(`Native build preflight failed: ${failure.message}`)
    return 1
  }
  const result = spawn(build.cargo, build.args, {
    cwd: build.cwd,
    env: build.env,
    shell: false,
    stdio: 'inherit'
  })
  if (result.error) {
    if (platform !== 'win32' && !reproducible && result.error.code === 'ENOENT') {
      log(
        `Skipping the document text helper: ${build.cargo} was not found. The application uses the TypeScript implementation.`
      )
      return 0
    }
    error(`Failed to run cargo: ${result.error.message}`)
    return 1
  }
  if (result.status !== 0) return result.status ?? 1
  let digest
  try {
    digest = publishDocumentTextHelper(
      path.join(build.releaseDir, path.basename(paths.output)),
      paths,
      fsModule
    )
  } catch (failure) {
    error(failure.message)
    return 1
  }
  log(
    `Copied ${path.basename(paths.output)} (${digest}) to ${path.relative(repoRoot, paths.outputDir)}`
  )
  return 0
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
