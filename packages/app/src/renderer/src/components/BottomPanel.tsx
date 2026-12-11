import React, { useState, useRef, useEffect, useCallback, useId, useMemo } from 'react'
import { Box, IconButton, Tooltip, Typography, useTheme } from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import TerminalIcon from '@mui/icons-material/Terminal'
import ComfyIcon from '@mui/icons-material/Dvr'
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined'
import FullscreenIcon from '@mui/icons-material/Fullscreen'
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit'
import PlayArrowIcon from '@mui/icons-material/PlayArrow'
import StopIcon from '@mui/icons-material/Stop'
import ClearIcon from '@mui/icons-material/DeleteOutline'
import { useAppDispatch, useAppSelector } from '../store'
import {
  toggleBottomPanel,
  toggleBottomPanelMaximized,
  setBottomPanelTab
} from '../store/slices/layoutSlice'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { api } from '@renderer/utils/windowUtils'
import { useComfyProcessActions, useComfyProcessSelector } from '@renderer/store/hooks/comfyProcess'
import { useAppLogs } from '@renderer/hooks/useAppLogs'
import { normalizeLogBatch } from '@renderer/utils/logText'
import VirtualLogViewport from './VirtualLogViewport'
import { useStartComfyUI } from '@renderer/hooks/useStartComfyUI'
import type { CanvasTargetAssetMetadata } from '@shared/canvasTarget'
import type {
  DesignInspectionContextPack,
  DesignInspectionItemSummary,
  DesignInspectionSelectionBounds
} from '@shared/designInspection'

const ELEMENT_PANEL_MAX_RENDERED_CARDS = 60

/**
 * Element inspector copy for the current language, built once per `t` and passed to the
 * module-level builders below. Brand and format names (ID, Prompt ID, MIME, FPS, MagicPot,
 * Figma, PSD, PSB, SVG) read the same in every language.
 */
function buildElementPanelCopy(t: TFunction<'translation'>) {
  return {
    emptyTitle: t('bottom_panel.element.empty_title'),
    emptyDescription: t('bottom_panel.element.empty_description'),
    bounds: t('bottom_panel.element.bounds'),
    id: 'ID',
    type: t('bottom_panel.element.type'),
    originalFileName: t('bottom_panel.element.original_file_name'),
    localFileName: t('bottom_panel.element.local_file_name'),
    fileFormat: t('bottom_panel.element.file_format'),
    position: t('bottom_panel.element.position'),
    size: t('bottom_panel.element.size'),
    displayAspectRatio: t('bottom_panel.element.display_aspect_ratio'),
    layer: t('bottom_panel.element.layer'),
    source: t('bottom_panel.element.source'),
    sourceUrl: t('bottom_panel.element.source_url'),
    resourceKind: t('bottom_panel.element.resource_kind'),
    promptId: 'Prompt ID',
    sourceResolution: t('bottom_panel.element.source_resolution'),
    sourceAspectRatio: t('bottom_panel.element.source_aspect_ratio'),
    crop: t('bottom_panel.element.crop'),
    alphaChannel: t('bottom_panel.element.alpha_channel'),
    colorSpace: t('bottom_panel.element.color_space'),
    textureUsage: t('bottom_panel.element.texture_usage'),
    rotation: t('bottom_panel.element.rotation'),
    scale: t('bottom_panel.element.scale'),
    locked: t('bottom_panel.element.locked'),
    duration: t('bottom_panel.element.duration'),
    currentTime: t('bottom_panel.element.current_time'),
    fps: 'FPS',
    codec: t('bottom_panel.element.codec'),
    bitrate: t('bottom_panel.element.bitrate'),
    playing: t('bottom_panel.element.playing'),
    muted: t('bottom_panel.element.muted'),
    volume: t('bottom_panel.element.volume'),
    loop: t('bottom_panel.element.loop'),
    audioChannels: t('bottom_panel.element.audio_channels'),
    textures: t('bottom_panel.element.textures'),
    textureCount: t('bottom_panel.element.texture_count'),
    vertexCount: t('bottom_panel.element.vertex_count'),
    faceCount: t('bottom_panel.element.face_count'),
    materialCount: t('bottom_panel.element.material_count'),
    animationCount: t('bottom_panel.element.animation_count'),
    boneCount: t('bottom_panel.element.bone_count'),
    uvSetCount: t('bottom_panel.element.uv_set_count'),
    normalData: t('bottom_panel.element.normal_data'),
    tangentData: t('bottom_panel.element.tangent_data'),
    mimeType: 'MIME',
    previewText: t('bottom_panel.element.preview_text'),
    textContent: t('bottom_panel.element.text_content'),
    fontSize: t('bottom_panel.element.font_size'),
    fontFamily: t('bottom_panel.element.font_family'),
    fontWeight: t('bottom_panel.element.font_weight'),
    color: t('bottom_panel.element.color'),
    fillColor: t('bottom_panel.element.fill_color'),
    strokeColor: t('bottom_panel.element.stroke_color'),
    label: t('bottom_panel.element.label'),
    shape: t('bottom_panel.element.shape'),
    previewImageCount: t('bottom_panel.element.preview_image_count'),
    fileKind: t('bottom_panel.element.file_kind'),
    sizeBytes: t('bottom_panel.element.size_bytes'),
    editable: t('bottom_panel.element.editable'),
    interactive: t('bottom_panel.element.interactive'),
    none: t('bottom_panel.element.none'),
    yes: t('bottom_panel.element.yes'),
    no: t('bottom_panel.element.no'),
    noExtraInfo: t('bottom_panel.element.no_extra_info'),
    originMagicPotNative: 'MagicPot',
    originImportedFile: t('bottom_panel.element.origin_imported_file'),
    originExternal: t('bottom_panel.element.origin_external'),
    originFigma: 'Figma',
    originPsd: 'PSD',
    originPsb: 'PSB',
    originSvg: 'SVG',
    resourceRemoteUrl: t('bottom_panel.element.resource_remote_url'),
    resourceLocalPath: t('bottom_panel.element.resource_local_path'),
    resourceRelativePath: t('bottom_panel.element.resource_relative_path'),
    unknown: t('bottom_panel.element.unknown'),
    typeImage: t('bottom_panel.element.type_image'),
    typeVideo: t('bottom_panel.element.type_video'),
    typeFile: t('bottom_panel.element.type_file'),
    typeText: t('bottom_panel.element.type_text'),
    typeAnnotation: t('bottom_panel.element.type_annotation'),
    typeGroup: t('bottom_panel.element.type_group'),
    renderLimit: (total: number, shown: number): string =>
      t('bottom_panel.element.render_limit', { total, shown })
  }
}

