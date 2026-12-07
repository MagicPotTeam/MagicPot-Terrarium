import React, { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { Box, Button, IconButton, Typography, TextField, Select, MenuItem } from '@mui/material'
import Add from '@mui/icons-material/Add'
import Delete from '@mui/icons-material/Delete'
import DsnComponentLayout from './components/DsnComponentLayout'
import InputSwitch from '@renderer/components/inputs/InputSwitch'
import { Alert } from '@mui/material'
import { QAppRequiredModel } from '@shared/qApp/cfgTypes'

type DsnRequiredModelsProps = {
  enabled: boolean
  setEnabled: (enabled: boolean) => void
  value: QAppRequiredModel[]
  setValue: (value: QAppRequiredModel[]) => void
}

const emptyModel: QAppRequiredModel = { name: '', size: '', dir: '', url: '' }
type RequiredModelBaseDir = NonNullable<QAppRequiredModel['baseDir']>
type RequiredModelTextField = 'name' | 'size' | 'dir' | 'url'

const ModelItem: React.FC<{
  index: number
  model: QAppRequiredModel
  onRemove: (index: number) => void
  onUpdate: (index: number, model: QAppRequiredModel) => void
}> = ({ index, model, onRemove, onUpdate }) => {
  const { t } = useTranslation()
  const handleChange = (field: RequiredModelTextField, value: string) => {
    onUpdate(index, { ...model, [field]: value })
  }

  const handleBaseDirChange = (baseDir: RequiredModelBaseDir) => {
    onUpdate(index, { ...model, baseDir: baseDir === 'comfyui' ? undefined : baseDir })
  }

  return (
    <Box
      sx={(t) => ({
        p: 1.5,
        borderRadius: 1,
        bgcolor: t.palette.mode === 'dark' ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.02)',
        border: `1px solid ${t.palette.divider}`,
        display: 'flex',
        flexDirection: 'column',
        gap: 1
      })}
    >
      <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
        <TextField
          size="small"
          label={t('qapp.design.editor.model_file_name')}
          value={model.name}
          onChange={(e) => handleChange('name', e.target.value)}
          sx={{ flex: 3 }}
          placeholder="model.safetensors"
        />
        <TextField
          size="small"
          label={t('qapp.design.editor.model_size')}
          value={model.size}
          onChange={(e) => handleChange('size', e.target.value)}
          sx={{ flex: 1 }}
          placeholder="11 GB"
        />
        <IconButton onClick={() => onRemove(index)} size="small">
          <Delete />
        </IconButton>
      </Box>
      <Box sx={{ display: 'flex', gap: 1 }}>
        <Select
          size="small"
          value={model.baseDir ?? 'comfyui'}
          onChange={(e) => handleBaseDirChange(e.target.value as RequiredModelBaseDir)}
          sx={{ minWidth: 132 }}
        >
          <MenuItem value="comfyui">ComfyUI</MenuItem>
          <MenuItem value="portableHome">Portable home</MenuItem>
        </Select>
        <TextField
          size="small"
          label={t('qapp.design.editor.model_dir')}
          value={model.dir}
          onChange={(e) => handleChange('dir', e.target.value)}
          sx={{ flex: 1 }}
          placeholder="models/unet"
        />
        <TextField
          size="small"
          label={t('qapp.design.editor.model_url')}
          value={model.url}
          onChange={(e) => handleChange('url', e.target.value)}
          sx={{ flex: 2 }}
          placeholder="https://huggingface.co/..."
        />
      </Box>
    </Box>
  )
}

const DsnRequiredModels: React.FC<DsnRequiredModelsProps> = ({
  value,
  setValue,
  enabled,
  setEnabled
}) => {
  const { t } = useTranslation()
  const addModel = useCallback(() => {
    setValue([...value, { ...emptyModel }])
  }, [value, setValue])

  const removeModel = useCallback(
    (index: number) => {
      setValue(value.filter((_, i) => i !== index))
    },
    [value, setValue]
  )

  const updateModel = useCallback(
    (index: number, model: QAppRequiredModel) => {
      setValue(value.map((v, i) => (i === index ? model : v)))
    },
    [value, setValue]
  )

  return (
    <>
      <InputSwitch
        label={t('qapp.design.editor.required_models_enabled')}
        value={enabled}
        onChange={(value) => setEnabled(value)}
      />
      {enabled && (
        <DsnComponentLayout>
          <Alert severity="info">{t('qapp.design.editor.required_models_info')}</Alert>
          <Typography variant="caption" color="text.secondary">
            {t('qapp.design.required_models')}
          </Typography>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {value.map((model, index) => (
              <ModelItem
                key={index}
                index={index}
                model={model}
                onRemove={removeModel}
                onUpdate={updateModel}
              />
            ))}
            <Button variant="text" color="inherit" onClick={addModel}>
              <Add />
              {t('qapp.design.editor.add_model')}
            </Button>
          </Box>
        </DsnComponentLayout>
      )}
    </>
  )
}

export default DsnRequiredModels
