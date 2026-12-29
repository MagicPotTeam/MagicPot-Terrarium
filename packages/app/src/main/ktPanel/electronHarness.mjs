// Test-only entry, bundled into an isolated temporary directory by panel.smoke.test.ts.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { protocol, app, BrowserWindow, ipcMain } from 'electron'
import { WebSocketServer } from 'ws'
import { startKtPanelHost } from './extensionHost.ts'
import {
  KT_PANEL_PRIVILEGES,
  KT_PANEL_SCHEME,
  openKtPanelSite,
  registerKtPanelProtocol
} from './panelProtocol.ts'
import { installKtPanelFrameNavigation } from './frameNavigation.ts'

const TOKEN = 'smoke-panel-token'
const root = process.env.MAGICPOT_STORAGE_ROOT
const extensionDir = process.env.MAGICPOT_KT_PANEL_TEST_EXTENSION
if (!root || !extensionDir)
  throw new Error('The panel smoke needs explicit private storage and extension roots')
for (const name of ['userData', 'sessionData', 'logs']) {
  const folder = path.join(root, name)
  fs.mkdirSync(folder, { recursive: true })
  app.setPath(name, folder)
}
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: KT_PANEL_SCHEME, privileges: KT_PANEL_PRIVILEGES }])

// Every connection the main process opens, so that the test can tell where the extension went.
const connections = []
const connect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  connections.push(Number(typeof first === 'object' && first ? first.port : first))
  return Reflect.apply(connect, this, args)
}

const CAPABILITIES = {
  schema: 1,
  auth: {
    host_token: { enabled: true, loopback_bypass: false },
    admin_token: { enabled: false },
    multi_user: { enabled: false }
  }
}

async function run() {
  await app.whenReady()
  registerKtPanelProtocol()
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, token: req.headers['x-kt-host-token'] })
    const address = req.url.split('?')[0]
    if (address === '/ordinary' || address === '/outside') {
      res.setHeader('Content-Type', 'text/html')
      return res.end(`<!doctype html><title>${address}</title><body>test document</body>`)
    }
    if (req.headers['x-kt-host-token'] !== TOKEN) return res.writeHead(401).end('{}')
    res.setHeader('Content-Type', 'application/json')
    if (address === '/api/auth/capabilities') return res.end(JSON.stringify(CAPABILITIES))
    if (address === '/api/catalog/server-info/diagnostics')
      return res.end(
        JSON.stringify({
          version: '2.3.0',
          daemon: { pid: process.pid, mode: 'foreground' },
          platform: { raw: process.platform }
        })
      )
    res.writeHead(404).end('{"detail":"Not in this fake"}')
  })
  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    requests.push({ method: 'WS', url: req.url, token: req.headers['x-kt-host-token'] })
    if (req.headers['x-kt-host-token'] !== TOKEN) return socket.destroy()
    sockets.handleUpgrade(req, socket, head, () => {})
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  if ([8001, 8021].includes(port)) throw new Error('Forbidden test port')
  const endpoint = `http://127.0.0.1:${port}`

  const storage = path.join(root, 'panel')
  const workDir = path.join(root, 'work')
  await fsp.mkdir(path.join(storage, 'media'), { recursive: true })
  await fsp.mkdir(workDir, { recursive: true })
  const site = openKtPanelSite({
    roots: [
      path.join(extensionDir, 'dist'),
      path.join(extensionDir, 'media'),
      path.join(storage, 'media')
    ],
    key: 'smoke-project'
  })
  const origin = site.url.replace(/\/$/, '')

  // As in the application: the page's window talks to main over IPC, which keeps bytes as bytes,
  // and the frames inside get what preload/subFrame.ts does to them (the test builds it into
  // `subFrame.cjs`). Without that the page could write nothing: its document asks for trusted
  // scripts.
  const preload = path.join(root, 'preload.cjs')
  await fsp.writeFile(
    preload,
    `if (process.isMainFrame) {
  const { contextBridge, ipcRenderer } = require('electron')
  contextBridge.exposeInMainWorld('panelSmoke', {
    toMain: (message) => ipcRenderer.send('from-page', message),
    onPage: (listener) => ipcRenderer.on('to-page', (_event, message) => listener(message))
  })
} else require(${JSON.stringify(path.join(root, 'subFrame.cjs'))}).lockDownSubFrame()`
  )
  const window = new BrowserWindow({
    width: 900,
    height: 700,
    show: false,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      nodeIntegrationInSubFrames: true,
      backgroundThrottling: false
    }
  })
  installKtPanelFrameNavigation(window.webContents)
  const navigations = []
  for (const event of ['will-frame-navigate', 'will-redirect']) {
    window.webContents.on(event, (details) => {
      navigations.push({ url: details.url, blocked: details.defaultPrevented })
    })
  }
  const consoleMessages = []
  window.webContents.on('console-message', (details) =>
    consoleMessages.push({ level: details.level, message: details.message })
  )

  const incoming = []
  const notices = []
  const opened = []
  const host = await startKtPanelHost({
    extensionDir,
    storageDir: storage,
    gateway: { endpoint, token: TOKEN, creaturePath: '/smoke-creature' },
    workDir,
    language: 'zh-CN',
    theme: {
      dark: true,
      variables: { '--vscode-editor-background': '#123456', '--vscode-foreground': '#eeeeee' }
    },
    asset: site.asset,
    assetSource: site.assetSource,
    setHtml: site.setHtml,
    post: (message) => {
      if (!window.isDestroyed()) window.webContents.send('to-page', message)
    },
    ui: {
      confirm: async () => undefined,
      notify: (level, message) => notices.push({ level, message }),
      openExternal: async (url) => {
        opened.push(url)
        return true
      },
      writeClipboard: async () => undefined,
      saveFile: async () => undefined
    }
  })
  site.setHtml(host.html)
  ipcMain.on('from-page', (event, message) => {
    if (event.senderFrame !== window.webContents.mainFrame) return
    incoming.push(message?.kt)
    host.receive(message)
  })

  const parent = path.join(root, 'parent.html')
  await fsp.writeFile(
    parent,
    `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">
<iframe id="panel" sandbox="allow-scripts allow-same-origin allow-forms" style="width:420px;height:660px;border:0"></iframe>
<iframe id="ordinary" style="width:100px;height:100px" src="${endpoint}/ordinary"></iframe>
<script>
const frame = document.querySelector('#panel')
window.addEventListener('message', (event) => {
  if (event.source !== frame.contentWindow || event.origin !== '${origin}') return
  if (event.data?.type === 'kt-panel') window.panelSmoke.toMain(event.data.message)
})
window.panelSmoke.onPage((message) => frame.contentWindow.postMessage(message, '${origin}'))
frame.src = '${site.url}'
</script></body></html>`
  )

  globalThis.ktPanelSmoke = {
    url: site.url,
    origin,
    files: site.assetSource,
    endpoint,
    port,
    requests,
    connections,
    incoming,
    notices,
    opened,
    consoleMessages,
    navigations,
    async finish() {
      site.close()
      await host.dispose()
      for (const client of sockets.clients) client.terminate()
      await new Promise((resolve) => sockets.close(() => resolve()))
      server.closeAllConnections()
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }
  await window.loadFile(parent)
}

run().catch((error) => {
  console.error(error)
  app.exit(1)
})
