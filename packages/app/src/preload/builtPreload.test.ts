/** What the build makes of the preload script, run as a frame and as the page of a window. */
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildPreload, type BuiltPreload } from './buildForTest'

vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')

let folder: string
let built: BuiltPreload

beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), 'kt-preload-build-'))
  built = await buildPreload(folder)
}, 180_000)
afterAll(async () => {
  await rm(folder, { recursive: true, force: true })
})

/** Runs index.js of the build as Electron would, in a world of its own. */
function run(isMainFrame: boolean, replaced: Record<string, string> = {}) {
  const asked: string[] = []
  const exposed: string[] = []
  let locked = 0
  const quiet = () => () => undefined
  const electron = {
    contextBridge: {
      exposeInMainWorld: (name: string) => exposed.push(name),
      executeInMainWorld: () => (locked += 1)
    },
    ipcRenderer: { on: quiet(), invoke: quiet(), send: quiet(), removeListener: quiet() },
    webUtils: { getPathForFile: () => '' }
  }
  const node = createRequire(import.meta.url)
  const world = createContext({
    process: { isMainFrame, contextIsolated: true, env: {}, platform: process.platform },
    window: { addEventListener: () => undefined, removeEventListener: () => undefined },
    location: { protocol: 'about:', ancestorOrigins: [] },
    console,
    URL,
    TextEncoder,
    TextDecoder,
    setTimeout,
    clearTimeout
  })
  const load = (name: string): unknown => {
    asked.push(name)
    if (name === 'electron') return electron
    if (!name.startsWith('.')) return node(name)
    const file = `${path.join(built.folder, name)}${name.endsWith('.js') ? '' : '.js'}`
    return evaluate(replaced[path.basename(file)] ?? readFileSync(file, 'utf8'))
  }
  const evaluate = (code: string): unknown => {
    const module = { exports: {} }
    const body = runInContext(`(function (exports, require, module) {${code}\n})`, world) as (
      ...given: unknown[]
    ) => void
    body(module.exports, load, module)
    return module.exports
  }
  load('./index')
  return { asked: asked.slice(1), exposed, locked }
}

describe('the built preload script', () => {
  it('holds nothing in index.js but index.ts and what locks a frame down', () => {
    expect(Object.keys(built.files)).toEqual(expect.arrayContaining(['index.js', 'mainFrame.js']))
    const inIndex = built.files['index.js']!.map((id) => id.replaceAll('\\', '/'))
    expect(inIndex.map((id) => id.split('/packages/app/src/')[1]).sort()).toEqual([
      'preload/index.ts',
      'preload/subFrame.ts'
    ])
  })

  it('runs nothing else in a frame inside a window', () => {
    expect(run(false)).toEqual({ asked: ['electron'], exposed: [], locked: 1 })
  })

  it('locks a frame down also when the file for the page of the window is broken', () => {
    expect(run(false, { 'mainFrame.js': 'throw new Error("broken")' })).toEqual({
      asked: ['electron'],
      exposed: [],
      locked: 1
    })
  })

  // Nothing is awaited: the bridges are there when the script has run, before any of the page's.
  it('gives the page of a window its bridges at once', () => {
    const seen = run(true)
    expect(seen.asked).toContain('./mainFrame')
    expect(seen.exposed).toEqual([
      'canvasScreenshot',
      'appEvents',
      'appDiagnostics',
      'electronFile',
      'api',
      'path',
      'win',
      'magicpotProjectCanvasBenchmarkRuntime'
    ])
    expect(seen.locked).toBe(0)
  })
})