type ElementPanelCopy = ReturnType<typeof buildElementPanelCopy>

type ElementInfoPayload = {
  canvasId?: string
  projectName?: string
  selectionCount: number
  structure: DesignInspectionContextPack | null
  assetMetadata: CanvasTargetAssetMetadata[]
  layerIndexByItemId?: Record<string, number>
}

type ElementInfoField = {
  label: string
  value: string
}

function formatMetric(value: number | undefined | null): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const rounded = Math.round(value * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, '')
}

function formatBounds(bounds: DesignInspectionSelectionBounds | null | undefined): string | null {
  if (!bounds) return null
  const x = formatMetric(bounds.x)
  const y = formatMetric(bounds.y)
  const width = formatMetric(bounds.width)
  const height = formatMetric(bounds.height)
  if (!x || !y || !width || !height) return null
  return `x: ${x}, y: ${y}, w: ${width}, h: ${height}`
}

function formatBoolean(
  value: boolean | undefined,
  yesLabel: string,
  noLabel: string
): string | null {
  if (typeof value !== 'boolean') return null
  return value ? yesLabel : noLabel
}

function formatBytes(sizeBytes: number | undefined): string | null {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) return null
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`
}

function truncateDisplayText(value: string | undefined, maxLength = 80): string | null {
  if (!value) return null
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized
}

function summarizeSourceUrl(sourceUrl: string | undefined): string | null {
  if (!sourceUrl) return null
  if (sourceUrl.startsWith('data:')) return 'data URL'
  if (sourceUrl.startsWith('blob:')) return 'blob URL'
  try {
    const parsed = new URL(sourceUrl)
    return parsed.pathname.split('/').pop() || parsed.host || sourceUrl
  } catch {
    return truncateDisplayText(sourceUrl, 64)
  }
}

function withFallback(copy: ElementPanelCopy, value: string | null | undefined): string {
  return value && value.trim() ? value : copy.none
}

function createField(
  copy: ElementPanelCopy,
  label: string,
  value: string | null | undefined
): ElementInfoField {
  return { label, value: withFallback(copy, value) }
}

function normalizeDisplayString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed || null
}

function isRichMediaAssetType(type: string | undefined): type is 'image' | 'video' | 'model3d' {
  return type === 'image' || type === 'video' || type === 'model3d'
}

function formatResolution(width: unknown, height: unknown): string | null {
  const resolvedWidth =
    typeof width === 'number' && Number.isFinite(width) && width > 0 ? formatMetric(width) : null
  const resolvedHeight =
    typeof height === 'number' && Number.isFinite(height) && height > 0
      ? formatMetric(height)
      : null
  if (!resolvedWidth || !resolvedHeight) return null
  return `${resolvedWidth} x ${resolvedHeight}`
}

function formatAspectRatio(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  const normalized = formatMetric(value)
  return normalized ? `${normalized}:1` : null
}

function formatScale(scaleX: unknown, scaleY: unknown): string | null {
  const normalizedX = formatMetric(typeof scaleX === 'number' ? scaleX : null)
  const normalizedY = formatMetric(typeof scaleY === 'number' ? scaleY : null)
  if (!normalizedX || !normalizedY) return null
  return `x: ${normalizedX}, y: ${normalizedY}`
}

function formatDurationSeconds(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  const totalSeconds = Math.round(value)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

function formatVolume(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const normalized = Math.max(0, Math.min(1, value))
  return `${Math.round(normalized * 100)}%`
}

function formatBitrate(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  const normalized = formatMetric(value)
  return normalized ? `${normalized} kbps` : null
}

function formatResourceKind(copy: ElementPanelCopy, value: unknown): string | null {
  switch (value) {
    case 'data-url':
      return 'Data URL'
    case 'blob-url':
      return 'Blob URL'
    case 'remote-url':
      return copy.resourceRemoteUrl
    case 'local-path':
      return copy.resourceLocalPath
    case 'relative-path':
      return copy.resourceRelativePath
    case 'unknown':
      return copy.unknown
    default:
      return summarizeUnknownValue(copy, value)
  }
}

function summarizeUnknownValue(copy: ElementPanelCopy, value: unknown): string | null {
  if (value == null) return null
  if (typeof value === 'string') return truncateDisplayText(value, 120)
  if (typeof value === 'number') return formatMetric(value) ?? String(value)
  if (typeof value === 'boolean') return value ? copy.yes : copy.no
  if (Array.isArray(value)) {
    const parts = value
      .map((entry) => summarizeUnknownValue(copy, entry))
      .filter(Boolean) as string[]
    return parts.length > 0 ? parts.join(', ') : null
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, entryValue]) => {
        const summary = summarizeUnknownValue(copy, entryValue)
        return summary ? `${key}: ${summary}` : null
      })
      .filter(Boolean) as string[]
    return entries.length > 0 ? entries.join(', ') : null
  }
  return String(value)
}

function formatElementTypeLabel(copy: ElementPanelCopy, type: string | undefined): string {
  switch (type) {
    case 'image':
      return copy.typeImage
    case 'video':
      return copy.typeVideo
    case 'model3d':
      return '3D'
    case 'file':
      return copy.typeFile
    case 'text':
      return copy.typeText
    case 'annotation':
      return copy.typeAnnotation
    case 'html':
      return 'HTML'
    case 'group':
      return copy.typeGroup
    default:
      return type || copy.unknown
  }
}

function formatProvenanceLabel(copy: ElementPanelCopy, kind: string | undefined): string | null {
  switch (kind) {
    case 'magicpot-native':
      return copy.originMagicPotNative
    case 'imported-file':
      return copy.originImportedFile
    case 'external':
      return copy.originExternal
    case 'figma':
      return copy.originFigma
    case 'psd':
      return copy.originPsd
    case 'psb':
      return copy.originPsb
    case 'svg':
      return copy.originSvg
    default:
      return kind || null
  }
}

function summarizeProvenance(copy: ElementPanelCopy, provenance: unknown): string | null {
  if (!provenance || typeof provenance !== 'object') return null
  const record = provenance as Record<string, unknown>
  const parts = [
    formatProvenanceLabel(copy, typeof record.kind === 'string' ? record.kind : undefined),
    typeof record.sourceFileName === 'string' ? record.sourceFileName : null,
    typeof record.sourceNodeName === 'string' ? record.sourceNodeName : null,
    typeof record.sourceNodeId === 'string' ? `node: ${record.sourceNodeId}` : null,
    typeof record.sourceDocumentId === 'string' ? `doc: ${record.sourceDocumentId}` : null
  ].filter(Boolean) as string[]
  return parts.length > 0 ? parts.join(' / ') : null
}

function resolveElementFileNames(
  item: DesignInspectionItemSummary,
  assetMetadata?: CanvasTargetAssetMetadata
): {
  originalFileName: string | null
  localFileName: string | null
} {
  const extra = assetMetadata?.extra ?? {}
  const provenance = assetMetadata?.provenance ?? item.provenance
  const localFileName =
    normalizeDisplayString(extra.localFileName) ??
    normalizeDisplayString(assetMetadata?.fileName) ??
    normalizeDisplayString(item.fileName)
  const originalFileName =
    normalizeDisplayString(extra.originalFileName) ??
    normalizeDisplayString(
      provenance && typeof provenance === 'object'
        ? (provenance as Record<string, unknown>).sourceFileName
        : null
    ) ??
    localFileName

  return {
    originalFileName,
    localFileName: localFileName ?? originalFileName
  }
}

function pushField(
  fields: ElementInfoField[],
  label: string,
  value: string | null | undefined
): void {
  if (!value) return
  fields.push({ label, value })
}

function buildRichMediaElementFields(
  copy: ElementPanelCopy,
  item: DesignInspectionItemSummary,
  assetMetadata: CanvasTargetAssetMetadata | undefined,
  layerIndexByItemId?: Record<string, number>
): ElementInfoField[] {
  const extra = assetMetadata?.extra ?? {}
  const fileNames = resolveElementFileNames(item, assetMetadata)
  const layerIndex = layerIndexByItemId?.[item.id]
  const displayAspectRatio =
    typeof extra.displayAspectRatio === 'number' && Number.isFinite(extra.displayAspectRatio)
      ? extra.displayAspectRatio
      : item.width > 0 && item.height > 0
        ? item.width / item.height
        : null

  const commonFields = [
    createField(copy, copy.id, item.id),
    createField(copy, copy.type, formatElementTypeLabel(copy, assetMetadata?.type || item.type)),
    createField(copy, copy.originalFileName, fileNames.originalFileName),
    createField(copy, copy.localFileName, fileNames.localFileName),
    createField(copy, copy.fileFormat, summarizeUnknownValue(copy, extra.fileFormat)),
    createField(copy, copy.mimeType, assetMetadata?.mimeType || item.mimeType || null),
    createField(
      copy,
      copy.source,
      summarizeProvenance(copy, item.provenance ?? assetMetadata?.provenance)
    ),
    createField(copy, copy.sourceUrl, summarizeSourceUrl(assetMetadata?.sourceUrl)),
    createField(copy, copy.resourceKind, formatResourceKind(copy, extra.resourceKind)),
    createField(copy, copy.promptId, assetMetadata?.promptId || null),
    createField(
      copy,
      copy.position,
      `x: ${formatMetric(item.x) || '0'}, y: ${formatMetric(item.y) || '0'}`
    ),
    createField(
      copy,
      copy.size,
      `w: ${formatMetric(item.width) || '0'}, h: ${formatMetric(item.height) || '0'}`
    ),
    createField(copy, copy.displayAspectRatio, formatAspectRatio(displayAspectRatio)),
    createField(copy, copy.bounds, formatBounds(item.bounds)),
    createField(copy, copy.layer, layerIndex == null ? null : String(layerIndex)),
    createField(
      copy,
      copy.rotation,
      formatMetric(typeof extra.rotation === 'number' ? extra.rotation : null)
    ),
    createField(copy, copy.scale, formatScale(extra.scaleX, extra.scaleY)),
    createField(
      copy,
      copy.locked,
      formatBoolean(
        typeof extra.locked === 'boolean' ? extra.locked : item.locked,
        copy.yes,
        copy.no
      )
    ),
    createField(copy, copy.sizeBytes, formatBytes(assetMetadata?.sizeBytes))
  ]

  if (assetMetadata?.type === 'image' || item.type === 'image') {
    return [
      ...commonFields,
      createField(
        copy,
        copy.sourceResolution,
        formatResolution(extra.sourceWidth, extra.sourceHeight)
      ),
      createField(copy, copy.sourceAspectRatio, formatAspectRatio(extra.sourceAspectRatio)),
      createField(copy, copy.crop, summarizeUnknownValue(copy, extra.crop)),
      createField(
        copy,
        copy.alphaChannel,
        formatBoolean(extra.hasAlpha as boolean | undefined, copy.yes, copy.no)
      ),
      createField(copy, copy.colorSpace, summarizeUnknownValue(copy, extra.colorSpace)),
      createField(copy, copy.textureUsage, summarizeUnknownValue(copy, extra.textureUsage))
    ]
  }

  if (assetMetadata?.type === 'video' || item.type === 'video') {
    return [
      ...commonFields,
      createField(
        copy,
        copy.sourceResolution,
        formatResolution(extra.sourceWidth, extra.sourceHeight)
      ),
      createField(copy, copy.sourceAspectRatio, formatAspectRatio(extra.sourceAspectRatio)),
      createField(copy, copy.duration, formatDurationSeconds(extra.durationSeconds)),
      createField(copy, copy.currentTime, formatDurationSeconds(extra.currentTimeSeconds)),
      createField(copy, copy.fps, summarizeUnknownValue(copy, extra.fps)),
      createField(copy, copy.codec, summarizeUnknownValue(copy, extra.codec)),
      createField(copy, copy.bitrate, formatBitrate(extra.bitrateKbps)),
      createField(
        copy,
        copy.playing,
        formatBoolean(extra.playing as boolean | undefined, copy.yes, copy.no)
      ),
      createField(
        copy,
        copy.muted,
        formatBoolean(extra.muted as boolean | undefined, copy.yes, copy.no)
      ),
      createField(copy, copy.volume, formatVolume(extra.volume)),
      createField(
        copy,
        copy.loop,
        formatBoolean(extra.loop as boolean | undefined, copy.yes, copy.no)
      ),
      createField(copy, copy.colorSpace, summarizeUnknownValue(copy, extra.colorSpace)),
      createField(copy, copy.audioChannels, summarizeUnknownValue(copy, extra.audioChannels))
    ]
  }

  return [
    ...commonFields,
    createField(copy, copy.textureCount, summarizeUnknownValue(copy, extra.textureCount)),
    createField(
      copy,
      copy.textures,
      assetMetadata?.textures && assetMetadata.textures.length > 0
        ? assetMetadata.textures.join(', ')
        : null
    ),
    createField(copy, copy.vertexCount, summarizeUnknownValue(copy, extra.vertexCount)),
    createField(
      copy,
      copy.faceCount,
      summarizeUnknownValue(copy, extra.faceCount ?? extra.triangleCount)
    ),
    createField(copy, copy.materialCount, summarizeUnknownValue(copy, extra.materialCount)),
    createField(copy, copy.animationCount, summarizeUnknownValue(copy, extra.animationCount)),
    createField(copy, copy.boneCount, summarizeUnknownValue(copy, extra.boneCount)),
    createField(copy, copy.uvSetCount, summarizeUnknownValue(copy, extra.uvSetCount)),
    createField(
      copy,
      copy.normalData,
      formatBoolean(extra.normalData as boolean | undefined, copy.yes, copy.no)
    ),
    createField(
      copy,
      copy.tangentData,
      formatBoolean(extra.tangentData as boolean | undefined, copy.yes, copy.no)
    )
  ]
}

function buildElementFields(
  copy: ElementPanelCopy,
  item: DesignInspectionItemSummary,
  assetMetadata?: CanvasTargetAssetMetadata,
  layerIndexByItemId?: Record<string, number>
): ElementInfoField[] {
  const resolvedType = assetMetadata?.type || item.type
  if (isRichMediaAssetType(resolvedType)) {
    return buildRichMediaElementFields(copy, item, assetMetadata, layerIndexByItemId)
  }

  const fields: ElementInfoField[] = []
  const extra = assetMetadata?.extra ?? {}
  const fileNames = resolveElementFileNames(item, assetMetadata)
  const layerIndex = layerIndexByItemId?.[item.id]
  const hasFill = Boolean(item.fill)
  const hasStroke = Boolean(item.stroke)
  const fillLabel = hasFill && hasStroke ? copy.fillColor : copy.color
  const strokeLabel = hasFill && hasStroke ? copy.strokeColor : copy.color

  pushField(fields, copy.id, item.id)
  pushField(fields, copy.type, formatElementTypeLabel(copy, assetMetadata?.type || item.type))
  fields.push(createField(copy, copy.originalFileName, fileNames.originalFileName))
  fields.push(createField(copy, copy.localFileName, fileNames.localFileName))
  pushField(
    fields,
    copy.position,
    `x: ${formatMetric(item.x) || '0'}, y: ${formatMetric(item.y) || '0'}`
  )
  pushField(
    fields,
    copy.size,
    `w: ${formatMetric(item.width) || '0'}, h: ${formatMetric(item.height) || '0'}`
  )
  pushField(fields, copy.bounds, formatBounds(item.bounds))
  pushField(fields, copy.layer, layerIndex ? String(layerIndex) : null)
  pushField(
    fields,
    copy.source,
    summarizeProvenance(copy, item.provenance ?? assetMetadata?.provenance)
  )
  pushField(fields, copy.textContent, truncateDisplayText(item.textContent))
  pushField(
    fields,
    copy.previewText,
    truncateDisplayText(assetMetadata?.previewText || item.previewText, 120)
  )
  pushField(fields, copy.sourceUrl, summarizeSourceUrl(assetMetadata?.sourceUrl))
  pushField(fields, copy.promptId, assetMetadata?.promptId || null)
  pushField(fields, copy.mimeType, assetMetadata?.mimeType || item.mimeType || null)
  pushField(fields, copy.fileKind, assetMetadata?.fileKind || null)
  pushField(fields, copy.sizeBytes, formatBytes(assetMetadata?.sizeBytes))
  pushField(fields, copy.fontSize, formatMetric(item.fontSize))
  pushField(fields, copy.fontFamily, item.fontFamily || null)
  pushField(fields, copy.fontWeight, item.fontWeight || null)
  pushField(fields, fillLabel, item.fill || null)
  pushField(fields, strokeLabel, item.stroke || null)
  pushField(fields, copy.label, item.label || null)
  pushField(fields, copy.shape, item.shape || null)
  pushField(
    fields,
    copy.previewImageCount,
    typeof assetMetadata?.previewImageCount === 'number'
      ? String(assetMetadata.previewImageCount)
      : null
  )

  if (assetMetadata?.type === 'image') {
    pushField(fields, copy.crop, summarizeUnknownValue(copy, assetMetadata.extra?.crop))
  }

  if (assetMetadata?.type === 'video') {
    pushField(
      fields,
      copy.playing,
      formatBoolean(extra.playing as boolean | undefined, copy.yes, copy.no)
    )
    pushField(
      fields,
      copy.muted,
      formatBoolean(extra.muted as boolean | undefined, copy.yes, copy.no)
    )
    pushField(fields, copy.volume, summarizeUnknownValue(copy, extra.volume))
  }

  if (assetMetadata?.type === 'model3d') {
    pushField(
      fields,
      copy.textures,
      assetMetadata.textures && assetMetadata.textures.length > 0
        ? assetMetadata.textures.join(', ')
        : null
    )
  }

  if (assetMetadata?.type === 'file') {
    pushField(
      fields,
      copy.editable,
      formatBoolean(extra.editable as boolean | undefined, copy.yes, copy.no)
    )
  }

  if (assetMetadata?.type === 'html') {
    pushField(
      fields,
      copy.interactive,
      formatBoolean(extra.interactive as boolean | undefined, copy.yes, copy.no)
    )
  }

  return fields
}

function buildElementCardTitle(
  copy: ElementPanelCopy,
  item: DesignInspectionItemSummary,
  assetMetadata?: CanvasTargetAssetMetadata
): string {
  return (
    assetMetadata?.fileName ||
    item.fileName ||
    item.label ||
    truncateDisplayText(item.textContent, 40) ||
    formatElementTypeLabel(copy, assetMetadata?.type || item.type)
  )
}

const getConsolePalette = (mode: 'light' | 'dark') => ({
  background: mode === 'light' ? '#f8fafc' : '#1e1e1e',
  text: mode === 'light' ? '#1f2937' : '#cccccc',
  muted: mode === 'light' ? '#667085' : '#9ca3af',
  toolbarIcon: mode === 'light' ? '#667085' : '#6e7681',
  toolbarDisabled: mode === 'light' ? '#c0c8d2' : '#333',
  scrollbarTrack: mode === 'light' ? '#e5e7eb' : '#2a2a2a',
  scrollbarThumb: mode === 'light' ? '#c0c8d2' : '#555',
  scrollbarThumbHover: mode === 'light' ? '#a8b3c2' : '#777'
})

const getElementPanelPalette = (mode: 'light' | 'dark') => ({
  panelBg: mode === 'light' ? '#eef4ff' : '#111827',
  cardBg: mode === 'light' ? '#ffffff' : 'rgba(17,24,39,0.9)',
  cardBorder: mode === 'light' ? 'rgba(15,23,42,0.08)' : 'rgba(255,255,255,0.08)',
  title: mode === 'light' ? '#1f2937' : '#f3f4f6',
  body: mode === 'light' ? '#1f2937' : '#e5e7eb',
  muted: mode === 'light' ? '#667085' : '#9ca3af',
  accent: mode === 'light' ? '#2563eb' : '#60a5fa'
})

const ELEMENT_PANEL_CARD_MIN_WIDTH = 320
const ELEMENT_PANEL_FIELD_MIN_WIDTH = 220

const ElementInfoSectionTitle: React.FC<{ title: string }> = ({ title }) => (
  <Typography
    variant="subtitle2"
    sx={(theme) => {
      const palette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
      return {
        mb: 1,
        fontWeight: 700,
        color: palette.title,
        letterSpacing: 0.2
      }
    }}
  >
    {title}
  </Typography>
)

const ElementInfoFieldRow: React.FC<ElementInfoField> = ({ label, value }) => (
  <Box
    sx={{
      display: 'grid',
      gridTemplateColumns: {
        xs: 'minmax(0, 1fr)',
        sm: '104px minmax(0, 1fr)'
      },
      gap: 1,
      alignItems: 'start'
    }}
  >
    <Typography
      variant="caption"
      sx={(theme) => {
        const palette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
        return { color: palette.muted, lineHeight: 1.5 }
      }}
    >
      {label}
    </Typography>
    <Typography
      variant="body2"
      sx={(theme) => {
        const palette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
        return { color: palette.body, lineHeight: 1.5, wordBreak: 'break-word' }
      }}
    >
      {value}
    </Typography>
  </Box>
)

const ElementInfoCard: React.FC<{
  title: string
  subtitle?: string | null
  fields: ElementInfoField[]
  noExtraInfo: string
}> = ({ title, subtitle, fields, noExtraInfo }) => (
  <Box
    data-testid="element-info-card"
    sx={(theme) => {
      const palette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
      return {
        border: `1px solid ${palette.cardBorder}`,
        borderRadius: 2,
        background: palette.cardBg,
        p: 1.5
      }
    }}
  >
    <Box sx={{ mb: fields.length > 0 ? 1.25 : 0 }}>
      <Typography
        variant="body2"
        sx={(theme) => {
          const palette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
          return { color: palette.title, fontWeight: 700 }
        }}
      >
        {title}
      </Typography>
      {subtitle ? (
        <Typography
          variant="caption"
          sx={(theme) => {
            const palette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
            return { mt: 0.25, color: palette.accent, display: 'block' }
          }}
        >
          {subtitle}
        </Typography>
      ) : null}
    </Box>
    {fields.length > 0 ? (
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: `repeat(auto-fit, minmax(${ELEMENT_PANEL_FIELD_MIN_WIDTH}px, 1fr))`,
          gap: 0.75,
          alignItems: 'start'
        }}
      >
        {fields.map((field) => (
          <ElementInfoFieldRow key={`${field.label}-${field.value}`} {...field} />
        ))}
      </Box>
    ) : (
      <Typography
        variant="caption"
        sx={(theme) => {
          const palette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
          return { color: palette.muted }
        }}
      >
        {noExtraInfo}
      </Typography>
    )}
  </Box>
)

const TerminalPanel: React.FC = () => {
  const { t } = useTranslation()
  const theme = useTheme()
  const consolePalette = getConsolePalette(theme.palette.mode as 'light' | 'dark')
  const { lines, firstIndex, generation, clear } = useAppLogs()

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', px: 0.5, py: 0.2, minHeight: 24 }}>
        <Tooltip title={t('terminal.clear')}>
          <IconButton
            size="small"
            onClick={clear}
            aria-label={t('terminal.clear')}
            sx={{ p: 0.3, color: consolePalette.toolbarIcon, '&:hover': { color: '#f87171' } }}
          >
            <ClearIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
      </Box>
      <VirtualLogViewport
        lines={lines}
        firstIndex={firstIndex}
        generation={generation}
        label={t('terminal.terminal_log')}
        emptyText={t('terminal.empty_log')}
        style={{ background: consolePalette.background, color: consolePalette.text }}
      />
    </Box>
  )
}

const ComfyUIPanel: React.FC = () => {
  const { t } = useTranslation()
  const theme = useTheme()
  const consolePalette = getConsolePalette(theme.palette.mode as 'light' | 'dark')
  // Only the fields the panel shows: a log line replaces `output` and would re-render it anyway,
  // but this also keeps status-only changes (pid/isManaged) from re-reading the log.
  const output = useComfyProcessSelector((s) => s.output)
  const outputStart = useComfyProcessSelector((s) => s.outputStart)
  const outputGeneration = useComfyProcessSelector((s) => s.outputGeneration)
  const isRunning = useComfyProcessSelector((s) => s.isRunning)
  const pid = useComfyProcessSelector((s) => s.pid)
  const isManaged = useComfyProcessSelector((s) => s.isManaged)
  const { setIsRunning, addOutput, clearOutput } = useComfyProcessActions()
  // The reducer stores rows already normalised and bounded (marked by outputStart), so they are
  // shown as they are. Only pre-fix state without outputStart, which may survive renderer HMR,
  // is normalised and bounded again here.
  const lines = useMemo(
    () => (outputStart === undefined ? normalizeLogBatch(output) : output),
    [output, outputStart]
  )

  const { startComfyUI: handleStartServer } = useStartComfyUI()

  const handleStopServer = useCallback(async () => {
    addOutput(t('terminal.stopping_server'))
    try {
      await api().svcHyper.killSubProcess({ pid })
    } catch (error: unknown) {
      // The process may still be alive, so it stays marked as running and Stop can be retried.
      addOutput('ERROR> ' + (error instanceof Error ? error.message : String(error)))
      return
    }
    addOutput(t('terminal.server_stopped'))
    setIsRunning(false)
  }, [addOutput, t, pid, setIsRunning])

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'flex-end',
          gap: 0.3,
          px: 0.5,
          py: 0.2,
          minHeight: 24
        }}
      >
        {isRunning && (
          <Box sx={{ mr: 'auto', display: 'flex', alignItems: 'center', gap: 0.5, pl: 0.5 }}>
            <Box
              sx={{
                width: 6,
                height: 6,
                borderRadius: '50%',
                bgcolor: '#4ade80',
                animation: 'pulse 1.5s infinite',
                '@keyframes pulse': { '0%,100%': { opacity: 1 }, '50%': { opacity: 0.3 } }
              }}
            />
            <span style={{ fontSize: 11, color: '#4ade80' }}>
              {t('terminal.running', { defaultValue: 'Running' })}
            </span>
            {pid !== 0 && (
              <span style={{ fontSize: 11, color: consolePalette.toolbarIcon }}>PID:{pid}</span>
            )}
          </Box>
        )}
        <Tooltip title={t('terminal.btn_start')}>
          <span>
            <IconButton
              size="small"
              onClick={handleStartServer}
              disabled={isRunning}
              aria-label={t('terminal.btn_start')}
              sx={{
                p: 0.3,
                color: '#4ade80',
                '&.Mui-disabled': { color: consolePalette.toolbarDisabled }
              }}
            >
              <PlayArrowIcon sx={{ fontSize: 16 }} />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title={t('terminal.btn_stop')}>
          <span>
            <IconButton
              size="small"
              onClick={handleStopServer}
              disabled={!isRunning || !isManaged}
              aria-label={t('terminal.btn_stop')}
              sx={{
                p: 0.3,
                color: '#f87171',
                '&.Mui-disabled': { color: consolePalette.toolbarDisabled }
              }}
            >
              <StopIcon sx={{ fontSize: 16 }} />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title={t('terminal.clear')}>
          <IconButton
            size="small"
            onClick={clearOutput}
            aria-label={t('terminal.clear')}
            sx={{ p: 0.3, color: consolePalette.toolbarIcon, '&:hover': { color: '#f87171' } }}
          >
            <ClearIcon sx={{ fontSize: 14 }} />
          </IconButton>
        </Tooltip>
      </Box>
      <VirtualLogViewport
        lines={lines}
        firstIndex={outputStart}
        generation={outputGeneration}
        label={t('bottom_panel.comfyui_log')}
        emptyText={isRunning ? t('terminal.empty_log') : t('bottom_panel.comfyui_offline_empty')}
        style={{ background: consolePalette.background, color: consolePalette.text }}
      />
    </Box>
  )
}

const ElementInfoPanel: React.FC = () => {
  const { t } = useTranslation()
  const copy = useMemo(() => buildElementPanelCopy(t), [t])
  const theme = useTheme()
  const panelPalette = getElementPanelPalette(theme.palette.mode as 'light' | 'dark')
  const [payload, setPayload] = useState<ElementInfoPayload | null>(null)
  const outputRef = useRef<HTMLDivElement>(null)
  const assetMetadataById = useMemo(
    () => new Map((payload?.assetMetadata || []).map((item) => [item.itemId, item])),
    [payload?.assetMetadata]
  )
  const selectionSignature = useMemo(() => {
    const itemIds = payload?.structure?.selection.itemIds || []
    return `${payload?.canvasId || ''}:${itemIds.join('|')}`
  }, [payload?.canvasId, payload?.structure?.selection.itemIds])

  useEffect(() => {
    const handleSelectionInfo = (event: Event) => {
      setPayload((event as CustomEvent<ElementInfoPayload>).detail)
    }

    window.addEventListener('canvas:selection-info', handleSelectionInfo as EventListener)
    return () => {
      window.removeEventListener('canvas:selection-info', handleSelectionInfo as EventListener)
    }
  }, [])

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = 0
    }
  }, [selectionSignature])

  if (!payload || payload.selectionCount === 0 || !payload.structure) {
    return (
      <Box
        sx={{
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          p: 3,
          textAlign: 'center',
          color: panelPalette.muted
        }}
      >
        <Box>
          <Typography variant="subtitle1" sx={{ mb: 1, fontWeight: 700 }}>
            {copy.emptyTitle}
          </Typography>
          <Typography variant="body2" sx={{ color: panelPalette.muted }}>
            {copy.emptyDescription}
          </Typography>
        </Box>
      </Box>
    )
  }

  const selectionItems = payload.structure.selectionItems
  const visibleSelectionItems = selectionItems.slice(0, ELEMENT_PANEL_MAX_RENDERED_CARDS)
  const hiddenSelectionItemCount = Math.max(0, selectionItems.length - visibleSelectionItems.length)

  return (
    <Box
      ref={outputRef}
      sx={{
        flex: 1,
        p: 1.5,
        overflow: 'auto',
        background: panelPalette.panelBg,
        color: panelPalette.body
      }}
    >
      <Box sx={{ minWidth: 0 }}>
        {hiddenSelectionItemCount > 0 && (
          <Box
            data-testid="element-panel-render-limit"
            sx={{
              mb: 1,
              px: 1.25,
              py: 0.85,
              border: `1px solid ${panelPalette.cardBorder}`,
              borderRadius: 1,
              background: panelPalette.cardBg,
              color: panelPalette.muted
            }}
          >
            <Typography variant="caption" sx={{ color: 'inherit' }}>
              {copy.renderLimit(selectionItems.length, visibleSelectionItems.length)}
            </Typography>
          </Box>
        )}
        <Box
          sx={{
            display: 'grid',
            gridTemplateColumns: `repeat(auto-fit, minmax(${ELEMENT_PANEL_CARD_MIN_WIDTH}px, 1fr))`,
            gap: 1
          }}
        >
          {visibleSelectionItems.map((item) => {
            const assetMetadata = assetMetadataById.get(item.id)
            return (
              <ElementInfoCard
                key={item.id}
                title={buildElementCardTitle(copy, item, assetMetadata)}
                subtitle={formatElementTypeLabel(copy, assetMetadata?.type || item.type)}
                fields={buildElementFields(copy, item, assetMetadata, payload.layerIndexByItemId)}
                noExtraInfo={copy.noExtraInfo}
              />
            )
          })}
        </Box>
      </Box>
    </Box>
  )
}

const BOTTOM_PANEL_DEFAULT_HEIGHT = 220

type BottomTabId = 'terminal' | 'comfyui' | 'elements'

/** Tab strip keys that move focus (with wrap-around); Enter or Space then selects the tab. */
function nextBottomTabIndex(key: string, index: number, count: number): number | null {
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
      return null
  }
}

interface BottomPanelProps {
  height?: number | string
}

const BottomPanel: React.FC<BottomPanelProps> = ({ height = BOTTOM_PANEL_DEFAULT_HEIGHT }) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isLight = theme.palette.mode === 'light'
  const dispatch = useAppDispatch()
  const visible = useAppSelector((s) => s.layout.bottomPanelVisible)
  const activeTab = useAppSelector((s) => s.layout.bottomPanelActiveTab)
  const maximized = useAppSelector((s) => s.layout.bottomPanelMaximized)
  const idPrefix = useId()
  const tabPanelId = `${idPrefix}-panel`
  const getTabElementId = (id: BottomTabId): string => `${idPrefix}-tab-${id}`

  const bottomTabs: { id: BottomTabId; label: string; Icon: React.ElementType }[] = [
    { id: 'terminal', label: t('terminal.terminal_log'), Icon: TerminalIcon },
    { id: 'comfyui', label: 'ComfyUI', Icon: ComfyIcon },
    { id: 'elements', label: t('bottom_panel.element.tab_label'), Icon: InfoOutlinedIcon }
  ]
  // Roving tabIndex: only the selected tab is in the Tab order (the first one if none matches).
  const focusableTabId = bottomTabs.some((tab) => tab.id === activeTab)
    ? activeTab
    : bottomTabs[0].id

  // Manual activation: arrows move focus only, so passing over a tab does not mount its panel
  // (the Terminal panel opens a log subscription); Enter or Space selects the focused tab.
  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLElement>, index: number): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      dispatch(setBottomPanelTab(bottomTabs[index].id))
      return
    }
    const nextIndex = nextBottomTabIndex(event.key, index, bottomTabs.length)
    if (nextIndex === null) return
    event.preventDefault()
    const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]')
    tabs?.[nextIndex]?.focus()
  }

  return (
    <Box
      data-workbench-module="terminal"
      sx={(theme) => ({
        height,
        minHeight: height,
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        borderTop: `1px solid ${theme.palette.divider}`,
        backgroundColor: theme.palette.mode === 'light' ? '#edf2fb' : '#1e1e1e',
        flexShrink: 0,
        overflow: 'hidden'
      })}
    >
      <Box
        data-workbench-toolbar="terminal"
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          minHeight: 28,
          px: 0.5,
          borderBottom: `1px solid ${theme.palette.divider}`,
          backgroundColor: isLight ? '#e2e8f4' : '#181818'
        }}
      >
        <Box role="tablist" sx={{ display: 'flex', alignItems: 'center' }}>
          {bottomTabs.map((tab, index) => {
            const isActive = activeTab === tab.id
            return (
              <Box
                key={tab.id}
                id={getTabElementId(tab.id)}
                role="tab"
                tabIndex={tab.id === focusableTabId ? 0 : -1}
                aria-selected={isActive}
                aria-controls={isActive ? tabPanelId : undefined}
                onClick={() => dispatch(setBottomPanelTab(tab.id))}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 0.5,
                  px: 1,
                  py: 0.4,
                  cursor: 'pointer',
                  fontSize: 12,
                  fontWeight: isActive ? 600 : 400,
                  color: isActive
                    ? isLight
                      ? theme.palette.primary.main
                      : '#fff'
                    : theme.palette.text.secondary,
                  borderBottom: isActive
                    ? `2px solid ${isLight ? theme.palette.primary.main : '#007acc'}`
                    : '2px solid transparent',
                  backgroundColor: isActive && isLight ? 'rgba(255,255,255,0.55)' : 'transparent',
                  borderTopLeftRadius: 6,
                  borderTopRightRadius: 6,
                  userSelect: 'none',
                  '&:hover': { color: isLight ? theme.palette.text.primary : '#ccc' },
                  '&:focus-visible': {
                    outline: `2px solid ${theme.palette.primary.main}`,
                    outlineOffset: -2
                  }
                }}
              >
                {React.createElement(tab.Icon, { sx: { fontSize: 14 } })}
                <span>{tab.label}</span>
              </Box>
            )
          })}
        </Box>

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.2, pr: 0.5 }}>
          <Tooltip
            title={maximized ? t('titlebar.restore') : t('titlebar.maximize')}
            placement="top"
          >
            <IconButton
              size="small"
              onClick={() => dispatch(toggleBottomPanelMaximized())}
              sx={{
                p: 0.25,
                color: theme.palette.text.secondary,
                '&:hover': { color: theme.palette.text.primary }
              }}
            >
              {maximized ? (
                <FullscreenExitIcon sx={{ fontSize: 15 }} />
              ) : (
                <FullscreenIcon sx={{ fontSize: 15 }} />
              )}
            </IconButton>
          </Tooltip>
          <Tooltip title={t('titlebar.close')} placement="top">
            <IconButton
              size="small"
              onClick={() => dispatch(toggleBottomPanel())}
              sx={{ p: 0.25, color: theme.palette.text.secondary, '&:hover': { color: '#f87171' } }}
            >
              <CloseIcon sx={{ fontSize: 15 }} />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>

      <Box
        id={tabPanelId}
        role="tabpanel"
        aria-labelledby={getTabElementId(focusableTabId)}
        sx={{ flex: 1, overflow: 'hidden', minHeight: 0, display: 'flex', flexDirection: 'column' }}
      >
        {visible && activeTab === 'terminal' && <TerminalPanel />}
        {visible && activeTab === 'comfyui' && <ComfyUIPanel />}
        {activeTab === 'elements' && <ElementInfoPanel />}
      </Box>
    </Box>
  )
}

export default BottomPanel
