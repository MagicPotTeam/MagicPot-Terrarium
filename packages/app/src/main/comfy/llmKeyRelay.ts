/**
 * Keeps model keys out of the workflow that is given to ComfyUI, which writes that workflow into
 * its pictures and its history. The workflow gets an address of this relay and a passphrase in
 * place of the model's address and key; the relay, on this computer only, puts the key back.
 *
 * Nothing of a request or an answer is logged: they carry keys and what the user wrote.
 */
import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/**
 * `run`: the same address and passphrase for the same model and key as long as MagicPot runs, open
 * only while a task holds it. `task`: ones of their own, gone with the task. For a ComfyUI that
 * others can reach, who could read a passphrase in its history, only `task` is safe.
 */
export type LlmKeyRelayLifetime = 'run' | 'task'

export type LlmKeyRelayGrant = {
  /** Stands for the model's address: `http://127.0.0.1:<port>/r/<id>`, with a `/` if that had one. */
  baseUrl: string
  /** Stands for the model's key. */
  token: string
  /**
   * The task is over. With `keepMs` it stays open that long after, for a task of which it is not
   * known whether ComfyUI still runs it. Only the first call of a grant counts.
   */
  release(keepMs?: number): void
}

export type LlmKeyRelayRefusalReason = 'not-web' | 'scheme' | 'credentials' | 'query' | 'short-key'

/** Why no passphrase is given. The reason is what a caller words for the user. */
export class LlmKeyRelayRefusal extends Error {
  constructor(
    readonly reason: LlmKeyRelayRefusalReason,
    message: string
  ) {
    super(message)
    this.name = 'LlmKeyRelayRefusal'
  }
}

export type LlmKeyRelay = {
  /** Throws for an address that cannot be relayed, and for a key too short to be one. */
  grant(target: {
    baseUrl: string
    apiKey: string
    lifetime: LlmKeyRelayLifetime
  }): LlmKeyRelayGrant
  /** An address of one use, to find out whether a proxy lets this computer through. */
  probe(): { url: string; arrived(): boolean; close(): void }
  close(): Promise<void>
}

type Route = {
  id: string
  token: string
  target: URL
  /** What a request has to name after the route, which `target` then stands for. */
  given: string
  apiKey: string
  lifetime: LlmKeyRelayLifetime
  holders: number
  openUntil: number
}

/** How long a `run` passphrase still works after its last task, for calls that are on their way. */
const RUN_GRACE_MS = 30_000
const MAX_BODY_BYTES = 64 * 1024 * 1024
export const SHORTEST_KEY = 8
const REDACTED = Buffer.from('[REDACTED]')

/** Of the request, what is not passed on: what belongs to this connection alone. */
const HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'expect',
  'content-length',
  'accept-encoding',
  'cookie',
  'referer',
  'proxy-authorization',
  'proxy-connection'
])
/** The only places where a passphrase is taken for a key, besides `?key=`. */
const KEY_HEADERS = ['authorization', 'x-api-key', 'api-key', 'x-goog-api-key']
/** Of the answer, what is passed on. */
const ANSWER_HEADERS = [
  'content-type',
  'retry-after',
  'retry-after-ms',
  'x-should-retry',
  'x-request-id'
]

/**
 * Why the model service was not reached, said without the error itself, which can name an address.
 * The codes are those of the network stack of Electron.
 */
const UNREACHED: ReadonlyArray<readonly [RegExp, string]> = [
  [/ERR_NAME_NOT_RESOLVED\b/, 'its host name was not found'],
  [/ERR_CONNECTION_REFUSED\b/, 'the connection was refused'],
  [/ERR_CONNECTION_TIMED_OUT\b/, 'the connection timed out'],
  [/ERR_PROXY_CONNECTION_FAILED\b/, 'the proxy did not answer'],
  [/ERR_TUNNEL_CONNECTION_FAILED\b/, 'the proxy could not connect to it'],
  [/ERR_CERT_/, 'its certificate was not accepted']
]

