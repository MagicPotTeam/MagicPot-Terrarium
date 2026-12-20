/* eslint-disable no-control-regex -- Reject control characters in untrusted OAuth data. */
// Main-only MCP OAuthClientProvider over oauthStore + endpoint/issuer guards. No Electron, shell,
// browser or network launcher: non-interactive redirects only set needsAuthorization; interactive
// mode hands the validated URL to an injected handler (O3/O4 wires the O1 callback and explicit
// user action). SDK imports are type-only; runtime SDK functions are exercised only by tests.
import { randomBytes } from 'node:crypto'
import type {
  OAuthClientProvider,
  OAuthDiscoveryState
} from '@modelcontextprotocol/sdk/client/auth.js'
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens
} from '@modelcontextprotocol/sdk/shared/auth.js'
import type { CheckpointCodec } from '../figplugin/checkpointStore'
import {
  deriveMcpOAuthGrantKey,
  isLoopbackMcpHost,
  MCP_OAUTH_CLIENT_INFORMATION_MAX_BYTES,
  MCP_OAUTH_CONFLICT_ERROR,
  MCP_OAUTH_CORRUPT_ERROR,
  MCP_OAUTH_UNAVAILABLE_ERROR,
  normalizeMcpOAuthResourceUrl,
  validateMcpOAuthAuthorizationServerUrl,
  validateMcpOAuthDiscoveryState,
  type McpOAuthGrant,
  type McpOAuthStoredData,
  type McpOAuthStoredRecord,
  type McpOAuthStoredTokens,
  type McpOAuthStore,
  type McpOAuthValidatedDiscoveryState
} from './oauthStore'

export const MCP_OAUTH_METADATA_ERROR =
  'MCP authorization server metadata is invalid or has no verified issuer.'
export const MCP_OAUTH_AUTHORIZATION_URL_ERROR = 'MCP authorization URL is not allowed.'
export const MCP_OAUTH_HANDLER_UNAVAILABLE_ERROR = 'MCP authorization handler is unavailable.'
export const MCP_OAUTH_HANDLER_FAILED_ERROR = 'MCP authorization handler failed.'
export const MCP_OAUTH_VERIFIER_ERROR = 'MCP authorization verifier is unavailable.'
export const MCP_OAUTH_FETCH_GUARD_ERROR = 'MCP OAuth request URL is not allowed.'
export const MCP_OAUTH_INVALID_OPTIONS_ERROR = 'Invalid MCP OAuth provider options.'
export const MCP_OAUTH_INVALID_TOKENS_ERROR = 'Invalid MCP OAuth tokens.'
export const MCP_OAUTH_INVALID_CLIENT_ERROR = 'Invalid MCP OAuth client information.'
export const MCP_OAUTH_FLOW_INACTIVE_ERROR = 'MCP authorization flow is not active.'
export const MCP_OAUTH_FLOW_ACTIVE_ERROR = 'MCP authorization flow is already active.'
export const MCP_OAUTH_AUTH_IN_PROGRESS_ERROR = 'MCP authorization is already in progress.'
export const MCP_OAUTH_AWAITING_CALLBACK_ERROR =
  'MCP authorization is waiting for the browser callback.'

type FlowControl = {
  begin: () => object
  end: (token: unknown) => void
  isAwaitingCallback: () => boolean
  clearAwaitingCallback: () => void
  abandonInteractive: () => void
}

// Module-private flow control and single-flight wrappers registered per provider (not on its surface).
const FLOW_CONTROLS = new WeakMap<object, FlowControl>()
const SINGLE_FLIGHTS = new WeakMap<object, { authFn: unknown; flight: unknown }>()

const CONTROL = /[\x00-\x1f\x7f]/
const MAX_URL_BYTES = 4096
const MAX_ACCESS_TOKEN_BYTES = 8 * 1024
const MAX_REFRESH_TOKEN_BYTES = 8 * 1024
const MAX_TOKEN_TYPE_BYTES = 64
const MAX_SCOPE_BYTES = 2 * 1024
const MAX_CODE_VERIFIER_BYTES = 1024
const MAX_EXPIRES_IN_SECONDS = 10 * 365 * 24 * 60 * 60
const MAX_JSON_DEPTH = 8
const MAX_JSON_KEYS = 256
const EXPLICIT_CREDENTIAL_HEADERS = new Set(['authorization', 'host', 'cookie', 'x-api-key'])

