import { describe, expect, it, vi } from 'vitest'
import type { MagicPotMcpServerBundle } from './transports'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { type McpCapabilitySource } from '@shared/agent/mcpPlatform'
import { MagicPotMcpPlatform } from './mcpPlatform'
import { McpCapabilityRegistry } from './capabilityRegistry'

const buildSource = (overrides: Partial<McpCapabilitySource> = {}): McpCapabilitySource => ({
  id: 'core',
  label: 'MagicPot Core',
  scope: 'global',
  version: '1.0.0',
  bundle: {
    tools: [
      {
        name: 'platform.health',
        description: 'Health snapshot'
      }
    ],
    resources: [
      {
        uri: 'magicpot://mcp/platform/health',
        name: 'platform.health',
        description: 'Health snapshot'
      }
    ],
    prompts: [
      {
        name: 'platform.system',
        description: 'Summarize the platform'
      }
    ]
  },
  ...overrides
})

describe('McpCapabilityRegistry', () => {
  it('deduplicates capabilities across sources and records sessions', () => {
    const registry = new McpCapabilityRegistry({
      name: 'magicpot-mcp-platform',
      version: '1.0.0'
    })

    registry.registerSource(buildSource())
    registry.registerSource(
      buildSource({
        id: 'duplicate',
        label: 'Duplicate source',
        bundle: {
          tools: [
            {
              name: 'platform.health'
            }
          ],
          resources: [],
          prompts: []
        }
      })
    )
    registry.registerSession({
      sessionId: 'session-1',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      state: 'active'
    })

    const snapshot = registry.snapshot()
    expect(snapshot.capabilities.tools).toHaveLength(1)
    expect(snapshot.sessions).toHaveLength(1)
    expect(registry.negotiate().server.capabilities.health).toBe(true)
  })
})

describe('MagicPotMcpPlatform', () => {
  it('does not connect stdio after quit wins the bundle-loading race', async () => {
    const platform = new MagicPotMcpPlatform({ name: 'test', version: '1.0.0' })
    const controller = new AbortController()
    const connectStdio = vi.fn()
    let finish!: (bundle: MagicPotMcpServerBundle) => void
    vi.spyOn(
      platform as unknown as { ensureBundle(): Promise<MagicPotMcpServerBundle> },
      'ensureBundle'
    ).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve
      })
    )
    const starting = platform.startStdio(controller.signal)
    controller.abort()
    finish({ connectStdio } as unknown as MagicPotMcpServerBundle)
    await expect(starting).rejects.toMatchObject({ name: 'AbortError' })
    expect(connectStdio).not.toHaveBeenCalled()
  })

  it('closes rather than publishes a stdio handle that connects after quit', async () => {
    const platform = new MagicPotMcpPlatform({ name: 'test', version: '1.0.0' })
    const controller = new AbortController(),
      close = vi.fn(async () => {})
    const bundle = {
      connectStdio: vi.fn(async () => {
        controller.abort()
        return { close, snapshot: { kind: 'stdio', status: 'ready' } }
      })
    } as unknown as MagicPotMcpServerBundle
    vi.spyOn(
      platform as unknown as { ensureBundle(): Promise<MagicPotMcpServerBundle> },
      'ensureBundle'
    ).mockResolvedValue(bundle)
    await expect(platform.startStdio(controller.signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(close).toHaveBeenCalledOnce()
    await platform.stop()
    expect(close).toHaveBeenCalledOnce()
  })

  it('exposes inspection surfaces and lifecycle snapshots', () => {
    const platform = new MagicPotMcpPlatform({
      name: 'magicpot-mcp-platform',
      version: '1.0.0'
    })

    platform.registerSource(buildSource())

    expect(platform.negotiate().server.name).toBe('magicpot-mcp-platform')
    expect(platform.describeHealth().counts.tools).toBe(1)
    expect(platform.describeHealth().state).toBe('created')
    expect(platform.listAuditEntries()).toHaveLength(0)
  })

  it('builds the MCP server bundle only when a transport starts and registers inspection surfaces', async () => {
    const platform = new MagicPotMcpPlatform({
      name: 'magicpot-mcp-platform',
      version: '1.0.0'
    })

    expect(platform.server).toBeNull()

    const handle = await platform.startStreamableHttp({ host: '127.0.0.1', port: 0, path: '/mcp' })
    const client = new Client({ name: 'platform-test', version: '1.0.0' })
    try {
      expect(platform.server).not.toBeNull()
      expect(handle.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
      await client.connect(new StreamableHTTPClientTransport(new URL(handle.endpoint!)))
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'platform.audit.list',
        'platform.health'
      ])
      const { resources } = await client.listResources()
      expect(resources.map((resource) => resource.uri).sort()).toEqual([
        'magicpot://mcp/platform/capabilities',
        'magicpot://mcp/platform/health'
      ])
      const { prompts } = await client.listPrompts()
      expect(prompts.map((prompt) => prompt.name)).toEqual(['platform.system'])
    } finally {
      await client.close().catch(() => undefined)
      await handle.stop()
    }
    expect(platform.describeHealth().state).toBe('stopped')
  })

  it('tracks runtime-managed streamable http transport snapshots in the shared health model', () => {
    const platform = new MagicPotMcpPlatform({
      name: 'magicpot-mcp-platform',
      version: '1.0.0'
    })

    platform.updateTransportSnapshot({
      kind: 'streamable-http',
      status: 'ready',
      endpoint: '/api/mcp'
    })

    expect(platform.describeHealth().transports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'streamable-http',
          status: 'ready',
          endpoint: '/api/mcp'
        })
      ])
    )

    platform.updateTransportSnapshot({
      kind: 'streamable-http',
      status: 'stopped',
      endpoint: '/api/mcp'
    })

    expect(platform.describeHealth().transports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'streamable-http',
          status: 'stopped',
          endpoint: '/api/mcp'
        })
      ])
    )
  })
})
