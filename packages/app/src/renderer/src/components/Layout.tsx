/* eslint-disable react-refresh/only-export-components */
// packages/app/src/renderer/src/components/Layout.tsx
import React, { Suspense, useState, useCallback, useRef, useEffect, useLayoutEffect } from 'react'
import { flushSync } from 'react-dom'
import { Box, CircularProgress } from '@mui/material'
import { useTranslation } from 'react-i18next'
import './projectWorkbench.css'
import TitleBar from './TitleBar'
import ActivityBar from './ActivityBar'
import MainArea from './MainArea'
import { MAX_SIZE_LAYOUT_REMEASURE_EVENT } from './MaxSizeLayout'
import { lazyWithRetry } from '../utils/lazyWithRetry'
import { useAppDispatch, useAppSelector } from '../store'
import {
  toggleRightPanel,
  setLastRoutePath,
  openTab,
  closeTab,
  closeSidePanel,
  clearProjectEntrySidePanelIntent,
  setActiveTab,
  completeStartupRestore,
  resolveTabRoutePath,
  type TabItem
} from '../store/slices/layoutSlice'
import { useNavigate, useLocation } from 'react-router-dom'
import { useExistingConversationLayout } from './useExistingConversationLayout'
import ExistingConversationOpenStatus from './ExistingConversationOpenStatus'
import { resolveRouteAfterTabClose } from './tabCloseNavigation'
import {
  AGENT_MANAGEMENT_ROUTE_PATH,
  isAgentManagementRoute
} from '../utils/agentManagementRouting'
import {
  isProjectCanvasRoutePath,
  normalizeProjectCanvasRoutePath
} from '../pages/ProjectCanvasPage/projectCanvasRouting'
import { emitCanvasLayoutResizeInteraction } from '../pages/ProjectCanvasPage/canvasLayoutResizeInteraction'

const SidePanel = lazyWithRetry(() => import('./SidePanel'))
const BottomPanel = lazyWithRetry(() => import('./BottomPanel'))
const loadAgentWorkspace = () => import('./KtPanel/AgentColumn')
const AgentWorkspace = lazyWithRetry(loadAgentWorkspace)
// Layout re-renders when a panel is resized (the Agent column commits its width once at the end of a
// drag, the side and bottom panels on every frame). None of these children depends on the panel
// sizes, so memoise them: a drag then re-renders the layout frame only, not the title bar, the
// activity bar or the Agent column with its conversations.
const MemoizedTitleBar = React.memo(TitleBar)
const MemoizedActivityBar = React.memo(ActivityBar)
const MemoizedExistingConversationOpenStatus = React.memo(ExistingConversationOpenStatus)
const MemoizedAgentWorkspace = React.memo(AgentWorkspace)
// Layout re-renders on every frame of a panel drag. The side and bottom panels take only
// primitive props, so the memo keeps one panel's drag from re-rendering the other. Keep any
// object or callback prop added later stable (useMemo/useCallback), or the memo stops working.
const MemoizedSidePanel = React.memo(SidePanel)
const MemoizedBottomPanel = React.memo(BottomPanel)
const prefetchPrimaryWorkspaceModules = () => Promise.allSettled([import('./SidePanel')])
// The longest the Agent column's code waits for an idle moment before it loads anyway.
const AGENT_WORKSPACE_PRELOAD_TIMEOUT_MS = 2000

// Stands in for the Agent column while its code loads, so the column is never blank.
const AgentWorkspaceLoading: React.FC = () => {
  const { t } = useTranslation()
  return (
    <Box
      data-testid="agent-workspace-loading"
      sx={{ flex: 1, display: 'grid', placeItems: 'center' }}
    >
      <CircularProgress size={24} aria-label={t('agent_workspace.loading')} />
    </Box>
  )
}

const RIGHT_PANEL_DEFAULT_WIDTH = 420
export const SIDE_PANEL_DEFAULT_WIDTH = 460
const SIDE_PANEL_MIN_WIDTH = 360
const SIDE_PANEL_MAX_WIDTH = 840
const RIGHT_PANEL_MIN_WIDTH = 360
const RIGHT_PANEL_MAX_WIDTH = 1024
const BOTTOM_PANEL_DEFAULT_HEIGHT = 220
const LAYOUT_RESIZE_HANDLE_SIZE = 4
const ROUTE_TAB_SYNC_DELAY_MS = 50
const LAYOUT_RESIZE_REMEASURE_SETTLE_DELAY_MS = 120
export const STARTUP_HOME_PAINT_DELAY_MS = 160

