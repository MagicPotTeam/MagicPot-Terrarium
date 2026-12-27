import { describe, expect, it } from 'vitest'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import { cleanFailureText } from './failureText'

const config = (server: object): Config =>
  ({
    ...DEFAULT_CONFIG,
    mcp_config: { client: { servers: [{ id: 'web', enabled: true, ...server }] } }
  }) as unknown as Config

describe('the text of an MCP failure', () => {
  const server = {
    url: 'https://bob:pa%24%24word@mcp.example.invalid/mcp?token=fake-config-token&v=2',
    headers: { Authorization: 'Bearer fake-header-value', 'X-Short': 'abc' },
    env: { API_KEY: 'fake-env-value', DEBUG: '1' }
  }

  it('loses configured values wherever they stand, and keeps reason, host and path', () => {
    const said = cleanFailureText(
      '401 from mcp.example.invalid/mcp: fake-header-value rejected (Bearer fake-header-value), ' +
        'env fake-env-value, token fake-config-token, login pa$$word / pa%24%24word',
      config(server)
    )

    for (const secret of [
      'fake-header-value',
      'fake-env-value',
      'fake-config-token',
      'pa$$word',
      'pa%24%24word'
    ])
      expect(said).not.toContain(secret)
    expect(said).toContain('401 from mcp.example.invalid/mcp:')
    expect(said).toContain('rejected')
  })

  it('leaves values too short to replace, so ordinary words stay whole', () => {
    expect(cleanFailureText('abc 1 v=2 bob', config(server))).toBe('abc 1 v=2 bob')
  })

  it('takes every parameter value and login out of any address, configured or not', () => {
    const said = cleanFailureText(
      'fetch failed (https://u:secretpw@other.invalid:8443/a/b?key=zzz&sig=1&flag=&bare#top).',
      config({})
    )

    expect(said).toBe(
      `fetch failed (https://${MASKED_KEY}@other.invalid:8443/a/b?key=${MASKED_KEY}&sig=${MASKED_KEY}&flag=&${MASKED_KEY}#top).`
    )
  })

  it('takes a key out of a path, configured or not', () => {
    const inPath = { url: 'https://mcp.example.invalid/s/k3yInThePath0123456789/mcp' }

    expect(cleanFailureText('404 for /s/k3yInThePath0123456789/mcp', config(inPath))).toBe(
      `404 for /s/${MASKED_KEY}/mcp`
    )
    expect(
      cleanFailureText('GET http://other.invalid/t/abcdef0123456789abcd/sse?x= failed', config({}))
    ).toBe(`GET http://other.invalid/t/${MASKED_KEY}/sse?x= failed`)
  })

  it('leaves the ordinary parts of a path', () => {
    const text =
      'http://127.0.0.1:3721/api/mcp/sse and https://h.invalid/model-context-protocol/v1/messages2'
    expect(cleanFailureText(text, config({}))).toBe(text)
  })

  it('replaces an environment value only from eight characters', () => {
    const env = { env: { DEBUG: 'true', MODE: 'verbose', TOKEN: 'abcd1234' } }

    expect(cleanFailureText('true, verbose, abcd1234', config(env))).toBe(
      `true, verbose, ${MASKED_KEY}`
    )
  })

  it('leaves text with nothing to take out as it is', () => {
    const text = 'spawn server.exe ENOENT; see https://example.invalid/docs/setup.'
    expect(cleanFailureText(text, config(server))).toBe(text)
  })
})
