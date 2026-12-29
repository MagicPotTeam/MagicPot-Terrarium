import fsp from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')

const { protocolHandle } = vi.hoisted(() => ({ protocolHandle: vi.fn() }))
vi.mock('electron', () => ({ protocol: { handle: protocolHandle } }))

import {
  _resetKtPanelProtocolForTest,
  isKtPanelDocumentUrl,
  openKtPanelSite,
  registerKtPanelProtocol
} from './panelProtocol'

describe('kt-panel protocol', () => {
  let root: string
  let dist: string
  let media: string
  let outside: string
  let handler: (request: Request) => Promise<Response>

  beforeEach(async () => {
    _resetKtPanelProtocolForTest()
    protocolHandle.mockReset()
    root = await fsp.mkdtemp(path.join(tmpdir(), 'kt-panel-protocol-'))
    dist = path.join(root, 'dist')
    media = path.join(root, 'media')
    outside = path.join(root, 'outside')
    for (const folder of [path.join(dist, 'page', 'assets'), media, outside])
      await fsp.mkdir(folder, { recursive: true })
    await fsp.writeFile(path.join(dist, 'page', 'assets', 'app one.js'), 'import "./two.js"')
    await fsp.writeFile(path.join(dist, 'page', 'assets', 'two.js'), 'export default 2')
    await fsp.writeFile(path.join(media, 'kohaku-icon.png'), Buffer.from([137, 80, 78, 71]))
    await fsp.writeFile(path.join(outside, 'secret.txt'), 'not for the panel')
    // A directory junction needs no privilege on Windows, unlike a link to a file.
    await fsp.symlink(outside, path.join(dist, 'escape'), 'junction')
    registerKtPanelProtocol()
    handler = protocolHandle.mock.calls[0][1] as (request: Request) => Promise<Response>
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fsp.rm(root, { recursive: true, force: true })
  })

  const get = (url: string, method = 'GET') => handler(new Request(url, { method }))
  const status = async (url: string) => (await get(url)).status

  it('serves files by their path, from an origin of their own that lets the page in', async () => {
    const site = openKtPanelSite({ roots: [dist, media] })
    const origin = site.url.slice(0, -1)
    const folder = site.asset(path.join(dist, 'page'))
    expect(folder).toBe(`${site.assetSource}/0/page`)
    expect(new URL(site.assetSource).hostname).not.toBe(new URL(site.url).hostname)
    const script = site.asset(path.join(dist, 'page', 'assets', 'app one.js'))
    expect(script).toBe(`${folder}/assets/app%20one.js`)

    const answer = await get(script)
    expect(await answer.text()).toBe('import "./two.js"')
    expect(answer.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(answer.headers.get('access-control-allow-origin')).toBe(origin)
    // What a module imports beside itself, and the query a build tool adds.
    expect(await (await get(new URL('./two.js?v=1', script).href)).text()).toBe('export default 2')
    const icon = await get(site.asset(path.join(media, 'kohaku-icon.png')))
    expect(icon.headers.get('content-type')).toBe('image/png')
    expect((await get(script, 'HEAD')).body).toBeNull()
    expect(await status(`${folder}/assets`)).toBe(404)
    expect(await status(`${folder}/missing.js`)).toBe(404)
    expect((await get(script, 'POST')).status).toBe(404)
  })

  it('serves the document of the page for every path of its own origin, and only that there', async () => {
    const site = openKtPanelSite({ roots: [dist] })
    expect(await status(site.url)).toBe(404)
    site.setHtml('<!doctype html>page')
    for (const address of [site.url, `${site.url}chat/one`, `${site.url}0/page/assets/two.js`])
      expect(await (await get(address)).text()).toBe('<!doctype html>page')
    expect(isKtPanelDocumentUrl(site.url)).toBe(true)
    expect(isKtPanelDocumentUrl(site.asset(path.join(dist, 'page', 'assets', 'two.js')))).toBe(
      false
    )
    expect(isKtPanelDocumentUrl('https://example.com/')).toBe(false)
  })

  it('asks every document for trusted scripts, and nothing else', async () => {
    const TRUSTED = "require-trusted-types-for 'script'"
    const site = openKtPanelSite({ roots: [dist] })
    site.setHtml('<!doctype html>page')
    const policy = async (address: string) =>
      (await get(address)).headers.get('content-security-policy')
    expect(await policy(site.url)).toBe(TRUSTED)
    for (const name of ['framed.html', 'framed.svg', 'code.js', 'style.css'])
      await fsp.writeFile(path.join(dist, name), 'x')
    expect(await policy(site.asset(path.join(dist, 'framed.html')))).toBe(TRUSTED)
    expect(await policy(site.asset(path.join(dist, 'framed.svg')))).toBe(TRUSTED)
    // A worker takes the rule of its own file, and has no policy that answers for it.
    expect(await policy(site.asset(path.join(dist, 'code.js')))).toBeNull()
    expect(await policy(site.asset(path.join(dist, 'style.css')))).toBeNull()
  })

  it('reaches nothing outside the roots', async () => {
    const site = openKtPanelSite({ roots: [dist] })
    const files = site.assetSource
    expect(() => site.asset(path.join(outside, 'secret.txt'))).toThrow('outside its roots')
    expect(() => site.asset(path.join(dist, '..', 'outside', 'secret.txt'))).toThrow(
      'outside its roots'
    )
    // A link inside a root that leads out of it.
    expect(await status(`${files}/0/escape/secret.txt`)).toBe(404)
    for (const suffix of [
      '0/../outside/secret.txt',
      '0/%2e%2e/outside/secret.txt',
      '0/%2e%2e%2foutside%2fsecret.txt',
      '0/..%5coutside%5csecret.txt',
      '0/page//assets/two.js',
      '0/page/assets/two.js%00',
      '0/C:/Windows/win.ini',
      '0/page/assets/two.js:stream',
      '1/two.js',
      'x/two.js',
      '0/%'
    ]) {
      // Chromium resolves dot segments before the request; the handler holds without that too.
      const request = { url: `${files}/${suffix}`, method: 'GET', headers: new Headers() }
      expect((await handler(request as Request)).status, suffix).toBe(404)
    }
  })

  it('is gone when closed, also for a request under way', async () => {
    const site = openKtPanelSite({ roots: [dist] })
    const other = openKtPanelSite({ roots: [dist] })
    const file = path.join(dist, 'page', 'assets', 'two.js')
    const url = site.asset(file)
    site.setHtml('first')
    other.setHtml('second')
    const realpath = fsp.realpath
    let release!: () => void
    const blocked = new Promise<void>((resolve) => (release = resolve))
    let entered!: () => void
    const started = new Promise<void>((resolve) => (entered = resolve))
    vi.spyOn(fsp, 'realpath').mockImplementation((async (target: string) => {
      if (String(target) === file) {
        entered()
        await blocked
      }
      return realpath(target)
    }) as typeof fsp.realpath)
    const pending = get(url)
    await started
    site.close()
    release()
    expect((await pending).status).toBe(404)
    expect(await status(site.url)).toBe(404)
    expect(isKtPanelDocumentUrl(site.url)).toBe(false)
    expect(() => site.setHtml('late')).toThrow('closed')
    expect(() => site.asset(file)).toThrow('outside its roots')
    expect(await (await get(other.url)).text()).toBe('second')
  })

  it('gives a panel with the same key the same origin, and another key another', async () => {
    const first = openKtPanelSite({ roots: [dist], key: 'project-1' })
    const another = openKtPanelSite({ roots: [dist], key: 'project-2' })
    expect(another.url).not.toBe(first.url)
    expect(openKtPanelSite({ roots: [dist] }).url).not.toBe(openKtPanelSite({ roots: [dist] }).url)
    const again = openKtPanelSite({ roots: [dist], key: 'project-1' })
    expect(again.url).toBe(first.url)
    expect(first.url).not.toContain('project')
    again.setHtml('new')
    // The panel that was there before closes late.
    first.close()
    expect(await (await get(again.url)).text()).toBe('new')
  })

  it('requires absolute roots and registers the handler once', () => {
    expect(() => openKtPanelSite({ roots: ['relative/dist'] })).toThrow('absolute file roots')
    registerKtPanelProtocol()
    registerKtPanelProtocol()
    expect(protocolHandle).toHaveBeenCalledTimes(1)
  })
})