export const clampSidePanelWidth = (currentWidth: number, delta: number): number =>
  Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(SIDE_PANEL_MAX_WIDTH, currentWidth + delta))

export const clampRightPanelWidth = (currentWidth: number, delta: number): number =>
  Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_MAX_WIDTH, currentWidth + delta))

export const clampBottomPanelHeight = (
  currentHeight: number,
  delta: number,
  windowHeight: number
): number =>
  Math.max(BOTTOM_PANEL_DEFAULT_HEIGHT, Math.min(windowHeight - 34, currentHeight + delta))

export function dispatchMaxSizeLayoutRemeasure() {
  window.dispatchEvent(new Event(MAX_SIZE_LAYOUT_REMEASURE_EVENT))
}

const SYSTEM_ROUTE_TAB_IDS: Record<string, string> = {
  '/': 'tab-home',
  '/settings': 'tab-settings',
  '/agent-management': 'tab-agent-management',
  '/qappdesign': 'tab-design',
  '/model': 'tab-model'
}

export const resolveTabIdForCurrentRoute = (
  currentRoute: string,
  pathname: string,
  search: string,
  openTabs: TabItem[]
): string | null => {
  if (isAgentManagementRoute(pathname)) return 'tab-agent-management'
  const canonicalRoute = normalizeProjectCanvasRoutePath(currentRoute)
  const matchedTab = openTabs.find((tab) => resolveTabRoutePath(tab) === canonicalRoute)
  if (matchedTab) {
    return matchedTab.id
  }

  if (isProjectCanvasRoutePath(pathname)) {
    return new URLSearchParams(search).get('id')
  }

  return SYSTEM_ROUTE_TAB_IDS[pathname] ?? null
}

export const shouldAutoCloseProjectSidePanel = (
  hasEnteredProjectTab: boolean,
  isProjectTab: boolean,
  activeSidePanel: string | null,
  hasProjectEntrySidePanelIntent = false
): boolean =>
  isProjectTab &&
  !hasEnteredProjectTab &&
  activeSidePanel !== null &&
  !hasProjectEntrySidePanelIntent

export const resolveStartupRouteTarget = (
  lastRoutePath: string,
  currentRoute: string,
  fallbackRoutePath = ''
): string | null => {
  if (isAgentManagementRoute(currentRoute)) return null
  const normalizedSavedRoute = normalizeProjectCanvasRoutePath(lastRoutePath)
  const normalizedCurrentRoute = normalizeProjectCanvasRoutePath(currentRoute)
  const normalizedFallbackRoute = normalizeProjectCanvasRoutePath(fallbackRoutePath)
  const restoreRoute =
    normalizedSavedRoute && normalizedSavedRoute !== '/'
      ? normalizedSavedRoute
      : normalizedFallbackRoute

  if (!restoreRoute || restoreRoute === '/' || restoreRoute === normalizedCurrentRoute) {
    return null
  }

  return restoreRoute
}

export const resolveStartupFallbackRoutePath = (
  activeTabId: string,
  openTabs: TabItem[]
): string => {
  const activeTab = openTabs.find((tab) => tab.id === activeTabId)
  return resolveTabRoutePath(activeTab ?? { id: activeTabId })
}

export const shouldPersistCurrentRoute = (
  pendingStartupRoutePath: string | null,
  currentRoute: string
): boolean => {
  if (!pendingStartupRoutePath) {
    return true
  }

  return normalizeProjectCanvasRoutePath(currentRoute) === pendingStartupRoutePath
}