const unreached = (error: unknown): string => {
  const text = error instanceof Error ? error.message : ''
  if (/ERR_CONTENT_DECODING_/.test(text))
    return 'MagicPot could not undo the compression of the answer of the model service.'
  const why = UNREACHED.find(([code]) => code.test(text))?.[1]
  return `MagicPot could not reach the model service${why === undefined ? '' : `: ${why}`}.`
}

/** The compressions that the network stack of Electron undoes before the answer is read here. */
const UNDONE = new Set(['gzip', 'x-gzip', 'deflate', 'br', 'zstd'])
/** What a service writes, some of them by mistake, for an answer that is not compressed. */
const NOT_COMPRESSED = new Set(['', 'identity', 'none', 'utf-8', 'utf8'])

/** The ways of transfer that leave the text as it is. */
const AS_IT_IS = new Set(['chunked', 'identity'])

/** The values of a list in a header, with only the blanks of HTTP taken off, as Electron does. */
const listed = (value: string): string[] =>
  value.split(',').map((one) => one.replace(/^[ \t]+|[ \t]+$/g, '').toLowerCase())

/**
 * Whether the body that arrives here is the text itself, where a key can be found. Electron hands
 * the compressed bytes on as they are for a coding it does not know, for a list that has `identity`
 * beside another, and for a compression that is named as a way of transfer.
 */
const readable = (headers: Headers): boolean => {
  const transfer = headers.get('transfer-encoding')
  if (transfer !== null && !listed(transfer).every((one) => AS_IT_IS.has(one))) return false
  const content = headers.get('content-encoding')
  if (content === null) return true
  const layers = listed(content)
  return (
    layers.every((layer) => UNDONE.has(layer)) ||
    (layers.length === 1 && layers.every((layer) => NOT_COMPRESSED.has(layer)))
  )
}

const hash = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()
const same = (left: string, right: string): boolean => timingSafeEqual(hash(left), hash(right))

/** The key as it can stand in an answer: itself, inside JSON, inside an address. */
const formsOf = (key: string): Buffer[] => {
  const json = JSON.stringify(key).slice(1, -1)
  // Some servers write `& < >` as `\u0026`, so that JSON can stand in a web page; some write `\/`.
  const escaped = (upper: boolean): string =>
    json.replace(/[&<>]/g, (one) => {
      const code = one.charCodeAt(0).toString(16)
      return `\\u00${upper ? code.toUpperCase() : code}`
    })
  const inJson = [json, escaped(false), escaped(true)]
  const address = encodeURIComponent(key)
  const forms = [
    key,
    ...inJson,
    ...inJson.map((form) => form.replaceAll('/', '\\/')),
    address,
    address.replace(/%[0-9A-F]{2}/g, (code) => code.toLowerCase())
  ]
  return [...new Set(forms)]
    .sort((left, right) => right.length - left.length)
    .map((form) => Buffer.from(form, 'utf8'))
}

const replaceKey = (data: Buffer, forms: Buffer[]): Buffer => {
  let result = data
  for (const form of forms) {
    // Looked for after each replacement only: a key can be a part of what is put in its place.
    const parts: Buffer[] = []
    let from = 0
    for (let at = result.indexOf(form); at >= 0; at = result.indexOf(form, from)) {
      parts.push(result.subarray(from, at), REDACTED)
      from = at + form.length
    }
    if (from > 0) result = Buffer.concat([...parts, result.subarray(from)])
  }
  return result
}

/** How many bytes at the end could be the beginning of the key, with the rest still to come. */
const startedAtEnd = (data: Buffer, forms: Buffer[]): number => {
  let most = 0
  for (const form of forms)
    for (let length = Math.min(form.length - 1, data.length); length > most; length -= 1)
      if (data.subarray(data.length - length).equals(form.subarray(0, length))) most = length
  return most
}

/** The answer as it arrives, without the key, also where it is cut across two pieces. */
async function* withoutKey(
  body: ReadableStream<Uint8Array>,
  forms: Buffer[]
): AsyncGenerator<Buffer> {
  const reader = body.getReader()
  let held: Buffer = Buffer.alloc(0)
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const data = replaceKey(Buffer.concat([held, value]), forms)
    const keep = startedAtEnd(data, forms)
    held = data.subarray(data.length - keep)
    if (data.length > keep) yield data.subarray(0, data.length - keep)
  }
  if (held.length > 0) yield held
}

