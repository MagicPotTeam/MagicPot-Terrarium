import React from 'react'
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  Typography
} from '@mui/material'
import { useTranslation } from 'react-i18next'

// Clear is an ordinary undoable edit: the text says how to bring the board back.
export const ClearConfirmDialog: React.FC<{
  open: boolean
  onClose: () => void
  onConfirm: () => void
}> = ({ open, onClose, onConfirm }) => {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontWeight: 700, fontSize: 16 }}>
        {t('canvas.confirm_clear_title')}
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ color: 'text.secondary', mt: 1 }}>
          {t('canvas.confirm_clear_desc')}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('settings.common.cancel')}</Button>
        <Button variant="contained" color="error" onClick={onConfirm}>
          {t('canvas.clear')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