export const resolveHashRoutePath = (hash: string): string => {
  const routePath = hash.replace(/^#/, '').trim()
  if (!routePath) {
    return '/'
  }

  return normalizeProjectCanvasRoutePath(routePath.startsWith('/') ? routePath : `/${routePath}`)
}

export const scheduleStartupRestoreAfterHomePaint = (callback: () => void): (() => void) => {
  let cancelled = false
  let firstFrameId = 0
  let secondFrameId = 0
  let timerId = 0

  firstFrameId = window.requestAnimationFrame(() => {
    secondFrameId = window.requestAnimationFrame(() => {
      timerId = window.setTimeout(() => {
        if (!cancelled) {
          callback()
        }
      }, STARTUP_HOME_PAINT_DELAY_MS)
    })
  })

  return () => {
    cancelled = true
    window.cancelAnimationFrame(firstFrameId)
    window.cancelAnimationFrame(secondFrameId)
    window.clearTimeout(timerId)
  }
}

type ResizeDirection = 'side' | 'right' | 'bottom' | null

type MainAreaOverlayInsetsOptions = {
  sidePanelVisible: boolean
  sidePanelWidth: number
  rightPanelVisible: boolean
  rightPanelWidth: number
  bottomPanelVisible: boolean
  bottomPanelMaximized: boolean
  bottomPanelHeight: number
}

type BottomPanelOverlayBoundsOptions = {
  sidePanelVisible: boolean
  sidePanelWidth: number
  rightPanelVisible: boolean
  rightPanelWidth: number
  bottomPanelMaximized: boolean
  bottomPanelHeight: number
}

export function resolveMainAreaOverlayInsets({
  sidePanelVisible,
  sidePanelWidth,
  rightPanelVisible,
  rightPanelWidth,
  bottomPanelVisible,
  bottomPanelMaximized,
  bottomPanelHeight
}: MainAreaOverlayInsetsOptions) {
  return {
    top: 0,
    left: sidePanelVisible ? sidePanelWidth + LAYOUT_RESIZE_HANDLE_SIZE : 0,
    right: rightPanelVisible ? rightPanelWidth : 0,
    bottom:
      bottomPanelVisible && !bottomPanelMaximized
        ? bottomPanelHeight + LAYOUT_RESIZE_HANDLE_SIZE
        : 0
  }
}

export function resolveBottomPanelOverlayBounds({
  sidePanelVisible,
  sidePanelWidth,
  rightPanelVisible,
  rightPanelWidth,
  bottomPanelMaximized,
  bottomPanelHeight
}: BottomPanelOverlayBoundsOptions) {
  return {
    left: sidePanelVisible ? sidePanelWidth + LAYOUT_RESIZE_HANDLE_SIZE : 0,
    right: rightPanelVisible ? rightPanelWidth : 0,
    height: bottomPanelMaximized ? '100%' : bottomPanelHeight + LAYOUT_RESIZE_HANDLE_SIZE
  }
}

interface ResizeHandleProps {
  direction: 'horizontal' | 'vertical'
  onMouseDown: (e: React.MouseEvent) => void
}

const ResizeHandle: React.FC<ResizeHandleProps> = ({ direction, onMouseDown }) => {
  const isH = direction === 'horizontal'
  return (
    <Box
      data-workbench-sash={direction}
      onMouseDown={onMouseDown}
      sx={(theme) => ({
        [isH ? 'width' : 'height']: LAYOUT_RESIZE_HANDLE_SIZE,
        [isH ? 'minWidth' : 'minHeight']: LAYOUT_RESIZE_HANDLE_SIZE,
        cursor: isH ? 'col-resize' : 'row-resize',
        backgroundColor:
          theme.palette.mode === 'dark'
            ? theme.palette.background.default
            : theme.palette.background.paper,
        transition: 'background-color 0.15s ease',
        flexShrink: 0,
        zIndex: 10,
        position: 'relative',
        '&::before': {
          content: '""',
          position: 'absolute',
          [isH ? 'top' : 'left']: 0,
          [isH ? 'bottom' : 'right']: 0,
          [isH ? 'left' : 'top']: '50%',
          width: isH ? '1px' : '100%',
          height: isH ? '100%' : '1px',
          transform: isH ? 'translateX(-50%)' : 'translateY(-50%)',
          backgroundColor: theme.palette.divider,
          opacity: 0.7
        },
        '&:hover, &:active': {
          backgroundColor:
            theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)',
          '&::before': {
            backgroundColor: theme.palette.mode === 'dark' ? '#777' : '#b8c0d4',
            opacity: 1
          }
        }
      })}
    />
  )
}

