// Loaded lazily by httpBridge.ts on the first legacy SSE request, so the MCP server SDK is not
// required at main-process startup. Production code must not import this module statically.
export { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
export { createMagicPotMcpServer } from '../serverBridge'
