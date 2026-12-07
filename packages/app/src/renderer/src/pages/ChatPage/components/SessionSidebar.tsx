import React from 'react'
import {
  Box,
  Paper,
  TextField,
  Typography,
  List,
  ListItem,
  ListItemButton,
  ListItemText,
  Stack,
  InputAdornment,
  IconButton,
  useTheme
} from '@mui/material'
import AddIcon from '@mui/icons-material/Add'
import DeleteIcon from '@mui/icons-material/Delete'
import SearchIcon from '@mui/icons-material/Search'
import { useTranslation } from 'react-i18next'
import { type ChatSession } from '../chatStorage'

interface SessionSidebarProps {
  sessions: ChatSession[]
  visibleSessions: ChatSession[]
  currentSessionId: string | null
  searchKeyword: string
  onSearchChange: (keyword: string) => void
  onCreateSession: () => void
  onSelectSession: (sessionId: string) => void
  onDeleteSession: (sessionId: string) => void
  getDisplaySessionTitle: (title?: string | null) => string
}

interface SessionSidebarRowProps {
  id: string
  title: string
  messageCount: number
  createdAt?: ChatSession['createdAt']
  archived?: boolean
  selected: boolean
  onSelectSession: (sessionId: string) => void
  onDeleteSession: (sessionId: string) => void
}

// One row, memoised on primitives: a streamed token changes a session's content but not its
// title, message count or selection, so the rows stay as they are while a reply streams.
const SessionSidebarRow = React.memo(function SessionSidebarRow({
  id,
  title,
  messageCount,
  createdAt,
  archived,
  selected,
  onSelectSession,
  onDeleteSession
}: SessionSidebarRowProps) {
  const { t } = useTranslation()
  const theme = useTheme()
  const createdLabel = React.useMemo(
    () =>
      createdAt
        ? `${new Date(createdAt).toLocaleDateString()} ${new Date(createdAt).toLocaleTimeString(
            [],
            {
              hour: '2-digit',
              minute: '2-digit'
            }
          )}`
        : null,
    [createdAt]
  )

  return (
    <ListItem disablePadding>
      <ListItemButton
        selected={selected}
        onClick={() => onSelectSession(id)}
        sx={{
          borderRadius: 0,
          opacity: archived ? 0.7 : 1,
          '&.Mui-selected': {
            bgcolor: theme.palette.primary.main + '20'
          }
        }}
      >
        <ListItemText
          primary={
            <Typography variant="body2" noWrap sx={{ fontWeight: 500 }}>
              {title}
            </Typography>
          }
          primaryTypographyProps={{ noWrap: true }}
          secondary={
            <Stack direction="row" justifyContent="space-between" alignItems="center">
              <Typography variant="caption" color="text.secondary" noWrap>
                {messageCount} {t('chat.messages')}
              </Typography>
              {createdAt && (
                <Typography variant="caption" color="text.secondary" noWrap sx={{ opacity: 0.7 }}>
                  {createdLabel}
                </Typography>
              )}
            </Stack>
          }
        />
        <IconButton
          size="small"
          onClick={(e) => {
            e.stopPropagation()
            onDeleteSession(id)
          }}
          sx={{
            ml: 1,
            color: 'text.secondary',
            '&:hover': { color: 'error.main' }
          }}
        >
          <DeleteIcon fontSize="small" />
        </IconButton>
      </ListItemButton>
    </ListItem>
  )
})

const SessionSidebar: React.FC<SessionSidebarProps> = ({
  visibleSessions,
  currentSessionId,
  searchKeyword,
  onSearchChange,
  onCreateSession,
  onSelectSession,
  onDeleteSession,
  getDisplaySessionTitle
}) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isLight = theme.palette.mode === 'light'

  return (
    <Paper
      elevation={0}
      sx={{
        width: { xs: 180, sm: 220, md: 260 },
        minWidth: 180,
        flexShrink: 0,
        borderRadius: 0,
        display: 'flex',
        flexDirection: 'column',
        bgcolor: isLight ? 'transparent' : undefined
      }}
    >
      <Box sx={{ p: 1.5, pb: 1 }}>
        <TextField
          fullWidth
          size="small"
          placeholder="搜索对话"
          value={searchKeyword}
          onChange={(e) => onSearchChange(e.target.value)}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon fontSize="small" />
              </InputAdornment>
            )
          }}
        />
      </Box>
      <List sx={{ flex: 1, overflow: 'auto', overflowX: 'hidden' }} disablePadding>
        <ListItem disablePadding>
          <ListItemButton
            onClick={onCreateSession}
            sx={{
              borderRadius: 0,
              py: 1.5,
              '&:hover': {
                bgcolor: 'action.hover'
              }
            }}
          >
            <AddIcon color="primary" sx={{ fontSize: 20 }} />
            <Typography variant="body2" sx={{ ml: 1.5, fontWeight: 500 }}>
              {t('chat.new_conversation')}
            </Typography>
          </ListItemButton>
        </ListItem>
        {visibleSessions.map((session) => (
          <SessionSidebarRow
            key={session.id}
            id={session.id}
            title={getDisplaySessionTitle(session.title)}
            messageCount={session.messages.length}
            createdAt={session.createdAt}
            archived={session.archived}
            selected={session.id === currentSessionId}
            onSelectSession={onSelectSession}
            onDeleteSession={onDeleteSession}
          />
        ))}
      </List>
    </Paper>
  )
}

const MemoizedSessionSidebar = React.memo(SessionSidebar)

MemoizedSessionSidebar.displayName = 'SessionSidebar'

export default MemoizedSessionSidebar
