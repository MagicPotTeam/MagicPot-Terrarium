/**
 * What a remote caller is told of the external MCP servers of this computer. Their addresses, their
 * commands and the text of their failures can carry a token or a key, and are of no use elsewhere.
 * What this computer shows itself is not touched by any of this.
 */
import {
  normalizeMagicPotToolName,
  type MagicPotAppCatalogSnapshot,
  type MagicPotAppDefinition
} from '@shared/app/types'
import type { AssistantToolCallResult } from '../assistantRuntime/toolRegistry'
import { mainText } from '../i18n/mainText'

const failed = (): string => mainText('mcp.connectionFailed')

/** An external server's app, field by field: a field added later stays here until it is listed. */
const mcpApp = ({
  id,
  name,
  description,
  enabled,
  status,
  transport,
  source,
  configRef,
  capabilities,
  metadata,
  discovery
}: MagicPotAppDefinition): MagicPotAppDefinition => {
  const serverRef =
    configRef?.kind === 'mcpClientServer'
      ? ({ kind: configRef.kind, serverId: configRef.serverId } as const)
      : undefined
  return {
    id,
    name,
    description,
    enabled,
    status,
    transport,
    source,
    configRef: serverRef,
    capabilities: {
      tools: capabilities.tools.map((tool) => ({ name: tool.name })),
      resources: []
    },
    metadata: {
      transport: metadata?.transport,
      toolPrefix: metadata?.toolPrefix,
      aliasPrefix: metadata?.aliasPrefix,
      toolCount: metadata?.toolCount,
      ...(metadata?.lastError ? { lastError: failed() } : {})
    },
    ...(discovery
      ? {
          discovery: {
            transport: {
              kind: discovery.transport.kind,
              mode: discovery.transport.mode,
              toolPrefix: discovery.transport.toolPrefix
            },
            auth: {
              kind: discovery.auth.kind,
              configured: discovery.auth.configured,
              labels: discovery.auth.labels,
              source: discovery.auth.source
            },
            state: { enabled: discovery.state.enabled, status: discovery.state.status },
            config: serverRef
          }
        }
      : {})
  }
}

export const catalogForRemote = ({
  schemaVersion,
  generatedAt,
  apps
}: MagicPotAppCatalogSnapshot): MagicPotAppCatalogSnapshot => ({
  schemaVersion,
  generatedAt,
  apps: apps.map((app) => (app.source === 'mcp-client' ? mcpApp(app) : app))
})

/** A status, or any part of one, with every `lastError` in it as the fixed sentence. */
export const statusForRemote = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(statusForRemote)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      name,
      name === 'lastError' && item ? failed() : statusForRemote(item)
    ])
  )
}

/** The result of a tool that a remote caller ran, which for `mcp.status` carries failure texts. */
export const toolResultForRemote = (
  toolName: string,
  result: AssistantToolCallResult
): AssistantToolCallResult => {
  if (normalizeMagicPotToolName(toolName) !== 'mcp.status') return result
  try {
    return {
      content: JSON.stringify(statusForRemote(JSON.parse(result.content)), null, 2),
      ...(result.metadata
        ? { metadata: statusForRemote(result.metadata) as Record<string, unknown> }
        : {})
    }
  } catch {
    // Not the status as it is known: none of it is passed on.
    return { content: failed() }
  }
}
