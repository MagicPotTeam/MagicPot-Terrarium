import { useId, useState } from 'react'
import { Box } from '@mui/material'
import KeyboardArrowDown from '@mui/icons-material/KeyboardArrowDown'
import KeyboardArrowRight from '@mui/icons-material/KeyboardArrowRight'
import { useTranslation } from 'react-i18next'
import type { AgentColumnTokens } from '@renderer/components/agentColumnTokens'
import { formatToolDurationMs } from '../chatToolCallDisplay'

interface ChatReasoningBlockProps {
  reasoningText: string
  isThinkingInProgress: boolean
  durationMs?: number
  columnTokens?: AgentColumnTokens
}

export default function ChatReasoningBlock({
  reasoningText,
  isThinkingInProgress,
  durationMs,
  columnTokens
}: ChatReasoningBlockProps) {
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const { t } = useTranslation()
  const duration =
    durationMs !== undefined && durationMs >= 100 ? formatToolDurationMs(durationMs) : undefined
  const label = isThinkingInProgress
    ? t('chat.reasoning.thinking')
    : duration
      ? t('chat.reasoning.thought_for', { duration })
      : t('chat.reasoning.thought')
  const Chevron = open ? KeyboardArrowDown : KeyboardArrowRight

  return (
    <Box sx={{ minWidth: 0 }}>
      <Box
        component="button"
        type="button"
        data-testid="chat-reasoning-toggle"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => setOpen((current) => !current)}
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          minHeight: 28,
          padding: '5px 10px',
          borderRadius: columnTokens ? `${columnTokens.radius.content}px` : '8px',
          bgcolor: columnTokens?.surface ?? 'action.hover',
          border: '1px solid',
          borderColor: columnTokens?.border ?? 'divider',
          font: 'inherit',
          fontSize: 12,
          color: columnTokens?.muted ?? 'text.secondary',
          cursor: 'pointer'
        }}
      >
        <Chevron sx={{ fontSize: 14 }} />
        {label}
      </Box>
      {open && (
        <Box
          id={bodyId}
          data-testid="chat-reasoning-content"
          sx={{
            mt: '4px',
            px: '10px',
            maxHeight: '14rem',
            overflowY: 'auto',
            fontSize: 12,
            color: columnTokens?.muted ?? 'text.secondary',
            whiteSpace: 'pre-wrap'
          }}
        >
          {reasoningText}
        </Box>
      )}
    </Box>
  )
}
