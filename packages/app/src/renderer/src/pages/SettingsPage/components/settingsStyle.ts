import { useTheme } from '@mui/material/styles'

/** Width of the control column of a settings row (text, select and path fields). */
export const SETTING_CONTROL_WIDTH = 340

/** Class shared by every divided settings element: a row, a list item, an Advanced toggle. */
export const SETTING_DIVIDED_CLASS = 'mp-setting-divided'

/** Class of a group sub-heading; the row right after one has no top border. */
export const SETTING_GROUP_CLASS = 'mp-setting-group'

export type SettingsPalette = {
  isLight: boolean
  surface: string
  inputSurface: string
  line: string
  hover: string
  accent: string
}

/** The settings colours: unchanged from the original section and input surfaces. */
export const useSettingsPalette = (): SettingsPalette => {
  const theme = useTheme()
  const isLight = theme.palette.mode === 'light'
  return {
    isLight,
    surface: isLight ? '#eef0f7' : '#1d1d1d',
    inputSurface: isLight ? '#f7f8fc' : '#252525',
    line: isLight ? 'rgba(17, 24, 39, 0.08)' : 'rgba(255, 255, 255, 0.07)',
    hover: isLight ? 'rgba(17, 24, 39, 0.04)' : 'rgba(255, 255, 255, 0.04)',
    accent: '#7d72fc'
  }
}

/** A top border only when the previous sibling is another divided element. */
export const dividedSx = (line: string) => ({
  [`.${SETTING_DIVIDED_CLASS} + &`]: { borderTop: `1px solid ${line}` }
})
