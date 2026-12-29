import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { getContrastRatio, createTheme, type Theme } from '@mui/material/styles'
import { describe, expect, it } from 'vitest'
import { theme as magicPotTheme } from '@renderer/theme'

import { AGENT_COLUMN_MONO_FONT } from '../agentColumnTokens'
import { buildKtPanelTheme } from './theme'

const EXPECTED_VSCODE_VARIABLES = [
  '--vscode-badge-background',
  '--vscode-badge-foreground',
  '--vscode-button-background',
  '--vscode-button-foreground',
  '--vscode-charts-yellow',
  '--vscode-contrastBorder',
  '--vscode-descriptionForeground',
  '--vscode-editor-background',
  '--vscode-editor-font-family',
  '--vscode-editorWidget-background',
  '--vscode-errorForeground',
  '--vscode-focusBorder',
  '--vscode-font-family',
  '--vscode-foreground',
  '--vscode-input-background',
  '--vscode-input-border',
  '--vscode-input-foreground',
  '--vscode-input-placeholderForeground',
  '--vscode-inputValidation-warningBackground',
  '--vscode-list-activeSelectionBackground',
  '--vscode-list-activeSelectionForeground',
  '--vscode-list-hoverBackground',
  '--vscode-notifications-background',
  '--vscode-notifications-border',
  '--vscode-notifications-foreground',
  '--vscode-notificationsErrorIcon-foreground',
  '--vscode-notificationsInfoIcon-foreground',
  '--vscode-notificationsWarningIcon-foreground',
  '--vscode-panel-border',
  '--vscode-sideBar-background',
  '--vscode-testing-iconPassed',
  '--vscode-textLink-foreground',
  '--vscode-textPreformat-background',
  '--vscode-widget-shadow'
] as const

const modes = ['dark', 'light'] as const
// MUI's createTheme return type omits the colour-schemes extension used by the app theme.
const appTheme = magicPotTheme as Theme & {
  colorSchemes: Record<(typeof modes)[number], { palette: Theme['palette'] }>
}
const themes = modes.map(
  (mode) =>
    [
      mode,
      createTheme({
        palette: { ...appTheme.colorSchemes[mode].palette, mode },
        typography: magicPotTheme.typography
      })
    ] as const
)

// Trial assets stay read-only and outside the worktree. An ordinary checkout can point these
// variables at an official extension build/source to run the same artifact audit.
const distRoot = process.env.KT_PANEL_EXTENSION_DIST ?? resolve('../../results/ktui/extension/dist')
const sourceRoot =
  process.env.KT_PANEL_EXTENSION_SOURCE ??
  resolve('../../magicpot/vendor/kohakuterrarium/extensions/vscode/src/webview')
const sourceFiles = (root: string): string[] =>
  readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sourceFiles(join(root, entry.name))
      : /\.(?:js|mjs|ts|css|vue)$/.test(entry.name)
        ? [join(root, entry.name)]
        : []
  )
const extractVariables = (files: string[]) =>
  [
    ...new Set(
      files.flatMap((file) => readFileSync(file, 'utf8').match(/--vscode-[A-Za-z0-9-]+/g) ?? [])
    )
  ].sort()

const expectReadable = (foreground: string, background: string) => {
  expect(getContrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5)
}

describe('buildKtPanelTheme', () => {
  it.each(themes)('maps every audited VS Code variable in the %s theme', (_mode, theme) => {
    const result = buildKtPanelTheme(theme)
    const actual = Object.keys(result.variables).sort()
    const expected = [...EXPECTED_VSCODE_VARIABLES].sort()

    expect(result.dark).toBe(theme.palette.mode === 'dark')
    expect(actual).toEqual(expected)
    expect(actual.every((name) => name.startsWith('--vscode-'))).toBe(true)
    expect(Object.values(result.variables).every((value) => value.length > 0)).toBe(true)
  })

  it.each(themes)('keeps text and controls readable in the %s theme', (_mode, theme) => {
    const { variables } = buildKtPanelTheme(theme)

    expectReadable(variables['--vscode-foreground'], variables['--vscode-editor-background'])
    expectReadable(variables['--vscode-input-foreground'], variables['--vscode-input-background'])
    expectReadable(variables['--vscode-button-foreground'], variables['--vscode-button-background'])
    expectReadable(
      variables['--vscode-list-activeSelectionForeground'],
      variables['--vscode-list-activeSelectionBackground']
    )
    for (const foreground of [
      '--vscode-descriptionForeground',
      '--vscode-textLink-foreground',
      '--vscode-charts-yellow',
      '--vscode-errorForeground',
      '--vscode-testing-iconPassed'
    ]) {
      expectReadable(variables[foreground], variables['--vscode-editor-background'])
    }
    expectReadable(
      variables['--vscode-notifications-foreground'],
      variables['--vscode-notifications-background']
    )
    expectReadable(
      variables['--vscode-input-placeholderForeground'],
      variables['--vscode-input-background']
    )
    expectReadable(variables['--vscode-badge-foreground'], variables['--vscode-badge-background'])
    expect(variables['--vscode-font-family']).toBe(theme.typography.fontFamily)
    expect(variables['--vscode-editor-font-family']).toBe(AGENT_COLUMN_MONO_FONT)
  })

  it.skipIf(!existsSync(distRoot) || !existsSync(sourceRoot))(
    'matches every variable in the actual trial dist and plugin sources without omissions',
    () => {
      const expected = [...EXPECTED_VSCODE_VARIABLES].sort()
      const distFiles = ['webview.css', 'webview.js'].map((file) => join(distRoot, file))
      const originalFiles = sourceFiles(sourceRoot)
      expect(originalFiles.length).toBeGreaterThan(0)
      expect(extractVariables(distFiles)).toEqual(expected)
      expect(extractVariables(originalFiles)).toEqual(expected)
      for (const [, theme] of themes) {
        expect(Object.keys(buildKtPanelTheme(theme).variables).sort()).toEqual(
          extractVariables([...distFiles, ...originalFiles])
        )
      }
    }
  )

  it('uses a defined fallback when a host theme omits its font family', () => {
    const theme = createTheme()
    const withoutFont = {
      ...theme,
      typography: { ...theme.typography, fontFamily: undefined }
    } as Theme
    expect(buildKtPanelTheme(withoutFont).variables['--vscode-font-family']).toBe('sans-serif')
  })

  it('does not share the light and dark surfaces or mode marker', () => {
    const dark = buildKtPanelTheme(createTheme({ palette: { mode: 'dark' } }))
    const light = buildKtPanelTheme(createTheme({ palette: { mode: 'light' } }))

    expect(dark.dark).toBe(true)
    expect(light.dark).toBe(false)
    expect(dark.variables['--vscode-editor-background']).not.toBe(
      light.variables['--vscode-editor-background']
    )
    expect(dark.variables['--vscode-inputValidation-warningBackground']).not.toBe(
      light.variables['--vscode-inputValidation-warningBackground']
    )
    expect(dark.variables['--vscode-widget-shadow']).not.toBe(
      light.variables['--vscode-widget-shadow']
    )
  })
})
