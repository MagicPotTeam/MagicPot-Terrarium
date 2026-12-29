import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import childProcess from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import { addKtPanelBridge, startKtPanelHost, type KtPanelHostOptions } from './extensionHost'

vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')

// The folder of the packed extension 3.0.0, the one with `dist/`.
const extensionDir = process.env.MAGICPOT_KT_PANEL_TEST_EXTENSION
const TOKEN = 'test-panel-token'
const cleanups: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function temporaryFolder(): Promise<string> {
  const folder = await fsp.realpath(await fsp.mkdtemp(path.join(tmpdir(), 'kt-host-')))
  cleanups.push(() => fsp.rm(folder, { recursive: true, force: true }))
  return folder
}

type Posted = Record<string, unknown> & { kt?: string; type?: string; id?: number }

function options(extension: string, storage: string, endpoint = 'http://127.0.0.1:43219') {
  const posted: Posted[] = []
  const value = {
    extensionDir: extension,
    storageDir: storage,
    gateway: { endpoint, token: TOKEN, creaturePath: '/magicpot/creature.json' },
    workDir: path.join(storage, 'work'),
    language: 'zh-CN',
    theme: { dark: true, variables: { '--vscode-editor-background': '#123456' } },
    asset: (file: string) =>
      `kt-panel://test.files/0/${path.relative(path.join(extension, 'dist'), file).replace(/\\/g, '/')}`,
    assetSource: 'kt-panel://test.files',
    post: (message: unknown) => void posted.push(message as Posted),
    setHtml: vi.fn<(html: string) => void>(),
    ui: {
      confirm: vi.fn(async () => undefined),
      notify: vi.fn(),
      openExternal: vi.fn(async () => true),
      writeClipboard: vi.fn(async () => {}),
      saveFile: vi.fn(async (): Promise<string | undefined> => undefined),
      openFile: vi.fn(async () => true)
    }
  } satisfies KtPanelHostOptions
  return { value, posted }
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return (server.address() as net.AddressInfo).port
}

/** A KohakuTerrarium as far as the extension asks, behind a token. */
async function fakeKt() {
  const requests: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = []
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks).toString()
    requests.push({ path: req.url!, headers: req.headers, body })
    if (req.headers['x-kt-host-token'] !== TOKEN) return void res.writeHead(401).end()
    const json = (value: unknown) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (req.url === '/api/auth/capabilities')
      return void json({
        schema: 1,
        auth: {
          host_token: { enabled: true, loopback_bypass: false },
          admin_token: { enabled: false },
          multi_user: { enabled: false }
        }
      })
    if (req.url === '/api/catalog/server-info/diagnostics')
      return void json({
        version: '2.3.0',
        daemon: { pid: process.pid, mode: 'foreground' },
        platform: { raw: process.platform }
      })
    if (req.url === '/api/echo') return void res.writeHead(201, { 'set-cookie': 'a=1' }).end(body)
    res.writeHead(404).end()
  })
  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    requests.push({ path: req.url!, headers: req.headers, body: '' })
    if (req.headers['x-kt-host-token'] !== TOKEN) return void socket.destroy()
    sockets.handleUpgrade(req, socket, head, (client) =>
      client.on('message', (data) => client.send(data.toString()))
    )
  })
  const port = await listen(server)
  cleanups.push(() => {
    for (const client of sockets.clients) client.terminate()
  })
  return { port, endpoint: `http://127.0.0.1:${port}`, requests }
}

