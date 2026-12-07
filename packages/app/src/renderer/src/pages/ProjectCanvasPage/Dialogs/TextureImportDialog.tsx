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

export const TextureImportDialog: React.FC<{
  open: boolean
  onClose: () => void
  onSkip: () => void
  onImport: () => void
}> = ({ open, onClose, onSkip, onImport }) => {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontWeight: 700, fontSize: 16 }}>
        {t('canvas.texture_import_title')}
      </DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ color: 'text.secondary', mt: 1 }}>
          {t('canvas.texture_import_desc')}
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button variant="contained" onClick={onImport}>
          {t('canvas.texture_import_confirm')}
        </Button>
        <Button onClick={onSkip}>{t('canvas.texture_import_skip')}</Button>
      </DialogActions>
    </Dialog>
  )
}
