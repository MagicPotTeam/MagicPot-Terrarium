import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { watchDevDocumentWorker } from './dev-document-worker.mjs'
import { ensureDevImageWorker } from './dev-image-worker.mjs'
import { killWindowsProcessTree } from './windows-process-tree.mjs'

const DEV_USER_DATA_DIRNAME = '.aiengineelectron-dev'
const userDataDir = path.join(process.cwd(), DEV_USER_DATA_DIRNAME)
const userDataArgPrefix = '--user-data-dir='
const [command = 'dev', ...commandArgs] = process.argv.slice(2)

if (!['dev', 'preview'].includes(command)) {
  throw new Error(`Unsupported electron-vite command: ${command}`)
}

function readElectronCliArgs() {
  const raw = process.env.ELECTRON_CLI_ARGS
  if (!raw) {
    return []
  }

  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch (error) {
    throw new Error(
      `Invalid ELECTRON_CLI_ARGS JSON: ${error instanceof Error ? error.message : error}`
    )
  }
}

const electronCliArgs = readElectronCliArgs().filter((arg) => !arg.startsWith(userDataArgPrefix))
electronCliArgs.unshift(`${userDataArgPrefix}${userDataDir}`)

const env = {
  ...process.env,
  ELECTRON_CLI_ARGS: JSON.stringify(electronCliArgs)
}

const electronViteBin = path.join(
  process.cwd(),
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'electron-vite.cmd' : 'electron-vite'
)

const args = [
  command,
  '--config',
  'config/electron/electron.vite.config.ts',
  ...(command === 'dev' ? ['-w'] : []),
  ...commandArgs
]

// The document worker is an independent build, not an electron-vite main input.
// Keep npm dev scripts chain-free while ensuring its assets exist before launch.
// `--if-changed` skips the build when its sources and outputs are unchanged.
if (command === 'dev') {
  const build = spawnSync(
    process.execPath,
    [path.join(process.cwd(), 'scripts/build-document-worker.mjs'), '--if-changed'],
    {
      cwd: process.cwd(),
      env,
      shell: false,
      stdio: 'inherit'
    }
  )
  if (build.error) {
    console.error(build.error)
    process.exit(1)
  }
  if (build.signal) {
    process.kill(process.pid, build.signal)
    process.exit(1)
  }
  if (build.status !== 0) process.exit(build.status ?? 1)

  // CPU offload worker: independent self-contained bundle used by development sessions.
  const cpuWorkerBuild = spawnSync(
    process.execPath,
    [path.join(process.cwd(), 'scripts/build-cpu-worker.mjs')],
    { cwd: process.cwd(), env, shell: false, stdio: 'inherit' }
  )
  if (cpuWorkerBuild.error) {
    console.error(cpuWorkerBuild.error)
    process.exit(1)
  }
  if (cpuWorkerBuild.signal) {
    process.kill(process.pid, cpuWorkerBuild.signal)
    process.exit(1)
  }
  if (cpuWorkerBuild.status !== 0) process.exit(cpuWorkerBuild.status ?? 1)

  // Thumbnail image worker for dev: skipped when up to date, offline-only, and
  // never fatal (it warns and thumbnails fall back to the original image).
  ensureDevImageWorker({ repoRoot: process.cwd(), env })
}

const child = spawn(electronViteBin, args, {
  env,
  shell: process.platform === 'win32',
  stdio: 'inherit'
})

// Dev only: rebuild the document worker when its sources change; the next job uses it.
const documentWorkerWatcher =
  command === 'dev'
    ? watchDevDocumentWorker({ repoRoot: process.cwd(), env, spawn, execPath: process.execPath })
    : null

let shutdownRequested = false

function cleanupChildTree() {
  if (shutdownRequested) return
  shutdownRequested = true
  killWindowsProcessTree(child.pid)
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, () => {
    cleanupChildTree()
    process.exit(0)
  })
}
process.once('exit', cleanupChildTree)
process.once('exit', () => documentWorkerWatcher?.close())

child.on('exit', (code, signal) => {
  shutdownRequested = true
  if (signal) {
    process.kill(process.pid, signal)
    return
  }

  process.exit(code ?? 1)
})

child.on('error', (error) => {
  console.error(error)
  process.exit(1)
})
