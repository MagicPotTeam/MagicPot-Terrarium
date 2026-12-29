/**
 * What the frames of the main window can reach, in a real Electron: the preload script, the
 * headers of the panel and the switches together. Run it after every change of Electron, as two of
 * them lean on features that a newer Chromium may rename or drop:
 *
 *   RUN_ELECTRON_FRAME_SMOKE=1 npx vitest run --config config/vitest/vitest.node.config.mjs \
 *     packages/app/src/main/ktPanel/frameLockdown.smoke.test.ts
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { _electron, type ElectronApplication } from 'playwright'
import { expect, it, vi } from 'vitest'
import { buildPreload } from '../../preload/buildForTest'

vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')

const run = process.env['RUN_ELECTRON_FRAME_SMOKE'] === '1'

type Frame = {
  api: string
  require: string
  process: string
  rtc: string
  webkit: string
  parentApi: string
  topApi: string
  drawn: boolean
  scripts: Record<string, string>
  appScript: string
  reports: { from: string; rtc: string; webkit?: string }[]
}
type Seen = {
  main: Frame
  panel: Frame
  web: Frame
  app: Frame
  focus: Record<string, string>
  /** The marker names that the app's `dns-prefetch` hints got into the network log. */
  names: string[]
  /** Who got a script of the server that stands for a public site. */
  fetched: string[]
  failed?: string
}

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url))

/** One start of the harness in a folder of its own, and what it reports. */
async function look(extra: Record<string, string> = {}): Promise<Seen> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kt-frame-electron-'))
  let application: ElectronApplication | undefined
  try {
    const entry = path.join(root, 'harness.cjs')
    // The preload script as the application's own build makes it.
    const preload = path.join((await buildPreload(root)).folder, 'index.js')
    await build({
      entryPoints: [here('./frameLockdownHarness.mjs')],
      outfile: entry,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      logLevel: 'silent'
    })
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(process.env))
      if (value !== undefined && !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'].includes(name))
        env[name] = value
    Object.assign(env, { MAGICPOT_STORAGE_ROOT: root, MAGICPOT_FRAME_PRELOAD: preload }, extra)
    application = await _electron.launch({ args: [entry], env, timeout: 60_000 })
    const result = () =>
      application!.evaluate(
        () => (globalThis as unknown as { frameLockdown?: unknown }).frameLockdown
      ) as Promise<Seen | undefined>
    await expect.poll(result, { timeout: 60_000 }).toBeTruthy()
    const seen = (await result())!
    expect(seen.failed).toBeUndefined()
    return seen
  } finally {
    await application?.close().catch(() => undefined)
    await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
}

it.runIf(run)(
  'keeps MagicPot, WebRTC, the focus and name lookups from an app in the panel',
  async () => {
    const seen = await look()

    const none = { api: 'undefined', require: 'undefined', process: 'undefined' }
    const gone = { rtc: 'undefined', webkit: 'undefined' }
    // The page of the window keeps both.
    expect(seen.main).toMatchObject({ api: 'object', rtc: 'function' })
    // A web page beside the panel keeps WebRTC, and has nothing of MagicPot.
    expect(seen.web).toMatchObject({ ...none, rtc: 'function' })
    // And the attack does work where nothing asks for trusted scripts.
    expect(seen.web.reports).toEqual([{ from: 'control', rtc: 'function', webkit: 'function' }])
    // The panel draws as it did, without WebRTC and without MagicPot.
    expect(seen.panel).toMatchObject({ ...none, ...gone, drawn: true })
    expect(seen.app).toMatchObject({ ...none, ...gone, parentApi: 'blocked', topApi: 'blocked' })

    // Every document that ran, and what it found. A `javascript:` address is not to run at all:
    // not in a frame made with one, nor in one that goes there by itself ('self-before' says
    // that each of those six got that far, the last after changing every method it could), nor
    // in a frame that forbids the policy. A bare child of the app is out of its reach
    // ('blocked').
    expect(seen.app.reports.map((report) => `${report.from} ${report.rtc}`).sort()).toEqual([
      'blank blocked',
      ...Array<string>(6).fill('self-before undefined'),
      'srcdoc undefined',
      'tt-blank blocked',
      'tt-child undefined',
      'tt-none undefined'
    ])

    expect(seen.focus).toEqual({ start: 'chat', afterApp: 'chat', afterPanel: 'panel' })

    // The panel's page runs its own script and none of a public site; a page of an app with a
    // list of such sites loads from them as before.
    expect(seen.panel.scripts).toEqual({ own: 'ran', outside: 'refused', worker: 'refused' })
    expect({ app: seen.app.appScript, web: seen.web.appScript }).toEqual({ app: 'ran', web: 'ran' })
    expect(seen.fetched).toEqual(['app', 'web'])

    // No name of the app's choosing was looked up, written in its markup or added by its script;
    // without the switch both are, which shows that the log would tell.
    expect(seen.names).toEqual([])
    const control = await look({ MAGICPOT_FRAME_ALLOW_PREFETCH: '1' })
    expect(control.names).toEqual(['mk-written.kt-frame.invalid', 'mk-added.kt-frame.invalid'])
  },
  300_000
)
