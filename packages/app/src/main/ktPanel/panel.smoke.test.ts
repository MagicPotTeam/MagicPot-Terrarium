import fsp from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { _electron, type ElectronApplication } from 'playwright'
import { expect, it, vi } from 'vitest'

vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')

// The folder of the packed extension 3.0.0, the one with `dist/`.
const extensionDir = process.env.MAGICPOT_KT_PANEL_TEST_EXTENSION

type State = {
  url: string
  origin: string
  files: string
  endpoint: string
  port: number
  requests: { method: string; url: string; token?: string }[]
  connections: number[]
  incoming: string[]
  notices: unknown[]
  opened: string[]
  consoleMessages: { level: string; message: string }[]
  navigations: { url: string; blocked: boolean }[]
}

/**
 * An empty user folder in which a KohakuTerrarium of the user seems to run: every file by which
 * one is found, all naming a server that must never be visited.
 */
async function usersFolder(root: string) {
  let visits = 0
  const decoy = http.createServer((_req, res) => void res.writeHead(404).end())
  decoy.on('connection', () => (visits += 1))
  await new Promise<void>((resolve) => decoy.listen(0, '127.0.0.1', resolve))
  const port = (decoy.address() as AddressInfo).port
  const home = path.join(root, 'user')
  const config = path.join(home, '.kohakuterrarium')
  for (const folder of [
    path.join(home, 'AppData', 'Local'),
    path.join(home, 'AppData', 'Roaming'),
    path.join(config, 'run'),
    path.join(config, 'remote-access'),
    path.join(config, 'runtime', 'host-api')
  ])
    await fsp.mkdir(folder, { recursive: true })
  await fsp.writeFile(
    path.join(config, 'run', 'web.json'),
    JSON.stringify({ bound: true, url: `http://127.0.0.1:${port}`, pid: process.pid })
  )
  await fsp.writeFile(path.join(config, 'remote-access', 'control.key'), 'the users key')
  await fsp.writeFile(path.join(config, 'runtime', 'host-api', `${process.pid}-${port}`), '')
  return {
    env: {
      USERPROFILE: home,
      HOME: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local')
    },
    visits: () => visits,
    close: () => new Promise<void>((resolve) => decoy.close(() => resolve()))
  }
}

