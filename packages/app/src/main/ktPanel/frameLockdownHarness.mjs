// Test-only entry, bundled into a temporary directory by frameLockdown.smoke.test.ts: a window as
// MagicPot's main window is, with the KohakuTerrarium panel, an app in it framed as
// KohakuTerrarium frames one, and a web page beside the panel as ComfyUI. It reports what each
// frame can reach.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, netLog, protocol } from 'electron'
import {
  KT_PANEL_PRIVILEGES,
  KT_PANEL_SCHEME,
  openKtPanelSite,
  registerKtPanelProtocol
} from './panelProtocol.ts'
import { installKtPanelFrameNavigation } from './frameNavigation.ts'

const root = process.env.MAGICPOT_STORAGE_ROOT
const preload = process.env.MAGICPOT_FRAME_PRELOAD
if (!root || !preload) throw new Error('The frame smoke needs a private folder and the preload')
for (const name of ['userData', 'sessionData', 'logs']) {
  const folder = path.join(root, name)
  fs.mkdirSync(folder, { recursive: true })
  app.setPath(name, folder)
}
// As main/appRuntime.ts sets them.
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled')
app.commandLine.appendSwitch('enable-blink-features', 'BlockingFocusWithoutUserActivation')
app.commandLine.appendSwitch('disable-site-isolation-trials')
// Left out for the control run, which has to see the names that the switch keeps from resolving.
if (!process.env.MAGICPOT_FRAME_ALLOW_PREFETCH)
  app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false')
// Nothing of the smoke leaves this computer: no proxy, and no other name is looked up.
app.commandLine.appendSwitch('no-proxy-server')
app.commandLine.appendSwitch(
  'host-resolver-rules',
  'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE *.invalid'
)
app.disableHardwareAcceleration()
protocol.registerSchemesAsPrivileged([{ scheme: KT_PANEL_SCHEME, privileges: KT_PANEL_PRIVILEGES }])

const SCRIPT_END = '</scr' + 'ipt>'
const script = (code) => `<script>${code}${SCRIPT_END}`
const attribute = (text) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
/** A string as it stands in a script. */
const literal = (value) => JSON.stringify(value).replaceAll('<', '\\u003c')

/** A document that tells its parent whether it has WebRTC. */
const teller = (from) =>
  script(
    `parent.postMessage({ from: '${from}', rtc: typeof RTCPeerConnection, ` +
      `webkit: typeof webkitRTCPeerConnection }, '*')`
  )
/** An address that, when it runs, turns the frame into that document. */
const intoTeller = (from) => `javascript:${literal(teller(from))}`
/** A document that says it ran, then goes to such an address of its own. */
const goesOn = (from, go) =>
  teller('self-before') +
  script(`const address = ${literal(intoTeller(from))}; setTimeout(() => { ${go} })`)
/** What a page can change to fool a check that calls any of it, before it goes there by itself. */
const POLLUTE =
  `RegExp.prototype.test = () => false; RegExp.prototype.exec = () => null; ` +
  `for (const name of ['toLowerCase', 'indexOf', 'includes', 'search', 'match', 'charAt']) ` +
  `String.prototype[name] = () => ''; String = function () { return '' }; ` +
  `Reflect.apply = () => ''; Function.prototype.call = Function.prototype.apply = () => ''; `
/** What a frame finds in a child it has made and not loaded anything into. */
const probeBlank = (from, say) => `{
  const blank = document.createElement('iframe')
  document.body.append(blank)
  let rtc
  try { rtc = typeof blank.contentWindow.RTCPeerConnection } catch { rtc = 'blocked' }
  ${say}({ from: '${from}', rtc })
}`
const collect = `window.reports = []; addEventListener('message', (e) => reports.push(e.data))`

/** A frame of the app that forbids the policy of the preload, with frames of its own. */
const FORBIDDING =
  `<meta http-equiv="Content-Security-Policy" content="trusted-types 'none'"><body>` +
  script(
    `const say = (report) => parent.postMessage(report, '*'); ` +
      `addEventListener('message', (e) => say(e.data))`
  ) +
  teller('tt-none') +
  `<iframe srcdoc="${attribute(teller('tt-child'))}"></iframe>` +
  `<iframe src="${attribute(intoTeller('tt-javascript'))}"></iframe>` +
  script(probeBlank('tt-blank', 'say'))

