import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import test from 'node:test'
import { documentWorkerWatchDirs, watchDevDocumentWorker } from './dev-document-worker.mjs'

const root = path.resolve('fixture workspace')
const documents = path.join(root, 'packages/app/src/main/agentLocalFiles/documents')

function harness({ state = null } = {}) {
  const watchers = []
  const children = []
  const warnings = []
  const timers = []
  const fsModule = {
    readFileSync: () => {
      if (!state) throw new Error('missing')
      return JSON.stringify(state)
    },
    watch: (dir, listener) => {
      const watcher = Object.assign(new EventEmitter(), {
        dir,
        listener,
        closed: false,
        close() {
          this.closed = true
        }
      })
      watchers.push(watcher)
      return watcher
    }
  }
  const spawn = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      file,
      args,
      options,
      killed: false,
      kill() {
        this.killed = true
      }
    })
    children.push(child)
    return child
  }
  const handle = watchDevDocumentWorker({
    repoRoot: root,
    env: { MARKER: '1' },
    spawn,
    execPath: 'node-binary',
    fsModule,
    log: { warn: (text) => warnings.push(text) },
    setTimer: (callback) => {
      const timer = { callback, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (timer) => {
      timer.cleared = true
    }
  })
  const flush = () => {
    for (const timer of timers.splice(0)) if (!timer.cleared) timer.callback()
  }
  return { handle, watchers, children, warnings, flush }
}

test('watches the worker source folders from the last build, plus the documents folder', () => {
  assert.deepEqual(
    documentWorkerWatchDirs(root, {
      readFileSync: () =>
        JSON.stringify({
          inputs: [
            { path: 'packages/app/src/main/agentLocalFiles/documents/pdfTextExtractor.ts' },
            { path: 'packages/app/src/shared/text/limits.ts' },
            { path: 'node_modules/zod/v4/core/core.js' }
          ]
        })
    }),
    [documents, path.join(root, 'packages/app/src/shared/text')]
  )
  assert.deepEqual(
    documentWorkerWatchDirs(root, {
      readFileSync: () => {
        throw new Error('missing')
      }
    }),
    [documents]
  )
})

test('debounces source saves into one --if-changed rebuild without a shell', () => {
  const { watchers, children, flush } = harness()
  assert.deepEqual(
    watchers.map((watcher) => watcher.dir),
    [documents]
  )
  const [watcher] = watchers
  watcher.listener('change', 'pdfTextExtractor.ts')
  watcher.listener('change', 'zipXmlReader.ts')
  watcher.listener('change', 'pdfTextExtractor.test.ts')
  watcher.listener('rename', '__fixtures__/sample.docx')
  watcher.listener('rename', null)
  flush()
  assert.equal(children.length, 1)
  const [child] = children
  assert.equal(child.file, 'node-binary')
  assert.deepEqual(child.args, [
    path.join(root, 'scripts/build-document-worker.mjs'),
    '--if-changed'
  ])
  assert.equal(child.options.shell, false)
  assert.equal(child.options.cwd, root)
  assert.equal(child.options.env.MARKER, '1')

  watcher.listener('change', 'pdfTextExtractor.test.ts')
  flush()
  assert.equal(children.length, 1)
})

test('runs one rebuild at a time with one queued, and a failure only warns', () => {
  const { watchers, children, warnings, flush } = harness()
  const [watcher] = watchers
  watcher.listener('change', 'a.ts')
  flush()
  watcher.listener('change', 'b.ts')
  flush()
  watcher.listener('change', 'c.ts')
  flush()
  assert.equal(children.length, 1)
  children[0].emit('exit', 1, null)
  assert.equal(children.length, 2)
  assert.equal(warnings.length, 1)
  children[1].emit('exit', null, 'SIGTERM')
  assert.equal(children.length, 2)
  assert.equal(warnings.length, 2)
  watcher.listener('change', 'd.ts')
  flush()
  children[2].emit('error', new Error('spawn failed'))
  children[2].emit('exit', null, null)
  assert.equal(warnings.length, 3)
  watcher.listener('change', 'e.ts')
  flush()
  children[3].emit('exit', 0, null)
  assert.equal(warnings.length, 3)
})

test('watch errors stop that watcher without throwing; close stops everything', () => {
  const { handle, watchers, children, warnings, flush } = harness()
  const [watcher] = watchers
  watcher.listener('change', 'a.ts')
  flush()
  watcher.listener('change', 'b.ts')
  watcher.emit('error', new Error('EPERM'))
  assert.equal(watcher.closed, true)
  assert.equal(warnings.length, 1)
  handle.close()
  assert.equal(children[0].killed, true)
  flush()
  children[0].emit('exit', null, 'SIGTERM')
  assert.equal(children.length, 1)
  assert.equal(warnings.length, 1)
})