const Layout: React.FC = () => {
  const dispatch = useAppDispatch()
  const activeSidePanel = useAppSelector((s) => s.layout.activeSidePanel)
  const projectEntrySidePanelIntent = useAppSelector((s) => s.layout.projectEntrySidePanelIntent)
  const bottomPanelRequested = useAppSelector((s) => s.layout.bottomPanelVisible)
  const bottomPanelMaximizedRequested = useAppSelector((s) => s.layout.bottomPanelMaximized)
  const rightPanelVisible = useAppSelector((s) => s.layout.rightPanelVisible)
  const lastRoutePath = useAppSelector((s) => s.layout.lastRoutePath)
  const activeTabId = useAppSelector((s) => s.layout.activeTabId)
  const openTabs = useAppSelector((s) => s.layout.openTabs)
  const startupRestorePending = useAppSelector((s) => s.layout.startupRestorePending)
  const startupRestoreSnapshot = useAppSelector((s) => s.layout.startupRestoreSnapshot)

  const navigate = useNavigate()
  const location = useLocation()
  // A saved terminal/log panel must not mount or hide this local-config overview.
  // Keep preferences intact for the project when the user returns.
  const managementRoute = isAgentManagementRoute(location.pathname)
  const bottomPanelVisible = !managementRoute && bottomPanelRequested
  const bottomPanelMaximized = !managementRoute && bottomPanelMaximizedRequested
  const currentRoute = `${location.pathname}${location.search}${location.hash}`
  const conversationOpenLayout = useExistingConversationLayout({
    activeTabId,
    openTabs,
    rightPanelVisible,
    bottomPanelVisible: bottomPanelRequested,
    bottomPanelMaximized: bottomPanelMaximizedRequested,
    startupRestorePending,
    route: currentRoute,
    dispatch,
    navigate
  })
  const { reconcileRouteTab } = conversationOpenLayout

  const hasRestoredRoute = useRef(false)
  const pendingStartupRoutePathRef = useRef(
    startupRestorePending
      ? null
      : resolveStartupRouteTarget(
          lastRoutePath,
          currentRoute,
          resolveStartupFallbackRoutePath(activeTabId, openTabs)
        )
  )
  useEffect(() => {
    if (hasRestoredRoute.current) {
      return undefined
    }

    // Explicit management deep links must not navigate through the saved project.
    // Restore its tab list first; the route-sync effect below materializes/activates
    // the management tab after the snapshot is applied, so it cannot be overwritten.
    if (managementRoute) {
      hasRestoredRoute.current = true
      pendingStartupRoutePathRef.current = null
      if (startupRestorePending) dispatch(completeStartupRestore())
      return undefined
    }

    if (startupRestorePending) {
      return scheduleStartupRestoreAfterHomePaint(() => {
        if (hasRestoredRoute.current) {
          return
        }

        hasRestoredRoute.current = true
        const startupFallbackRoutePath = startupRestoreSnapshot
          ? resolveStartupFallbackRoutePath(
              startupRestoreSnapshot.activeTabId,
              startupRestoreSnapshot.openTabs
            )
          : ''
        const startupRoutePath = resolveStartupRouteTarget(
          startupRestoreSnapshot?.lastRoutePath ?? '/',
          currentRoute,
          startupFallbackRoutePath
        )
        pendingStartupRoutePathRef.current = startupRoutePath

        if (startupRoutePath) {
          navigate(startupRoutePath, { replace: true })
          return
        }

        dispatch(completeStartupRestore())
      })
    }

    hasRestoredRoute.current = true
    const startupRoutePath = pendingStartupRoutePathRef.current
    if (startupRoutePath) {
      navigate(startupRoutePath, { replace: true })
    }
    return undefined
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!hasRestoredRoute.current) {
      return
    }

    if (!shouldPersistCurrentRoute(pendingStartupRoutePathRef.current, currentRoute)) {
      return
    }

    if (startupRestorePending) {
      dispatch(completeStartupRestore())
    }

    pendingStartupRoutePathRef.current = null
    dispatch(setLastRoutePath(normalizeProjectCanvasRoutePath(currentRoute)))
  }, [currentRoute, dispatch, startupRestorePending])

  useEffect(() => {
    if (!hasRestoredRoute.current || startupRestorePending) {
      return
    }

    const syncTimerId = window.setTimeout(() => {
      const hashRoutePath = resolveHashRoutePath(window.location.hash)
      if (hashRoutePath && hashRoutePath !== currentRoute) {
        navigate(hashRoutePath, { replace: true })
        return
      }

      if (isAgentManagementRoute(location.pathname)) {
        if (!openTabs.some((tab) => tab.id === 'tab-agent-management')) {
          reconcileRouteTab(currentRoute, 'tab-agent-management', () =>
            dispatch(
              openTab({
                id: 'tab-agent-management',
                label: 'Agent management',
                routePath: AGENT_MANAGEMENT_ROUTE_PATH,
                closable: true
              })
            )
          )
        } else if (activeTabId !== 'tab-agent-management') {
          reconcileRouteTab(currentRoute, 'tab-agent-management', () =>
            dispatch(setActiveTab('tab-agent-management'))
          )
        }
        return
      }

      const routeTabId = resolveTabIdForCurrentRoute(
        currentRoute,
        location.pathname,
        location.search,
        openTabs
      )
      if (routeTabId && routeTabId !== activeTabId) {
        reconcileRouteTab(currentRoute, routeTabId, () => dispatch(setActiveTab(routeTabId)))
      }
    }, ROUTE_TAB_SYNC_DELAY_MS)

    return () => {
      window.clearTimeout(syncTimerId)
    }
  }, [
    activeTabId,
    currentRoute,
    dispatch,
    location.pathname,
    location.search,
    navigate,
    openTabs,
    reconcileRouteTab,
    startupRestorePending
  ])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void prefetchPrimaryWorkspaceModules()
    }, 150)

    return () => window.clearTimeout(timer)
  }, [])

  // The Agent column has the largest lazy chunk, and its button only shows once a project tab is
  // open. Load the chunk then, in an idle moment, so opening the column does not wait for it.
  const hasProjectTab = openTabs.some((tab) => tab.id.startsWith('tab-project-'))
  useEffect(() => {
    if (!hasProjectTab) return
    const preload = () => {
      // A failure here is not shown: opening the column loads the chunk again and reports it.
      loadAgentWorkspace().catch(() => undefined)
    }
    if (typeof window.requestIdleCallback === 'function') {
      const handle = window.requestIdleCallback(preload, {
        timeout: AGENT_WORKSPACE_PRELOAD_TIMEOUT_MS
      })
      return () => window.cancelIdleCallback(handle)
    }
    const timer = window.setTimeout(preload, AGENT_WORKSPACE_PRELOAD_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [hasProjectTab])

  const activeTabIdRef = React.useRef(activeTabId)
  const openTabsRef = React.useRef(openTabs)
  useEffect(() => {
    activeTabIdRef.current = activeTabId
  }, [activeTabId])
  useEffect(() => {
    openTabsRef.current = openTabs
  }, [openTabs])

  useEffect(() => {
    const closeActiveTab = () => {
      const tabId = activeTabIdRef.current
      const tabs = openTabsRef.current
      if (!tabId) return
      const tab = tabs.find((t) => t.id === tabId)
      if (!tab || tab.closable === false) return
      const nextRoutePath = resolveRouteAfterTabClose(tabs, tabId, tabId)
      if (nextRoutePath) navigate(nextRoutePath)
      dispatch(closeTab(tabId))
    }

    const removeCloseTabListener = window.appEvents?.onCloseActiveTab(closeActiveTab)

    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'w') {
        e.preventDefault()
        closeActiveTab()
      }
    }
    window.addEventListener('keydown', handleKeyDown)

    return () => {
      removeCloseTabListener?.()
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [dispatch, navigate])

  const [sidePanelWidth, setSidePanelWidth] = useState(SIDE_PANEL_DEFAULT_WIDTH)
  const [bottomPanelHeight, setBottomPanelHeight] = useState(BOTTOM_PANEL_DEFAULT_HEIGHT)
  const [rightPanelWidth, setRightPanelWidth] = useState(RIGHT_PANEL_DEFAULT_WIDTH)

  const resizingRef = useRef<ResizeDirection>(null)
  const startPosRef = useRef(0)
  const startSizeRef = useRef(0)
  const pendingResizeSizeRef = useRef<number | null>(null)
  const resizeFrameRef = useRef<number | null>(null)
  // While the Agent column is dragged its width is written straight to the three elements that
  // depend on it, and committed to state once at the end: no React render per mouse move.
  const mainAreaElementRef = useRef<HTMLDivElement | null>(null)
  const rightPanelElementRef = useRef<HTMLDivElement | null>(null)
  const bottomPanelElementRef = useRef<HTMLDivElement | null>(null)
  const liveRightPanelWidthRef = useRef<number | null>(null)

  const writeLiveRightPanelWidth = useCallback((width: number | null) => {
    const rightPanel = rightPanelElementRef.current
    const mainArea = mainAreaElementRef.current
    const bottomPanel = bottomPanelElementRef.current
    if (width === null) {
      rightPanel?.style.removeProperty('width')
      rightPanel?.style.removeProperty('min-width')
      mainArea?.style.removeProperty('right')
      bottomPanel?.style.removeProperty('right')
      return
    }

    const px = `${width}px`
    if (rightPanel) {
      rightPanel.style.width = px
      rightPanel.style.minWidth = px
    }
    if (mainArea) {
      mainArea.style.right = px
    }
    if (bottomPanel) {
      bottomPanel.style.right = px
    }
  }, [])

  const applyPendingResizeSize = useCallback(() => {
    resizeFrameRef.current = null
    const dir = resizingRef.current
    const nextSize = pendingResizeSizeRef.current
    pendingResizeSizeRef.current = null
    if (!dir || nextSize === null) {
      return
    }

    if (dir === 'side') {
      setSidePanelWidth((previousWidth) => (previousWidth === nextSize ? previousWidth : nextSize))
    } else if (dir === 'right') {
      liveRightPanelWidthRef.current = nextSize
      writeLiveRightPanelWidth(nextSize)
    } else if (dir === 'bottom') {
      setBottomPanelHeight((previousHeight) =>
        previousHeight === nextSize ? previousHeight : nextSize
      )
    }
  }, [writeLiveRightPanelWidth])

  const scheduleResizeSizeUpdate = useCallback(
    (nextSize: number) => {
      if (pendingResizeSizeRef.current === nextSize && resizeFrameRef.current !== null) {
        return
      }

      pendingResizeSizeRef.current = nextSize
      if (resizeFrameRef.current !== null) {
        return
      }

      resizeFrameRef.current = window.requestAnimationFrame(applyPendingResizeSize)
    },
    [applyPendingResizeSize]
  )

  const finishResizeInteraction = useCallback(
    (options: { flush?: boolean } = {}) => {
      const dir = resizingRef.current
      if (!dir) {
        return
      }

      if (resizeFrameRef.current !== null) {
        window.cancelAnimationFrame(resizeFrameRef.current)
        resizeFrameRef.current = null
      }
      applyPendingResizeSize()
      resizingRef.current = null
      pendingResizeSizeRef.current = null
      if (dir === 'right') {
        const finalWidth = liveRightPanelWidthRef.current
        liveRightPanelWidthRef.current = null
        if (finalWidth !== null) {
          const commitWidth = () =>
            setRightPanelWidth((previousWidth) =>
              previousWidth === finalWidth ? previousWidth : finalWidth
            )
          // Commit before the inline width is dropped, so no frame shows the old width.
          if (options.flush === false) {
            commitWidth()
          } else {
            flushSync(commitWidth)
          }
        }
        writeLiveRightPanelWidth(null)
      }
      emitCanvasLayoutResizeInteraction(false)
    },
    [applyPendingResizeSize, writeLiveRightPanelWidth]
  )

  const handleMouseDown = useCallback(
    (dir: ResizeDirection) => (e: React.MouseEvent) => {
      if (!dir) {
        return
      }

      e.preventDefault()
      if (resizingRef.current) {
        // A press without a release seen in between: close the earlier drag first.
        finishResizeInteraction()
      }
      resizingRef.current = dir
      if (dir === 'side' || dir === 'right') {
        startPosRef.current = e.clientX
        startSizeRef.current = dir === 'side' ? sidePanelWidth : rightPanelWidth
      } else {
        startPosRef.current = e.clientY
        startSizeRef.current = bottomPanelHeight
      }
      emitCanvasLayoutResizeInteraction(true, dir)
    },
    [finishResizeInteraction, sidePanelWidth, rightPanelWidth, bottomPanelHeight]
  )

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      const dir = resizingRef.current
      if (!dir) return
      if (e.buttons === 0) {
        // The button was released where this window did not see the mouseup.
        finishResizeInteraction()
        return
      }

      if (dir === 'side') {
        const delta = e.clientX - startPosRef.current
        scheduleResizeSizeUpdate(clampSidePanelWidth(startSizeRef.current, delta))
      } else if (dir === 'right') {
        const delta = startPosRef.current - e.clientX
        scheduleResizeSizeUpdate(clampRightPanelWidth(startSizeRef.current, delta))
      } else if (dir === 'bottom') {
        const delta = startPosRef.current - e.clientY
        scheduleResizeSizeUpdate(
          clampBottomPanelHeight(startSizeRef.current, delta, window.innerHeight)
        )
      }
    }

    const handleMouseUp = () => finishResizeInteraction()
    const handleWindowBlur = () => finishResizeInteraction()
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
      window.removeEventListener('blur', handleWindowBlur)
      finishResizeInteraction({ flush: false })
    }
  }, [finishResizeInteraction, scheduleResizeSizeUpdate])

  const isProjectTab = activeTabId?.startsWith('tab-project-')
  const isProjectRoute = isProjectCanvasRoutePath(location.pathname)
  const hasEnteredProjectTabRef = useRef(false)

  useEffect(() => {
    if (!isProjectTab) {
      hasEnteredProjectTabRef.current = false
      return
    }

    const hasProjectEntrySidePanelIntent =
      projectEntrySidePanelIntent !== null && projectEntrySidePanelIntent === activeSidePanel

    if (
      shouldAutoCloseProjectSidePanel(
        hasEnteredProjectTabRef.current,
        Boolean(isProjectTab && isProjectRoute),
        activeSidePanel,
        hasProjectEntrySidePanelIntent
      )
    ) {
      dispatch(closeSidePanel())
    }
    if (projectEntrySidePanelIntent !== null && isProjectRoute) {
      dispatch(clearProjectEntrySidePanelIntent())
    }

    if (isProjectRoute) {
      hasEnteredProjectTabRef.current = true
    }
  }, [activeSidePanel, dispatch, isProjectRoute, isProjectTab, projectEntrySidePanelIntent])

  const effectSidePanel = isProjectTab && isProjectRoute ? activeSidePanel : null
  const rightPanelAllowed = isProjectTab && isProjectRoute && conversationOpenLayout.allowWorkspace
  const effectRightPanelVisible = rightPanelAllowed ? rightPanelVisible : false

  // The project whose Agent column holds KohakuTerrarium's page. Closing that column only hides
  // it: unmounting would end the page, with whatever was attached to its message box.
  const [pageProject, setPageProject] = useState<string | null>(null)
  const holdPage = useCallback((projectId: string, held: boolean) => {
    setPageProject((current) => (held ? projectId : current === projectId ? null : current))
  }, [])
  const rightPanelMounted =
    effectRightPanelVisible || (rightPanelAllowed && pageProject === activeTabId)

  // A hidden page must not keep the keyboard, or Enter would send a draft nobody sees.
  useLayoutEffect(() => {
    const focused = document.activeElement
    if (effectRightPanelVisible || !rightPanelElementRef.current?.contains(focused)) return
    ;(focused as HTMLElement).blur()
    window.focus()
  }, [effectRightPanelVisible])
  const sidePanelVisible = Boolean(effectSidePanel)
  const mainAreaInsets = resolveMainAreaOverlayInsets({
    sidePanelVisible,
    sidePanelWidth,
    rightPanelVisible: effectRightPanelVisible,
    rightPanelWidth,
    bottomPanelVisible,
    bottomPanelMaximized,
    bottomPanelHeight
  })
  const bottomPanelBounds = resolveBottomPanelOverlayBounds({
    sidePanelVisible,
    sidePanelWidth,
    rightPanelVisible: effectRightPanelVisible,
    rightPanelWidth,
    bottomPanelMaximized,
    bottomPanelHeight
  })

  useEffect(() => {
    const firstFrameId = window.requestAnimationFrame(dispatchMaxSizeLayoutRemeasure)
    const secondFrameId = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(dispatchMaxSizeLayoutRemeasure)
    })
    const settledTimerId = window.setTimeout(
      dispatchMaxSizeLayoutRemeasure,
      LAYOUT_RESIZE_REMEASURE_SETTLE_DELAY_MS
    )

    return () => {
      window.cancelAnimationFrame(firstFrameId)
      window.cancelAnimationFrame(secondFrameId)
      window.clearTimeout(settledTimerId)
    }
  }, [
    activeTabId,
    bottomPanelHeight,
    bottomPanelMaximized,
    bottomPanelVisible,
    effectRightPanelVisible,
    effectSidePanel,
    rightPanelWidth,
    sidePanelWidth
  ])

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        width: '100vw',
        overflow: 'hidden'
      }}
    >
      <MemoizedTitleBar />
      <MemoizedExistingConversationOpenStatus />

      <Box
        data-project-frame={isProjectRoute && isProjectTab ? '' : undefined}
        sx={(theme) => ({
          display: 'flex',
          flexDirection: 'row',
          flex: 1,
          overflow: 'hidden',
          minHeight: 0,
          '--workbench-seam': theme.palette.mode === 'dark' ? '#141416' : '#e3e6eb',
          '--workbench-outline':
            theme.palette.mode === 'dark' ? 'rgba(255,255,255,.085)' : 'rgba(28,34,48,.14)'
        })}
      >
        <MemoizedActivityBar />

        <Box sx={{ position: 'relative', flex: 1, overflow: 'hidden', minWidth: 0, minHeight: 0 }}>
          <Box
            ref={mainAreaElementRef}
            data-workbench-module="canvas"
            data-agent-open={effectRightPanelVisible || undefined}
            sx={{
              position: 'absolute',
              ...mainAreaInsets,
              display: bottomPanelMaximized ? 'none' : 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              minWidth: 0,
              minHeight: 0
            }}
          >
            <MainArea />
          </Box>

          {effectSidePanel && (
            <Box
              data-canvas-document-drop-bypass="side-panel"
              sx={{
                position: 'absolute',
                top: 0,
                left: 0,
                bottom: 0,
                zIndex: 30,
                display: 'flex',
                pointerEvents: 'auto'
              }}
            >
              <Suspense
                fallback={
                  <Box sx={{ width: sidePanelWidth, minWidth: sidePanelWidth, height: '100%' }} />
                }
              >
                <MemoizedSidePanel
                  key={activeTabId}
                  width={sidePanelWidth}
                  projectId={activeTabId}
                />
                <ResizeHandle direction="horizontal" onMouseDown={handleMouseDown('side')} />
              </Suspense>
            </Box>
          )}

          {bottomPanelVisible && (
            <Box
              ref={bottomPanelElementRef}
              data-agent-open={effectRightPanelVisible || undefined}
              data-canvas-document-drop-bypass="bottom-panel"
              sx={{
                position: 'absolute',
                left: bottomPanelBounds.left,
                right: bottomPanelBounds.right,
                bottom: 0,
                height: bottomPanelBounds.height,
                zIndex: 50,
                display: 'flex',
                flexDirection: 'column',
                pointerEvents: 'auto'
              }}
            >
              {!bottomPanelMaximized && (
                <ResizeHandle direction="vertical" onMouseDown={handleMouseDown('bottom')} />
              )}
              <Suspense
                fallback={
                  <Box
                    sx={{ flex: 1, height: bottomPanelMaximized ? '100%' : bottomPanelHeight }}
                  />
                }
              >
                <MemoizedBottomPanel height={bottomPanelMaximized ? '100%' : bottomPanelHeight} />
              </Suspense>
            </Box>
          )}

          {rightPanelMounted && (
            <Box
              ref={rightPanelElementRef}
              data-workbench-module="agent"
              data-canvas-document-drop-bypass="right-panel"
              sx={(theme) => ({
                width: rightPanelWidth,
                minWidth: rightPanelWidth,
                position: 'absolute',
                top: 0,
                right: 0,
                bottom: 0,
                zIndex: 40,
                display: 'flex',
                flexDirection: 'column',
                // Not `display: none`: the page would lose its width and lay itself out anew.
                visibility: effectRightPanelVisible ? 'visible' : 'hidden',
                boxSizing: 'border-box',
                backgroundColor: theme.palette.mode === 'dark' ? '#1b1b1d' : '#eaecf5',
                borderLeft: `1px solid ${theme.palette.divider}`,
                overflow: 'hidden',
                pointerEvents: 'auto'
              })}
            >
              <Box
                data-canvas-document-drop-bypass="right-panel-resize"
                onMouseDown={handleMouseDown('right')}
                sx={(theme) => ({
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  bottom: 0,
                  width: 10,
                  cursor: 'col-resize',
                  zIndex: 20,
                  backgroundColor: 'transparent',
                  transition: 'background-color 0.15s ease',
                  '&:hover': {
                    backgroundColor:
                      theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.04)'
                  }
                })}
              />
              <Suspense fallback={<AgentWorkspaceLoading />}>
                <MemoizedAgentWorkspace
                  key={activeTabId}
                  projectId={activeTabId}
                  projectName={openTabs.find((tab) => tab.id === activeTabId)?.label}
                  existingConversationOpen={conversationOpenLayout.workspaceAdapter}
                  onPageHeld={holdPage}
                />
              </Suspense>
            </Box>
          )}
        </Box>
      </Box>
    </Box>
  )
}

export default Layout
