import React from 'react'
import { Box, ButtonBase } from '@mui/material'
import { alpha, useTheme } from '@mui/material/styles'
import CheckIcon from '@mui/icons-material/Check'
import HubOutlinedIcon from '@mui/icons-material/HubOutlined'
import RadioButtonUncheckedIcon from '@mui/icons-material/RadioButtonUnchecked'
import { useTranslation } from 'react-i18next'
import { getAgentColumnTokens } from '@renderer/components/agentColumnTokens'

export type TeamTopologyMemberNode = {
  id: string
  name: string
  role?: string
  state: 'live' | 'paused' | 'stopped'
  heldBy?: string
}

export type TeamTopologyTaskNode = {
  id: string
  title: string
  ownerName?: string
  status: 'pending' | 'running' | 'done'
  dependsOnTitles: readonly string[]
  lastOutcome?: 'failed' | 'cancelled' | 'interrupted'
}

export interface AgentTeamTopologyCardProps {
  leadId: string
  leadTitle: string
  currentSessionId: string | null
  ended: boolean
  members: readonly TeamTopologyMemberNode[]
  tasks: readonly TeamTopologyTaskNode[]
  channelCount: number
  onSelectSession?: (sessionId: string) => void
}

/**
 * Interactive visual hub-and-spoke team topology and task-dependency DAG shown in a /team or
 * /graph transcript card. Draws purely with Agent column tokens and delegates session switching
 * through the caller's `onSelectSession` link callback.
 */