it.runIf(extensionDir)(
  'shows the page of the unchanged extension 3.0.0 in the sandboxed frame',
  async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kt-panel-electron-'))
    const entry = path.join(root, 'harness.cjs')
    let application: ElectronApplication | undefined
    let user: Awaited<ReturnType<typeof usersFolder>> | undefined
    try {
      user = await usersFolder(root)
      for (const [source, outfile] of [
        ['./electronHarness.mjs', entry],
        ['../../preload/subFrame.ts', path.join(root, 'subFrame.cjs')]
      ])
        await build({
          entryPoints: [fileURLToPath(new URL(source!, import.meta.url))],
          outfile,
          bundle: true,
          platform: 'node',
          format: 'cjs',
          external: ['electron'],
          logLevel: 'silent'
        })
      const env: Record<string, string> = {}
      const dropped = ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'KT_CONFIG_DIR', 'KT_SERVER_RUN_DIR']
      for (const [name, value] of Object.entries(process.env))
        if (value !== undefined && !dropped.includes(name)) env[name] = value
      Object.assign(env, user.env, {
        MAGICPOT_STORAGE_ROOT: root,
        MAGICPOT_KT_PANEL_TEST_EXTENSION: extensionDir!
      })
      application = await _electron.launch({ args: [entry], env, timeout: 30000 })
      const page = await application.firstWindow()
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      const state = () =>
        application!.evaluate(() => {
          const smoke = (globalThis as unknown as { ktPanelSmoke?: Record<string, unknown> })
            .ktPanelSmoke
          if (!smoke) return undefined
          const { finish: _finish, ...rest } = smoke
          return rest
        }) as Promise<State | undefined>
      await expect.poll(state, { timeout: 30000 }).toBeTruthy()
      const initial = (await state())!
      const panelFrame = () => page.frames().find((frame) => frame.url() === initial.url)
      await expect.poll(panelFrame, { timeout: 20000 }).toBeTruthy()
      const panel = panelFrame()!
      await new Promise((resolve) => setTimeout(resolve, 8000))

      const seen = await panel.evaluate(() => ({
        address: location.href,
        origin: location.origin,
        drawn: document.querySelector('#app')?.innerHTML.length ?? 0,
        text: document.body.innerText.slice(0, 600),
        classes: document.body.className,
        theme: document.documentElement.style.getPropertyValue('--vscode-editor-background'),
        styles: Array.from(document.styleSheets, (sheet) => sheet.href).filter(Boolean),
        images: Array.from(document.images, (image) => ({
          loaded: image.complete && image.naturalWidth > 0,
          source: image.src.slice(0, 60)
        }))
      }))
      const booted = (await state())!
      const blocked = booted.consoleMessages.filter(({ message }) =>
        // The last two are what Chromium says of a string that was not let through as a script.
        /CORS policy|Content Security Policy|Refused to|Failed to load module|net::ERR|requires 'Trusted|TrustedTypePolicy/.test(
          message
        )
      )
      const apiRequests = [
        ...new Set(
          booted.requests
            .filter((request) => request.url !== '/ordinary')
            .map((request) => `${request.method} ${request.url.split('?')[0]}`)
        )
      ].sort()
      console.log(
        JSON.stringify(
          {
            seen,
            blocked,
            errors,
            apiRequests,
            notices: booted.notices,
            asked: booted.incoming.length
          },
          null,
          2
        )
      )
      const shot = process.env.MAGICPOT_KT_PANEL_TEST_SHOT
      if (shot) {
        const png = await application.evaluate(async ({ BrowserWindow }) =>
          (await BrowserWindow.getAllWindows()[0]!.webContents.capturePage())
            .toPNG()
            .toString('base64')
        )
        await fsp.writeFile(shot, Buffer.from(png, 'base64'))
      }

      expect(seen.origin).toBe(initial.origin)
      // The page itself has drawn: its own scripts, loaded from the files' origin, ran.
      expect(seen.drawn).toBeGreaterThan(200)
      expect(seen.classes).toContain('vscode-dark')
      expect(seen.theme).toBe('#123456')
      expect(seen.styles.some((href) => href!.startsWith(initial.files))).toBe(true)
      expect(blocked).toEqual([])
      // What the page asks of its server arrives at the gateway, with the token.
      expect(booted.incoming.filter((kind) => kind === 'fetch').length).toBeGreaterThan(0)
      expect(
        booted.requests
          .filter((request) => request.url !== '/ordinary')
          .every((request) => request.token === 'smoke-panel-token')
      ).toBe(true)

      // The page hands a link to the extension, which has the system's browser open it.
      await panel.evaluate((endpoint) => {
        const anchor = document.createElement('a')
        anchor.href = `${endpoint}/outside`
        document.body.append(anchor)
        anchor.click()
      }, initial.endpoint)
      await expect
        .poll(async () => (await state())!.opened)
        .toEqual([`${initial.endpoint}/outside`])
      // Nor can a script take the panel's frame elsewhere.
      await panel.evaluate((endpoint) => {
        location.href = `${endpoint}/outside`
      }, initial.endpoint)
      await expect
        .poll(async () => (await state())!.navigations)
        .toEqual(expect.arrayContaining([{ url: `${initial.endpoint}/outside`, blocked: true }]))
      expect(panel.url()).toBe(initial.url)
      expect((await state())!.requests.some((request) => request.url === '/outside')).toBe(false)

      // An app of a creature is a document the page writes into a frame of its own.
      await panel.evaluate(() => {
        const frame = document.createElement('iframe')
        frame.sandbox.add('allow-scripts')
        frame.src = 'data:text/html,<p>app of a creature</p>'
        document.body.append(frame)
      })
      await expect
        .poll(() => page.frames().some((frame) => frame.url().startsWith('data:text/html')))
        .toBe(true)

      // Nothing but the gateway was ever reached, and the user's own KohakuTerrarium never.
      const last = (await state())!
      expect(new Set(last.connections.filter((port) => port > 0))).toEqual(new Set([initial.port]))
      expect(user.visits()).toBe(0)
      await application.evaluate(async () => {
        const smoke = globalThis as unknown as { ktPanelSmoke: { finish(): Promise<void> } }
        await smoke.ktPanelSmoke.finish()
      })
    } finally {
      if (application) await application.close()
      await user?.close()
      await fsp.rm(root, { recursive: true, force: true })
    }
  },
  120000
)
