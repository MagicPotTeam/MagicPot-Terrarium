import React from 'react'
import { Box, Divider, MenuItem, MenuList, Popover, Typography } from '@mui/material'
import { alpha } from '@mui/material/styles'
import AddBoxOutlinedIcon from '@mui/icons-material/AddBoxOutlined'
import AddPhotoAlternateIcon from '@mui/icons-material/AddPhotoAlternate'
import AppsIcon from '@mui/icons-material/Apps'
import ArrowRightAltIcon from '@mui/icons-material/ArrowRightAlt'
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome'
import BrushIcon from '@mui/icons-material/Brush'
import CodeIcon from '@mui/icons-material/Code'
import CropIcon from '@mui/icons-material/Crop'
import CropSquareIcon from '@mui/icons-material/CropSquare'
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline'
import EditOutlinedIcon from '@mui/icons-material/EditOutlined'
import FlipToFrontIcon from '@mui/icons-material/FlipToFront'
import FolderOpenIcon from '@mui/icons-material/FolderOpen'
import HistoryIcon from '@mui/icons-material/History'
import InsertDriveFileOutlinedIcon from '@mui/icons-material/InsertDriveFileOutlined'
import LayersClearIcon from '@mui/icons-material/LayersClear'
import MovieOutlinedIcon from '@mui/icons-material/MovieOutlined'
import OpenWithIcon from '@mui/icons-material/OpenWith'
import PaletteIcon from '@mui/icons-material/Palette'
import SmartToyIcon from '@mui/icons-material/SmartToy'
import TextFieldsIcon from '@mui/icons-material/TextFields'
import TransformIcon from '@mui/icons-material/Transform'
import ViewInArIcon from '@mui/icons-material/ViewInAr'

import type { CanvasHistoryStep, CanvasHistoryStepKind } from './canvasHistorySteps'
import type { CanvasTranslate, CanvasTranslationKey } from './canvasTranslation'

const HISTORY_ROW_HEIGHT = 28
const HISTORY_LIST_MAX_HEIGHT = 360

type HistoryStepPresentation = {
  icon: typeof HistoryIcon
  labelKey: CanvasTranslationKey
  fallback: string
}

const HISTORY_STEP_PRESENTATION: Record<CanvasHistoryStepKind, HistoryStepPresentation> = {
  open: { icon: FolderOpenIcon, labelKey: 'canvas.history_step_open', fallback: 'Open' },
  earlier: {
    icon: HistoryIcon,
    labelKey: 'canvas.history_step_earlier',
    fallback: 'Earlier steps'
  },
  'add-image': {
    icon: AddPhotoAlternateIcon,
    labelKey: 'canvas.history_step_add_image',
    fallback: 'Add image'
  },
  'add-text': {
    icon: TextFieldsIcon,
    labelKey: 'canvas.history_step_add_text',
    fallback: 'Add text'
  },
  'add-brush': { icon: BrushIcon, labelKey: 'canvas.history_step_add_brush', fallback: 'Brush' },
  'add-shape': {
    icon: CropSquareIcon,
    labelKey: 'canvas.history_step_add_shape',
    fallback: 'Add shape'
  },
  'add-arrow': {
    icon: ArrowRightAltIcon,
    labelKey: 'canvas.history_step_add_arrow',
    fallback: 'Add arrow'
  },
  'add-line': {
    icon: ArrowRightAltIcon,
    labelKey: 'canvas.history_step_add_line',
    fallback: 'Add line'
  },
  'add-video': {
    icon: MovieOutlinedIcon,
    labelKey: 'canvas.history_step_add_video',
    fallback: 'Add video'
  },
  'add-model3d': {
    icon: ViewInArIcon,
    labelKey: 'canvas.history_step_add_model3d',
    fallback: 'Add 3D model'
  },
  'add-html': { icon: CodeIcon, labelKey: 'canvas.history_step_add_html', fallback: 'Add HTML' },
  'add-file': {
    icon: InsertDriveFileOutlinedIcon,
    labelKey: 'canvas.history_step_add_file',
    fallback: 'Add file'
  },
  add: { icon: AddBoxOutlinedIcon, labelKey: 'canvas.history_step_add', fallback: 'Add items' },
  delete: { icon: DeleteOutlineIcon, labelKey: 'canvas.history_step_delete', fallback: 'Delete' },
  clear: { icon: LayersClearIcon, labelKey: 'canvas.history_step_clear', fallback: 'Clear canvas' },
  move: { icon: OpenWithIcon, labelKey: 'canvas.history_step_move', fallback: 'Move' },
  transform: {
    icon: TransformIcon,
    labelKey: 'canvas.history_step_transform',
    fallback: 'Free transform'
  },
  crop: { icon: CropIcon, labelKey: 'canvas.history_step_crop', fallback: 'Crop' },
  order: { icon: FlipToFrontIcon, labelKey: 'canvas.history_step_order', fallback: 'Arrange' },
  style: { icon: PaletteIcon, labelKey: 'canvas.history_step_style', fallback: 'Style' },
  edit: { icon: EditOutlinedIcon, labelKey: 'canvas.history_step_edit', fallback: 'Edit' },
  ai: { icon: AutoAwesomeIcon, labelKey: 'canvas.history_step_ai', fallback: 'AI result' },
  agent: { icon: SmartToyIcon, labelKey: 'canvas.history_step_agent', fallback: 'Agent edit' },
  'quick-app': {
    icon: AppsIcon,
    labelKey: 'canvas.history_step_quick_app',
    fallback: 'Quick app result'
  }
}

