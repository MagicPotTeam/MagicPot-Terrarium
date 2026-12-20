import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CheckpointCodec } from '../figplugin/checkpointStore'
import {
  createMcpOAuthStore,
  deriveMcpOAuthGrantKey,
  MCP_OAUTH_CONFLICT_ERROR,
  MCP_OAUTH_CORRUPT_ERROR,
  MCP_OAUTH_INVALID_RECORD_ERROR,
  MCP_OAUTH_STORE_MAX_BYTES,
  MCP_OAUTH_UNAVAILABLE_ERROR,
  normalizeMcpOAuthResourceUrl,
  validateMcpAuthorizationServerMetadata,
  validateMcpOAuthEndpointUrl,
  type McpOAuthGrant,
  type McpOAuthStoredData
} from './oauthStore'

const tempRoots: string[] = []

afterEach(async () => {
  for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true })
})

const makeRoot = async (): Promise<string> => {
  await fs.mkdir(os.tmpdir(), { recursive: true })
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'o2-store-'))
  tempRoots.push(dir)
  return dir
}

const makeCodec = (initialAvailable = true) => {
  const state = { available: initialAvailable, failEncrypt: false, failDecrypt: false }
  const codec: CheckpointCodec = {
    available: () => state.available,
    encrypt: (text) => {
      if (state.failEncrypt) throw new Error('encrypt failed SECRET-DETAIL')
      return Buffer.from(Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a))
    },
    decrypt: (data) => {
      if (state.failDecrypt) throw new Error('decrypt failed SECRET-DETAIL')
      return Buffer.from([...data].map((byte) => byte ^ 0x5a)).toString('utf8')
    }
  }
  return { codec, state }
}

const GRANT: McpOAuthGrant = {
  serverId: 'svc-1',
  url: 'http://127.0.0.1:9999/mcp',
  headers: {}
}

const BASE_DATA = (): McpOAuthStoredData => ({
  serverUrl: 'http://127.0.0.1:9999/mcp',
  issuer: 'http://127.0.0.1:9999/',
  authorizationServerUrl: 'http://127.0.0.1:9999/',
  discoveryState: {
    authorizationServerUrl: 'http://127.0.0.1:9999/',
    authorizationServerMetadata: {
      issuer: 'http://127.0.0.1:9999',
      authorization_endpoint: 'http://127.0.0.1:9999/authorize',
      token_endpoint: 'http://127.0.0.1:9999/token',
      registration_endpoint: 'http://127.0.0.1:9999/register'
    }
  }
})

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

