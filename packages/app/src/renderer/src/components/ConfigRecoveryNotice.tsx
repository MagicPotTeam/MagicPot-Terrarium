// packages/app/src/renderer/src/components/ConfigRecoveryNotice.tsx
// One persistent warning per main-process launch when config.json could not be read at startup
// and the settings were restored from the last saved copy or reset to defaults.
import React, { useEffect } from 'react'
import { Button, IconButton } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import { useSnackbar } from 'notistack'
import { useTranslation } from 'react-i18next'
import type { ConfigRecoveryNotice as ConfigRecoveryRecord } from '@shared/api/svcState'
import { api } from '../utils/windowUtils'

const CONFIG_RECOVERY_SNACKBAR_KEY = 'config-recovery-notice'

const MESSAGE_KEYS = {
  'restored-previous': {
    backup: 'config_recovery.restored_previous',
    noBackup: 'config_recovery.restored_previous_no_backup'
  },
  'reset-to-defaults': {
    backup: 'config_recovery.reset_to_defaults',
    noBackup: 'config_recovery.reset_to_defaults_no_backup'
  }
} as const

// Module level: StrictMode's second effect run and re-renders share one consume call, and the
// notice is enqueued at most once per renderer load. Main hands the record out only once per
// launch, so a renderer reload shows nothing.
let pendingRecord: Promise<ConfigRecoveryRecord | null> | null = null
let noticeShown = false

function consumeConfigRecoveryRecordOnce(): Promise<ConfigRecoveryRecord | null> {
  pendingRecord ??= Promise.resolve()
    .then(async () => {
      const svcState = api().svcState
      // Absent only with an older preload or a partial test double: nothing to report then.
      if (typeof svcState?.consumeConfigRecoveryNotice !== 'function') return null
      return (await svcState.consumeConfigRecoveryNotice({})).notice ?? null
    })
    .catch((error: unknown) => {
      console.warn('[ConfigRecoveryNotice] Failed to read the config recovery notice:', error)
      return null
    })
  return pendingRecord
}

function ConfigRecoveryMessage({ record }: { record: ConfigRecoveryRecord }): React.JSX.Element {
  const { t } = useTranslation()
  const keys = MESSAGE_KEYS[record.kind]
  return (
    <span data-testid="config-recovery-notice">
      {t(record.backupPath ? keys.backup : keys.noBackup)}
    </span>
  )
}

function ConfigRecoveryActions({
  record,
  onDismiss
}: {
  record: ConfigRecoveryRecord
  onDismiss: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const openFolder = () => {
    void api()
      .svcShell.showItemInFolder(record.backupPath ?? record.configPath)
      .catch((error: unknown) => {
        console.warn('[ConfigRecoveryNotice] Failed to open the settings folder:', error)
      })
  }
  return (
    <>
      <Button size="small" color="inherit" onClick={openFolder}>
        {t('config_recovery.open_folder')}
      </Button>
      <IconButton
        size="small"
        color="inherit"
        aria-label={t('config_recovery.dismiss')}
        onClick={onDismiss}
      >
        <CloseIcon fontSize="small" />
      </IconButton>
    </>
  )
}

export default function ConfigRecoveryNotice(): null {
  const { enqueueSnackbar, closeSnackbar } = useSnackbar()

  useEffect(() => {
    let active = true
    void consumeConfigRecoveryRecordOnce().then((record) => {
      if (!active || !record || noticeShown) return
      noticeShown = true
      enqueueSnackbar(<ConfigRecoveryMessage record={record} />, {
        key: CONFIG_RECOVERY_SNACKBAR_KEY,
        variant: 'warning',
        // Stays until the user closes it: settings were restored or reset without their action.
        persist: true,
        preventDuplicate: true,
        action: (key) => (
          <ConfigRecoveryActions record={record} onDismiss={() => closeSnackbar(key)} />
        )
      })
    })
    return () => {
      active = false
    }
  }, [enqueueSnackbar, closeSnackbar])

  return null
}
