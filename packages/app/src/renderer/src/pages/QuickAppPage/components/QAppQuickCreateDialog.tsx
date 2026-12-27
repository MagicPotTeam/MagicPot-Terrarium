import { useEffect, useState } from 'react'
import { hasMaskedKey } from '@shared/comfy/maskedKey'
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import { useTranslation } from 'react-i18next'
import type { QAppCategory } from '@shared/qApp/category'
import { api } from '@renderer/utils/windowUtils'
import { useMessage } from '@renderer/hooks/useMessage'
import { getQAppCategoryOptions } from '../QAppDesignPanel/qAppCategoryOptions'
import { clearCachedQAppState } from './QAppContext'
import {
  checkQAppQuickCreateName,
  describeQAppNameError,
  type QAppQuickCreateDraft
} from './qAppQuickCreate'

type QAppQuickCreateDialogProps = {
  draft: QAppQuickCreateDraft | null
  /** Keys of the quick apps that exist already; a new one must not overwrite them. */
  existingKeys: ReadonlySet<string>
  /** Keys of the quick app folders; an app named like one would be hidden by it. */
  existingFolderKeys?: ReadonlySet<string>
  onClose: () => void
  onSaved: (saved: { key: string; category: QAppCategory; openDesigner: boolean }) => void
}

const NO_FOLDERS: ReadonlySet<string> = new Set()

/**
 * The short way to add a quick app: name it, pick its tab, save. The inputs found in the
 * workflow are listed so the person knows what the form will offer; the designer stays one click
 * away for anything finer.
 */
export default function QAppQuickCreateDialog({
  draft,
  existingKeys,
  existingFolderKeys = NO_FOLDERS,
  onClose,
  onSaved
}: QAppQuickCreateDialogProps) {
  const { t } = useTranslation()
  const { notifyError } = useMessage()
  const [name, setName] = useState('')
  const [category, setCategory] = useState<QAppCategory>('image')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!draft) return
    setName(draft.name)
    setCategory(draft.category)
    setSaving(false)
  }, [draft])

  const trimmed = name.trim()
  const nameCheck = checkQAppQuickCreateName(name, {
    appKeys: existingKeys,
    folderKeys: existingFolderKeys
  })
  const key = nameCheck.key
  const nameError = describeQAppNameError(t, nameCheck)
  // Form fields only: sections and descriptions are layout, not inputs.
  const inputs = (draft?.cfg.inputs ?? []).flatMap((input, index) =>
    input.component.startsWith('Input') && 'label' in input && input.label
      ? [
          {
            key: 'slot' in input && typeof input.slot === 'string' ? input.slot : String(index),
            label: input.label
          }
        ]
      : []
  )

  const save = async (openDesigner: boolean) => {
    if (!draft || nameError || saving) return
    if (hasMaskedKey([draft.cfg, draft.workflow])) {
      notifyError(t('qapp.create.save_key_removed'))
      return
    }
    setSaving(true)
    try {
      await api().svcQApp.saveQAppCfg({
        key,
        cfg: draft.cfg,
        workflow: draft.workflow,
        manifest: { category }
      })
      clearCachedQAppState(key)
      onSaved({ key, category, openDesigner })
    } catch (error) {
      console.error('[QAppQuickCreateDialog] save failed', error)
      notifyError(t('qapp.create.save_failed'))
      setSaving(false)
    }
  }

  return (
    <Dialog open={!!draft} onClose={saving ? undefined : onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 600 }}>{t('qapp.create.title')}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          {draft?.needsKey && <Alert severity="info">{t('qapp.create.key_left_out')}</Alert>}
          <TextField
            label={t('qapp.create.name')}
            value={name}
            onChange={(event) => setName(event.target.value)}
            error={!!trimmed && !!nameError}
            helperText={trimmed ? nameError || ' ' : ' '}
            size="small"
            autoFocus
            fullWidth
            onKeyDown={(event) => {
              if (event.key === 'Enter') void save(false)
            }}
          />
          <TextField
            select
            label={t('qapp.create.category')}
            value={category}
            onChange={(event) => setCategory(event.target.value as QAppCategory)}
            size="small"
            fullWidth
          >
            {getQAppCategoryOptions(t).map((option) => (
              <MenuItem key={option.value} value={option.value}>
                {option.label}
              </MenuItem>
            ))}
          </TextField>
          <Box>
            <Typography variant="caption" color="text.secondary">
              {t('qapp.create.inputs')}
            </Typography>
            {inputs.length > 0 ? (
              <Box
                data-testid="qapp-create-inputs"
                sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75, mt: 0.75 }}
              >
                {inputs.map((input) => (
                  <Chip key={input.key} label={input.label} size="small" />
                ))}
              </Box>
            ) : (
              <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                {t('qapp.create.inputs_none')}
              </Typography>
            )}
            <Typography variant="caption" color="text.disabled" sx={{ display: 'block', mt: 1 }}>
              {t('qapp.create.inputs_hint')}
            </Typography>
          </Box>
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={saving} color="inherit">
          {t('qapp.create.cancel')}
        </Button>
        <Box sx={{ flex: 1 }} />
        <Button onClick={() => void save(true)} disabled={!!nameError || saving}>
          {t('qapp.create.save_and_design')}
        </Button>
        <Button
          variant="contained"
          disableElevation
          onClick={() => void save(false)}
          disabled={!!nameError || saving}
        >
          {t('qapp.create.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
