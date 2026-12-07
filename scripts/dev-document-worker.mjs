import fs from 'node:fs'
import path from 'node:path'

// `npm run dev`: the document worker is not part of the electron-vite main graph, so editing its
// sources never rebuilt it and the running app kept the old worker until dev was restarted. Each
// document job verifies and forks out/document-worker afresh, so rebuilding it in place is enough.
// The build writes index.cjs, then the notices, then the manifest, so a job that starts mid-build
// fails closed ("assets unavailable") instead of running mixed code.

const DOCUMENTS_DIR = 'packages/app/src/main/agentLocalFiles/documents'
const BUILD_STATE = '.cache/document-worker/build-state.json'
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|json)$/

const isWatchedSource = (filename) =>
  typeof filename === 'string' &&
  SOURCE_FILE.test(filename) &&
  !/\.test\.[cm]?[jt]sx?$/.test(filename) &&
  !filename.replaceAll('\\', '/').split('/').includes('__fixtures__')

/** Folders of the worker's own sources (from the last build), plus the documents folder. */
export function documentWorkerWatchDirs(repoRoot, fsModule = fs) {
  const dirs = new Set([DOCUMENTS_DIR])
  try {
    const state = JSON.parse(fsModule.readFileSync(path.join(repoRoot, BUILD_STATE), 'utf8'))
    for (const input of state.inputs ?? []) {
      if (typeof input?.path !== 'string' || input.path.startsWith('node_modules/')) continue
      dirs.add(path.posix.dirname(input.path))
    }
  } catch {
    // No build state yet: the documents folder holds every worker source today.
  }
  return [...dirs].sort().map((dir) => path.join(repoRoot, dir))
}

/**
 * Rebuilds the document worker (`--if-changed`) after its sources change. At most one build runs,
 * with at most one more queued; a failed build only warns and keeps the previous assets.
 *
 * @returns {{ close(): void }}
 */
export function watchDevDocumentWorker({
  repoRoot,
  env,
  spawn,
  execPath = process.execPath,
  fsModule = fs,
  log = console,
  debounceMs = 300,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  const script = path.join(repoRoot, 'scripts/build-document-worker.mjs')
  const watchers = []
  let timer = null
  let running = null
  let queued = false
  let closed = false

  const finish = () => {
    running = null
    if (queued && !closed) {
      queued = false
      rebuild()
    }
  }

  function rebuild() {
    timer = null
    if (closed) return
    if (running) {
      queued = true
      return
    }
    let child
    try {
      child = spawn(execPath, [script, '--if-changed'], {
        cwd: repoRoot,
        env,
        shell: false,
        stdio: 'inherit'
      })
    } catch (error) {
      log.warn(`Document worker rebuild could not start: ${error?.message ?? error}`)
      return
    }
    running = child
    let done = false
    const settle = (failure) => {
      if (done) return
      done = true
      if (failure && !closed)
        log.warn(`Document worker rebuild failed (${failure}); keeping the previous build`)
      finish()
    }
    child.on('error', (error) => settle(error?.message ?? String(error)))
    child.on('exit', (code, signal) =>
      settle(signal ? `signal ${signal}` : code === 0 ? null : `exit code ${code}`)
    )
  }

  const schedule = (filename) => {
    if (closed || !isWatchedSource(filename)) return
    if (timer) clearTimer(timer)
    timer = setTimer(rebuild, debounceMs)
  }

  for (const dir of documentWorkerWatchDirs(repoRoot, fsModule)) {
    try {
      const watcher = fsModule.watch(dir, (_event, filename) => schedule(filename))
      watcher.on('error', (error) => {
        log.warn(`Document worker watch stopped for ${dir}: ${error?.message ?? error}`)
        watcher.close()
      })
      watchers.push(watcher)
    } catch (error) {
      log.warn(`Document worker watch unavailable for ${dir}: ${error?.message ?? error}`)
    }
  }

  return {
    close() {
      if (closed) return
      closed = true
      if (timer) clearTimer(timer)
      timer = null
      for (const watcher of watchers) watcher.close()
      if (running) running.kill()
    }
  }
}
