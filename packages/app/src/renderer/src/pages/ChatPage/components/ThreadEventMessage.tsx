import React from 'react'
import { Box, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import SouthWest from '@mui/icons-material/SouthWest'
import type { TFunction } from 'i18next'
import { threadEventDisplayText, type AgentThreadEventOrigin } from '@shared/api/agentThreadInbox'
import { parseAgentGoalEventSource } from '@shared/api/agentThreadGoal'
import type { AgentColumnTokens } from '@renderer/components/agentColumnTokens'

/**
 * The banner title. A goal step (drive_ready, source "n/max title" written by MAIN) reads like
 * KohakuTerrarium's goal event: "Triggered by goal {title}" and "step n / max turns", so the user
 * sees what runs and how much is left. Background completions render KT's compact delivery label.
 */
function bannerTitle(origin: AgentThreadEventOrigin, t: TFunction<'translation'>): string {
  if (origin.type === 'job_done') {
    return t('chat.thread_event_job_done', {
      source: origin.source.replace(/^background\s+/i, ''),
      defaultValue: 'Background result delivered: {{source}}',
      interpolation: { escapeValue: false }
    })
  }
  const goal = origin.type === 'drive_ready' ? parseAgentGoalEventSource(origin.source) : undefined
  if (goal)
    return t('chat.thread_event_goal_step', {
      title: goal.title,
      step: goal.step,
      maxTurns: goal.maxTurns,
      defaultValue: 'Triggered by goal {{title}} · step {{step}} / {{maxTurns}}',
      interpolation: { escapeValue: false }
    })
  return t('chat.thread_event_triggered_by', {
    source: origin.source,
    defaultValue: 'Triggered by {{source}}',
    interpolation: { escapeValue: false }
  })
}

/**
 * An injected thread event turn, shown like KohakuTerrarium's trigger / delivery row: in the Agent
 * column `job_done` renders a centered dashed delivery divider matching `BackgroundResultDivider`,
 * while timer/goal/team events render compact token-aligned cards. Never includes buttons or user
 * bubble styling.
 */
const ThreadEventMessage: React.FC<{
  origin: AgentThreadEventOrigin
  content: string
  isLight: boolean
  t: TFunction<'translation'>
  columnTokens?: AgentColumnTokens
}> = ({ origin, content, isLight, t, columnTokens }) => {
  const displayText = threadEventDisplayText(content)
  if (columnTokens) {
    if (origin.type === 'job_done') {
      const ruleSx = {
        flex: 1,
        minWidth: 12,
        borderTop: `1px dashed ${alpha(columnTokens.accent, 0.28)}`
      } as const
      return (
        <Box
          data-testid="chat-thread-event-message"
          data-thread-event-type={origin.type}
          sx={{ minWidth: 0 }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, py: '2px' }}>
            <Box aria-hidden="true" sx={ruleSx} />
            <Box
              component="span"
              data-testid="chat-thread-event-title"
              sx={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '3px',
                minWidth: 0,
                fontFamily: columnTokens.monoFont,
                fontSize: columnTokens.fontSize.caption,
                lineHeight: '16px',
                fontWeight: 500,
                color: alpha(columnTokens.accent, 0.9),
                overflowWrap: 'anywhere'
              }}
            >
              <SouthWest
                aria-hidden="true"
                sx={{ fontSize: columnTokens.fontSize.micro, flexShrink: 0 }}
              />
              {bannerTitle(origin, t)}
            </Box>
            <Box aria-hidden="true" sx={ruleSx} />
          </Box>
          {displayText ? (
            <Box
              sx={{
                mt: '6px',
                px: '10px',
                py: '6px',
                maxHeight: '6.5rem',
                overflowY: 'auto',
                borderRadius: `${columnTokens.radius.content}px`,
                bgcolor: columnTokens.toolTint.body,
                border: `1px solid ${columnTokens.toolTint.hairline}`,
                fontFamily: columnTokens.monoFont,
                fontSize: columnTokens.fontSize.small,
                lineHeight: '16px',
                color: columnTokens.muted,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                userSelect: 'text'
              }}
            >
              {displayText}
            </Box>
          ) : null}
        </Box>
      )
    }

    return (
      <Box
        data-testid="chat-thread-event-message"
        data-thread-event-type={origin.type}
        sx={{ minWidth: 0 }}
      >
        <Box
          sx={{
            borderRadius: `${columnTokens.radius.content}px`,
            border: `1px solid ${alpha(columnTokens.accent, 0.28)}`,
            bgcolor: alpha(columnTokens.accent, 0.06),
            px: '12px',
            py: '8px',
            minWidth: 0
          }}
        >
          <Box
            data-testid="chat-thread-event-title"
            sx={{
              fontSize: columnTokens.fontSize.small,
              lineHeight: '16px',
              fontWeight: 600,
              color: columnTokens.accent,
              wordBreak: 'break-word'
            }}
          >
            {bannerTitle(origin, t)}
          </Box>
          {displayText ? (
            <Box
              sx={{
                mt: '4px',
                maxHeight: '10rem',
                overflowY: 'auto',
                fontSize: columnTokens.fontSize.small,
                lineHeight: '18px',
                color: columnTokens.text,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                userSelect: 'text'
              }}
            >
              {displayText}
            </Box>
          ) : null}
        </Box>
      </Box>
    )
  }

  return (
    <Box
      data-testid="chat-thread-event-message"
      data-thread-event-type={origin.type}
      sx={{ mb: 2, px: 2, minWidth: 0 }}
    >
      <Box
        sx={{
          border: '1px solid',
          borderColor: isLight ? 'rgba(0, 0, 0, 0.12)' : 'rgba(255, 255, 255, 0.14)',
          borderRadius: 1,
          px: 1.25,
          py: 0.75,
          minWidth: 0
        }}
      >
        <Typography
          variant="body2"
          component="div"
          data-testid="chat-thread-event-title"
          sx={{ fontWeight: 700, wordBreak: 'break-word' }}
        >
          {bannerTitle(origin, t)}
        </Typography>
        <Typography
          variant="body2"
          component="div"
          sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', mt: 0.5 }}
        >
          {displayText}
        </Typography>
      </Box>
    </Box>
  )
}

export default ThreadEventMessage
