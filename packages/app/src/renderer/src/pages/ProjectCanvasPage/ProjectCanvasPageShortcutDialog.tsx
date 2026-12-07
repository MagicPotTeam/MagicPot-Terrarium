import React from 'react'
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  TextField,
  Typography
} from '@mui/material'
import { useTranslation } from 'react-i18next'

type ProjectCanvasPageShortcutDialogProps = {
  open: boolean
  currentShortcut: string
  recordedShortcut: string
  onRecordedShortcutChange: (shortcut: string) => void
  onClose: () => void
  onSave: () => void
}

export default function ProjectCanvasPageShortcutDialog({
  open,
  currentShortcut,
  recordedShortcut,
  onRecordedShortcutChange,
  onClose,
  onSave
}: ProjectCanvasPageShortcutDialogProps) {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontWeight: 700, fontSize: 16 }}>
        {t('canvas.screenshot_shortcut_title')}
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ mb: 2, color: 'text.secondary' }}>
          {t('canvas.screenshot_shortcut_current')}
          <strong>{currentShortcut}</strong>
        </Typography>
        <TextField
          fullWidth
          variant="outlined"
          size="small"
          placeholder={t('canvas.screenshot_shortcut_placeholder')}
          value={recordedShortcut}
          InputProps={{ readOnly: true }}
          onKeyDown={(event) => {
            event.preventDefault()
            event.stopPropagation()
            const parts: string[] = []
            if (event.ctrlKey || event.metaKey) parts.push('Ctrl')
            if (event.altKey) parts.push('Alt')
            if (event.shiftKey) parts.push('Shift')
            const key = event.key
            if (!['Control', 'Alt', 'Shift', 'Meta'].includes(key)) {
              parts.push(key.length === 1 ? key.toUpperCase() : key)
            }
            if (parts.length > 0) {
              onRecordedShortcutChange(parts.join('+'))
            }
          }}
          sx={{ '& input': { textAlign: 'center', fontWeight: 700, fontSize: 16 } }}
        />
        <Typography variant="caption" sx={{ mt: 1, display: 'block', color: 'text.disabled' }}>
          {t('canvas.screenshot_shortcut_hint')}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('settings.common.cancel')}</Button>
        <Button variant="contained" disabled={!recordedShortcut} onClick={onSave}>
          {t('canvas.screenshot_shortcut_save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
