// packages/app/src/renderer/src/components/SidePanel.tsx
import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { isEqual } from 'es-toolkit'
import {
  Box,
  ButtonBase,
  CircularProgress,
  IconButton,
  Tooltip,
  Typography,
  Stack,
  Button,
  LinearProgress
} from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import RefreshIcon from '@mui/icons-material/Refresh'
import AppsOutlinedIcon from '@mui/icons-material/AppsOutlined'
import ExtensionOutlinedIcon from '@mui/icons-material/ExtensionOutlined'
import { QueueItem, Workflow } from '@shared/comfy/types'

export type QueueState = {
  queue_running: QueueItem[]
  queue_pending: QueueItem[]
  queue_error: QueueItem[]
}
import { useTranslation } from 'react-i18next'
import { useConfig } from '@renderer/hooks/useConfig'
import { useMessage } from '@renderer/hooks/useMessage'
import { useComfyEventCallback } from '@renderer/hooks/useComfyEvent'
import { useComfyStatusActions, useComfyStatusSelector } from '@renderer/store/hooks/comfyStatus'
import { api } from '@renderer/utils/windowUtils'
import { useAppDispatch, useAppSelector } from '../store'
import { closeSidePanel } from '../store/slices/layoutSlice'
import { PromptTagProvider } from './inputs/PromptTagContext'
import {
  QAppContextProvider,
  dispatchQAppFillParams,
  useQAppContext
} from '../pages/QuickAppPage/components/QAppContext'
import { useQAppRunner as useSharedQAppRunner } from '../pages/QuickAppPage/hooks/useQAppRunner'
import { normalizeQAppBatchConfig } from '@shared/qApp/batchConfig'
import {
  openComfyBatchCenter,
  toggleComfyBatchCenter,
  useActiveComfyBatchJobCount
} from '../pages/QuickAppPage/QAppExecutePanel/comfyBatchJobState'
import {
  isRetiredBuiltinQAppKey,
  persistCurrentQAppKey,
  readCurrentQAppKey
} from '../pages/QuickAppPage/utils/qAppSelectionStorage'
import {
  getQueueItemDisplayLabel,
  getQueueItemProgress,
  pruneQueueAnimationStates,
  type QueueAnimationStates
} from './sidePanelQueueUtils'

const QAppMenu = lazy(() => import('../pages/QuickAppPage/components/QAppMenu'))
const QAppPanel = lazy(() => import('../pages/QuickAppPage/QAppExecutePanel/QAppInputPanel'))
const BatchProcessButton = lazy(
  () => import('../pages/QuickAppPage/QAppExecutePanel/BatchProcessButton')
)
const ModelPage = lazy(() => import('../pages/FileBrowserPage/ModelPage'))
// The models tab gets only a literal prop, so a SidePanel update (progress events, width) skips it.
const MemoizedModelPage = React.memo(ModelPage)

// The quick-app panel polls ComfyUI every 5 s. While disconnected every tick may reconnect (under
// the back-off in silentRefresh). While connected the reply is the whole object_info map, often
// several MB to copy and compare, so a tick only fetches it when the last fetch is this old and
// the window is not hidden. Focus, becoming visible, ComfyUI starting, a model download and
// closing the models tab refresh it sooner.
const OBJECT_INFO_POLL_INTERVAL_MS = 5_000
const CONNECTED_OBJECT_INFO_REFRESH_MS = 30_000
// Focus comes back often (the canvas embeds ComfyUI in an iframe), so it refreshes only data at
// least this old.
const OBJECT_INFO_FOCUS_REFRESH_MS = 10_000
// Sent by CalloutMissingModels when an in-app model download settles.
const COMFY_MODELS_CHANGED_EVENT = 'comfy:models-changed'

// The header switches the panel between the quick-app list and the model browser.
type QuickAppHeaderTab = 'quickapp' | 'models'
const QUICK_APP_HEADER_TABS: QuickAppHeaderTab[] = ['quickapp', 'models']

const QUICK_APP_HEADER_TAB_ICONS: Record<QuickAppHeaderTab, React.ReactNode> = {
  quickapp: <AppsOutlinedIcon sx={{ fontSize: 14 }} />,
  models: <ExtensionOutlinedIcon sx={{ fontSize: 14 }} />
}

const SIDE_PANEL_DEFAULT_WIDTH = 460

type SwitchQAppDetail = {
  qAppKey: string
  workflow?: Workflow
}

const getSwitchQAppKey = (detail: SwitchQAppDetail | undefined): string => {
  const qAppKey = typeof detail?.qAppKey === 'string' ? detail.qAppKey : ''
  // A canvas or link saved before the built-in 3D, video and inspection apps were removed may
  // still name one of them; it opens the panel with nothing selected.
  return isRetiredBuiltinQAppKey(qAppKey) ? '' : qAppKey
}

type QuickAppFallbackKey = 'qapp.batch.open_jobs'

const emitWorkflowFill = (qAppKey: string, workflow: Workflow): void => {
  dispatchQAppFillParams({ qAppKey, workflow })
}

const LoadingFallback: React.FC = () => (
  <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
    <CircularProgress size={24} />
  </Box>
)

