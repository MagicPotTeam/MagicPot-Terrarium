import Add from '@mui/icons-material/Add'
import { Box, Button, FormControlLabel, Switch, TextField, Typography } from '@mui/material'
import { useMessage } from '@renderer/hooks/useMessage'
import { ConfirmDeleteButton } from '@renderer/pages/SettingsPage/components/SettingListItem'
import {
  dividedSx,
  SETTING_DIVIDED_CLASS,
  useSettingsPalette
} from '@renderer/pages/SettingsPage/components/settingsStyle'
import { api } from '@renderer/utils/windowUtils'
import type { ComfyBatchProfile, ComfyBatchProbeResult } from '@shared/api/svcComfyBatch'
import { useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { getComfyProfileStatusLabel } from './comfyBatchProfileDisplay'
import {
  type ComfyBatchProfileProbeState,
  useComfyBatchProfileProbe
} from './comfyBatchProfileProbe'

const profileText = {
  url: 'URL',
  concurrency: 'Concurrency',
  test: 'Test',
  add: 'Add instance',
  delete: 'Delete instance'
} as const

const newProfile = (): ComfyBatchProfile => ({
  id: globalThis.crypto?.randomUUID?.() || `comfy-${Date.now()}`,
  baseUrl: 'http://127.0.0.1:8188',
  enabled: true,
  maxConcurrency: 1
})

type ComfyBatchProfileEditorProps = {
  profiles: ComfyBatchProfile[]
  onProfilesChange: (profiles: ComfyBatchProfile[]) => void
  probeResults?: Record<string, ComfyBatchProbeResult>
  isProbingAll?: boolean
  onProbeAll?: () => void | Promise<void>
  showTestButton?: boolean
}

export function ComfyBatchProfileTestButton({
  isProbingAll,
  onTest
}: Pick<ComfyBatchProfileProbeState, 'isProbingAll'> & {
  onTest: () => void | Promise<void>
}) {
  const { t } = useTranslation()

  return (
    <Button size="small" onClick={() => void onTest()} disabled={isProbingAll}>
      {t('qapp.batch.test', profileText.test)}
    </Button>
  )
}

export default function ComfyBatchProfileEditor({
  profiles,
  onProfilesChange,
  probeResults,
  isProbingAll,
  onProbeAll,
  showTestButton
}: ComfyBatchProfileEditorProps) {
  const { t } = useTranslation()
  const { notifyError } = useMessage()
  const palette = useSettingsPalette()
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveRevisionRef = useRef(0)
  const internalProbeState = useComfyBatchProfileProbe(profiles)
  const displayedProbeResults = probeResults ?? internalProbeState.probeResults
  const displayedIsProbingAll = isProbingAll ?? internalProbeState.isProbingAll
  const probeAll = onProbeAll ?? internalProbeState.probeAllProfiles

  const autoSaveProfiles = useCallback(
    (nextProfiles: ComfyBatchProfile[]) => {
      onProfilesChange(nextProfiles)
      saveRevisionRef.current += 1
      const revision = saveRevisionRef.current
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null
        void api()
          .svcComfyBatch.replaceProfiles({ profiles: nextProfiles })
          .then(({ profiles: savedProfiles }) => {
            if (revision === saveRevisionRef.current) onProfilesChange(savedProfiles)
          })
          .catch((error) => {
            if (revision === saveRevisionRef.current) {
              notifyError(error instanceof Error ? error.message : String(error))
            }
          })
      }, 250)
    },
    [notifyError, onProfilesChange]
  )

  const updateProfile = useCallback(
    (id: string, patch: Partial<ComfyBatchProfile>) => {
      autoSaveProfiles(
        profiles.map((profile) => (profile.id === id ? { ...profile, ...patch } : profile))
      )
    },
    [autoSaveProfiles, profiles]
  )

  // A fragment, so the instance rows sit beside the other rows of a settings section.
  return (
    <>
      {showTestButton !== false ? (
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', py: 0.5 }}>
          <ComfyBatchProfileTestButton isProbingAll={displayedIsProbingAll} onTest={probeAll} />
        </Box>
      ) : null}
      {profiles.map((profile) => {
        const probe = displayedProbeResults[profile.id]
        return (
          <Box
            key={profile.id}
            className={SETTING_DIVIDED_CLASS}
            sx={{
              ...dividedSx(palette.line),
              py: 1,
              display: 'flex',
              alignItems: 'flex-start',
              gap: 1.5,
              '@container (max-width: 600px)': { flexWrap: 'wrap' }
            }}
          >
            <FormControlLabel
              sx={{ m: 0, minWidth: 92, height: 40, flexShrink: 0 }}
              control={
                <Switch
                  size="small"
                  checked={profile.enabled}
                  onChange={(_, enabled) => updateProfile(profile.id, { enabled })}
                />
              }
              label={
                <Typography
                  component="span"
                  sx={{
                    ml: 0.5,
                    fontSize: 12.5,
                    fontVariantNumeric: 'tabular-nums',
                    color: probe?.ok
                      ? 'success.main'
                      : probe?.ok === false
                        ? 'error.main'
                        : 'text.secondary'
                  }}
                >
                  {getComfyProfileStatusLabel(probe)}
                </Typography>
              }
            />
            <Box sx={{ flex: '1 1 240px', minWidth: 0 }}>
              <TextField
                size="small"
                fullWidth
                label={t('qapp.batch.url', profileText.url)}
                value={profile.baseUrl}
                onChange={(event) => updateProfile(profile.id, { baseUrl: event.target.value })}
              />
              {probe && !probe.ok && probe.error ? (
                <Typography
                  role="alert"
                  component="div"
                  sx={{
                    mt: 0.5,
                    fontSize: 12,
                    color: 'error.main',
                    overflowWrap: 'anywhere',
                    whiteSpace: 'pre-wrap'
                  }}
                >
                  {probe.error}
                </Typography>
              ) : null}
            </Box>
            <TextField
              size="small"
              type="number"
              label={t('qapp.batch.concurrency', profileText.concurrency)}
              value={profile.maxConcurrency}
              slotProps={{ htmlInput: { min: 1, max: 32 } }}
              onChange={(event) =>
                updateProfile(profile.id, {
                  maxConcurrency: Math.max(1, Number(event.target.value) || 1)
                })
              }
              sx={{ width: 96, flexShrink: 0 }}
            />
            <Box sx={{ height: 40, display: 'flex', alignItems: 'center' }}>
              <ConfirmDeleteButton
                label={t('qapp.batch.delete_instance', profileText.delete)}
                onConfirm={() => {
                  autoSaveProfiles(profiles.filter((candidate) => candidate.id !== profile.id))
                }}
              />
            </Box>
          </Box>
        )
      })}
      <Box className={SETTING_DIVIDED_CLASS} sx={{ ...dividedSx(palette.line), py: 0.75 }}>
        <Button
          size="small"
          startIcon={<Add sx={{ fontSize: 18 }} />}
          sx={{ fontWeight: 600, px: 1 }}
          onClick={() => {
            autoSaveProfiles([...profiles, newProfile()])
          }}
        >
          {t('qapp.batch.add_instance', profileText.add)}
        </Button>
      </Box>
    </>
  )
}
