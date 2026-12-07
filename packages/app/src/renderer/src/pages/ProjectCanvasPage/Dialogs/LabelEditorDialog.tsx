import React from 'react'
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  TextField,
  Typography
} from '@mui/material'
import { useTranslation } from 'react-i18next'

export const LabelEditorDialog: React.FC<{
  open: boolean
  text: string
  onTextChange: (text: string) => void
  onClose: () => void
  onConfirm: () => void
}> = ({ open, text, onTextChange, onClose, onConfirm }) => {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontWeight: 700, fontSize: 16 }}>
        {t('canvas.label_editor_title')}
      </DialogTitle>
      <DialogContent>
        <TextField
          fullWidth
          variant="outlined"
          size="small"
          autoFocus
          placeholder={t('canvas.label_editor_placeholder')}
          value={text}
          onChange={(e) => onTextChange(e.target.value)}
          onKeyDown={(e) => {
            // The Enter or Escape that ends an IME composition belongs to the IME: it must not
            // confirm the label or close the dialog.
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              if (e.key === 'Escape') e.stopPropagation()
              return
            }
            if (e.key === 'Enter') {
              e.preventDefault()
              onConfirm()
            }
          }}
          sx={{ mt: 1, '& input': { fontWeight: 600 } }}
        />
        <Typography variant="caption" sx={{ mt: 1, display: 'block', color: 'text.disabled' }}>
          {t('canvas.label_editor_hint')}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('settings.common.cancel')}</Button>
        <Button variant="contained" onClick={onConfirm}>
          {t('canvas.label_editor_confirm')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