describe('mcp oauth store', () => {
  it('derives a deterministic sha256 grant key without exposing header values', () => {
    const keyA = deriveMcpOAuthGrantKey({
      serverId: 'svc-1',
      url: 'http://127.0.0.1:9999/mcp',
      headers: { Authorization: 'Bearer HEADER-SECRET-1', 'X-Extra': 'value-two' }
    })
    const keyB = deriveMcpOAuthGrantKey({
      serverId: 'svc-1',
      url: 'HTTP://127.0.0.1:9999/mcp',
      headers: { 'x-extra': 'value-two', authorization: 'Bearer HEADER-SECRET-1' }
    })
    expect(keyA).toMatch(/^[0-9a-f]{64}$/)
    expect(keyB).toBe(keyA)
    expect(keyA).not.toContain('HEADER-SECRET-1')
    expect(
      deriveMcpOAuthGrantKey({
        serverId: 'svc-1',
        url: 'http://127.0.0.1:9999/mcp',
        headers: { Authorization: 'Bearer OTHER-SECRET' }
      })
    ).not.toBe(keyA)
    expect(
      deriveMcpOAuthGrantKey({
        serverId: 'svc-2',
        url: 'http://127.0.0.1:9999/mcp',
        headers: { Authorization: 'Bearer HEADER-SECRET-1', 'X-Extra': 'value-two' }
      })
    ).not.toBe(keyA)
  })

  it('encrypts records at rest, round-trips through a new store and keeps header values out of disk', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const grant: McpOAuthGrant = {
      serverId: 'svc-1',
      url: 'http://127.0.0.1:9999/mcp',
      headers: { Authorization: 'Bearer HEADER-SECRET-9' }
    }
    const now = () => 5_000
    const store = createMcpOAuthStore({ rootDir: root, grant, codec, now })
    expect(store.filePath).toBe(path.join(root, `${store.grantKey}.bin`))
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    const data: McpOAuthStoredData = {
      ...BASE_DATA(),
      clientInformation: {
        client_id: 'CID-123',
        client_secret: 'CSECRET-456',
        issuer: 'http://127.0.0.1:9999'
      },
      tokens: {
        access_token: 'AT-SECRET-789',
        token_type: 'Bearer',
        refresh_token: 'RT-SECRET-000',
        scope: 'mcp'
      },
      expiresAt: 4_000_000
    }
    const saved = await store.save(data, null)
    expect(saved.revision).toMatch(/^[0-9a-f]{64}$/)
    const rawBytes = await fs.readFile(store.filePath)
    expect(rawBytes.length).toBeLessThanOrEqual(MCP_OAUTH_STORE_MAX_BYTES)
    const rawText = rawBytes.toString('latin1')
    for (const secret of [
      'CID-123',
      'CSECRET-456',
      'AT-SECRET-789',
      'RT-SECRET-000',
      'HEADER-SECRET-9'
    ])
      expect(rawText).not.toContain(secret)
    expect(path.basename(store.filePath)).not.toContain('HEADER-SECRET-9')
    const entries = await fs.readdir(root)
    expect(entries).toEqual([`${store.grantKey}.bin`])

    const reopened = createMcpOAuthStore({ rootDir: root, grant, codec, now })
    const loaded = await reopened.load()
    expect(loaded.status).toBe('ok')
    if (loaded.status !== 'ok') throw new Error('expected ok')
    expect(loaded.revision).toBe(sha256(rawBytes))
    expect(loaded.record.version).toBe(1)
    expect(loaded.record.updatedAt).toBe(5_000)
    expect(loaded.record.serverUrl).toBe('http://127.0.0.1:9999/mcp')
    expect(loaded.record.issuer).toBe('http://127.0.0.1:9999/')
    expect(loaded.record.authorizationServerUrl).toBe('http://127.0.0.1:9999/')
    expect(loaded.record.tokens).toEqual({
      access_token: 'AT-SECRET-789',
      token_type: 'Bearer',
      refresh_token: 'RT-SECRET-000',
      scope: 'mcp'
    })
    expect(loaded.record.expiresAt).toBe(4_000_000)
    expect(loaded.record.clientInformation?.client_id).toBe('CID-123')
  })

  it('rejects invalid records without writing and never persists credentials without a verified issuer', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant: GRANT, codec })
    const invalidCases: unknown[] = [
      { ...BASE_DATA(), tokens: { access_token: 'A', token_type: 'Bearer' }, issuer: '' },
      (() => {
        const data = BASE_DATA()
        delete (data as { issuer?: string }).issuer
        return { ...data, tokens: { access_token: 'A', token_type: 'Bearer' } }
      })(),
      (() => {
        const data = BASE_DATA()
        delete (data as { issuer?: string }).issuer
        return { ...data, clientInformation: { client_id: 'c' } }
      })(),
      {
        ...BASE_DATA(),
        issuer: 'http://127.0.0.1:9998/',
        tokens: { access_token: 'A', token_type: 'Bearer' }
      },
      {
        ...BASE_DATA(),
        serverUrl: 'https://mcp.example.test/mcp',
        issuer: 'http://auth.example.test/',
        authorizationServerUrl: 'http://auth.example.test/',
        discoveryState: undefined
      },
      {
        ...BASE_DATA(),
        discoveryState: {
          authorizationServerUrl: 'http://127.0.0.1:9999/',
          authorizationServerMetadata: {
            issuer: 'http://127.0.0.1:9999',
            authorization_endpoint: 'http://127.0.0.1:9999/authorize',
            token_endpoint: 'http://127.0.0.1:9999/token'
          }
        },
        tokens: { access_token: 'A', token_type: 'Bearer' },
        issuer: 'http://127.0.0.1:9999/',
        unknownField: true
      },
      { ...BASE_DATA(), tokens: { access_token: '', token_type: 'Bearer' } },
      { ...BASE_DATA(), tokens: { access_token: 'A', token_type: 'Bearer' }, expiresAt: -1 },
      {
        ...BASE_DATA(),
        clientInformation: { client_id: 'c', issuer: 'https://other.example.test' }
      },
      { ...BASE_DATA(), clientInformation: { blob: 'x'.repeat(9000) } },
      { ...BASE_DATA(), tokens: { access_token: 'x'.repeat(9000), token_type: 'Bearer' } },
      {
        serverUrl: 'http://127.0.0.1:9999/mcp',
        issuer: 'http://127.0.0.1:9999/',
        authorizationServerUrl: 'http://127.0.0.1:9999/',
        tokens: { access_token: 'A', token_type: 'Bearer' }
      },
      {
        serverUrl: 'http://127.0.0.1:9999/mcp',
        issuer: 'http://127.0.0.1:9999/',
        authorizationServerUrl: 'http://127.0.0.1:9999/',
        clientInformation: { client_id: 'c' }
      },
      {
        ...BASE_DATA(),
        discoveryState: {
          ...BASE_DATA().discoveryState,
          resourceMetadata: {
            resource: 'https://other.example.test/mcp',
            authorization_servers: ['http://127.0.0.1:9999']
          }
        }
      },
      {
        ...BASE_DATA(),
        discoveryState: {
          ...BASE_DATA().discoveryState,
          resourceMetadata: {
            resource: 'http://127.0.0.1:9999/mcp',
            authorization_servers: ['https://other.example.test']
          }
        }
      },
      {
        ...BASE_DATA(),
        discoveryState: {
          ...BASE_DATA().discoveryState,
          resourceMetadata: { resource: 'http://127.0.0.1:9999/mcp' }
        }
      },
      { ...BASE_DATA(), extra: 'not-allowed' }
    ]
    for (const invalid of invalidCases) {
      await expect(store.save(invalid as McpOAuthStoredData, null)).rejects.toThrow(
        MCP_OAUTH_INVALID_RECORD_ERROR
      )
    }
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    expect(await fs.readdir(root)).toEqual([])

    const httpResourceData = {
      ...BASE_DATA(),
      serverUrl: 'https://mcp.example.test/mcp',
      issuer: 'https://auth.example.test/',
      authorizationServerUrl: 'https://auth.example.test/',
      discoveryState: {
        authorizationServerUrl: 'https://auth.example.test/',
        authorizationServerMetadata: {
          issuer: 'https://auth.example.test',
          authorization_endpoint: 'https://auth.example.test/authorize',
          token_endpoint: 'http://auth.example.test/token'
        }
      }
    }
    await expect(store.save(httpResourceData, null)).rejects.toThrow(MCP_OAUTH_INVALID_RECORD_ERROR)
    expect(await fs.readdir(root)).toEqual([])
    // A record without credentials needs no discoveryState (e.g. after discovery invalidation).
    await store.save(
      {
        serverUrl: 'http://127.0.0.1:9999/mcp',
        issuer: 'http://127.0.0.1:9999/',
        authorizationServerUrl: 'http://127.0.0.1:9999/'
      },
      null
    )
    expect((await store.load()).status).toBe('ok')
    await store.delete()
    for (const message of [
      MCP_OAUTH_INVALID_RECORD_ERROR,
      MCP_OAUTH_CONFLICT_ERROR,
      MCP_OAUTH_CORRUPT_ERROR,
      MCP_OAUTH_UNAVAILABLE_ERROR
    ])
      expect(message).not.toMatch(/http|token|secret/i)
  })

  it('reports unavailable without plaintext fallback and still allows explicit delete', async () => {
    const root = await makeRoot()
    const { codec, state } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant: GRANT, codec })
    state.available = false
    expect(await store.load()).toEqual({ status: 'unavailable', revision: null })
    await expect(store.save(BASE_DATA(), null)).rejects.toThrow(MCP_OAUTH_UNAVAILABLE_ERROR)
    expect(await fs.readdir(root)).toEqual([])
    state.available = true
    await store.save(BASE_DATA(), null)
    state.available = false
    expect(await store.load()).toEqual({ status: 'unavailable', revision: null })
    await store.delete()
    state.available = true
    expect(await store.load()).toEqual({ status: 'absent', revision: null })

    state.failEncrypt = true
    await expect(store.save(BASE_DATA(), null)).rejects.toThrow(MCP_OAUTH_UNAVAILABLE_ERROR)
    expect(await fs.readdir(root)).toEqual([])
    state.failEncrypt = false
    await store.save(BASE_DATA(), null)
    const loadedBeforeFailedOverwrite = await store.load()
    if (loadedBeforeFailedOverwrite.status !== 'ok') throw new Error('expected ok')
    const previous = await fs.readFile(store.filePath)
    state.failEncrypt = true
    await expect(
      store.save(
        { ...BASE_DATA(), issuer: 'http://127.0.0.1:9999/' },
        loadedBeforeFailedOverwrite.revision
      )
    ).rejects.toThrow(MCP_OAUTH_UNAVAILABLE_ERROR)
    expect(await fs.readFile(store.filePath)).toEqual(previous)
    expect(await fs.readdir(root)).toEqual([`${store.grantKey}.bin`])
  })

  it('classifies corrupt files and refuses to overwrite until explicit delete', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant: GRANT, codec })
    const corruptPayloads: Buffer[] = [
      Buffer.from('not encrypted at all', 'utf8'),
      (() => {
        const bytes = codec.encrypt('{"broken":')
        bytes[0] ^= 0xff
        return bytes
      })(),
      codec.encrypt('{"version":1,"serverUrl":"http://127.0.0.1:9999/mcp"}'),
      codec.encrypt(JSON.stringify({ version: 2, ...BASE_DATA() })),
      codec.encrypt(JSON.stringify({ version: 1, ...BASE_DATA(), extra: 1 })),
      codec.encrypt('x'.repeat(MCP_OAUTH_STORE_MAX_BYTES + 1024)),
      Buffer.alloc(MCP_OAUTH_STORE_MAX_BYTES + 1, 0x41)
    ]
    for (const payload of corruptPayloads) {
      await fs.writeFile(store.filePath, payload)
      expect(await store.load()).toEqual({ status: 'corrupt', revision: null })
      await expect(store.save(BASE_DATA(), null)).rejects.toThrow(MCP_OAUTH_CORRUPT_ERROR)
      await expect(store.save(BASE_DATA(), 'deadbeef')).rejects.toThrow(MCP_OAUTH_CORRUPT_ERROR)
      expect(await fs.readFile(store.filePath)).toEqual(payload)
    }
    await store.delete()
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    await store.delete()
    await store.save(BASE_DATA(), null)
    expect((await store.load()).status).toBe('ok')
  })

  it('enforces optimistic revisions and serializes concurrent saves per key', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant: GRANT, codec })
    await expect(store.save(BASE_DATA(), 'deadbeef')).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(store.save(BASE_DATA(), 'c'.repeat(64))).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    const first = await store.save(BASE_DATA(), null)
    await expect(store.save(BASE_DATA(), null)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(store.save(BASE_DATA(), 'a'.repeat(64))).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    const secondData = {
      ...BASE_DATA(),
      tokens: { access_token: 'AT-2', token_type: 'Bearer' },
      expiresAt: 9_000
    }
    const second = await store.save(secondData, first.revision)
    expect(second.revision).not.toBe(first.revision)
    await expect(store.save(BASE_DATA(), first.revision)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    const loaded = await store.load()
    expect(loaded.status).toBe('ok')
    if (loaded.status === 'ok') {
      expect(loaded.revision).toBe(second.revision)
      expect(loaded.record.tokens?.access_token).toBe('AT-2')
    }

    const freshRoot = await makeRoot()
    const concurrentA = createMcpOAuthStore({
      rootDir: freshRoot,
      grant: { ...GRANT, serverId: 'svc-concurrent' },
      codec
    })
    const results = await Promise.allSettled([
      concurrentA.save(
        { ...BASE_DATA(), tokens: { access_token: 'WIN-A', token_type: 'Bearer' } },
        null
      ),
      concurrentA.save(
        { ...BASE_DATA(), tokens: { access_token: 'WIN-B', token_type: 'Bearer' } },
        null
      )
    ])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(Error)
    expect(((rejected[0] as PromiseRejectedResult).reason as Error).message).toBe(
      MCP_OAUTH_CONFLICT_ERROR
    )
    const winner = await concurrentA.load()
    expect(winner.status).toBe('ok')
    if (winner.status !== 'ok') throw new Error('expected winner')
    expect(['WIN-A', 'WIN-B']).toContain(winner.record.tokens?.access_token)
  })

  it('classifies an unrecoverable decrypt failure as corrupt and keeps delete usable', async () => {
    const root = await makeRoot()
    const { codec, state } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant: GRANT, codec })
    await store.save(BASE_DATA(), null)
    const originalBytes = await fs.readFile(store.filePath)
    state.failDecrypt = true
    expect(await store.load()).toEqual({ status: 'corrupt', revision: null })
    await expect(store.save(BASE_DATA(), null)).rejects.toThrow(MCP_OAUTH_CORRUPT_ERROR)
    expect(await fs.readFile(store.filePath)).toEqual(originalBytes)
    await store.delete()
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    state.failDecrypt = false
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
  })

  it('retries transient EPERM/EACCES/EBUSY renames and cleans temp files after bounded failure', async () => {
    const root = await makeRoot()
    const { codec } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant: GRANT, codec })
    const originalRename = fs.rename.bind(fs)
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let calls = 0
      const spy = vi.spyOn(fs, 'rename').mockImplementation((async (from: never, to: never) => {
        calls += 1
        if (calls <= 2) {
          const error = new Error('transient rename failure') as NodeJS.ErrnoException
          error.code = code
          throw error
        }
        return originalRename(from, to)
      }) as typeof fs.rename)
      await store.save(BASE_DATA(), null)
      spy.mockRestore()
      expect(calls, code).toBe(3)
      expect((await store.load()).status).toBe('ok')
      await store.delete()
    }

    const failSpy = vi
      .spyOn(fs, 'rename')
      .mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }))
    const started = performance.now()
    await expect(store.save(BASE_DATA(), null)).rejects.toThrow(MCP_OAUTH_UNAVAILABLE_ERROR)
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(1000)
    expect(failSpy.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(failSpy.mock.calls.length).toBeLessThanOrEqual(6)
    expect(await fs.readdir(root)).toEqual([])
    failSpy.mockRestore()
  })

  it('supports conditional delete by revision while explicit unconditional delete removes any record', async () => {
    const root = await makeRoot()
    const { codec, state } = makeCodec()
    const store = createMcpOAuthStore({ rootDir: root, grant: GRANT, codec })
    const first = await store.save(BASE_DATA(), null)
    await expect(store.delete('a'.repeat(64))).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(store.delete(null)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(store.delete('deadbeef')).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    expect((await store.load()).status).toBe('ok')
    const second = await store.save(
      { ...BASE_DATA(), tokens: { access_token: 'AT-2', token_type: 'Bearer' } },
      first.revision
    )
    await expect(store.delete(first.revision)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    const still = await store.load()
    expect(still.status).toBe('ok')
    if (still.status === 'ok') expect(still.revision).toBe(second.revision)
    state.available = false
    await store.delete(second.revision)
    state.available = true
    expect(await store.load()).toEqual({ status: 'absent', revision: null })
    await store.delete(null)
    await expect(store.delete(second.revision)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await store.save(BASE_DATA(), null)
    await store.delete()
    expect(await store.load()).toEqual({ status: 'absent', revision: null })

    // Oversized files have a sentinel revision that matches neither null nor any hex: conditional
    // deletes always conflict; only unconditional delete() removes them.
    const huge = Buffer.alloc(MCP_OAUTH_STORE_MAX_BYTES + 1, 0x41)
    await store.save(BASE_DATA(), null)
    await fs.writeFile(store.filePath, huge)
    await expect(store.delete(sha256(huge))).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(store.delete(null)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    expect(await fs.readFile(store.filePath)).toEqual(huge)
    await store.delete()
    expect(await store.load()).toEqual({ status: 'absent', revision: null })

    // A non-regular file also yields the sentinel: every conditional delete conflicts.
    await fs.mkdir(store.filePath)
    await expect(store.delete(null)).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    await expect(store.delete('a'.repeat(64))).rejects.toThrow(MCP_OAUTH_CONFLICT_ERROR)
    expect(await store.load()).toEqual({ status: 'corrupt', revision: null })
    await fs.rm(store.filePath, { recursive: true, force: true })
  })

  it('validates urls and metadata helpers strictly (issuer echo, endpoints, scheme/loopback)', () => {
    expect(normalizeMcpOAuthResourceUrl('https://mcp.example.test/mcp')).toBe(
      'https://mcp.example.test/mcp'
    )
    expect(normalizeMcpOAuthResourceUrl('http://127.0.0.1:8080/mcp')).toBe(
      'http://127.0.0.1:8080/mcp'
    )
    expect(normalizeMcpOAuthResourceUrl('http://localhost:8080/mcp')).toBe(
      'http://localhost:8080/mcp'
    )
    expect(normalizeMcpOAuthResourceUrl('http://[::1]:8080/mcp')).toBe('http://[::1]:8080/mcp')
    expect(normalizeMcpOAuthResourceUrl('http://mcp.example.test/mcp')).toBeUndefined()
    expect(normalizeMcpOAuthResourceUrl('https://user:pass@mcp.example.test/mcp')).toBeUndefined()
    expect(normalizeMcpOAuthResourceUrl('https://mcp.example.test/mcp?x=1')).toBeUndefined()
    expect(normalizeMcpOAuthResourceUrl('https://mcp.example.test/mcp#frag')).toBeUndefined()
    expect(normalizeMcpOAuthResourceUrl('ftp://mcp.example.test/mcp')).toBeUndefined()

    const httpsResource = 'https://mcp.example.test/mcp'
    const httpsAs = 'https://auth.example.test/'
    expect(
      validateMcpOAuthEndpointUrl('https://auth.example.test/token', httpsResource, httpsAs)
    ).toBe('https://auth.example.test/token')
    expect(
      validateMcpOAuthEndpointUrl('http://auth.example.test/token', httpsResource, httpsAs)
    ).toBeUndefined()
    expect(
      validateMcpOAuthEndpointUrl('http://127.0.0.1:9000/token', httpsResource, httpsAs)
    ).toBeUndefined()
    expect(
      validateMcpOAuthEndpointUrl('https://user@auth.example.test/token', httpsResource, httpsAs)
    ).toBeUndefined()
    expect(
      validateMcpOAuthEndpointUrl('https://auth.example.test/token#frag', httpsResource, httpsAs)
    ).toBeUndefined()
    const loopbackResource = 'http://127.0.0.1:9000/mcp'
    const loopbackAs = 'http://127.0.0.1:9000/'
    expect(
      validateMcpOAuthEndpointUrl('http://127.0.0.1:9000/token', loopbackResource, loopbackAs)
    ).toBe('http://127.0.0.1:9000/token')
    expect(
      validateMcpOAuthEndpointUrl('http://localhost:9000/token', loopbackResource, loopbackAs)
    ).toBe('http://localhost:9000/token')
    expect(
      validateMcpOAuthEndpointUrl('http://auth.example.test/token', loopbackResource, loopbackAs)
    ).toBeUndefined()

    const metadata = {
      issuer: 'https://auth.example.test',
      authorization_endpoint: 'https://auth.example.test/authorize',
      token_endpoint: 'https://auth.example.test/token',
      registration_endpoint: 'https://auth.example.test/register'
    }
    const validated = validateMcpAuthorizationServerMetadata(metadata, httpsResource, httpsAs)
    expect(validated?.issuer).toBe('https://auth.example.test/')
    expect(validated?.authorizationServerUrl).toBe('https://auth.example.test/')
    expect(
      validateMcpAuthorizationServerMetadata(
        { ...metadata, issuer: 'https://other.example.test' },
        httpsResource,
        httpsAs
      )
    ).toBeUndefined()
    expect(
      validateMcpAuthorizationServerMetadata(
        { ...metadata, authorization_endpoint: 'http://auth.example.test/authorize' },
        httpsResource,
        httpsAs
      )
    ).toBeUndefined()
    expect(
      validateMcpAuthorizationServerMetadata(
        { ...metadata, registration_endpoint: 'https://user@auth.example.test/register' },
        httpsResource,
        httpsAs
      )
    ).toBeUndefined()
    expect(
      validateMcpAuthorizationServerMetadata(
        { issuer: 'https://auth.example.test', token_endpoint: 'https://auth.example.test/token' },
        httpsResource,
        httpsAs
      )
    ).toBeUndefined()
  })
})
