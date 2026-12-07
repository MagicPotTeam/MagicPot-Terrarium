import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Box, IconButton } from '@mui/material'
import Delete from '@mui/icons-material/Delete'
import InputText from '@renderer/components/inputs/InputText'
import { QAppCfgAllComponentType, QAppCfgInputType } from '@shared/qApp/cfgTypes'
import { getQAppComponentName } from '../componentNames'

type InputLabelState = {
  label: string
  InputLabel: React.FC
}

/**
 * Label of a designer item. A new item starts with the component name in the UI language, and
 * that text is what gets saved; a stored label is kept and shown verbatim (the execute panel
 * translates known legacy labels through qapp.labels.*).
 */
export const useInputLabel = (
  defaultLabel: string | undefined,
  id: string,
  inputType: QAppCfgAllComponentType,
  onDelete: () => void
): InputLabelState => {
  const { t } = useTranslation()
  const [label, setLabel] = useState<string>(
    () => defaultLabel || getQAppComponentName(t, inputType)
  )
  return {
    label,
    InputLabel: () => {
      return (
        <Box sx={{ display: 'flex', flexDirection: 'row', gap: 1 }}>
          <InputText
            label={t('qapp.design.editor.label')}
            value={label}
            onChange={setLabel}
            placeholder={t('qapp.design.editor.label_placeholder')}
          />
          <Box sx={{ flex: 1 }} />
          <IconButton onClick={onDelete}>
            <Delete />
          </IconButton>
        </Box>
      )
    }
  }
}

export default useInputLabel
