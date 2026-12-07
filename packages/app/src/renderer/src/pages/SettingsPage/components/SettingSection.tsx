// AIEngineElectron/packages/app/src/renderer/src/pages/SettingsPage/components/SettingSection.tsx
import React from 'react'
import { Box, Typography } from '@mui/material'
import { useSettingsPalette } from './settingsStyle'

interface SettingSectionProps {
  title?: React.ReactNode
  action?: React.ReactNode
  /** One short line under the title. */
  hint?: React.ReactNode
  children: React.ReactNode
  /** Draw the flat section surface behind the rows (default). */
  surface?: boolean
}

/**
 * A settings section: a small title with its action on the right, then one flat surface that
 * holds the rows. Rows, list items and the Advanced toggle draw their own dividers.
 */
const SettingSection: React.FC<SettingSectionProps> = ({
  title,
  action,
  hint,
  children,
  surface = true
}) => {
  const palette = useSettingsPalette()
  const hasHeader = Boolean(title || action || hint)

  return (
    <Box component="section" sx={{ mb: 3 }}>
      {hasHeader && (
        <Box
          sx={{
            mb: 1,
            px: 0.5,
            minHeight: 30,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 2
          }}
        >
          <Box sx={{ minWidth: 0 }}>
            {title ? (
              <Typography
                component="h2"
                sx={{ fontSize: 14.5, fontWeight: 600, lineHeight: 1.4, color: 'text.primary' }}
              >
                {title}
              </Typography>
            ) : null}
            {hint ? (
              <Typography sx={{ mt: 0.25, fontSize: 12, color: 'text.secondary' }}>
                {hint}
              </Typography>
            ) : null}
          </Box>
          {action ? (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0 }}>
              {action}
            </Box>
          ) : null}
        </Box>
      )}

      {surface ? (
        <Box
          sx={{
            px: 2,
            py: 0.5,
            borderRadius: '12px',
            bgcolor: palette.surface,
            containerType: 'inline-size',
            '& > .MuiAlert-root': { my: 1.25 }
          }}
        >
          {children}
        </Box>
      ) : (
        children
      )}
    </Box>
  )
}

export default SettingSection
