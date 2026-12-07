import { describe, expect, it, vi } from 'vitest'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { DEFAULT_CONFIG, type Config, type McpExternalServerConfig } from '@shared/config/config'

// The MCP client SDK is loaded on the first connect (loadMcpClientSdk), not when clientManager is
// imported. The first load attempt fails here, to check that the failure is reported like any other
// connect failure and that it is not cached.
const { sdkLoads } = vi.hoisted(() => ({ sdkLoads: { count: 0 } }))

vi.mock('./clientSdk', async (importOriginal) => {
  sdkLoads.count++
  if (sdkLoads.count === 1) throw new Error('simulated MCP SDK load failure')
  return importOriginal()
})

import { McpClientManager } from './clientManager'

const server: McpExternalServerConfig = {
  id: 'echo',
  enabled: true,
  transport: 'stdio',
  command: 'unused-fake-command',
  toolPrefix: 'mcp.echo'
}

const config: Config = {
  ...DEFAULT_CONFIG,
  mcp_config: { ...DEFAULT_CONFIG.mcp_config, client: { servers: [server] } }
}

class FakeTransportManager extends McpClientManager {
  protected override createClient(): Client {
    return {
      connect: vi.fn(async () => undefined),
      listTools: vi.fn(async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }))
    } as unknown as Client
  }
  protected override createTransport() {
    return { close: vi.fn(async () => undefined) } as never
  }
}

describe('McpClientManager lazy SDK loading', () => {
  it('does not load the SDK at import or construction, reports a failed load, then retries it', async () => {
    const manager = new FakeTransportManager()
    expect(sdkLoads.count).toBe(0)

    await manager.sync({ ...DEFAULT_CONFIG })
    expect(sdkLoads.count).toBe(0)

    await manager.sync(config)
    expect(sdkLoads.count).toBe(1)
    const [failed] = manager.listConnections()
    expect(failed).toMatchObject({ id: 'echo', status: 'error', toolCount: 0 })
    // vitest wraps a failing mock factory in its own error; the connect path records it as lastError.
    expect(failed.lastError).toEqual(expect.any(String))
    expect(failed.lastError).not.toBe('')

    await manager.sync(config)
    expect(sdkLoads.count).toBe(2)
    expect(manager.listConnections()).toEqual([
      expect.objectContaining({ id: 'echo', status: 'connected', toolCount: 1 })
    ])

    await manager.stop()
  })
})
