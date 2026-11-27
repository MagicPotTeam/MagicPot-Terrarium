/** Use this exact base for discovery, continuation ownership and chat dispatch. */
export const resolveRemoteChatServer = (value: string) => {
  const url = new URL(value.trim())
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes('?') ||
    url.href.includes('#')
  ) {
    throw new Error(
      'Remote LLM server must be an HTTP(S) address without credentials, a query or a fragment.'
    )
  }
  return {
    endpointBase: `${url.origin}${url.pathname.replace(/\/+$/u, '')}`,
    origin: url.origin,
    hostname: url.hostname,
    protocol: url.protocol
  }
}

/** Digest input only. The arguments must be the base and token used for dispatch. Never log or persist it. */
export const serializeRemoteChatStreamDestination = (
  endpointBase: string,
  accessToken: string
): string => JSON.stringify(['remote-chat-stream-v1', endpointBase, accessToken])
