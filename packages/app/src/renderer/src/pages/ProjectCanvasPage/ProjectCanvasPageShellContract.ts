import type React from 'react'

import type { CanvasWorkspaceView } from './canvasComfyViewState'
import type { CanvasHistoryStep, CanvasSetItemsWithHistory } from './canvasHistorySteps'
import type { CanvasTranslate } from './canvasTranslation'
import type { CanvasGroupSummary } from './groupMenuUtils'
import type { CanvasSaveOptions, CanvasTool } from './projectCanvasPageShared'
import type { AnnotationShape, CanvasGroup, CanvasGroupBranch, CanvasItem } from './types'

import type { CanvasGroupPlaybackState } from './useCanvasGroupPlayback'

export type ProjectCanvasPageTranslate = CanvasTranslate

export type ProjectCanvasViewportPoint = {
  x: number
  y: number
}

export type ProjectCanvasViewportSize = {
  width: number
  height: number
}

export type ProjectCanvasToolShortcutContextMenu = {
  x: number
  y: number
  toolKey: string
} | null

export type ProjectCanvasExportContextMenuPosition = {
  x: number
  y: number
}

export type ProjectCanvasToolbarTheme = {
  palette: {
    divider?: string
    mode?: string
    background: { paper: string }
    primary: { main: string }
    text: { primary: string }
    common: { white: string; black: string }
  }
}

type ProjectCanvasLooseRuntimeValue = ReturnType<typeof JSON.parse>

export type ProjectCanvasPageToolbarGroupTreeProps = {
  groupBranches: CanvasGroupBranch[]
  groupSummaries: CanvasGroupSummary[]
  exactSelectedGroup: CanvasGroup | null
  handleCreateGroupBranch: (nameDraft?: string) => CanvasGroupBranch
  handleDeleteGroupBranch: (branchId: string | null) => void
  handleFocusGroupBranch: (branchId: string | null) => void
  handleMoveGroupToBranch: (groupId: string, branchId: string | null) => void
  handleRenameGroup: (groupId: string, nextNameDraft: string) => void
  handleRenameGroupBranch: (branchId: string, nextNameDraft: string) => void
}

export type ProjectCanvasViewportCallbackRegistrar = (
  callback: (pos: ProjectCanvasViewportPoint, scale: number) => void
) => (() => void) | void

export type ProjectCanvasViewportInteractionCallbackRegistrar = (
  callback: (active: boolean) => void
) => (() => void) | void

/**
 * Every prop the top toolbar reads, and nothing else: the Shell forwards exactly these keys (see
 * PROJECT_CANVAS_TOOLBAR_FORWARDED_PROP_KEYS), so a page value the toolbar does not show cannot
 * re-render it. A prop the toolbar starts reading must be added here first.
 */