export const AgentTeamTopologyCard: React.FC<AgentTeamTopologyCardProps> = ({
  leadId,
  leadTitle,
  currentSessionId,
  ended,
  members,
  tasks,
  channelCount,
  onSelectSession
}) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const tokens = React.useMemo(() => getAgentColumnTokens(theme), [theme])

  if (members.length === 0 && !ended && tasks.length === 0) {
    return (
      <Box
        data-testid="agent-team-topology-card"
        sx={{
          mx: '12px',
          mb: '10px',
          px: '10px',
          py: '8px',
          borderRadius: `${tokens.radius.content}px`,
          bgcolor: tokens.toolTint.body,
          color: tokens.muted,
          fontSize: tokens.fontSize.small,
          lineHeight: '18px'
        }}
      >
        {t('chat.team_graph.empty_hint')}
      </Box>
    )
  }

  const stateColor = (state: TeamTopologyMemberNode['state']) =>
    state === 'live' ? tokens.live : state === 'paused' ? tokens.attention : tokens.muted

  const leadSelected = currentSessionId === leadId

  const leadNode = (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        minWidth: 0,
        maxWidth: '100%',
        px: '10px',
        py: '6px',
        borderRadius: `${tokens.radius.pill}px`,
        border: `1px solid ${leadSelected ? tokens.accent : alpha(tokens.accent, 0.4)}`,
        bgcolor: alpha(tokens.accent, leadSelected ? 0.16 : 0.08),
        color: tokens.text
      }}
    >
      <HubOutlinedIcon
        aria-hidden="true"
        sx={{ fontSize: 14, color: tokens.accent, flexShrink: 0 }}
      />
      <Box
        component="span"
        sx={{
          fontSize: tokens.fontSize.caption,
          fontWeight: 600,
          color: tokens.accent,
          flexShrink: 0
        }}
      >
        {t('chat.team_graph.lead')}
      </Box>
      <Box
        component="span"
        sx={{
          fontSize: tokens.fontSize.small,
          fontWeight: 500,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap'
        }}
      >
        {leadTitle}
      </Box>
    </Box>
  )

  return (
    <Box
      data-testid="agent-team-topology-card"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        px: '12px',
        pb: '10px',
        minWidth: 0
      }}
    >
      {/* Summary pills */}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px' }}>
        <Box
          component="span"
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            px: '7px',
            py: '2px',
            borderRadius: `${tokens.radius.control}px`,
            bgcolor: alpha(ended ? tokens.muted : tokens.live, 0.14),
            color: ended ? tokens.muted : tokens.live,
            fontSize: tokens.fontSize.micro,
            fontWeight: 600
          }}
        >
          <Box
            component="span"
            aria-hidden="true"
            sx={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              bgcolor: ended ? tokens.muted : tokens.live
            }}
          />
          {t(ended ? 'chat.team_graph.ended' : 'chat.team_graph.active')}
        </Box>
        <Box
          component="span"
          sx={{
            px: '7px',
            py: '2px',
            borderRadius: `${tokens.radius.control}px`,
            bgcolor: tokens.surface,
            color: tokens.muted,
            fontSize: tokens.fontSize.micro
          }}
        >
          {t('chat.team_graph.members_count', { count: members.length })}
        </Box>
        {channelCount > 0 ? (
          <Box
            component="span"
            sx={{
              px: '7px',
              py: '2px',
              borderRadius: `${tokens.radius.control}px`,
              bgcolor: tokens.surface,
              color: tokens.muted,
              fontSize: tokens.fontSize.micro
            }}
          >
            {t('chat.team_graph.channel_count', { count: channelCount })}
          </Box>
        ) : null}
      </Box>

      {/* Hub-and-spoke topology */}
      <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', minWidth: 0 }}>
        {onSelectSession && !leadSelected ? (
          <ButtonBase
            type="button"
            onClick={() => onSelectSession(leadId)}
            aria-label={t('chat.team_graph.open_member', { name: leadTitle })}
            sx={{
              borderRadius: `${tokens.radius.pill}px`,
              maxWidth: '100%',
              '&:hover': { filter: 'brightness(1.08)' },
              '&.Mui-focusVisible': tokens.focusRing
            }}
          >
            {leadNode}
          </ButtonBase>
        ) : (
          leadNode
        )}

        {members.length > 0 ? (
          <>
            <Box
              component="svg"
              aria-hidden="true"
              viewBox="0 0 120 18"
              preserveAspectRatio="none"
              sx={{ width: '100%', maxWidth: 220, height: 18, display: 'block' }}
            >
              <line
                x1="60"
                y1="0"
                x2="60"
                y2="9"
                stroke={tokens.memberTint.hairline}
                strokeWidth="1.5"
              />
              {members.length > 1 ? (
                <line
                  x1="20"
                  y1="9"
                  x2="100"
                  y2="9"
                  stroke={tokens.memberTint.hairline}
                  strokeWidth="1.5"
                />
              ) : null}
              {members.length > 1 ? (
                <>
                  <line
                    x1="20"
                    y1="9"
                    x2="20"
                    y2="18"
                    stroke={tokens.memberTint.hairline}
                    strokeWidth="1.5"
                  />
                  <line
                    x1="100"
                    y1="9"
                    x2="100"
                    y2="18"
                    stroke={tokens.memberTint.hairline}
                    strokeWidth="1.5"
                  />
                </>
              ) : (
                <line
                  x1="60"
                  y1="9"
                  x2="60"
                  y2="18"
                  stroke={tokens.memberTint.hairline}
                  strokeWidth="1.5"
                />
              )}
            </Box>
            <Box
              sx={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(128px, 1fr))',
                gap: '8px',
                width: '100%',
                minWidth: 0
              }}
            >
              {members.map((member) => {
                const selected = currentSessionId === member.id
                const dotColor = stateColor(member.state)
                const body = (
                  <Box
                    data-testid="team-topology-member-node"
                    sx={{
                      width: '100%',
                      boxSizing: 'border-box',
                      textAlign: 'left',
                      px: '9px',
                      py: '7px',
                      borderRadius: `${tokens.radius.content}px`,
                      bgcolor: tokens.memberTint.header,
                      border: `1px solid ${selected ? tokens.accent : tokens.memberTint.hairline}`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '3px',
                      minWidth: 0,
                      transition: 'filter 120ms ease',
                      ...(onSelectSession && !selected
                        ? { '&:hover': { filter: 'brightness(1.08)' } }
                        : {})
                    }}
                  >
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0 }}>
                      <Box
                        component="span"
                        aria-hidden="true"
                        sx={{
                          width: 7,
                          height: 7,
                          borderRadius: '50%',
                          bgcolor: dotColor,
                          flexShrink: 0
                        }}
                      />
                      <Box
                        component="span"
                        sx={{
                          fontFamily: tokens.monoFont,
                          fontSize: tokens.fontSize.small,
                          fontWeight: 600,
                          color: tokens.memberTint.label,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          flex: 1,
                          minWidth: 0
                        }}
                      >
                        {member.name}
                      </Box>
                      <Box
                        component="span"
                        sx={{
                          fontSize: tokens.fontSize.micro,
                          color: tokens.muted,
                          flexShrink: 0
                        }}
                      >
                        {t(`chat.team_status_${member.state}`)}
                      </Box>
                    </Box>
                    {member.role ? (
                      <Box
                        sx={{
                          fontSize: tokens.fontSize.caption,
                          lineHeight: '15px',
                          color: tokens.muted,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {member.role}
                      </Box>
                    ) : null}
                  </Box>
                )
                return onSelectSession && !selected ? (
                  <ButtonBase
                    key={member.id}
                    type="button"
                    onClick={() => onSelectSession(member.id)}
                    aria-label={t('chat.team_graph.open_member', { name: member.name })}
                    sx={{
                      width: '100%',
                      borderRadius: `${tokens.radius.content}px`,
                      textAlign: 'left',
                      '&.Mui-focusVisible': tokens.focusRing
                    }}
                  >
                    {body}
                  </ButtonBase>
                ) : (
                  <Box key={member.id}>{body}</Box>
                )
              })}
            </Box>
          </>
        ) : null}
      </Box>

      {/* Shared task dependency list */}
      {tasks.length > 0 ? (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 }}>
          <Box
            sx={{
              fontSize: tokens.fontSize.micro,
              fontWeight: 600,
              color: tokens.muted,
              letterSpacing: '0.03em'
            }}
          >
            {t('chat.team_graph.tasks_heading')}
          </Box>
          {tasks.map((task) => {
            const statusColor =
              task.status === 'done'
                ? tokens.live
                : task.status === 'running'
                  ? tokens.attention
                  : task.lastOutcome === 'failed'
                    ? tokens.danger
                    : tokens.muted
            return (
              <Box
                key={task.id}
                data-testid="team-topology-task-row"
                sx={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '6px',
                  px: '8px',
                  py: '5px',
                  borderRadius: `${tokens.radius.pill}px`,
                  bgcolor: tokens.toolTint.body,
                  border: `1px solid ${tokens.toolTint.hairline}`,
                  minWidth: 0
                }}
              >
                {task.status === 'done' ? (
                  <CheckIcon aria-hidden="true" sx={{ fontSize: 13, color: statusColor }} />
                ) : task.status === 'running' ? (
                  <Box
                    aria-hidden="true"
                    sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: statusColor }}
                  />
                ) : (
                  <RadioButtonUncheckedIcon
                    aria-hidden="true"
                    sx={{ fontSize: 12, color: statusColor }}
                  />
                )}
                <Box
                  component="span"
                  sx={{
                    fontSize: tokens.fontSize.small,
                    color: tokens.text,
                    flex: '1 1 120px',
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}
                >
                  {task.title}
                </Box>
                {task.ownerName ? (
                  <Box
                    component="span"
                    sx={{
                      fontFamily: tokens.monoFont,
                      fontSize: tokens.fontSize.micro,
                      color: tokens.memberTint.label
                    }}
                  >
                    @{task.ownerName}
                  </Box>
                ) : null}
                {task.dependsOnTitles.length > 0 ? (
                  <Box
                    component="span"
                    sx={{
                      fontSize: tokens.fontSize.micro,
                      color: tokens.muted,
                      overflowWrap: 'anywhere'
                    }}
                  >
                    ← {t('chat.team_graph.depends_on', { deps: task.dependsOnTitles.join(', ') })}
                  </Box>
                ) : null}
              </Box>
            )
          })}
        </Box>
      ) : null}
    </Box>
  )
}

export default AgentTeamTopologyCard
