import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import path from 'node:path'
import { getNativeBuildOptions } from './native-build-options.mjs'

// What the build scripts of the native helper programs share: the verified preflight, the cargo
// build, and publishing the program under packages/runtime-assets/resources/bin/<package>/ with a
// SHA-256 manifest, where the main process verifies it before every start.

export function getNativeHelperPaths({ repoRoot, packageName, platform = process.platform }) {
  const binaryName = `${packageName}${platform === 'win32' ? '.exe' : ''}`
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
    cargoTargetDir: path.join(repoRoot, '.cache', 'cargo-target', packageName),
    outputDir,
    output,
    manifest: `${output}.sha256`
  }
}

/** Copies the built program and writes `<program>.sha256` (64 hex digits and a line feed). */
export function publishNativeHelper(sourcePath, paths, fsModule = fs) {
  if (!fsModule.existsSync(sourcePath) || !fsModule.statSync(sourcePath).isFile())
    throw new Error(`cargo build completed but the program is not a regular file: ${sourcePath}`)
  fsModule.mkdirSync(paths.outputDir, { recursive: true })
  fsModule.copyFileSync(sourcePath, paths.output)
  if (process.platform !== 'win32') fsModule.chmodSync(paths.output, 0o755)
  const digest = createHash('sha256').update(fsModule.readFileSync(paths.output)).digest('hex')
  fsModule.writeFileSync(paths.manifest, `${digest}\n`, { encoding: 'ascii' })
  return digest
}

export function isReproducibleNative(env, platform) {
  return Object.entries(env).some(
    ([key, value]) =>
      (platform === 'win32' ? key.toUpperCase() : key) === 'MAGICPOT_REPRODUCIBLE_NATIVE' &&
      value === '1'
  )
}

/**
 * Returns the process exit code: 0 when the helper is published or legitimately skipped.
 *
 * `windowsOnly`: nothing is built off Windows; the opt-in reproducible preflight still fails
 * closed there. `skipWithoutCargo`: where cargo is not installed (off Windows) the build is
 * skipped and the application keeps using its TypeScript implementation.
 */
export function buildNativeHelper({
  packageName,
  repoRoot,
  platform = process.platform,
  env = process.env,
  spawn = spawnSync,
  fsModule = fs,
  log = console.log,
  error = console.error,
  windowsOnly = false,
  skipWithoutCargo = false,
  windowsOnlyMessage,
  skipMessage
}) {
  const paths = getNativeHelperPaths({ repoRoot, packageName, platform })
  const reproducible = isReproducibleNative(env, platform)
  let build
  try {
    // The opt-in reproducible preflight is shared with the other native packages and fails closed.
    build = getNativeBuildOptions({
      repoRoot,
      manifestPath: paths.manifestPath,
      platform,
      env: { ...env, CARGO_TARGET_DIR: paths.cargoTargetDir },
      spawn,
      windowsOnly
    })
  } catch (failure) {
    error(`Native build preflight failed: ${failure.message}`)
    return 1
  }
  if (!build) {
    log(windowsOnlyMessage)
    return 0
  }
  const result = spawn(build.cargo, build.args, {
    cwd: build.cwd,
    env: build.env,
    shell: false,
    stdio: 'inherit'
  })
  if (result.error) {
    if (
      skipWithoutCargo &&
      platform !== 'win32' &&
      !reproducible &&
      result.error.code === 'ENOENT'
    ) {
      log(skipMessage(build.cargo))
      return 0
    }
    error(`Failed to run cargo: ${result.error.message}`)
    return 1
  }
  if (result.status !== 0) return result.status ?? 1
  let digest
  try {
    digest = publishNativeHelper(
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