export type ProjectCanvasPageTopToolbarProps = ProjectCanvasPageToolbarGroupTreeProps & {
  alpha: (color: string, value: number) => string
  annoTool: AnnotationShape | string
  annotationColor: string
  annotationFillEnabled: boolean
  annotationStrokeWidth: number
  annotationToolbarBorderColor: string
  annotationToolbarHoverSurface: string
  annotationToolbarIdleSurface: string
  annotationToolbarMutedText: string
  annotationToolbarShadow: string
  annotationToolbarStrongText: string
  annotationToolbarSurface: string
  bgColor: string
  canPlayGroupSummary: (group: CanvasGroupSummary) => boolean
  /** Which of the canvas and the ComfyUI page fills the work area. */
  canvasView?: CanvasWorkspaceView
  clampStageScale: (value: number) => number
  closeExportMenus: () => void
  countLabel: string
  currentShortcut: string
  exportCtxMenuPos: ProjectCanvasExportContextMenuPosition | null
  exportMenuAnchor: HTMLElement | null
  exportSubmenuAnchor: HTMLElement | null
  exportSubmenuPlacement: 'left' | 'right'
  exportableItems: readonly unknown[]
  generationTraceRecentRecords: readonly unknown[]
  /**
   * Set by the Shell: the committed viewport, read when a handler runs. The page's stagePos,
   * stageScale, stageSize and scalePercent are not forwarded, so a pan or a zoom does not re-render
   * the toolbar; those props remain only as fallbacks for other hosts and tests.
   */
  getStageViewport?: () => {
    stagePos: ProjectCanvasViewportPoint
    stageScale: number
    stageSize: ProjectCanvasViewportSize | null | undefined
  }
  historySteps?: readonly CanvasHistoryStep[]
  jumpToHistoryStep?: (index: number) => void
  groupMenuAnchor: HTMLElement | null
  groupPlayback: CanvasGroupPlaybackState | null
  handleAutoArrangeGroup: (group: CanvasGroup) => void
  handleCloseExportContextMenu: () => void
  handleCloseExportSubmenu: () => void
  handleCloseGroupMenu: () => void
  handleDeleteGroup: (groupId: string) => void
  handleExportCanvasProjectFile: () => void | Promise<void>
  handleExportScopeWithFormat: (
    scope: 'scene' | 'selected-scene' | 'all-elements' | 'selected-elements',
    format: 'png' | 'jpeg' | 'svg'
  ) => void
  handleFitAll: () => void
  handleFocusGroup: (group: CanvasGroup) => void
  handleOpenCanvasTaggingDialog?: () => void
  handleOpenExportContextMenu: (position: ProjectCanvasExportContextMenuPosition) => void
  handleOpenExportMenu: (anchorEl: HTMLElement) => void
  handleOpenGenerationTraceHistory: () => void
  handleOpenGroupMenu: (anchorEl: HTMLElement) => void
  handleSaveCanvas: (options?: CanvasSaveOptions) => void | Promise<void>
  isSavingCanvasFile: boolean
  handleSaveCanvasAs: () => void | Promise<void>
  handleSaveCanvasAsFromContextMenu: () => void | Promise<void>
  handleToggleAnnotationFillMode: () => void
  handleToolbarImportClick: () => void
  hasSelectedTextItem: boolean
  isChineseUi: boolean
  isLightCanvasTheme: boolean
  items: CanvasItem[]
  linePickerAnchor: HTMLElement | null
  openClearConfirmDialog: () => void
  openExportSubmenu: (anchorEl: HTMLElement) => void
  pauseGroupPlayback: () => void
  /** The zoom chip label follows the viewport driver through these, without re-rendering. */
  registerViewportCallback?: ProjectCanvasViewportCallbackRegistrar
  registerViewportInteractionCallback?: ProjectCanvasViewportInteractionCallbackRegistrar
  resumeGroupPlayback: () => void
  scalePercent: number
  selectedExportableItems: readonly unknown[]
  selectedIds: Set<string>
  setAnnoTool: React.Dispatch<React.SetStateAction<AnnotationShape>>
  setAnnotationStrokeWidth: React.Dispatch<React.SetStateAction<number>>
  setBgColorPickerAnchor: React.Dispatch<React.SetStateAction<HTMLElement | null>>
  setCanvasView?: (view: CanvasWorkspaceView) => void
  setColorPickerAnchor: React.Dispatch<React.SetStateAction<HTMLElement | null>>
  /** Changes the items without a history step (the stroke width slider's live preview). */
  setItems: (updater: (prev: CanvasItem[]) => CanvasItem[]) => void
  setItemsWithHistory: CanvasSetItemsWithHistory
  setLinePickerAnchor: React.Dispatch<React.SetStateAction<HTMLElement | null>>
  setShapePickerAnchor: React.Dispatch<React.SetStateAction<HTMLElement | null>>
  setShortcutDialogOpen: React.Dispatch<React.SetStateAction<boolean>>
  setStagePos: React.Dispatch<React.SetStateAction<ProjectCanvasViewportPoint>>
  setStageScale: React.Dispatch<React.SetStateAction<number>>
  setStageScaleAroundViewportCenter: (scale: number) => void
  setTool: React.Dispatch<React.SetStateAction<CanvasTool>>
  setToolShortcutCtxMenu: React.Dispatch<React.SetStateAction<ProjectCanvasToolShortcutContextMenu>>
  setToolShortcutRecorded: React.Dispatch<React.SetStateAction<string>>
  shapePickerAnchor: HTMLElement | null
  showAnnotationFillToggle: boolean
  showAnnotationStrokeControl: boolean
  stagePos: ProjectCanvasViewportPoint
  stageScale: number
  stageSize: ProjectCanvasViewportSize | null
  startGroupPlayback: (group: CanvasGroupSummary) => void
  stopGroupPlayback: () => void
  t: CanvasTranslate
  theme: ProjectCanvasToolbarTheme
  tool: CanvasTool
  toolShortcutCtxMenu: ProjectCanvasToolShortcutContextMenu
  toolShortcutRecorded: string
  toolShortcuts: Record<string, string>
  updateToolShortcut: (toolKey: string, combo: string) => void
}

/**
 * Toolbar props the Shell does not take from the page. getStageViewport is the Shell's own getter;
 * the committed viewport (stagePos, stageScale, stageSize, scalePercent) changes on every pan and
 * zoom, and the toolbar reads it through that getter and the zoom chip's viewport callbacks.
 */
