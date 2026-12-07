import fs, { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createNodeTestArtifactDir } from '../testSupport/nodeTestArtifacts'
import {
  buildCodexAuthorizeUrl,
  CODEX_OAUTH_CLIENT_ID,
  createCodexBetterAuthAdapter,
  ensureCodexCliAuthTokens,
  readExistingCodexReviewSession,
  extractCodexOAuthEmail,
  fetchCodexUsageStatus,
  importCodexCliAuthLogin,
  inspectCodexCliAuthStatus,
  logoutCodexCliAuth,
  performCodexOAuthLogin,
  runCodexRequestWithTimeout
} from './codexOAuth'

function encodeBase64Url(value: Buffer | string): string {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function createIdToken(payload: Record<string, unknown>): string {
  return [
    encodeBase64Url(JSON.stringify({ alg: 'none', typ: 'JWT' })),
    encodeBase64Url(JSON.stringify(payload)),
    'signature'
  ].join('.')
}

async function createAuthTestDir(label: string): Promise<string> {
  return createNodeTestArtifactDir('codex-oauth', `${label}-`)
}

describe('codexOAuth', () => {
  it('reads an existing review session without refreshing, writing, or joining login', async () => {
    const dir = await createAuthTestDir('review-session')
    const authFilePath = path.join(dir, 'auth.json')
    const network = vi.fn(() => {
      throw new Error('network not allowed')
    })
    vi.stubGlobal('fetch', network)
    try {
      const read = () => readExistingCodexReviewSession({ authFilePath })
      await expect(read()).rejects.toThrow(/fresh Codex session/i)
      const fresh = createIdToken({ exp: Math.floor(Date.now() / 1000) + 3600 })
      const expired = createIdToken({ exp: 1 })
      const tokens = {
        access_token: fresh,
        id_token: fresh,
        refresh_token: 'must-not-be-used',
        account_id: 'fixture'
      }
      const saved = { auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens }
      await mkdir(dir, { recursive: true })
      await writeFile(authFilePath, JSON.stringify(saved))
      await expect(read()).resolves.toEqual({ accessToken: fresh, accountId: 'fixture' })
      for (const rejected of [
        { ...saved, auth_mode: 'api_key' },
        { ...saved, tokens: { ...tokens, access_token: '' } },
        { ...saved, tokens: { ...tokens, id_token: expired } },
        { ...saved, tokens: { ...tokens, access_token: expired } },
        {
          ...saved,
          tokens: { ...tokens, access_token: 'opaque' },
          last_refresh: '1970-01-01T00:00:00Z'
        },
        { ...saved, tokens: { ...tokens, access_token: 'opaque' }, last_refresh: undefined }
      ]) {
        await writeFile(authFilePath, JSON.stringify(rejected))
        await expect(read()).rejects.toThrow(/fresh Codex session/i)
        expect(await readFile(authFilePath, 'utf8')).toBe(JSON.stringify(rejected))
      }
      expect(network).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('builds the official authorize URL shape', () => {
    const url = new URL(
      buildCodexAuthorizeUrl({
        clientId: CODEX_OAUTH_CLIENT_ID,
        redirectUri: 'http://localhost:1455/auth/callback',
        state: 'state-123',
        pkce: {
          codeChallenge: 'challenge-123',
          codeVerifier: 'verifier-123'
        }
      })
    )

    expect(url.origin).toBe('https://auth.openai.com')
    expect(url.pathname).toBe('/oauth/authorize')
    expect(url.searchParams.get('client_id')).toBe(CODEX_OAUTH_CLIENT_ID)
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback')
    expect(url.searchParams.get('scope')).toContain('offline_access')
    expect(url.searchParams.get('originator')).toBe('codex_cli_rs')
    expect(url.searchParams.get('codex_cli_simplified_flow')).toBe('true')
  })

  it('keeps the authorize URL aligned with the Codex CLI flow when forceReauth is requested', () => {
    const url = new URL(
      buildCodexAuthorizeUrl({
        clientId: CODEX_OAUTH_CLIENT_ID,
        forceReauth: true,
        redirectUri: 'http://localhost:1455/auth/callback',
        state: 'state-123',
        pkce: {
          codeChallenge: 'challenge-123',
          codeVerifier: 'verifier-123'
        }
      })
    )

    expect(url.searchParams.get('prompt')).toBeNull()
    expect(url.searchParams.get('max_age')).toBeNull()
    expect(url.searchParams.get('originator')).toBe('codex_cli_rs')
  })

  it('extracts the email claim from a Codex id token', () => {
    const token = createIdToken({
      email: 'coder@example.com'
    })

    expect(extractCodexOAuthEmail(token)).toBe('coder@example.com')
  })

  it('reports missing shared auth when the local auth file does not exist', async () => {
    const tempDir = await createAuthTestDir('missing')
    const authFilePath = path.join(tempDir, 'auth.json')

    const result = await inspectCodexCliAuthStatus({
      authFilePath
    })

    expect(result).toEqual({
      available: false,
      mode: 'missing',
      authFilePath,
      reason: 'missing_auth_file'
    })
  })

  it('reports API key mode as unavailable for reusable shared login', async () => {
    const tempDir = await createAuthTestDir('api-key')
    const authFilePath = path.join(tempDir, 'auth.json')

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify({
        auth_mode: 'api_key',
        OPENAI_API_KEY: 'sk-test'
      }),
      'utf8'
    )

    try {
      const result = await inspectCodexCliAuthStatus({
        authFilePath
      })

      expect(result).toEqual({
        available: false,
        mode: 'api_key',
        authFilePath,
        reason: 'api_key_mode'
      })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('reports reusable shared auth details when a ChatGPT login exists locally', async () => {
    const tempDir = await createAuthTestDir('status')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({
      email: 'coder@example.com'
    })

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: idToken,
          refresh_token: 'oauth-refresh'
        },
        last_refresh: '2026-04-22T12:00:00.000Z'
      }),
      'utf8'
    )

    try {
      const result = await inspectCodexCliAuthStatus({
        authFilePath
      })

      expect(result).toEqual({
        available: true,
        mode: 'chatgpt',
        authFilePath,
        email: 'coder@example.com',
        connectedAt: '2026-04-22T12:00:00.000Z'
      })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('reuses the local Codex CLI auth file when a ChatGPT login already exists', async () => {
    const tempDir = await createAuthTestDir('import')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({
      email: 'coder@example.com'
    })

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: {
          id_token: idToken,
          access_token: 'oauth-access',
          refresh_token: 'oauth-refresh',
          account_id: 'acct-123'
        },
        last_refresh: new Date().toISOString()
      }),
      'utf8'
    )

    try {
      const result = await importCodexCliAuthLogin({
        authFilePath
      })

      expect(result).toEqual(
        expect.objectContaining({
          email: 'coder@example.com'
        })
      )
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('refreshes expired local Codex tokens before exchanging them for an API key', async () => {
    const tempDir = await createAuthTestDir('refresh')
    const authFilePath = path.join(tempDir, 'auth.json')
    const expiredIdToken = createIdToken({
      email: 'coder@example.com',
      exp: 1_700_000_000
    })
    const refreshedIdToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_000
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'oauth-access-fresh',
            refresh_token: 'oauth-refresh-fresh',
            id_token: refreshedIdToken
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'sk-imported-after-refresh'
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify(
        {
          auth_mode: 'chatgpt',
          tokens: {
            id_token: expiredIdToken,
            access_token: 'oauth-access-old',
            refresh_token: 'oauth-refresh-old',
            account_id: 'acct-123'
          },
          last_refresh: '2026-04-01T00:00:00.000Z'
        },
        null,
        2
      ),
      'utf8'
    )

    try {
      const result = await importCodexCliAuthLogin({
        authFilePath,
        fetchFn: fetchMock
      })

      expect(result).toEqual(
        expect.objectContaining({
          email: 'coder@example.com'
        })
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0]?.[1]?.body || '')).toContain('grant_type=refresh_token')

      const persisted = JSON.parse(await readFile(authFilePath, 'utf8'))
      expect(persisted.tokens.id_token).toBe(refreshedIdToken)
      expect(persisted.tokens.refresh_token).toBe('oauth-refresh-fresh')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('refreshes stale local access tokens based on last_refresh before use', async () => {
    const tempDir = await createAuthTestDir('stale-access')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_000
    })
    const refreshedIdToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_100
    })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: 'oauth-access-fresh',
          refresh_token: 'oauth-refresh-fresh',
          id_token: refreshedIdToken
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      )
    )

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: idToken,
          access_token: 'oauth-access-old',
          refresh_token: 'oauth-refresh',
          account_id: 'acct-123'
        },
        last_refresh: '2026-04-20T12:00:00.000Z'
      }),
      'utf8'
    )

    try {
      const session = await ensureCodexCliAuthTokens({
        authFilePath,
        fetchFn: fetchMock
      })
      expect(session.accessToken).toBe('oauth-access-fresh')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('coalesces concurrent forced refresh requests inside the Better Auth adapter boundary', async () => {
    const tempDir = await createAuthTestDir('adapter-refresh')
    const authFilePath = path.join(tempDir, 'auth.json')
    const currentIdToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_000
    })
    const refreshedIdToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_100
    })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'oauth-access-fresh',
          refresh_token: 'oauth-refresh-fresh',
          id_token: refreshedIdToken
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      )
    )

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: currentIdToken,
          access_token: 'oauth-access-old',
          refresh_token: 'oauth-refresh',
          account_id: 'acct-123'
        },
        last_refresh: new Date().toISOString()
      }),
      'utf8'
    )

    try {
      const adapter = createCodexBetterAuthAdapter({
        authFilePath,
        fetchFn: fetchMock
      })

      const [first, second] = await Promise.all([
        adapter.getSession({
          forceRefresh: true
        }),
        adapter.getSession({
          forceRefresh: true
        })
      ])

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(first.accessToken).toBe('oauth-access-fresh')
      expect(second.refreshToken).toBe('oauth-refresh-fresh')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('completes the browser login flow and persists the OAuth session locally', async () => {
    const tempDir = await createAuthTestDir('browser')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({
      email: 'coder@example.com'
    })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id_token: idToken,
          access_token: 'oauth-access',
          refresh_token: 'oauth-refresh'
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      )
    )

    const openExternalMock = vi.fn(async (authUrl: string) => {
      const parsed = new URL(authUrl)
      const callbackUrl = new URL(parsed.searchParams.get('redirect_uri') || '')
      callbackUrl.searchParams.set('code', 'authorization-code-123')
      callbackUrl.searchParams.set('state', parsed.searchParams.get('state') || '')

      await new Promise<void>((resolve, reject) => {
        const req = http.get(callbackUrl, (response) => {
          response.resume()
          response.on('end', resolve)
        })
        req.on('error', reject)
      })
    })

    await mkdir(tempDir, { recursive: true })

    try {
      const result = await performCodexOAuthLogin({
        authFilePath,
        fetchFn: fetchMock,
        openExternal: openExternalMock,
        timeoutMs: 2_000
      })

      expect(openExternalMock).toHaveBeenCalledTimes(1)
      expect(result).toEqual(
        expect.objectContaining({
          email: 'coder@example.com'
        })
      )

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0]?.[0]).toBe('https://auth.openai.com/oauth/token')
      expect(String(fetchMock.mock.calls[0]?.[1]?.body || '')).toContain(
        'grant_type=authorization_code'
      )

      const persisted = JSON.parse(await readFile(authFilePath, 'utf8'))
      expect(persisted.auth_mode).toBe('chatgpt')
      expect(persisted.tokens.access_token).toBe('oauth-access')
      expect(persisted.tokens.refresh_token).toBe('oauth-refresh')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('does not persist or succeed when cancellation finishes during token exchange', async () => {
    const tempDir = await createAuthTestDir('browser-cancel-during-exchange')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({ email: 'coder@example.com' })
    let resolveExchange!: (response: Response) => void
    let callbackComplete: Promise<void> | undefined
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      return await new Promise<Response>((resolve) => {
        resolveExchange = resolve
      })
    })
    const openExternalMock = vi.fn(async (authUrl: string) => {
      const parsed = new URL(authUrl)
      const callbackUrl = new URL(parsed.searchParams.get('redirect_uri') || '')
      callbackUrl.searchParams.set('code', 'authorization-code-123')
      callbackUrl.searchParams.set('state', parsed.searchParams.get('state') || '')
      callbackComplete = new Promise<void>((resolve, reject) => {
        const req = http.get(callbackUrl, { headers: { Connection: 'close' } }, (response) => {
          response.resume()
          response.on('end', resolve)
        })
        req.on('error', reject)
      })
      await callbackComplete
    })
    await mkdir(tempDir, { recursive: true })
    try {
      const login = performCodexOAuthLogin({
        authFilePath,
        fetchFn: fetchMock,
        openExternal: openExternalMock,
        timeoutMs: 50
      })
      const loginResult = login.catch((error: unknown) => error)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      await new Promise((resolve) => setTimeout(resolve, 75))
      await expect(loginResult).resolves.toMatchObject({
        message: expect.stringContaining('timed out')
      })

      resolveExchange(
        new Response(
          JSON.stringify({
            id_token: idToken,
            access_token: 'oauth-access',
            refresh_token: 'oauth-refresh'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      await callbackComplete
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      await expect(readFile(authFilePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('completes the device-code login flow and persists the OAuth session locally', async () => {
    const tempDir = await createAuthTestDir('device')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({
      email: 'coder@example.com',
      'https://api.openai.com/auth': {
        chatgpt_account_id: 'acct-device'
      }
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            device_auth_id: 'device-auth-123',
            user_code: 'ABCD-EFGH',
            interval: 0,
            expires_in: 60
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            authorization_code: 'authorization-code-123',
            code_verifier: 'verifier-123'
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id_token: idToken,
            access_token: 'oauth-access',
            refresh_token: 'oauth-refresh'
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )
    const onDeviceCodeMock = vi.fn()
    const openExternalMock = vi.fn(async () => {})

    await mkdir(tempDir, { recursive: true })

    try {
      const result = await performCodexOAuthLogin({
        authFilePath,
        enableBrowserFlow: false,
        enableDeviceCodeFlow: true,
        fetchFn: fetchMock,
        onDeviceCode: onDeviceCodeMock,
        openExternal: openExternalMock,
        timeoutMs: 2_000
      })

      expect(onDeviceCodeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          userCode: 'ABCD-EFGH',
          verificationUri: 'https://auth.openai.com/codex/device'
        })
      )
      expect(openExternalMock).not.toHaveBeenCalled()
      expect(result).toEqual(
        expect.objectContaining({
          email: 'coder@example.com'
        })
      )
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'https://auth.openai.com/api/accounts/deviceauth/usercode'
      )
      expect(fetchMock.mock.calls[1]?.[0]).toBe(
        'https://auth.openai.com/api/accounts/deviceauth/token'
      )
      expect(fetchMock.mock.calls[2]?.[0]).toBe('https://auth.openai.com/oauth/token')
      expect(String(fetchMock.mock.calls[2]?.[1]?.body || '')).toContain(
        'redirect_uri=https%3A%2F%2Fauth.openai.com%2Fdeviceauth%2Fcallback'
      )

      const persisted = JSON.parse(await readFile(authFilePath, 'utf8'))
      expect(persisted.auth_mode).toBe('chatgpt')
      expect(persisted.tokens.access_token).toBe('oauth-access')
      expect(persisted.tokens.refresh_token).toBe('oauth-refresh')
      expect(persisted.tokens.account_id).toBe('acct-device')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('does not add non-Codex-CLI reauthentication parameters to the browser login URL', async () => {
    const tempDir = await createAuthTestDir('browser-force-reauth')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({
      email: 'coder@example.com'
    })
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id_token: idToken,
          access_token: 'oauth-access',
          refresh_token: 'oauth-refresh'
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      )
    )

    const openExternalMock = vi.fn(async (authUrl: string) => {
      const parsed = new URL(authUrl)
      expect(parsed.searchParams.get('prompt')).toBeNull()
      expect(parsed.searchParams.get('max_age')).toBeNull()
      expect(parsed.searchParams.get('originator')).toBe('codex_cli_rs')

      const callbackUrl = new URL(parsed.searchParams.get('redirect_uri') || '')
      callbackUrl.searchParams.set('code', 'authorization-code-123')
      callbackUrl.searchParams.set('state', parsed.searchParams.get('state') || '')

      await new Promise<void>((resolve, reject) => {
        const req = http.get(callbackUrl, (response) => {
          response.resume()
          response.on('end', resolve)
        })
        req.on('error', reject)
      })
    })

    await mkdir(tempDir, { recursive: true })

    try {
      await performCodexOAuthLogin({
        authFilePath,
        fetchFn: fetchMock,
        forceReauth: true,
        openExternal: openExternalMock,
        timeoutMs: 2_000
      })

      expect(openExternalMock).toHaveBeenCalledTimes(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('clears reusable shared auth without dropping unrelated auth file fields', async () => {
    const tempDir = await createAuthTestDir('logout')
    const authFilePath = path.join(tempDir, 'auth.json')

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify(
        {
          auth_mode: 'chatgpt',
          tokens: {
            id_token: 'oauth-id',
            access_token: 'oauth-access',
            refresh_token: 'oauth-refresh'
          },
          last_refresh: '2026-04-22T14:00:00.000Z',
          some_other_field: {
            keep: true
          }
        },
        null,
        2
      ),
      'utf8'
    )

    try {
      const result = await logoutCodexCliAuth({
        authFilePath
      })

      expect(result).toEqual({
        cleared: true,
        authFilePath
      })

      const persisted = JSON.parse(await readFile(authFilePath, 'utf8'))
      expect(persisted.tokens).toBeUndefined()
      expect(persisted.last_refresh).toBeUndefined()
      expect(persisted.auth_mode).toBeUndefined()
      expect(persisted.some_other_field).toEqual({
        keep: true
      })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('fetches the Codex usage snapshot from the official usage endpoint', async () => {
    const tempDir = await createAuthTestDir('usage')
    const authFilePath = path.join(tempDir, 'auth.json')
    const idToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_000
    })

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          plan_type: 'plus',
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: {
              used_percent: 23,
              limit_window_seconds: 18_000,
              reset_after_seconds: 3_600,
              reset_at: 1_777_777_777
            },
            secondary_window: {
              used_percent: 41,
              limit_window_seconds: 604_800,
              reset_after_seconds: 86_400,
              reset_at: 1_777_888_888
            }
          },
          credits: {
            has_credits: true,
            unlimited: false,
            balance: 250,
            approx_local_messages: 55,
            approx_cloud_messages: 12
          }
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      )
    )

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: idToken,
          access_token: 'oauth-access',
          refresh_token: 'oauth-refresh',
          account_id: 'acct-123'
        },
        last_refresh: new Date().toISOString()
      }),
      'utf8'
    )

    try {
      const result = await fetchCodexUsageStatus({
        authFilePath,
        fetchFn: fetchMock
      })

      expect(fetchMock).toHaveBeenCalledWith('https://chatgpt.com/backend-api/wham/usage', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer oauth-access',
          'ChatGPT-Account-Id': 'acct-123',
          'User-Agent': 'codex-cli'
        },
        signal: expect.any(AbortSignal)
      })
      expect(result).toEqual(
        expect.objectContaining({
          email: 'coder@example.com',
          planType: 'plus',
          rateLimit: expect.objectContaining({
            allowed: true,
            limitReached: false,
            primaryWindow: expect.objectContaining({
              usedPercent: 23,
              remainingPercent: 77,
              limitWindowSeconds: 18_000,
              resetAfterSeconds: 3_600
            }),
            secondaryWindow: expect.objectContaining({
              usedPercent: 41,
              remainingPercent: 59,
              limitWindowSeconds: 604_800
            })
          }),
          credits: expect.objectContaining({
            hasCredits: true,
            unlimited: false,
            balance: 250,
            approxLocalMessages: 55,
            approxCloudMessages: 12
          })
        })
      )
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('refreshes through the adapter and retries usage after a 401 response', async () => {
    const tempDir = await createAuthTestDir('usage-refresh')
    const authFilePath = path.join(tempDir, 'auth.json')
    const currentIdToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_000
    })
    const refreshedIdToken = createIdToken({
      email: 'coder@example.com',
      exp: 4_000_000_100
    })
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'expired access token'
          }),
          {
            status: 401,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'oauth-access-fresh',
            refresh_token: 'oauth-refresh-fresh',
            id_token: refreshedIdToken
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            plan_type: 'plus',
            rate_limit: {
              allowed: true,
              limit_reached: false
            }
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json'
            }
          }
        )
      )

    await mkdir(tempDir, { recursive: true })
    await writeFile(
      authFilePath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: currentIdToken,
          access_token: 'oauth-access-stale',
          refresh_token: 'oauth-refresh',
          account_id: 'acct-123'
        },
        last_refresh: new Date().toISOString()
      }),
      'utf8'
    )

    try {
      const adapter = createCodexBetterAuthAdapter({
        authFilePath,
        fetchFn: fetchMock
      })

      const result = await adapter.getUsage()

      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(fetchMock.mock.calls[0]?.[0]).toBe('https://chatgpt.com/backend-api/wham/usage')
      expect(String(fetchMock.mock.calls[1]?.[1]?.body || '')).toContain('grant_type=refresh_token')
      expect(fetchMock.mock.calls[2]?.[0]).toBe('https://chatgpt.com/backend-api/wham/usage')
      expect(result).toEqual(
        expect.objectContaining({
          email: 'coder@example.com',
          planType: 'plus'
        })
      )

      const persisted = JSON.parse(await readFile(authFilePath, 'utf8'))
      expect(persisted.tokens.access_token).toBe('oauth-access-fresh')
      expect(persisted.tokens.refresh_token).toBe('oauth-refresh-fresh')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  describe('shared auth.json safety', () => {
    const freshIdToken = (): string =>
      createIdToken({ email: 'coder@example.com', exp: Math.floor(Date.now() / 1000) + 3600 })
    const jsonResponse = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
      })
    const refreshedTokens = () =>
      jsonResponse({
        access_token: 'oauth-access-new',
        refresh_token: 'oauth-refresh-new',
        id_token: freshIdToken()
      })
    const tempFilesIn = async (dir: string): Promise<string[]> =>
      (await readdir(dir)).filter((name) => name.endsWith('.tmp'))
    const saveAuthFile = async (
      authFilePath: string,
      tokens: Record<string, string>,
      lastRefresh = new Date().toISOString()
    ): Promise<string> => {
      const text = JSON.stringify(
        { auth_mode: 'chatgpt', tokens, last_refresh: lastRefresh },
        null,
        2
      )
      await writeFile(authFilePath, text, 'utf8')
      return text
    }
    const withAuthDir = async (
      label: string,
      run: (dir: string, authFilePath: string) => Promise<void>
    ): Promise<void> => {
      const dir = await createAuthTestDir(label)
      await mkdir(dir, { recursive: true })
      try {
        await run(dir, path.join(dir, 'auth.json'))
      } finally {
        vi.restoreAllMocks()
        await rm(dir, { recursive: true, force: true })
      }
    }

    it.each(['rename', 'flush'] as const)(
      'keeps auth.json byte-identical with no temp file left when the %s step fails',
      async (failingStep) => {
        await withAuthDir(`atomic-${failingStep}`, async (dir, authFilePath) => {
          const original = await saveAuthFile(authFilePath, {
            id_token: freshIdToken(),
            access_token: 'oauth-access-old',
            refresh_token: 'oauth-refresh-old'
          })
          const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => refreshedTokens())
          if (failingStep === 'rename') {
            vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('synthetic rename failure'))
          } else {
            const originalOpen = fs.open.bind(fs)
            vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
              const handle = await originalOpen(...args)
              return new Proxy(handle, {
                get(target, property) {
                  if (property === 'sync')
                    return async () => Promise.reject(new Error('synthetic flush failure'))
                  const value = Reflect.get(target, property)
                  return typeof value === 'function' ? value.bind(target) : value
                }
              })
            })
          }

          const adapter = createCodexBetterAuthAdapter({ authFilePath, fetchFn: fetchMock })
          await expect(adapter.getSession({ forceRefresh: true })).rejects.toThrow(
            `synthetic ${failingStep} failure`
          )

          expect(fetchMock).toHaveBeenCalledTimes(1)
          expect(await readFile(authFilePath, 'utf8')).toBe(original)
          expect(await tempFilesIn(dir)).toEqual([])
        })
      }
    )

    it('keeps the rotated tokens when another process holds auth.json open past the retries', async () => {
      // The fallback is Windows-only; the file system here is memfs, so any host can act as win32.
      const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor
      Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
      try {
        await withAuthDir('held-open', async (dir, authFilePath) => {
          await saveAuthFile(authFilePath, {
            id_token: freshIdToken(),
            access_token: 'oauth-access-old',
            refresh_token: 'oauth-refresh-old'
          })
          const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => refreshedTokens())
          const locked = Object.assign(new Error('EPERM: operation not permitted'), {
            code: 'EPERM'
          })
          vi.spyOn(fs, 'rename').mockRejectedValue(locked)

          const adapter = createCodexBetterAuthAdapter({ authFilePath, fetchFn: fetchMock })
          await adapter.getSession({ forceRefresh: true })

          const saved = JSON.parse(await readFile(authFilePath, 'utf8'))
          expect(saved.tokens).toMatchObject({
            access_token: 'oauth-access-new',
            refresh_token: 'oauth-refresh-new'
          })
          expect(await tempFilesIn(dir)).toEqual([])
        })
      } finally {
        Object.defineProperty(process, 'platform', platform)
      }
    })

    it('signs in when the auth.json folder does not exist yet', async () => {
      await withAuthDir('missing-folder-login', async (dir) => {
        const authFilePath = path.join(dir, 'not-created', '.codex', 'auth.json')
        const idToken = freshIdToken()
        const fetchMock = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            jsonResponse({
              device_auth_id: 'device-auth-123',
              user_code: 'ABCD-EFGH',
              interval: 0,
              expires_in: 60
            })
          )
          .mockResolvedValueOnce(
            jsonResponse({
              authorization_code: 'authorization-code-123',
              code_verifier: 'verifier-123'
            })
          )
          .mockResolvedValueOnce(
            jsonResponse({
              id_token: idToken,
              access_token: 'oauth-access',
              refresh_token: 'oauth-refresh'
            })
          )

        const result = await performCodexOAuthLogin({
          authFilePath,
          enableBrowserFlow: false,
          enableDeviceCodeFlow: true,
          fetchFn: fetchMock,
          onDeviceCode: vi.fn(),
          openExternal: vi.fn(async () => {}),
          timeoutMs: 2_000
        })

        expect(result.email).toBe('coder@example.com')
        const persisted = JSON.parse(await readFile(authFilePath, 'utf8'))
        expect(persisted.tokens).toMatchObject({
          access_token: 'oauth-access',
          refresh_token: 'oauth-refresh'
        })
        expect(await tempFilesIn(path.dirname(authFilePath))).toEqual([])
        if (process.platform !== 'win32') {
          expect((await stat(authFilePath)).mode & 0o777).toBe(0o600)
          expect((await stat(path.dirname(authFilePath))).mode & 0o777).toBe(0o700)
        }
      })
    })

    it('uses the fresh tokens another writer saved when the token endpoint rejects the refresh token', async () => {
      await withAuthDir('invalid-grant-disk', async (_dir, authFilePath) => {
        await saveAuthFile(authFilePath, {
          id_token: freshIdToken(),
          access_token: 'oauth-access-old',
          refresh_token: 'oauth-refresh-old',
          account_id: 'acct-123'
        })
        const cliIdToken = freshIdToken()
        let cliText = ''
        const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
          // The Codex CLI rotated the refresh token while this request was in flight.
          cliText = await saveAuthFile(authFilePath, {
            id_token: cliIdToken,
            access_token: 'cli-access',
            refresh_token: 'cli-refresh',
            account_id: 'acct-123'
          })
          return jsonResponse(
            {
              error: {
                message: 'Your refresh token has already been used to generate a new access token.',
                type: 'invalid_request_error',
                code: 'refresh_token_reused'
              }
            },
            401
          )
        })
        const renameSpy = vi.spyOn(fs, 'rename')

        const session = await createCodexBetterAuthAdapter({
          authFilePath,
          fetchFn: fetchMock
        }).getSession({ forceRefresh: true })

        expect(session).toMatchObject({
          accessToken: 'cli-access',
          refreshToken: 'cli-refresh',
          idToken: cliIdToken,
          accountId: 'acct-123'
        })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(renameSpy).not.toHaveBeenCalled()
        expect(await readFile(authFilePath, 'utf8')).toBe(cliText)
      })
    })

    it('rethrows the rejection when auth.json still holds the refresh token that was sent', async () => {
      await withAuthDir('invalid-grant-same', async (_dir, authFilePath) => {
        const original = await saveAuthFile(authFilePath, {
          id_token: freshIdToken(),
          access_token: 'oauth-access-old',
          refresh_token: 'oauth-refresh-old'
        })
        const fetchMock = vi
          .fn<typeof fetch>()
          .mockImplementation(async () =>
            jsonResponse(
              { error: 'invalid_grant', error_description: 'Refresh token is invalid.' },
              400
            )
          )

        await expect(
          createCodexBetterAuthAdapter({ authFilePath, fetchFn: fetchMock }).getSession({
            forceRefresh: true
          })
        ).rejects.toThrow('Codex OAuth refresh failed (400): Refresh token is invalid.')
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(await readFile(authFilePath, 'utf8')).toBe(original)
      })
    })

    it('refreshes once with a newer but stale refresh token found on disk', async () => {
      await withAuthDir('invalid-grant-stale', async (_dir, authFilePath) => {
        await saveAuthFile(authFilePath, {
          id_token: freshIdToken(),
          access_token: 'oauth-access-old',
          refresh_token: 'oauth-refresh-old'
        })
        const rejected = () =>
          jsonResponse(
            { error: 'invalid_grant', error_description: 'Refresh token was used.' },
            400
          )
        const fetchMock = vi
          .fn<typeof fetch>()
          .mockImplementationOnce(async () => {
            await saveAuthFile(
              authFilePath,
              {
                id_token: freshIdToken(),
                access_token: 'cli-access-stale',
                refresh_token: 'cli-refresh'
              },
              '2020-01-01T00:00:00.000Z'
            )
            return rejected()
          })
          .mockImplementationOnce(async () => refreshedTokens())
          .mockImplementation(async () => rejected())
        const adapter = createCodexBetterAuthAdapter({ authFilePath, fetchFn: fetchMock })

        const session = await adapter.getSession({ forceRefresh: true })

        expect(session.accessToken).toBe('oauth-access-new')
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toContain('refresh_token=cli-refresh')
        const persisted = JSON.parse(await readFile(authFilePath, 'utf8'))
        expect(persisted.tokens.refresh_token).toBe('oauth-refresh-new')

        // At most one refresh with the disk token: a second rejection is final.
        await saveAuthFile(
          authFilePath,
          { id_token: freshIdToken(), access_token: 'a', refresh_token: 'r1' },
          '2020-01-01T00:00:00.000Z'
        )
        fetchMock.mockReset().mockImplementation(async () => {
          await saveAuthFile(
            authFilePath,
            { id_token: freshIdToken(), access_token: 'b', refresh_token: `r${Date.now()}` },
            '2020-01-01T00:00:00.000Z'
          )
          return rejected()
        })
        await expect(adapter.getSession({ forceRefresh: true })).rejects.toThrow(
          'Codex OAuth refresh failed (400)'
        )
        expect(fetchMock).toHaveBeenCalledTimes(2)
      })
    })

    it('makes one token request when two adapters force a refresh at the same time', async () => {
      await withAuthDir('shared-refresh', async (_dir, authFilePath) => {
        await saveAuthFile(authFilePath, {
          id_token: freshIdToken(),
          access_token: 'oauth-access-old',
          refresh_token: 'oauth-refresh-old'
        })
        const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => refreshedTokens())
        const first = createCodexBetterAuthAdapter({ authFilePath, fetchFn: fetchMock })
        const second = createCodexBetterAuthAdapter({ authFilePath, fetchFn: fetchMock })

        const sessions = await Promise.all([
          first.getSession({ forceRefresh: true }),
          second.getSession({ forceRefresh: true })
        ])

        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(sessions.map((session) => session.refreshToken)).toEqual([
          'oauth-refresh-new',
          'oauth-refresh-new'
        ])
      })
    })

    it('times out a stalled refresh for every waiter, clears it and does not retry it', async () => {
      await withAuthDir('refresh-timeout', async (_dir, authFilePath) => {
        // Stale tokens: loading the session for usage needs a refresh first.
        await saveAuthFile(
          authFilePath,
          { id_token: freshIdToken(), access_token: 'oauth-access-old', refresh_token: 'r-old' },
          '2020-01-01T00:00:00.000Z'
        )
        const fetchMock = vi
          .fn<typeof fetch>()
          // A stalled proxy that never answers and ignores the abort signal.
          .mockImplementationOnce(() => new Promise<Response>(() => undefined))
          .mockImplementation(async () => refreshedTokens())
        const options = { authFilePath, fetchFn: fetchMock, requestTimeoutMs: 50 }
        const first = createCodexBetterAuthAdapter(options)
        const second = createCodexBetterAuthAdapter(options)

        const [usage, forced] = await Promise.allSettled([
          first.getUsage(),
          second.getSession({ forceRefresh: true })
        ])

        const timedOut = { message: 'Codex sign-in renewal timed out after 50 ms.' }
        expect(usage).toMatchObject({ status: 'rejected', reason: timedOut })
        expect(forced).toMatchObject({ status: 'rejected', reason: timedOut })
        // One token request: no forced second refresh after the timeout, no usage request.
        expect(fetchMock).toHaveBeenCalledTimes(1)

        // The stalled refresh is no longer shared: the next one sends a new request.
        await expect(second.getSession({ forceRefresh: true })).resolves.toMatchObject({
          accessToken: 'oauth-access-new'
        })
        expect(fetchMock).toHaveBeenCalledTimes(2)
      })
    })

    it('times out a stalled usage request without forcing a refresh', async () => {
      await withAuthDir('usage-timeout', async (_dir, authFilePath) => {
        await saveAuthFile(authFilePath, {
          id_token: freshIdToken(),
          access_token: 'oauth-access',
          refresh_token: 'oauth-refresh'
        })
        const fetchMock = vi
          .fn<typeof fetch>()
          .mockImplementation(() => new Promise<Response>(() => undefined))

        await expect(
          createCodexBetterAuthAdapter({
            authFilePath,
            fetchFn: fetchMock,
            requestTimeoutMs: 50
          }).getUsage()
        ).rejects.toThrow('Codex usage request timed out after 50 ms.')
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(fetchMock.mock.calls[0]?.[0]).toBe('https://chatgpt.com/backend-api/wham/usage')
      })
    })

    it('stops sharing an in-flight refresh after logout', async () => {
      await withAuthDir('logout-clears-refresh', async (_dir, authFilePath) => {
        await saveAuthFile(authFilePath, {
          id_token: freshIdToken(),
          access_token: 'oauth-access-old',
          refresh_token: 'oauth-refresh-old'
        })
        const fetchMock = vi
          .fn<typeof fetch>()
          .mockImplementation(() => new Promise<Response>(() => undefined))
        const options = { authFilePath, fetchFn: fetchMock, requestTimeoutMs: 200 }
        const stalled = createCodexBetterAuthAdapter(options)
          .getSession({ forceRefresh: true })
          .catch((error: unknown) => error)
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

        const other = createCodexBetterAuthAdapter(options)
        await expect(other.logout()).resolves.toMatchObject({ cleared: true })
        // A new refresh reads the logged-out file instead of joining the stalled request.
        await expect(other.getSession({ forceRefresh: true })).rejects.toThrow(
          'has no refresh token to renew it'
        )
        expect(fetchMock).toHaveBeenCalledTimes(1)
        await expect(stalled).resolves.toMatchObject({ name: 'TimeoutError' })
      })
    })

    it('rejects with the caller cancellation, not the timeout, when the caller aborts', async () => {
      const controller = new AbortController()
      const pending = runCodexRequestWithTimeout(() => new Promise<never>(() => undefined), {
        description: 'Fixture request',
        timeoutMs: 1_000,
        signal: controller.signal
      })
      controller.abort(new Error('caller cancelled'))
      await expect(pending).rejects.toThrow('caller cancelled')
    })
  })
})
