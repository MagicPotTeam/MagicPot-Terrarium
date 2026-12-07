import { useCallback, useEffect, useState } from 'react'
import { Alert, Box, Button, Chip, CircularProgress, Typography } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { api } from '@renderer/utils/windowUtils'
import type { UserDataDirectoryState as UserDataDirectorySnapshot } from '@shared/api/svcState'
import { SettingRow, SettingValueList } from './SettingRow'

export default function DataStorageInfo() {
  const { t } = useTranslation()
  const [loading, setLoading] = useState(true)
  const [directoryState, setDirectoryState] = useState<UserDataDirectorySnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const loadState = useCallback(async () => {
    try {
      const resp = await api().svcState.getUserDataDirectoryState({})
      setDirectoryState(resp.state)
      setError(null)
    } catch (loadError) {
      console.error('[Settings] Failed to load storage root state:', loadError)
      setError(t('environment.data_directory.load_failed'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadState()
  }, [loadState])

  const confirmAndApply = useCallback(
    async (nextPath: string | null) => {
      if (!directoryState) return
      const targetPath = nextPath ?? directoryState.defaultStorageRoot
      const dialogResp = await api().svcDialog.showMessageBox({
        type: 'question',
        buttons: [
          t('environment.data_directory.dialog_confirm'),
          t('environment.data_directory.dialog_cancel')
        ],
        defaultId: 0,
        cancelId: 1,
        title: t('environment.data_directory.dialog_title'),
        message: t('environment.data_directory.dialog_message'),
        detail: nextPath
          ? t('environment.data_directory.dialog_detail_custom', { targetPath })
          : t('environment.data_directory.dialog_detail_default', { targetPath })
      })
      if (dialogResp.response !== 0) return

      setBusy(true)
      setError(null)
      try {
        const resp = await api().svcState.setUserDataDirectory({ path: nextPath })
        try {
          localStorage.removeItem('qapp.downloadDir')
        } catch {
          // The storage-root service remains authoritative when localStorage is unavailable.
        }
        if (!resp.restartRequired) {
          setBusy(false)
          await loadState()
        }
      } catch (updateError) {
        console.error('[Settings] Failed to update storage root:', updateError)
        setBusy(false)
        setError(
          updateError instanceof Error
            ? updateError.message
            : t('environment.data_directory.update_failed')
        )
      }
    },
    [directoryState, loadState, t]
  )

  const handleChooseDirectory = useCallback(async () => {
    if (!directoryState) return
    const dialogResp = await api().svcDialog.showOpenDialog({
      title: t('environment.data_directory.dialog_choose_title'),
      defaultPath: directoryState.storageRoot,
      properties: ['openDirectory', 'createDirectory', 'promptToCreate']
    })
    if (!dialogResp.canceled && dialogResp.filePaths[0]) {
      await confirmAndApply(dialogResp.filePaths[0])
    }
  }, [confirmAndApply, directoryState, t])

  if (loading) {
    return (
      <Box sx={{ py: 1.5, display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <CircularProgress size={16} />
        <Typography sx={{ fontSize: 13, color: 'text.secondary' }}>
          {t('environment.data_directory.loading')}
        </Typography>
      </Box>
    )
  }

  if (!directoryState) {
    return <Alert severity="warning">{error || t('environment.data_directory.unavailable')}</Alert>
  }

  const controlsLocked = busy || directoryState.source === 'env'
  const statusLabel =
    directoryState.source === 'env'
      ? t('environment.data_directory.status_env_override')
      : directoryState.isCustom
        ? t('environment.data_directory.status_custom')
        : t('environment.data_directory.status_default')

  const locations = [
    [t('environment.data_directory.current_directory'), directoryState.storageRoot],
    [t('environment.data_directory.data_subdirectory'), directoryState.currentPath],
    [t('environment.data_directory.projects_subdirectory'), directoryState.projectRoot],
    [t('environment.data_directory.autosave_subdirectory'), directoryState.autoSaveRoot],
    ...(directoryState.isCustom || directoryState.source === 'env'
      ? [[t('environment.data_directory.default_directory'), directoryState.defaultStorageRoot]]
      : [])
  ] as const

  const chipSx = { height: 20, fontSize: 11.5, fontWeight: 600 }

  return (
    <>
      {directoryState.source === 'env' ? (
        <Alert severity="warning">{t('environment.data_directory.env_override')}</Alert>
      ) : null}
      {directoryState.legacyLayout ? (
        <Alert severity="warning">{t('environment.data_directory.legacy_layout')}</Alert>
      ) : null}
      {error ? <Alert severity="error">{error}</Alert> : null}

      <SettingRow
        label={
          <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}>
            {t('environment.data_directory.card_title')}
            <Chip size="small" color="primary" label={statusLabel} sx={chipSx} />
            {busy ? (
              <Chip
                size="small"
                variant="outlined"
                label={t('environment.data_directory.status_applying')}
                sx={chipSx}
              />
            ) : null}
          </Box>
        }
        hint={t('environment.data_directory.restart_hint')}
        controlWidth="auto"
      >
        <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 0.5 }}>
          <Button
            size="small"
            color="inherit"
            onClick={() => void api().svcShell.openPath(directoryState.storageRoot)}
            disabled={busy}
          >
            {t('environment.data_directory.open_current')}
          </Button>
          {directoryState.isCustom ? (
            <Button
              size="small"
              color="inherit"
              onClick={() => void confirmAndApply(null)}
              disabled={controlsLocked}
            >
              {t('environment.data_directory.use_default')}
            </Button>
          ) : null}
          <Button
            size="small"
            variant="contained"
            disableElevation
            onClick={() => void handleChooseDirectory()}
            disabled={controlsLocked}
          >
            {t('environment.data_directory.choose')}
          </Button>
        </Box>
      </SettingRow>
      <SettingValueList items={locations.map(([label, value]) => ({ key: label, label, value }))} />
    </>
  )
}