export type McpOAuthProviderOptions = {
  store: McpOAuthStore
  grant: McpOAuthGrant
  redirectUrl: string
  /** Default false: never open anything, only mark needsAuthorization. */
  interactive?: boolean
  /** Interactive mode only: receives the validated authorization URL (O3/O4 wire browser + callback). */
  onAuthorizationUrl?: (authorizationUrl: string) => void | Promise<void>
  /** Main-only test seam; defaults to Date.now. */
  now?: () => number
}

export type McpOAuthProvider = OAuthClientProvider & {
  readonly needsAuthorization: boolean
  readonly serverUrl: string
  readonly grantKey: string
}

export type McpOAuthFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export type McpOAuthAvailabilityInput = {
  transport: string
  url?: string
  headers?: Readonly<Record<string, string>>
}

export type McpOAuthAvailabilityReason =
  | 'available'
  | 'unsupported-transport'
  | 'invalid-headers'
  | 'explicit-credentials'
  | 'invalid-resource-url'
  | 'insecure-resource'
  | 'storage-unavailable'

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const isBoundedJson = (value: unknown, maxBytes: number, depth = 0): boolean => {
  if (depth > MAX_JSON_DEPTH) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') <= maxBytes
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_KEYS) return false
    if (!value.every((item) => isBoundedJson(item, maxBytes, depth + 1))) return false
  } else if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length > MAX_JSON_KEYS) return false
    for (const [name, item] of entries) {
      if (Buffer.byteLength(name, 'utf8') > 512) return false
      if (item === undefined) return false
      if (!isBoundedJson(item, maxBytes, depth + 1)) return false
    }
  } else {
    return false
  }
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes
  } catch {
    return false
  }
}

const boundedText = (value: unknown, minBytes: number, maxBytes: number): string | undefined => {
  if (typeof value !== 'string' || CONTROL.test(value)) return undefined
  const bytes = Buffer.byteLength(value, 'utf8')
  return bytes >= minBytes && bytes <= maxBytes ? value : undefined
}

const parseStrictUrl = (raw: unknown): URL | undefined => {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  if (Buffer.byteLength(raw, 'utf8') > MAX_URL_BYTES) return undefined
  if (CONTROL.test(raw) || /\s/.test(raw)) return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.hostname === '' || url.username !== '' || url.password !== '') return undefined
  if (url.hash !== '' || raw.includes('#')) return undefined
  return url
}

const validateRedirectUrl = (raw: unknown): string | undefined => {
  const url = parseStrictUrl(raw)
  if (!url) return undefined
  if (url.search !== '' || (typeof raw === 'string' && raw.includes('?'))) return undefined
  if (url.protocol === 'https:') return url.href
  if (url.protocol === 'http:' && isLoopbackMcpHost(url.hostname)) return url.href
  return undefined
}

const validateAuthorizationUrl = (raw: unknown, resourceUrl: string): string | undefined => {
  const url = parseStrictUrl(raw)
  if (!url) return undefined
  if (url.protocol === 'https:') return url.href
  if (url.protocol !== 'http:') return undefined
  if (!isLoopbackMcpHost(url.hostname) || !isLoopbackMcpHost(new URL(resourceUrl).hostname))
    return undefined
  return url.href
}

type VerifiedDiscovery = McpOAuthValidatedDiscoveryState

const validateDiscoveryStateInput = (state: unknown, resourceUrl: string): VerifiedDiscovery => {
  const validated = validateMcpOAuthDiscoveryState(state, resourceUrl)
  if (!validated) throw new Error(MCP_OAUTH_METADATA_ERROR)
  return validated
}

const clientMetadataFor = (redirectUrl: string): OAuthClientMetadata => ({
  client_name: 'MagicPot',
  redirect_uris: [redirectUrl],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none'
})

