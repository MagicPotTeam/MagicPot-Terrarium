const MAX_REASONING_BYTES = 2 * 1024 * 1024
const encoder = new TextEncoder()

/** Count UTF-8 bytes incrementally; don't re-encode the accumulated prefix on each delta. */
export const countReasoningBytes = (text: string, previousBytes = 0): number => {
  const bytes = previousBytes + encoder.encode(text).byteLength
  if (bytes > MAX_REASONING_BYTES) throw new Error('Model reasoning exceeds its byte limit.')
  return bytes
}

export const isResponsesReasoningDelta = (type: string): boolean =>
  type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta'

export const readChatCompletionReasoning = (message?: {
  reasoning_content?: unknown
  reasoning?: unknown
}): string | undefined =>
  typeof message?.reasoning_content === 'string'
    ? message.reasoning_content
    : typeof message?.reasoning === 'string'
      ? message.reasoning
      : undefined
