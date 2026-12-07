import React, { useEffect, useId, useState } from 'react'
import {
  Box,
  IconButton,
  InputAdornment,
  MenuItem,
  Select,
  Switch,
  TextField,
  Typography
} from '@mui/material'
import FolderOutlined from '@mui/icons-material/FolderOutlined'
import { useTranslation } from 'react-i18next'
import BaseInputTextField from '@renderer/components/inputs/BaseInputTextField'
import { api } from '@renderer/utils/windowUtils'
import {
  dividedSx,
  SETTING_CONTROL_WIDTH,
  SETTING_DIVIDED_CLASS,
  SETTING_GROUP_CLASS,
  useSettingsPalette
} from './settingsStyle'

const NARROW_CONTAINER = '@container (max-width: 600px)'

type SettingRowProps = {
  label: React.ReactNode
  /** At most one short line under the label. */
  hint?: React.ReactNode
  /** Id of the input the label names (text, path, number and switch controls). */
  htmlFor?: string
  /** Id of the label element, for controls named through aria-labelledby (selects). */
  labelId?: string
  /** The control on the right. */
  children?: React.ReactNode
  /** A small extra control after the main one, such as a text button. */
  action?: React.ReactNode
  /** Width of the control column; `auto` for switches, buttons and plain values. */
  controlWidth?: number | 'auto'
  /** Put the control under the label at full width (text areas). */
  stacked?: boolean
}

/** Label and hint on the left, the control at a fixed width on the right. */
export const SettingRow: React.FC<SettingRowProps> = ({
  label,
  hint,
  htmlFor,
  labelId,
  children,
  action,
  controlWidth = SETTING_CONTROL_WIDTH,
  stacked = false
}) => {
  const palette = useSettingsPalette()
  const hasControl = children !== undefined && children !== null && children !== false

  return (
    <Box
      className={SETTING_DIVIDED_CLASS}
      sx={{
        ...dividedSx(palette.line),
        py: 1.25,
        display: 'flex',
        flexDirection: stacked ? 'column' : 'row',
        alignItems: stacked ? 'stretch' : 'center',
        gap: stacked ? 1 : 2,
        [NARROW_CONTAINER]: { flexDirection: 'column', alignItems: 'stretch', gap: 1 }
      }}
    >
      <Box sx={{ flex: '1 1 auto', minWidth: 0 }}>
        <Typography
          component={htmlFor ? 'label' : 'div'}
          id={labelId}
          htmlFor={htmlFor}
          sx={{
            display: 'block',
            fontSize: 13.5,
            fontWeight: 500,
            lineHeight: 1.45,
            color: 'text.primary',
            overflowWrap: 'anywhere'
          }}
        >
          {label}
        </Typography>
        {hint ? (
          <Typography
            component="div"
            sx={{
              mt: 0.25,
              fontSize: 12,
              lineHeight: 1.5,
              color: 'text.secondary',
              overflowWrap: 'anywhere'
            }}
          >
            {hint}
          </Typography>
        ) : null}
      </Box>
      {hasControl || action ? (
        <Box
          sx={{
            flex: '0 0 auto',
            maxWidth: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 1,
            [NARROW_CONTAINER]: { justifyContent: 'flex-start' }
          }}
        >
          {hasControl ? (
            <Box
              sx={{
                width: stacked ? '100%' : controlWidth,
                maxWidth: '100%',
                display: 'flex',
                justifyContent: 'flex-end',
                flex: stacked ? '1 1 auto' : undefined,
                [NARROW_CONTAINER]:
                  controlWidth === 'auto' ? {} : { width: '100%', flex: '1 1 auto' }
              }}
            >
              {children}
            </Box>
          ) : null}
          {action}
        </Box>
      ) : null}
    </Box>
  )
}

type SettingTextRowProps = {
  label: string
  hint?: React.ReactNode
  value: string
  onChange: (value: string) => void
  placeholder?: string
  /** `blur` (default) saves when the field loses focus; `change` saves on every edit. */
  updateMode?: 'blur' | 'change'
  errorText?: string
  /** A multi-line text area under the label. */
  multiline?: boolean
  rows?: number
  action?: React.ReactNode
  controlWidth?: number
  maxLength?: number
}