export function createMcpOAuthProvider(options: McpOAuthProviderOptions): McpOAuthProvider {
  if (!isPlainObject(options)) throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  const { store, grant } = options
  if (
    !store ||
    typeof store !== 'object' ||
    typeof store.load !== 'function' ||
    typeof store.save !== 'function' ||
    typeof store.delete !== 'function' ||
    !grant ||
    typeof grant !== 'object'
  )
    throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  let grantKey: string
  let serverUrl: string
  try {
    grantKey = deriveMcpOAuthGrantKey(grant)
    const normalized = normalizeMcpOAuthResourceUrl(grant.url)
    if (!normalized) throw new Error('invalid')
    serverUrl = normalized
  } catch {
    throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  }
  if (store.grantKey !== grantKey || store.serverUrl !== serverUrl)
    throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  const redirectUrl = validateRedirectUrl(options.redirectUrl)
  if (!redirectUrl) throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  if (options.interactive !== undefined && typeof options.interactive !== 'boolean')
    throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  if (options.onAuthorizationUrl !== undefined && typeof options.onAuthorizationUrl !== 'function')
    throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  const now = options.now ?? (() => Date.now())
  if (typeof now !== 'function') throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  const interactive = options.interactive === true
  const handler = options.onAuthorizationUrl

  let verified: VerifiedDiscovery | undefined
  let flowVerified = false
  let observedRevision: string | null | undefined = undefined
  let flowActive = false
  let flowToken: object | undefined
  let awaitingCallback = false
  let codeVerifierValue: string | undefined
  let needsAuth = false

  const requireActiveFlow = () => {
    if (!flowActive) throw new Error(MCP_OAUTH_FLOW_INACTIVE_ERROR)
  }
  const beginFlow = (): object => {
    if (flowActive) throw new Error(MCP_OAUTH_FLOW_ACTIVE_ERROR)
    flowActive = true
    flowVerified = false
    // Each flow re-establishes its revision baseline from the first record it observes.
    observedRevision = undefined
    const token = {}
    flowToken = token
    return token
  }
  const endFlow = (token: unknown) => {
    if (!flowActive || token !== flowToken) throw new Error(MCP_OAUTH_FLOW_INACTIVE_ERROR)
    flowActive = false
    flowToken = undefined
  }
  const abandonInteractive = () => {
    if (!interactive) return
    awaitingCallback = false
    codeVerifierValue = undefined
  }

  const loadRecord = async () => {
    const loaded = await store.load()
    if (loaded.status === 'unavailable') throw new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
    if (loaded.status === 'corrupt') throw new Error(MCP_OAUTH_CORRUPT_ERROR)
    if (loaded.status === 'absent') return undefined
    return loaded
  }

  /**
   * Remember the revision seen by a hook. An absent read never clears a previously observed
   * non-null revision, so writes after an external delete keep conflicting instead of reviving.
   */
  const observe = (loaded: { revision: string } | undefined) => {
    if (loaded) observedRevision = loaded.revision
    else if (observedRevision === undefined || observedRevision === null) observedRevision = null
  }

  /**
   * Expected revision for a provider write is the last revision observed through an SDK hook or
   * save, never a revision freshly read just before writing; a record that disappeared after a
   * non-null observation conflicts instead of reviving credentials.
   */
  const expectedRevisionFor = (loaded: { revision: string } | undefined): string | null => {
    if (observedRevision !== undefined) return observedRevision
    return loaded ? loaded.revision : null
  }

  /**
   * Always revalidate the freshly loaded record's discovery state and return that fresh value;
   * the cached `verified` is only used to compare issuer/AS identity.
   */
  const ensureVerified = (
    loaded: { record: McpOAuthStoredRecord } | undefined
  ): VerifiedDiscovery => {
    if (!loaded) {
      if (verified !== undefined || (observedRevision !== undefined && observedRevision !== null))
        throw new Error(MCP_OAUTH_CONFLICT_ERROR)
      throw new Error(MCP_OAUTH_METADATA_ERROR)
    }
    const state = loaded.record.discoveryState
    if (!state) throw new Error(MCP_OAUTH_METADATA_ERROR)
    let next: VerifiedDiscovery
    try {
      next = validateDiscoveryStateInput(state, serverUrl)
    } catch {
      throw new Error(MCP_OAUTH_METADATA_ERROR)
    }
    if (
      next.issuer !== loaded.record.issuer ||
      next.authorizationServerUrl !== loaded.record.authorizationServerUrl
    )
      throw new Error(MCP_OAUTH_CONFLICT_ERROR)
    if (
      verified &&
      (verified.issuer !== next.issuer ||
        verified.authorizationServerUrl !== next.authorizationServerUrl)
    )
      throw new Error(MCP_OAUTH_CONFLICT_ERROR)
    verified = next
    flowVerified = true
    return next
  }

  const mergeBase = (
    loaded: { record: McpOAuthStoredRecord } | undefined,
    discovery: VerifiedDiscovery
  ): McpOAuthStoredData => {
    const sameIssuer =
      loaded !== undefined &&
      loaded.record.issuer === discovery.issuer &&
      loaded.record.authorizationServerUrl === discovery.authorizationServerUrl
    const kept = sameIssuer ? loaded?.record : undefined
    return {
      serverUrl,
      issuer: discovery.issuer,
      authorizationServerUrl: discovery.authorizationServerUrl,
      ...(discovery.resourceMetadataUrl !== undefined
        ? { resourceMetadataUrl: discovery.resourceMetadataUrl }
        : {}),
      discoveryState: discovery.discoveryState,
      ...(kept?.clientInformation !== undefined
        ? { clientInformation: kept.clientInformation }
        : {}),
      ...(kept?.tokens !== undefined ? { tokens: kept.tokens } : {}),
      ...(kept?.expiresAt !== undefined ? { expiresAt: kept.expiresAt } : {})
    }
  }

  const saveClientInformation = async (
    clientInformation: OAuthClientInformationMixed
  ): Promise<void> => {
    requireActiveFlow()
    if (
      !isPlainObject(clientInformation) ||
      !isBoundedJson(clientInformation, MCP_OAUTH_CLIENT_INFORMATION_MAX_BYTES)
    )
      throw new Error(MCP_OAUTH_INVALID_CLIENT_ERROR)
    const loaded = await loadRecord()
    const discovery = ensureVerified(loaded)
    if (clientInformation.issuer !== undefined) {
      const issuer = validateMcpOAuthAuthorizationServerUrl(clientInformation.issuer, serverUrl)
      if (!issuer || issuer !== discovery.authorizationServerUrl)
        throw new Error(MCP_OAUTH_INVALID_CLIENT_ERROR)
    }
    const data: McpOAuthStoredData = {
      ...mergeBase(loaded, discovery),
      clientInformation: clientInformation as Record<string, unknown>
    }
    const saved = await store.save(data, expectedRevisionFor(loaded))
    observedRevision = saved.revision
  }

  const saveDiscoveryState = async (state: OAuthDiscoveryState): Promise<void> => {
    requireActiveFlow()
    const discovery = validateDiscoveryStateInput(state, serverUrl)
    const loaded = await loadRecord()
    if (
      loaded &&
      verified &&
      (verified.issuer !== loaded.record.issuer ||
        verified.authorizationServerUrl !== loaded.record.authorizationServerUrl)
    )
      throw new Error(MCP_OAUTH_CONFLICT_ERROR)
    const data = mergeBase(loaded, discovery)
    const saved = await store.save(data, expectedRevisionFor(loaded))
    observedRevision = saved.revision
    verified = discovery
    flowVerified = true
  }

  const buildTokens = (record: McpOAuthStoredRecord): OAuthTokens | undefined => {
    const stored = record.tokens
    if (!stored) return undefined
    const tokens: OAuthTokens = {
      access_token: stored.access_token,
      token_type: stored.token_type,
      ...(stored.refresh_token !== undefined ? { refresh_token: stored.refresh_token } : {}),
      ...(stored.scope !== undefined ? { scope: stored.scope } : {}),
      issuer: record.issuer
    }
    if (record.expiresAt !== undefined)
      tokens.expires_in = Math.max(0, Math.ceil((record.expiresAt - now()) / 1000))
    return tokens
  }

  const provider: McpOAuthProvider = {
    get redirectUrl() {
      return redirectUrl
    },
    get clientMetadata() {
      return clientMetadataFor(redirectUrl)
    },
    get serverUrl() {
      return serverUrl
    },
    get grantKey() {
      return grantKey
    },
    get needsAuthorization() {
      return needsAuth
    },
    state: () => randomBytes(32).toString('base64url'),
    clientInformation: async (): Promise<OAuthClientInformationMixed | undefined> => {
      // Only the SDK flow uses client information; outside a flow it is never handed out.
      if (!flowActive) return undefined
      const loaded = await loadRecord()
      if (!loaded) {
        observe(undefined)
        return undefined
      }
      if (!flowVerified || !verified) return undefined
      if (
        verified.issuer !== loaded.record.issuer ||
        verified.authorizationServerUrl !== loaded.record.authorizationServerUrl
      )
        throw new Error(MCP_OAUTH_CONFLICT_ERROR)
      observe(loaded)
      const stored = loaded.record.clientInformation
      if (!stored) return undefined
      return { ...stored } as OAuthClientInformationMixed
    },
    tokens: async (): Promise<OAuthTokens | undefined> => {
      if (!flowActive) {
        // Restart/out-of-flow read: validate the stored record fresh without caching verified or
        // touching observedRevision; invalid/corrupt/unavailable records yield no credential.
        const loaded = await store.load()
        if (loaded.status !== 'ok') return undefined
        let validated: VerifiedDiscovery
        try {
          validated = validateDiscoveryStateInput(loaded.record.discoveryState, serverUrl)
        } catch {
          return undefined
        }
        if (
          validated.issuer !== loaded.record.issuer ||
          validated.authorizationServerUrl !== loaded.record.authorizationServerUrl
        )
          return undefined
        return buildTokens(loaded.record)
      }
      const loaded = await loadRecord()
      if (!loaded) {
        observe(undefined)
        return undefined
      }
      if (!flowVerified || !verified) return undefined
      if (
        verified.issuer !== loaded.record.issuer ||
        verified.authorizationServerUrl !== loaded.record.authorizationServerUrl
      )
        throw new Error(MCP_OAUTH_CONFLICT_ERROR)
      observe(loaded)
      return buildTokens(loaded.record)
    },
    saveTokens: async (tokens) => {
      requireActiveFlow()
      if (!isPlainObject(tokens)) throw new Error(MCP_OAUTH_INVALID_TOKENS_ERROR)
      const accessToken = boundedText(tokens.access_token, 1, MAX_ACCESS_TOKEN_BYTES)
      const tokenType = boundedText(tokens.token_type, 1, MAX_TOKEN_TYPE_BYTES)
      if (!accessToken || !tokenType) throw new Error(MCP_OAUTH_INVALID_TOKENS_ERROR)
      let refreshToken: string | undefined
      if (tokens.refresh_token !== undefined) {
        refreshToken = boundedText(tokens.refresh_token, 1, MAX_REFRESH_TOKEN_BYTES)
        if (!refreshToken) throw new Error(MCP_OAUTH_INVALID_TOKENS_ERROR)
      }
      let scope: string | undefined
      if (tokens.scope !== undefined) {
        scope = boundedText(tokens.scope, 0, MAX_SCOPE_BYTES)
        if (scope === undefined) throw new Error(MCP_OAUTH_INVALID_TOKENS_ERROR)
      }
      let expiresIn: number | undefined
      if (tokens.expires_in !== undefined) {
        if (
          typeof tokens.expires_in !== 'number' ||
          !Number.isFinite(tokens.expires_in) ||
          tokens.expires_in < 0
        )
          throw new Error(MCP_OAUTH_INVALID_TOKENS_ERROR)
        // over-long expires_in is clamped to ten years instead of failing a valid exchange
        expiresIn = Math.min(tokens.expires_in, MAX_EXPIRES_IN_SECONDS)
      }
      const loaded = await loadRecord()
      const discovery = ensureVerified(loaded)
      if (tokens.issuer !== undefined) {
        const issuer = validateMcpOAuthAuthorizationServerUrl(tokens.issuer, serverUrl)
        if (!issuer || issuer !== discovery.authorizationServerUrl)
          throw new Error(MCP_OAUTH_INVALID_TOKENS_ERROR)
      }
      const storedTokens: McpOAuthStoredTokens = {
        access_token: accessToken,
        token_type: tokenType,
        ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
        ...(scope !== undefined ? { scope } : {})
      }
      let expiresAt: number | undefined
      if (expiresIn !== undefined) {
        expiresAt = now() + Math.floor(expiresIn * 1000)
        if (!Number.isSafeInteger(expiresAt) || expiresAt < 0)
          throw new Error(MCP_OAUTH_INVALID_TOKENS_ERROR)
      }
      const data: McpOAuthStoredData = {
        ...mergeBase(loaded, discovery),
        tokens: storedTokens,
        ...(expiresAt !== undefined ? { expiresAt } : {})
      }
      const saved = await store.save(data, expectedRevisionFor(loaded))
      observedRevision = saved.revision
      needsAuth = false
      codeVerifierValue = undefined
    },
    redirectToAuthorization: async (authorizationUrl) => {
      const raw =
        authorizationUrl instanceof URL
          ? authorizationUrl.href
          : typeof authorizationUrl === 'string'
            ? authorizationUrl
            : undefined
      const normalized = validateAuthorizationUrl(raw, serverUrl)
      if (!normalized) throw new Error(MCP_OAUTH_AUTHORIZATION_URL_ERROR)
      if (!interactive) {
        // Never open or persist anything here; only flag that a user action is needed.
        needsAuth = true
        return
      }
      if (!handler) throw new Error(MCP_OAUTH_HANDLER_UNAVAILABLE_ERROR)
      awaitingCallback = true
      try {
        await handler(normalized)
      } catch {
        awaitingCallback = false
        codeVerifierValue = undefined
        throw new Error(MCP_OAUTH_HANDLER_FAILED_ERROR)
      }
    },
    saveCodeVerifier: (codeVerifier) => {
      const bounded = boundedText(codeVerifier, 1, MAX_CODE_VERIFIER_BYTES)
      if (!bounded) throw new Error(MCP_OAUTH_VERIFIER_ERROR)
      codeVerifierValue = bounded
    },
    codeVerifier: () => {
      if (!codeVerifierValue) throw new Error(MCP_OAUTH_VERIFIER_ERROR)
      return codeVerifierValue
    },
    invalidateCredentials: async (scope) => {
      requireActiveFlow()
      if (scope === 'verifier') {
        codeVerifierValue = undefined
        return
      }
      if (scope === 'all') {
        // Conditional on the observed revision; explicit Settings disconnect uses store.delete().
        await store.delete(observedRevision === undefined ? null : observedRevision)
        codeVerifierValue = undefined
        verified = undefined
        flowVerified = false
        needsAuth = false
        observedRevision = null
        return
      }
      if (scope !== 'client' && scope !== 'tokens' && scope !== 'discovery') return
      const loaded = await loadRecord()
      if (!loaded) return
      const record = loaded.record
      const base: McpOAuthStoredData = {
        serverUrl: record.serverUrl,
        issuer: record.issuer,
        authorizationServerUrl: record.authorizationServerUrl,
        ...(scope !== 'discovery' && record.resourceMetadataUrl !== undefined
          ? { resourceMetadataUrl: record.resourceMetadataUrl }
          : {}),
        ...(scope !== 'discovery' && record.discoveryState !== undefined
          ? { discoveryState: record.discoveryState }
          : {}),
        ...(scope !== 'discovery' && scope !== 'client' && record.clientInformation !== undefined
          ? { clientInformation: record.clientInformation }
          : {}),
        ...(scope !== 'discovery' && scope !== 'tokens' && record.tokens !== undefined
          ? { tokens: record.tokens }
          : {}),
        ...(scope !== 'discovery' && scope !== 'tokens' && record.expiresAt !== undefined
          ? { expiresAt: record.expiresAt }
          : {})
      }
      const saved = await store.save(base, expectedRevisionFor(loaded))
      observedRevision = saved.revision
      if (scope === 'discovery') {
        verified = undefined
        flowVerified = false
      }
    },
    discoveryState: async (): Promise<OAuthDiscoveryState | undefined> => {
      const loaded = await loadRecord()
      if (!loaded) {
        observe(undefined)
        return undefined
      }
      if (!loaded.record.discoveryState) {
        if (
          verified &&
          (verified.issuer !== loaded.record.issuer ||
            verified.authorizationServerUrl !== loaded.record.authorizationServerUrl)
        )
          throw new Error(MCP_OAUTH_CONFLICT_ERROR)
        observe(loaded)
        return undefined
      }
      const discovery = ensureVerified(loaded)
      observe(loaded)
      return discovery.discoveryState as unknown as OAuthDiscoveryState
    },
    ...(interactive ? { saveClientInformation, saveDiscoveryState } : {})
  }

  FLOW_CONTROLS.set(provider, {
    begin: beginFlow,
    end: endFlow,
    isAwaitingCallback: () => awaitingCallback,
    clearAwaitingCallback: () => {
      awaitingCallback = false
    },
    abandonInteractive
  })
  return provider
}

