import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { protocol } from 'electron'
import { createLocalFileResponse } from '../localMediaFileResponse'

export const KT_PANEL_SCHEME = 'kt-panel'

/**
 * The page of a panel is one origin and its files another, as in a webview of VS Code: the bridge
 * of the extension sends every request for the page's own origin to KohakuTerrarium. Module
 * scripts of another origin load only from a scheme that does CORS and fetch.
 */
export const KT_PANEL_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true
}

export type KtPanelSite = {
  url: string
  assetSource: string
  asset(filePath: string): string
  setHtml(html: string): void
  close(): void
}

type Site = {
  roots: string[]
  html: string | null
}
const FILES = '.files'
const sites = new Map<string, Site>()
let registered = false
const notFound = () => new Response('Not found', { status: 404 })
// No WebRTC comes back through a `javascript:` address: a document that asks for trusted scripts
// has such an address put before the policy that the preload script made, which turns it down.
const TRUSTED_SCRIPTS = "require-trusted-types-for 'script'"
/** The types that are shown as a document, in which scripts run. */
const DOCUMENT_TYPE = /^(text\/html|image\/svg\+xml)/

const TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  )
}

function parse(value: string): URL | undefined {
  try {
    const url = new URL(value)
    const plain = !url.username && !url.password && !url.port
    return url.protocol === `${KT_PANEL_SCHEME}:` && plain ? url : undefined
  } catch {
    return undefined
  }
}

/** Only the document of an open panel may be framed, never one of its files. */
export function isKtPanelDocumentUrl(value: string): boolean {
  const url = parse(value)
  return !!url && sites.has(url.hostname)
}

/** `<root>/<path below it>`, or null for anything that is not a plain path below a granted root. */
function requestedFile(site: Site, pathname: string): { root: string; filePath: string } | null {
  const [, index, ...encoded] = pathname.split('/')
  const root = /^\d+$/.test(index ?? '') ? site.roots[Number(index)] : undefined
  if (root === undefined) return null
  const names: string[] = []
  for (const segment of encoded) {
    let name: string
    try {
      name = decodeURIComponent(segment)
    } catch {
      return null
    }
    // A colon would name a drive or another stream of a file on Windows.
    if (name === '' || name === '.' || name === '..' || /[\\/:\0]/.test(name)) return null
    names.push(name)
  }
  return { root, filePath: path.join(root, ...names) }
}

async function fileResponse(request: Request, id: string, pathname: string): Promise<Response> {
  const site = sites.get(id)
  const asked = site && requestedFile(site, pathname)
  if (!asked) return notFound()
  try {
    // Check the canonical paths at read time: a link inside a granted root must not expose its
    // outside target. Use native realpath on BOTH sides, including UNC.
    const [canonical, root] = await Promise.all([
      fsp.realpath(asked.filePath),
      fsp.realpath(asked.root)
    ])
    if (sites.get(id) !== site || !inside(root, canonical)) return notFound()
    const response = await createLocalFileResponse(canonical, request)
    if (sites.get(id) !== site) {
      await response.body?.cancel()
      return notFound()
    }
    if (response.status !== 200 && response.status !== 206 && response.status !== 416)
      return notFound()
    response.headers.set('Access-Control-Allow-Origin', `${KT_PANEL_SCHEME}://${id}`)
    response.headers.set('Cache-Control', 'no-store')
    response.headers.set('X-Content-Type-Options', 'nosniff')
    const type = TYPES[path.extname(canonical).toLowerCase()]
    if (type) response.headers.set('Content-Type', type)
    // Only documents: a worker loaded from a file would take the rule for itself, without the
    // policy that answers for it.
    if (DOCUMENT_TYPE.test(response.headers.get('Content-Type') ?? ''))
      response.headers.append('Content-Security-Policy', TRUSTED_SCRIPTS)
    return response
  } catch {
    // Deliberately do not disclose existence, permissions or paths outside a site.
    return notFound()
  }
}

async function handleRequest(request: Request): Promise<Response> {
  const url = parse(request.url)
  if (!url || !['GET', 'HEAD'].includes(request.method)) return notFound()
  if (url.hostname.endsWith(FILES))
    return fileResponse(request, url.hostname.slice(0, -FILES.length), url.pathname)
  // The page routes by the address, so a page that loads itself again may ask for any path.
  const html = sites.get(url.hostname)?.html
  if (html === undefined || html === null) return notFound()
  return new Response(request.method === 'HEAD' ? null : html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': TRUSTED_SCRIPTS
    }
  })
}

/** Called once at app startup, after the default session exists. */
export function registerKtPanelProtocol(): void {
  if (registered) return
  protocol.handle(KT_PANEL_SCHEME, handleRequest)
  registered = true
}

export function _resetKtPanelProtocolForTest(): void {
  sites.clear()
  registered = false
}

/**
 * A site for one panel. With a `key` the panel gets the same origin every time, so that what the
 * page keeps in its storage is there again, as it is for a webview of VS Code.
 */
export function openKtPanelSite(options: { roots: string[]; key?: string }): KtPanelSite {
  if (!options.roots.length || options.roots.some((root) => !path.isAbsolute(root))) {
    throw new Error('KT panel needs absolute file roots')
  }
  const id = options.key
    ? createHash('sha256').update(options.key).digest('hex').slice(0, 32)
    : randomUUID()
  const site: Site = { roots: options.roots.map((root) => path.resolve(root)), html: null }
  const files = `${KT_PANEL_SCHEME}://${id}${FILES}`
  sites.set(id, site)
  return {
    url: `${KT_PANEL_SCHEME}://${id}/`,
    assetSource: files,
    asset(filePath) {
      const absolute = path.resolve(filePath)
      const index = site.roots.findIndex((root) => inside(root, absolute))
      if (sites.get(id) !== site || !path.isAbsolute(filePath) || index < 0) {
        throw new Error('KT panel asset is outside its roots')
      }
      const names = path.relative(site.roots[index]!, absolute).split(path.sep).filter(Boolean)
      return [files, index, ...names.map(encodeURIComponent)].join('/')
    },
    setHtml(html) {
      if (sites.get(id) !== site) throw new Error('KT panel site is closed')
      site.html = html
    },
    close() {
      if (sites.get(id) === site) sites.delete(id)
    }
  }
}