export const PROJECT_CANVAS_TOOLBAR_WITHHELD_PROP_KEYS = [
  'getStageViewport',
  'scalePercent',
  'stagePos',
  'stageScale',
  'stageSize'
] as const satisfies readonly (keyof ProjectCanvasPageTopToolbarProps)[]

export type ProjectCanvasPageToolbarForwardedPropKey = Exclude<
  keyof ProjectCanvasPageTopToolbarProps,
  (typeof PROJECT_CANVAS_TOOLBAR_WITHHELD_PROP_KEYS)[number]
>

// Checked against the props type in both directions: a toolbar prop missing here, or a key here
// that is not a toolbar prop, fails the typecheck.
const PROJECT_CANVAS_TOOLBAR_FORWARDED_PROP_KEY_SET = {
  alpha: true,
  annotationColor: true,
  annotationFillEnabled: true,
  annotationStrokeWidth: true,
  annotationToolbarBorderColor: true,
  annotationToolbarHoverSurface: true,
  annotationToolbarIdleSurface: true,
  annotationToolbarMutedText: true,
  annotationToolbarShadow: true,
  annotationToolbarStrongText: true,
  annotationToolbarSurface: true,
  annoTool: true,
  bgColor: true,
  canPlayGroupSummary: true,
  canvasView: true,
  clampStageScale: true,
  closeExportMenus: true,
  countLabel: true,
  currentShortcut: true,
  exactSelectedGroup: true,
  exportableItems: true,
  exportCtxMenuPos: true,
  exportMenuAnchor: true,
  exportSubmenuAnchor: true,
  exportSubmenuPlacement: true,
  generationTraceRecentRecords: true,
  groupBranches: true,
  groupMenuAnchor: true,
  groupPlayback: true,
  groupSummaries: true,
  handleAutoArrangeGroup: true,
  handleCloseExportContextMenu: true,
  handleCloseExportSubmenu: true,
  handleCloseGroupMenu: true,
  handleCreateGroupBranch: true,
  handleDeleteGroup: true,
  handleDeleteGroupBranch: true,
  handleExportCanvasProjectFile: true,
  handleExportScopeWithFormat: true,
  handleFitAll: true,
  handleFocusGroup: true,
  handleFocusGroupBranch: true,
  handleMoveGroupToBranch: true,
  handleOpenCanvasTaggingDialog: true,
  handleOpenExportContextMenu: true,
  handleOpenExportMenu: true,
  handleOpenGenerationTraceHistory: true,
  handleOpenGroupMenu: true,
  handleRenameGroup: true,
  handleRenameGroupBranch: true,
  handleSaveCanvas: true,
  handleSaveCanvasAs: true,
  handleSaveCanvasAsFromContextMenu: true,
  handleToggleAnnotationFillMode: true,
  handleToolbarImportClick: true,
  hasSelectedTextItem: true,
  historySteps: true,
  isChineseUi: true,
  isLightCanvasTheme: true,
  isSavingCanvasFile: true,
  items: true,
  jumpToHistoryStep: true,
  linePickerAnchor: true,
  openClearConfirmDialog: true,
  openExportSubmenu: true,
  pauseGroupPlayback: true,
  registerViewportCallback: true,
  registerViewportInteractionCallback: true,
  resumeGroupPlayback: true,
  selectedExportableItems: true,
  selectedIds: true,
  setAnnotationStrokeWidth: true,
  setAnnoTool: true,
  setBgColorPickerAnchor: true,
  setCanvasView: true,
  setColorPickerAnchor: true,
  setItems: true,
  setItemsWithHistory: true,
  setLinePickerAnchor: true,
  setShapePickerAnchor: true,
  setShortcutDialogOpen: true,
  setStagePos: true,
  setStageScale: true,
  setStageScaleAroundViewportCenter: true,
  setTool: true,
  setToolShortcutCtxMenu: true,
  setToolShortcutRecorded: true,
  shapePickerAnchor: true,
  showAnnotationFillToggle: true,
  showAnnotationStrokeControl: true,
  startGroupPlayback: true,
  stopGroupPlayback: true,
  t: true,
  theme: true,
  tool: true,
  toolShortcutCtxMenu: true,
  toolShortcutRecorded: true,
  toolShortcuts: true,
  updateToolShortcut: true
} satisfies Record<ProjectCanvasPageToolbarForwardedPropKey, true>

/** The page props the Shell hands the top toolbar (an allow-list; see the props type). */
export const PROJECT_CANVAS_TOOLBAR_FORWARDED_PROP_KEYS = Object.keys(
  PROJECT_CANVAS_TOOLBAR_FORWARDED_PROP_KEY_SET
) as ProjectCanvasPageToolbarForwardedPropKey[]

export type ProjectCanvasPageShellRuntimeProps = Record<string, ProjectCanvasLooseRuntimeValue>