/** The files by which a user's own KohakuTerrarium is found, all naming a server that must stay alone. */
async function usersOwnKt() {
  let visits = 0
  const server = http.createServer((_req, res) => {
    visits += 1
    res.writeHead(404).end()
  })
  server.on('connection', () => (visits += 1))
  const port = await listen(server)
  const home = await temporaryFolder()
  const config = path.join(home, '.kohakuterrarium')
  for (const folder of ['run', 'remote-access', path.join('runtime', 'host-api')])
    await fsp.mkdir(path.join(config, folder), { recursive: true })
  await fsp.writeFile(
    path.join(config, 'run', 'web.json'),
    JSON.stringify({ bound: true, url: `http://127.0.0.1:${port}`, pid: process.pid })
  )
  await fsp.writeFile(path.join(config, 'remote-access', 'control.key'), 'the users key')
  await fsp.writeFile(path.join(config, 'runtime', 'host-api', `${process.pid}-${port}`), '')
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('HOME', home)
  vi.stubEnv('KT_CONFIG_DIR', config)
  vi.stubEnv('KT_SERVER_RUN_DIR', path.join(config, 'run'))
  return { port, home, visits: () => visits }
}

it.each([
  'http://127.0.0.1:8001',
  'http://127.0.0.1:8021',
  'http://localhost:4000',
  'https://127.0.0.1:4000',
  'http://127.0.0.1:4000/other'
])('rejects a non-gateway endpoint before loading any plugin: %s', async (endpoint) => {
  await expect(
    startKtPanelHost(options('missing-extension', 'unused-storage', endpoint).value)
  ).rejects.toThrow('own loopback gateway')
})