/**
 * O4 hook for user cancellation or timeout of an interactive login: clears awaitingCallback and
 * the in-memory code verifier without touching the store. No-op for non-interactive providers.
 */
export function abandonMcpOAuthInteractiveAuthorization(provider: McpOAuthProvider): void {
  if (!provider || typeof provider !== 'object') return
  const control = FLOW_CONTROLS.get(provider)
  control?.abandonInteractive()
}

export type McpOAuthSingleFlight<TOptions, TResult> = {
  run(options: TOptions): Promise<TResult>
  inFlight(): boolean
}

type ParsedRunOptions = { coded: boolean; key: string }

const parseRunOptions = (options: unknown): ParsedRunOptions => {
  const record = (options !== null && typeof options === 'object' ? options : {}) as Record<
    string,
    unknown
  >
  const stringify = (value: unknown): string =>
    value instanceof URL ? value.href : value === undefined || value === null ? '' : String(value)
  return {
    coded: record.authorizationCode !== undefined,
    key: `${stringify(record.serverUrl)}\u0000${stringify(record.scope)}\u0000${stringify(
      record.resourceMetadataUrl
    )}`
  }
}

/**
 * Runs the SDK auth flow with at most one in-flight execution per provider and returns the same
 * wrapper for repeated calls with the same authFn. Non-coded runs share only when serverUrl/scope/
 * resourceMetadataUrl match; coded runs wait for a non-coded flow, reject against another coded
 * flow, and are rejected while an interactive provider awaits its browser callback.
 */
