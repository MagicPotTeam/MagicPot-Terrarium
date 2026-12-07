import React, { Suspense, useCallback, useId, useMemo, useRef, useState } from 'react'
import { Box, CircularProgress, IconButton, Tooltip, Typography } from '@mui/material'
import BuildIcon from '@mui/icons-material/Build'
import CloseIcon from '@mui/icons-material/Close'
import KohakuTerrariumIcon from '@renderer/components/KohakuTerrariumIcon'
import ExtensionIcon from '@mui/icons-material/Extension'
import HubIcon from '@mui/icons-material/Hub'
import InfoIcon from '@mui/icons-material/Info'
import SettingsIcon from '@mui/icons-material/Settings'
import UpdateIcon from '@mui/icons-material/SystemUpdateAlt'
import { useTheme } from '@mui/material/styles'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Config, DEFAULT_CONFIG } from '@shared/config/config'
import { PACKAGE_VERSION } from '@shared/config/viteEnv'
import type { DeepPartial } from '@shared/utils/utilTypes'
import { lazyWithRetry } from '@renderer/utils/lazyWithRetry'
import { useConfig } from '@renderer/hooks/useConfig'
import PanelAbout from './PanelAbout'
import PanelEnvironment from './PanelEnvironment'
import PanelGeneral from './PanelGeneral'
import PanelLLM from './PanelLLM'
import PanelMcp from './PanelMcp'
import PanelUpdates from './PanelUpdates'
import type { PanelProps, SettingsTab } from './PanelProps'

const PanelPlugin = lazyWithRetry(() => import('./PanelPlugin'))

const SETTINGS_TABS: readonly SettingsTab[] = [
  'general',
  'environment',
  'plugin',
  'llm',
  'mcp',
  'updates',
  'about'
]

const getInitialSettingsTab = (location: ReturnType<typeof useLocation>): SettingsTab => {
  const stateTab = (location.state as { tab?: unknown } | null | undefined)?.tab
  if (typeof stateTab === 'string' && SETTINGS_TABS.includes(stateTab as SettingsTab)) {
    return stateTab as SettingsTab
  }

  const queryTab = new URLSearchParams(location.search).get('tab')
  if (queryTab && SETTINGS_TABS.includes(queryTab as SettingsTab)) {
    return queryTab as SettingsTab
  }

  return 'general'
}

/** The tab that an arrow (wrapping), Home or End key moves focus to; other keys give undefined. */
const getFocusTargetIndex = (key: string, index: number, count: number): number | undefined => {
  switch (key) {
    case 'ArrowRight':
      return (index + 1) % count
    case 'ArrowLeft':
      return (index - 1 + count) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return undefined
  }
}

interface SettingsPageProps {
  onClose?: () => void
}

