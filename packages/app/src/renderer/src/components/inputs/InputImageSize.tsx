import React, { useEffect } from 'react'
import { TextField, Box } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { InputProps } from './InputProps'

type ImageSize = {
  width: number
  height: number
}

type InputImageSizeProps = InputProps<ImageSize> & {
  placeholder?: {
    width: string
    height: string
  }
}

const InputImageSize: React.FC<InputImageSizeProps> = ({
  value,
  label,
  onChange,
  placeholder,
  Icon
}) => {
  const { t } = useTranslation()
  const resolvedPlaceholder = placeholder ?? {
    width: t('input.image_size.width_placeholder'),
    height: t('input.image_size.height_placeholder')
  }
  const [internalValue, setInternalValue] = React.useState<ImageSize>(value)

  const handleBlur = () => {
    // 如果值有变化，触发 onChange
    if (internalValue.width !== value.width || internalValue.height !== value.height) {
      onChange(internalValue)
    }
  }

  const handleWidthChange = (newWidth: number) => {
    setInternalValue((prev) => ({ ...prev, width: newWidth }))
  }

  const handleHeightChange = (newHeight: number) => {
    setInternalValue((prev) => ({ ...prev, height: newHeight }))
  }

  // value 更新时触发更新 internalValue
  useEffect(() => {
    setInternalValue((prev) =>
      prev.width !== value.width || prev.height !== value.height ? value : prev
    )
  }, [value])

  return (
    <Box sx={{ display: 'flex', gap: 2 }}>
      <TextField
        type="number"
        value={internalValue.width}
        label={t('input.image_size.width_label')}
        onChange={(e) => handleWidthChange(Number(e.target.value))}
        onBlur={handleBlur}
        placeholder={resolvedPlaceholder.width}
        sx={{ flex: 1 }}
        slotProps={
          Icon && {
            input: {
              startAdornment: React.createElement(Icon, {
                sx: { mr: 1, color: 'text.secondary' }
              })
            }
          }
        }
      />
      <TextField
        type="number"
        value={internalValue.height}
        label={t('input.image_size.height_label')}
        onChange={(e) => handleHeightChange(Number(e.target.value))}
        onBlur={handleBlur}
        placeholder={resolvedPlaceholder.height}
        sx={{ flex: 1 }}
        slotProps={
          Icon && {
            input: {
              startAdornment: React.createElement(Icon, {
                sx: { mr: 1, color: 'text.secondary' }
              })
            }
          }
        }
      />
    </Box>
  )
}

export default InputImageSize
