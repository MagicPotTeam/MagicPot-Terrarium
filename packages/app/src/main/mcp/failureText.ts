/**
 * The text of a failure of an external MCP server with the secrets taken out. The user only learns
 * the reason by asking the assistant, so the reason, the host and the path stay; the same text goes
 * to the model vendor, so what hands out access does not.
 */
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import type { Config } from '@shared/config/config'
import type { GetMcpStatusResp, McpClientConnectionSnapshot } from '@shared/api/svcState'

/** Shorter values are left: replaced wherever they stand, they would spoil ordinary text. */
const MIN_SECRET = 4
/** Environment values are often switches and names, such as `true`, so they have to be longer. */
const MIN_ENV_SECRET = 8

/** A long part of a path with letters and digits, where some services put the key. */
const isSecretPart = (part: string): boolean =>
  part.length >= 16 && /[a-z]/i.test(part) && /\d/.test(part)

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`\\]+/gi

const decoded = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** User name, password and parameter values of a configured address, as written and decoded. */
const addressSecrets = (address: string): string[] => {
  const login = /^[^:/?#]+:\/\/([^/?#]*)@/.exec(address)?.[1]?.split(':') ?? []
  const query = /\?([^#]*)/.exec(address)?.[1]?.split('&') ?? []
  const values = query.map((pair) => pair.slice(pair.indexOf('=') + 1))
  const path = /^[^:/?#]+:\/\/[^/?#]*([^?#]*)/.exec(address)?.[1]?.split('/') ?? []
  return [...login, ...values, ...path.filter(isSecretPart)].flatMap((value) => [
    value,
    decoded(value)
  ])
}

/** What the configured servers are given to get in, longest first. */
const configuredSecrets = (config: Config): string[] => {
  const values = (config.mcp_config?.client?.servers ?? []).flatMap((server) => [
    ...Object.values(server.headers ?? {}),
    ...Object.values(server.env ?? {}).filter(
      (value) => String(value).trim().length >= MIN_ENV_SECRET
    ),
    ...addressSecrets(String(server.url ?? ''))
  ])
  return [
    ...new Set(
      values.flatMap((value) => {
        const whole = String(value).trim()
        // An authorisation value is also quoted without its scheme.
        return [whole, whole.replace(/^(bearer|basic|token)\s+/i, '')]
      })
    )
  ]
    .filter((value) => value.length >= MIN_SECRET)
    .sort((a, b) => b.length - a.length)
}

/** An address in the text: login, parameter values and key-like path parts go, configured or not. */
const cleanAddress = (address: string): string => {
  const [, url = '', after = ''] = /^(.*?)([).,;:\]}]*)$/.exec(address) ?? []
  const clean = url
    .replace(/^([^:/?#]+:\/\/)[^/?#]*@/, `$1${MASKED_KEY}@`)
    .replace(/^([^:/?#]+:\/\/[^/?#]*)([^?#]*)/, (_all, origin: string, path: string) => {
      const parts = path.split('/').map((part) => (isSecretPart(part) ? MASKED_KEY : part))
      return origin + parts.join('/')
    })
    .replace(/\?([^#]*)/, (_all, query: string) => {
      const pairs = query.split('&').map((pair) => {
        const equals = pair.indexOf('=')
        const value = pair.slice(equals + 1)
        return value ? `${pair.slice(0, equals + 1)}${MASKED_KEY}` : pair
      })
      return `?${pairs.join('&')}`
    })
  return clean + after
}

export const cleanFailureText = (text: string, config: Config): string =>
  configuredSecrets(config)
    .reduce((out, secret) => out.split(secret).join(MASKED_KEY), text)
    .replace(URL_IN_TEXT, cleanAddress)

export const cleanConnections = (
  connections: McpClientConnectionSnapshot[],
  config: Config
): McpClientConnectionSnapshot[] =>
  connections.map((connection) =>
    connection.lastError
      ? { ...connection, lastError: cleanFailureText(connection.lastError, config) }
      : connection
  )

export const cleanStatus = (status: GetMcpStatusResp, config: Config): GetMcpStatusResp => ({
  ...status,
  client: { ...status.client, connections: cleanConnections(status.client.connections, config) }
})
