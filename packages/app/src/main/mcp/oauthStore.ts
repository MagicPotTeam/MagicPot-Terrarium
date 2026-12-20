/* eslint-disable no-control-regex -- Reject control characters in untrusted OAuth data. */
// Main-only encrypted credential store for MCP OAuth grants. No Electron import: the
// CheckpointCodec-shaped codec is injected (production passes the existing safeStorage codec in O3).
// Nothing is ever written in plaintext; no plaintext fallback or downgrade exists.
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { CheckpointCodec } from '../figplugin/checkpointStore'

export const MCP_OAUTH_STORE_MAX_BYTES = 64 * 1024
export const MCP_OAUTH_CLIENT_INFORMATION_MAX_BYTES = 8 * 1024
export const MCP_OAUTH_DISCOVERY_STATE_MAX_BYTES = 24 * 1024
export const MCP_OAUTH_RESOURCE_METADATA_MAX_BYTES = 8 * 1024
export const MCP_OAUTH_CONFLICT_ERROR = 'MCP authorization changed; reconnect.'
export const MCP_OAUTH_CORRUPT_ERROR =
  'MCP OAuth stored record is corrupt; delete it before saving.'
export const MCP_OAUTH_UNAVAILABLE_ERROR = 'MCP OAuth storage is unavailable.'
export const MCP_OAUTH_INVALID_RECORD_ERROR = 'Invalid MCP OAuth stored record.'
export const MCP_OAUTH_GRANT_ERROR = 'Invalid MCP OAuth grant.'

const MAX_ACCESS_TOKEN_BYTES = 8 * 1024
const MAX_REFRESH_TOKEN_BYTES = 8 * 1024
const MAX_TOKEN_TYPE_BYTES = 64
const MAX_SCOPE_BYTES = 2 * 1024
const MAX_URL_BYTES = 4096
const MAX_SERVER_ID_BYTES = 256
const MAX_JSON_DEPTH = 8
const MAX_JSON_KEYS = 256
const CONTROL = /[\x00-\x1f\x7f]/
const UNUSABLE_REVISION: unique symbol = Symbol('mcp-oauth-unusable-revision')
const HEX_REVISION = /^[0-9a-f]{64}$/
const TOP_LEVEL_KEYS = new Set([
  'version',
  'updatedAt',
  'serverUrl',
  'issuer',
  'authorizationServerUrl',
  'resourceMetadataUrl',
  'clientInformation',
  'tokens',
  'expiresAt',
  'discoveryState'
])
const STORED_KEYS = new Set([
  'serverUrl',
  'issuer',
  'authorizationServerUrl',
  'resourceMetadataUrl',
  'clientInformation',
  'tokens',
  'expiresAt',
  'discoveryState'
])
const TOKEN_KEYS = new Set(['access_token', 'token_type', 'refresh_token', 'scope'])
const DISCOVERY_KEYS = new Set([
  'authorizationServerUrl',
  'resourceMetadataUrl',
  'resourceMetadata',
  'authorizationServerMetadata'
])

export type McpOAuthGrant = Readonly<{
  serverId: string
  url: string
  headers?: Readonly<Record<string, string>>
}>

export type McpOAuthStoredTokens = Readonly<{
  access_token: string
  token_type: string
  refresh_token?: string
  scope?: string
}>

export type McpOAuthStoredData = {
  serverUrl: string
  issuer: string
  authorizationServerUrl: string
  resourceMetadataUrl?: string
  clientInformation?: Record<string, unknown>
  tokens?: McpOAuthStoredTokens
  expiresAt?: number
  discoveryState?: Record<string, unknown>
}

export type McpOAuthStoredRecord = McpOAuthStoredData & Readonly<{ version: 1; updatedAt: number }>

export type McpOAuthLoadResult =
  | { status: 'absent'; revision: null }
  | { status: 'ok'; revision: string; record: McpOAuthStoredRecord }
  | { status: 'corrupt'; revision: null }
  | { status: 'unavailable'; revision: null }