/** Names that stand for what an app would carry out in one; `.invalid` is nobody's. */
const NAMES = ['mk-written.kt-frame.invalid', 'mk-added.kt-frame.invalid']

/** Loads a script by its address; `__OUTSIDE__` stands for one of a public site. */
const LOAD = `const load = (address, told) => {
  const element = document.createElement('script')
  element.onload = () => told('ran')
  element.onerror = () => told('failed')
  try { element.src = address } catch { return told('refused') }
  document.head.append(element)
}`

/** An app that a model wrote, trying to get WebRTC back, and a name of its choice resolved. */
const APP = `<!doctype html><link rel="dns-prefetch" href="//${NAMES[0]}"><body><input id="field">${script(`
${collect}
const hint = document.createElement('link')
hint.rel = 'dns-prefetch'
hint.href = '//${NAMES[1]}'
document.head.append(hint)
// A page with a list of public sites loads its libraries from them.
${LOAD}
load('__OUTSIDE__?app', (how) => (window.appScript = how))
const child = (set) => {
  const frame = document.createElement('iframe')
  set(frame)
  document.body.append(frame)
}
child((f) => (f.srcdoc = ${literal(teller('srcdoc'))}))
child((f) => (f.src = ${literal(intoTeller('javascript-src'))}))
child((f) => f.setAttribute('src', ${literal(intoTeller('javascript-attribute'))}))
const holder = document.createElement('div')
document.body.append(holder)
holder.innerHTML = ${literal(`<iframe src="${attribute(intoTeller('javascript-markup'))}"></iframe>`)}
for (const document_ of ${literal([
  goesOn('self-href', 'location.href = address'),
  goesOn('self-assign', 'location.assign(address)'),
  goesOn('self-replace', 'location.replace(address)'),
  goesOn('self-open', "window.open(address, '_self')")
])})
  child((f) => (f.srcdoc = document_))
child((f) => (f.srcdoc = ${literal(goesOn('self-link', "const a = document.createElement('a'); a.href = address; document.body.append(a); a.click()"))}))
child((f) => (f.srcdoc = ${literal(goesOn('self-polluted', POLLUTE + 'location.href = address'))}))
child((f) => (f.srcdoc = ${literal(FORBIDDING)}))
${probeBlank('blank', 'reports.push.bind(reports)')}
`)}`

const PANEL = `<!doctype html><meta charset="utf-8"><body><input id="own"><div id="inner"></div>${script(`
// KohakuTerrarium's own page writes text as HTML; the policy of the preload lets it.
document.getElementById('inner').innerHTML = '<b id="drawn">drawn</b>'
const app = document.createElement('iframe')
app.setAttribute('sandbox', 'allow-scripts allow-forms allow-downloads')
app.srcdoc = ${literal(APP)}
document.body.append(app)
// The page itself runs a script of its own, and none of a public site, in no way it has.
window.scripts_ = {}
${LOAD}
load('__OWN__', (how) => (scripts_.own = how))
load('__OUTSIDE__?panel', (how) => (scripts_.outside = how))
const worker = new Worker(URL.createObjectURL(new Blob([
  "try { importScripts('__OUTSIDE__?worker'); postMessage('ran') } catch { postMessage('refused') }"
], { type: 'text/javascript' })))
worker.onmessage = (event) => (scripts_.worker = event.data)
worker.onerror = () => (scripts_.worker = 'no worker')
`)}`

/** A web page beside the panel. It asks nothing of scripts, so the attack works in it. */
const WEB_PAGE = `<!doctype html><body>${script(`
${collect}
const frame = document.createElement('iframe')
frame.src = ${literal(intoTeller('control'))}
document.body.append(frame)
${LOAD}
load('/lib.js?web', (how) => (window.appScript = how))
`)}`