const SettingsPage: React.FC<SettingsPageProps> = ({ onClose }) => {
  const theme = useTheme()
  const isLight = theme.palette.mode === 'light'
  const { t } = useTranslation()
  const location = useLocation()
  const [currentTab, setCurrentTab] = useState<SettingsTab>(() => getInitialSettingsTab(location))
  const { config, isReady, updateConfig } = useConfig()

  const settingsValue: Config = isReady ? config : DEFAULT_CONFIG
  const isLoading = !isReady
  const saveSettings = useCallback(
    (value: DeepPartial<Config>) => updateConfig(value),
    [updateConfig]
  )

  const idPrefix = useId()
  const panelId = `${idPrefix}-panel`
  const descriptionId = `${idPrefix}-description`
  const getTabId = (value: SettingsTab): string => `${idPrefix}-tab-${value}`
  const tabRefs = useRef<(HTMLDivElement | null)[]>([])

  const settingsPageBackground = isLight ? theme.palette.background.default : '#111111'
  const settingsTextColor = theme.palette.text.primary
  const settingsMutedColor = theme.palette.text.secondary
  const settingsLineColor = isLight ? 'rgba(17, 24, 39, 0.08)' : 'rgba(255, 255, 255, 0.08)'
  const settingsSectionSurface = isLight ? '#eef0f7' : '#1d1d1d'
  const settingsInputSurface = isLight ? '#f7f8fc' : '#252525'
  const settingsInputHoverSurface = isLight ? '#f0f2f9' : '#2b2b2b'
  const settingsMetaColor = isLight ? '#667085' : '#b7c7ff'
  const settingsHoverTextColor = isLight ? theme.palette.text.primary : '#d4d4d8'
  const settingsHoverSurface = isLight ? 'rgba(17, 24, 39, 0.06)' : 'rgba(255, 255, 255, 0.06)'

  const tabs = useMemo<
    {
      label: string
      value: SettingsTab
      icon: React.ReactNode
      Panel: React.ComponentType<PanelProps>
      description: string
    }[]
  >(
    () => [
      {
        label: t('settings.tabs.general'),
        value: 'general',
        icon: <SettingsIcon sx={{ fontSize: 18 }} />,
        Panel: PanelGeneral,
        description: t('settings.tab_descs.general')
      },
      {
        label: t('settings.tabs.environment'),
        value: 'environment',
        icon: <BuildIcon sx={{ fontSize: 18 }} />,
        Panel: PanelEnvironment,
        description: t('settings.tab_descs.environment')
      },
      {
        label: t('settings.tabs.plugin'),
        value: 'plugin',
        icon: <ExtensionIcon sx={{ fontSize: 18 }} />,
        Panel: PanelPlugin,
        description: t('settings.tab_descs.plugin')
      },
      {
        label: t('settings.tabs.llm'),
        value: 'llm',
        icon: <KohakuTerrariumIcon sx={{ fontSize: 18 }} />,
        Panel: PanelLLM,
        description: t('settings.tab_descs.llm')
      },
      {
        label: t('settings.tabs.mcp'),
        value: 'mcp',
        icon: <HubIcon sx={{ fontSize: 18 }} />,
        Panel: PanelMcp,
        description: t('settings.tab_descs.mcp')
      },
      {
        label: t('settings.tabs.updates'),
        value: 'updates',
        icon: <UpdateIcon sx={{ fontSize: 18 }} />,
        Panel: PanelUpdates,
        description: t('settings.tab_descs.updates')
      },
      {
        label: t('settings.tabs.about'),
        value: 'about',
        icon: <InfoIcon sx={{ fontSize: 18 }} />,
        Panel: PanelAbout,
        description: t('settings.tab_descs.about')
      }
    ],
    [t]
  )

  const activeTab = tabs.find((tab) => tab.value === currentTab) || tabs[0]
  const Panel = activeTab.Panel

  // Manual activation: arrows and Home/End only move focus (so the lazy panels are not mounted
  // on every key press); Enter or Space opens the focused tab.
  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>, index: number): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      setCurrentTab(tabs[index].value)
      return
    }
    const nextIndex = getFocusTargetIndex(event.key, index, tabs.length)
    if (nextIndex === undefined) return
    event.preventDefault()
    tabRefs.current[nextIndex]?.focus()
  }

  return (
    <Box
      sx={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        bgcolor: settingsPageBackground,
        color: settingsTextColor
      }}
    >
      <Box sx={{ px: 4, pt: 3, pb: 1.5 }}>
        <Box
          sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2 }}
        >
          <Typography sx={{ fontSize: 16, fontWeight: 700, color: '#8b7bff' }}>
            {t('menu.settings')}
          </Typography>

          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <Typography sx={{ fontSize: 12, fontWeight: 500, color: settingsMetaColor }}>
              MagicPot-Terrarium {PACKAGE_VERSION}
            </Typography>
            {onClose && (
              <Tooltip title={t('general.close')} arrow>
                <IconButton
                  size="small"
                  onClick={onClose}
                  sx={{
                    color: settingsMutedColor,
                    '&:hover': {
                      bgcolor: settingsHoverSurface,
                      color: settingsTextColor
                    }
                  }}
                >
                  <CloseIcon fontSize="small" />
                </IconButton>
              </Tooltip>
            )}
          </Box>
        </Box>

        <Box sx={{ mt: 2 }}>
          <Box
            role="tablist"
            aria-label={t('menu.settings')}
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              overflowX: 'auto',
              pb: 0.75,
              borderBottom: `1px solid ${settingsLineColor}`,
              '&::-webkit-scrollbar': {
                display: 'none'
              }
            }}
          >
            {tabs.map((tab, index) => {
              const isActive = tab.value === currentTab
              return (
                <Box
                  key={tab.value}
                  ref={(node: HTMLDivElement | null) => {
                    tabRefs.current[index] = node
                  }}
                  role="tab"
                  id={getTabId(tab.value)}
                  aria-selected={isActive}
                  aria-controls={panelId}
                  // Roving tab stop: only the open tab is in the Tab order.
                  tabIndex={isActive ? 0 : -1}
                  onClick={() => setCurrentTab(tab.value)}
                  onKeyDown={(event: React.KeyboardEvent<HTMLDivElement>) =>
                    handleTabKeyDown(event, index)
                  }
                  sx={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 1,
                    pb: 1,
                    borderBottom: isActive ? '2px solid #7d72fc' : '2px solid transparent',
                    color: isActive ? '#7d72fc' : settingsTextColor,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    transition: 'color 0.18s ease, border-color 0.18s ease',
                    '&:hover': {
                      color: isActive ? '#7d72fc' : settingsHoverTextColor
                    },
                    '&:focus': {
                      outline: 'none'
                    },
                    // Drawn inside the tab: the strip scrolls sideways, so it would clip an
                    // outline that sits outside the tab's box.
                    '&:focus-visible': {
                      outline: '2px solid #7d72fc',
                      outlineOffset: '-2px'
                    }
                  }}
                >
                  {tab.icon}
                  <Typography sx={{ fontSize: 14, fontWeight: 700 }}>{tab.label}</Typography>
                </Box>
              )
            })}
          </Box>

          <Typography id={descriptionId} sx={{ mt: 1.25, fontSize: 12, color: settingsMutedColor }}>
            {activeTab.description}
          </Typography>
        </Box>
      </Box>

      {/* The tabpanel wraps both states, so the tabs' aria-controls always has a target. */}
      <Box
        role="tabpanel"
        id={panelId}
        aria-labelledby={getTabId(activeTab.value)}
        aria-describedby={descriptionId}
        sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      >
        {isLoading ? (
          <Box sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <CircularProgress />
          </Box>
        ) : (
          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              overflow: 'auto',
              px: 2,
              pb: 2,
              '& .MuiOutlinedInput-root': {
                bgcolor: settingsInputSurface,
                borderRadius: '10px',
                fontSize: 13.5,
                color: settingsTextColor,
                boxShadow: 'none',
                transition: 'background-color 0.18s ease',
                '& fieldset': {
                  border: 'none'
                },
                '&:hover': {
                  bgcolor: settingsInputHoverSurface
                },
                '&:hover fieldset': {
                  border: 'none'
                },
                '&.Mui-focused': {
                  bgcolor: settingsInputHoverSurface
                },
                '&.Mui-focused fieldset': {
                  border: 'none'
                },
                '& .MuiInputBase-input': {
                  color: settingsTextColor
                },
                '& .MuiInputBase-input::placeholder': {
                  color: settingsMutedColor,
                  opacity: 0.82
                },
                '& .MuiSvgIcon-root': {
                  color: settingsMutedColor
                }
              },
              '& .MuiInputLabel-root': {
                color: settingsMutedColor,
                fontWeight: 500
              },
              '& .MuiInputLabel-root.Mui-focused': {
                color: isLight ? '#6157dc' : '#c9c2ff'
              },
              '& .MuiFormHelperText-root': {
                color: settingsMutedColor,
                marginLeft: 0,
                marginTop: 0.75
              },
              '& .MuiAlert-root': {
                border: 'none',
                borderRadius: '10px',
                boxShadow: 'none',
                // Alerts sit on the section surface, so they take the input surface to stand out.
                bgcolor: settingsInputSurface,
                color: settingsTextColor,
                fontSize: 13
              },
              '& .MuiCard-root': {
                border: 'none',
                borderRadius: 3,
                boxShadow: 'none',
                bgcolor: settingsSectionSurface
              },
              '& .MuiAccordion-root': {
                border: 'none',
                boxShadow: 'none',
                bgcolor: settingsSectionSurface,
                borderRadius: 4,
                '&:before': {
                  display: 'none'
                }
              },
              '& .MuiChip-root': {
                bgcolor: settingsInputSurface,
                color: settingsTextColor
              }
            }}
          >
            <Suspense
              fallback={
                <Box
                  sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                >
                  <CircularProgress />
                </Box>
              }
            >
              <Panel
                settingsValue={settingsValue}
                saveSettings={saveSettings}
                onSelectTab={setCurrentTab}
              />
            </Suspense>
          </Box>
        )}
      </Box>
    </Box>
  )
}

export default SettingsPage
