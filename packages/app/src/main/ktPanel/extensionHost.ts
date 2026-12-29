import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import type { KtPanelTheme } from '../../shared/api/svcKtPanel'
import { ktPanelComposerScript } from './composerBridge'
import { ktPanelRichEditorScript } from './richEditorNotice'
import { createVsCode, surface, PanelUri, type KtPanelUi } from './vscodeApi'

export type KtPanelHost = {
  html: string
  receive(message: unknown): void
  dispose(): Promise<void>
}

export type KtPanelHostOptions = {
  extensionDir: string
  storageDir: string
  gateway: { endpoint: string; token: string; creaturePath: string }
  workDir: string
  language: string
  theme: KtPanelTheme
  asset(filePath: string): string
  assetSource: string
  post(message: unknown): void
  /** Takes a later page of the extension; without it the panel keeps the first one. */
  setHtml?(html: string): void
  ui: KtPanelUi
}

type Disposable = { dispose(): unknown }
type Listener = (message: unknown) => unknown
type Extension = { activate(context: unknown): void; deactivate(): unknown }
const CONNECTION_KEY = 'kohakuterrarium.connection'
const TOKEN_KEY = 'kohakuterrarium.hostToken'
const COOKIES_KEY = 'kohakuterrarium.cookies'
const FIRST_PAGE_MS = 30_000
// Literal external requires of the packed extension 3.0.0, ws included. No implicit node:
// aliases: a dependency of a later version is to be looked at first.
const EXTENSION_MODULES = new Set(
  (
    'buffer bufferutil crypto events http https net node:child_process node:crypto node:fs ' +
    'node:fs/promises node:http node:https node:os node:path node:stream/promises querystring ' +
    'stream tls url utf-8-validate util vscode zlib'
  ).split(' ')
)

/**
 * The script MagicPot puts before those of a page of the extension. It stands for what VS Code
 * gives a webview: `acquireVsCodeApi`, the theme, and messages that arrive from the page's own
 * origin, which is all the page listens to.
 */
export function addKtPanelBridge(html: string, theme: KtPanelTheme): string {
  if (!/<head[^>]*>/.test(html)) throw new Error('Unsupported KT panel HTML')
  const nonce = /<script nonce="([A-Za-z0-9+/=_-]+)"/.exec(html)?.[1]
  const initialTheme = JSON.stringify(theme)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
  const script = `(() => {
    let acquired = false;
    let state;
    try { state = JSON.parse(sessionStorage.getItem('kt-panel-state') || 'null') ?? undefined; } catch {}
    window.acquireVsCodeApi = () => {
      if (acquired) throw new Error('An instance of the VS Code API has already been acquired');
      acquired = true;
      return Object.freeze({
        postMessage(message) { window.parent.postMessage({ type: 'kt-panel', message }, '*'); },
        getState() { return state; },
        setState(next) {
          state = next;
          try { sessionStorage.setItem('kt-panel-state', JSON.stringify(next)); } catch {}
          return next;
        }
      });
    };
    let dark = false;
    let previousVariables = [];
    function paintBody() {
      if (!document.body) return false;
      document.body.classList.toggle('vscode-dark', dark);
      document.body.classList.toggle('vscode-light', !dark);
      return true;
    }
    function applyTheme(theme) {
      if (!theme || typeof theme.dark !== 'boolean' || !theme.variables || typeof theme.variables !== 'object') return;
      for (const name of previousVariables) document.documentElement.style.removeProperty(name);
      previousVariables = [];
      for (const [name, value] of Object.entries(theme.variables)) {
        if (!name.startsWith('--vscode-') || typeof value !== 'string') continue;
        document.documentElement.style.setProperty(name, value);
        previousVariables.push(name);
      }
      dark = theme.dark;
      paintBody();
    }
    window.addEventListener('message', (event) => {
      if (event.source !== window.parent) return;
      const data = event.data;
      if (data?.type === 'kt-panel-theme') applyTheme(data.theme);
      else if (data?.type === 'kt-panel-reload') location.replace(location.origin + '/');
      else if (typeof data?.kt === 'string')
        window.dispatchEvent(new MessageEvent('message', { data, origin: location.origin, source: window }));
      else return;
      event.stopImmediatePropagation();
    }, true);
    applyTheme(${initialTheme});
    // The body is not there yet; the page reads its class as soon as its own scripts run.
    if (!paintBody()) {
      const observer = new MutationObserver(() => { if (paintBody()) observer.disconnect(); });
      observer.observe(document.documentElement, { childList: true });
    }
  })();`
  const attribute = nonce ? ` nonce="${nonce}"` : ''
  const scripts = [script, ktPanelComposerScript(), ktPanelRichEditorScript()]
    .map((text) => `\n<script${attribute}>${text}</script>`)
    .join('')
  return html.replace(/<head[^>]*>/, (head) => head + scripts)
}

