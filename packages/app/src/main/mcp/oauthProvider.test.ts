import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import { createServer as createHttpServer, type Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { auth, selectResourceURL } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { CheckpointCodec } from '../figplugin/checkpointStore'
import {
  abandonMcpOAuthInteractiveAuthorization,
  createMcpOAuthFetchGuard,
  createMcpOAuthProvider,
  createMcpOAuthSingleFlight,
  mcpOAuthAvailability,
  MCP_OAUTH_AUTHORIZATION_URL_ERROR,
  MCP_OAUTH_AUTH_IN_PROGRESS_ERROR,
  MCP_OAUTH_AWAITING_CALLBACK_ERROR,
  MCP_OAUTH_FETCH_GUARD_ERROR,
  MCP_OAUTH_FLOW_INACTIVE_ERROR,
  MCP_OAUTH_HANDLER_FAILED_ERROR,
  MCP_OAUTH_HANDLER_UNAVAILABLE_ERROR,
  MCP_OAUTH_INVALID_OPTIONS_ERROR,
  MCP_OAUTH_INVALID_TOKENS_ERROR,
  MCP_OAUTH_METADATA_ERROR,
  MCP_OAUTH_VERIFIER_ERROR,
  type McpOAuthProvider,
  type McpOAuthSingleFlight
} from './oauthProvider'
import {
  createMcpOAuthStore,
  MCP_OAUTH_CONFLICT_ERROR,
  MCP_OAUTH_CORRUPT_ERROR,
  MCP_OAUTH_UNAVAILABLE_ERROR,
  type McpOAuthGrant,
  type McpOAuthStoredRecord,
  type McpOAuthStore
} from './oauthStore'

const tempRoots: string[] = []
const servers: Server[] = []

afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

const makeRoot = async (): Promise<string> => {
  await fs.mkdir(os.tmpdir(), { recursive: true })
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'o2-provider-'))
  tempRoots.push(dir)
  return dir
}

const makeCodec = (initialAvailable = true) => {
  const state = { available: initialAvailable }
  const codec: CheckpointCodec = {
    available: () => state.available,
    encrypt: (text) => Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a)),
    decrypt: (data) => Buffer.from([...data].map((byte) => byte ^ 0x5a)).toString('utf8')
  }
  return { codec, state }
}

const REDIRECT_URL = 'http://127.0.0.1:5555/callback'
const MAX_EXPIRES_IN_SECONDS = 10 * 365 * 24 * 60 * 60
const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flowWrappers = new WeakMap<McpOAuthProvider, McpOAuthSingleFlight<unknown, unknown>>()
const pendingActions = new WeakMap<McpOAuthProvider, () => Promise<unknown> | unknown>()
const flowChains = new WeakMap<McpOAuthProvider, Promise<void>>()
const testAuthFn = async (provider: OAuthClientProvider, options: unknown): Promise<unknown> => {
  const marker = options as { __testAction?: boolean } | undefined
  if (marker && marker.__testAction) {
    const action = pendingActions.get(provider as McpOAuthProvider)
    pendingActions.delete(provider as McpOAuthProvider)
    return action ? await action() : undefined
  }
  return await auth(provider, options as Parameters<typeof auth>[1])
}
const getRunner = (provider: McpOAuthProvider): McpOAuthSingleFlight<unknown, unknown> => {
  let runner = flowWrappers.get(provider)
  if (!runner) {
    runner = createMcpOAuthSingleFlight<unknown, unknown>(provider, testAuthFn)
    flowWrappers.set(provider, runner)
  }
  return runner
}
const runAuth = (
  provider: McpOAuthProvider,
  options: Parameters<typeof auth>[1]
): ReturnType<typeof auth> => getRunner(provider).run(options) as ReturnType<typeof auth>
const inFlow = <T>(target: McpOAuthProvider, action: () => Promise<T> | T): Promise<T> => {
  const previous = flowChains.get(target) ?? Promise.resolve()
  const next = previous.then(async () => {
    let resolveAction!: (value: T) => void
    let rejectAction!: (reason: unknown) => void
    const result = new Promise<T>((res, rej) => {
      resolveAction = res
      rejectAction = rej
    })
    pendingActions.set(target, async () => {
      try {
        resolveAction(await action())
      } catch (error) {
        rejectAction(error)
      }
    })
    await getRunner(target).run({ __testAction: true })
    return await result
  })
  flowChains.set(
    target,
    next.then(
      () => undefined,
      () => undefined
    )
  )
  return next
}
const saveDiscovery = (target: McpOAuthProvider, state: unknown): Promise<void> =>
  inFlow(target, () => target.saveDiscoveryState!(state as never))
const saveTokens = (target: McpOAuthProvider, tokens: unknown): Promise<void> =>
  inFlow(target, () => target.saveTokens!(tokens as never))
const saveClient = (target: McpOAuthProvider, client: unknown): Promise<void> =>
  inFlow(target, () => target.saveClientInformation!(client as never))
const invalidate = (
  target: McpOAuthProvider,
  scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'
): Promise<void> => inFlow(target, () => target.invalidateCredentials!(scope))
const CLIENT_METADATA = {
  client_name: 'MagicPot',
  redirect_uris: [REDIRECT_URL],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none'
}

type TokenRequest = { grantType: string; params: URLSearchParams }
type FakeAsState = {
  base: string
  issuerMismatch: boolean
  noMetadata: boolean
  noPrm: boolean
  prmResource?: string | ((base: string) => string)
  prmAuthorizationServers?: string[] | ((base: string) => string[])
  holdToken?: { onRequest: () => void; release: Promise<void> }
  refreshMode: 'rotate' | 'omit'
  registerRequests: Array<Record<string, unknown>>
  tokenRequests: TokenRequest[]
  authorizeQueries: URLSearchParams[]
  codes: Map<string, { challenge: string; redirectUri: string; clientId: string }>
  refreshTokens: Set<string>
  counter: number
  codeSeq: number
}

