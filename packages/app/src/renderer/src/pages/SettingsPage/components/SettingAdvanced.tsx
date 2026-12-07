import React, { useState } from 'react'
import { Box, ButtonBase, Collapse } from '@mui/material'
import ChevronRightIcon from '@mui/icons-material/ChevronRight'
import { useTranslation } from 'react-i18next'
import {
  dividedSx,
  SETTING_DIVIDED_CLASS,
  SETTING_GROUP_CLASS,
  useSettingsPalette
} from './settingsStyle'

type SettingAdvancedProps = {
  children: React.ReactNode
  /** Toggle text; defaults to "Advanced". */
  label?: React.ReactNode
  defaultOpen?: boolean
  /**
   * `section` (default) sits at the bottom of a section surface and holds rows;
   * `page` sits between sections and holds whole sections.
   */
  variant?: 'section' | 'page'
}

/**
 * A collapsed "Advanced" disclosure. Its content mounts on first open and stays mounted, so
 * drafts inside it survive closing it again.
 */
const SettingAdvanced: React.FC<SettingAdvancedProps> = ({
  children,
  label,
  defaultOpen = false,
  variant = 'section'
}) => {
  const { t } = useTranslation()
  const palette = useSettingsPalette()
  const [open, setOpen] = useState(defaultOpen)
  const isPage = variant === 'page'

  const toggle = (
    <ButtonBase
      aria-expanded={open}
      onClick={() => setOpen((value) => !value)}
      sx={{
        width: isPage ? 'auto' : '100%',
        justifyContent: 'flex-start',
        gap: 0.5,
        py: isPage ? 0.75 : 1.1,
        px: isPage ? 1 : 0,
        ml: isPage ? -0.5 : 0,
        borderRadius: 1.5,
        color: 'text.secondary',
        fontSize: isPage ? 14 : 13,
        fontWeight: isPage ? 600 : 500,
        transition: 'color 0.15s ease',
        '&:hover': { color: 'text.primary' },
        '&.Mui-focusVisible': { outline: `2px solid ${palette.accent}`, outlineOffset: 1 }
      }}
    >
      <ChevronRightIcon
        aria-hidden
        sx={{
          fontSize: 18,
          transform: open ? 'rotate(90deg)' : 'none',
          transition: 'transform 0.18s ease'
        }}
      />
      {label ?? t('settings.common.advanced')}
    </ButtonBase>
  )

  if (isPage) {
    return (
      <Box sx={{ mb: open ? 1 : 3 }}>
        <Box sx={{ mb: open ? 1.5 : 0 }}>{toggle}</Box>
        <Collapse in={open} mountOnEnter timeout={200}>
          <Box>{children}</Box>
        </Collapse>
      </Box>
    )
  }

  return (
    <Box className={SETTING_DIVIDED_CLASS} sx={dividedSx(palette.line)}>
      {toggle}
      <Collapse in={open} mountOnEnter timeout={200}>
        <Box
          sx={{
            pb: 0.5,
            [`& > .${SETTING_DIVIDED_CLASS}`]: { borderTop: `1px solid ${palette.line}` },
            [`& > .${SETTING_GROUP_CLASS} + .${SETTING_DIVIDED_CLASS}`]: { borderTop: 'none' },
            '& > .MuiAlert-root': { my: 1.25 }
          }}
        >
          {children}
        </Box>
      </Collapse>
    </Box>
  )
}

export default SettingAdvanced
