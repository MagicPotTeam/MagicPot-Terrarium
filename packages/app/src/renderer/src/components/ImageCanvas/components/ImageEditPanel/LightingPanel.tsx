import React from 'react'
import { Box, Button, Paper, Stack, Typography } from '@mui/material'
import LightModeIcon from '@mui/icons-material/LightMode'
import OpenInNewIcon from '@mui/icons-material/OpenInNew'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { IMAGE_PERSPECTIVE_WORKFLOW, VIDEO_PERSPECTIVE_WORKFLOW } from './imageEditWorkflowTargets'
import { useImageEditWorkflowAvailability } from './useImageEditWorkflowAvailability'

type WorkflowCardProps = {
  workflow: typeof IMAGE_PERSPECTIVE_WORKFLOW
  variant: 'outlined' | 'contained'
  onOpen: (workflowKey: string) => void
}

const WorkflowCard: React.FC<WorkflowCardProps> = ({ workflow, variant, onOpen }) => {
  const { t } = useTranslation()
  const { isChecking, isLaunchable } = useImageEditWorkflowAvailability(workflow)

  return (
    <Box
      sx={(theme) => ({
        borderRadius: 2,
        px: 1.5,
        py: 1.25,
        bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(79,95,228,0.06)',
        border: '1px dashed',
        borderColor:
          theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.12)' : 'rgba(79,95,228,0.2)'
      })}
    >
      <Stack spacing={1}>
        <Box>
          <Typography variant="caption" color="text.secondary">
            {t(workflow.entryLabelKey)}
          </Typography>
          <Typography variant="body2" sx={{ fontWeight: 700 }}>
            {workflow.key}
          </Typography>
        </Box>

        <Box>
          <Typography variant="subtitle2" sx={{ fontWeight: 800 }}>
            {t(workflow.titleKey)}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
            {t(workflow.descriptionKey)}
          </Typography>
        </Box>

        <Button
          variant={variant}
          endIcon={<OpenInNewIcon />}
          disabled={!isLaunchable}
          onClick={() => onOpen(workflow.key.trim())}
          sx={{ alignSelf: 'flex-start' }}
        >
          {t(workflow.launchLabelKey)}
        </Button>

        <Typography variant="caption" color="text.secondary">
          {isChecking
            ? t('image_edit.panel.checking')
            : isLaunchable
              ? t('image_edit.panel.available')
              : t('image_edit.panel.unavailable', { title: t(workflow.titleKey) })}
        </Typography>
      </Stack>
    </Box>
  )
}

export const LightingPanel: React.FC = () => {
  const { t } = useTranslation()
  const navigate = useNavigate()

  const openWorkflow = (workflowKey: string) => {
    const trimmedKey = workflowKey.trim()
    if (!trimmedKey) return
    navigate('/qappdesign', { state: { loadQAppKey: trimmedKey } })
  }

  return (
    <Paper
      elevation={8}
      sx={(theme) => ({
        width: 420,
        borderRadius: 3,
        p: 2.5,
        border: '1px solid',
        borderColor: theme.palette.divider,
        bgcolor: theme.palette.mode === 'dark' ? 'rgba(20,24,35,0.98)' : 'background.paper'
      })}
    >
      <Stack spacing={2}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
          <LightModeIcon color="primary" />
          <Box>
            <Typography variant="subtitle1" sx={{ fontWeight: 800, lineHeight: 1.15 }}>
              {t('image_edit.panel.lighting_title')}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
              {t('image_edit.panel.lighting_desc')}
            </Typography>
          </Box>
        </Box>

        <Stack spacing={1.25}>
          <WorkflowCard
            workflow={IMAGE_PERSPECTIVE_WORKFLOW}
            variant="outlined"
            onOpen={openWorkflow}
          />
          <WorkflowCard
            workflow={VIDEO_PERSPECTIVE_WORKFLOW}
            variant="contained"
            onOpen={openWorkflow}
          />
        </Stack>

        <Typography variant="caption" color="text.secondary">
          {t('image_edit.panel.lighting_note')}
        </Typography>
      </Stack>
    </Paper>
  )
}
