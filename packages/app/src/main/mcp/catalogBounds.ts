import { cloneBoundedMcpJson } from '@shared/api/agentThreadMcp'
import { normalizeMagicPotToolName } from '@shared/app/types'

// SDK-free catalog bounds shared by clientManager.ts and the lazily loaded clientSdk.ts, so there is
// exactly one McpCatalogError class and the manager does not need the MCP SDK to start.

export const DEFAULT_STARTUP_TIMEOUT_MS = 8000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const MCP_CATALOG_LIMITS = {
  pages: 32,
  cursorBytes: 1024,
  tools: 256,
  bytes: 512 * 1024
} as const
// Only locally chosen, cursor-free messages may reach connection discovery state.
export class McpCatalogError extends Error {}
export function assertBoundedMcpCatalog(result: unknown): void {
  if (
    !isRecord(result) ||
    !Array.isArray(result.tools) ||
    result.tools.length > MCP_CATALOG_LIMITS.tools
  )
    throw new McpCatalogError('MCP catalog exceeds the 256-tool limit.')
  let bytes = 0
  const names = new Set<string>()
  for (const tool of result.tools) {
    if (!isRecord(tool) || typeof tool.name !== 'string' || !tool.name || tool.name.length > 128)
      throw new McpCatalogError('Invalid bounded MCP tool identity.')
    const identity = normalizeMagicPotToolName(tool.name)
    if (!identity || names.has(identity))
      throw new McpCatalogError('MCP catalog contains ambiguous tool identities.')
    names.add(identity)
    bytes += Buffer.byteLength(tool.name, 'utf8')
    if (typeof tool.description === 'string') {
      if (tool.description.length > 16000)
        throw new McpCatalogError('MCP tool description exceeds limit.')
      bytes += Buffer.byteLength(tool.description, 'utf8')
    }
    for (const key of ['inputSchema', 'outputSchema']) {
      if (tool[key] === undefined) continue
      let schema: unknown
      try {
        schema = cloneBoundedMcpJson(tool[key], 65536)
      } catch {
        throw new McpCatalogError('MCP catalog schema is invalid or exceeds bounded limits.')
      }
      bytes += Buffer.byteLength(JSON.stringify(schema), 'utf8')
      if (bytes > MCP_CATALOG_LIMITS.bytes)
        throw new McpCatalogError('MCP catalog schemas exceed the 512 KiB aggregate limit.')
    }
  }
  if (bytes > MCP_CATALOG_LIMITS.bytes)
    throw new McpCatalogError('MCP catalog exceeds the 512 KiB aggregate limit.')
}