export const SettingTextRow: React.FC<SettingTextRowProps> = ({
  label,
  hint,
  value,
  onChange,
  placeholder,
  updateMode,
  errorText,
  multiline = false,
  rows = 4,
  action,
  controlWidth,
  maxLength
}) => {
  const id = useId()
  return (
    <SettingRow
      label={label}
      hint={hint}
      htmlFor={id}
      action={action}
      stacked={multiline}
      controlWidth={controlWidth}
    >
      <BaseInputTextField
        id={id}
        size="small"
        fullWidth
        multiline={multiline}
        minRows={multiline ? rows : undefined}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        updateMode={updateMode}
        errorText={errorText}
        maxLength={maxLength}
      />
    </SettingRow>
  )
}

type DialogProperty = 'openFile' | 'openDirectory' | 'noResolveAliases' | 'showHiddenFiles'

const PATH_TYPE_PROPERTIES: Record<'file' | 'directory' | 'both', DialogProperty[]> = {
  file: ['openFile'],
  directory: ['openDirectory'],
  both: ['openFile', 'openDirectory']
}

type SettingPathRowProps = {
  label: string
  hint?: React.ReactNode
  value: string
  onChange: (value: string) => void
  pathType: 'file' | 'directory' | 'both'
  placeholder?: string
  /** A relative value is resolved against this folder when the picker opens. */
  relativeTo?: string
  /** The folder the picker opens in when the value is empty. */
  defaultTo?: string
  errorText?: string
  action?: React.ReactNode
  /** `blur` (default) saves when the field loses focus; `change` saves on every edit. */
  updateMode?: 'blur' | 'change'
}

/** A path field with a folder button that opens the system picker. */
export const SettingPathRow: React.FC<SettingPathRowProps> = ({
  label,
  hint,
  value,
  onChange,
  pathType,
  placeholder,
  relativeTo,
  defaultTo,
  errorText,
  action,
  updateMode
}) => {
  const { t } = useTranslation()
  const id = useId()
  const [picking, setPicking] = useState(false)

  const pickPath = async () => {
    let defaultPath = value
    if (window.path.isAbsolute(value)) {
      defaultPath = value
    } else if (relativeTo) {
      defaultPath = window.path.join(relativeTo, value)
    } else if (defaultTo) {
      defaultPath = defaultTo
    }
    try {
      setPicking(true)
      const result = await api().svcDialog.showOpenDialog({
        title: label,
        properties: [...PATH_TYPE_PROPERTIES[pathType], 'noResolveAliases', 'showHiddenFiles'],
        defaultPath: defaultPath || ''
      })
      if (!result.canceled && result.filePaths?.length > 0) {
        onChange(result.filePaths[0])
      }
    } finally {
      setPicking(false)
    }
  }

  return (
    <SettingRow label={label} hint={hint} htmlFor={id} action={action}>
      <BaseInputTextField
        id={id}
        size="small"
        fullWidth
        disabled={picking}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        errorText={errorText}
        updateMode={updateMode}
        slotProps={{
          input: {
            endAdornment: (
              <InputAdornment position="end">
                <IconButton
                  size="small"
                  edge="end"
                  aria-label={t('settings.common.choose_path')}
                  onClick={() => void pickPath()}
                >
                  <FolderOutlined sx={{ fontSize: 18 }} />
                </IconButton>
              </InputAdornment>
            )
          }
        }}
      />
    </SettingRow>
  )
}

type SettingSelectRowProps = {
  label: string
  hint?: React.ReactNode
  value: string
  items: { label: string; value: string }[]
  onChange: (value: string) => void
  disabled?: boolean
  action?: React.ReactNode
}

export const SettingSelectRow: React.FC<SettingSelectRowProps> = ({
  label,
  hint,
  value,
  items,
  onChange,
  disabled,
  action
}) => {
  const labelId = useId()
  return (
    <SettingRow label={label} hint={hint} labelId={labelId} action={action}>
      <Select
        size="small"
        fullWidth
        labelId={labelId}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(String(event.target.value))}
      >
        {items.map((item) => (
          <MenuItem key={item.value} value={item.value} sx={{ fontSize: 13.5 }}>
            {item.label}
          </MenuItem>
        ))}
      </Select>
    </SettingRow>
  )
}

type SettingSwitchRowProps = {
  label: string
  hint?: React.ReactNode
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}

export const SettingSwitchRow: React.FC<SettingSwitchRowProps> = ({
  label,
  hint,
  checked,
  onChange,
  disabled
}) => {
  const id = useId()
  return (
    <SettingRow label={label} hint={hint} htmlFor={id} controlWidth="auto">
      <Switch
        checked={checked}
        disabled={disabled}
        onChange={(_, value) => onChange(value)}
        slotProps={{ input: { id } }}
      />
    </SettingRow>
  )
}

type SettingNumberFieldProps = {
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  id?: string
  ariaLabel?: string
}