/**
 * Where a request path goes under the model's address, or null when it could lead anywhere else.
 * `rest` is what follows the address of the grant; it is judged with every `%xx` resolved, since
 * the model's server may resolve them too.
 */
const addressUnder = (target: URL, rest: string | undefined): URL | null => {
  // The address itself, as it was registered.
  if (rest === undefined) return target
  let plain = rest
  for (let turn = 0; ; turn += 1) {
    let next: string
    try {
      next = decodeURIComponent(plain)
    } catch {
      return null
    }
    if (next === plain) break
    if (turn >= 3) return null
    plain = next
  }
  // No model or operation is named with blanks or control characters, and servers trim them.
  if (/[\s\p{Cc}]/u.test(plain)) return null
  const parts = plain.split(/[/\\]/)
  if (plain.includes('://') || parts.some((part) => /^\.\.?(;|$)/.test(part))) return null
  // A caller that added a slash to an address that had one: `//host/…` is then a path as any.
  const base = target.pathname.replace(/\/*$/, '/')
  const address = new URL(`${target.origin}${base}${rest.replace(/^[/\\]+/, '')}`)
  return address.origin === target.origin && address.pathname.startsWith(base) ? address : null
}

/**
 * What of the model address the relay's address has to show, and where that then leads. The nodes
 * of LLM_party add `v1/` to an address that names no version (`ensure_version_suffix`,
 * llm.py:380-396, called at 517, after a slash was added at 1283-1285), and judge that from the
 * whole address, host name included. So the relay's address names a version exactly where the
 * model's does, and what comes after it goes to the model's address as if the node had it.
 */
const asTheNodeSeesIt = (baseUrl: string, target: URL): { given: string; base: URL } => {
  // Its official address for OpenAI clients is `https://api.perplexity.ai`, without a version,
  // and that is where the node goes, whatever is written (llm.py:385-387, 586-591).
  if (target.hostname === 'api.perplexity.ai')
    return { given: '/v1', base: new URL('https://api.perplexity.ai/') }
  const written = baseUrl.trim()
  if (!/\/v(.+)\/$/.test(written.endsWith('/') ? written : `${written}/`))
    return { given: '', base: target }
  const last = target.pathname.split('/').filter(Boolean).pop() ?? ''
  return { given: `/${/^v\d+[a-z0-9]*$/.test(last) ? last : 'v1'}`, base: target }
}

const refuse = (
  request: http.IncomingMessage,
  response: http.ServerResponse,
  status: number,
  message: string
): void => {
  request.resume()
  if (response.headersSent || response.destroyed || response.writableEnded) return
  const payload = JSON.stringify({ error: { message } })
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    connection: 'close'
  })
  response.end(payload)
}

