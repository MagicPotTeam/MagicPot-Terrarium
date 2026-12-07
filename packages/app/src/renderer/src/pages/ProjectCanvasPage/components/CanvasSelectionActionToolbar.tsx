import React from 'react'
import { Box, IconButton, Tooltip } from '@mui/material'
import DragIndicatorIcon from '@mui/icons-material/DragIndicator'
import ContentCopy from '@mui/icons-material/ContentCopy'
import Download from '@mui/icons-material/Download'
import SendRoundedIcon from '@mui/icons-material/SendRounded'
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutline'
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome'
import LayersOutlinedIcon from '@mui/icons-material/LayersOutlined'
import type { CanvasTranslate, CanvasTranslationKey } from '../canvasTranslation'
import type { CanvasItem } from '../types'

// English fallbacks for labels whose locale keys are missing; the locale files hold the real text.
const GROUP_LABEL = 'Group'
const DRAG_TOOLTIP = 'Drag selected items'
const COPY_TOOLTIP = 'Copy selected items'
const DOWNLOAD_TOOLTIP = 'Download selected items'

type ExactSelectedGroup = {
  id: string
  name: string
  bounds: { x: number; y: number; width: number; height: number }
  validItems: CanvasItem[]
}

type SelectionActionStackPosition = {
  left: number
  top: number
}

type CanvasSelectionActionToolbarProps = {
  exactSelectedGroup: ExactSelectedGroup | null
  selectedItems: CanvasItem[]
  canCreateGroupFromSelection: boolean
  selectionActionStackPosition: SelectionActionStackPosition
  stagePos: { x: number; y: number }
  stageScale: number
  groupCreateLabel?: string
  t: CanvasTranslate
  onDragSelectedItems: (items: CanvasItem[], dataTransfer: DataTransfer) => boolean | void
  onCopySelectedItems: (items: CanvasItem[]) => void
  onDownloadSelectedItems: (items: CanvasItem[], fileName: string) => void
  onSendSelectedItems: (anchor: HTMLElement, items: CanvasItem[]) => void
  onChatSelectedItems: (items: CanvasItem[]) => void
  onGenerateSelectedItems: (items: CanvasItem[]) => void
  onCreateGroupFromSelection: (anchor: HTMLElement) => void
}

const getLabel = (t: CanvasTranslate, key: CanvasTranslationKey, fallback: string): string => {
  const value = t(key, { defaultValue: fallback })
  return typeof value === 'string' ? value : fallback
}

type ToolbarActionButtonProps = {
  className: string
  title: string
  icon: React.ReactNode
  draggable?: boolean
  onDragStart?: (event: React.DragEvent<HTMLButtonElement>) => void
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
}
const stopToolbarPointerPropagation = (
  event:
    React.MouseEvent<HTMLElement> | React.PointerEvent<HTMLElement> | React.TouchEvent<HTMLElement>
) => {
  event.stopPropagation()
  event.nativeEvent.stopImmediatePropagation?.()
}

function getToolbarContainerSx(position: SelectionActionStackPosition) {
  return {
    position: 'absolute',
    left: position.left,
    top: position.top,
    transform: 'translate(-50%, 0)',
    display: 'flex',
    bgcolor: 'background.paper',
    borderRadius: 2,
    boxShadow: '0 4px 12px rgba(0,0,0,0.2)',
    border: '1px solid',
    borderColor: 'divider',
    pointerEvents: 'auto',
    zIndex: 130,
    p: 0.5,
    gap: 0.5
  } as const
}

function ToolbarActionButton({
  className,
  title,
  icon,
  draggable = false,
  onDragStart,
  onClick
}: ToolbarActionButtonProps) {
  return (
    <Tooltip title={title}>
      <IconButton
        className={className}
        size="small"
        draggable={draggable}
        onDragStart={onDragStart}
        onClick={onClick}
        sx={{
          borderRadius: 1,
          color: 'inherit',
          cursor: draggable ? 'default' : 'pointer',
          '&:hover': {
            backgroundColor: 'rgba(255,255,255,0.08)'
          },
          '&:active': draggable
            ? {
                cursor: 'default'
              }
            : undefined
        }}
      >
        {icon}
      </IconButton>
    </Tooltip>
  )
}