/** A small number field that clamps and saves when it loses focus. */
export const SettingNumberField: React.FC<SettingNumberFieldProps> = ({
  value,
  onChange,
  min,
  max,
  step,
  id,
  ariaLabel
}) => {
  const [draft, setDraft] = useState(String(value))

  useEffect(() => {
    setDraft(String(value))
  }, [value])

  const commit = () => {
    let next = Number(draft)
    if (!Number.isFinite(next) || draft.trim() === '') next = min ?? 0
    if (min !== undefined && next < min) next = min
    if (max !== undefined && next > max) next = max
    setDraft(String(next))
    if (next !== value) onChange(next)
  }

  return (
    <TextField
      id={id}
      size="small"
      type="number"
      fullWidth
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      slotProps={{ htmlInput: { min, max, step, 'aria-label': ariaLabel } }}
    />
  )
}

type SettingNumberRowProps = Omit<SettingNumberFieldProps, 'id' | 'ariaLabel'> & {
  label: string
  hint?: React.ReactNode
}

export const SettingNumberRow: React.FC<SettingNumberRowProps> = ({ label, hint, ...field }) => {
  const id = useId()
  return (
    <SettingRow label={label} hint={hint} htmlFor={id} controlWidth={140}>
      <SettingNumberField id={id} {...field} />
    </SettingRow>
  )
}

/** A muted sub-heading that groups the rows after it, with an optional explanation. */
export const SettingGroupLabel: React.FC<{ children: React.ReactNode; hint?: React.ReactNode }> = ({
  children,
  hint
}) => {
  const palette = useSettingsPalette()
  return (
    <Box
      className={SETTING_GROUP_CLASS}
      sx={{ ...dividedSx(palette.line), pt: 1.5, pb: hint ? 0.5 : 0.25 }}
    >
      <Typography
        component="div"
        sx={{ fontSize: 12, fontWeight: 600, lineHeight: 1.5, color: 'text.secondary' }}
      >
        {children}
      </Typography>
      {hint ? (
        <Typography
          component="div"
          sx={{
            mt: 0.25,
            fontSize: 12,
            lineHeight: 1.5,
            color: 'text.secondary',
            overflowWrap: 'anywhere'
          }}
        >
          {hint}
        </Typography>
      ) : null}
    </Box>
  )
}

type SettingValueItem = { key?: string; label: React.ReactNode; value: React.ReactNode }

/** Read-only label and value pairs, such as detected versions or resolved paths. */
export const SettingValueList: React.FC<{ items: SettingValueItem[] }> = ({ items }) => {
  const palette = useSettingsPalette()
  return (
    <Box
      className={SETTING_DIVIDED_CLASS}
      sx={{
        ...dividedSx(palette.line),
        py: 1.25,
        display: 'grid',
        gridTemplateColumns: 'minmax(96px, max-content) minmax(0, 1fr)',
        columnGap: 2.5,
        rowGap: 0.75,
        alignItems: 'baseline'
      }}
    >
      {items.map((item, index) => (
        <React.Fragment key={item.key ?? index}>
          <Typography component="div" sx={{ fontSize: 12.5, color: 'text.secondary' }}>
            {item.label}
          </Typography>
          <Typography
            component="div"
            sx={{ fontSize: 12.5, color: 'text.primary', overflowWrap: 'anywhere' }}
          >
            {item.value}
          </Typography>
        </React.Fragment>
      ))}
    </Box>
  )
}

type SettingActionBarProps = {
  /** A short result line on the left, such as "Saved" or a failure. */
  message?: React.ReactNode
  tone?: 'info' | 'error'
  /** Buttons on the right. */
  children: React.ReactNode
}

/** A divided footer with an inline status line and text buttons, for explicit Save flows. */
export const SettingActionBar: React.FC<SettingActionBarProps> = ({
  message,
  tone = 'info',
  children
}) => {
  const palette = useSettingsPalette()
  return (
    <Box
      className={SETTING_DIVIDED_CLASS}
      sx={{
        ...dividedSx(palette.line),
        py: 0.75,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'flex-end',
        flexWrap: 'wrap',
        gap: 1
      }}
    >
      {message ? (
        <Typography
          component="div"
          role={tone === 'error' ? 'alert' : 'status'}
          sx={{
            flex: '1 1 200px',
            minWidth: 0,
            fontSize: 12,
            lineHeight: 1.5,
            color: tone === 'error' ? 'error.main' : 'text.secondary'
          }}
        >
          {message}
        </Typography>
      ) : null}
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0 }}>{children}</Box>
    </Box>
  )
}
