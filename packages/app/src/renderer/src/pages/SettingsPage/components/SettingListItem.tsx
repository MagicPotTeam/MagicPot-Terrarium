import React, { useState } from 'react'
import {
  Box,
  Button,
  ButtonBase,
  Collapse,
  IconButton,
  Popover,
  Stack,
  Tooltip,
  Typography
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import AddIcon from '@mui/icons-material/Add'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import ExpandMoreIcon from '@mui/icons-material/ExpandMore'
import { useTranslation } from 'react-i18next'
import { dividedSx, SETTING_DIVIDED_CLASS, useSettingsPalette } from './settingsStyle'

export type SettingStatus = 'ok' | 'warning' | 'error' | 'idle'

const STATUS_COLOR: Record<SettingStatus, string> = {
  ok: 'success.main',
  warning: 'warning.main',
  error: 'error.main',
  idle: 'text.disabled'
}

/** A small status dot; the label shows as a tooltip. */
export const StatusDot: React.FC<{ status: SettingStatus; label?: string }> = ({
  status,
  label
}) => {
  const dot = (
    <Box
      component="span"
      aria-hidden
      sx={{
        display: 'inline-block',
        flexShrink: 0,
        width: 8,
        height: 8,
        borderRadius: '50%',
        bgcolor: STATUS_COLOR[status]
      }}
    />
  )
  return label ? (
    <Tooltip title={label} arrow>
      {dot}
    </Tooltip>
  ) : (
    dot
  )
}

type ConfirmDeleteButtonProps = {
  /** Accessible name and tooltip of the icon button. */
  label: string
  onConfirm: () => void
  /** Question shown in the confirmation; defaults to a generic one. */
  message?: string
  disabled?: boolean
}

/** A red delete icon that asks for confirmation before it calls `onConfirm`. */
export const ConfirmDeleteButton: React.FC<ConfirmDeleteButtonProps> = ({
  label,
  onConfirm,
  message,
  disabled
}) => {
  const { t } = useTranslation()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const close = () => setAnchor(null)

  return (
    <>
      <Tooltip title={label} arrow>
        <span>
          <IconButton
            size="small"
            aria-label={label}
            disabled={disabled}
            onClick={(event) => setAnchor(event.currentTarget)}
            sx={{ color: 'error.main' }}
          >
            <DeleteOutlineIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </span>
      </Tooltip>
      <Popover
        open={Boolean(anchor)}
        anchorEl={anchor}
        onClose={close}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{ paper: { sx: { borderRadius: 2, boxShadow: 4 } } }}
      >
        <Box sx={{ p: 1.5, maxWidth: 280 }}>
          <Typography sx={{ fontSize: 13 }}>
            {message ?? t('settings.common.confirm_delete')}
          </Typography>
          <Stack direction="row" spacing={1} justifyContent="flex-end" sx={{ mt: 1.25 }}>
            <Button size="small" color="inherit" onClick={close}>
              {t('settings.common.cancel')}
            </Button>
            <Button
              size="small"
              color="error"
              variant="contained"
              disableElevation
              onClick={() => {
                close()
                onConfirm()
              }}
            >
              {t('settings.common.delete')}
            </Button>
          </Stack>
        </Box>
      </Popover>
    </>
  )
}

type SettingListItemProps = {
  title: React.ReactNode
  /** A muted summary after the title, such as "type · capability". */
  meta?: React.ReactNode
  status?: SettingStatus
  statusLabel?: string
  /** A control before the summary, such as an enable switch. */
  leading?: React.ReactNode
  /** Icon buttons on the right. */
  actions?: React.ReactNode
  /** The editor: collapsible with `onToggle`, otherwise always shown under the header. */
  children?: React.ReactNode
  expanded?: boolean
  onToggle?: () => void
  /**
   * Keep the editor mounted, hidden, once it has been opened, so work started in it (such
   * as a sign-in) still finishes after the row collapses. By default a collapse removes it.
   */
  keepMounted?: boolean
}

/** One compact list row: status, name and summary, icon actions, and an expandable editor. */
export const SettingListItem: React.FC<SettingListItemProps> = ({
  title,
  meta,
  status,
  statusLabel,
  leading,
  actions,
  children,
  expanded = false,
  onToggle,
  keepMounted = false
}) => {
  const palette = useSettingsPalette()
  const editor = (
    <Box
      sx={{
        ml: 0.5,
        mb: 1.25,
        pl: 2,
        borderLeft: `2px solid ${alpha(palette.accent, 0.35)}`,
        '& > .MuiAlert-root': { my: 1 }
      }}
    >
      {children}
    </Box>
  )
  const summary = (
    <>
      {status ? <StatusDot status={status} label={statusLabel} /> : null}
      <Typography
        component="span"
        noWrap
        sx={{ minWidth: 0, flex: '1 1 auto', fontSize: 13.5, lineHeight: 1.5 }}
      >
        <Box
          component="span"
          sx={{ fontWeight: 600, color: expanded ? palette.accent : 'text.primary' }}
        >
          {title}
        </Box>
        {meta ? (
          <Box component="span" sx={{ ml: 1, color: 'text.secondary', fontSize: 12.5 }}>
            {meta}
          </Box>
        ) : null}
      </Typography>
    </>
  )

  return (
    <Box className={SETTING_DIVIDED_CLASS} sx={dividedSx(palette.line)}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minHeight: 46 }}>
        {leading}
        {onToggle ? (
          <ButtonBase
            aria-expanded={expanded}
            onClick={onToggle}
            sx={{
              flex: '1 1 auto',
              minWidth: 0,
              justifyContent: 'flex-start',
              gap: 1.25,
              py: 1,
              px: 0.75,
              mx: -0.75,
              borderRadius: 1.5,
              textAlign: 'left',
              '&:hover': { bgcolor: palette.hover },
              '&.Mui-focusVisible': { outline: `2px solid ${palette.accent}` }
            }}
          >
            {summary}
            <ExpandMoreIcon
              aria-hidden
              sx={{
                fontSize: 18,
                color: 'text.secondary',
                transform: expanded ? 'rotate(180deg)' : 'none',
                transition: 'transform 0.18s ease'
              }}
            />
          </ButtonBase>
        ) : (
          <Box
            sx={{
              flex: '1 1 auto',
              minWidth: 0,
              display: 'flex',
              alignItems: 'center',
              gap: 1.25,
              py: 1
            }}
          >
            {summary}
          </Box>
        )}
        {actions ? (
          <Box sx={{ display: 'flex', alignItems: 'center', flexShrink: 0 }}>{actions}</Box>
        ) : null}
      </Box>
      {onToggle ? (
        <Collapse
          in={expanded}
          mountOnEnter={keepMounted}
          unmountOnExit={!keepMounted}
          timeout={180}
        >
          {editor}
        </Collapse>
      ) : children ? (
        editor
      ) : null}
    </Box>
  )
}

/** A text button with a leading plus, for "Add …" actions in a section header or list end. */
export const SettingAddButton: React.FC<{
  onClick: () => void
  children: React.ReactNode
  disabled?: boolean
  icon?: React.ReactNode
}> = ({ onClick, children, disabled, icon = <AddIcon sx={{ fontSize: 18 }} /> }) => (
  <Button
    size="small"
    onClick={onClick}
    disabled={disabled}
    startIcon={icon}
    sx={{ fontWeight: 600, px: 1, minWidth: 0 }}
  >
    {children}
  </Button>
)
