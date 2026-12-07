import { useEffect, useState } from 'react'
import { Button, Dialog, DialogActions, DialogContent, DialogTitle, TextField } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useMessage } from '@renderer/hooks/useMessage'
import { checkQAppQuickCreateName, describeQAppNameError } from './qAppQuickCreate'

type QAppRenameDialogProps = {
  /** The quick app being renamed; null closes the dialog. */
  qAppKey: string | null
  /** Keys of the quick apps that exist; the new name must not take one of theirs. */
  existingKeys: ReadonlySet<string>
  /** Keys of the quick app folders; an app named like one would be hidden by it. */
  existingFolderKeys: ReadonlySet<string>
  onClose: () => void
  /** Renames the app; rejects when that fails, which keeps the dialog open. */
  onRename: (qAppKey: string, name: string) => Promise<void>
}

const splitKey = (key: string) => {
  const slash = key.lastIndexOf('/')
  return slash < 0
    ? { parent: '', name: key }
    : { parent: key.slice(0, slash), name: key.slice(slash + 1) }
}

/**
 * Renames a quick app in place: it keeps its folder, so the name is one path segment. The
 * window.prompt the menu used before does nothing in Electron.
 */
export default function QAppRenameDialog({
  qAppKey,
  existingKeys,
  existingFolderKeys,
  onClose,
  onRename
}: QAppRenameDialogProps) {
  const { t } = useTranslation()
  const { notifyError } = useMessage()
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const { parent, name: currentName } = splitKey(qAppKey ?? '')

  useEffect(() => {
    if (qAppKey === null) return
    setName(splitKey(qAppKey).name)
    setSaving(false)
  }, [qAppKey])

  const trimmed = name.trim()
  const unchanged = trimmed === currentName
  const nameError = (() => {
    // Not while saving or closing: the list then already has the new name, which would read
    // as taken.
    if (saving || qAppKey === null) return ''
    if (!trimmed) return t('qapp.create.name_required')
    if (/[\\/]/.test(trimmed)) return t('qapp.menu.rename_no_slash')
    if (unchanged) return ''
    const otherKeys = Array.from(existingKeys).filter((key) => key !== qAppKey)
    return describeQAppNameError(
      t,
      checkQAppQuickCreateName(parent ? `${parent}/${trimmed}` : trimmed, {
        appKeys: otherKeys,
        folderKeys: existingFolderKeys
      })
    )
  })()

  const submit = async () => {
    if (!qAppKey || nameError || saving) return
    if (unchanged) {
      onClose()
      return
    }
    setSaving(true)
    try {
      await onRename(qAppKey, trimmed)
      onClose()
    } catch {
      notifyError(t('qapp.menu.rename_failed'))
      setSaving(false)
    }
  }

  return (
    <Dialog open={qAppKey !== null} onClose={saving ? undefined : onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 600 }}>
        {t('qapp.menu.rename_title')}
      </DialogTitle>
      <DialogContent>
        <TextField
          label={t('qapp.create.name')}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void submit()
            }
          }}
          error={!!nameError}
          helperText={nameError || ' '}
          size="small"
          autoFocus
          fullWidth
          disabled={saving}
          sx={{ mt: 1 }}
          onFocus={(event) => event.target.select()}
        />
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={saving} color="inherit">
          {t('qapp.create.cancel')}
        </Button>
        <Button
          variant="contained"
          disableElevation
          onClick={() => void submit()}
          disabled={!!nameError || saving}
        >
          {t('qapp.menu.rename_confirm')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