/** The whole body, or null when it is larger than `most`. */
const readBody = async (request: http.IncomingMessage, most: number): Promise<Buffer | null> => {
  if (Number(request.headers['content-length'] ?? 0) > most) return null
  const chunks: Buffer[] = []
  let size = 0
  // The connection has to stay, for the answer that says why.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) continue
    size += chunk.length
    if (size > most) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** The address a grant would go to. Throws `LlmKeyRelayRefusal` where there can be none. */
export function relayTarget(baseUrl: string, apiKey: string): URL {
  // The reasons name no address: it can hold a password.
  let target: URL
  try {
    target = new URL(baseUrl)
  } catch {
    throw new LlmKeyRelayRefusal('not-web', 'The model address is not a web address.')
  }
  if (!/^https?:$/.test(target.protocol))
    throw new LlmKeyRelayRefusal('scheme', 'Only http and https model addresses can be relayed.')
  if (target.username || target.password)
    throw new LlmKeyRelayRefusal(
      'credentials',
      'A model address with a user name or password cannot be relayed.'
    )
  // They would be lost on the way.
  if (target.search || target.hash || /[?#]/.test(baseUrl))
    throw new LlmKeyRelayRefusal('query', 'A model address with a ? or # part cannot be relayed.')
  // Short ones are placeholders (`none`, `ollama`), and would be found all over an answer.
  if (apiKey.length < SHORTEST_KEY)
    throw new LlmKeyRelayRefusal(
      'short-key',
      `A key of fewer than ${SHORTEST_KEY} characters is not relayed.`
    )
  return target
}

export async function startLlmKeyRelay(options: {
  fetch: typeof fetch
  maxBodyBytes?: number
  now?: () => number
}): Promise<LlmKeyRelay> {
  const most = options.maxBodyBytes ?? MAX_BODY_BYTES
  const now = options.now ?? Date.now
  const routes = new Map<string, Route>()
  /** By path: whether what it was made for has arrived. */
  const probes = new Map<string, boolean>()
  /** Of `run` passphrases, the one of each model and key. */
  const lasting = new Map<string, Route>()
  const running = new Set<AbortController>()
  let host = ''

  const isOpen = (route: Route): boolean => route.holders > 0 || now() < route.openUntil

  /** Keys of tasks that are over are not kept. */
  const forget = (): void => {
    for (const route of routes.values())
      if (route.lifetime === 'task' && !isOpen(route)) routes.delete(route.id)
  }

  const handle = async (
    request: http.IncomingMessage,
    response: http.ServerResponse
  ): Promise<void> => {
    const deny = (status: number, message: string): void =>
      refuse(request, response, status, message)

    // Asked for through the proxy of the system, by MagicPot itself: there is nothing to give.
    const probed = request.url ?? ''
    if (probes.has(probed)) {
      probes.set(probed, true)
      request.resume()
      response.writeHead(204).end()
      return
    }

    // A web page that got hold of a passphrase: a browser says where it calls from.
    if (
      request.headers.origin !== undefined ||
      Object.keys(request.headers).some((name) => name.startsWith('sec-fetch-'))
    )
      return deny(403, 'Not from a web page.')
    // A name of another site that was made to point here.
    if (request.headers.host !== host) return deny(403, 'Not this address.')
    const { method } = request
    if (method !== 'GET' && method !== 'POST') return deny(405, 'Not relayed.')

    forget()
    const found = /^\/r\/([0-9a-f]{32})(\/[^?#]*)?(\?[^#]*)?$/.exec(request.url ?? '')
    const id = found?.[1] ?? ''
    const rest = found?.[2]
    const query = found?.[3] ?? ''
    const route = routes.get(id)
    if (route === undefined || !isOpen(route)) return deny(401, 'Not allowed.')

    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(request.headers))
      if (!HOP_HEADERS.has(name) && typeof value === 'string') headers[name] = value
    let allowed = false
    // Only what carried the passphrase goes on; any other key that came along is dropped.
    for (const name of KEY_HEADERS) {
      const value = headers[name]
      if (value === undefined) continue
      delete headers[name]
      const bearer = /^Bearer\s+/i.exec(value)?.[0] ?? ''
      if (!same(value.slice(bearer.length), route.token)) continue
      headers[name] = bearer + route.apiKey
      allowed = true
    }
    let search = query
    const params = new URLSearchParams(query)
    if (params.has('key')) {
      const carried = params.getAll('key').some((value) => same(value, route.token))
      if (carried) params.set('key', route.apiKey)
      else params.delete('key')
      search = params.size > 0 ? `?${params}` : ''
      allowed ||= carried
    }
    if (!allowed) return deny(401, 'Not allowed.')

    let under = rest
    if (route.given !== '') {
      if (rest !== route.given && !rest?.startsWith(`${route.given}/`))
        return deny(404, 'Not an address of this model.')
      under = rest.slice(route.given.length) || undefined
    }
    const address = addressUnder(route.target, under?.slice(1))
    if (address === null) return deny(404, 'Not an address of this model.')

    const body = await readBody(request, most)
    if (body === null) return deny(413, 'Request body too large.')

    // The caller may have left while its body was read, or its task may have ended: a request
    // that was begun in time and finished late gets no key.
    if (response.destroyed) return
    if (routes.get(route.id) !== route || !isOpen(route)) return deny(401, 'Not allowed.')
    const abort = new AbortController()
    running.add(abort)
    response.once('close', () => abort.abort())
    try {
      const sent = options.fetch(`${address.origin}${address.pathname}${search}`, {
        method,
        // Without an `accept-encoding` of the caller: what Electron asks for, it also undoes.
        headers,
        redirect: 'manual',
        // An answer that was kept would be given to the next caller, whose key can be another one.
        cache: 'no-store',
        // No cookie of MagicPot's own browsing goes to the model.
        credentials: 'omit',
        signal: abort.signal,
        ...(method === 'POST' ? { body: new Uint8Array(body) } : {})
      })
      const upstream = await sent.catch((error: unknown) => {
        // Electron's way of saying that there was a redirect which it was told not to follow.
        if (error instanceof Error && error.message === 'Redirect was cancelled') return null
        throw error
      })
      // Where a redirect leads is not the model that was registered.
      if (upstream === null || (upstream.status >= 300 && upstream.status < 400)) {
        abort.abort()
        return deny(502, 'The model answered with a redirect, which is not followed.')
      }
      // What cannot be read cannot be cleared of the key: none of it goes on.
      if (!readable(upstream.headers)) {
        abort.abort()
        return deny(
          502,
          'The model answered in a compression that MagicPot cannot read, so its answer is not passed on.'
        )
      }
      const forms = formsOf(route.apiKey)
      const passed: Record<string, string> = {}
      for (const name of ANSWER_HEADERS) {
        const value = upstream.headers.get(name)
        if (value !== null)
          passed[name] = replaceKey(Buffer.from(value, 'latin1'), forms).toString('latin1')
      }
      response.writeHead(upstream.status, passed)
      if (upstream.body === null) {
        response.end()
        return
      }
      // A stream may say nothing for a long while; the caller learns that it has begun.
      response.flushHeaders()
      // An answer that breaks off is broken off for the caller too, never ended as if whole.
      await pipeline(Readable.from(withoutKey(upstream.body, forms)), response)
    } finally {
      running.delete(abort)
    }
  }

  const server = http.createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      // What went wrong is not passed on: it can name the address with the key in it.
      if (response.headersSent) response.destroy()
      else refuse(request, response, 502, unreached(error))
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const bound = server.address()
  if (bound === null || typeof bound === 'string') throw new Error('The relay has no address.')
  host = `127.0.0.1:${bound.port}`

  return {
    probe() {
      const path = `/probe/${randomBytes(16).toString('hex')}`
      probes.set(path, false)
      return {
        url: `http://${host}${path}`,
        arrived: () => probes.get(path) === true,
        close: () => void probes.delete(path)
      }
    },
    grant({ baseUrl, apiKey, lifetime }) {
      const { given, base } = asTheNodeSeesIt(baseUrl, relayTarget(baseUrl, apiKey))
      forget()
      const of = JSON.stringify([base.href, given, apiKey])
      let route = lifetime === 'run' ? lasting.get(of) : undefined
      if (route === undefined) {
        route = {
          id: randomBytes(16).toString('hex'),
          token: `mp-relay-${randomBytes(24).toString('base64url')}`,
          target: base,
          given,
          apiKey,
          lifetime,
          holders: 0,
          openUntil: 0
        }
        routes.set(route.id, route)
        if (lifetime === 'run') lasting.set(of, route)
      }
      const held = route
      held.holders += 1
      let released = false
      // Ends as the address of the model does, so that what a caller adds to it reads the same.
      const slash = /[/\\]$/.test(baseUrl.trim()) ? '/' : ''
      return {
        baseUrl: `http://${host}/r/${held.id}${held.given}${slash}`,
        token: held.token,
        release(keepMs) {
          if (released) return
          released = true
          held.holders -= 1
          const grace = held.lifetime === 'run' ? RUN_GRACE_MS : 0
          held.openUntil = Math.max(held.openUntil, now() + Math.max(grace, keepMs ?? 0))
        }
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        routes.clear()
        lasting.clear()
        for (const abort of running) abort.abort()
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}