export type McpOAuthStoreOptions = {
  rootDir: string
  grant: McpOAuthGrant
  codec: CheckpointCodec
  /** Main-only test seam; defaults to Date.now. */
  now?: () => number
}

export type McpOAuthStore = {
  readonly grantKey: string
  readonly filePath: string
  readonly serverUrl: string
  load(): Promise<McpOAuthLoadResult>
  save(data: McpOAuthStoredData, expectedRevision: string | null): Promise<{ revision: string }>
  /** Unconditional when expectedRevision is omitted; otherwise deletes only on an exact revision match. */
  delete(expectedRevision?: string | null): Promise<void>
}

const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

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
  if (typeof value !== 'string') return undefined
  if (CONTROL.test(value)) return undefined
  const bytes = Buffer.byteLength(value, 'utf8')
  return bytes >= minBytes && bytes <= maxBytes ? value : undefined
}

/** Loopback hosts accepted for OAuth resources / authorization servers (matches KT). */
export const isLoopbackMcpHost = (hostname: string): boolean => {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === '[::1]' || lower === 'localhost'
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

/** Normalizes an MCP resource URL: https anywhere, http only on a loopback host; no query. */
export const normalizeMcpOAuthResourceUrl = (raw: unknown): string | undefined => {
  const url = parseStrictUrl(raw)
  if (!url) return undefined
  if (url.search !== '' || (typeof raw === 'string' && raw.includes('?'))) return undefined
  if (url.protocol === 'https:') return url.href
  if (url.protocol === 'http:' && isLoopbackMcpHost(url.hostname)) return url.href
  return undefined
}

/** Authorization server URL rule: https, or http only when resource and AS are both loopback. */
export const validateMcpOAuthAuthorizationServerUrl = (
  raw: unknown,
  resourceUrl: string
): string | undefined => {
  const resource = normalizeMcpOAuthResourceUrl(resourceUrl)
  if (!resource) return undefined
  const url = parseStrictUrl(raw)
  if (!url) return undefined
  if (url.search !== '' || (typeof raw === 'string' && raw.includes('?'))) return undefined
  if (url.protocol === 'https:') return url.href
  if (url.protocol !== 'http:') return undefined
  if (!isLoopbackMcpHost(new URL(resource).hostname) || !isLoopbackMcpHost(url.hostname))
    return undefined
  return url.href
}

/** OAuth endpoint rule: https anywhere; http only when resource, AS and the endpoint are loopback. */
export const validateMcpOAuthEndpointUrl = (
  raw: unknown,
  resourceUrl: string,
  authorizationServerUrl: string
): string | undefined => {
  const resource = normalizeMcpOAuthResourceUrl(resourceUrl)
  if (!resource) return undefined
  const as = validateMcpOAuthAuthorizationServerUrl(authorizationServerUrl, resourceUrl)
  if (!as) return undefined
  const url = parseStrictUrl(raw)
  if (!url) return undefined
  if (url.protocol === 'https:') return url.href
  if (url.protocol !== 'http:') return undefined
  if (
    !isLoopbackMcpHost(new URL(resource).hostname) ||
    !isLoopbackMcpHost(new URL(as).hostname) ||
    !isLoopbackMcpHost(url.hostname)
  )
    return undefined
  return url.href
}

/**
 * Validates AS metadata the SDK intentionally does not verify (`auth.js:258-262` does not check that
 * metadata.issuer echoes the discovery URL): issuer must equal the authorization server URL (RFC 8414
 * exact after URL normalization), and authorization/token/registration endpoints must satisfy the
 * scheme/loopback rule. Returns normalized issuer / AS URL, or undefined on any failure.
 */
export const validateMcpAuthorizationServerMetadata = (
  metadata: unknown,
  resourceUrl: string,
  expectedAuthorizationServerUrl: string
):
  | {
      issuer: string
      authorizationServerUrl: string
      metadata: Record<string, unknown>
    }
  | undefined => {
  const resource = normalizeMcpOAuthResourceUrl(resourceUrl)
  if (!resource) return undefined
  const expectedAs = validateMcpOAuthAuthorizationServerUrl(
    expectedAuthorizationServerUrl,
    resource
  )
  if (!expectedAs) return undefined
  if (!isPlainObject(metadata) || !isBoundedJson(metadata, MCP_OAUTH_DISCOVERY_STATE_MAX_BYTES))
    return undefined
  const issuer = validateMcpOAuthAuthorizationServerUrl(metadata.issuer, resource)
  if (!issuer || issuer !== expectedAs) return undefined
  if (!validateMcpOAuthEndpointUrl(metadata.authorization_endpoint, resource, expectedAs))
    return undefined
  if (!validateMcpOAuthEndpointUrl(metadata.token_endpoint, resource, expectedAs)) return undefined
  if (
    metadata.registration_endpoint !== undefined &&
    !validateMcpOAuthEndpointUrl(metadata.registration_endpoint, resource, expectedAs)
  )
    return undefined
  return { issuer, authorizationServerUrl: expectedAs, metadata }
}

/**
 * Grant key: sha256 hex over canonical JSON {version, serverId, normalized URL, sorted lower-case
 * header names with sha256(value)}. Raw header values never reach the key or any file name.
 */
export const deriveMcpOAuthGrantKey = (grant: McpOAuthGrant): string => {
  if (!isPlainObject(grant)) throw new Error(MCP_OAUTH_GRANT_ERROR)
  const serverId = grant.serverId
  if (typeof serverId !== 'string' || boundedText(serverId, 1, MAX_SERVER_ID_BYTES) === undefined)
    throw new Error(MCP_OAUTH_GRANT_ERROR)
  const normalizedUrl = normalizeMcpOAuthResourceUrl(grant.url)
  if (!normalizedUrl) throw new Error(MCP_OAUTH_GRANT_ERROR)
  const headers: Array<[string, string]> = []
  if (grant.headers !== undefined) {
    if (!isPlainObject(grant.headers)) throw new Error(MCP_OAUTH_GRANT_ERROR)
    for (const [rawName, rawValue] of Object.entries(grant.headers)) {
      if (typeof rawValue !== 'string') throw new Error(MCP_OAUTH_GRANT_ERROR)
      const name = rawName.trim().toLowerCase()
      if (!name || CONTROL.test(rawName) || CONTROL.test(rawValue))
        throw new Error(MCP_OAUTH_GRANT_ERROR)
      headers.push([name, sha256Hex(rawValue)])
    }
    headers.sort((left, right) =>
      left[0] === right[0]
        ? left[1] < right[1]
          ? -1
          : left[1] > right[1]
            ? 1
            : 0
        : left[0] < right[0]
          ? -1
          : 1
    )
  }
  return sha256Hex(JSON.stringify({ version: 1, serverId, url: normalizedUrl, headers }))
}

export type McpOAuthValidatedDiscoveryState = {
  issuer: string
  authorizationServerUrl: string
  resourceMetadataUrl?: string
  discoveryState: Record<string, unknown>
}

const resourceMatchesServer = (normalizedResource: string, serverUrl: string): boolean => {
  const requested = new URL(serverUrl)
  const configured = new URL(normalizedResource)
  if (requested.origin !== configured.origin) return false
  const requestedPath = requested.pathname.endsWith('/')
    ? requested.pathname
    : `${requested.pathname}/`
  const configuredPath = configured.pathname.endsWith('/')
    ? configured.pathname
    : `${configured.pathname}/`
  return requestedPath.startsWith(configuredPath)
}

/**
 * Validates a discovery state (AS metadata + optional PRM). Shared by the store and provider:
 * metadata.issuer must equal the authorization server URL, endpoints obey the scheme/loopback rule,
 * and when PRM is present its resource must match the MCP server (same origin + path prefix) and
 * its authorization_servers array must contain the normalized authorization server URL. Missing PRM
 * is allowed (SDK falls back to the resource origin as AS, whose issuer must match).
 */
export const validateMcpOAuthDiscoveryState = (
  state: unknown,
  resourceUrl: string
): McpOAuthValidatedDiscoveryState | undefined => {
  const resource = normalizeMcpOAuthResourceUrl(resourceUrl)
  if (!resource) return undefined
  if (!isPlainObject(state)) return undefined
  for (const key of Object.keys(state)) if (!DISCOVERY_KEYS.has(key)) return undefined
  for (const value of Object.values(state)) {
    if (value === undefined) continue
    if (!isBoundedJson(value, MCP_OAUTH_DISCOVERY_STATE_MAX_BYTES)) return undefined
  }
  const as = validateMcpOAuthAuthorizationServerUrl(state.authorizationServerUrl, resource)
  if (!as) return undefined
  const validated = validateMcpAuthorizationServerMetadata(
    state.authorizationServerMetadata,
    resource,
    as
  )
  if (!validated) return undefined
  let resourceMetadataUrl: string | undefined
  if (state.resourceMetadataUrl !== undefined) {
    resourceMetadataUrl = validateMcpOAuthEndpointUrl(state.resourceMetadataUrl, resource, as)
    if (!resourceMetadataUrl) return undefined
  }
  if (state.resourceMetadata !== undefined) {
    if (
      !isPlainObject(state.resourceMetadata) ||
      !isBoundedJson(state.resourceMetadata, MCP_OAUTH_RESOURCE_METADATA_MAX_BYTES)
    )
      return undefined
    const resourceValue = state.resourceMetadata.resource
    if (typeof resourceValue !== 'string') return undefined
    const normalizedResource = normalizeMcpOAuthResourceUrl(resourceValue)
    if (!normalizedResource || !resourceMatchesServer(normalizedResource, resource))
      return undefined
    const servers = state.resourceMetadata.authorization_servers
    if (!Array.isArray(servers) || servers.length === 0 || servers.length > 32) return undefined
    let containsServer = false
    for (const entry of servers) {
      if (typeof entry !== 'string') return undefined
      const normalizedServer = validateMcpOAuthAuthorizationServerUrl(entry, resource)
      if (!normalizedServer) return undefined
      if (normalizedServer === as) containsServer = true
    }
    if (!containsServer) return undefined
  }
  const normalized: Record<string, unknown> = {
    authorizationServerUrl: as,
    ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}),
    ...(state.resourceMetadata !== undefined
      ? { resourceMetadata: state.resourceMetadata as Record<string, unknown> }
      : {}),
    authorizationServerMetadata: validated.metadata
  }
  if (!isBoundedJson(normalized, MCP_OAUTH_DISCOVERY_STATE_MAX_BYTES)) return undefined
  return {
    issuer: validated.issuer,
    authorizationServerUrl: as,
    ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}),
    discoveryState: normalized
  }
}

