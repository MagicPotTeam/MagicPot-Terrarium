import { darken, getContrastRatio, lighten, type Theme } from '@mui/material/styles'
import type { KtPanelTheme } from '@shared/api/svcKtPanel'
import { AGENT_COLUMN_MONO_FONT, getAgentColumnTokens } from '../agentColumnTokens'

/** Make palette accents readable on the actual panel surface, including the light theme. */
const readableAccent = (color: string, background: string, dark: boolean): string => {
  const adjust = dark ? lighten : darken
  for (let step = 0; step <= 10; step += 1) {
    const candidate = adjust(color, step / 10)
    if (getContrastRatio(candidate, background) >= 4.5) return candidate
  }
  return dark ? '#ffffff' : '#111111'
}

/** A selected-row surface must contrast with the panel text, not merely be visible as a tint. */
const readableSelection = (color: string, text: string, dark: boolean): string => {
  const adjust = dark ? darken : lighten
  for (let step = 0; step <= 10; step += 1) {
    const candidate = adjust(color, step / 10)
    if (getContrastRatio(candidate, text) >= 4.5) return candidate
  }
  return dark ? '#1a1a1a' : '#ffffff'
}

/**
 * Complete VS Code variable inventory for the unmodified KT VS Code extension 0.1.3.
 * Audited against dist/webview.css, dist/webview.js and src/webview (34 variables).
 * The entry beside each name is its MagicPot palette/token mapping, for both modes.
 * No VS Code colours or fonts are inherited across the cross-origin iframe boundary.
 */
export function buildKtPanelTheme(theme: Theme): KtPanelTheme {
  const dark = theme.palette.mode === 'dark'
  const { palette } = theme
  const tokens = getAgentColumnTokens(theme)
  const background = palette.background.paper
  const raised = dark ? '#292929' : '#f5f6fb'
  const input = dark ? '#252525' : '#f7f8fc'
  const accent = readableAccent(palette.primary.main, background, dark)
  const warning = readableAccent(palette.warning.main, background, dark)
  const error = readableAccent(palette.error.main, background, dark)
  const success = readableAccent(palette.success.main, background, dark)
  const selection = readableSelection(palette.primary.main, palette.text.primary, dark)
  // Use the darker primary swatch for white labels: main is too light in MagicPot's palette.
  const button = readableAccent(palette.primary.dark, palette.primary.contrastText, false)

  return {
    dark,
    variables: {
      '--vscode-badge-background': selection,
      '--vscode-badge-foreground': palette.text.primary,
      '--vscode-button-background': button,
      '--vscode-button-foreground': palette.primary.contrastText,
      '--vscode-charts-yellow': warning,
      '--vscode-contrastBorder': palette.divider,
      '--vscode-descriptionForeground': palette.text.secondary,
      '--vscode-editor-background': background,
      '--vscode-editor-font-family': AGENT_COLUMN_MONO_FONT,
      '--vscode-editorWidget-background': raised,
      '--vscode-errorForeground': error,
      '--vscode-focusBorder': palette.primary.main,
      '--vscode-font-family': String(theme.typography.fontFamily || 'sans-serif'),
      '--vscode-foreground': palette.text.primary,
      '--vscode-input-background': input,
      '--vscode-input-border': palette.divider,
      '--vscode-input-foreground': palette.text.primary,
      '--vscode-input-placeholderForeground': palette.text.secondary,
      '--vscode-inputValidation-warningBackground': dark ? '#3b3020' : '#fff1d6',
      '--vscode-list-activeSelectionBackground': selection,
      '--vscode-list-activeSelectionForeground': palette.text.primary,
      '--vscode-list-hoverBackground': tokens.hover,
      '--vscode-notifications-background': raised,
      '--vscode-notifications-border': palette.divider,
      '--vscode-notifications-foreground': palette.text.primary,
      '--vscode-notificationsErrorIcon-foreground': error,
      '--vscode-notificationsInfoIcon-foreground': accent,
      '--vscode-notificationsWarningIcon-foreground': warning,
      '--vscode-panel-border': palette.divider,
      '--vscode-sideBar-background': background,
      '--vscode-testing-iconPassed': success,
      '--vscode-textLink-foreground': accent,
      '--vscode-textPreformat-background': raised,
      '--vscode-widget-shadow': dark ? 'rgba(0, 0, 0, 0.45)' : 'rgba(0, 0, 0, 0.12)'
    }
  }
}
