import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildMagicPotAppCatalog, enrichMagicPotAppCatalogWithRuntime } from '@shared/app/catalog'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { GetMcpStatusResp } from '@shared/api/svcState'

const URL_KEY = 'fake-url-token-0123456789'
const COMMAND_KEY = 'sk-fake-command-0123456789'
const ERROR_KEY = 'fake-error-token-9876543210'
const ADDRESS = `https://mcp.example.invalid/mcp?token=${URL_KEY}`
const COMMAND = `server.exe --api-key ${COMMAND_KEY}`
const FAILURE = `fetch failed: https://mcp.example.invalid/mcp?token=${ERROR_KEY}`
const FIXED = /The connection failed\. The reason was not sent|连接出错。原因没有发给远程电脑/

let currentConfig: Config
const status = (): GetMcpStatusResp =>
  ({
    client: {
      connections: [
        {
          id: 'web',
          aliasPrefix: 'web',
          status: 'error',
          toolCount: 1,
          toolAliases: ['web.search'],
          transport: 'streamable-http',
          lastError: FAILURE
        }
      ],
      discoveredToolCount: 1
    },
    server: { enabled: true, path: '/api/mcp', exposeResources: true, authRequired: true },
    platform: { state: 'ready', version: '1' }
  }) as unknown as GetMcpStatusResp

vi.mock('electron', () => ({ app: { getPath: vi.fn() }, net: {} }))
vi.mock('../config/config', () => ({ getConfig: () => currentConfig }))
vi.mock('../api/svcLLMProxyImpl', () => ({ LLMProxySvcImpl: class {} }))
vi.mock('../mcp/status', () => ({ getMcpRuntimeStatus: vi.fn(async () => status()) }))
vi.mock('../assistantRuntime/runtime', () => ({
  getAssistantRuntime: () => ({
    // What the tool registry answers `mcp.status` with.
    callTool: vi.fn(async () => ({
      content: JSON.stringify(status()),
      metadata: status()
    }))
  })
}))
vi.mock('../mcp/runtime', () => ({ syncMcpClientManager: vi.fn() }))
vi.mock('../mcp/platform/httpBridge', () => ({
  getConfiguredMcpLegacySseMessagePath: vi.fn(() => '/api/mcp/sse/message'),
  getConfiguredMcpLegacySsePath: vi.fn(() => '/api/mcp/sse'),
  handleMagicPotMcpHttpBridgeRequest: vi.fn(),
  handleMagicPotMcpLegacySseMessageRequest: vi.fn(),
  handleMagicPotMcpLegacySseOpenRequest: vi.fn()
}))
vi.mock('./accessUsage', () => ({ recordLlmProxyAccessUsage: vi.fn() }))

import { createMagicPotMcpServer } from '../mcp/serverBridge'
import { getLLMProxyServerStatus, startLLMProxyServer, stopLLMProxyServer } from './server'

let origin = ''
const client = new Client({ name: 'remote-fixture', version: '1' })
let mcpServer: ReturnType<typeof createMagicPotMcpServer>
const headers = { Connection: 'close', Authorization: 'Bearer proxy-secret' }

beforeAll(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  currentConfig = structuredClone(DEFAULT_CONFIG)
  currentConfig.local_llm_server_config = {
    ...currentConfig.local_llm_server_config,
    enable_server: true,
    bind_host: '127.0.0.1',
    port: 0,
    access_tokens: [{ id: 'client', label: 'Client', token: 'proxy-secret', resource_scope: 's' }]
  }
  currentConfig.mcp_config = {
    ...currentConfig.mcp_config,
    server: { ...currentConfig.mcp_config?.server, expose_resources: true },
    client: {
      ...currentConfig.mcp_config?.client,
      servers: [
        {
          id: 'web',
          enabled: true,
          transport: 'streamable-http',
          url: ADDRESS,
          headers: { Authorization: 'Bearer fake-header-value-000' },
          toolPrefix: 'web'
        },
        { id: 'local', enabled: true, transport: 'stdio', command: COMMAND }
      ]
    }
  } as Config['mcp_config']

  startLLMProxyServer()
  await vi.waitFor(
    () => {
      const running = getLLMProxyServerStatus()
      expect(running.port).toBeGreaterThan(0)
      origin = `http://127.0.0.1:${running.port}`
    },
    { timeout: 3000, interval: 10 }
  )
  mcpServer = createMagicPotMcpServer({ configProvider: () => currentConfig })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await Promise.all([mcpServer.connect(right), client.connect(left)])
}, 30_000)

afterAll(async () => {
  await client.close()
  await mcpServer.close()
  stopLLMProxyServer()
  vi.restoreAllMocks()
})

const post = async (toolName: string) =>
  (
    await fetch(`${origin}/api/tools/call`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scopeId: 'remote', toolName, args: {} })
    })
  ).text()
const readResource = async (uri: string) => JSON.stringify(await client.readResource({ uri }))
const runTool = async (name: string) =>
  JSON.stringify(await client.callTool({ name, arguments: {} }))

/** Every way out that tells of the external MCP servers. */
const exits: Array<[string, () => Promise<string>, 'catalog' | 'status']> = [
  [
    'GET /api/apps/catalog',
    async () =>
      (
        await fetch(`${origin}/api/apps/catalog`, {
          signal: AbortSignal.timeout(3000),
          headers
        })
      ).text(),
    'catalog'
  ],
  ['POST /api/tools/call mcp.status', () => post('mcp.status'), 'status'],
  ['the same tool under another spelling', () => post('  MCP.Status '), 'status'],
  ['MCP tool apps.list', () => runTool('apps.list'), 'catalog'],
  ['MCP resource chat.apps', () => readResource('magicpot://chat/apps'), 'catalog'],
  ['MCP tool mcp.status', () => runTool('mcp.status'), 'status'],
  ['MCP resource mcp.status', () => readResource('magicpot://mcp/status'), 'status']
]

describe('what a remote caller is told of the external MCP servers', () => {
  it.each(exits)('%s: no address, command or failure text', async (_name, read, kind) => {
    const text = await read()

    expect(text).toContain('web')
    expect(text).toMatch(FIXED)
    for (const secret of [URL_KEY, COMMAND_KEY, ERROR_KEY, 'mcp.example.invalid', 'server.exe'])
      expect(text).not.toContain(secret)
    expect(text).not.toContain('fake-header-value-000')
    if (kind === 'catalog') expect(text).toContain('Authorization')
  })

  it('leaves this computer’s own catalog with all of it', () => {
    const local = JSON.stringify(
      enrichMagicPotAppCatalogWithRuntime(buildMagicPotAppCatalog(currentConfig), status())
    )

    for (const own of [ADDRESS, COMMAND, FAILURE]) expect(local).toContain(own)
  })
})