describe.runIf(extensionDir)('the unchanged extension 3.0.0 with a fake gateway', () => {
  async function start() {
    const kt = await fakeKt()
    const own = await usersOwnKt()
    const storage = await temporaryFolder()
    await fsp.mkdir(path.join(storage, 'work'))
    const connections: number[] = []
    const connect = net.Socket.prototype.connect
    vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (
      this: net.Socket,
      ...args: unknown[]
    ) {
      const first = Array.isArray(args[0]) ? args[0][0] : args[0]
      const port = Number(
        typeof first === 'object' && first ? (first as net.TcpSocketConnectOpts).port : first
      )
      connections.push(port)
      if (port !== kt.port) throw new Error('TEST blocked an unexpected connection')
      return Reflect.apply(connect, this, args)
    })
    const touched: string[] = []
    for (const name of ['readFile', 'readdir', 'stat', 'access', 'open'] as const) {
      const real = fsp[name] as (...args: unknown[]) => unknown
      vi.spyOn(fsp, name).mockImplementation(((file: unknown, ...args: unknown[]) => {
        touched.push(String(file))
        return real.call(fsp, file, ...args)
      }) as never)
    }
    const spawned = vi.spyOn(childProcess, 'spawn')
    const panel = options(extensionDir!, storage, kt.endpoint)
    const host = await startKtPanelHost(panel.value)
    cleanups.push(() => host.dispose())
    const found = async (wanted: Partial<Posted>): Promise<Posted> => {
      const match = (message: Posted) =>
        Object.entries(wanted).every(([key, value]) => message[key] === value)
      await vi.waitFor(() => expect(panel.posted.some(match)).toBe(true), { timeout: 5000 })
      return panel.posted.find(match)!
    }
    return { kt, own, storage, connections, touched, spawned, host, found, ...panel }
  }

  it('shows its page through the gateway only and never looks for the users own KohakuTerrarium', async () => {
    const { kt, own, connections, touched, host, value } = await start()
    expect(host.html.indexOf('acquireVsCodeApi')).toBeGreaterThan(0)
    expect(host.html.indexOf('acquireVsCodeApi')).toBeLessThan(
      host.html.indexOf('kt-panel://test.files/0/bridge.js')
    )
    expect(host.html).toContain('kt-panel://test.files/0/page/assets/')
    const told = JSON.parse(/id="kt-editor">(.*?)<\/script>/.exec(host.html)![1]!)
    expect(told).toMatchObject({
      server: kt.endpoint,
      here: true,
      app: '',
      language: 'zh-CN',
      folder: value.workDir,
      versions: { kt: '2.3.0' }
    })
    expect(host.html).not.toContain(TOKEN)
    expect(kt.requests.every((request) => request.headers['x-kt-host-token'] === TOKEN)).toBe(true)
    expect(new Set(connections)).toEqual(new Set([kt.port]))
    expect(own.visits()).toBe(0)
    expect(touched.filter((file) => file.startsWith(own.home))).toEqual([])
  })

  it('carries requests and sockets of the page to the gateway and nowhere else', async () => {
    const { kt, own, connections, host, found, posted } = await start()
    host.receive({
      kt: 'fetch',
      id: 1,
      url: '/api/echo',
      method: 'POST',
      headers: [
        ['X-KT-Host-Token', 'from the page'],
        ['cookie', 'x=1']
      ],
      body: new TextEncoder().encode('bytes of the page').buffer
    })
    await found({ kt: 'end', id: 1 })
    expect(await found({ kt: 'head', id: 1 })).toMatchObject({ status: 201 })
    const part = await found({ kt: 'part', id: 1 })
    expect(new TextDecoder().decode(part.data as ArrayBuffer)).toBe('bytes of the page')
    const sent = kt.requests.find((request) => request.path === '/api/echo')!
    expect(sent.headers['x-kt-host-token']).toBe(TOKEN)
    expect(sent.headers.cookie).toBeUndefined()

    host.receive({ kt: 'socket', id: 2, url: '/ws/echo', protocols: [] })
    await found({ kt: 'opened', id: 2 })
    host.receive({ kt: 'say', id: 2, data: 'hello' })
    expect(await found({ kt: 'heard', id: 2 })).toMatchObject({ data: 'hello' })
    host.receive({ kt: 'hang', id: 2, code: 1000 })
    await found({ kt: 'closed', id: 2 })

    let id = 2
    for (const port of [own.port, 8001, 8021]) {
      host.receive({ kt: 'fetch', id: ++id, url: `http://127.0.0.1:${port}/api/x`, method: 'GET' })
      await found({ kt: 'fail', id })
      host.receive({ kt: 'socket', id: ++id, url: `ws://127.0.0.1:${port}/ws`, protocols: [] })
      await found({ kt: 'closed', id })
    }
    expect(new Set(connections)).toEqual(new Set([kt.port]))
    expect(own.visits()).toBe(0)
    const before = posted.length
    await host.dispose()
    host.receive({ kt: 'fetch', id: 99, url: '/api/echo', method: 'GET' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(posted).toHaveLength(before)
  })

  it('starts no KohakuTerrarium and keeps its address, whatever the page presses', async () => {
    const { own, spawned, host, value, found, connections, kt } = await start()
    // The page asks for a start whatever the address is: `kt serve start` in the original.
    host.receive({ kt: 'start' })
    await vi.waitFor(() => expect(value.setHtml).toHaveBeenCalled())
    const note = value.setHtml.mock.calls.at(-1)![0]
    expect(note).toContain('data-id="address"')
    expect(note).toContain('data-id="automatic"')
    expect(note).toContain(kt.endpoint)
    expect(note).toContain('acquireVsCodeApi = () =>')
    await found({ type: 'kt-panel-reload' })
    for (const button of ['address', 'automatic']) host.receive({ kt: button })
    await vi.waitFor(() =>
      expect(
        value.ui.notify.mock.calls.filter(([, text]) => text.includes('managed by MagicPot'))
      ).toHaveLength(2)
    )
    value.setHtml.mockClear()
    host.receive({ kt: 'reload' })
    await vi.waitFor(() => expect(value.setHtml.mock.calls.at(-1)?.[0]).toContain('/0/bridge.js'))
    expect(spawned).not.toHaveBeenCalled()
    expect(new Set(connections)).toEqual(new Set([kt.port]))
    expect(own.visits()).toBe(0)
  })

  it('opens only documents and pictures with the system, and leaves the rest to the page', async () => {
    const { host, value, storage, found, touched } = await start()
    const work = path.join(storage, 'work')
    for (const name of ['report.pdf', 'shot.PNG', 'tool.exe', 'run.py', 'page.html', 'icon.svg'])
      await fsp.writeFile(path.join(work, name), 'x')
    let id = 0
    const shown = async (file: string) => {
      host.receive({ kt: 'show-file', id: ++id, path: file, line: 3, endLine: 4 })
      return (await found({ kt: 'answer', id })).value
    }
    expect(await shown(path.join(work, 'report.pdf'))).toBe(true)
    expect(await shown(path.join(work, 'shot.PNG'))).toBe(true)
    expect(value.ui.openFile.mock.calls).toEqual([
      [path.join(work, 'report.pdf')],
      [path.join(work, 'shot.PNG')]
    ])
    for (const name of ['tool.exe', 'run.py', 'page.html', 'icon.svg', 'missing.pdf', '.'])
      expect(await shown(path.join(work, name)), name).toBe(false)
    expect(await shown(`${path.join(work, 'tool.exe')}:note.txt`)).toBe(false)
    expect(await shown('\\\\127.0.0.1\\share\\leak.pdf')).toBe(false)
    expect(touched.some((file) => file.includes('leak.pdf'))).toBe(false)
    expect(value.ui.openFile).toHaveBeenCalledTimes(2)
  })

  it('opens a document behind a folder link of the project by where the link ends, on this computer', async () => {
    const { host, value, storage, found } = await start()
    const work = path.join(storage, 'work')
    const elsewhere = path.join(storage, 'elsewhere')
    await fsp.mkdir(elsewhere)
    await fsp.writeFile(path.join(elsewhere, 'note.txt'), 'x')
    // A junction needs no privilege on Windows, unlike a link to a file.
    await fsp.symlink(elsewhere, path.join(work, 'link'), 'junction')
    host.receive({
      kt: 'show-file',
      id: 1,
      path: path.join(work, 'link', 'note.txt'),
      line: 3,
      endLine: 4
    })
    expect((await found({ kt: 'answer', id: 1 })).value).toBe(true)
    expect(value.ui.openFile.mock.calls).toEqual([[path.join(elsewhere, 'note.txt')]])
  })

  it('saves where the user chooses, and says once that there are no tabs', async () => {
    const { host, value, storage } = await start()
    const target = path.join(storage, 'saved.txt')
    value.ui.saveFile.mockResolvedValue(target)
    host.receive({ kt: 'save', name: 'a.txt', data: new TextEncoder().encode('kept').buffer })
    await vi.waitFor(async () => expect(await fsp.readFile(target, 'utf8')).toBe('kept'))
    host.receive({ kt: 'show-html', title: 'app', html: '<p>app</p>' })
    await vi.waitFor(() => expect(value.ui.notify).toHaveBeenCalledTimes(1))
    expect(value.ui.notify.mock.calls[0]![0]).toBe('info')
  })

  it('speaks the language of MagicPot when the gateway does not answer', async () => {
    const storage = await temporaryFolder()
    const server = http.createServer((_req, res) => void res.writeHead(503).end())
    const port = await listen(server)
    const host = await startKtPanelHost(
      options(extensionDir!, storage, `http://127.0.0.1:${port}`).value
    )
    cleanups.push(() => host.dispose())
    const texts = JSON.parse(
      await fsp.readFile(path.join(extensionDir!, 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8')
    )
    expect(host.html).toContain(texts['Try Again'])
    expect(host.html).toContain('data-id="reload"')
  })
})

/** An extension of a few lines, for what the real one does not do. */
async function stub(body: string) {
  const root = await temporaryFolder()
  await fsp.mkdir(path.join(root, 'dist'))
  await fsp.writeFile(path.join(root, 'dist', 'extension.cjs'), body)
  return options(root, path.join(root, 'storage'))
}

it('names a missing VS Code API and drops what comes after disposal', async () => {
  const panel = await stub(`
    const vscode = require('vscode');
    exports.activate = () => {
      vscode.window.registerWebviewViewProvider('kohakuterrarium.chat', { resolveWebviewView(view) {
        view.webview.html = '<html><head></head><body></body></html>';
        view.webview.onDidReceiveMessage(async message => {
          if (message.kt === 'missing') vscode.window.missingApi();
          else {
            await vscode.window.showWarningMessage('delayed', 'Yes');
            view.webview.postMessage({ kt: 'late' });
          }
        });
      }});
    };
    exports.deactivate = () => {};
  `)
  let release: (() => void) | undefined
  panel.value.ui.confirm.mockImplementation(
    () => new Promise<undefined>((resolve) => (release = () => resolve(undefined)))
  )
  const host = await startKtPanelHost(panel.value)
  cleanups.push(() => host.dispose())
  host.receive({ kt: 'missing' })
  await vi.waitFor(() =>
    expect(panel.value.ui.notify).toHaveBeenCalledWith(
      'error',
      'KT panel does not support window.missingApi'
    )
  )
  host.receive({ kt: 'later' })
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  await host.dispose()
  release!()
  await Promise.resolve()
  expect(panel.posted).toHaveLength(0)
})

it.each(['child_process', 'node:net', './other.cjs', 'electron', 'node:worker_threads'])(
  'rejects a module that is not on the list, by name: %s',
  async (id) => {
    const panel = await stub(`require(${JSON.stringify(id)});`)
    await expect(startKtPanelHost(panel.value)).rejects.toThrow(`cannot require module "${id}"`)
  }
)

it.each([
  [`require('net').connect({host:'127.0.0.1', port:8001})`, 'outside its gateway'],
  [`require('net').connect({host:'127.0.0.1', port:8021})`, 'outside its gateway'],
  [`require('net').connect({path:'a-pipe'})`, 'outside its gateway'],
  [`require('tls').connect({host:'127.0.0.1', port:43219})`, 'does not support TLS sockets'],
  [`require('node:child_process').spawn('kt', ['serve'])`, 'does not start KohakuTerrarium'],
  [`require('node:http').request('http://127.0.0.1:8001/')`, 'outside its gateway'],
  [`process.kill(1, 'SIGTERM')`, 'does not end processes']
])('refuses %s', async (statement, error) => {
  const panel = await stub(statement)
  const connect = vi.spyOn(net, 'connect').mockImplementation(() => {
    throw new Error('TEST must not make a connection')
  })
  await expect(startKtPanelHost(panel.value)).rejects.toThrow(error)
  expect(connect).not.toHaveBeenCalled()
})

it('gives the extension an environment without the users', async () => {
  vi.stubEnv('KT_CONFIG_DIR', 'the users folder')
  vi.stubEnv('PATH', 'the users path')
  vi.stubEnv('OPENAI_API_KEY', 'the users key')
  const panel = await stub(`
    const os = require('node:os');
    throw new Error(JSON.stringify([Object.keys(process.env).sort(), process.env.PATH, process.env.KT_CONFIG_DIR, os.homedir()]));
  `)
  const nowhere = path.join(panel.value.storageDir, 'no-kohakuterrarium')
  await expect(startKtPanelHost(panel.value)).rejects.toThrow(
    JSON.stringify([
      ['HOME', 'KT_CONFIG_DIR', 'KT_SERVER_RUN_DIR', 'LOCALAPPDATA', 'PATH'],
      '',
      nowhere,
      nowhere
    ])
  )
})

it('puts its script before those of the page and escapes the theme', () => {
  const page = addKtPanelBridge('<html><head><script src="x.js"></script></head></html>', {
    dark: false,
    variables: { '--vscode-font-family': '</script><b>' }
  })
  expect(page.indexOf('acquireVsCodeApi')).toBeLessThan(page.indexOf('x.js'))
  expect(page).not.toContain('</script><b>')
  expect(() => addKtPanelBridge('<p>no head</p>', { dark: true, variables: {} })).toThrow(
    'Unsupported'
  )
})
