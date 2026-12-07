import React from 'react'
import { Box, Button, Paper, Stack, Typography } from '@mui/material'
import OpenInNewIcon from '@mui/icons-material/OpenInNew'
import ThreeSixtyIcon from '@mui/icons-material/ThreeSixty'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { IMAGE_PERSPECTIVE_WORKFLOW } from './imageEditWorkflowTargets'
import { useImageEditWorkflowAvailability } from './useImageEditWorkflowAvailability'

export const MultiAnglePanel: React.FC = () => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { isChecking, isLaunchable } = useImageEditWorkflowAvailability(IMAGE_PERSPECTIVE_WORKFLOW)

  const openMultiAngleQApp = () => {
    const trimmedKey = IMAGE_PERSPECTIVE_WORKFLOW.key.trim()
    if (!trimmedKey) return
    navigate('/qappdesign', { state: { loadQAppKey: trimmedKey } })
  }

  return (
    <Paper
      elevation={8}
      sx={(theme) => ({
        width: 380,
        borderRadius: 3,
        p: 2.5,
        border: '1px solid',
        borderColor: theme.palette.divider,
        bgcolor: theme.palette.mode === 'dark' ? 'rgba(20,24,35,0.98)' : 'background.paper'
      })}
    >
      <Stack spacing={2}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
          <ThreeSixtyIcon color="primary" />
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 800, lineHeight: 1.15 }}>
              {t(IMAGE_PERSPECTIVE_WORKFLOW.titleKey)}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
              {t('image_edit.panel.multi_angle_panel_desc')}
            </Typography>
          </Box>
        </Box>

        <Box
          sx={(theme) => ({
            borderRadius: 2,
            px: 1.5,
            py: 1.25,
            bgcolor:
              theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(79,95,228,0.06)',
            border: '1px dashed',
            borderColor:
              theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(79,95,228,0.2)'
          })}
        >
          <Typography variant="caption" color="text.secondary">
            {t(IMAGE_PERSPECTIVE_WORKFLOW.entryLabelKey)}
          </Typography>
          <Typography variant="body2" sx={{ fontWeight: 700 }}>
            {IMAGE_PERSPECTIVE_WORKFLOW.key}
          </Typography>
        </Box>

        <Stack direction="row" spacing={1} justifyContent="flex-end" useFlexGap flexWrap="wrap">
          <Button variant="outlined" disabled={!isLaunchable} onClick={openMultiAngleQApp}>
            {t('image_edit.panel.open_in_designer')}
          </Button>
          <Button
            variant="contained"
            endIcon={<OpenInNewIcon />}
            disabled={!isLaunchable}
            onClick={openMultiAngleQApp}
          >
            {t(IMAGE_PERSPECTIVE_WORKFLOW.launchLabelKey)}
          </Button>
        </Stack>

        <Typography variant="caption" color="text.secondary">
          {isChecking
            ? t('image_edit.panel.checking')
            : isLaunchable
              ? t('image_edit.panel.available')
              : t('image_edit.panel.unavailable', {
                  title: t(IMAGE_PERSPECTIVE_WORKFLOW.titleKey)
                })}
        </Typography>
      </Stack>
    </Paper>
  )
}