export default function CanvasSelectionActionToolbar({
  exactSelectedGroup,
  selectedItems,
  canCreateGroupFromSelection,
  selectionActionStackPosition,
  stagePos,
  stageScale,
  groupCreateLabel,
  t: providedT,
  onDragSelectedItems,
  onCopySelectedItems,
  onDownloadSelectedItems,
  onSendSelectedItems,
  onChatSelectedItems,
  onGenerateSelectedItems,
  onCreateGroupFromSelection
}: CanvasSelectionActionToolbarProps) {
  const t = providedT
  const dragLabel = getLabel(t, 'canvas.selection_drag_selected', DRAG_TOOLTIP)
  const copyLabel = getLabel(t, 'canvas.selection_copy_selected', COPY_TOOLTIP)
  const downloadLabel = getLabel(t, 'canvas.selection_download_selected', DOWNLOAD_TOOLTIP)
  const sendLabel = getLabel(t, 'canvas.action_send', 'Send')
  const chatLabel = getLabel(t, 'canvas.action_send_agent', 'Send selected items to Agent')
  const generateLabel = getLabel(
    t,
    'canvas.action_generate_from_selection',
    'Generate from selection'
  )
  const groupLabel = groupCreateLabel || getLabel(t, 'canvas.group_create_button', GROUP_LABEL)

  const toolbarItems = exactSelectedGroup?.validItems ?? selectedItems
  const toolbarFileName = exactSelectedGroup?.name ?? 'canvas-selection'
  const toolbarPosition = selectionActionStackPosition

  return (
    <Box
      className={exactSelectedGroup ? 'group-action-toolbar' : 'selection-action-stack'}
      sx={getToolbarContainerSx(toolbarPosition)}
      onPointerDownCapture={stopToolbarPointerPropagation}
      onMouseDownCapture={stopToolbarPointerPropagation}
      onTouchStartCapture={stopToolbarPointerPropagation}
    >
      <ToolbarActionButton
        className="drag-action-button"
        title={dragLabel}
        draggable
        onDragStart={(event) => {
          if (onDragSelectedItems(toolbarItems, event.dataTransfer) === false) {
            event.preventDefault()
          }
        }}
        icon={<DragIndicatorIcon fontSize="small" />}
      />
      <ToolbarActionButton
        className="copy-action-button"
        title={copyLabel}
        onClick={(event) => {
          event.stopPropagation()
          onCopySelectedItems(toolbarItems)
        }}
        icon={<ContentCopy fontSize="small" />}
      />
      <ToolbarActionButton
        className="download-action-button"
        title={downloadLabel}
        onClick={(event) => {
          event.stopPropagation()
          onDownloadSelectedItems(toolbarItems, toolbarFileName)
        }}
        icon={<Download fontSize="small" />}
      />
      <ToolbarActionButton
        className="send-action-button"
        title={sendLabel}
        onClick={(event) => {
          event.stopPropagation()
          onSendSelectedItems(event.currentTarget, toolbarItems)
        }}
        icon={<SendRoundedIcon fontSize="small" />}
      />
      <ToolbarActionButton
        className="generate-action-button"
        title={generateLabel}
        onClick={(event) => {
          event.stopPropagation()
          onGenerateSelectedItems(toolbarItems)
        }}
        icon={<AutoAwesomeIcon fontSize="small" />}
      />
      {!exactSelectedGroup && canCreateGroupFromSelection && (
        <ToolbarActionButton
          className="group-action-button"
          title={groupLabel}
          onClick={(event) => {
            event.stopPropagation()
            onCreateGroupFromSelection(event.currentTarget)
          }}
          icon={<LayersOutlinedIcon fontSize="small" />}
        />
      )}
      <ToolbarActionButton
        className="chat-action-button"
        title={chatLabel}
        onClick={(event) => {
          event.stopPropagation()
          onChatSelectedItems(toolbarItems)
        }}
        icon={<ChatBubbleOutlineIcon fontSize="small" />}
      />
    </Box>
  )
}
