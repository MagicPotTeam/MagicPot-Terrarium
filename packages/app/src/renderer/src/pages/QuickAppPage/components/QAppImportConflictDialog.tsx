import { useEffect, useState } from 'react'
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  TextField
} from '@mui/material'
import { useTranslation } from 'react-i18next'
import { checkQAppQuickCreateName, describeQAppNameError } from './qAppQuickCreate'

export type QAppImportConflict = {
  /** The name the package comes under, as it is taken already. */
  name: string
  /** The quick app that importing under this name would replace; a folder cannot be replaced. */
  replaces?: string
}

/** What to do with the package; `null` leaves everything as it is. */
export type QAppImportChoice = { key: string } | null

type QAppImportConflictDialogProps = {
  conflict: QAppImportConflict | null
  existingKeys: ReadonlySet<string>
  existingFolderKeys: ReadonlySet<string>
  onChoose: (choice: QAppImportChoice) => void
}

/** The first of `name (2)`, `name (3)`… that nothing has yet. */
const freeName = (
  name: string,
  existing: { appKeys: ReadonlySet<string>; folderKeys: ReadonlySet<string> }
): string => {
  for (let number = 2; number < 100; number += 1) {
    const candidate = `${name} (${number})`
    if (!checkQAppQuickCreateName(candidate, existing).error) return candidate
  }
  return name
}

/**
 * A package under a name that is taken is not written over what is there without asking: it may
 * come from someone else and send the user's key to an address of theirs.
 */
export default function QAppImportConflictDialog({
  conflict,
  existingKeys,
  existingFolderKeys,
  onChoose
}: QAppImportConflictDialogProps) {
  const { t } = useTranslation()
  const [name, setName] = useState('')

  useEffect(() => {
    if (!conflict) return
    setName(freeName(conflict.name, { appKeys: existingKeys, folderKeys: existingFolderKeys }))
    // Suggested once for each package, not again when the list behind the dialog is refreshed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflict])

  const check = checkQAppQuickCreateName(name, {
    appKeys: existingKeys,
    folderKeys: existingFolderKeys
  })
  const error = describeQAppNameError(t, check)
  const rename = () => {
    if (!error) onChoose({ key: check.key })
  }

  return (
    <Dialog open={!!conflict} onClose={() => onChoose(null)} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 600 }}>
        {t('qapp.menu.import_taken_title')}
      </DialogTitle>
      <DialogContent>
        <DialogContentText sx={{ mb: 2 }}>
          {t('qapp.menu.import_taken', { name: conflict?.name })}
        </DialogContentText>
        <TextField
          label={t('qapp.create.name')}
          value={name}
          onChange={(event) => setName(event.target.value)}
          error={!!error}
          helperText={error || ' '}
          size="small"
          autoFocus
          fullWidth
          onKeyDown={(event) => {
            if (event.key === 'Enter') rename()
          }}
        />
        {conflict?.replaces && (
          <DialogContentText variant="body2">
            {t('qapp.menu.import_overwrite_warning')}
          </DialogContentText>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={() => onChoose(null)}>{t('qapp.create.cancel')}</Button>
        {conflict?.replaces && (
          <Button color="warning" onClick={() => onChoose({ key: conflict.replaces! })}>
            {t('qapp.menu.import_overwrite')}
          </Button>
        )}
        <Button variant="contained" onClick={rename} disabled={!!error}>
          {t('qapp.menu.import_renamed')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
