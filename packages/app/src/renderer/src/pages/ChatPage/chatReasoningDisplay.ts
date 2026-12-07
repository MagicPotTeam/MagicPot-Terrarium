const OPEN_TAG = '<think>'
const CLOSE_TAG = '</think>'

export function resolveMessageReasoning({
  content,
  reasoningContent,
  isStreaming = false
}: {
  content: string
  reasoningContent?: string
  isStreaming?: boolean
}) {
  const structured = reasoningContent?.trim() ?? ''
  const leading = content.trimStart()
  if (!leading.startsWith(OPEN_TAG)) {
    return {
      visibleContent: content,
      reasoningText: structured,
      isThinkingInProgress: isStreaming && structured.length > 0 && leading.length === 0
    }
  }

  const close = leading.indexOf(CLOSE_TAG, OPEN_TAG.length)
  // An interrupted stream may have no closing tag. Keep its reasoning out of the answer too.
  const tagged = leading.slice(OPEN_TAG.length, close < 0 ? undefined : close).trim()
  const hasDistinctText = structured && tagged && structured !== tagged
  return {
    visibleContent: close < 0 ? '' : leading.slice(close + CLOSE_TAG.length).trimStart(),
    reasoningText: hasDistinctText ? `${structured}\n\n${tagged}` : structured || tagged,
    isThinkingInProgress: isStreaming && close < 0
  }
}