const startFakeAs = async (
  options: {
    issuerMismatch?: boolean
    noMetadata?: boolean
    noPrm?: boolean
    prmResource?: string | ((base: string) => string)
    prmAuthorizationServers?: string[] | ((base: string) => string[])
    holdToken?: { onRequest: () => void; release: Promise<void> }
    refreshMode?: 'rotate' | 'omit'
  } = {}
) => {
  const state: FakeAsState = {
    base: '',
    issuerMismatch: options.issuerMismatch ?? false,
    noMetadata: options.noMetadata ?? false,
    noPrm: options.noPrm ?? false,
    prmResource: options.prmResource,
    prmAuthorizationServers: options.prmAuthorizationServers,
    holdToken: options.holdToken,
    refreshMode: options.refreshMode ?? 'rotate',
    registerRequests: [],
    tokenRequests: [],
    authorizeQueries: [],
    codes: new Map(),
    refreshTokens: new Set(),
    counter: 0,
    codeSeq: 0
  }
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? '/', state.base)
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const readBody = async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      return Buffer.concat(chunks).toString('utf8')
    }
    if (
      req.method === 'GET' &&
      (url.pathname === '/.well-known/oauth-protected-resource' ||
        url.pathname === '/.well-known/oauth-protected-resource/mcp' ||
        url.pathname === '/mcp/.well-known/oauth-protected-resource')
    ) {
      if (state.noPrm) {
        sendJson(404, { error: 'not_found' })
        return
      }
      const resource =
        typeof state.prmResource === 'function'
          ? state.prmResource(state.base)
          : (state.prmResource ?? `${state.base}/mcp`)
      const authorizationServers =
        typeof state.prmAuthorizationServers === 'function'
          ? state.prmAuthorizationServers(state.base)
          : (state.prmAuthorizationServers ?? [state.base])
      sendJson(200, { resource, authorization_servers: authorizationServers })
      return
    }
    if (
      req.method === 'GET' &&
      (url.pathname === '/.well-known/oauth-authorization-server' ||
        url.pathname === '/.well-known/openid-configuration')
    ) {
      if (state.noMetadata) {
        sendJson(404, { error: 'not_found' })
        return
      }
      sendJson(200, {
        issuer: state.issuerMismatch ? `${state.base}/different` : state.base,
        authorization_endpoint: `${state.base}/authorize`,
        token_endpoint: `${state.base}/token`,
        registration_endpoint: `${state.base}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['mcp']
      })
      return
    }
    if (req.method === 'POST' && url.pathname === '/register') {
      const body = JSON.parse(await readBody()) as Record<string, unknown>
      state.registerRequests.push(body)
      sendJson(201, {
        client_id: 'client-1',
        client_name: body.client_name,
        redirect_uris: body.redirect_uris,
        grant_types: body.grant_types,
        response_types: body.response_types,
        token_endpoint_auth_method: body.token_endpoint_auth_method
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/authorize') {
      const query = url.searchParams
      state.authorizeQueries.push(query)
      state.codeSeq += 1
      const code = `code-${state.codeSeq}`
      state.codes.set(code, {
        challenge: query.get('code_challenge') ?? '',
        redirectUri: query.get('redirect_uri') ?? '',
        clientId: query.get('client_id') ?? ''
      })
      const redirect = new URL(query.get('redirect_uri') ?? REDIRECT_URL)
      redirect.searchParams.set('code', code)
      redirect.searchParams.set('state', query.get('state') ?? '')
      res.writeHead(302, { location: redirect.toString() })
      res.end()
      return
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const params = new URLSearchParams(await readBody())
      const grantType = params.get('grant_type') ?? ''
      state.tokenRequests.push({ grantType, params })
      if (state.holdToken) {
        state.holdToken.onRequest()
        await state.holdToken.release
      }
      if (grantType === 'authorization_code') {
        const code = params.get('code') ?? ''
        const entry = state.codes.get(code)
        const verifier = params.get('code_verifier') ?? ''
        const challenge = createHash('sha256').update(verifier).digest('base64url')
        if (
          !entry ||
          entry.challenge !== challenge ||
          entry.redirectUri !== params.get('redirect_uri') ||
          entry.clientId !== params.get('client_id')
        ) {
          sendJson(400, { error: 'invalid_grant' })
          return
        }
        state.codes.delete(code)
        state.counter += 1
        const refreshToken = `RT-${state.counter}`
        state.refreshTokens.add(refreshToken)
        sendJson(200, {
          access_token: `AT-${state.counter}`,
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: refreshToken,
          scope: 'mcp'
        })
        return
      }
      if (grantType === 'refresh_token') {
        const rt = params.get('refresh_token') ?? ''
        if (!state.refreshTokens.has(rt)) {
          sendJson(400, { error: 'invalid_grant' })
          return
        }
        state.counter += 1
        const accessToken = `AT-${state.counter}`
        if (state.refreshMode === 'rotate') {
          state.refreshTokens.delete(rt)
          const nextRt = `RT-${state.counter}`
          state.refreshTokens.add(nextRt)
          sendJson(200, {
            access_token: accessToken,
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: nextRt,
            scope: 'mcp'
          })
          return
        }
        sendJson(200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'mcp'
        })
        return
      }
      sendJson(400, { error: 'unsupported_grant_type' })
      return
    }
    sendJson(404, { error: 'not_found' })
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
  state.base = `http://127.0.0.1:${port}`
  servers.push(server)
  return { state, base: state.base, resourceUrl: `${state.base}/mcp` }
}

const authorizeLocally = async (authorizeUrl: string): Promise<{ code: string; state: string }> => {
  const requested = new URL(authorizeUrl)
  const response = await fetch(authorizeUrl, { redirect: 'manual' })
  expect(response.status).toBe(302)
  const location = response.headers.get('location')
  expect(location).toBeTruthy()
  const redirected = new URL(location as string)
  expect(`${redirected.origin}${redirected.pathname}`).toBe(
    requested.searchParams.get('redirect_uri')
  )
  return {
    code: redirected.searchParams.get('code') ?? '',
    state: redirected.searchParams.get('state') ?? ''
  }
}

const makeProvider = (
  store: McpOAuthStore,
  grant: McpOAuthGrant,
  options: {
    now?: () => number
    interactive?: boolean
    captured?: string[]
    onAuthorizationUrl?: (url: string) => void | Promise<void>
    redirectUrl?: string
  } = {}
): McpOAuthProvider =>
  createMcpOAuthProvider({
    store,
    grant,
    redirectUrl: options.redirectUrl ?? REDIRECT_URL,
    ...(options.now ? { now: options.now } : {}),
    ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
    ...(options.onAuthorizationUrl
      ? { onAuthorizationUrl: options.onAuthorizationUrl }
      : options.captured
        ? { onAuthorizationUrl: (url: string) => void options.captured!.push(url) }
        : {})
  })

const decryptRecord = (codec: CheckpointCodec, bytes: Buffer): McpOAuthStoredRecord =>
  JSON.parse(codec.decrypt(bytes)) as McpOAuthStoredRecord

const readStored = async (store: McpOAuthStore) => {
  const loaded = await store.load()
  expect(loaded.status).toBe('ok')
  if (loaded.status !== 'ok') throw new Error('expected ok')
  return loaded
}

describe('mcp oauth provider', () => {
  it('exposes fixed client metadata, validates the redirect URL and generates random state', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc', url: 'http://127.0.0.1:9999/mcp' }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant)
    expect(provider.redirectUrl).toBe(REDIRECT_URL)
    expect(provider.clientMetadata).toEqual(CLIENT_METADATA)
    const s1 = await provider.state!()
    const s2 = await provider.state!()
    expect(s1).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(s2).not.toBe(s1)
    expect(provider.needsAuthorization).toBe(false)
    for (const bad of [
      'ftp://127.0.0.1:5555/callback',
      'http://127.0.0.1:5555/callback?x=1',
      'http://127.0.0.1:5555/callback#frag',
      'http://user@127.0.0.1:5555/callback',
      'http://auth.example.test:5555/callback'
    ])
      expect(() => makeProvider(store, grant, { redirectUrl: bad })).toThrow(
        'Invalid MCP OAuth provider options.'
      )
  })

  it('runs DCR + PKCE REDIRECT then AUTHORIZED, stores only encrypted data and clears the verifier', async () => {
    const as = await startFakeAs()
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc', url: as.resourceUrl }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec, now: () => 1_000_000 })
    const captured: string[] = []
    let now = 1_000_000
    const provider = makeProvider(store, grant, {
      now: () => now,
      interactive: true,
      captured
    })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    expect(captured).toHaveLength(1)
    expect(provider.needsAuthorization).toBe(false)
    const authorizeUrl = captured[0]
    const query = new URL(authorizeUrl).searchParams
    expect(query.get('redirect_uri')).toBe(REDIRECT_URL)
    expect(query.get('code_challenge_method')).toBe('S256')
    expect(query.get('code_challenge')).toBeTruthy()
    expect(query.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(query.get('response_type')).toBe('code')
    expect(as.state.registerRequests).toHaveLength(1)
    expect(as.state.registerRequests[0]).toMatchObject(CLIENT_METADATA)

    const loadedBefore = await readStored(store)
    expect(loadedBefore.record.tokens).toBeUndefined()
    expect(loadedBefore.record.clientInformation).toMatchObject({ client_id: 'client-1' })
    expect(loadedBefore.record.issuer).toBe(`${as.base}/`)
    expect(loadedBefore.record.authorizationServerUrl).toBe(`${as.base}/`)
    const verifier = await provider.codeVerifier()
    expect(verifier.length).toBeGreaterThan(20)
    const storedJsonBefore = JSON.stringify(loadedBefore.record)
    expect(storedJsonBefore).not.toContain(verifier)
    expect(storedJsonBefore).not.toContain(query.get('state') ?? 'STATE-MISSING')
    expect(storedJsonBefore).not.toContain(authorizeUrl)
    expect(storedJsonBefore).not.toContain('/authorize?')

    const { code, state } = await authorizeLocally(authorizeUrl)
    expect(state).toBe(query.get('state'))
    expect(code).toBeTruthy()
    expect(
      await runAuth(provider, { serverUrl: grant.url, authorizationCode: code, fetchFn: guard })
    ).toBe('AUTHORIZED')
    expect(provider.needsAuthorization).toBe(false)
    await expect(async () => provider.codeVerifier()).rejects.toThrow(MCP_OAUTH_VERIFIER_ERROR)
    const loadedAfter = await readStored(store)
    expect(loadedAfter.record.tokens).toEqual({
      access_token: 'AT-1',
      token_type: 'Bearer',
      refresh_token: 'RT-1',
      scope: 'mcp'
    })
    expect(loadedAfter.record.expiresAt).toBe(1_000_000 + 3_600_000)
    expect(loadedAfter.record.clientInformation?.client_id).toBe('client-1')

    const rawBytes = await fs.readFile(store.filePath)
    const rawText = rawBytes.toString('latin1')
    for (const secret of ['AT-1', 'RT-1', 'client-1', 'code-1', verifier, query.get('state') ?? ''])
      expect(rawText).not.toContain(secret)
    const decrypted = decryptRecord(codec, rawBytes)
    expect(decrypted.tokens?.access_token).toBe('AT-1')
    expect(JSON.stringify(decrypted)).not.toContain(verifier)
    expect(JSON.stringify(decrypted)).not.toContain('code_verifier')
    expect(JSON.stringify(decrypted)).not.toContain(code)

    now = 1_000_000
    const tokensNow = await provider.tokens()
    expect(tokensNow?.access_token).toBe('AT-1')
    expect(tokensNow?.issuer).toBe(loadedAfter.record.issuer)
    expect(tokensNow?.expires_in).toBe(3600)
    now = loadedAfter.record.expiresAt! - 30_000
    expect((await provider.tokens())?.expires_in).toBe(30)
    now = loadedAfter.record.expiresAt! + 5_000
    expect((await provider.tokens())?.expires_in).toBe(0)
  })

  it('reuses stored tokens via refresh on a new provider instance (rotation and omission modes)', async () => {
    for (const refreshMode of ['rotate', 'omit'] as const) {
      const as = await startFakeAs({ refreshMode })
      const root = await makeRoot()
      const { codec } = makeCodec()
      const grant: McpOAuthGrant = { serverId: `svc-${refreshMode}`, url: as.resourceUrl }
      const now = 2_000_000
      const store = createMcpOAuthStore({ rootDir: root, grant, codec, now: () => now })
      const captured: string[] = []
      const provider = makeProvider(store, grant, {
        now: () => now,
        interactive: true,
        captured
      })
      const guard = createMcpOAuthFetchGuard(grant.url, fetch)
      expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
      const { code } = await authorizeLocally(captured[0])
      expect(
        await runAuth(provider, { serverUrl: grant.url, authorizationCode: code, fetchFn: guard })
      ).toBe('AUTHORIZED')
      const firstStored = await readStored(store)
      const initialRefresh = firstStored.record.tokens?.refresh_token
      expect(initialRefresh).toMatch(/^RT-/)

      const provider2 = makeProvider(store, grant, { now: () => now })
      const authorizeQueriesBefore = as.state.authorizeQueries.length
      expect(await runAuth(provider2, { serverUrl: grant.url, fetchFn: guard })).toBe('AUTHORIZED')
      expect('saveDiscoveryState' in provider2).toBe(false)
      expect('saveClientInformation' in provider2).toBe(false)
      expect(as.state.authorizeQueries).toHaveLength(authorizeQueriesBefore)
      expect(provider2.needsAuthorization).toBe(false)
      const lastToken = as.state.tokenRequests.at(-1)
      expect(lastToken?.grantType).toBe('refresh_token')
      expect(lastToken?.params.get('refresh_token')).toBe(initialRefresh)
      const secondStored = await readStored(store)
      expect(secondStored.record.tokens?.access_token).not.toBe('AT-1')
      if (refreshMode === 'rotate') {
        expect(secondStored.record.tokens?.refresh_token).not.toBe(initialRefresh)
        expect(secondStored.record.tokens?.refresh_token).toMatch(/^RT-/)
      } else {
        expect(secondStored.record.tokens?.refresh_token).toBe(initialRefresh)
      }
      expect(secondStored.record.expiresAt).toBe(now + 3_600_000)
      expect(now).toBe(2_000_000)
    }
  })

  it('rejects issuer mismatch, missing metadata and unsafe endpoints without persisting anything', async () => {
    const mismatch = await startFakeAs({ issuerMismatch: true })
    const rootA = await makeRoot()
    const { codec } = makeCodec()
    const grantA: McpOAuthGrant = { serverId: 'svc', url: mismatch.resourceUrl }
    const storeA = createMcpOAuthStore({ rootDir: rootA, grant: grantA, codec })
    const providerA = makeProvider(storeA, grantA, { interactive: true })
    const guardA = createMcpOAuthFetchGuard(grantA.url, fetch)
    await expect(runAuth(providerA, { serverUrl: grantA.url, fetchFn: guardA })).rejects.toThrow(
      MCP_OAUTH_METADATA_ERROR
    )
    expect(mismatch.state.registerRequests).toHaveLength(0)
    expect(await storeA.load()).toEqual({ status: 'absent', revision: null })
    expect(await fs.readdir(rootA)).toEqual([])
    expect(providerA.needsAuthorization).toBe(false)

    const noMetadata = await startFakeAs({ noMetadata: true })
    const rootB = await makeRoot()
    const grantB: McpOAuthGrant = { serverId: 'svc', url: noMetadata.resourceUrl }
    const storeB = createMcpOAuthStore({ rootDir: rootB, grant: grantB, codec })
    const providerB = makeProvider(storeB, grantB, { interactive: true })
    const guardB = createMcpOAuthFetchGuard(grantB.url, fetch)
    await expect(runAuth(providerB, { serverUrl: grantB.url, fetchFn: guardB })).rejects.toThrow(
      MCP_OAUTH_METADATA_ERROR
    )
    expect(noMetadata.state.registerRequests).toHaveLength(0)
    expect(await storeB.load()).toEqual({ status: 'absent', revision: null })

    const httpsResource = 'https://mcp.example.test/mcp'
    const httpsGrant: McpOAuthGrant = { serverId: 'https', url: httpsResource }
    const makeStore = async () =>
      createMcpOAuthStore({ rootDir: await makeRoot(), grant: httpsGrant, codec })
    const validState = () => ({
      authorizationServerUrl: 'https://auth.example.test',
      authorizationServerMetadata: {
        issuer: 'https://auth.example.test',
        authorization_endpoint: 'https://auth.example.test/authorize',
        token_endpoint: 'https://auth.example.test/token',
        registration_endpoint: 'https://auth.example.test/register',
        response_types_supported: ['code']
      }
    })
    const invalidStates: Array<[string, unknown]> = [
      [
        'issuer mismatch',
        {
          ...validState(),
          authorizationServerMetadata: {
            ...validState().authorizationServerMetadata,
            issuer: 'https://other.example.test'
          }
        }
      ],
      ['missing metadata', { authorizationServerUrl: 'https://auth.example.test' }],
      [
        'http authorization endpoint',
        {
          ...validState(),
          authorizationServerMetadata: {
            ...validState().authorizationServerMetadata,
            authorization_endpoint: 'http://auth.example.test/authorize'
          }
        }
      ],
      [
        'http token endpoint',
        {
          ...validState(),
          authorizationServerMetadata: {
            ...validState().authorizationServerMetadata,
            token_endpoint: 'http://auth.example.test/token'
          }
        }
      ],
      [
        'userinfo registration endpoint',
        {
          ...validState(),
          authorizationServerMetadata: {
            ...validState().authorizationServerMetadata,
            registration_endpoint: 'https://user@auth.example.test/register'
          }
        }
      ],
      [
        'fragment registration endpoint',
        {
          ...validState(),
          authorizationServerMetadata: {
            ...validState().authorizationServerMetadata,
            registration_endpoint: 'https://auth.example.test/register#frag'
          }
        }
      ],
      [
        'http authorization server url',
        {
          ...validState(),
          authorizationServerUrl: 'http://auth.example.test'
        }
      ],
      [
        'query issuer',
        {
          ...validState(),
          authorizationServerMetadata: {
            ...validState().authorizationServerMetadata,
            issuer: 'https://auth.example.test/?x=1'
          }
        }
      ]
    ]
    for (const [name, state] of invalidStates) {
      const store = await makeStore()
      const provider = makeProvider(store, httpsGrant, { interactive: true })
      await expect(saveDiscovery(provider, state as never), name).rejects.toThrow(
        MCP_OAUTH_METADATA_ERROR
      )
      expect(await store.load(), name).toEqual({ status: 'absent', revision: null })
      expect(await fs.readdir(path.dirname(store.filePath)), name).toEqual([])
    }
    const loopbackGrant: McpOAuthGrant = { serverId: 'lb', url: 'http://127.0.0.1:7777/mcp' }
    const loopbackStore = createMcpOAuthStore({
      rootDir: await makeRoot(),
      grant: loopbackGrant,
      codec
    })
    const loopbackProvider = makeProvider(loopbackStore, loopbackGrant, { interactive: true })
    await saveDiscovery(loopbackProvider, {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:7777',
        authorization_endpoint: 'http://127.0.0.1:7777/authorize',
        token_endpoint: 'http://127.0.0.1:7777/token',
        response_types_supported: ['code']
      }
    })
    const loopbackStored = await readStored(loopbackStore)
    expect(loopbackStored.record.issuer).toBe('http://127.0.0.1:7777/')

    const httpsStore = await makeStore()
    const httpsProvider = makeProvider(httpsStore, httpsGrant, { interactive: true })
    await saveDiscovery(httpsProvider, validState())
    const httpsStored = await readStored(httpsStore)
    expect(httpsStored.record.issuer).toBe('https://auth.example.test/')
    expect(httpsStored.record.authorizationServerUrl).toBe('https://auth.example.test/')
  })

  it('never persists client information or tokens before a verified issuer and drops credentials on issuer change', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc', url: 'https://mcp.example.test/mcp' }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant, { interactive: true })
    await expect(
      saveClient(provider, { client_id: 'c', issuer: 'https://auth.example.test' })
    ).rejects.toThrow(MCP_OAUTH_METADATA_ERROR)
    await expect(
      saveTokens(provider, {
        access_token: 'AT',
        token_type: 'Bearer',
        issuer: 'https://auth.example.test'
      })
    ).rejects.toThrow(MCP_OAUTH_METADATA_ERROR)
    expect(await store.load()).toEqual({ status: 'absent', revision: null })

    const stateA = {
      authorizationServerUrl: 'https://auth-a.example.test',
      authorizationServerMetadata: {
        issuer: 'https://auth-a.example.test',
        authorization_endpoint: 'https://auth-a.example.test/authorize',
        token_endpoint: 'https://auth-a.example.test/token',
        response_types_supported: ['code']
      }
    }
    await saveDiscovery(provider, stateA)
    await saveClient(provider, {
      client_id: 'client-a',
      issuer: 'https://auth-a.example.test'
    })
    await saveTokens(provider, {
      access_token: 'AT-A',
      token_type: 'Bearer',
      refresh_token: 'RT-A',
      expires_in: 60,
      issuer: 'https://auth-a.example.test'
    })
    const storedA = await readStored(store)
    expect(storedA.record.clientInformation?.client_id).toBe('client-a')
    expect(storedA.record.tokens?.access_token).toBe('AT-A')

    const stateB = {
      authorizationServerUrl: 'https://auth-b.example.test',
      authorizationServerMetadata: {
        issuer: 'https://auth-b.example.test',
        authorization_endpoint: 'https://auth-b.example.test/authorize',
        token_endpoint: 'https://auth-b.example.test/token',
        response_types_supported: ['code']
      }
    }
    await saveDiscovery(provider, stateB)
    const storedB = await readStored(store)
    expect(storedB.record.issuer).toBe('https://auth-b.example.test/')
    expect(storedB.record.clientInformation).toBeUndefined()
    expect(storedB.record.tokens).toBeUndefined()
    expect(storedB.record.expiresAt).toBeUndefined()
  })

  it('propagates fixed conflict/corrupt/unavailable errors and deletes corrupt records only explicitly', async () => {
    const as = await startFakeAs()
    const root = await makeRoot()
    const { codec, state: codecState } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc', url: as.resourceUrl }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const state = {
      authorizationServerUrl: as.base,
      authorizationServerMetadata: {
        issuer: as.base,
        authorization_endpoint: `${as.base}/authorize`,
        token_endpoint: `${as.base}/token`,
        response_types_supported: ['code']
      }
    }
    const provider = makeProvider(store, grant, { interactive: true })
    const otherProvider = makeProvider(store, grant, { interactive: true })
    // Within one flow the observed revision is the baseline; another provider writing a newer
    // revision leaves a legal-hex mismatch that must conflict instead of silently overwriting.
    await inFlow(provider, async () => {
      await provider.saveDiscoveryState!(state)
      await saveDiscovery(otherProvider, {
        ...state,
        authorizationServerMetadata: {
          ...state.authorizationServerMetadata,
          scopes_supported: ['other']
        }
      })
      await expect(
        provider.saveTokens!({ access_token: 'AT-X', token_type: 'Bearer' })
      ).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    })
    const afterConflict = await readStored(store)
    expect(afterConflict.record.tokens).toBeUndefined()

    const corruptBytes = Buffer.from('corrupted-bytes')
    await fs.writeFile(store.filePath, corruptBytes)
    await expect(saveDiscovery(provider, state)).rejects.toThrow(MCP_OAUTH_CORRUPT_ERROR)
    expect(await fs.readFile(store.filePath)).toEqual(corruptBytes)
    // A new flow without a baseline treats 'all' as null (only-if-absent) and conflicts.
    await expect(invalidate(provider, 'all')).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    expect(await fs.readFile(store.filePath)).toEqual(corruptBytes)
    // Explicit disconnect path (Settings/O4) uses unconditional store.delete().
    await store.delete()
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    const freshProvider = makeProvider(store, grant, { interactive: true })
    await inFlow(freshProvider, async () => {
      await freshProvider.saveDiscoveryState!(state)
      expect((await store.load()).status).toBe('ok')
      codecState.available = false
      await expect(freshProvider.saveDiscoveryState!(state)).rejects.toThrow(
        MCP_OAUTH_UNAVAILABLE_ERROR
      )
      await expect(freshProvider.tokens()).rejects.toThrow(MCP_OAUTH_UNAVAILABLE_ERROR)
      // Observed revision in this flow matches the raw file hash; delete works without codec.
      await freshProvider.invalidateCredentials!('all')
    })
    codecState.available = true
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    for (const message of [
      MCP_OAUTH_CONFLICT_ERROR,
      MCP_OAUTH_CORRUPT_ERROR,
      MCP_OAUTH_UNAVAILABLE_ERROR
    ])
      expect(message).not.toMatch(/token|secret|http/i)
  })

  it('handles non-interactive and interactive redirectToAuthorization without storing the URL', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc', url: 'http://127.0.0.1:9999/mcp' }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant)
    const authorizationUrl = new URL(
      'https://auth.example.test/authorize?response_type=code&state=STATE-SECRET&redirect_uri=http%3A%2F%2F127.0.0.1%3A5555%2Fcallback'
    )
    await provider.redirectToAuthorization(authorizationUrl)
    expect(provider.needsAuthorization).toBe(true)
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    expect(await fs.readdir(root)).toEqual([])

    const invalidProvider = makeProvider(store, grant)
    await expect(
      invalidProvider.redirectToAuthorization(new URL('http://auth.example.test/authorize'))
    ).rejects.toThrow(MCP_OAUTH_AUTHORIZATION_URL_ERROR)
    expect(invalidProvider.needsAuthorization).toBe(false)
    await expect(
      invalidProvider.redirectToAuthorization(new URL('https://user@auth.example.test/authorize'))
    ).rejects.toThrow(MCP_OAUTH_AUTHORIZATION_URL_ERROR)
    await expect(
      invalidProvider.redirectToAuthorization(new URL('https://auth.example.test/authorize#frag'))
    ).rejects.toThrow(MCP_OAUTH_AUTHORIZATION_URL_ERROR)

    const handler = vi.fn(async () => undefined)
    const interactive = makeProvider(store, grant, {
      interactive: true,
      onAuthorizationUrl: handler
    })
    await interactive.redirectToAuthorization(
      new URL('https://auth.example.test/authorize?state=X')
    )
    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith('https://auth.example.test/authorize?state=X')
    expect(interactive.needsAuthorization).toBe(false)
    expect(await store.load()).toEqual({ status: 'absent', revision: null })

    const failing = makeProvider(store, grant, {
      interactive: true,
      onAuthorizationUrl: async () => {
        throw new Error('handler failed SECRET-URL')
      }
    })
    let failure: Error | undefined
    try {
      await failing.redirectToAuthorization(
        new URL('https://auth.example.test/authorize?state=STATE-Y')
      )
    } catch (error) {
      failure = error as Error
    }
    expect(failure?.message).toBe(MCP_OAUTH_HANDLER_FAILED_ERROR)
    expect(failure?.message).not.toContain('STATE-Y')
    expect(failure?.message).not.toContain('SECRET-URL')

    const missing = makeProvider(store, grant, { interactive: true })
    await expect(
      missing.redirectToAuthorization(new URL('https://auth.example.test/authorize'))
    ).rejects.toThrow(MCP_OAUTH_HANDLER_UNAVAILABLE_ERROR)
  })

  it('keeps the PKCE verifier in memory only and maps invalidateCredentials scopes onto the store', async () => {
    const as = await startFakeAs()
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc', url: as.resourceUrl }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const captured: string[] = []
    const provider = makeProvider(store, grant, { interactive: true, captured })
    expect(
      await runAuth(provider, {
        serverUrl: grant.url,
        fetchFn: createMcpOAuthFetchGuard(grant.url, fetch)
      })
    ).toBe('REDIRECT')
    const verifier = await provider.codeVerifier()
    expect(JSON.stringify(await store.load())).not.toContain(verifier)
    const secondProvider = makeProvider(store, grant)
    await expect(async () => secondProvider.codeVerifier()).rejects.toThrow(
      MCP_OAUTH_VERIFIER_ERROR
    )
    await secondProvider.saveCodeVerifier('manual-verifier')
    expect(await secondProvider.codeVerifier()).toBe('manual-verifier')
    await invalidate(secondProvider, 'verifier')
    await expect(async () => secondProvider.codeVerifier()).rejects.toThrow(
      MCP_OAUTH_VERIFIER_ERROR
    )

    const { code } = await authorizeLocally(captured[0])
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    expect(
      await runAuth(provider, { serverUrl: grant.url, authorizationCode: code, fetchFn: guard })
    ).toBe('AUTHORIZED')
    await inFlow(provider, async () => {
      await provider.discoveryState!()
      await provider.invalidateCredentials!('tokens')
      let record = (await readStored(store)).record
      expect(record.tokens).toBeUndefined()
      expect(record.expiresAt).toBeUndefined()
      expect(record.clientInformation?.client_id).toBe('client-1')
      expect(record.discoveryState).toBeDefined()

      await provider.invalidateCredentials!('client')
      record = (await readStored(store)).record
      expect(record.clientInformation).toBeUndefined()
      expect(record.discoveryState).toBeDefined()

      await provider.invalidateCredentials!('discovery')
      record = (await readStored(store)).record
      expect(record.discoveryState).toBeUndefined()
      expect(record.resourceMetadataUrl).toBeUndefined()
      expect(record.issuer).toBe(`${as.base}/`)

      await provider.invalidateCredentials!('all')
      expect(await store.load()).toEqual({ status: 'absent', revision: null })
    })
    await expect(invalidate(provider, 'tokens')).resolves.toBeUndefined()
    await expect(invalidate(provider, 'client')).resolves.toBeUndefined()
    await expect(invalidate(provider, 'discovery')).resolves.toBeUndefined()
  })

  it('uses the SDK default resource selection without a validateResourceURL hook', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc', url: 'http://127.0.0.1:7777/mcp' }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant)
    expect('validateResourceURL' in provider).toBe(false)
    expect(provider.validateResourceURL).toBeUndefined()
    await expect(
      selectResourceURL(new URL('http://127.0.0.1:7777/mcp'), provider, {
        resource: 'http://127.0.0.1:7777/mcp',
        authorization_servers: ['http://127.0.0.1:7777']
      })
    ).resolves.toEqual(new URL('http://127.0.0.1:7777/mcp'))
    await expect(
      selectResourceURL(new URL('http://127.0.0.1:7777/mcp'), provider, {
        resource: 'http://127.0.0.1:7777/other',
        authorization_servers: ['http://127.0.0.1:7777']
      })
    ).rejects.toThrow(/does not match expected/)
    await expect(
      selectResourceURL(new URL('http://127.0.0.1:7777/mcp'), provider, {
        resource: 'https://other.example.test/mcp',
        authorization_servers: ['http://127.0.0.1:7777']
      })
    ).rejects.toThrow(/does not match expected/)

    // Pathless PRM resource (no trailing slash) is sent verbatim in the token request.
    const as = await startFakeAs({ prmResource: (base) => base })
    const verbatimGrant: McpOAuthGrant = { serverId: 'svc-verbatim', url: as.resourceUrl }
    const verbatimStore = createMcpOAuthStore({
      rootDir: await makeRoot(),
      grant: verbatimGrant,
      codec
    })
    const captured: string[] = []
    const verbatimProvider = makeProvider(verbatimStore, verbatimGrant, {
      interactive: true,
      captured
    })
    const guard = createMcpOAuthFetchGuard(verbatimGrant.url, fetch)
    expect(await runAuth(verbatimProvider, { serverUrl: verbatimGrant.url, fetchFn: guard })).toBe(
      'REDIRECT'
    )
    const authorizeQuery = new URL(captured[0]).searchParams
    expect(authorizeQuery.get('resource')).toBe(as.base)
    const { code } = await authorizeLocally(captured[0])
    expect(
      await runAuth(verbatimProvider, {
        serverUrl: verbatimGrant.url,
        authorizationCode: code,
        fetchFn: guard
      })
    ).toBe('AUTHORIZED')
    const tokenRequest = as.state.tokenRequests.find(
      (request) => request.grantType === 'authorization_code'
    )
    expect(tokenRequest?.params.get('resource')).toBe(as.base)
  })

  it('reports OAuth availability with fixed reasons and explicit-credential precedence', () => {
    const available = { available: () => true }
    const unavailable = { available: () => false }
    const throwing = {
      available: () => {
        throw new Error('SECRET-CODEC')
      }
    }
    expect(
      mcpOAuthAvailability(
        { transport: 'streamable-http', url: 'https://mcp.example.test/mcp' },
        available
      )
    ).toEqual({
      available: true,
      reason: 'available'
    })
    expect(
      mcpOAuthAvailability({ transport: 'stdio', url: 'https://mcp.example.test/mcp' }, available)
    ).toEqual({
      available: false,
      reason: 'unsupported-transport'
    })
    for (const url of [
      'http://127.0.0.1:7777/mcp',
      'http://localhost:7777/mcp',
      'http://[::1]:7777/mcp'
    ])
      expect(mcpOAuthAvailability({ transport: 'streamable-http', url }, available).available).toBe(
        true
      )
    expect(
      mcpOAuthAvailability(
        { transport: 'streamable-http', url: 'http://mcp.example.test/mcp' },
        available
      )
    ).toEqual({
      available: false,
      reason: 'insecure-resource'
    })
    for (const url of [
      'ftp://mcp.example.test/mcp',
      'https://user@mcp.example.test/mcp',
      'https://mcp.example.test/mcp?x=1',
      'https://mcp.example.test/mcp#frag',
      'not-a-url',
      `https://mcp.example.test/${'a'.repeat(4100)}`
    ])
      expect(
        mcpOAuthAvailability({ transport: 'streamable-http', url }, available).reason,
        url
      ).toBe('invalid-resource-url')
    for (const headers of [new Map([['x', '1']]), new Headers({ x: '1' }), [], 'x']) {
      expect(
        mcpOAuthAvailability(
          {
            transport: 'streamable-http',
            url: 'https://mcp.example.test/mcp',
            headers: headers as never
          },
          available
        )
      ).toEqual({ available: false, reason: 'invalid-headers' })
    }
    expect(
      mcpOAuthAvailability(
        {
          transport: 'streamable-http',
          url: 'https://mcp.example.test/mcp',
          headers: { 'X-Other': 'v' }
        },
        available
      )
    ).toEqual({ available: true, reason: 'available' })
    for (const header of ['Authorization', 'HOST', 'cookie', 'X-Api-Key'])
      expect(
        mcpOAuthAvailability(
          {
            transport: 'streamable-http',
            url: 'https://mcp.example.test/mcp',
            headers: { [header]: 'SECRET' }
          },
          unavailable
        )
      ).toEqual({ available: false, reason: 'explicit-credentials' })
    const badHeaderSets: Array<Record<string, string>> = [
      { Authorization: 'Bearer x', 'X-Bad': 'a\r\nb' },
      { 'X-Bad': 'a\r\nb', Authorization: 'Bearer x' },
      { Cookie: 'a=1', 'X-Also-Bad': 'line\nfeed' },
      { 'X-Also-Bad': 'line\nfeed', Cookie: 'a=1' }
    ]
    for (const headers of badHeaderSets)
      expect(
        mcpOAuthAvailability(
          { transport: 'streamable-http', url: 'https://mcp.example.test/mcp', headers },
          available
        )
      ).toEqual({ available: false, reason: 'invalid-headers' })
    expect(
      mcpOAuthAvailability(
        { transport: 'streamable-http', url: 'https://mcp.example.test/mcp' },
        unavailable
      )
    ).toEqual({
      available: false,
      reason: 'storage-unavailable'
    })
    expect(
      mcpOAuthAvailability(
        { transport: 'streamable-http', url: 'https://mcp.example.test/mcp' },
        throwing
      )
    ).toEqual({ available: false, reason: 'storage-unavailable' })
  })

  it('guards every OAuth fetch by endpoint rule and forces redirect: error', async () => {
    expect(() => createMcpOAuthFetchGuard('http://mcp.example.test/mcp')).toThrow(
      'Invalid MCP OAuth resource URL.'
    )
    const baseFetch = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response('{}', { status: 200 })
    )
    const guard = createMcpOAuthFetchGuard('https://mcp.example.test/mcp', baseFetch)
    await guard('https://auth.example.test/token', { method: 'POST', redirect: 'follow' })
    expect(baseFetch).toHaveBeenCalledTimes(1)
    const [calledInput, calledInit] = baseFetch.mock.calls[0]
    expect(calledInput).toBe('https://auth.example.test/token')
    expect(calledInit?.redirect).toBe('error')
    expect(calledInit?.method).toBe('POST')

    await expect(guard('http://auth.example.test/token')).rejects.toThrow(
      'MCP OAuth request URL is not allowed.'
    )
    await expect(guard('https://user@auth.example.test/token')).rejects.toThrow(
      'MCP OAuth request URL is not allowed.'
    )
    await expect(guard('https://auth.example.test/token#frag')).rejects.toThrow(
      'MCP OAuth request URL is not allowed.'
    )
    expect(baseFetch).toHaveBeenCalledTimes(1)

    const loopbackGuard = createMcpOAuthFetchGuard('http://127.0.0.1:9000/mcp', baseFetch)
    await loopbackGuard('http://127.0.0.1:9000/token')
    expect(baseFetch.mock.calls.at(-1)?.[1]?.redirect).toBe('error')
    await expect(loopbackGuard('http://localhost:9000/token')).resolves.toBeInstanceOf(Response)
    await expect(loopbackGuard('http://auth.example.test/token')).rejects.toThrow(
      'MCP OAuth request URL is not allowed.'
    )

    const requestGuard = createMcpOAuthFetchGuard('https://mcp.example.test/mcp', baseFetch)
    await requestGuard(new Request('https://auth.example.test/token', { method: 'GET' }))
    const lastCall = baseFetch.mock.calls.at(-1)?.[0]
    expect(lastCall).toBeInstanceOf(Request)
    expect((lastCall as Request).redirect).toBe('error')
  })

  it('refuses real loopback redirects with redirect: error and blocks disallowed targets before fetch', async () => {
    const hits = { redirect: 0, target: 0 }
    let port = 0
    const server = createHttpServer((req, res) => {
      if (req.url === '/redirect') {
        hits.redirect += 1
        res.writeHead(302, { location: `http://127.0.0.1:${port}/target` })
        res.end()
        return
      }
      if (req.url === '/target') {
        hits.target += 1
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok')
        return
      }
      res.writeHead(404)
      res.end()
    })
    port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
    })
    servers.push(server)
    const guard = createMcpOAuthFetchGuard(`http://127.0.0.1:${port}/mcp`)
    await expect(guard(`http://127.0.0.1:${port}/redirect`)).rejects.toThrow()
    expect(hits.redirect).toBe(1)
    expect(hits.target).toBe(0)
    const ok = await guard(`http://127.0.0.1:${port}/target`)
    expect(ok.status).toBe(200)
    expect(hits.target).toBe(1)

    const spyFetch = vi.fn(async () => new Response('no', { status: 200 }))
    const strictGuard = createMcpOAuthFetchGuard('https://mcp.example.test/mcp', spyFetch)
    await expect(strictGuard('http://auth.example.test/token')).rejects.toThrow(
      MCP_OAUTH_FETCH_GUARD_ERROR
    )
    await expect(strictGuard('https://user@auth.example.test/token')).rejects.toThrow(
      MCP_OAUTH_FETCH_GUARD_ERROR
    )
    expect(spyFetch).not.toHaveBeenCalled()
  })

  it('stops registration in non-interactive mode while interactive mode still registers', async () => {
    const as = await startFakeAs()
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc-noninteractive', url: as.resourceUrl }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant)
    expect('saveClientInformation' in provider).toBe(false)
    expect(provider.saveClientInformation).toBeUndefined()
    expect('saveDiscoveryState' in provider).toBe(false)
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    await expect(runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).rejects.toThrow(
      'OAuth client information must be saveable for dynamic registration'
    )
    expect(as.state.registerRequests).toHaveLength(0)
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    expect(await fs.readdir(root)).toEqual([])
    expect(provider.needsAuthorization).toBe(false)

    const interactiveStore = createMcpOAuthStore({
      rootDir: await makeRoot(),
      grant,
      codec
    })
    const captured: string[] = []
    const interactive = makeProvider(interactiveStore, grant, { interactive: true, captured })
    expect(await runAuth(interactive, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    expect(as.state.registerRequests).toHaveLength(1)
    expect((await interactiveStore.load()).status).toBe('ok')
    expect(captured).toHaveLength(1)
  })

  it('validates PRM consistency when present and allows missing PRM via resource-origin fallback', async () => {
    const as = await startFakeAs({ noPrm: true })
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc-no-prm', url: as.resourceUrl }
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const captured: string[] = []
    const provider = makeProvider(store, grant, { interactive: true, captured })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    const { code } = await authorizeLocally(captured[0])
    expect(
      await runAuth(provider, { serverUrl: grant.url, authorizationCode: code, fetchFn: guard })
    ).toBe('AUTHORIZED')
    const stored = await readStored(store)
    expect(stored.record.issuer).toBe(`${as.base}/`)
    expect(stored.record.authorizationServerUrl).toBe(`${as.base}/`)
    expect(stored.record.discoveryState?.resourceMetadata).toBeUndefined()
    expect(as.state.registerRequests).toHaveLength(1)

    const foreign = await startFakeAs({ prmResource: () => 'https://other.example.test/mcp' })
    const foreignRoot = await makeRoot()
    const foreignGrant: McpOAuthGrant = { serverId: 'svc-foreign', url: foreign.resourceUrl }
    const foreignStore = createMcpOAuthStore({ rootDir: foreignRoot, grant: foreignGrant, codec })
    const foreignProvider = makeProvider(foreignStore, foreignGrant, { interactive: true })
    await expect(
      runAuth(foreignProvider, {
        serverUrl: foreignGrant.url,
        fetchFn: createMcpOAuthFetchGuard(foreignGrant.url, fetch)
      })
    ).rejects.toThrow(MCP_OAUTH_METADATA_ERROR)
    expect(foreign.state.registerRequests).toHaveLength(0)
    expect(foreign.state.tokenRequests).toHaveLength(0)
    expect(await foreignStore.load()).toEqual({ status: 'absent', revision: null })
    expect(await fs.readdir(foreignRoot)).toEqual([])

    const httpsGrant: McpOAuthGrant = { serverId: 'https', url: 'https://mcp.example.test/mcp' }
    const prmState = (resourceMetadata: unknown) => ({
      authorizationServerUrl: 'https://auth.example.test',
      resourceMetadata,
      authorizationServerMetadata: {
        issuer: 'https://auth.example.test',
        authorization_endpoint: 'https://auth.example.test/authorize',
        token_endpoint: 'https://auth.example.test/token',
        response_types_supported: ['code']
      }
    })
    const validPrm = {
      resource: 'https://mcp.example.test/mcp',
      authorization_servers: ['https://auth.example.test', 'https://auth2.example.test']
    }
    const okRoot = await makeRoot()
    const okStore = createMcpOAuthStore({ rootDir: okRoot, grant: httpsGrant, codec })
    const okProvider = makeProvider(okStore, httpsGrant, { interactive: true })
    await saveDiscovery(okProvider, prmState(validPrm) as never)
    expect((await readStored(okStore)).record.discoveryState?.resourceMetadata).toEqual(validPrm)

    const invalidPrms: unknown[] = [
      {
        resource: 'https://other.example.test/mcp',
        authorization_servers: ['https://auth.example.test']
      },
      {
        resource: 'https://mcp.example.test/other',
        authorization_servers: ['https://auth.example.test']
      },
      {
        resource: 'https://mcp.example.test/mcp?x=1',
        authorization_servers: ['https://auth.example.test']
      },
      {
        resource: 'https://mcp.example.test/mcp',
        authorization_servers: ['https://other.example.test']
      },
      {
        resource: 'https://mcp.example.test/mcp',
        authorization_servers: 'https://auth.example.test'
      },
      { resource: 'https://mcp.example.test/mcp', authorization_servers: [] },
      {
        resource: 'https://mcp.example.test/mcp',
        authorization_servers: ['https://auth.example.test', 42]
      },
      { resource: 'https://mcp.example.test/mcp' }
    ]
    for (const resourceMetadata of invalidPrms) {
      const badRoot = await makeRoot()
      const badStore = createMcpOAuthStore({ rootDir: badRoot, grant: httpsGrant, codec })
      const badProvider = makeProvider(badStore, httpsGrant, { interactive: true })
      await expect(
        saveDiscovery(badProvider, prmState(resourceMetadata) as never),
        JSON.stringify(resourceMetadata)
      ).rejects.toThrow(MCP_OAUTH_METADATA_ERROR)
      expect(await badStore.load()).toEqual({ status: 'absent', revision: null })
      expect(await fs.readdir(badRoot)).toEqual([])
    }
    const originPrmRoot = await makeRoot()
    const originStore = createMcpOAuthStore({ rootDir: originPrmRoot, grant: httpsGrant, codec })
    const originProvider = makeProvider(originStore, httpsGrant, { interactive: true })
    await saveDiscovery(
      originProvider,
      prmState({
        resource: 'https://mcp.example.test',
        authorization_servers: ['https://auth.example.test/']
      }) as never
    )
    expect((await originStore.load()).status).toBe('ok')
  })

  it('detects concurrent refresh-style saves and record deletion with fixed conflicts (no revival)', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-opt', url: 'http://127.0.0.1:7777/mcp' }
    const state = {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:7777',
        authorization_endpoint: 'http://127.0.0.1:7777/authorize',
        token_endpoint: 'http://127.0.0.1:7777/token',
        response_types_supported: ['code']
      }
    }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const p1 = makeProvider(store, grant, { interactive: true })
    await saveDiscovery(p1, state)
    await saveTokens(p1, {
      access_token: 'AT-1',
      token_type: 'Bearer',
      refresh_token: 'RT-1'
    })
    const p2 = makeProvider(store, grant)
    const p3 = makeProvider(store, grant)
    // p2 observes a baseline inside its flow; another instance (p3) writes newer tokens while
    // p2 is still active, so p2's later save must conflict and keep p3's tokens.
    await inFlow(p2, async () => {
      await p2.discoveryState!()
      await p2.tokens()
      await inFlow(p3, async () => {
        await p3.discoveryState!()
        await p3.tokens()
        await p3.saveTokens!({
          access_token: 'AT-B',
          token_type: 'Bearer',
          refresh_token: 'RT-B'
        })
      })
      await expect(
        p2.saveTokens!({ access_token: 'AT-A', token_type: 'Bearer', refresh_token: 'RT-A' })
      ).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    })
    const winner = await readStored(store)
    expect(winner.record.tokens?.access_token).toBe('AT-B')
    expect(winner.record.tokens?.refresh_token).toBe('RT-B')

    const p4 = makeProvider(store, grant, { interactive: true })
    await saveDiscovery(p4, state)
    await saveClient(p4, { client_id: 'client-x', issuer: 'http://127.0.0.1:7777' })
    await store.delete()
    await expect(
      saveTokens(p4, { access_token: 'AT-REVIVE', token_type: 'Bearer' })
    ).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(
      saveClient(p4, { client_id: 'client-y', issuer: 'http://127.0.0.1:7777' })
    ).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    expect(await fs.readdir(root)).toEqual([])
  })

  it('does not revive credentials when the record is deleted while the code exchange is in flight', async () => {
    const reached = deferred<void>()
    const release = deferred<void>()
    const as = await startFakeAs({
      holdToken: { onRequest: () => reached.resolve(), release: release.promise }
    })
    const grant: McpOAuthGrant = { serverId: 'svc-inflight', url: as.resourceUrl }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const captured: string[] = []
    const provider = makeProvider(store, grant, { interactive: true, captured })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    const { code } = await authorizeLocally(captured[0])
    const exchange = runAuth(provider, {
      serverUrl: grant.url,
      authorizationCode: code,
      fetchFn: guard
    })
    const exchangeExpectation = expect(exchange).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await reached.promise
    await store.delete()
    release.resolve()
    await exchangeExpectation
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    expect(await fs.readdir(root)).toEqual([])
  })

  it('rejects stale discoveryState after another instance switches the authorization server', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-switch', url: 'http://127.0.0.1:7777/mcp' }
    const stateA = {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:7777',
        authorization_endpoint: 'http://127.0.0.1:7777/authorize',
        token_endpoint: 'http://127.0.0.1:7777/token',
        response_types_supported: ['code']
      }
    }
    const stateB = {
      authorizationServerUrl: 'http://127.0.0.1:7778',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:7778',
        authorization_endpoint: 'http://127.0.0.1:7778/authorize',
        token_endpoint: 'http://127.0.0.1:7778/token',
        response_types_supported: ['code']
      }
    }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const pOld = makeProvider(store, grant, { interactive: true })
    await saveDiscovery(pOld, stateA)
    await saveTokens(pOld, { access_token: 'AT-A', token_type: 'Bearer' })
    const pNew = makeProvider(store, grant, { interactive: true })
    await saveDiscovery(pNew, stateB)
    await expect(pOld.discoveryState!()).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(
      saveTokens(pOld, { access_token: 'AT-OLD', token_type: 'Bearer' })
    ).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(saveDiscovery(pOld, stateA)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    const stored = await readStored(store)
    expect(stored.record.issuer).toBe('http://127.0.0.1:7778/')
    expect(stored.record.tokens).toBeUndefined()
  })

  it('clamps long expires_in to ten years and rejects negative or non-finite values', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-exp', url: 'http://127.0.0.1:7777/mcp' }
    const state = {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:7777',
        authorization_endpoint: 'http://127.0.0.1:7777/authorize',
        token_endpoint: 'http://127.0.0.1:7777/token',
        response_types_supported: ['code']
      }
    }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const now = 5_000_000
    const store = createMcpOAuthStore({ rootDir: root, grant, codec, now: () => now })
    const provider = makeProvider(store, grant, { interactive: true, now: () => now })
    await saveDiscovery(provider, state)
    await saveTokens(provider, {
      access_token: 'AT-LONG',
      token_type: 'Bearer',
      expires_in: MAX_EXPIRES_IN_SECONDS * 2
    })
    const clamped = await readStored(store)
    expect(clamped.record.expiresAt).toBe(now + MAX_EXPIRES_IN_SECONDS * 1000)
    expect((await provider.tokens())?.expires_in).toBe(MAX_EXPIRES_IN_SECONDS)
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        saveTokens(provider, { access_token: 'AT-BAD', token_type: 'Bearer', expires_in: bad })
      ).rejects.toThrow(MCP_OAUTH_INVALID_TOKENS_ERROR)
    }
    const unchanged = await readStored(store)
    expect(unchanged.record.tokens?.access_token).toBe('AT-LONG')
    expect(unchanged.record.expiresAt).toBe(now + MAX_EXPIRES_IN_SECONDS * 1000)
  })

  it('invalidateCredentials(discovery) clears stored credentials with the discovery state', async () => {
    const as = await startFakeAs()
    const grant: McpOAuthGrant = { serverId: 'svc-inv', url: as.resourceUrl }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const captured: string[] = []
    const provider = makeProvider(store, grant, { interactive: true, captured })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    const { code } = await authorizeLocally(captured[0])
    expect(
      await runAuth(provider, { serverUrl: grant.url, authorizationCode: code, fetchFn: guard })
    ).toBe('AUTHORIZED')
    expect((await readStored(store)).record.tokens).toBeDefined()
    await invalidate(provider, 'discovery')
    const record = (await readStored(store)).record
    expect(record.discoveryState).toBeUndefined()
    expect(record.resourceMetadataUrl).toBeUndefined()
    expect(record.clientInformation).toBeUndefined()
    expect(record.tokens).toBeUndefined()
    expect(record.expiresAt).toBeUndefined()
    expect(record.issuer).toBe(`${as.base}/`)
    await expect(
      saveTokens(provider, { access_token: 'AT', token_type: 'Bearer' })
    ).rejects.toThrow(MCP_OAUTH_METADATA_ERROR)
    await expect(saveClient(provider, { client_id: 'c', issuer: as.base })).rejects.toThrow(
      MCP_OAUTH_METADATA_ERROR
    )
    expect((await readStored(store)).record.tokens).toBeUndefined()
    expect((await store.load()).status).toBe('ok')
  })

  it('single-flights auth per provider, clears after failure and gates write hooks on an active flow', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-flight', url: 'http://127.0.0.1:7777/mcp' }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant, { interactive: true })
    expect('beginFlow' in provider).toBe(false)
    expect('endFlow' in provider).toBe(false)
    const state = {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:7777',
        authorization_endpoint: 'http://127.0.0.1:7777/authorize',
        token_endpoint: 'http://127.0.0.1:7777/token',
        response_types_supported: ['code']
      }
    }
    await expect(provider.saveDiscoveryState!(state as never)).rejects.toThrow(
      MCP_OAUTH_FLOW_INACTIVE_ERROR
    )
    await expect(provider.saveTokens!({ access_token: 'A', token_type: 'Bearer' })).rejects.toThrow(
      MCP_OAUTH_FLOW_INACTIVE_ERROR
    )
    await expect(provider.saveClientInformation!({ client_id: 'c' })).rejects.toThrow(
      MCP_OAUTH_FLOW_INACTIVE_ERROR
    )
    await expect(provider.invalidateCredentials!('tokens')).rejects.toThrow(
      MCP_OAUTH_FLOW_INACTIVE_ERROR
    )
    await expect(provider.invalidateCredentials!('all')).rejects.toThrow(
      MCP_OAUTH_FLOW_INACTIVE_ERROR
    )
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    await expect(provider.tokens()).resolves.toBeUndefined()
    await expect(provider.clientInformation()).resolves.toBeUndefined()
    await expect(provider.discoveryState!()).resolves.toBeUndefined()

    const gate = deferred<string>()
    const authFn = vi.fn(async () => {
      if (authFn.mock.calls.length === 1) return await gate.promise
      if (authFn.mock.calls.length === 2) throw new Error('auth failed')
      return 'ok'
    })
    const flight = createMcpOAuthSingleFlight<{ n: number }, string>(provider, authFn)
    expect(flight.inFlight()).toBe(false)
    const p1 = flight.run({ n: 1 })
    const p2 = flight.run({ n: 2 })
    const p3 = flight.run({ n: 3 })
    expect(p1).toBe(p2)
    expect(p2).toBe(p3)
    expect(flight.inFlight()).toBe(true)
    expect(authFn).toHaveBeenCalledTimes(1)
    expect(authFn).toHaveBeenCalledWith(provider, { n: 1 })
    gate.resolve('first')
    await expect(p1).resolves.toBe('first')
    await expect(p3).resolves.toBe('first')
    expect(flight.inFlight()).toBe(false)
    await expect(flight.run({ n: 4 })).rejects.toThrow('auth failed')
    expect(flight.inFlight()).toBe(false)
    await expect(provider.saveTokens!({ access_token: 'A', token_type: 'Bearer' })).rejects.toThrow(
      MCP_OAUTH_FLOW_INACTIVE_ERROR
    )
    expect(await flight.run({ n: 5 })).toBe('ok')
    expect(flight.inFlight()).toBe(false)
    expect(authFn).toHaveBeenCalledTimes(3)
  })

  it('gates in-flow reads on current-flow verification and validates out-of-flow tokens fresh', async () => {
    const as = await startFakeAs()
    const grant: McpOAuthGrant = { serverId: 'svc-unverified', url: as.resourceUrl }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const reader = makeProvider(store, grant)
    await expect(reader.discoveryState!()).resolves.toBeUndefined()
    const seedState = {
      authorizationServerUrl: as.base,
      resourceMetadata: { resource: as.resourceUrl, authorization_servers: [as.base] },
      authorizationServerMetadata: {
        issuer: as.base,
        authorization_endpoint: `${as.base}/authorize`,
        token_endpoint: `${as.base}/token`,
        registration_endpoint: `${as.base}/register`,
        response_types_supported: ['code']
      }
    }
    const seeder = makeProvider(store, grant, { interactive: true })
    await saveDiscovery(seeder, seedState)
    await saveClient(seeder, { client_id: 'client-other', issuer: as.base })
    await saveTokens(seeder, {
      access_token: 'AT-OTHER',
      token_type: 'Bearer',
      refresh_token: 'RT-OTHER',
      expires_in: 3600
    })
    // Out-of-flow token read validates the stored record fresh; clientInformation stays hidden.
    expect((await reader.tokens())?.access_token).toBe('AT-OTHER')
    await expect(reader.clientInformation()).resolves.toBeUndefined()

    const store2 = createMcpOAuthStore({ rootDir: await makeRoot(), grant, codec })
    const reader2 = makeProvider(store2, grant)
    const seeder2 = makeProvider(store2, grant, { interactive: true })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    let seeded = false
    const injectingFetch: typeof fetch = async (input, init) => {
      if (!seeded) {
        seeded = true
        await saveDiscovery(seeder2, seedState)
        await saveClient(seeder2, { client_id: 'client-other2', issuer: as.base })
        await saveTokens(seeder2, {
          access_token: 'AT-OTHER2',
          token_type: 'Bearer',
          refresh_token: 'RT-OTHER2',
          expires_in: 3600
        })
      }
      return guard(input, init)
    }
    await expect(
      runAuth(reader2, { serverUrl: grant.url, fetchFn: injectingFetch })
    ).rejects.toThrow('OAuth client information must be saveable for dynamic registration')
    expect(as.state.tokenRequests.filter((r) => r.grantType === 'refresh_token')).toHaveLength(0)
    expect((await reader2.tokens())?.access_token).toBe('AT-OTHER2')
    await expect(reader2.clientInformation()).resolves.toBeUndefined()
  })

  it('revalidates the freshly loaded discovery state and never writes back a stale cached one', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-fresh', url: 'http://127.0.0.1:7777/mcp' }
    const baseMetadata = {
      issuer: 'http://127.0.0.1:7777',
      authorization_endpoint: 'http://127.0.0.1:7777/authorize',
      response_types_supported: ['code']
    }
    const state1 = {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        ...baseMetadata,
        token_endpoint: 'http://127.0.0.1:7777/token-one'
      }
    }
    const state2 = {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        ...baseMetadata,
        token_endpoint: 'http://127.0.0.1:7777/token-two'
      }
    }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const p1 = makeProvider(store, grant, { interactive: true })
    await saveDiscovery(p1, state1)
    const p2 = makeProvider(store, grant, { interactive: true })
    await saveDiscovery(p2, state2)
    const fresh = await p1.discoveryState!()
    expect((fresh?.authorizationServerMetadata as { token_endpoint?: string }).token_endpoint).toBe(
      'http://127.0.0.1:7777/token-two'
    )
    await saveTokens(p1, { access_token: 'AT-FRESH', token_type: 'Bearer' })
    const stored = await readStored(store)
    expect(
      (stored.record.discoveryState?.authorizationServerMetadata as { token_endpoint?: string })
        .token_endpoint
    ).toBe('http://127.0.0.1:7777/token-two')
    expect(stored.record.tokens?.access_token).toBe('AT-FRESH')
  })

  it('makes invalidateCredentials(all) conditional on observed revision while explicit store.delete stays unconditional', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-all-cond', url: 'http://127.0.0.1:7777/mcp' }
    const state = {
      authorizationServerUrl: 'http://127.0.0.1:7777',
      authorizationServerMetadata: {
        issuer: 'http://127.0.0.1:7777',
        authorization_endpoint: 'http://127.0.0.1:7777/authorize',
        token_endpoint: 'http://127.0.0.1:7777/token',
        response_types_supported: ['code']
      }
    }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const stale = makeProvider(store, grant, { interactive: true })
    const fresh = makeProvider(store, grant, { interactive: true })
    let before!: Awaited<ReturnType<typeof readStored>>
    await inFlow(stale, async () => {
      await stale.saveDiscoveryState!(state)
      await saveDiscovery(fresh, {
        ...state,
        authorizationServerMetadata: {
          ...state.authorizationServerMetadata,
          scopes_supported: ['fresh']
        }
      })
      before = await readStored(store)
      await expect(stale.invalidateCredentials!('all')).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    })
    const after = await readStored(store)
    expect(after.revision).toBe(before.revision)
    expect(after.record.discoveryState).toEqual(before.record.discoveryState)
    await store.delete()
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
  })

  it('returns REDIRECT with needsAuthorization for a non-interactive provider with a client but no usable token', async () => {
    const as = await startFakeAs()
    const grant: McpOAuthGrant = { serverId: 'svc-redirect', url: as.resourceUrl }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const captured: string[] = []
    const interactive = makeProvider(store, grant, { interactive: true, captured })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    expect(await runAuth(interactive, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    expect(as.state.registerRequests).toHaveLength(1)
    expect(as.state.authorizeQueries).toHaveLength(0)
    const before = await readStored(store)
    const beforeBytes = await fs.readFile(store.filePath)
    expect(before.record.tokens).toBeUndefined()

    const passive = makeProvider(store, grant)
    expect(await runAuth(passive, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    expect(passive.needsAuthorization).toBe(true)
    expect(as.state.registerRequests).toHaveLength(1)
    expect(as.state.authorizeQueries).toHaveLength(0)
    expect(as.state.tokenRequests).toHaveLength(0)
    const after = await readStored(store)
    expect(after.revision).toBe(before.revision)
    expect(await fs.readFile(store.filePath)).toEqual(beforeBytes)
  })

  it('reads valid stored tokens out of flow, ignores tampered records; first in-flow discoveryState() baseline is reset by beginFlow regardless of earlier out-of-flow tokens()', async () => {
    const as = await startFakeAs()
    const grant: McpOAuthGrant = { serverId: 'svc-outside', url: as.resourceUrl }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec, now: () => 1_000_000 })
    const seedState = {
      authorizationServerUrl: as.base,
      resourceMetadata: { resource: as.resourceUrl, authorization_servers: [as.base] },
      authorizationServerMetadata: {
        issuer: as.base,
        authorization_endpoint: `${as.base}/authorize`,
        token_endpoint: `${as.base}/token`,
        registration_endpoint: `${as.base}/register`,
        response_types_supported: ['code']
      }
    }
    const seeder = makeProvider(store, grant, { interactive: true, now: () => 1_000_000 })
    await saveDiscovery(seeder, seedState)
    await saveClient(seeder, { client_id: 'client-1', issuer: as.base })
    await saveTokens(seeder, {
      access_token: 'AT-STORE',
      token_type: 'Bearer',
      refresh_token: 'RT-STORE',
      expires_in: 3600
    })
    const restarted = createMcpOAuthProvider({
      store,
      grant,
      redirectUrl: REDIRECT_URL,
      now: () => 2_000_000
    })
    const tokens = await restarted.tokens()
    expect(tokens).toMatchObject({
      access_token: 'AT-STORE',
      refresh_token: 'RT-STORE',
      issuer: `${as.base}/`,
      expires_in: 2600
    })
    const expired = createMcpOAuthProvider({
      store,
      grant,
      redirectUrl: REDIRECT_URL,
      now: () => 5_000_000
    })
    const expiredTokens = await expired.tokens()
    expect(expiredTokens?.access_token).toBe('AT-STORE')
    expect(expiredTokens?.expires_in).toBe(0)
    await expect(restarted.clientInformation()).resolves.toBeUndefined()

    const raw = await fs.readFile(store.filePath)
    const record = JSON.parse(codec.decrypt(raw)) as Record<string, unknown> & {
      discoveryState: Record<string, unknown>
    }
    await fs.writeFile(
      store.filePath,
      codec.encrypt(JSON.stringify({ ...record, issuer: 'http://127.0.0.1:1/' }))
    )
    await expect(restarted.tokens()).resolves.toBeUndefined()
    const metadata = record.discoveryState.authorizationServerMetadata as Record<string, unknown>
    await fs.writeFile(
      store.filePath,
      codec.encrypt(
        JSON.stringify({
          ...record,
          discoveryState: {
            ...record.discoveryState,
            authorizationServerMetadata: { ...metadata, issuer: 'https://other.example.test' }
          }
        })
      )
    )
    await expect(restarted.tokens()).resolves.toBeUndefined()
    await fs.writeFile(store.filePath, raw)
    expect((await restarted.tokens())?.access_token).toBe('AT-STORE')

    // Same instance: after an out-of-flow tokens() read, the first in-flow discoveryState() still
    // establishes the baseline (beginFlow resets observedRevision, so the earlier read cannot
    // influence it). A concurrent writer during the flow makes the in-flow save conflict.
    const sameInstance = makeProvider(store, grant)
    expect((await sameInstance.tokens())?.access_token).toBe('AT-STORE')
    await inFlow(sameInstance, async () => {
      await sameInstance.discoveryState!()
      const baseline = await readStored(store)
      await saveDiscovery(seeder, {
        ...seedState,
        authorizationServerMetadata: {
          ...seedState.authorizationServerMetadata,
          scopes_supported: ['next']
        }
      })
      expect((await readStored(store)).revision).not.toBe(baseline.revision)
      await expect(
        sameInstance.saveTokens!({ access_token: 'AT-OBS', token_type: 'Bearer' })
      ).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    })
  })

  it('hides in-flow tokens when discoveryState() read absent before another instance wrote a record', async () => {
    const as = await startFakeAs()
    const grant: McpOAuthGrant = { serverId: 'svc-f5', url: as.resourceUrl }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const reader = makeProvider(store, grant)
    const seeder = makeProvider(store, grant, { interactive: true })
    const seedState = {
      authorizationServerUrl: as.base,
      resourceMetadata: { resource: as.resourceUrl, authorization_servers: [as.base] },
      authorizationServerMetadata: {
        issuer: as.base,
        authorization_endpoint: `${as.base}/authorize`,
        token_endpoint: `${as.base}/token`,
        registration_endpoint: `${as.base}/register`,
        response_types_supported: ['code']
      }
    }
    const seen: unknown[] = []
    await inFlow(reader, async () => {
      await expect(reader.discoveryState!()).resolves.toBeUndefined()
      await saveDiscovery(seeder, seedState)
      await saveClient(seeder, { client_id: 'client-f5', issuer: as.base })
      await saveTokens(seeder, {
        access_token: 'AT-F5',
        token_type: 'Bearer',
        refresh_token: 'RT-F5',
        expires_in: 3600
      })
      seen.push(await reader.tokens())
      seen.push(await reader.clientInformation())
    })
    expect(seen).toEqual([undefined, undefined])
  })

  it('shares non-coded runs only for matching options and does not drop a coded callback run', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-f2', url: 'http://127.0.0.1:7777/mcp' }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant)
    const refreshGate = deferred<string>()
    const calls: string[] = []
    const authFn = vi.fn(async (_provider: OAuthClientProvider, options: unknown) => {
      const opts = options as {
        authorizationCode?: string
        scope?: string
        serverUrl?: string
      }
      if (opts.authorizationCode !== undefined) {
        calls.push(`code:${opts.authorizationCode}`)
        return `coded:${opts.authorizationCode}`
      }
      calls.push(`refresh:${opts.scope ?? ''}`)
      if (opts.scope === 'first') return await refreshGate.promise
      return `refresh:${opts.scope ?? ''}`
    })
    const flight = createMcpOAuthSingleFlight<unknown, string>(provider, authFn)
    const r1 = flight.run({ serverUrl: grant.url, scope: 'first' })
    expect(calls).toEqual(['refresh:first'])
    const r1b = flight.run({ serverUrl: new URL(grant.url), scope: 'first' })
    expect(r1b).toBe(r1)
    const rCode = flight.run({
      serverUrl: grant.url,
      scope: 'first',
      authorizationCode: 'CODE-1'
    })
    const rOther = flight.run({ serverUrl: grant.url, scope: 'other' })
    expect(calls).toEqual(['refresh:first'])
    refreshGate.resolve('refreshed')
    await expect(r1).resolves.toBe('refreshed')
    await expect(rCode).resolves.toBe('coded:CODE-1')
    await expect(rOther).resolves.toBe('refresh:other')
    expect(calls).toEqual(['refresh:first', 'code:CODE-1', 'refresh:other'])
  })

  it('rejects a concurrent coded run and rejects non-coded runs while awaiting the browser callback', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-f2b', url: 'http://127.0.0.1:7777/mcp' }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant)
    const gate = deferred<string>()
    let calls = 0
    const flight = createMcpOAuthSingleFlight<unknown, string>(provider, async () => {
      calls += 1
      return await gate.promise
    })
    const coded1 = flight.run({ serverUrl: grant.url, authorizationCode: 'A' })
    const coded2 = flight.run({ serverUrl: grant.url, authorizationCode: 'B' })
    await expect(coded2).rejects.toThrow(MCP_OAUTH_AUTH_IN_PROGRESS_ERROR)
    expect(calls).toBe(1)
    gate.resolve('done')
    await expect(coded1).resolves.toBe('done')
    expect(flight.inFlight()).toBe(false)

    const as = await startFakeAs()
    const grant2: McpOAuthGrant = { serverId: 'svc-await', url: as.resourceUrl }
    const store2 = createMcpOAuthStore({ rootDir: await makeRoot(), grant: grant2, codec })
    const captured: string[] = []
    const interactive = makeProvider(store2, grant2, { interactive: true, captured })
    const guard = createMcpOAuthFetchGuard(grant2.url, fetch)
    expect(await runAuth(interactive, { serverUrl: grant2.url, fetchFn: guard })).toBe('REDIRECT')
    const verifierBefore = await interactive.codeVerifier()
    await expect(runAuth(interactive, { serverUrl: grant2.url, fetchFn: guard })).rejects.toThrow(
      MCP_OAUTH_AWAITING_CALLBACK_ERROR
    )
    expect(await interactive.codeVerifier()).toBe(verifierBefore)
    expect(as.state.registerRequests).toHaveLength(1)
    const { code } = await authorizeLocally(captured[0])
    expect(
      await runAuth(interactive, {
        serverUrl: grant2.url,
        authorizationCode: code,
        fetchFn: guard
      })
    ).toBe('AUTHORIZED')
    await expect(runAuth(interactive, { serverUrl: grant2.url, fetchFn: guard })).resolves.toBe(
      'AUTHORIZED'
    )
  })

  it('caches one single-flight wrapper per provider and guards reentrant starts', async () => {
    const grant: McpOAuthGrant = { serverId: 'svc-f3', url: 'http://127.0.0.1:7777/mcp' }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const provider = makeProvider(store, grant)
    const authFn = vi.fn(async () => 'ok')
    const w1 = createMcpOAuthSingleFlight<unknown, string>(provider, authFn)
    const w2 = createMcpOAuthSingleFlight<unknown, string>(provider, authFn)
    expect(w2).toBe(w1)
    expect(() =>
      createMcpOAuthSingleFlight<unknown, string>(provider, async () => 'other')
    ).toThrow(MCP_OAUTH_INVALID_OPTIONS_ERROR)

    const provider2 = makeProvider(store, grant)
    const gate = deferred<string>()
    let calls = 0
    let reentrant: Promise<string> | undefined
    const flight = createMcpOAuthSingleFlight<{ serverUrl: string; scope?: string }, string>(
      provider2,
      async (_provider, options) => {
        calls += 1
        if (calls === 1) {
          reentrant = flight.run({ serverUrl: options.serverUrl, scope: options.scope })
          return await gate.promise
        }
        return 'second'
      }
    )
    const first = flight.run({ serverUrl: grant.url, scope: 's' })
    expect(calls).toBe(1)
    expect(reentrant).toBe(first)
    expect(flight.run({ serverUrl: grant.url, scope: 's' })).toBe(first)
    gate.resolve('first')
    await expect(first).resolves.toBe('first')
    expect(calls).toBe(1)
    expect(flight.inFlight()).toBe(false)
  })

  it('allows the same provider instance to log in again after the record is deleted', async () => {
    const as = await startFakeAs()
    const grant: McpOAuthGrant = { serverId: 'svc-relogin', url: as.resourceUrl }
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant, codec })
    const captured: string[] = []
    const provider = makeProvider(store, grant, { interactive: true, captured })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    const first = await authorizeLocally(captured[0])
    expect(
      await runAuth(provider, {
        serverUrl: grant.url,
        authorizationCode: first.code,
        fetchFn: guard
      })
    ).toBe('AUTHORIZED')
    expect((await store.load()).status).toBe('ok')
    await store.delete()
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    captured.length = 0
    expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    expect(captured).toHaveLength(1)
    const second = await authorizeLocally(captured[0])
    expect(
      await runAuth(provider, {
        serverUrl: grant.url,
        authorizationCode: second.code,
        fetchFn: guard
      })
    ).toBe('AUTHORIZED')
    const stored = await readStored(store)
    expect(stored.record.tokens?.access_token).toBeTruthy()
    expect(as.state.registerRequests).toHaveLength(2)
  })

  it('resets awaitingCallback after handler failure or failed coded run, and abandon clears interactive state only', async () => {
    // Handler rejection: reset awaitingCallback and clear this flow's verifier.
    const as = await startFakeAs()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = { serverId: 'svc-handler-fail', url: as.resourceUrl }
    const store = createMcpOAuthStore({ rootDir: await makeRoot(), grant, codec })
    let failHandler = true
    const handler = vi.fn(async () => {
      if (failHandler) throw new Error('handler boom SECRET')
    })
    const provider = makeProvider(store, grant, {
      interactive: true,
      onAuthorizationUrl: handler
    })
    const guard = createMcpOAuthFetchGuard(grant.url, fetch)
    await expect(runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).rejects.toThrow(
      MCP_OAUTH_HANDLER_FAILED_ERROR
    )
    await expect(async () => provider.codeVerifier()).rejects.toThrow(MCP_OAUTH_VERIFIER_ERROR)
    failHandler = false
    expect(await runAuth(provider, { serverUrl: grant.url, fetchFn: guard })).toBe('REDIRECT')
    expect(handler).toHaveBeenCalledTimes(2)
    expect((await provider.codeVerifier()).length).toBeGreaterThan(0)

    // Failed coded run (AS invalid_grant): awaitingCallback is cleared when the run settles.
    const as2 = await startFakeAs()
    const grant2: McpOAuthGrant = { serverId: 'svc-invalid-grant', url: as2.resourceUrl }
    const store2 = createMcpOAuthStore({ rootDir: await makeRoot(), grant: grant2, codec })
    const captured: string[] = []
    const interactive = makeProvider(store2, grant2, { interactive: true, captured })
    const guard2 = createMcpOAuthFetchGuard(grant2.url, fetch)
    expect(await runAuth(interactive, { serverUrl: grant2.url, fetchFn: guard2 })).toBe('REDIRECT')
    expect((await interactive.codeVerifier()).length).toBeGreaterThan(0)
    await expect(
      runAuth(interactive, {
        serverUrl: grant2.url,
        authorizationCode: 'BOGUS-CODE',
        fetchFn: guard2
      })
    ).rejects.toThrow()
    expect(await runAuth(interactive, { serverUrl: grant2.url, fetchFn: guard2 })).toBe('REDIRECT')
    expect(captured).toHaveLength(2)

    // abandon: clears awaitingCallback + verifier without touching the store, interactive only.
    const as3 = await startFakeAs()
    const grant3: McpOAuthGrant = { serverId: 'svc-abandon', url: as3.resourceUrl }
    const store3 = createMcpOAuthStore({ rootDir: await makeRoot(), grant: grant3, codec })
    const captured3: string[] = []
    const inter3 = makeProvider(store3, grant3, { interactive: true, captured: captured3 })
    const guard3 = createMcpOAuthFetchGuard(grant3.url, fetch)
    expect(await runAuth(inter3, { serverUrl: grant3.url, fetchFn: guard3 })).toBe('REDIRECT')
    const beforeAbandon = await readStored(store3)
    expect((await inter3.codeVerifier()).length).toBeGreaterThan(0)
    await expect(runAuth(inter3, { serverUrl: grant3.url, fetchFn: guard3 })).rejects.toThrow(
      MCP_OAUTH_AWAITING_CALLBACK_ERROR
    )
    abandonMcpOAuthInteractiveAuthorization(inter3)
    await expect(async () => inter3.codeVerifier()).rejects.toThrow(MCP_OAUTH_VERIFIER_ERROR)
    const afterAbandon = await readStored(store3)
    expect(afterAbandon.revision).toBe(beforeAbandon.revision)
    expect(captured3).toHaveLength(1)
    expect(await runAuth(inter3, { serverUrl: grant3.url, fetchFn: guard3 })).toBe('REDIRECT')
    expect(captured3).toHaveLength(2)

    const passiveStore = createMcpOAuthStore({ rootDir: await makeRoot(), grant: grant3, codec })
    const passive = makeProvider(passiveStore, grant3)
    await passive.saveCodeVerifier('passive-verifier')
    abandonMcpOAuthInteractiveAuthorization(passive)
    expect(await passive.codeVerifier()).toBe('passive-verifier')
    expect(await passiveStore.load()).toEqual({ status: 'absent', revision: null })
  })
})