async function readTexts(extensionDir: string, language: string): Promise<Record<string, string>> {
  const file = path.join(extensionDir, 'l10n', `bundle.l10n.${language.toLowerCase()}.json`)
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {
    return {}
  }
}

export async function startKtPanelHost(options: KtPanelHostOptions): Promise<KtPanelHost> {
  const endpoint = new URL(options.gateway.endpoint)
  if (
    endpoint.protocol !== 'http:' ||
    endpoint.hostname !== '127.0.0.1' ||
    !endpoint.port ||
    ['8001', '8021'].includes(endpoint.port) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.pathname !== '/' ||
    endpoint.search ||
    endpoint.hash ||
    !options.gateway.token
  )
    throw new Error('KT panel requires its own loopback gateway')
  const gatewayEndpoint = endpoint.origin
  const filename = path.join(options.extensionDir, 'dist', 'extension.cjs')
  const source = await fs.readFile(filename, 'utf8')
  // Where the extension looks for a KohakuTerrarium of this computer. Nothing is ever put here.
  const nowhere = path.join(options.storageDir, 'no-kohakuterrarium')
  let closed = false
  let disposal: Promise<void> | undefined
  const abort = new AbortController()
  const subscriptions: Disposable[] = []
  const listeners = new Set<Listener>()
  const disposeListeners = new Set<() => void>()
  const { vscode, view: chatView } = createVsCode({
    language: options.language,
    workDir: options.workDir,
    texts: await readTexts(options.extensionDir, options.language),
    settings: { command: path.join(nowhere, 'kt'), startAutomatically: false },
    ui: options.ui,
    isClosed: () => closed
  })

  let cookies: string | undefined
  const fixedConnection = (): never => {
    throw new Error('The KT panel connection is managed by MagicPot')
  }
  const context = surface('context', {
    extensionUri: PanelUri.file(options.extensionDir),
    subscriptions,
    workspaceState: surface('workspaceState', {
      // An address the user gave: the extension then looks for no other KohakuTerrarium.
      get(key: string) {
        if (key !== CONNECTION_KEY)
          throw new Error(`KT panel does not support workspace state ${key}`)
        return { manual: true, endpoint: gatewayEndpoint }
      },
      update: async () => fixedConnection()
    }),
    secrets: surface('secrets', {
      async get(key: string) {
        if (key === TOKEN_KEY) return options.gateway.token
        if (key === COOKIES_KEY) return cookies
        throw new Error(`KT panel does not support secret ${key}`)
      },
      async store(key: string, value: string) {
        if (key === COOKIES_KEY) cookies = value
        else if (key !== TOKEN_KEY || value !== options.gateway.token) fixedConnection()
      }
    })
  })

  const scopedFetch: typeof fetch = async (input, init) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    if (closed || target.origin !== gatewayEndpoint || target.username || target.password) {
      throw new Error('KT panel request is outside its gateway')
    }
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    )
    headers.set('X-KT-Host-Token', options.gateway.token)
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    return fetch(input, {
      ...init,
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal
    })
  }

  const nativeRequire = createRequire(filename)
  // The bundle contains ws. Its HTTP upgrades and the page's requests receive the same origin
  // restriction; the stand-ins are local to this compilation, never a change to Node's loader.
  const scopedRequire = (id: string): unknown => {
    if (!EXTENSION_MODULES.has(id))
      throw new Error(`KT panel extension cannot require module "${id}"`)
    if (id === 'vscode') return vscode
    if (id === 'node:child_process') {
      return surface('module child_process', {
        spawn: () => {
          throw new Error('MagicPot does not start KohakuTerrarium from the panel')
        }
      })
    }
    if (id === 'node:os') {
      return { ...(nativeRequire(id) as typeof import('node:os')), homedir: () => nowhere }
    }
    if (id === 'net') {
      const net = nativeRequire('net') as typeof import('node:net')
      return surface('module net', {
        isIP: net.isIP,
        connect: (connection: import('node:net').NetConnectOpts) => {
          const target = connection as import('node:net').TcpNetConnectOpts & {
            path?: string
            socketPath?: string
          }
          if (
            closed ||
            target.host !== endpoint.hostname ||
            String(target.port) !== endpoint.port ||
            target.path ||
            target.socketPath
          ) {
            throw new Error('KT panel socket is outside its gateway')
          }
          return net.connect(connection)
        }
      })
    }
    if (id === 'tls') {
      return surface('module tls', {
        connect: () => {
          throw new Error('KT panel does not support TLS sockets; use its loopback gateway')
        }
      })
    }
    if (id === 'http' || id === 'node:http' || id === 'https' || id === 'node:https') {
      const http = nativeRequire(id) as typeof import('node:http')
      const request = (...args: unknown[]) => {
        const first = args[0]
        const url =
          typeof first === 'string' || first instanceof URL ? new URL(String(first)) : undefined
        const requestOptions = (url ? args[1] : first) as
          import('node:http').RequestOptions | undefined
        const host = requestOptions?.hostname ?? requestOptions?.host ?? url?.hostname
        const port = String(requestOptions?.port ?? url?.port ?? '')
        const protocol =
          requestOptions?.protocol ?? url?.protocol ?? (id.includes('https') ? 'https:' : 'http:')
        if (
          closed ||
          host !== endpoint.hostname ||
          port !== endpoint.port ||
          protocol !== 'http:' ||
          requestOptions?.socketPath ||
          requestOptions?.auth ||
          url?.username ||
          url?.password
        ) {
          throw new Error('KT panel socket is outside its gateway')
        }
        const req = Reflect.apply(http.request, http, args) as import('node:http').ClientRequest
        req.setHeader('X-KT-Host-Token', options.gateway.token)
        return req
      }
      return Object.assign(Object.create(http), {
        request,
        get: (...args: unknown[]) => {
          const req = request(...args)
          req.end()
          return req
        }
      })
    }
    return nativeRequire(id)
  }

  // The extension reads its environment for where KohakuTerrarium is. It gets one of its own,
  // without the user's, and may only ask whether a process lives.
  const env = {
    HOME: nowhere,
    KT_CONFIG_DIR: nowhere,
    KT_SERVER_RUN_DIR: path.join(nowhere, 'run'),
    LOCALAPPDATA: nowhere,
    PATH: ''
  }
  const kill = (pid: number, signal?: number | string): boolean => {
    if (signal !== 0) throw new Error('KT panel does not end processes')
    return process.kill(pid, 0)
  }
  const scopedProcess = new Proxy(process, {
    get(target, key) {
      if (key === 'env') return env
      if (key === 'kill') return kill
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })

  const module = { exports: {} as Extension }
  // Compile the bytes without patching them or registering a global require hook.
  const run = compileFunction(
    source,
    ['exports', 'require', 'module', '__filename', '__dirname', 'fetch', 'process'],
    { filename }
  )
  run(
    module.exports,
    scopedRequire,
    module,
    filename,
    path.dirname(filename),
    scopedFetch,
    scopedProcess
  )
  const extension = module.exports

  let html = ''
  let shown: string | undefined
  let showFirst: (page: string) => void = () => {}
  const firstPage = new Promise<string>((resolve) => {
    showFirst = resolve
  })
  const webview = surface('webview', {
    options: {},
    cspSource: options.assetSource,
    get html() {
      return html
    },
    set html(value: string) {
      html = value
      if (closed) return
      const page = addKtPanelBridge(value, options.theme)
      if (shown === undefined) {
        shown = page
        showFirst(page)
      } else if (options.setHtml) {
        options.setHtml(page)
        options.post({ type: 'kt-panel-reload' })
      }
    },
    asWebviewUri: (uri: PanelUri) => PanelUri.parse(options.asset(uri.fsPath)),
    postMessage: async (message: unknown) => {
      if (closed) return false
      options.post(message)
      return true
    },
    onDidReceiveMessage(listener: Listener) {
      listeners.add(listener)
      return { dispose: () => void listeners.delete(listener) }
    }
  })
  const dispose = (): Promise<void> => {
    if (disposal) return disposal
    closed = true
    abort.abort()
    disposal = (async () => {
      try {
        for (const listener of disposeListeners) listener()
      } finally {
        disposeListeners.clear()
        listeners.clear()
        for (const subscription of subscriptions.splice(0).reverse()) await subscription.dispose()
        await extension.deactivate()
      }
    })()
    return disposal
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    extension.activate(context)
    const provider = chatView()
    if (!provider) throw new Error('KT extension did not register its chat view')
    provider.resolveWebviewView(
      surface('view', {
        webview,
        // A view in a side bar, on screen as long as the panel is.
        viewColumn: undefined,
        visible: true,
        badge: undefined,
        reveal: undefined,
        show: () => {},
        onDidDispose(listener: () => void) {
          disposeListeners.add(listener)
          return { dispose: () => void disposeListeners.delete(listener) }
        }
      })
    )
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('KT extension did not show a page')), FIRST_PAGE_MS)
    })
    return {
      html: await Promise.race([firstPage, late]),
      receive(message) {
        if (closed) return
        for (const listener of listeners) {
          Promise.resolve()
            .then(() => !closed && listener(message))
            .catch((error: unknown) => {
              if (!closed)
                options.ui.notify(
                  'error',
                  error instanceof Error && error.message.startsWith('KT panel does not support ')
                    ? error.message
                    : 'KT panel could not process the message'
                )
            })
        }
      },
      dispose
    }
  } catch (error) {
    await dispose()
    throw error
  } finally {
    clearTimeout(timer)
  }
}
