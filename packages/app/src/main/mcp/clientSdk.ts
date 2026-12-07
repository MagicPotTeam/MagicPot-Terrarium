import { performance } from 'node:perf_hooks'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { ClientRequest } from '@modelcontextprotocol/sdk/types.js'
import type { AnySchema, SchemaOutput } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  assertBoundedMcpCatalog,
  DEFAULT_STARTUP_TIMEOUT_MS,
  MCP_CATALOG_LIMITS,
  McpCatalogError
} from './catalogBounds'

// Every MCP client SDK value used by clientManager.ts lives here. The manager loads this module
// with a dynamic import on first connect (loadMcpClientSdk), which keeps the SDK off the
// main-process startup path. Production code must never import this module statically.

export { StdioClientTransport, StreamableHTTPClientTransport }

/** Aggregate inside request(), so SDK listTools caches metadata once for the complete catalog. */
export class BoundedMcpClient extends Client {
  constructor(
    info: ConstructorParameters<typeof Client>[0],
    options?: ConstructorParameters<typeof Client>[1],
    private readonly assertCatalogCurrent: () => void = () => undefined
  ) {
    super(info, options)
  }
  override async request<T extends AnySchema>(
    request: ClientRequest,
    schema: T,
    options?: RequestOptions
  ): Promise<SchemaOutput<T>> {
    if (request.method !== 'tools/list') return super.request(request, schema, options)
    // This is connection-time full discovery, never arbitrary cursor navigation.
    if (request.params?.cursor !== undefined)
      throw new McpCatalogError('MCP catalog discovery must start at the first page.')
    const timeout = Math.min(
      options?.timeout ?? DEFAULT_STARTUP_TIMEOUT_MS,
      options?.maxTotalTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS
    )
    if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 120000)
      throw new McpCatalogError('Invalid bounded MCP catalog timeout.')
    const deadline = performance.now() + timeout
    const current = () => {
      options?.signal?.throwIfAborted()
      this.assertCatalogCurrent()
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0)
        throw new McpCatalogError('MCP catalog discovery timed out before completion.')
      return remaining
    }
    const tools: unknown[] = [],
      seen = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < MCP_CATALOG_LIMITS.pages; page++) {
      const remaining = current()
      let result: SchemaOutput<T>
      // SDK request keeps an abort listener on its supplied signal. A per-page
      // signal avoids retaining all completed request handlers on startupSignal.
      const pageController = new AbortController()
      const abortPage = () => pageController.abort(new Error('MCP catalog discovery cancelled.'))
      options?.signal?.addEventListener('abort', abortPage, { once: true })
      if (options?.signal?.aborted) abortPage()
      try {
        result = await super.request(
          {
            ...request,
            params: { ...request.params, ...(cursor === undefined ? {} : { cursor }) }
          },
          schema,
          {
            ...options,
            signal: pageController.signal,
            timeout: remaining,
            maxTotalTimeout: remaining,
            resetTimeoutOnProgress: false
          }
        )
      } catch {
        throw new McpCatalogError('MCP catalog discovery failed or returned an invalid page.')
      } finally {
        options?.signal?.removeEventListener('abort', abortPage)
      }
      current()
      assertBoundedMcpCatalog(result)
      const listed = result as { tools: unknown[]; nextCursor?: unknown }
      if (tools.length + listed.tools.length > MCP_CATALOG_LIMITS.tools)
        throw new McpCatalogError('MCP catalog exceeds the 256-tool limit.')
      tools.push(...listed.tools)
      assertBoundedMcpCatalog({ tools })
      current()
      const next = listed.nextCursor
      if (next === undefined) return { tools } as SchemaOutput<T>
      if (
        typeof next !== 'string' ||
        !next.length ||
        Buffer.byteLength(next, 'utf8') > MCP_CATALOG_LIMITS.cursorBytes ||
        seen.has(next)
      )
        throw new McpCatalogError(
          'MCP catalog has an invalid, repeated or oversized continuation cursor.'
        )
      seen.add(next)
      cursor = next // Opaque: do not trim, normalize, log or return it.
    }
    throw new McpCatalogError('MCP catalog exceeds the 32-page limit.')
  }
}

export class ObservedStdioClientTransport extends StdioClientTransport {
  startOutcome:
    'not-started' | 'starting' | 'started' | 'failed-without-child' | 'failed-with-child' =
    'not-started'
  private hadPid = false
  override async start(): Promise<void> {
    this.startOutcome = 'starting'
    try {
      const started = super.start()
      this.hadPid ||= this.pid !== null
      await started
      this.hadPid ||= this.pid !== null
      this.startOutcome = 'started'
    } catch (error) {
      this.hadPid ||= this.pid !== null
      this.startOutcome = this.hadPid ? 'failed-with-child' : 'failed-without-child'
      throw error
    }
  }
}
