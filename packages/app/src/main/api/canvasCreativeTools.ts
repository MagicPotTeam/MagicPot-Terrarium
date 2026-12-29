import Ajv from 'ajv'
import { getAgentSessionKey, normalizeAgentRoute, type AgentRouteLike } from '@shared/agent'
import type { AssistantRoute, AssistantRunToolProvider } from '../assistantRuntime/types'
import { createProductionCreativeToolDependencies } from '../magicAgentRuntime/productionCreativeDependencies'
import { createMagicAgentCreativeToolRegistry } from '../magicAgentRuntime/tools/registry'
import type { MagicAgentCreativeToolDependencies } from '../magicAgentRuntime/tools/types'

/** A failure of which it is certain that nothing was submitted. */
const unsubmitted = (message: string): Error =>
  Object.assign(new Error(message), { notSubmitted: true })

// Deliberate desktop-thread surface, not every tool the platform happens to register.
// In particular, terminal, MCP dispatch and cross-session project traces are not admitted here.
export const CANVAS_CREATIVE_TOOL_NAMES = [
  'comfyui.status',
  'comfyui.queue',
  'comfyui.workflow.submit',
  'qapp.list',
  'qapp.get',
  'canvas.status',
  'canvas.export',
  'image.inspect',
  'image.create',
  'video.inspect',
  'video.create',
  'model.list',
  'model.inspect',
  'model.status',
  'asset.list',
  'asset.import'
] as const

/** Main-owned, request-scoped adapter. No serialized flag can construct its admission callback.
 * Calls still pass through AssistantExecutionAdapter's durable intent/result journal.
 */
export function createCanvasCreativeToolProvider(options: {
  route: AgentRouteLike
  assertInvocation: (name: string) => void
  /** Called once a confirmation has been given, right before what it was asked for runs. */
  onApproved?: (name: string) => void
  dependencies?: Partial<MagicAgentCreativeToolDependencies>
}): AssistantRunToolProvider {
  const route = Object.freeze(normalizeAgentRoute(options.route)) as AssistantRoute
  const sessionKey = getAgentSessionKey(route)
  const dependencies = Object.freeze({
    ...(options.dependencies ?? createProductionCreativeToolDependencies())
  })
  const registry = createMagicAgentCreativeToolRegistry()
  const allowed = new Set<string>(CANVAS_CREATIVE_TOOL_NAMES)
  const definitions = registry
    .listTools({ dependencies })
    .filter((tool) => allowed.has(tool.name) && tool.status === 'available')
  // Trusted, bundled schemas only. Never coerce or silently remove model arguments.
  const ajv = new Ajv({ strict: false, allErrors: false, ownProperties: true })
  const validators = new Map(definitions.map((tool) => [tool.name, ajv.compile(tool.inputSchema)]))
  return {
    listTools: () =>
      definitions.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema: structuredClone(inputSchema)
      })),
    async callTool(name, args, context) {
      context.signal?.throwIfAborted()
      if (getAgentSessionKey(context.route) !== sessionKey || !validators.has(name)) {
        throw new Error('Creative tool is outside the authorized Agent thread.')
      }
      options.assertInvocation(name)
      const serialized = JSON.stringify(args)
      if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024)
        throw unsubmitted('Creative tool arguments exceed the byte limit.')
      const snapshot = JSON.parse(serialized) as Record<string, unknown>
      if (!validators.get(name)!(snapshot))
        throw unsubmitted(`Invalid arguments for Agent tool "${name}".`)
      // The registry turns what is thrown into a sentence. A confirmation that did not come is
      // known to have submitted nothing, and its code says whether the user refused it.
      let unapproved: unknown
      const result = await registry.dispatch(name, snapshot, {
        dependencies,
        route,
        sessionKey,
        signal: context.signal,
        authorizeMutation: async (request) => {
          context.signal?.throwIfAborted()
          options.assertInvocation(name)
          const { requestCreativeToolApproval } =
            await import('../magicAgentRuntime/creativeToolApproval')
          try {
            await requestCreativeToolApproval({ ...request, route, signal: context.signal })
          } catch (error) {
            unapproved = error
            throw error
          }
          context.signal?.throwIfAborted()
          // Approval can outlive its renderer or request. Recheck before any side effect.
          options.assertInvocation(name)
          options.onApproved?.(name)
        }
      })
      if (!result.ok) {
        const failed = new Error(
          result.error || result.unavailableReason || 'Creative tool failed.'
        )
        if (unapproved === undefined) throw failed
        const { code } = unapproved as { code?: unknown }
        throw Object.assign(failed, { code, notSubmitted: true })
      }
      return {
        content: JSON.stringify(result.data ?? null),
        metadata: { source: 'canvas-creative-tool', toolName: name }
      }
    }
  }
}