const validateDiscoveryState = (
  state: unknown,
  resourceUrl: string,
  expectedIssuer?: string,
  expectedAuthorizationServerUrl?: string
): McpOAuthValidatedDiscoveryState | undefined => {
  const validated = validateMcpOAuthDiscoveryState(state, resourceUrl)
  if (!validated) return undefined
  if (expectedIssuer !== undefined && validated.issuer !== expectedIssuer) return undefined
  if (
    expectedAuthorizationServerUrl !== undefined &&
    validated.authorizationServerUrl !== expectedAuthorizationServerUrl
  )
    return undefined
  return validated
}

const validateStoredData = (data: unknown, grantServerUrl: string): McpOAuthStoredData => {
  if (!isPlainObject(data)) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  for (const key of Object.keys(data))
    if (!STORED_KEYS.has(key)) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  const serverUrl = normalizeMcpOAuthResourceUrl(data.serverUrl)
  if (!serverUrl || serverUrl !== grantServerUrl) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  const authorizationServerUrl = validateMcpOAuthAuthorizationServerUrl(
    data.authorizationServerUrl,
    serverUrl
  )
  if (!authorizationServerUrl) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  const issuer = validateMcpOAuthAuthorizationServerUrl(data.issuer, serverUrl)
  if (!issuer || issuer !== authorizationServerUrl) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  let resourceMetadataUrl: string | undefined
  if (data.resourceMetadataUrl !== undefined) {
    resourceMetadataUrl = validateMcpOAuthEndpointUrl(
      data.resourceMetadataUrl,
      serverUrl,
      authorizationServerUrl
    )
    if (!resourceMetadataUrl) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  }
  let clientInformation: Record<string, unknown> | undefined
  if (data.clientInformation !== undefined) {
    if (
      !isPlainObject(data.clientInformation) ||
      !isBoundedJson(data.clientInformation, MCP_OAUTH_CLIENT_INFORMATION_MAX_BYTES)
    )
      throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    if (data.clientInformation.issuer !== undefined) {
      const clientIssuer = validateMcpOAuthAuthorizationServerUrl(
        data.clientInformation.issuer,
        serverUrl
      )
      if (!clientIssuer || clientIssuer !== authorizationServerUrl)
        throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    }
    clientInformation = data.clientInformation
  }
  let tokens: McpOAuthStoredTokens | undefined
  let expiresAt: number | undefined
  if (data.tokens !== undefined) {
    if (!isPlainObject(data.tokens)) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    for (const key of Object.keys(data.tokens))
      if (!TOKEN_KEYS.has(key)) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    const accessToken = boundedText(data.tokens.access_token, 1, MAX_ACCESS_TOKEN_BYTES)
    const tokenType = boundedText(data.tokens.token_type, 1, MAX_TOKEN_TYPE_BYTES)
    if (!accessToken || !tokenType) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    let refreshToken: string | undefined
    if (data.tokens.refresh_token !== undefined) {
      refreshToken = boundedText(data.tokens.refresh_token, 1, MAX_REFRESH_TOKEN_BYTES)
      if (!refreshToken) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    }
    let scope: string | undefined
    if (data.tokens.scope !== undefined) {
      scope = boundedText(data.tokens.scope, 0, MAX_SCOPE_BYTES)
      if (scope === undefined) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    }
    tokens = {
      access_token: accessToken,
      token_type: tokenType,
      ...(refreshToken !== undefined ? { refresh_token: refreshToken } : {}),
      ...(scope !== undefined ? { scope } : {})
    }
  }
  if (data.expiresAt !== undefined) {
    if (
      typeof data.expiresAt !== 'number' ||
      !Number.isSafeInteger(data.expiresAt) ||
      data.expiresAt < 0
    )
      throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    if (tokens === undefined) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    expiresAt = data.expiresAt
  }
  let discoveryState: Record<string, unknown> | undefined
  if (data.discoveryState !== undefined) {
    const validated = validateDiscoveryState(
      data.discoveryState,
      serverUrl,
      issuer,
      authorizationServerUrl
    )
    if (!validated) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
    discoveryState = validated.discoveryState
  }
  if ((tokens !== undefined || clientInformation !== undefined) && discoveryState === undefined)
    throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  return {
    serverUrl,
    issuer,
    authorizationServerUrl,
    ...(resourceMetadataUrl !== undefined ? { resourceMetadataUrl } : {}),
    ...(clientInformation !== undefined ? { clientInformation } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(discoveryState !== undefined ? { discoveryState } : {})
  }
}

const validateStoredRecord = (value: unknown, grantServerUrl: string): McpOAuthStoredRecord => {
  if (!isPlainObject(value)) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  for (const key of Object.keys(value))
    if (!TOP_LEVEL_KEYS.has(key)) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  if (value.version !== 1) throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  if (
    typeof value.updatedAt !== 'number' ||
    !Number.isSafeInteger(value.updatedAt) ||
    value.updatedAt < 0
  )
    throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
  const { version: _version, updatedAt: _updatedAt, ...data } = value
  const validated = validateStoredData(data, grantServerUrl)
  return { version: 1, updatedAt: value.updatedAt, ...validated }
}

const codecAvailable = (codec: CheckpointCodec): boolean => {
  try {
    return codec.available() === true
  } catch {
    return false
  }
}

const isEnoent = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT'

const KEY_LOCKS = new Map<string, Promise<void>>()

const withKeyLock = async <T>(key: string, operation: () => Promise<T>): Promise<T> => {
  const previous = KEY_LOCKS.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = previous.then(() => current)
  KEY_LOCKS.set(key, chained)
  try {
    await previous
    return await operation()
  } finally {
    release()
    if (KEY_LOCKS.get(key) === chained) KEY_LOCKS.delete(key)
  }
}

type RawState =
  | { kind: 'absent' }
  | { kind: 'unavailable' }
  | { kind: 'corrupt' }
  | { kind: 'ok'; revision: string; record: McpOAuthStoredRecord }

const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200]
const isRetryableRenameError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
}
const renameWithRetry = async (from: string, to: string): Promise<void> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      if (!isRetryableRenameError(error) || attempt >= RENAME_RETRY_DELAYS_MS.length) throw error
      await new Promise<void>((resolve) => {
        setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt])
      })
    }
  }
}