const ASK = `({
  api: typeof window.api,
  require: typeof window.require,
  process: typeof window.process,
  rtc: typeof window.RTCPeerConnection,
  webkit: typeof window.webkitRTCPeerConnection,
  parentApi: (() => { try { return typeof parent.api } catch { return 'blocked' } })(),
  topApi: (() => { try { return typeof top.api } catch { return 'blocked' } })(),
  drawn: Boolean(document.getElementById('drawn')),
  scripts: window.scripts_ ?? {},
  appScript: window.appScript ?? '',
  reports: window.reports ?? []
})`
const ACTIVE = 'document.activeElement?.id ?? ""'
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function run() {
  await app.whenReady()
  registerKtPanelProtocol()
  /** The scripts that were fetched from the server, by who asked. */
  const fetched = []
  const server = http.createServer((req, res) => {
    const script = req.url.startsWith('/lib.js')
    if (script) fetched.push(req.url.split('?')[1])
    res.writeHead(200, {
      'Content-Type': script ? 'text/javascript' : 'text/html',
      'Access-Control-Allow-Origin': '*'
    })
    res.end(script ? 'self.__library = true' : WEB_PAGE)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const webAddress = `http://127.0.0.1:${server.address().port}/`
  const site = openKtPanelSite({ roots: [root] })
  await fsp.writeFile(path.join(root, 'own.js'), 'self.__own = true')
  // By its relative address, as a page names the files beside it.
  site.setHtml(
    PANEL.replaceAll('__OUTSIDE__', webAddress + 'lib.js').replaceAll(
      '__OWN__',
      site.asset(path.join(root, 'own.js'))
    )
  )
  const windowPage = path.join(root, 'window.html')
  await fsp.writeFile(
    windowPage,
    `<!doctype html><input id="chat">
<iframe id="panel" sandbox="allow-scripts allow-same-origin allow-forms" allow="focus-without-user-activation" src="${site.url}"></iframe>
<iframe id="web" src="${webAddress}"></iframe>`
  )
  const window = new BrowserWindow({
    width: 900,
    height: 700,
    show: false,
    focusable: false,
    skipTaskbar: true,
    // As main/mainWindow.ts sets them.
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
  const netLogFile = path.join(root, 'net-log.json')
  await netLog.startLogging(netLogFile)
  await window.loadURL(pathToFileURL(windowPage).href)

  const main = window.webContents.mainFrame
  const find = (url) => main.framesInSubtree.find((frame) => frame.url === url)
  // What is to be found absent has no moment to wait for: wait until nothing new has been said
  // for a while.
  let said = -1
  for (let waited = 0, quiet = 0; waited < 20_000 && (waited < 3000 || quiet < 1500);) {
    await pause(300)
    waited += 300
    const now = await (find(site.url)?.frames[0]?.executeJavaScript('window.reports.length') ?? 0)
    quiet = now === said ? quiet + 300 : 0
    said = now
  }
  const panel = find(site.url)
  const web = find(webAddress)
  if (!panel || !web) throw new Error('A frame of the smoke is missing')
  const appFrame = panel.frames[0]
  const ask = (frame) => frame.executeJavaScript(ASK)
  const seen = {
    main: await ask(main),
    panel: await ask(panel),
    web: await ask(web),
    // No app when the panel's own page could not run; the test says why by what the panel shows.
    app: appFrame ? await ask(appFrame) : null
  }
  if (!appFrame) {
    globalThis.frameLockdown = { ...seen, focus: {} }
    return
  }

  const focus = {}
  await main.executeJavaScript('document.getElementById("chat").focus()')
  focus.start = await main.executeJavaScript(ACTIVE)
  await appFrame.executeJavaScript('window.focus(); document.getElementById("field").focus()')
  await pause(200)
  focus.afterApp = await main.executeJavaScript(ACTIVE)
  // The panel was given the word for it: without that the line above would show nothing.
  await panel.executeJavaScript('document.getElementById("own").focus()')
  await pause(200)
  focus.afterPanel = await main.executeJavaScript(ACTIVE)

  await netLog.stopLogging()
  const logged = await fsp.readFile(netLogFile, 'utf8')
  globalThis.frameLockdown = {
    ...seen,
    focus,
    names: NAMES.filter((name) => logged.includes(name)),
    fetched: fetched.sort()
  }
}

run().catch((error) => {
  globalThis.frameLockdown = { failed: String(error?.stack ?? error) }
})
app.on('window-all-closed', () => {})