function formatHistoryStepTime(t: CanvasTranslate, at: number | undefined, now: number) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return null
  const minutes = Math.floor(Math.max(0, now - at) / 60_000)
  if (minutes < 1) return String(t('canvas.history_time_just_now', { defaultValue: 'Just now' }))
  if (minutes < 60) {
    return String(
      t('canvas.history_time_minutes', { count: minutes, defaultValue: '{{count}} min ago' })
    )
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return String(t('canvas.history_time_hours', { count: hours, defaultValue: '{{count}} h ago' }))
  }
  return String(
    t('canvas.history_time_days', {
      count: Math.floor(hours / 24),
      defaultValue: '{{count}} d ago'
    })
  )
}

type ProjectCanvasHistoryPanelProps = {
  anchorEl: HTMLElement | null
  open: boolean
  onClose: () => void
  /** Rows oldest first: historySteps from the runtime state. */
  steps: readonly CanvasHistoryStep[]
  /** Moves the canvas to the state of one row, as repeated undo or redo would. */
  onJump: (index: number) => void
  t: CanvasTranslate
}

/**
 * The canvas undo history as a list of steps, like the History panel of an
 * image editor: the oldest state at the top, the current state highlighted,
 * undone steps dimmed below it. Clicking a row, or Enter on it, jumps there;
 * the arrow keys move between rows.
 */
export default function ProjectCanvasHistoryPanel({
  anchorEl,
  open,
  onClose,
  steps,
  onJump,
  t
}: ProjectCanvasHistoryPanelProps) {
  // Relative times are read when the panel opens, not on every render.
  const [now, setNow] = React.useState(() => Date.now())
  const currentRowRef = React.useRef<HTMLLIElement | null>(null)
  const title = String(t('canvas.history_panel_title', { defaultValue: 'History' }))
  const editCount = Math.max(0, steps.length - 1)

  return (
    <Popover
      open={open}
      anchorEl={anchorEl}
      onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{
        paper: {
          sx: (theme) => ({
            mt: 1,
            width: 260,
            maxWidth: 'calc(100vw - 32px)',
            borderRadius: 2,
            overflow: 'hidden',
            border: `1px solid ${alpha(theme.palette.divider, 0.9)}`,
            backgroundColor:
              theme.palette.mode === 'dark'
                ? alpha(theme.palette.background.paper, 0.96)
                : alpha(theme.palette.background.paper, 0.98),
            boxShadow: '0 18px 42px rgba(15, 23, 42, 0.28)',
            backdropFilter: 'blur(12px)'
          })
        },
        transition: {
          onEnter: () => setNow(Date.now()),
          onEntered: () => currentRowRef.current?.scrollIntoView?.({ block: 'nearest' })
        }
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.25, height: 32 }}>
        <HistoryIcon sx={{ fontSize: 16, color: 'text.secondary' }} />
        <Typography variant="subtitle2" sx={{ fontWeight: 700, fontSize: 12 }}>
          {title}
        </Typography>
        <Box sx={{ flex: 1 }} />
        <Typography variant="caption" color="text.secondary" sx={{ fontSize: 11 }}>
          {String(t('canvas.history_panel_count', { count: editCount }))}
        </Typography>
      </Box>
      <Divider />
      <MenuList
        autoFocusItem={open}
        variant="selectedMenu"
        aria-label={title}
        sx={{ maxHeight: HISTORY_LIST_MAX_HEIGHT, overflowY: 'auto', py: 0.5 }}
      >
        {steps.map((step) => {
          const presentation =
            HISTORY_STEP_PRESENTATION[step.kind] ?? HISTORY_STEP_PRESENTATION.edit
          const StepIcon = presentation.icon
          const isCurrent = step.state === 'current'
          const name =
            step.label || String(t(presentation.labelKey, { defaultValue: presentation.fallback }))
          const time = formatHistoryStepTime(t, step.at, now)
          return (
            <MenuItem
              key={step.index}
              ref={isCurrent ? currentRowRef : undefined}
              selected={isCurrent}
              aria-current={isCurrent ? 'step' : undefined}
              data-history-step={step.index}
              data-history-state={step.state}
              onClick={() => {
                if (!isCurrent) onJump(step.index)
              }}
              sx={{
                height: HISTORY_ROW_HEIGHT,
                minHeight: HISTORY_ROW_HEIGHT,
                px: 1.25,
                gap: 1,
                // Undone steps stay listed, dimmed, until a new edit drops them.
                opacity: step.state === 'future' ? 0.45 : 1
              }}
            >
              <StepIcon sx={{ fontSize: 16, flexShrink: 0 }} />
              <Typography noWrap sx={{ flex: 1, minWidth: 0, fontSize: 12 }}>
                {name}
              </Typography>
              {time && (
                <Typography
                  component="span"
                  sx={{ flexShrink: 0, fontSize: 11, color: 'text.secondary' }}
                >
                  {time}
                </Typography>
              )}
            </MenuItem>
          )
        })}
      </MenuList>
    </Popover>
  )
}