export function createMcpOAuthSingleFlight<TOptions, TResult>(
  provider: McpOAuthProvider,
  authFn: (provider: OAuthClientProvider, options: TOptions) => Promise<TResult>
): McpOAuthSingleFlight<TOptions, TResult> {
  if (!provider || typeof provider !== 'object') throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  const control = FLOW_CONTROLS.get(provider)
  if (!control || typeof authFn !== 'function') throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
  const existing = SINGLE_FLIGHTS.get(provider)
  if (existing) {
    if (existing.authFn !== authFn) throw new Error(MCP_OAUTH_INVALID_OPTIONS_ERROR)
    return existing.flight as McpOAuthSingleFlight<TOptions, TResult>
  }
  type Active = { promise: Promise<TResult>; coded: boolean; key: string }
  let active: Active | undefined

  const startFlow = (options: TOptions, info: ParsedRunOptions): Promise<TResult> => {
    const token = control.begin()
    let resolve!: (value: TResult | PromiseLike<TResult>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<TResult>((res, rej) => {
      resolve = res
      reject = rej
    })
    // Assign active before calling authFn so a synchronous reentrant run cannot start a second flow.
    active = { promise, coded: info.coded, key: info.key }
    const clear = () => {
      if (active?.promise === promise) active = undefined
    }
    void promise.then(clear, clear)
    let result: Promise<TResult>
    try {
      result = Promise.resolve(authFn(provider, options))
    } catch (error) {
      result = Promise.reject(error)
    }
    const finish = () => {
      try {
        control.end(token)
      } catch {
        /* token mismatch is impossible for a started flow */
      }
      if (info.coded) control.clearAwaitingCallback()
    }
    result.then(
      (value) => {
        finish()
        resolve(value)
      },
      (error) => {
        finish()
        reject(error)
      }
    )
    return promise
  }

  const run = (options: TOptions): Promise<TResult> => {
    const info = parseRunOptions(options)
    if (!info.coded && control.isAwaitingCallback())
      return Promise.reject(new Error(MCP_OAUTH_AWAITING_CALLBACK_ERROR))
    if (!active) {
      try {
        return startFlow(options, info)
      } catch (error) {
        return Promise.reject(error)
      }
    }
    if (info.coded) {
      if (active.coded) return Promise.reject(new Error(MCP_OAUTH_AUTH_IN_PROGRESS_ERROR))
      const waiting = active.promise
      return waiting.then(
        () => run(options),
        () => run(options)
      )
    }
    if (!active.coded && active.key === info.key) return active.promise
    const waiting = active.promise
    return waiting.then(
      () => run(options),
      () => run(options)
    )
  }
  const flight: McpOAuthSingleFlight<TOptions, TResult> = {
    run,
    inFlight: () => active !== undefined
  }
  SINGLE_FLIGHTS.set(provider, { authFn, flight })
  return flight
}

export function mcpOAuthAvailability(
  input: McpOAuthAvailabilityInput,
  codec: Pick<CheckpointCodec, 'available'>
): { available: boolean; reason: McpOAuthAvailabilityReason } {
  if (!input || typeof input !== 'object' || input.transport !== 'streamable-http')
    return { available: false, reason: 'unsupported-transport' }
  if (input.headers !== undefined) {
    if (!isPlainObject(input.headers)) return { available: false, reason: 'invalid-headers' }
    const entries = Object.entries(input.headers)
    for (const [name, value] of entries) {
      if (typeof value !== 'string' || CONTROL.test(name) || CONTROL.test(value))
        return { available: false, reason: 'invalid-headers' }
    }
    for (const [name] of entries) {
      if (EXPLICIT_CREDENTIAL_HEADERS.has(name.trim().toLowerCase()))
        return { available: false, reason: 'explicit-credentials' }
    }
  }
  if (
    typeof input.url !== 'string' ||
    input.url.length === 0 ||
    Buffer.byteLength(input.url, 'utf8') > MAX_URL_BYTES
  )
    return { available: false, reason: 'invalid-resource-url' }
  if (CONTROL.test(input.url) || /\s/.test(input.url))
    return { available: false, reason: 'invalid-resource-url' }
  let url: URL
  try {
    url = new URL(input.url)
  } catch {
    return { available: false, reason: 'invalid-resource-url' }
  }
  if (
    url.hostname === '' ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    input.url.includes('#') ||
    url.search !== '' ||
    input.url.includes('?')
  )
    return { available: false, reason: 'invalid-resource-url' }
  if (url.protocol === 'http:') {
    if (!isLoopbackMcpHost(url.hostname)) return { available: false, reason: 'insecure-resource' }
  } else if (url.protocol !== 'https:') {
    return { available: false, reason: 'invalid-resource-url' }
  }
  let storageOk = false
  try {
    storageOk = typeof codec?.available === 'function' && codec.available() === true
  } catch {
    storageOk = false
  }
  if (!storageOk) return { available: false, reason: 'storage-unavailable' }
  return { available: true, reason: 'available' }
}

/**
 * Wraps a fetch implementation so every OAuth-flow request URL satisfies the endpoint rule
 * (https, or http only when resource and target are loopback; no userinfo/fragment) and never
 * follows redirects (`redirect: 'error'`). Difference vs KT's per-hop `check_request`: redirects
 * are refused outright instead of being re-validated per hop, so no second hop is ever fetched.
 */
export function createMcpOAuthFetchGuard(
  resourceUrl: string,
  baseFetch?: McpOAuthFetch
): McpOAuthFetch {
  const normalizedResource = normalizeMcpOAuthResourceUrl(resourceUrl)
  if (!normalizedResource) throw new Error('Invalid MCP OAuth resource URL.')
  const resourceLoopback = isLoopbackMcpHost(new URL(normalizedResource).hostname)
  const fetchImpl: McpOAuthFetch =
    baseFetch ?? ((input, init) => fetch(input as string | URL | Request, init))
  return async (input, init) => {
    let rawUrl: string | undefined
    if (typeof input === 'string') rawUrl = input
    else if (input instanceof URL) rawUrl = input.href
    else if (typeof Request !== 'undefined' && input instanceof Request) rawUrl = input.url
    if (rawUrl === undefined) throw new Error(MCP_OAUTH_FETCH_GUARD_ERROR)
    if (CONTROL.test(rawUrl) || /\s/.test(rawUrl)) throw new Error(MCP_OAUTH_FETCH_GUARD_ERROR)
    let target: URL
    try {
      target = new URL(rawUrl)
    } catch {
      throw new Error(MCP_OAUTH_FETCH_GUARD_ERROR)
    }
    if (
      target.hostname === '' ||
      target.username !== '' ||
      target.password !== '' ||
      target.hash !== '' ||
      rawUrl.includes('#')
    )
      throw new Error(MCP_OAUTH_FETCH_GUARD_ERROR)
    const allowed =
      target.protocol === 'https:' ||
      (target.protocol === 'http:' && resourceLoopback && isLoopbackMcpHost(target.hostname))
    if (!allowed) throw new Error(MCP_OAUTH_FETCH_GUARD_ERROR)
    const guardedInit: RequestInit = { ...(init ?? {}), redirect: 'error' }
    if (typeof Request !== 'undefined' && input instanceof Request) {
      let request: Request
      try {
        request = new Request(input, guardedInit)
      } catch {
        throw new Error(MCP_OAUTH_FETCH_GUARD_ERROR)
      }
      return await fetchImpl(request)
    }
    return await fetchImpl(input, guardedInit)
  }
}