const InlineQAppParams: React.FC<{
  projectId?: string
  onRunReady: (runner: () => Promise<void>, isRunning: boolean) => void
}> = ({ projectId, onRunReady }) => {
  const { run, isRunning } = useSharedQAppRunner(projectId)
  const { qAppCfg, workflow, validate, buildWorkflow } = useQAppContext()
  const objectInfos = useAppSelector((state) => state.comfyStatus.objectInfos)
  const normalizedBatch =
    qAppCfg && workflow ? normalizeQAppBatchConfig(qAppCfg, workflow, objectInfos) : undefined
  const effectiveQAppCfg = normalizedBatch?.cfg ?? qAppCfg
  const effectiveOutputNodeIds = normalizedBatch?.outputNodeIds ?? effectiveQAppCfg?.outputNodeIds
  const effectiveImageInputSlot = effectiveQAppCfg?.batchProcess?.imageInputSlot
  const canShowBatchProcess = Boolean(
    validate &&
    buildWorkflow &&
    effectiveQAppCfg?.batchProcess?.enabled === true &&
    effectiveImageInputSlot &&
    effectiveOutputNodeIds?.length
  )

  useEffect(() => {
    onRunReady(run, isRunning)
  }, [isRunning, onRunReady, run])

  return (
    <Box
      sx={{
        p: 1.5,
        width: '100%',
        boxSizing: 'border-box',
        overflowX: 'hidden',
        overflowY: 'visible'
      }}
    >
      <Suspense fallback={<LoadingFallback />}>
        <QAppPanel fallback={<CircularProgress size={24} />} />
      </Suspense>
      {canShowBatchProcess && effectiveImageInputSlot && validate && buildWorkflow && (
        <Box sx={{ mt: 1.5 }}>
          <Suspense fallback={null}>
            <BatchProcessButton
              imageInputSlot={effectiveImageInputSlot}
              outputNodeIds={effectiveOutputNodeIds}
              validate={validate}
              buildWorkflow={buildWorkflow}
            />
          </Suspense>
        </Box>
      )}
    </Box>
  )
}

const QuickAppSidePanel: React.FC<{ projectId?: string }> = ({ projectId }) => {
  const [currentQAppKey, setCurrentQAppKey] = useState<string>(() => readCurrentQAppKey(projectId))
  const runnerRef = useRef<() => Promise<void>>(async () => {})
  const [runnerIsRunning, setRunnerIsRunning] = useState(false)

  const handleRunReady = useCallback((runFn: () => Promise<void>, isRunning: boolean) => {
    runnerRef.current = runFn
    setRunnerIsRunning((prev) => (prev === isRunning ? prev : isRunning))
  }, [])

  useEffect(() => {
    setCurrentQAppKey(readCurrentQAppKey(projectId))
  }, [projectId])

  useEffect(() => {
    persistCurrentQAppKey(projectId, currentQAppKey)
  }, [currentQAppKey, projectId])

  useEffect(() => {
    const handleSwitchQApp = (event: Event) => {
      const detail = (event as CustomEvent<SwitchQAppDetail | undefined>).detail
      const qAppKey = getSwitchQAppKey(detail)
      setCurrentQAppKey(qAppKey)

      if (qAppKey && detail?.workflow) {
        emitWorkflowFill(qAppKey, detail.workflow)
      }
    }

    window.addEventListener('qapp:switch', handleSwitchQApp)
    return () => {
      window.removeEventListener('qapp:switch', handleSwitchQApp)
    }
  }, [])

  const renderExpandedContent = useCallback(
    (key: string) => (
      <QAppContextProvider key={key} qAppKey={key}>
        <PromptTagProvider>
          <InlineQAppParams projectId={projectId} onRunReady={handleRunReady} />
        </PromptTagProvider>
      </QAppContextProvider>
    ),
    [handleRunReady, projectId]
  )

  const handleRunClick = useCallback(
    (key: string) => {
      if (key !== currentQAppKey) {
        setCurrentQAppKey(key)
        return
      }

      runnerRef.current()
    },
    [currentQAppKey]
  )

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <Box sx={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', minHeight: 0, minWidth: 0 }}>
        <Suspense fallback={<LoadingFallback />}>
          <QAppMenu
            currentQAppKey={currentQAppKey}
            setCurrentQAppKey={setCurrentQAppKey}
            onRunClick={handleRunClick}
            isRunning={runnerIsRunning}
            renderExpandedContent={renderExpandedContent}
          />
        </Suspense>
      </Box>

      <Box
        sx={(theme) => ({
          height: 28,
          bgcolor: theme.palette.background.paper,
          flexShrink: 0
        })}
      />
    </Box>
  )
}

const ExplorerSidePanel: React.FC = () => (
  <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
    <Suspense fallback={<LoadingFallback />}>
      <ModelPage compact />
    </Suspense>
  </Box>
)

// The panel bodies read their own state through hooks; their only prop is a string.
// Memoising them keeps SidePanel's own updates (ComfyUI progress, queue, width while dragging)
// from re-rendering the quick-app list. Top-level constants, so React Refresh keeps their state.
const MemoizedQuickAppSidePanel = React.memo(QuickAppSidePanel)
const MemoizedExplorerSidePanel = React.memo(ExplorerSidePanel)