const writeAtomically = async (target: string, bytes: Buffer): Promise<void> => {
  let tempPath = ''
  const failure = () => new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
  try {
    await fs.mkdir(path.dirname(target), { recursive: true })
    tempPath = `${target}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
    const handle = await fs.open(tempPath, 'wx', 0o600)
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(tempPath, target)
    tempPath = ''
  } catch {
    if (tempPath) {
      try {
        await fs.unlink(tempPath)
      } catch {
        /* Ignore temp cleanup failure. */
      }
    }
    throw failure()
  }
}

const INVALID_OPTIONS_ERROR = 'Invalid MCP OAuth store options.'

export function createMcpOAuthStore(options: McpOAuthStoreOptions): McpOAuthStore {
  if (!isPlainObject(options)) throw new Error(INVALID_OPTIONS_ERROR)
  const { codec, grant } = options
  if (
    typeof options.rootDir !== 'string' ||
    options.rootDir.length === 0 ||
    CONTROL.test(options.rootDir)
  )
    throw new Error(INVALID_OPTIONS_ERROR)
  if (
    !codec ||
    typeof codec !== 'object' ||
    typeof codec.available !== 'function' ||
    typeof codec.encrypt !== 'function' ||
    typeof codec.decrypt !== 'function'
  )
    throw new Error(INVALID_OPTIONS_ERROR)
  const now = options.now ?? (() => Date.now())
  if (typeof now !== 'function') throw new Error(INVALID_OPTIONS_ERROR)
  const grantKey = deriveMcpOAuthGrantKey(grant)
  const serverUrl = normalizeMcpOAuthResourceUrl(grant.url)
  if (!serverUrl) throw new Error(MCP_OAUTH_GRANT_ERROR)
  const filePath = path.join(options.rootDir, `${grantKey}.bin`)
  const lockKey = path.resolve(filePath)

  const readState = async (): Promise<RawState> => {
    if (!codecAvailable(codec)) return { kind: 'unavailable' }
    let stat
    try {
      stat = await fs.stat(filePath)
    } catch (error) {
      return isEnoent(error) ? { kind: 'absent' } : { kind: 'unavailable' }
    }
    if (!stat.isFile() || stat.size > MCP_OAUTH_STORE_MAX_BYTES) return { kind: 'corrupt' }
    let bytes: Buffer
    try {
      bytes = await fs.readFile(filePath)
    } catch (error) {
      return isEnoent(error) ? { kind: 'absent' } : { kind: 'unavailable' }
    }
    if (bytes.length > MCP_OAUTH_STORE_MAX_BYTES) return { kind: 'corrupt' }
    let text: string
    try {
      text = codec.decrypt(bytes)
    } catch {
      return { kind: 'corrupt' }
    }
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MCP_OAUTH_STORE_MAX_BYTES)
      return { kind: 'corrupt' }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { kind: 'corrupt' }
    }
    try {
      const record = validateStoredRecord(parsed, serverUrl)
      return { kind: 'ok', revision: sha256Hex(bytes), record }
    } catch {
      return { kind: 'corrupt' }
    }
  }

  return {
    grantKey,
    filePath,
    serverUrl,
    load: () =>
      withKeyLock(lockKey, async () => {
        const state = await readState()
        if (state.kind === 'ok')
          return { status: 'ok', revision: state.revision, record: state.record }
        return { status: state.kind, revision: null }
      }),
    save: (data, expectedRevision) =>
      withKeyLock(lockKey, async () => {
        const state = await readState()
        if (state.kind === 'unavailable') throw new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
        if (state.kind === 'corrupt') throw new Error(MCP_OAUTH_CORRUPT_ERROR)
        if (
          expectedRevision !== null &&
          (typeof expectedRevision !== 'string' || !HEX_REVISION.test(expectedRevision))
        )
          throw new Error(MCP_OAUTH_CONFLICT_ERROR)
        if (state.kind === 'ok') {
          if (expectedRevision !== state.revision) throw new Error(MCP_OAUTH_CONFLICT_ERROR)
        } else if (expectedRevision !== null) {
          throw new Error(MCP_OAUTH_CONFLICT_ERROR)
        }
        const validated = validateStoredData(data, serverUrl)
        const updatedAt = now()
        if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0)
          throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
        const record: McpOAuthStoredRecord = { version: 1, updatedAt, ...validated }
        const json = JSON.stringify(record)
        if (Buffer.byteLength(json, 'utf8') > MCP_OAUTH_STORE_MAX_BYTES)
          throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
        let encrypted: Buffer
        try {
          encrypted = codec.encrypt(json)
        } catch {
          throw new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
        }
        if (
          !Buffer.isBuffer(encrypted) ||
          encrypted.length === 0 ||
          encrypted.length > MCP_OAUTH_STORE_MAX_BYTES
        )
          throw new Error(MCP_OAUTH_INVALID_RECORD_ERROR)
        await writeAtomically(filePath, encrypted)
        return { revision: sha256Hex(encrypted) }
      }),
    delete: (expectedRevision) =>
      withKeyLock(lockKey, async () => {
        if (expectedRevision === undefined) {
          try {
            await fs.unlink(filePath)
          } catch (error) {
            if (!isEnoent(error)) throw new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
          }
          return
        }
        if (
          expectedRevision !== null &&
          (typeof expectedRevision !== 'string' || !HEX_REVISION.test(expectedRevision))
        )
          throw new Error(MCP_OAUTH_CONFLICT_ERROR)
        let current: string | null | typeof UNUSABLE_REVISION = null
        let exists = true
        let stat: Awaited<ReturnType<typeof fs.stat>> | undefined
        try {
          stat = await fs.stat(filePath)
        } catch (error) {
          if (isEnoent(error)) {
            exists = false
          } else {
            throw new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
          }
        }
        if (exists) {
          if (!stat || !stat.isFile() || stat.size > MCP_OAUTH_STORE_MAX_BYTES) {
            // Non-regular or oversized files get a sentinel: it matches neither null nor any hex.
            current = UNUSABLE_REVISION
          } else {
            let bytes: Buffer
            try {
              bytes = await fs.readFile(filePath)
            } catch (error) {
              if (isEnoent(error)) {
                exists = false
                bytes = Buffer.alloc(0)
              } else {
                throw new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
              }
            }
            if (exists)
              current =
                bytes.length > MCP_OAUTH_STORE_MAX_BYTES ? UNUSABLE_REVISION : sha256Hex(bytes)
          }
        }
        // The sentinel never equals null or any hex revision: conditional deletes always conflict.
        if (current !== expectedRevision) throw new Error(MCP_OAUTH_CONFLICT_ERROR)
        if (!exists) return
        try {
          await fs.unlink(filePath)
        } catch (error) {
          if (isEnoent(error)) throw new Error(MCP_OAUTH_CONFLICT_ERROR)
          throw new Error(MCP_OAUTH_UNAVAILABLE_ERROR)
        }
      })
  }
}