const panelMap: Record<
  string,
  {
    titleKey: 'quickapp.workspace.title' | 'quickapp.panel.explorer'
    Component: React.ComponentType<{ projectId?: string }>
  }
> = {
  quickapp: { titleKey: 'quickapp.workspace.title', Component: MemoizedQuickAppSidePanel },
  explorer: { titleKey: 'quickapp.panel.explorer', Component: MemoizedExplorerSidePanel }
}

interface SidePanelProps {
  width?: number
  projectId?: string
}

const SidePanel: React.FC<SidePanelProps> = ({ width = SIDE_PANEL_DEFAULT_WIDTH, projectId }) => {
  const dispatch = useAppDispatch()
  const activeSidePanel = useAppSelector((s) => s.layout.activeSidePanel)
  // Only this flag of the process slice: every log flush replaces the slice.
  const comfyProcessIsRunning = useAppSelector((s) => s.comfyProcess.isRunning)
  const { notifySuccess, notifyError } = useMessage()
  const { t } = useTranslation()
  const { configUtils } = useConfig()
  // Only the count is read, so a batch-store poll that leaves it unchanged does not re-render.
  const activeBatchJobCount = useActiveComfyBatchJobCount()
  const qt = useCallback((key: QuickAppFallbackKey) => t(key), [t])
  const queueText = {
    expand: t('quickapp.queue.expand'),
    collapse: t('quickapp.queue.collapse'),
    running: t('quickapp.queue.running_label'),
    cancelAllRunning: t('quickapp.queue.cancel_all_running'),
    cancelAllRunningSuccess: t('quickapp.queue.cancel_all_running_success'),
    cancelSingleSuccess: t('quickapp.queue.cancel_single_success'),
    cancelFailed: t('quickapp.queue.cancel_error'),
    cancelItem: t('quickapp.queue.cancel_item'),
    clearItem: t('quickapp.queue.clear_item'),
    pending: t('quickapp.queue.pending_label'),
    failed: t('quickapp.queue.failed_label'),
    clearAll: t('quickapp.queue.clear_all')
  }
  const statusText = {
    refresh: t('quickapp.status.refresh'),
    reconnect: t('quickapp.status.reconnect')
  }
  const getQuickAppHeaderTabLabel = (tab: QuickAppHeaderTab): string =>
    tab === 'models' ? t('menu.models') : t('quickapp.workspace.title')
  // Only the two fields this header reads: progress events and result appends change other
  // fields of the slice and must not re-render the always-mounted panel.
  const isConnected = useComfyStatusSelector((s) => s.isConnected)
  const objectInfos = useComfyStatusSelector((s) => s.objectInfos)
  const { setIsConnected, setObjectInfos } = useComfyStatusActions()

  const [queueState, setQueueState] = useState<QueueState>({
    queue_running: [],
    queue_pending: [],
    queue_error: []
  })
  const [animationStates, setAnimationStates] = useState<QueueAnimationStates>({})
  const [queueExpanded, setQueueExpanded] = useState(false)
  // The model browser replaces the quick-app list while it is open. The list stays mounted, so a
  // running quick app and its form keep their state.
  const [modelsTabOpen, setModelsTabOpen] = useState(false)
  const activeQuickAppHeaderTab: QuickAppHeaderTab = modelsTabOpen ? 'models' : 'quickapp'
  // A reconnect the user asked for (the header refresh button) is running.
  const [isManualRefreshing, setIsManualRefreshing] = useState(false)
  const reconnectAttemptsRef = useRef(0)
  const nextReconnectAllowedAtRef = useRef(0)
  const isConnectedRef = useRef(isConnected)
  const objectInfosRef = useRef(objectInfos)
  const silentRefreshInFlightRef = useRef<Promise<boolean> | null>(null)
  // When this panel last fetched object_info successfully (0: not yet).
  const lastObjectInfoAtRef = useRef(0)
  const modelsTabWasOpenRef = useRef(modelsTabOpen)
  const comfyProcessWasRunningRef = useRef(comfyProcessIsRunning)
  const totalQueue =
    queueState.queue_running.length +
    queueState.queue_pending.length +
    queueState.queue_error.length
  const hasActiveBatchJobs = activeBatchJobCount > 0
  const headerQueueCount = hasActiveBatchJobs ? activeBatchJobCount : totalQueue

  useComfyEventCallback((event) => {
    if (event.type !== 'progress') return

    const { prompt_id, value, max } = event.data
    setAnimationStates((prev) => ({
      ...prev,
      [prompt_id]: { value, max }
    }))
  }, [])

  useEffect(() => {
    setModelsTabOpen(false)
  }, [projectId])

  useEffect(() => {
    // A quick app opened from elsewhere is shown, so the list comes back.
    const handleSwitchQApp = () => {
      setModelsTabOpen(false)
    }

    window.addEventListener('qapp:switch', handleSwitchQApp)
    return () => {
      window.removeEventListener('qapp:switch', handleSwitchQApp)
    }
  }, [])

  // `force` is for a click on the refresh button only: it skips the reconnect back-off that the
  // background poll arms, but still joins a refresh that is already running.
  const silentRefresh = useCallback(
    (options: { force?: boolean } = {}): Promise<boolean> => {
      if (silentRefreshInFlightRef.current) {
        return silentRefreshInFlightRef.current
      }

      const refreshPromise = (async () => {
        const now = Date.now()
        if (!options.force && !isConnectedRef.current && now < nextReconnectAllowedAtRef.current) {
          return false
        }

        try {
          const objectInfo = await api().svcComfy.getObjectInfo({})
          const wasDisconnected = !isConnectedRef.current

          if (!isConnectedRef.current) {
            setIsConnected(true)
          }
          isConnectedRef.current = true
          lastObjectInfoAtRef.current = Date.now()
          if (!isEqual(objectInfosRef.current, objectInfo)) {
            objectInfosRef.current = objectInfo
            setObjectInfos(objectInfo)
          }
          reconnectAttemptsRef.current = 0
          nextReconnectAllowedAtRef.current = 0

          if (wasDisconnected) {
            window.dispatchEvent(new CustomEvent('qapp:refresh-list'))
          }

          return true
        } catch {
          if (isConnectedRef.current) {
            setIsConnected(false)
          }
          isConnectedRef.current = false
          const nextAttempt = reconnectAttemptsRef.current + 1
          nextReconnectAllowedAtRef.current = Date.now() + Math.min(30000, 5000 * nextAttempt)
          return false
        }
      })()
      silentRefreshInFlightRef.current = refreshPromise
      void refreshPromise.finally(() => {
        if (silentRefreshInFlightRef.current === refreshPromise) {
          silentRefreshInFlightRef.current = null
        }
      })
      return refreshPromise
    },
    [setIsConnected, setObjectInfos]
  )

  // The header refresh button. A success needs no toast: the icon turning from red to grey says
  // it. A failure says where ComfyUI can be started or configured, like GoToConnectComfyAPIButton.
  const refreshStatus = useCallback(async () => {
    setIsManualRefreshing(true)
    try {
      const ok = await silentRefresh({ force: true })
      if (!ok) {
        const hint = configUtils.isManagedComfyUICommandAvailable()
          ? t('quickapp.snackbar.hint_start_from_console')
          : t('quickapp.snackbar.hint_check_environment')
        notifyError(
          t('quickapp.snackbar.cannot_connect_with_hint', {
            message: t('quickapp.snackbar.cannot_connect'),
            hint
          })
        )
      }
      return ok
    } finally {
      setIsManualRefreshing(false)
    }
  }, [configUtils, notifyError, silentRefresh, t])

  useEffect(() => {
    setAnimationStates((prev) => pruneQueueAnimationStates(prev, queueState.queue_running))
  }, [queueState.queue_running])

  useEffect(() => {
    isConnectedRef.current = isConnected
  }, [isConnected])

  useEffect(() => {
    objectInfosRef.current = objectInfos
  }, [objectInfos])

  useEffect(() => {
    if (activeSidePanel !== 'quickapp') {
      reconnectAttemptsRef.current = 0
      return
    }

    if (isConnectedRef.current) {
      reconnectAttemptsRef.current = 0
    }

    if (!isConnectedRef.current && reconnectAttemptsRef.current < 3) {
      silentRefresh().then((ok) => {
        if (!ok) reconnectAttemptsRef.current += 1
      })
    }

    const timer = setInterval(() => {
      if (
        isConnectedRef.current &&
        (document.visibilityState === 'hidden' ||
          Date.now() - lastObjectInfoAtRef.current < CONNECTED_OBJECT_INFO_REFRESH_MS)
      ) {
        return
      }
      void silentRefresh()
    }, OBJECT_INFO_POLL_INTERVAL_MS)

    // Models or custom nodes installed outside the app show up when the user comes back.
    const refreshIfStale = () => {
      if (
        !isConnectedRef.current ||
        document.visibilityState === 'hidden' ||
        Date.now() - lastObjectInfoAtRef.current < OBJECT_INFO_FOCUS_REFRESH_MS
      ) {
        return
      }
      void silentRefresh()
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') refreshIfStale()
    }
    const handleComfyReady = () => {
      void silentRefresh({ force: true })
    }
    // Main caches object_info for a few seconds, so after a download also refresh on the next tick.
    const handleModelsChanged = () => {
      void silentRefresh().finally(() => {
        lastObjectInfoAtRef.current = 0
      })
    }
    window.addEventListener('focus', refreshIfStale)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('comfyui:ready', handleComfyReady)
    window.addEventListener(COMFY_MODELS_CHANGED_EVENT, handleModelsChanged)

    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refreshIfStale)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('comfyui:ready', handleComfyReady)
      window.removeEventListener(COMFY_MODELS_CHANGED_EVENT, handleModelsChanged)
    }
  }, [activeSidePanel, silentRefresh])

  // The model browser can download models; the quick-app list shows them when it comes back.
  useEffect(() => {
    const wasOpen = modelsTabWasOpenRef.current
    modelsTabWasOpenRef.current = modelsTabOpen
    if (wasOpen && !modelsTabOpen && isConnectedRef.current) {
      void silentRefresh()
    }
  }, [modelsTabOpen, silentRefresh])

  // The managed ComfyUI process stopped (crash, OOM, Stop): check at once instead of waiting for
  // the 30 s connected gate, and again on the next tick, since main may still serve its cached map.
  useEffect(() => {
    const wasRunning = comfyProcessWasRunningRef.current
    comfyProcessWasRunningRef.current = comfyProcessIsRunning
    if (activeSidePanel !== 'quickapp' || !wasRunning || comfyProcessIsRunning) return
    void silentRefresh().finally(() => {
      lastObjectInfoAtRef.current = 0
    })
  }, [activeSidePanel, comfyProcessIsRunning, silentRefresh])

  useEffect(() => {
    if (activeSidePanel !== 'quickapp') return

    const abortController = new AbortController()
    let abortFn: (() => void) | null = null

    const init = async () => {
      try {
        const { newAbortHandler } = await import('@shared/api/apiUtils/abortHandler')
        const [abortSender, abortReceiver] = newAbortHandler()
        abortFn = () => abortSender.abort()
        await api().svcComfy.watchQueue(
          {},
          {
            onData: (resp) => {
              setQueueState((prev) => {
                if (isEqual(prev, resp)) return prev
                return resp
              })
            },
            abortReceiver
          }
        )
      } catch {
        /* ignore queue watch failures */
      }
    }

    init()

    return () => {
      abortFn?.()
      abortController.abort()
    }
  }, [activeSidePanel])

  const handleQuickAppHeaderTabSelect = useCallback((tab: QuickAppHeaderTab) => {
    setModelsTabOpen(tab === 'models')
  }, [])

  if (!activeSidePanel) return null

  const panel = panelMap[activeSidePanel]
  if (!panel) return null

  const { Component } = panel
  const isQuickApp = activeSidePanel === 'quickapp'
  const title = t(panel.titleKey)
  return (
    <Box
      data-workbench-module="sidebar"
      sx={(theme) => ({
        width,
        minWidth: width,
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: theme.palette.mode === 'dark' ? theme.palette.background.paper : '#eaecf5',
        borderRight: `1px solid ${theme.palette.divider}`,
        flexShrink: 0,
        overflow: 'hidden'
      })}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          px: 1.5,
          py: 1,
          minHeight: 36
        }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0, flex: 1 }}>
          {!isQuickApp && (
            <Box sx={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <Typography
                variant="caption"
                sx={{
                  fontWeight: 700,
                  letterSpacing: 0.8,
                  fontSize: 13,
                  color: 'text.secondary',
                  whiteSpace: 'nowrap'
                }}
              >
                {title}
              </Typography>
            </Box>
          )}
          {isQuickApp && (
            <Box
              sx={(theme) => {
                const isLight = theme.palette.mode === 'light'
                return {
                  p: 0.5,
                  flexShrink: 0,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 0.5,
                  borderRadius: 999,
                  border: isLight
                    ? '1px solid rgba(148,163,184,0.3)'
                    : '1px solid rgba(255,255,255,0.08)',
                  bgcolor: isLight ? 'rgba(255,255,255,0.55)' : 'rgba(255,255,255,0.03)',
                  boxShadow: isLight
                    ? 'inset 0 1px 0 rgba(255,255,255,0.72)'
                    : 'inset 0 1px 0 rgba(255,255,255,0.03)'
                }
              }}
            >
              {QUICK_APP_HEADER_TABS.map((tab) => {
                const isActive = activeQuickAppHeaderTab === tab
                return (
                  <Button
                    key={tab}
                    size="small"
                    variant="text"
                    aria-pressed={isActive}
                    onClick={() => handleQuickAppHeaderTabSelect(tab)}
                    startIcon={QUICK_APP_HEADER_TAB_ICONS[tab]}
                    sx={(theme) => {
                      const isLight = theme.palette.mode === 'light'
                      return {
                        minWidth: 0,
                        px: 1.1,
                        py: 0.45,
                        gap: 0.5,
                        borderRadius: 999,
                        textTransform: 'none',
                        lineHeight: 1.1,
                        fontSize: 12,
                        fontWeight: 700,
                        letterSpacing: 0,
                        whiteSpace: 'nowrap',
                        color: isActive
                          ? '#f8fbff'
                          : isLight
                            ? 'rgba(51,65,85,0.92)'
                            : 'rgba(226,232,240,0.78)',
                        bgcolor: isActive
                          ? isLight
                            ? theme.palette.primary.main
                            : 'rgba(96,165,250,0.2)'
                          : isLight
                            ? 'rgba(255,255,255,0.28)'
                            : 'transparent',
                        border: isActive
                          ? `1px solid ${
                              isLight ? theme.palette.primary.dark : 'rgba(96,165,250,0.42)'
                            }`
                          : `1px solid ${isLight ? 'rgba(148,163,184,0.22)' : 'transparent'}`,
                        boxShadow: isActive
                          ? isLight
                            ? '0 8px 18px rgba(73,103,184,0.22)'
                            : '0 6px 18px rgba(37,99,235,0.18)'
                          : 'none',
                        backdropFilter: isActive ? 'blur(8px)' : 'none',
                        '& .MuiButton-startIcon': {
                          margin: 0
                        },
                        '&:hover': {
                          bgcolor: isActive
                            ? isLight
                              ? theme.palette.primary.dark
                              : 'rgba(96,165,250,0.24)'
                            : isLight
                              ? 'rgba(255,255,255,0.72)'
                              : 'rgba(255,255,255,0.06)',
                          borderColor: isActive
                            ? isLight
                              ? theme.palette.primary.dark
                              : 'rgba(125,211,252,0.5)'
                            : isLight
                              ? 'rgba(105,136,230,0.34)'
                              : 'rgba(255,255,255,0.08)'
                        }
                      }
                    }}
                  >
                    {getQuickAppHeaderTabLabel(tab)}
                  </Button>
                )
              })}
            </Box>
          )}
          {isQuickApp && headerQueueCount > 0 && (
            <Tooltip
              title={
                hasActiveBatchJobs
                  ? t('qapp.batch.open_jobs', {
                      defaultValue: 'Open batch jobs'
                    })
                  : queueExpanded
                    ? queueText.collapse
                    : queueText.expand
              }
              arrow
            >
              <Box
                role="button"
                tabIndex={0}
                aria-label={
                  hasActiveBatchJobs
                    ? t('qapp.batch.open_jobs', {
                        defaultValue: 'Open batch jobs'
                      })
                    : queueExpanded
                      ? queueText.collapse
                      : queueText.expand
                }
                onClick={() => {
                  if (hasActiveBatchJobs) {
                    toggleComfyBatchCenter()
                  } else {
                    setQueueExpanded((value) => !value)
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return
                  event.preventDefault()
                  if (hasActiveBatchJobs) {
                    toggleComfyBatchCenter()
                  } else {
                    setQueueExpanded((value) => !value)
                  }
                }}
                sx={(theme) => ({
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 0.5,
                  px: 1.25,
                  py: 0.4,
                  borderRadius: '12px',
                  bgcolor:
                    queueState.queue_error.length > 0
                      ? theme.palette.mode === 'dark'
                        ? 'rgba(211, 47, 47, 0.2)'
                        : 'rgba(211, 47, 47, 0.1)'
                      : queueState.queue_running.length > 0
                        ? theme.palette.mode === 'dark'
                          ? 'rgba(0, 120, 212, 0.2)'
                          : 'rgba(0, 120, 212, 0.1)'
                        : theme.palette.mode === 'dark'
                          ? 'rgba(255, 255, 255, 0.08)'
                          : 'rgba(0, 0, 0, 0.06)',
                  color:
                    queueState.queue_error.length > 0
                      ? theme.palette.mode === 'dark'
                        ? '#ff8a80'
                        : '#d32f2f'
                      : queueState.queue_running.length > 0
                        ? theme.palette.mode === 'dark'
                          ? '#64b5f6'
                          : '#1976d2'
                        : 'text.secondary',
                  border: '1px solid',
                  borderColor:
                    queueState.queue_error.length > 0
                      ? theme.palette.mode === 'dark'
                        ? 'rgba(211, 47, 47, 0.3)'
                        : 'rgba(211, 47, 47, 0.2)'
                      : queueState.queue_running.length > 0
                        ? theme.palette.mode === 'dark'
                          ? 'rgba(0, 120, 212, 0.3)'
                          : 'rgba(0, 120, 212, 0.2)'
                        : theme.palette.mode === 'dark'
                          ? 'rgba(255, 255, 255, 0.1)'
                          : 'rgba(0, 0, 0, 0.08)',
                  cursor: 'pointer',
                  fontSize: 12,
                  fontWeight: 700,
                  transition: 'all 0.2s ease',
                  '&:hover': {
                    transform: 'translateY(-1px)',
                    boxShadow:
                      theme.palette.mode === 'dark'
                        ? '0 2px 8px rgba(0,0,0,0.4)'
                        : '0 2px 6px rgba(0,0,0,0.08)'
                  }
                })}
              >
                {headerQueueCount}
              </Box>
            </Tooltip>
          )}
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          {/* The span carries the tooltip: a disabled button fires no hover events. */}
          {isQuickApp && (
            <Tooltip
              title={isConnected ? statusText.refresh : statusText.reconnect}
              arrow
              describeChild
            >
              <Box component="span" sx={{ display: 'inline-flex' }}>
                <IconButton
                  size="small"
                  aria-label={isConnected ? statusText.refresh : statusText.reconnect}
                  disabled={isManualRefreshing}
                  onClick={() => void refreshStatus()}
                  sx={{
                    p: 0.25,
                    color: isConnected ? 'text.secondary' : 'error.main',
                    '&.Mui-disabled': { color: isConnected ? 'text.secondary' : 'error.main' },
                    ...(!isConnected &&
                      !isManualRefreshing && {
                        animation: 'pulse-red 1.5s ease-in-out infinite',
                        '@keyframes pulse-red': {
                          '0%, 100%': { opacity: 0.4 },
                          '50%': { opacity: 1 }
                        }
                      })
                  }}
                >
                  {isManualRefreshing ? (
                    <Box
                      component="span"
                      sx={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: 16,
                        height: 16
                      }}
                    >
                      <CircularProgress size={14} color="inherit" />
                    </Box>
                  ) : (
                    <RefreshIcon sx={{ fontSize: 16 }} />
                  )}
                </IconButton>
              </Box>
            </Tooltip>
          )}
          <Tooltip title={t('quickapp.panel.close')} arrow>
            <IconButton size="small" onClick={() => dispatch(closeSidePanel())} sx={{ p: 0.25 }}>
              <CloseIcon sx={{ fontSize: 16 }} />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      {isQuickApp && queueExpanded && totalQueue > 0 && (
        <Box
          sx={(theme) => ({
            px: 1.5,
            py: 1.5,
            maxHeight: 280,
            overflowY: 'auto',
            bgcolor: theme.palette.mode === 'dark' ? 'rgba(0,0,0,0.15)' : 'rgba(0,0,0,0.02)',
            boxShadow: 'inset 0 2px 4px rgba(0,0,0,0.02)'
          })}
        >
          <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 0.75 }}>
            <Button size="small" onClick={openComfyBatchCenter} sx={{ minHeight: 24, py: 0 }}>
              {qt('qapp.batch.open_jobs')}
            </Button>
          </Box>
          {queueState.queue_running.length > 0 && (
            <Box sx={{ mb: 1.5 }}>
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  mb: 0.75
                }}
              >
                <Typography
                  sx={{
                    fontSize: 11,
                    fontWeight: 700,
                    color: 'primary.main',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 0.5
                  }}
                >
                  {queueText.running} ({queueState.queue_running.length})
                </Typography>
                <Tooltip title={queueText.cancelAllRunning} arrow>
                  <IconButton
                    size="small"
                    onClick={async () => {
                      try {
                        await Promise.all(
                          queueState.queue_running.map((item) =>
                            api().svcComfy.cancelQueueItem({ prompt_id: item[1] })
                          )
                        )
                        notifySuccess(queueText.cancelAllRunningSuccess)
                      } catch {
                        notifyError(queueText.cancelFailed)
                      }
                    }}
                    sx={(theme) => ({
                      p: 0.25,
                      color: 'error.main',
                      bgcolor:
                        theme.palette.mode === 'dark'
                          ? 'rgba(211, 47, 47, 0.1)'
                          : 'rgba(211, 47, 47, 0.05)',
                      '&:hover': { bgcolor: 'error.main', color: '#fff' }
                    })}
                  >
                    <CloseIcon sx={{ fontSize: 13 }} />
                  </IconButton>
                </Tooltip>
              </Box>
              <Stack spacing={0.75}>
                {queueState.queue_running.map((item) => {
                  const promptId = item[1]
                  const displayLabel = getQueueItemDisplayLabel(item)
                  const itemProgress = getQueueItemProgress(animationStates, promptId)
                  return (
                    <Box
                      key={`running-${promptId}`}
                      sx={(theme) => ({
                        display: 'flex',
                        flexDirection: 'column',
                        py: 0.75,
                        px: 1.25,
                        borderRadius: '8px',
                        bgcolor:
                          theme.palette.mode === 'dark'
                            ? 'rgba(0, 120, 212, 0.1)'
                            : 'rgba(0, 120, 212, 0.05)',
                        border: '1px solid',
                        borderColor:
                          theme.palette.mode === 'dark'
                            ? 'rgba(0, 120, 212, 0.2)'
                            : 'rgba(0, 120, 212, 0.15)'
                      })}
                    >
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                        <Typography
                          title={promptId}
                          noWrap
                          sx={{
                            flex: 1,
                            minWidth: 0,
                            fontSize: 10.5,
                            color: 'text.primary',
                            fontFamily: 'monospace',
                            opacity: 0.9
                          }}
                        >
                          {displayLabel}
                        </Typography>
                        <Typography
                          sx={{
                            flexShrink: 0,
                            fontSize: 10.5,
                            fontWeight: 700,
                            color: itemProgress === null ? 'text.secondary' : 'primary.main'
                          }}
                        >
                          {itemProgress === null
                            ? queueText.running
                            : `${Math.round(itemProgress * 100)}%`}
                        </Typography>
                      </Box>
                      <LinearProgress
                        variant="determinate"
                        value={(itemProgress ?? 0) * 100}
                        sx={{
                          mt: 0.85,
                          height: 4,
                          borderRadius: 999,
                          bgcolor: 'rgba(148,163,184,0.18)',
                          '& .MuiLinearProgress-bar': {
                            borderRadius: 999,
                            transition: 'none'
                          }
                        }}
                      />
                    </Box>
                  )
                })}
              </Stack>
            </Box>
          )}

          {queueState.queue_pending.length > 0 && (
            <Box sx={{ mb: 1.5 }}>
              <Typography
                sx={{ fontSize: 11, fontWeight: 700, color: 'text.secondary', mb: 0.75, px: 0.5 }}
              >
                {queueText.pending} ({queueState.queue_pending.length})
              </Typography>
              <Stack spacing={0.75}>
                {queueState.queue_pending.map((item) => {
                  const promptId = item[1]
                  const displayLabel = getQueueItemDisplayLabel(item)
                  return (
                    <Box
                      key={promptId}
                      sx={(theme) => ({
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        py: 0.5,
                        px: 1.25,
                        borderRadius: '8px',
                        bgcolor:
                          theme.palette.mode === 'dark'
                            ? 'rgba(255,255,255,0.03)'
                            : 'rgba(0,0,0,0.02)',
                        border: '1px solid',
                        borderColor: 'divider'
                      })}
                    >
                      <Typography
                        title={promptId}
                        noWrap
                        sx={{
                          flex: 1,
                          minWidth: 0,
                          mr: 1,
                          fontSize: 10.5,
                          color: 'text.disabled',
                          fontFamily: 'monospace'
                        }}
                      >
                        {displayLabel}
                      </Typography>
                      <Tooltip title={queueText.cancelItem} arrow>
                        <IconButton
                          size="small"
                          onClick={async () => {
                            try {
                              await api().svcComfy.cancelQueueItem({ prompt_id: promptId })
                              notifySuccess(queueText.cancelSingleSuccess)
                            } catch {
                              notifyError(queueText.cancelFailed)
                            }
                          }}
                          sx={{
                            p: 0.25,
                            opacity: 0.5,
                            '&:hover': { opacity: 1, color: 'error.main' }
                          }}
                        >
                          <CloseIcon sx={{ fontSize: 12 }} />
                        </IconButton>
                      </Tooltip>
                    </Box>
                  )
                })}
              </Stack>
            </Box>
          )}

          {queueState.queue_error.length > 0 && (
            <Box>
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  mb: 0.75,
                  px: 0.5
                }}
              >
                <Typography sx={{ fontSize: 11, fontWeight: 700, color: 'error.main' }}>
                  {queueText.failed} ({queueState.queue_error.length})
                </Typography>
                <ButtonBase
                  disableRipple
                  onClick={async () => {
                    try {
                      await Promise.all(
                        queueState.queue_error.map((item) =>
                          api().svcComfy.cancelQueueItem({ prompt_id: item[1] })
                        )
                      )
                    } catch {
                      // ignore
                    }
                  }}
                  sx={{
                    typography: 'body1',
                    fontSize: 10,
                    color: 'text.disabled',
                    cursor: 'pointer',
                    '&:hover, &.Mui-focusVisible': {
                      color: 'error.main',
                      textDecoration: 'underline'
                    }
                  }}
                >
                  {queueText.clearAll}
                </ButtonBase>
              </Box>
              <Stack spacing={0.75}>
                {queueState.queue_error.map((item) => {
                  const promptId = item[1]
                  const displayLabel = getQueueItemDisplayLabel(item)
                  return (
                    <Box
                      key={promptId}
                      sx={(theme) => ({
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        py: 0.5,
                        px: 1.25,
                        borderRadius: '8px',
                        bgcolor:
                          theme.palette.mode === 'dark'
                            ? 'rgba(211, 47, 47, 0.05)'
                            : 'rgba(211, 47, 47, 0.03)',
                        border: '1px solid',
                        borderColor:
                          theme.palette.mode === 'dark'
                            ? 'rgba(211, 47, 47, 0.2)'
                            : 'rgba(211, 47, 47, 0.15)'
                      })}
                    >
                      <Typography
                        title={promptId}
                        noWrap
                        sx={{
                          flex: 1,
                          minWidth: 0,
                          mr: 1,
                          fontSize: 10.5,
                          color: 'error.main',
                          fontFamily: 'monospace'
                        }}
                      >
                        {displayLabel}
                      </Typography>
                      <Tooltip title={queueText.clearItem} arrow>
                        <IconButton
                          size="small"
                          onClick={async () => {
                            try {
                              await api().svcComfy.cancelQueueItem({ prompt_id: promptId })
                            } catch {
                              // ignore
                            }
                          }}
                          sx={{
                            p: 0.25,
                            color: 'error.main',
                            opacity: 0.7,
                            '&:hover': { opacity: 1, bgcolor: 'error.main', color: '#fff' }
                          }}
                        >
                          <CloseIcon sx={{ fontSize: 12 }} />
                        </IconButton>
                      </Tooltip>
                    </Box>
                  )
                })}
              </Stack>
            </Box>
          )}
        </Box>
      )}

      <Box
        sx={{
          flex: 1,
          overflow: 'hidden',
          minHeight: 0,
          display: isQuickApp && modelsTabOpen ? 'none' : 'block'
        }}
      >
        <Component projectId={projectId} />
      </Box>
      {isQuickApp && modelsTabOpen && (
        <Box data-testid="quickapp-models-view" sx={{ flex: 1, overflow: 'hidden', minHeight: 0 }}>
          <Suspense fallback={<LoadingFallback />}>
            <MemoizedModelPage variant="panel" />
          </Suspense>
        </Box>
      )}
    </Box>
  )
}

export { SIDE_PANEL_DEFAULT_WIDTH }
export default SidePanel
