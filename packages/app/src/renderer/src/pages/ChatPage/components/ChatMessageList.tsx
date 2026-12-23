/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable react-refresh/only-export-components */
import React from 'react'
import { createPortal } from 'react-dom'
import ChatReasoningBlock from './ChatReasoningBlock'
import ChatToolCalls from './ChatToolCalls'
import { resolveMessageReasoning } from '../chatReasoningDisplay'
import ThreadEventMessage from './ThreadEventMessage'
import { isEqual } from 'es-toolkit'
import {
  Box,
  TextField,
  Typography,
  Button,
  Menu,
  MenuItem,
  Divider,
  IconButton,
  Tooltip,
  CircularProgress,
  useTheme
} from '@mui/material'
import AddPhotoAlternateOutlinedIcon from '@mui/icons-material/AddPhotoAlternateOutlined'
import AutorenewIcon from '@mui/icons-material/Autorenew'
import EditIcon from '@mui/icons-material/Edit'
import DownloadIcon from '@mui/icons-material/Download'
import PlayArrowIcon from '@mui/icons-material/PlayArrow'
import DragIndicatorIcon from '@mui/icons-material/DragIndicator'
import TextFileIcon from '@mui/icons-material/ArticleOutlined'
import WordFileIcon from '@mui/icons-material/DescriptionOutlined'
import ArchiveFileIcon from '@mui/icons-material/FolderZipOutlined'
import PdfFileIcon from '@mui/icons-material/PictureAsPdfOutlined'
import Model3DIcon from '@mui/icons-material/ViewInAr'
import FileIcon from '@mui/icons-material/InsertDriveFile'
import PowerPointFileIcon from '@mui/icons-material/SlideshowOutlined'
import CollapseIcon from '@mui/icons-material/KeyboardArrowDown'
import ExpandIcon from '@mui/icons-material/KeyboardArrowRight'
import CloseIcon from '@mui/icons-material/Close'
import ImageIcon from '@mui/icons-material/Image'
import CopyDoneIcon from '@mui/icons-material/CheckCircleOutline'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import { useTranslation } from 'react-i18next'
import ChatTranscriptEmptyState from './ChatTranscriptEmptyState'
import type { TFunction } from 'i18next'
import ReactMarkdown, { type Components as MarkdownComponents } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { prism, vscDarkPlus } from 'react-syntax-highlighter/dist/esm/styles/prism'
import {
  ChatPrismLight,
  chatPrismNeedsAllLanguages,
  scheduleAllChatPrismLanguages,
  subscribeChatPrismLanguages
} from './chatPrismLanguages'
import { chatPrismRenderer } from './chatCodeRenderer'
import {
  STREAMING_MARKDOWN_SPLIT_MIN_LENGTH,
  splitStreamingMarkdownBlocks
} from './chatStreamingMarkdownBlocks'
import {
  ChatMessage,
  ChatAttachment
} from '../../QuickAppPage/QAppExecutePanel/qAppExecuteInputs/api/LLM'
import { type ChatSession } from '../chatStorage'
import { DEFAULT_CHAT_IMAGE_COUNT_LIMIT } from '@shared/llm/chatImageCountLimit'
import { assertExplicitUserImageCount } from '../chatExplicitImageCount'
import {
  assertNoUnverifiedPrimaryReports,
  isPrimaryReportFileDescriptor,
  isUnavailablePrimaryReportFile
} from '@shared/llm/unverifiedReport'
import { normalizeLocalMediaUrl, getDownloadFileNameFromUrl } from '../chatPageShared'
import { useReportBundleBindingRefused } from '../reportBundleRefusals'
import {
  buildAssistantReplyDownloadBaseName,
  extractAssistantReplyTextContent,
  type AssistantSidecarExportEntry,
  type AssistantReplyDownloadMode,
  resolveAssistantReplyDownloadMode,
  resolveAssistantSidecarExportEntries
} from '../chatReplyDownloadUtils'
import { getVisibleChatAttachments } from '../chatAttachmentVisibility'
import { useChatAttachmentRenderKeys } from '../useChatAttachmentRenderKeys'
import {
  setAgentAttachmentDragPayload,
  setAgentImageDragPayload,
  setAgentModel3DDragPayload,
  setAgentVideoDragPayload
} from '../chatDragData'
import { formatChatLoadingStatusProgress, type ChatLoadingStatus } from '../chatLoadingStatus'
import {
  buildFileMetaLabel,
  detectDisplayFileKind,
  getFileBadgeText
} from '@renderer/utils/fileDisplay'
import { useMessage } from '@renderer/hooks/useMessage'
import { api } from '@renderer/utils/windowUtils'
import { getDroppedLocalImageContent } from '@renderer/utils/droppedImageUtils'
import { DccBridgeTarget, isSupportedDccBridgeModelSourceFormat } from '@shared/api/svcDccBridge'
import type { ManagedMediaDerivativeMaxEdge, ManagedMediaSvc } from '@shared/api/svcManagedMedia'
import { normalizeMediaReference, type MediaReference } from '@shared/mediaReference'
import { alpha, keyframes, type SxProps, type Theme } from '@mui/material/styles'
import {
  getAgentColumnTokens,
  type AgentColumnTokens
} from '@renderer/components/agentColumnTokens'
import {
  ensureCachedChatImageDerivative,
  getChatImageDerivativeCacheKey,
  invalidateCachedChatImageDerivative
} from '../chatImageDerivativeScheduler'

export {
  ensureCachedChatImageDerivative,
  getChatImageDerivativeCacheSizeForTests,
  resetChatImageDerivativeCacheForTests
} from '../chatImageDerivativeScheduler'

/**
 * Command cards that keep their place in the transcript: they follow the message with the index
 * `after - 1` (0: they come before the first message).
 */
export type ChatAnchoredTailGroup = { after: number; node: React.ReactNode }

interface ChatMessageListProps {
  workbench?: boolean
  active?: boolean
  /**
   * Agent column look (flat rows, neutral user bubble, one-line tool rows). The
   * full-page chat leaves it off and keeps its own look.
   */
  columnStyle?: boolean
  /**
   * Agent column only: rows that follow the last message (command cards). They are the last
   * rows of the scroll content, before the working line, and stay outside the virtual window.
   */
  tail?: React.ReactNode
  /**
   * Agent column only: an element drawn right after the tail, also while it is empty (the
   * host of the member approval cards). Unlike the tail it does not replace the empty state.
   */
  tailEnd?: React.ReactNode
  /**
   * Agent column only: command cards that newer messages have followed. They stay where they
   * were created, inside the measured row of the message they follow.
   */
  anchoredTail?: readonly ChatAnchoredTailGroup[]
  /** Changes when a row was just added to the tail: the list then scrolls to its end. */
  tailScrollToken?: number
  currentSession: ChatSession | undefined
  isLoading: boolean
  loadingStatus?: ChatLoadingStatus
  pendingConfirmation?: ChatPendingConfirmation | null
  editingMessageIndex: number | null
  editingContent: string
  onSetEditingIndex: (index: number | null) => void
  onSetEditingContent: (content: string) => void
  onDropImageAttachments?: (files: File[]) => Promise<ChatAttachment[]>
  onRegisterEditingAttachmentReceiver?: (
    receiver: ((attachment: ChatAttachment) => void) | null
  ) => void
  onSendEditedMessage: (
    content: string,
    attachments: ChatAttachment[] | undefined,
    hiddenContext: string | undefined,
    baseMessages: ChatMessage[]
  ) => void
  /**
   * Projects the history an edited message keeps onto the history its send
   * will actually carry (isolated / last-N skills). The default keeps every
   * message, which can only refuse more than the send path does.
   */
  projectEditHistory?: (prefix: ChatMessage[]) => ChatMessage[]
  /**
   * MAIN's verify of the bound report bundles an edit keeps (projected history plus the
   * edited attachments), awaited before the form gives up the edited text. A rejection keeps
   * the form open with its message. Only called when a primary report is present; without
   * it the synchronous shape guard is the only check before submit.
   */
  preflightEditReports?: (
    prefix: ChatMessage[],
    attachments: ChatAttachment[] | undefined
  ) => Promise<void>
  onPreviewImage: (url: string) => void
  onImageContextMenu: (event: React.MouseEvent, imageUrl: string) => void
  onDownloadAttachment: (attachment: ChatAttachment) => void
  onSendModelToDcc: (attachment: ChatAttachment, target: DccBridgeTarget) => void
  onResolvePendingConfirmation?: (requestId: string, confirmed: boolean) => void
  onPlaceAttachmentOnCanvas?: (attachments: readonly ChatAttachment[]) => void
  onRegenerateLatestReply?: () => void
  /** Why messages cannot be edited or answered again here; undefined when they can. */
  historyChangeUnavailable?: string
  chatContainerRef: React.RefObject<HTMLDivElement | null>
  messagesEndRef: React.RefObject<HTMLDivElement | null>
}

export type ChatPendingConfirmation = {
  requestId: string
  prompt: string
  confirmLabel: string
  cancelLabel: string
}

const COPIED_FEEDBACK_DURATION_MS = 1800
/** The text "Copy" button of a code block in the Agent column reads "Copied" for this long. */
const COLUMN_CODE_COPIED_FEEDBACK_MS = 1500
/** Rows of the Agent column are this far apart. */
const COLUMN_ROW_GAP_PX = 12
const COLUMN_CODE_BLOCK_BG = { light: '#1a1a2e', dark: '#0d0d1a' } as const

const columnPulse = keyframes({ '0%, 100%': { opacity: 0.4 }, '50%': { opacity: 1 } })
const columnPulseSx = {
  animation: `${columnPulse} 1.5s ease-in-out infinite`,
  '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
} as const

/** 22px bordered icon button of the per-message action row in the Agent column. */
const columnActionButtonSx = (tokens: AgentColumnTokens): SxProps<Theme> => ({
  width: 22,
  height: 22,
  p: 0,
  borderRadius: `${tokens.radius.control}px`,
  border: '1px solid',
  borderColor: tokens.border,
  color: tokens.muted,
  transition: 'color 150ms, border-color 150ms',
  '&:hover': { color: tokens.text, borderColor: tokens.muted, bgcolor: 'transparent' },
  '&.Mui-focusVisible': tokens.focusRing,
  '&.Mui-disabled': { color: tokens.muted, opacity: tokens.disabledOpacity },
  '&.MuiButtonBase-root.MuiIconButton-colorSuccess': { color: 'success.main' }
})
const COLUMN_ACTION_ICON_SIZE = 12
const CHAT_VIRTUALIZATION_THRESHOLD = 40
const CHAT_VIRTUALIZATION_OVERSCAN_PX = 900
const CHAT_ESTIMATED_MESSAGE_HEIGHT = 112
const CHAT_STICK_TO_BOTTOM_THRESHOLD_PX = 48
const CHAT_SESSION_SCROLL_POSITION_LIMIT = 100
const chatSessionScrollPositions = new Map<string, number>()

const CHAT_IMAGE_FALLBACK_WIDTH = 320
const CHAT_IMAGE_FALLBACK_HEIGHT = 240
const CHAT_IMAGE_DERIVATIVE_ROOT_MARGIN = '800px 0px'
const CHAT_IMAGE_DERIVATIVE_BUCKETS = [256, 512, 1024, 2048] as const

type ChatMessageIdentitySnapshot = {
  sessionId: string | undefined
  messages: ChatMessage[]
  identities: string[]
  nextIdentity: number
}

const getSuppliedMessageId = (message: ChatMessage): string | undefined => {
  const candidate = message as ChatMessage & { id?: string; messageId?: string }
  return candidate.id || candidate.messageId
}

const reconcileMessageIdentities = (
  previous: ChatMessageIdentitySnapshot,
  messages: ChatMessage[],
  sessionId: string | undefined
): ChatMessageIdentitySnapshot => {
  const sameSession = previous.sessionId === sessionId
  const previousMessages = sameSession ? previous.messages : []
  const previousIdentities = sameSession ? previous.identities : []
  const namespace = JSON.stringify(sessionId ?? null)
  const objectIdentities = new Map<ChatMessage, string[]>()
  previousMessages.forEach((message, index) => {
    if (getSuppliedMessageId(message)) return
    const identities = objectIdentities.get(message) ?? []
    identities.push(previousIdentities[index])
    objectIdentities.set(message, identities)
  })

  const claimed = new Set<string>()
  const occurrences = new Map<string, number>()
  const identities = messages.map((message) => {
    const suppliedId = getSuppliedMessageId(message)
    if (suppliedId) {
      const occurrence = occurrences.get(suppliedId) ?? 0
      occurrences.set(suppliedId, occurrence + 1)
      return `${namespace}:message-id:${JSON.stringify(suppliedId)}:${occurrence}`
    }
    const identity = objectIdentities.get(message)?.shift()
    if (identity) claimed.add(identity)
    return identity
  })

  // Match cloned history before considering streaming slot updates. A prepend or
  // reorder must move the original row's state rather than lend it to a new row.
  const unmatchedByContent = new Map<string, number[]>()
  previousMessages.forEach((message, index) => {
    if (getSuppliedMessageId(message) || claimed.has(previousIdentities[index])) return
    const candidates = unmatchedByContent.get(message.content) ?? []
    candidates.push(index)
    unmatchedByContent.set(message.content, candidates)
  })
  messages.forEach((message, index) => {
    if (identities[index]) return
    const candidates = unmatchedByContent.get(message.content)
    const match = candidates?.findIndex(
      (previousIndex) =>
        previousMessages[previousIndex].role === message.role &&
        isEqual(previousMessages[previousIndex], message)
    )
    if (!candidates || match === undefined || match < 0) return
    const [previousIndex] = candidates.splice(match, 1)
    const identity = previousIdentities[previousIndex]
    identities[index] = identity
    claimed.add(identity)
  })
  const previousIndices = new Map(previousIdentities.map((identity, index) => [identity, index]))
  const stableSlots =
    previousMessages.length === messages.length &&
    identities.every(
      (identity, index) =>
        !identity || !previousIndices.has(identity) || previousIndices.get(identity) === index
    )
  const currentObjects = new Set(messages)
  let nextIdentity = previous.nextIdentity
  const resolvedIdentities = identities.map((identity, index) => {
    if (identity) return identity
    const previousMessage = previousMessages[index]
    const previousIdentity = previousIdentities[index]
    // Immutable stream/storage updates keep their slot, but never steal a moved row's identity.
    if (
      stableSlots &&
      previousMessage &&
      previousMessage.role === messages[index].role &&
      !getSuppliedMessageId(previousMessage) &&
      !currentObjects.has(previousMessage) &&
      !claimed.has(previousIdentity)
    ) {
      claimed.add(previousIdentity)
      return previousIdentity
    }
    return `${namespace}:message-local:${nextIdentity++}`
  })

  return { sessionId, messages, identities: resolvedIdentities, nextIdentity }
}

export const getChatImageDerivativeMaxEdge = (
  cssMaxDimension: number,
  devicePixelRatio: number,
  sourceMaxDimension?: number
): ManagedMediaDerivativeMaxEdge => {
  const dimension = Number.isFinite(cssMaxDimension) ? Math.max(0, cssMaxDimension) : 0
  const dpr = Number.isFinite(devicePixelRatio) ? Math.min(3, Math.max(1, devicePixelRatio)) : 1
  const validSourceEdge =
    Number.isFinite(sourceMaxDimension) && (sourceMaxDimension ?? 0) > 0
      ? (sourceMaxDimension as number)
      : undefined
  const requiredEdge = Math.min(dimension * dpr, validSourceEdge ?? Number.POSITIVE_INFINITY)
  return (
    CHAT_IMAGE_DERIVATIVE_BUCKETS.find((bucket) => requiredEdge <= bucket) ??
    CHAT_IMAGE_DERIVATIVE_BUCKETS[CHAT_IMAGE_DERIVATIVE_BUCKETS.length - 1]
  )
}

const ChatImage: React.FC<{
  src: string
  media?: MediaReference
  alt: string
  sourceWidth?: number
  sourceHeight?: number
  maxHeight: number
  margin?: string
  onPreview: (managedOriginal?: string) => void
  onContextMenu: (event: React.MouseEvent<HTMLImageElement>, managedOriginal?: string) => void
}> = ({
  src: originalSrc,
  media,
  alt,
  sourceWidth,
  sourceHeight,
  maxHeight,
  margin,
  onPreview,
  onContextMenu
}) => {
  const { t } = useTranslation()
  const frameRef = React.useRef<HTMLDivElement | null>(null)
  const generationRef = React.useRef(0)
  const abortControllerRef = React.useRef<AbortController | null>(null)
  const [displaySource, setDisplaySource] = React.useState<{
    src: string
    cacheKey?: string
    isServiceOriginal?: boolean
  } | null>(null)
  const displaySrc = displaySource?.src ?? null
  const [failed, setFailed] = React.useState(false)
  const [visibility, setVisibility] = React.useState({ nearViewport: false, revision: 0 })
  const nearViewportRef = React.useRef(false)
  const { nearViewport, revision: visibilityRevision } = visibility
  const [maxEdge, setMaxEdge] = React.useState<ManagedMediaDerivativeMaxEdge | null>(null)
  const brokenDerivativeKeyRef = React.useRef<string | null>(null)
  const actionOriginal = displaySource?.isServiceOriginal ? displaySource.src : undefined
  const previousManagedMediaRef = React.useRef<
    (MediaReference & { kind: 'managed'; sha256: string }) | undefined
  >(undefined)
  const managedMedia = React.useMemo(() => {
    const normalized = normalizeMediaReference(media)
    if (normalized?.kind !== 'managed' || !normalized.sha256) return undefined
    const previous = previousManagedMediaRef.current
    // Storage clones and derivative/status bookkeeping do not change the image's contents.
    if (
      previous?.version === normalized.version &&
      previous.relativePath === normalized.relativePath &&
      previous.sha256 === normalized.sha256 &&
      previous.sizeBytes === normalized.sizeBytes &&
      previous.mimeType === normalized.mimeType &&
      previous.originalFileName === normalized.originalFileName &&
      previous.mediaId === normalized.mediaId &&
      previous.originalUrl === normalized.originalUrl &&
      previous.width === normalized.width &&
      previous.height === normalized.height
    ) {
      return previous
    }
    return normalized as MediaReference & { kind: 'managed'; sha256: string }
  }, [media])
  React.useLayoutEffect(() => {
    previousManagedMediaRef.current = managedMedia
  }, [managedMedia])
  const mediaKey = managedMedia
    ? `${managedMedia.version}:${managedMedia.relativePath}:${managedMedia.sha256}`
    : ''
  const isManagedMedia = Boolean(managedMedia)

  const updateNearViewport = React.useCallback((next: boolean) => {
    if (nearViewportRef.current === next) return
    nearViewportRef.current = next
    generationRef.current += 1
    // Keep both transitions even if React batches an offscreen/on-screen pair.
    setVisibility((previous) => ({ nearViewport: next, revision: previous.revision + 1 }))
    if (!next) {
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
      setDisplaySource(null)
      setFailed(false)
    }
  }, [])

  const hasValidSourceDimensions =
    Number.isFinite(sourceWidth) &&
    Number.isFinite(sourceHeight) &&
    (sourceWidth ?? 0) > 0 &&
    (sourceHeight ?? 0) > 0
  const width = hasValidSourceDimensions ? (sourceWidth as number) : CHAT_IMAGE_FALLBACK_WIDTH
  const height = hasValidSourceDimensions ? (sourceHeight as number) : CHAT_IMAGE_FALLBACK_HEIGHT
  const displayScale = Math.min(1, 900 / width, maxHeight / height)
  const boundedWidth = width * displayScale
  const boundedHeight = height * displayScale

  React.useEffect(() => {
    generationRef.current += 1
    setDisplaySource(null)
    setFailed(false)
    updateNearViewport(false)
    setMaxEdge(null)
    brokenDerivativeKeyRef.current = null
  }, [originalSrc, mediaKey, updateNearViewport])

  React.useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    if (typeof IntersectionObserver === 'undefined') {
      // Preserve legacy image behavior in runtimes that cannot report visibility.
      if (!isManagedMedia) updateNearViewport(true)
      return
    }
    const root = frame.closest('[data-chat-scroll-root]')
    let observing = true
    const observer = new IntersectionObserver(
      (entries) => {
        if (!observing) return
        let entry: IntersectionObserverEntry | undefined
        for (const candidate of entries) {
          if (candidate.target === frame) entry = candidate
        }
        if (!entry) return
        updateNearViewport(entry.isIntersecting)
      },
      { root, rootMargin: CHAT_IMAGE_DERIVATIVE_ROOT_MARGIN }
    )
    observer.observe(frame)
    return () => {
      observing = false
      observer.disconnect()
    }
  }, [isManagedMedia, mediaKey, originalSrc, updateNearViewport])

  const measureRequiredEdge = React.useCallback(() => {
    const rect = frameRef.current?.getBoundingClientRect()
    const cssMaxDimension = Math.max(rect?.width || boundedWidth, rect?.height || boundedHeight)
    const sourceMaxDimension = hasValidSourceDimensions ? Math.max(width, height) : undefined
    setMaxEdge(
      getChatImageDerivativeMaxEdge(cssMaxDimension, window.devicePixelRatio, sourceMaxDimension)
    )
  }, [boundedHeight, boundedWidth, hasValidSourceDimensions, height, width])

  React.useEffect(() => {
    if (!nearViewport) return
    measureRequiredEdge()
    window.addEventListener('resize', measureRequiredEdge)
    const frame = frameRef.current
    const observer =
      frame && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(measureRequiredEdge)
        : undefined
    if (frame) observer?.observe(frame)
    return () => {
      window.removeEventListener('resize', measureRequiredEdge)
      observer?.disconnect()
    }
  }, [measureRequiredEdge, nearViewport])

  React.useEffect(() => {
    if (!nearViewport) return
    if (!managedMedia || !maxEdge) {
      // Do not fetch the (potentially large) managed original while measuring for its preview.
      if (!managedMedia) setDisplaySource({ src: originalSrc })
      return
    }

    const cacheKey = getChatImageDerivativeCacheKey(managedMedia, maxEdge)
    if (cacheKey === brokenDerivativeKeyRef.current) {
      setDisplaySource({ src: originalSrc })
      return
    }

    const service = (api() as unknown as { svcManagedMedia?: ManagedMediaSvc })?.svcManagedMedia
    if (typeof service?.ensureDerivative !== 'function') {
      setDisplaySource({ src: originalSrc })
      return
    }

    const generation = ++generationRef.current
    abortControllerRef.current?.abort()
    const abortController = new AbortController()
    abortControllerRef.current = abortController
    void ensureCachedChatImageDerivative(service, managedMedia, maxEdge, {
      priority: -maxEdge,
      signal: abortController.signal
    }).then(
      (result) => {
        if (generation !== generationRef.current || !nearViewport) return
        setFailed(false)
        setDisplaySource({
          src: result.status === 'ready' ? result.descriptor.localMediaUrl : result.localMediaUrl,
          isServiceOriginal: result.status === 'fallbackOriginal',
          cacheKey
        })
      },
      () => {
        if (generation !== generationRef.current || !nearViewport) return
        setFailed(false)
        setDisplaySource({ src: originalSrc })
      }
    )
    return () => {
      abortController.abort()
      if (abortControllerRef.current === abortController) abortControllerRef.current = null
    }
  }, [managedMedia, maxEdge, nearViewport, originalSrc, visibilityRevision])

  React.useEffect(
    () => () => {
      generationRef.current += 1
    },
    []
  )

  const failureLabel = t('chat.image_load_failed_label', {
    name: alt,
    defaultValue: '{{name}} failed to load'
  })

  return (
    <Box
      ref={frameRef}
      data-testid="chat-image-frame"
      sx={{
        width: `min(100%, ${boundedWidth}px)`,
        height: boundedHeight,
        maxHeight,
        borderRadius: '12px',
        overflow: 'hidden',
        ...(margin ? { my: margin } : {})
      }}
    >
      {failed ? (
        <Box
          role="img"
          aria-label={failureLabel}
          sx={{
            width: '100%',
            height: '100%',
            borderRadius: '12px',
            border: 1,
            borderColor: 'divider',
            bgcolor: 'action.hover',
            color: 'text.secondary',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            px: 2,
            textAlign: 'center'
          }}
        >
          <Typography variant="body2">{failureLabel}</Typography>
        </Box>
      ) : displaySrc ? (
        <img
          src={displaySrc}
          alt={alt}
          width={width}
          height={height}
          loading="lazy"
          decoding="async"
          style={{
            width: '100%',
            height: '100%',
            maxWidth: '100%',
            maxHeight: `${maxHeight}px`,
            borderRadius: '12px',
            objectFit: 'contain',
            display: 'block',
            cursor: 'pointer'
          }}
          draggable
          onLoad={measureRequiredEdge}
          onError={() => {
            if (displaySource?.cacheKey) {
              const failedCacheKey = displaySource.cacheKey
              invalidateCachedChatImageDerivative(failedCacheKey, displaySrc)
              brokenDerivativeKeyRef.current = failedCacheKey
              const requestedCacheKey =
                managedMedia && maxEdge
                  ? getChatImageDerivativeCacheKey(managedMedia, maxEdge)
                  : null
              // A smaller preview can fail while a newer size is still being prepared.
              if (failedCacheKey === requestedCacheKey) {
                generationRef.current += 1
                abortControllerRef.current?.abort()
                abortControllerRef.current = null
              }
              if (displaySrc !== originalSrc) {
                setFailed(false)
                setDisplaySource({ src: originalSrc })
                return
              }
            }
            setFailed(true)
          }}
          onDragStart={(event) => {
            event.stopPropagation()
            event.dataTransfer.effectAllowed = 'copy'
            setAgentImageDragPayload(event.dataTransfer, actionOriginal ?? originalSrc)
          }}
          onClick={() => onPreview(actionOriginal)}
          onContextMenu={(event) => onContextMenu(event, actionOriginal)}
        />
      ) : null}
    </Box>
  )
}
const CopiableIconButton: React.FC<{
  copyLabel: string
  copiedLabel: string
  content: string
  active?: boolean
  iconSize?: number | string
  buttonSx?: SxProps<Theme>
  /** When set, the control is a text button with these two words instead of an icon. */
  textLabels?: { copy: string; copied: string }
  feedbackMs?: number
}> = ({
  copyLabel,
  copiedLabel,
  content,
  active = true,
  iconSize = 14,
  buttonSx,
  textLabels,
  feedbackMs = COPIED_FEEDBACK_DURATION_MS
}) => {
  const { t } = useTranslation()
  const { notifySuccess, notifyError } = useMessage()
  const [copied, setCopied] = React.useState(false)
  const [tooltipOpen, setTooltipOpen] = React.useState(false)
  const timerRef = React.useRef<number | null>(null)
  const pendingRef = React.useRef<symbol | null>(null)
  const generationRef = React.useRef(0)

  React.useLayoutEffect(() => {
    generationRef.current += 1
    pendingRef.current = null
    setCopied(false)
    setTooltipOpen(false)
    return () => {
      generationRef.current += 1
      pendingRef.current = null
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [active, content])

  const handleClick = React.useCallback(async () => {
    if (!active || !content || pendingRef.current) return
    const generation = generationRef.current
    const operation = Symbol('clipboard-write')
    pendingRef.current = operation
    setCopied(false)
    setTooltipOpen(false)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = null
    const isCurrent = () => generationRef.current === generation && pendingRef.current === operation

    try {
      await navigator.clipboard.writeText(content)
      // An old clipboard promise must not update a different message or a closed thread.
      if (!isCurrent()) return
      notifySuccess(copiedLabel)
      setCopied(true)
      setTooltipOpen(true)
      timerRef.current = window.setTimeout(() => {
        setCopied(false)
        setTooltipOpen(false)
        timerRef.current = null
      }, feedbackMs)
    } catch {
      if (!isCurrent()) return
      notifyError(t('chat.copy_failed', { defaultValue: 'Failed to copy text. Try again.' }))
    } finally {
      if (pendingRef.current === operation) pendingRef.current = null
    }
  }, [active, content, copiedLabel, feedbackMs, notifyError, notifySuccess, t])

  if (textLabels) {
    return (
      <Box
        component="button"
        type="button"
        aria-label={copied ? copiedLabel : copyLabel}
        data-copied={copied ? 'true' : undefined}
        disabled={!active || !content}
        onClick={handleClick}
        sx={buttonSx}
      >
        {copied ? textLabels.copied : textLabels.copy}
      </Box>
    )
  }

  return (
    <Tooltip
      title={copied ? copiedLabel : copyLabel}
      describeChild
      placement="top"
      open={tooltipOpen}
      onOpen={() => setTooltipOpen(true)}
      onClose={() => {
        if (!copied) {
          setTooltipOpen(false)
        }
      }}
    >
      <span style={{ display: 'inline-flex' }}>
        <IconButton
          size="small"
          aria-label={copied ? copiedLabel : copyLabel}
          disabled={!active || !content}
          onClick={handleClick}
          color={copied ? 'success' : 'default'}
          sx={buttonSx}
        >
          {copied ? (
            <CopyDoneIcon data-testid="copy-done-icon" sx={{ fontSize: iconSize }} />
          ) : (
            <ContentCopyIcon data-testid="copy-icon" sx={{ fontSize: iconSize }} />
          )}
        </IconButton>
      </span>
    </Tooltip>
  )
}

// A thread event row only changes with its own message (its other props are stable).
const MemoizedThreadEventMessage = React.memo(ThreadEventMessage)

const MeasuredChatRow: React.FC<{
  identity: string
  index: number
  enabled: boolean
  bottomSpacing: number
  onHeight: (identity: string, index: number, height: number) => void
  children: React.ReactNode
}> = ({ identity, index, enabled, bottomSpacing, onHeight, children }) => {
  const rowRef = React.useRef<HTMLDivElement | null>(null)

  React.useLayoutEffect(() => {
    if (!enabled || !rowRef.current) return

    const row = rowRef.current
    const initialHeight = row.getBoundingClientRect().height
    if (initialHeight > 0) onHeight(identity, index, initialHeight)
    if (typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      onHeight(identity, index, entry.contentRect.height + bottomSpacing)
    })
    observer.observe(row)
    return () => observer.disconnect()
  }, [bottomSpacing, enabled, identity, index, onHeight])

  return (
    <div
      ref={rowRef}
      data-chat-message-index={index}
      data-chat-message-identity={identity}
      style={{ width: '100%', boxSizing: 'border-box', paddingBottom: bottomSpacing }}
    >
      {children}
    </div>
  )
}

/**
 * A row at the end of the column transcript that grows afterwards keeps a list that stood at
 * its end there. Whether it stood at the end is read from the geometry before the growth: the
 * scroll event of the frame in which the row grew has already seen the taller content.
 */
function useKeepEndOnGrowth(
  elementRef: React.RefObject<HTMLDivElement | null>,
  enabled: boolean,
  containerRef: React.RefObject<HTMLDivElement | null>,
  wasNearBottomRef: React.MutableRefObject<boolean>
): void {
  const heightRef = React.useRef(0)
  React.useEffect(() => {
    const element = elementRef.current
    if (!enabled || !element || typeof ResizeObserver === 'undefined') return
    heightRef.current = 0
    const observer = new ResizeObserver(() => {
      const height = element.getBoundingClientRect().height
      const growth = height - heightRef.current
      heightRef.current = height
      const container = containerRef.current
      if (!container || growth <= 0) return
      const end = Math.max(0, container.scrollHeight - container.clientHeight)
      if (end - container.scrollTop - growth > CHAT_STICK_TO_BOTTOM_THRESHOLD_PX) return
      container.scrollTop = end
      wasNearBottomRef.current = true
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [elementRef, enabled, containerRef, wasNearBottomRef])
}

const ChatMessageList: React.FC<ChatMessageListProps> = ({
  workbench: workbenchProp = false,
  active = true,
  columnStyle = false,
  tail,
  tailEnd,
  anchoredTail,
  tailScrollToken,
  currentSession,
  isLoading,
  loadingStatus,
  pendingConfirmation,
  editingMessageIndex,
  editingContent,
  onSetEditingIndex,
  onSetEditingContent,
  onDropImageAttachments,
  onRegisterEditingAttachmentReceiver,
  onSendEditedMessage,
  projectEditHistory,
  preflightEditReports,
  onPreviewImage,
  onImageContextMenu,
  onDownloadAttachment,
  onSendModelToDcc,
  onResolvePendingConfirmation,
  onPlaceAttachmentOnCanvas,
  onRegenerateLatestReply,
  historyChangeUnavailable,
  chatContainerRef,
  messagesEndRef
}) => {
  const { t } = useTranslation()
  const theme = useTheme()
  const isLight = theme.palette.mode === 'light'
  // Undefined outside the Agent column: every row then keeps the full-page look.
  const columnTokens = React.useMemo(
    () => (columnStyle ? getAgentColumnTokens(theme) : undefined),
    [columnStyle, theme]
  )
  const { notifySuccess } = useMessage()
  // The workbench (Agent column) rows: the column presentation.
  const workbench = workbenchProp || columnStyle
  const messages = React.useMemo(() => currentSession?.messages ?? [], [currentSession?.messages])
  const hasTail = columnStyle && tail !== undefined && tail !== null && tail !== false
  const tailRef = React.useRef<HTMLDivElement | null>(null)
  const hasTailEnd = columnStyle && tailEnd !== undefined && tailEnd !== null && tailEnd !== false
  const tailEndRef = React.useRef<HTMLDivElement | null>(null)
  // The cards of each row: by the index of the message they follow, -1 for those before the
  // first message. A place past the last message falls back to the last message.
  const anchoredTailByRow = React.useMemo(() => {
    if (!columnStyle || !anchoredTail?.length || messages.length === 0) return null
    const byRow = new Map<number, React.ReactNode[]>()
    for (const group of anchoredTail) {
      const row = Math.min(Math.max(0, Math.floor(group.after)), messages.length) - 1
      byRow.set(row, [
        ...(byRow.get(row) ?? []),
        <React.Fragment key={group.after}>{group.node}</React.Fragment>
      ])
    }
    return byRow
  }, [anchoredTail, columnStyle, messages.length])
  // With a tail the working line moves below it: the last message portals it into this host.
  const [workingLineHost, setWorkingLineHost] = React.useState<HTMLDivElement | null>(null)
  const contextCompressionSummary = currentSession?.contextCompression
  const sidecarExportEntries = React.useMemo(
    () => resolveAssistantSidecarExportEntries(messages, currentSession?.skillId),
    [messages, currentSession?.skillId]
  )
  const batchSidecarExportAnchorIndex =
    sidecarExportEntries.length > 1
      ? (sidecarExportEntries[sidecarExportEntries.length - 1]?.assistantMessageIndex ?? null)
      : null
  const editScrollPositionRef = React.useRef<{
    bottomOffset: number
    scrollLeft: number
  } | null>(null)

  const committedMessageIdentitiesRef = React.useRef<ChatMessageIdentitySnapshot>({
    sessionId: undefined,
    messages: [],
    identities: [],
    nextIdentity: 0
  })
  const restoredSessionIdRef = React.useRef<string | null>(null)
  const messageIdentitySnapshot = React.useMemo(
    () =>
      reconcileMessageIdentities(
        committedMessageIdentitiesRef.current,
        messages,
        currentSession?.id
      ),
    [currentSession?.id, messages]
  )
  React.useLayoutEffect(() => {
    committedMessageIdentitiesRef.current = messageIdentitySnapshot
  }, [messageIdentitySnapshot])
  const messageIdentities = messageIdentitySnapshot.identities
  const measuredHeights = React.useRef(new Map<string, number>())
  const [scroll, setScroll] = React.useState({ top: 0, viewport: 0 })
  const [heightRevision, setHeightRevision] = React.useState(0)
  const visibleStartRef = React.useRef(0)
  const pendingScrollAdjustmentRef = React.useRef(0)
  const pendingStickToBottomRef = React.useRef(false)
  const wasNearBottomRef = React.useRef(false)
  const measuredSessionIdRef = React.useRef(currentSession?.id)
  if (measuredSessionIdRef.current !== currentSession?.id) {
    measuredSessionIdRef.current = currentSession?.id
    measuredHeights.current.clear()
    pendingScrollAdjustmentRef.current = 0
    pendingStickToBottomRef.current = false
    wasNearBottomRef.current = false
    visibleStartRef.current = 0
  }
  React.useEffect(() => {
    const valid = new Set(messageIdentities)
    for (const identity of measuredHeights.current.keys()) {
      if (!valid.has(identity)) measuredHeights.current.delete(identity)
    }
  }, [messageIdentities])
  const virtualized = messages.length > CHAT_VIRTUALIZATION_THRESHOLD
  // `scroll` is read only by the virtual window. The latest position is always kept here, and
  // goes into state (a render of every row) only while the list is virtualized.
  const latestScrollRef = React.useRef({ top: 0, viewport: 0 })
  const setScrollIfChanged = React.useCallback((top: number, viewport: number) => {
    latestScrollRef.current = { top, viewport }
    setScroll((previous) =>
      previous.top === top && previous.viewport === viewport ? previous : { top, viewport }
    )
  }, [])
  // The first virtualized render starts from the latest position, as if it had been in state.
  const [scrollSeededVirtualized, setScrollSeededVirtualized] = React.useState(virtualized)
  if (scrollSeededVirtualized !== virtualized) {
    setScrollSeededVirtualized(virtualized)
    if (virtualized) {
      const { top, viewport } = latestScrollRef.current
      setScroll((previous) =>
        previous.top === top && previous.viewport === viewport ? previous : { top, viewport }
      )
    }
  }
  const itemHeight = React.useCallback(
    (index: number) =>
      measuredHeights.current.get(messageIdentities[index] ?? '') ?? CHAT_ESTIMATED_MESSAGE_HEIGHT,
    [messageIdentities]
  )
  const measureRow = React.useCallback(
    (identity: string, index: number, height: number) => {
      if (height <= 0) return
      const previousHeight = measuredHeights.current.get(identity) ?? CHAT_ESTIMATED_MESSAGE_HEIGHT
      if (previousHeight === height) return

      const container = chatContainerRef.current
      if (container) {
        const wasNearBottom = wasNearBottomRef.current
        pendingStickToBottomRef.current = pendingStickToBottomRef.current || wasNearBottom
        if (!wasNearBottom && index < visibleStartRef.current) {
          pendingScrollAdjustmentRef.current += height - previousHeight
        }
      }
      measuredHeights.current.set(identity, height)
      setHeightRevision((revision) => revision + 1)
    },
    [chatContainerRef]
  )
  React.useEffect(() => {
    const container = chatContainerRef.current
    if (!container) return
    const update = () => {
      const top = container.scrollTop
      wasNearBottomRef.current =
        container.scrollHeight - container.clientHeight - top <= CHAT_STICK_TO_BOTTOM_THRESHOLD_PX
      if (virtualized) setScrollIfChanged(top, container.clientHeight)
      else latestScrollRef.current = { top, viewport: container.clientHeight }
    }
    update()
    container.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      container.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [chatContainerRef, messages.length, virtualized, setScrollIfChanged])
  const loadingIndex = isLoading && messages.length > 0 ? messages.length - 1 : null
  const virtualWindow = React.useMemo(() => {
    void heightRevision
    if (!virtualized) {
      return {
        start: 0,
        end: messages.length,
        top: 0,
        bottom: 0,
        loadingGap: 0,
        forcedLoadingIndex: null,
        forcedEditingIndex: null,
        editingGap: 0,
        editingAfterWindow: false,
        anchorStart: 0
      }
    }
    const from = Math.max(0, scroll.top - CHAT_VIRTUALIZATION_OVERSCAN_PX)
    const to = scroll.top + (scroll.viewport || 800) + CHAT_VIRTUALIZATION_OVERSCAN_PX
    const offsets = [0]
    for (let i = 0; i < messages.length; i += 1) {
      offsets.push(offsets[i] + itemHeight(i))
    }
    let start = 0
    while (start < messages.length - 1 && offsets[start + 1] < from) start += 1
    let anchorStart = 0
    while (anchorStart < messages.length - 1 && offsets[anchorStart + 1] < scroll.top) {
      anchorStart += 1
    }
    let end = start
    while (end < messages.length && offsets[end] < to) end += 1
    end = Math.max(start + 1, end)
    const forcedLoadingIndex =
      loadingIndex !== null && (loadingIndex < start || loadingIndex >= end) ? loadingIndex : null
    const forcedEditingIndex =
      editingMessageIndex !== null &&
      Number.isInteger(editingMessageIndex) &&
      editingMessageIndex >= 0 &&
      editingMessageIndex < messages.length &&
      messages[editingMessageIndex]?.role === 'user' &&
      (editingMessageIndex < start || editingMessageIndex >= end) &&
      editingMessageIndex !== forcedLoadingIndex
        ? editingMessageIndex
        : null
    const editingAfterWindow = forcedEditingIndex !== null && forcedEditingIndex >= end
    const renderedWindowEnd =
      editingAfterWindow && forcedEditingIndex !== null ? forcedEditingIndex + 1 : end
    const lastEnd = forcedLoadingIndex !== null ? forcedLoadingIndex + 1 : renderedWindowEnd
    return {
      start,
      end,
      top:
        forcedEditingIndex !== null && forcedEditingIndex < start
          ? offsets[forcedEditingIndex]
          : offsets[start],
      bottom: offsets[messages.length] - offsets[lastEnd],
      editingGap:
        forcedEditingIndex === null
          ? 0
          : editingAfterWindow
            ? offsets[forcedEditingIndex] - offsets[end]
            : offsets[start] - offsets[forcedEditingIndex + 1],
      editingAfterWindow,
      loadingGap:
        forcedLoadingIndex === null
          ? 0
          : Math.max(0, offsets[forcedLoadingIndex] - offsets[renderedWindowEnd]),
      forcedLoadingIndex,
      forcedEditingIndex,
      anchorStart
    }
  }, [editingMessageIndex, heightRevision, itemHeight, loadingIndex, messages, scroll, virtualized])
  visibleStartRef.current = virtualWindow.anchorStart

  React.useLayoutEffect(() => {
    const sessionId = currentSession?.id
    const container = chatContainerRef.current
    if (!sessionId || !container) return

    if (restoredSessionIdRef.current === null) {
      restoredSessionIdRef.current = sessionId
    } else if (restoredSessionIdRef.current !== sessionId) {
      restoredSessionIdRef.current = sessionId
      const savedScrollTop = chatSessionScrollPositions.get(sessionId)
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
      container.scrollTop =
        maxScrollTop > 0
          ? Math.min(savedScrollTop ?? maxScrollTop, maxScrollTop)
          : (savedScrollTop ?? 0)
      wasNearBottomRef.current = maxScrollTop - container.scrollTop <= 80
    }

    setScrollIfChanged(container.scrollTop, container.clientHeight)

    const saveScrollPosition = () => {
      chatSessionScrollPositions.delete(sessionId)
      chatSessionScrollPositions.set(sessionId, container.scrollTop)
      if (chatSessionScrollPositions.size > CHAT_SESSION_SCROLL_POSITION_LIMIT) {
        const oldestSessionId = chatSessionScrollPositions.keys().next().value
        if (oldestSessionId) chatSessionScrollPositions.delete(oldestSessionId)
      }
    }

    container.addEventListener('scroll', saveScrollPosition, { passive: true })
    return () => {
      saveScrollPosition()
      container.removeEventListener('scroll', saveScrollPosition)
    }
  }, [chatContainerRef, currentSession?.id, setScrollIfChanged])

  React.useLayoutEffect(() => {
    const container = chatContainerRef.current
    if (!container) return

    if (pendingStickToBottomRef.current) {
      container.scrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
    } else if (pendingScrollAdjustmentRef.current) {
      container.scrollTop += pendingScrollAdjustmentRef.current
    }
    pendingStickToBottomRef.current = false
    pendingScrollAdjustmentRef.current = 0
    setScrollIfChanged(container.scrollTop, container.clientHeight)
  }, [chatContainerRef, heightRevision, setScrollIfChanged])

  // A row that was just added to the tail is scrolled into view, wherever the list stood.
  const tailScrollTokenRef = React.useRef(tailScrollToken)
  React.useLayoutEffect(() => {
    if (tailScrollTokenRef.current === tailScrollToken) return
    tailScrollTokenRef.current = tailScrollToken
    const container = chatContainerRef.current
    if (!container || !hasTail) return
    container.scrollTop = Math.max(0, container.scrollHeight - container.clientHeight)
    wasNearBottomRef.current = true
    setScrollIfChanged(container.scrollTop, container.clientHeight)
  }, [chatContainerRef, hasTail, tailScrollToken, setScrollIfChanged])
  // A tail row that grows afterwards (its content arrives) keeps a list that stood at its end
  // there; so does an approval card that arrives after the tail.
  useKeepEndOnGrowth(tailRef, hasTail, chatContainerRef, wasNearBottomRef)
  useKeepEndOnGrowth(tailEndRef, hasTailEnd, chatContainerRef, wasNearBottomRef)

  const handleStartEditing = React.useCallback(
    (index: number, content: string) => {
      const scrollContainer = chatContainerRef.current
      editScrollPositionRef.current = scrollContainer
        ? {
            bottomOffset:
              scrollContainer.scrollHeight -
              scrollContainer.clientHeight -
              scrollContainer.scrollTop,
            scrollLeft: scrollContainer.scrollLeft
          }
        : null
      onSetEditingIndex(index)
      onSetEditingContent(content)
    },
    [chatContainerRef, onSetEditingContent, onSetEditingIndex]
  )

  React.useLayoutEffect(() => {
    if (editingMessageIndex === null) return

    const scrollContainer = chatContainerRef.current
    const savedPosition = editScrollPositionRef.current
    if (!scrollContainer || !savedPosition) return

    scrollContainer.scrollTop =
      scrollContainer.scrollHeight - scrollContainer.clientHeight - savedPosition.bottomOffset
    scrollContainer.scrollLeft = savedPosition.scrollLeft
  }, [chatContainerRef, editingMessageIndex])

  return (
    <Box
      ref={chatContainerRef}
      data-chat-scroll-container="true"
      data-chat-scroll-root
      data-testid="chat-message-list"
      sx={{
        flex: 1,
        minHeight: 0,
        overflow: 'auto',
        overflowX: 'hidden',
        overflowAnchor: 'none',
        display: 'flex',
        flexDirection: 'column',
        maxWidth: '900px',
        mx: 'auto',
        width: '100%',
        // Every row ends with the 12px row gap, so 4px more gives the 16px bottom inset.
        ...(columnTokens
          ? {
              boxSizing: 'border-box',
              px: '8px',
              pt: '16px',
              pb: '4px',
              fontSize: columnTokens.fontSize.base
            }
          : {})
      }}
    >
      {contextCompressionSummary ? (
        <ContextCompressionSummaryCard
          summary={contextCompressionSummary.summary}
          coveredMessageCount={contextCompressionSummary.coveredMessageCount}
          updatedAt={contextCompressionSummary.updatedAt}
          manual={contextCompressionSummary.manual}
          t={t}
          theme={theme}
          columnTokens={columnTokens}
        />
      ) : null}
      {messages.length === 0 && !contextCompressionSummary && columnTokens && !hasTail ? (
        <ChatTranscriptEmptyState tokens={columnTokens} />
      ) : null}
      {messages.length === 0 && !contextCompressionSummary && !columnTokens && (
        <Box
          sx={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'text.secondary',
            gap: 2
          }}
        >
          {workbench ? (
            <Box sx={{ px: 2, textAlign: 'center' }}>
              <Typography variant="subtitle2" color="text.primary">
                {t('chat.workbench_empty', { defaultValue: 'Start a conversation' })}
              </Typography>
              <Typography variant="caption">
                {t('chat.workbench_hint', {
                  defaultValue: 'Ask a question, attach a file, or describe an image.'
                })}
              </Typography>
            </Box>
          ) : (
            <Typography variant="h6">{t('chat.welcome_message')}</Typography>
          )}
        </Box>
      )}
      {virtualized && virtualWindow.top > 0 ? (
        <div
          data-testid="chat-virtual-top-spacer"
          style={{ height: virtualWindow.top, flexShrink: 0 }}
        />
      ) : null}
      {[
        ...(virtualWindow.forcedEditingIndex !== null && !virtualWindow.editingAfterWindow
          ? [virtualWindow.forcedEditingIndex]
          : []),
        ...Array.from(
          { length: virtualWindow.end - virtualWindow.start },
          (_, offsetIndex) => offsetIndex + virtualWindow.start
        ),
        ...(virtualWindow.forcedEditingIndex !== null && virtualWindow.editingAfterWindow
          ? [virtualWindow.forcedEditingIndex]
          : []),
        ...(virtualWindow.forcedLoadingIndex === null ? [] : [virtualWindow.forcedLoadingIndex])
      ].map((index) => {
        const message = messages[index]
        return (
          <React.Fragment key={messageIdentities[index]}>
            {virtualWindow.forcedEditingIndex !== null &&
            virtualWindow.editingAfterWindow &&
            index === virtualWindow.forcedEditingIndex &&
            virtualWindow.editingGap > 0 ? (
              <div
                data-testid="chat-virtual-editing-gap"
                style={{ height: virtualWindow.editingGap, flexShrink: 0 }}
              />
            ) : null}
            {virtualWindow.forcedEditingIndex !== null &&
            !virtualWindow.editingAfterWindow &&
            index === virtualWindow.start &&
            virtualWindow.editingGap > 0 ? (
              <div
                data-testid="chat-virtual-editing-gap"
                style={{ height: virtualWindow.editingGap, flexShrink: 0 }}
              />
            ) : null}
            {index === virtualWindow.forcedLoadingIndex && virtualWindow.loadingGap > 0 ? (
              <div
                data-testid="chat-virtual-loading-gap"
                style={{ height: virtualWindow.loadingGap, flexShrink: 0 }}
              />
            ) : null}
            <MeasuredChatRow
              key={messageIdentities[index]}
              identity={messageIdentities[index]}
              index={index}
              enabled={virtualized}
              bottomSpacing={columnTokens ? COLUMN_ROW_GAP_PX : message.role === 'user' ? 0 : 16}
              onHeight={measureRow}
            >
              {index === 0 && anchoredTailByRow?.has(-1) ? (
                <AnchoredTailCards placement="before">
                  {anchoredTailByRow.get(-1)}
                </AnchoredTailCards>
              ) : null}
              {message.role === 'user' && message.threadEvent ? (
                <MemoizedThreadEventMessage
                  origin={message.threadEvent}
                  content={message.content || ''}
                  isLight={isLight}
                  t={t}
                  columnTokens={columnTokens}
                />
              ) : message.role === 'user' ? (
                editingMessageIndex === index ? (
                  <UserMessageEditForm
                    key={messageIdentities[index]}
                    message={message}
                    index={index}
                    historyPrefix={(() => {
                      const prefix = currentSession?.messages.slice(0, index) ?? []
                      return projectEditHistory ? projectEditHistory(prefix) : prefix
                    })()}
                    editingContent={editingContent}
                    onSetEditingContent={onSetEditingContent}
                    onDropImageAttachments={onDropImageAttachments}
                    onRegisterEditingAttachmentReceiver={onRegisterEditingAttachmentReceiver}
                    preflightReports={preflightEditReports}
                    onCancel={() => {
                      onSetEditingIndex(null)
                      onSetEditingContent('')
                    }}
                    onSubmit={(content, attachments) => {
                      const truncatedMessages = currentSession?.messages.slice(0, index) || []
                      onSetEditingIndex(null)
                      onSetEditingContent('')
                      onSendEditedMessage(
                        content,
                        attachments,
                        message.hiddenContext,
                        truncatedMessages
                      )
                    }}
                    savedChatScrollPositionRef={editScrollPositionRef}
                    isLight={isLight}
                    columnTokens={columnTokens}
                  />
                ) : (
                  <UserMessageBubble
                    message={message}
                    index={index}
                    active={active}
                    isLight={isLight}
                    onStartEditing={handleStartEditing}
                    historyChangeUnavailable={historyChangeUnavailable}
                    onPreviewImage={onPreviewImage}
                    onImageContextMenu={onImageContextMenu}
                    onDownloadAttachment={onDownloadAttachment}
                    onSendModelToDcc={onSendModelToDcc}
                    t={t}
                    theme={theme}
                    columnTokens={columnTokens}
                  />
                )
              ) : (
                <AssistantMessageBubble
                  message={message}
                  replyDownloadBaseName={buildAssistantReplyDownloadBaseName(messages, index)}
                  replyDownloadMode={resolveAssistantReplyDownloadMode(
                    messages,
                    index,
                    currentSession?.skillId
                  )}
                  batchSidecarExportEntries={
                    batchSidecarExportAnchorIndex === index ? sidecarExportEntries : undefined
                  }
                  active={active}
                  isLight={isLight}
                  isLoading={isLoading && index === messages.length - 1}
                  loadingStatus={
                    isLoading && index === messages.length - 1 ? loadingStatus : undefined
                  }
                  workingLineHost={
                    (hasTail || hasTailEnd) && isLoading && index === messages.length - 1
                      ? workingLineHost
                      : null
                  }
                  // The column shows the pending approval card instead of the working line.
                  workingLineHidden={columnStyle && Boolean(pendingConfirmation)}
                  onPreviewImage={onPreviewImage}
                  onImageContextMenu={onImageContextMenu}
                  onDownloadAttachment={onDownloadAttachment}
                  onSendModelToDcc={onSendModelToDcc}
                  onPlaceAttachmentOnCanvas={
                    message.role === 'assistant' ? onPlaceAttachmentOnCanvas : undefined
                  }
                  historyChangeUnavailable={historyChangeUnavailable}
                  onRegenerate={
                    onRegenerateLatestReply && !isLoading && index === messages.length - 1
                      ? onRegenerateLatestReply
                      : undefined
                  }
                  notifySuccess={notifySuccess}
                  t={t}
                  theme={theme}
                  columnTokens={columnTokens}
                />
              )}
              {anchoredTailByRow?.has(index) ? (
                <AnchoredTailCards placement="after">
                  {anchoredTailByRow.get(index)}
                </AnchoredTailCards>
              ) : null}
            </MeasuredChatRow>
          </React.Fragment>
        )
      })}
      {virtualized && virtualWindow.bottom > 0 ? (
        <div
          data-testid="chat-virtual-bottom-spacer"
          style={{
            height: virtualWindow.bottom,
            flexShrink: 0
          }}
        />
      ) : null}
      {columnStyle ? (
        // Always there in the column, also while it is empty: a card that arrives in a live
        // region that already exists is announced.
        <Box
          ref={tailRef}
          data-testid="chat-transcript-tail"
          aria-live="polite"
          sx={{
            display: 'flex',
            flexDirection: 'column',
            gap: `${COLUMN_ROW_GAP_PX}px`,
            minWidth: 0,
            flexShrink: 0,
            '&:not(:empty)': { mb: `${COLUMN_ROW_GAP_PX}px` }
          }}
        >
          {hasTail ? tail : null}
        </Box>
      ) : null}
      {hasTailEnd ? (
        <Box ref={tailEndRef} sx={{ flexShrink: 0, minWidth: 0 }}>
          {tailEnd}
        </Box>
      ) : null}
      {pendingConfirmation ? (
        <PendingConfirmationPanel
          confirmation={pendingConfirmation}
          active={active}
          onResolve={onResolvePendingConfirmation}
          columnStyle={columnStyle}
        />
      ) : null}
      {/* The working line is the last child, after the tail and the cards at its end. */}
      {hasTail || hasTailEnd ? (
        <Box
          ref={setWorkingLineHost}
          data-testid="chat-transcript-working-line"
          sx={{ flexShrink: 0, minWidth: 0, '&:not(:empty)': { mb: `${COLUMN_ROW_GAP_PX}px` } }}
        />
      ) : null}
      <div ref={messagesEndRef} />
    </Box>
  )
}

/** The command cards of one row: a column with the row gap, set off from the message. */
const AnchoredTailCards: React.FC<{
  placement: 'before' | 'after'
  children: React.ReactNode
}> = ({ placement, children }) => (
  <Box
    data-testid="chat-transcript-anchored-cards"
    data-placement={placement}
    sx={{
      display: 'flex',
      flexDirection: 'column',
      gap: `${COLUMN_ROW_GAP_PX}px`,
      minWidth: 0,
      ...(placement === 'before'
        ? { mb: `${COLUMN_ROW_GAP_PX}px` }
        : { mt: `${COLUMN_ROW_GAP_PX}px` })
    }}
  >
    {children}
  </Box>
)

const ContextCompressionSummaryCard: React.FC<{
  summary: string
  coveredMessageCount: number
  updatedAt?: number
  manual?: boolean
  t: TFunction<'translation'>
  theme: any
  columnTokens?: AgentColumnTokens
}> = ({ summary, coveredMessageCount, updatedAt, manual, t, theme, columnTokens }) => {
  const [expanded, setExpanded] = React.useState(false)
  const timeLabel = updatedAt
    ? new Date(updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : ''
  const triggerLabel = manual
    ? t('chat.context_summary_manual', { defaultValue: 'Manual' })
    : t('chat.context_summary_auto', { defaultValue: 'Automatic' })
  const title = t('chat.context_summary_title', { defaultValue: 'Context compressed' })
  const messageCountLabel = t('chat.context_summary_message_count', {
    defaultValue: '{{count}} messages',
    count: coveredMessageCount
  })
  const summaryLabel = t('chat.context_summary_expand_label', {
    defaultValue: 'Compressed context'
  })
  // Parsed again only when the summary changes; both layouts below show it.
  const summaryMarkdown = React.useMemo(
    () => <ReactMarkdown remarkPlugins={CHAT_REMARK_PLUGINS}>{summary}</ReactMarkdown>,
    [summary]
  )

  if (columnTokens) {
    // One-line accent banner; the summary opens below it in a capped scroll box.
    const border = `1px solid ${alpha(columnTokens.accent, 0.25)}`
    return (
      <Box sx={{ mb: `${COLUMN_ROW_GAP_PX}px`, minWidth: 0, flexShrink: 0 }}>
        <Box
          data-testid="chat-context-summary-card"
          sx={{
            border,
            borderRadius: `${columnTokens.radius.banner}px`,
            bgcolor: alpha(columnTokens.accent, 0.06),
            overflow: 'hidden'
          }}
        >
          <Box
            component="button"
            type="button"
            data-testid="chat-context-summary-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              width: '100%',
              minWidth: 0,
              m: 0,
              border: 0,
              padding: '6px 12px',
              bgcolor: 'transparent',
              color: columnTokens.text,
              cursor: 'pointer',
              font: 'inherit',
              fontSize: columnTokens.fontSize.small,
              lineHeight: '16px',
              textAlign: 'left',
              '&:focus-visible': columnTokens.focusRing
            }}
          >
            <Box
              component="span"
              sx={{
                color: columnTokens.accent,
                fontWeight: 500,
                whiteSpace: 'nowrap',
                flexShrink: 0
              }}
            >
              {title}
            </Box>
            <Box
              component="span"
              sx={{
                flex: 1,
                minWidth: 0,
                color: columnTokens.muted,
                fontSize: columnTokens.fontSize.micro,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap'
              }}
            >
              {messageCountLabel}
            </Box>
            <CollapseIcon
              sx={{
                fontSize: 14,
                flexShrink: 0,
                color: columnTokens.muted,
                transition: 'transform 120ms',
                transform: expanded ? 'rotate(180deg)' : undefined,
                '@media (prefers-reduced-motion: reduce)': { transition: 'none' }
              }}
            />
          </Box>
          {expanded ? (
            <Box
              data-testid="chat-context-summary-content"
              sx={{
                borderTop: border,
                padding: '8px 12px',
                maxHeight: '12rem',
                overflowY: 'auto',
                overflowX: 'hidden',
                overflowWrap: 'anywhere',
                fontSize: columnTokens.fontSize.small,
                lineHeight: 1.5,
                '& p': { m: '0 0 0.5em' },
                '& > :last-child': { mb: 0 },
                '& ul, & ol': { my: '0.4em', pl: '1.5em' },
                '& ul': { listStyleType: 'disc' },
                '& h1, & h2, & h3': { m: '0.8em 0 0.4em', fontSize: '1em', fontWeight: 600 },
                '& strong': { fontWeight: 600 },
                '& > :first-of-type': { mt: 0 },
                '& code': { fontFamily: columnTokens.monoFont, fontSize: '0.9em' }
              }}
            >
              {summaryMarkdown}
            </Box>
          ) : null}
        </Box>
      </Box>
    )
  }

  return (
    <Box sx={{ px: 2, mb: 1.5, display: 'flex', justifyContent: 'flex-start' }}>
      <Box
        data-testid="chat-context-summary-card"
        sx={{
          maxWidth: '85%',
          minWidth: expanded ? 'min(680px, 100%)' : 'min(420px, 100%)',
          borderRadius: '9px',
          border: '1px solid',
          borderColor:
            theme.palette.mode === 'light' ? 'rgba(124, 58, 237, 0.18)' : 'rgba(255,255,255,0.08)',
          bgcolor:
            theme.palette.mode === 'light' ? 'rgba(247, 244, 255, 0.92)' : 'rgba(48, 40, 53, 0.92)',
          boxShadow:
            theme.palette.mode === 'light'
              ? '0 8px 20px rgba(88, 28, 135, 0.08)'
              : '0 10px 24px rgba(0,0,0,0.18)',
          overflow: 'hidden'
        }}
      >
        <Box
          component="button"
          type="button"
          data-testid="chat-context-summary-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          sx={{
            width: '100%',
            border: 0,
            bgcolor: 'transparent',
            color: 'text.primary',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: 0.75,
            px: 1,
            py: 0.65,
            font: 'inherit',
            textAlign: 'left',
            '&:hover': {
              bgcolor:
                theme.palette.mode === 'light'
                  ? 'rgba(124, 58, 237, 0.06)'
                  : 'rgba(255,255,255,0.04)'
            }
          }}
        >
          <Typography component="span" sx={{ color: '#f59e0b', fontSize: 12, lineHeight: 1 }}>
            ◉
          </Typography>
          <Typography
            component="span"
            sx={{
              fontWeight: 800,
              fontSize: 12.5,
              color: theme.palette.mode === 'light' ? '#5b21b6' : '#f5d0fe',
              whiteSpace: 'nowrap'
            }}
          >
            {title}
          </Typography>
          <Typography
            component="span"
            sx={{
              minWidth: 0,
              flex: 1,
              color: 'text.secondary',
              fontSize: 11.5,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}
          >
            {triggerLabel} · {messageCountLabel}
            {timeLabel ? ` · ${timeLabel}` : ''}
          </Typography>
          {expanded ? (
            <CollapseIcon sx={{ fontSize: 17, color: 'text.secondary' }} />
          ) : (
            <ExpandIcon sx={{ fontSize: 17, color: 'text.secondary' }} />
          )}
        </Box>
        {expanded ? (
          <Box
            data-testid="chat-context-summary-content"
            sx={{
              px: 1.1,
              pb: 1,
              pt: 0.35,
              borderTop: '1px solid',
              borderColor:
                theme.palette.mode === 'light'
                  ? 'rgba(124, 58, 237, 0.14)'
                  : 'rgba(255,255,255,0.08)'
            }}
          >
            <Typography
              variant="caption"
              sx={{ display: 'block', mb: 0.65, color: 'text.secondary', fontWeight: 600 }}
            >
              ✓ {summaryLabel}
            </Typography>
            <Box
              sx={{
                maxHeight: 320,
                overflow: 'auto',
                borderRadius: '8px',
                bgcolor:
                  theme.palette.mode === 'light' ? 'rgba(255,255,255,0.76)' : 'rgba(0,0,0,0.18)',
                px: 1,
                py: 0.85,
                fontSize: 13,
                '& p': { my: 0.4 },
                '& ul, & ol': { my: 0.5, pl: 2.2 },
                '& h1, & h2, & h3': { mt: 1, mb: 0.55, fontSize: '0.92rem' },
                '& code': {
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                  fontSize: '0.84em'
                }
              }}
            >
              {summaryMarkdown}
            </Box>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}

const PendingConfirmationPanel: React.FC<{
  confirmation: ChatPendingConfirmation
  active: boolean
  onResolve?: (requestId: string, confirmed: boolean) => void
  columnStyle?: boolean
}> = ({ confirmation, active, onResolve, columnStyle }) => (
  // The Agent column already insets its rows by 8px and spaces them 12px apart.
  <Box sx={columnStyle ? { mb: `${COLUMN_ROW_GAP_PX}px`, flexShrink: 0 } : { px: 2, mb: 2 }}>
    <Box
      data-testid="chat-pending-confirmation"
      sx={{
        maxWidth: '85%',
        border: 1,
        borderColor: 'divider',
        borderRadius: 2,
        p: 1.5,
        bgcolor: 'background.paper',
        display: 'flex',
        flexDirection: 'column',
        gap: 1.25
      }}
    >
      <Typography variant="body2" sx={{ color: 'text.primary', lineHeight: 1.6 }}>
        {confirmation.prompt}
      </Typography>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        <Button
          variant="contained"
          size="small"
          disabled={!active}
          onClick={() => onResolve?.(confirmation.requestId, true)}
          sx={{ borderRadius: '18px', textTransform: 'none' }}
        >
          {confirmation.confirmLabel}
        </Button>
        <Button
          variant="outlined"
          size="small"
          disabled={!active}
          onClick={() => onResolve?.(confirmation.requestId, false)}
          sx={{ borderRadius: '18px', textTransform: 'none' }}
        >
          {confirmation.cancelLabel}
        </Button>
      </Box>
    </Box>
  </Box>
)

const ModelAttachmentCard: React.FC<{
  attachment: ChatAttachment
  onDownloadAttachment: (attachment: ChatAttachment) => void
  onSendModelToDcc: (attachment: ChatAttachment, target: DccBridgeTarget) => void
  t: TFunction<'translation'>
  theme: any
}> = ({ attachment, onDownloadAttachment, onSendModelToDcc, t, theme }) => {
  const sourceUrl = attachment.url || ''
  const isBridgeable = !!sourceUrl
  const attachmentFileName =
    attachment.fileName || getDownloadFileNameFromUrl(sourceUrl, 'model.glb')
  const isSupportedFormat = isSupportedDccBridgeModelSourceFormat(attachmentFileName)

  return (
    <Box
      draggable={isBridgeable}
      onDragStart={(event) => {
        if (!sourceUrl) return
        event.stopPropagation()
        event.dataTransfer.effectAllowed = 'copy'
        setAgentModel3DDragPayload(event.dataTransfer, sourceUrl)
      }}
      sx={{
        border: 1,
        borderColor: 'divider',
        borderRadius: '12px',
        p: 2,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 1,
        bgcolor: theme.palette.background.paper
      }}
    >
      <Model3DIcon sx={{ fontSize: 48, color: 'text.secondary' }} />
      <Typography variant="body2" color="text.secondary">
        {attachment.fileName || t('chat.model3d_file')}
      </Typography>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 1 }}>
        <Tooltip title={t('chat.download_attachment')}>
          <span>
            <IconButton size="small" onClick={() => onDownloadAttachment(attachment)}>
              <DownloadIcon />
            </IconButton>
          </span>
        </Tooltip>
        <Button
          size="small"
          variant="outlined"
          disabled={!isBridgeable || !isSupportedFormat}
          title={
            isBridgeable && !isSupportedFormat
              ? `Unsupported model format: ${attachmentFileName || 'model'}`
              : undefined
          }
          onClick={() => onSendModelToDcc(attachment, 'unity')}
        >
          {t('chat.send_to_unity', { defaultValue: 'Unity' })}
        </Button>
        <Button
          size="small"
          variant="outlined"
          disabled={!isBridgeable || !isSupportedFormat}
          title={
            isBridgeable && !isSupportedFormat
              ? `Unsupported model format: ${attachmentFileName || 'model'}`
              : undefined
          }
          onClick={() => onSendModelToDcc(attachment, 'unreal')}
        >
          {t('chat.send_to_unreal', { defaultValue: 'Unreal' })}
        </Button>
      </Box>
    </Box>
  )
}

const renderFileAttachmentIcon = (attachment: ChatAttachment) => {
  const kind = detectDisplayFileKind(attachment.fileName, attachment.mimeType)

  switch (kind) {
    case 'markdown':
    case 'text':
      return <TextFileIcon sx={{ fontSize: 36, color: '#38bdf8' }} />
    case 'word':
      return <WordFileIcon sx={{ fontSize: 36, color: '#60a5fa' }} />
    case 'powerpoint':
      return <PowerPointFileIcon sx={{ fontSize: 36, color: '#fb923c' }} />
    case 'pdf':
      return <PdfFileIcon sx={{ fontSize: 36, color: '#f87171' }} />
    case 'archive':
      return <ArchiveFileIcon sx={{ fontSize: 36, color: '#c084fc' }} />
    default:
      return <FileIcon sx={{ fontSize: 36, color: 'text.secondary' }} />
  }
}

const FileAttachmentCard: React.FC<{
  attachment: ChatAttachment
  ocrResult?: ChatAttachment['ocrResult']
  onDownloadAttachment: (attachment: ChatAttachment) => void
  t: TFunction<'translation'>
  theme: any
}> = ({ attachment, ocrResult, onDownloadAttachment, t, theme }) => {
  const folderBodyColor = theme.palette.mode === 'light' ? '#f8fafc' : '#1f2937'
  const folderTabColor = theme.palette.mode === 'light' ? '#eef2ff' : '#111827'
  // A report the request path refuses (no MAIN binding) is shown muted, with a short caption in
  // place of the meta label; opening, dragging and downloading the file itself stay as they are.
  // No aria-disabled on the card: it would expose the working Download button as disabled.
  // So is a bound report that MAIN refused at the last verification in this window.
  const refusedByMain = useReportBundleBindingRefused(attachment.reportBundleBinding)
  const reportUnavailable =
    isUnavailablePrimaryReportFile(attachment) ||
    (refusedByMain && isPrimaryReportFileDescriptor(attachment))

  return (
    <Box
      data-report-unavailable={reportUnavailable ? 'true' : undefined}
      draggable={Boolean(attachment.url)}
      onDragStart={(event) => {
        if (!attachment.url) return
        event.stopPropagation()
        event.dataTransfer.effectAllowed = 'copy'
        setAgentAttachmentDragPayload(event.dataTransfer, attachment, { ocrResult })
      }}
      sx={{
        position: 'relative',
        mt: 1.25,
        border: 1,
        borderColor: 'divider',
        borderRadius: '16px',
        p: 2,
        pt: 2.5,
        display: 'flex',
        alignItems: 'center',
        gap: 1.5,
        bgcolor: folderBodyColor,
        boxShadow: '0 10px 24px rgba(15,23,42,0.14)',
        cursor: 'default',
        overflow: 'visible',
        ...(reportUnavailable ? { opacity: getAgentColumnTokens(theme).disabledOpacity } : null),
        '&::before': {
          content: '""',
          position: 'absolute',
          left: 18,
          top: -11,
          width: 76,
          height: 16,
          border: '1px solid',
          borderBottom: 'none',
          borderColor: 'divider',
          borderRadius: '12px 12px 0 0',
          bgcolor: folderTabColor
        },
        '&:active': {
          cursor: 'default'
        }
      }}
    >
      {renderFileAttachmentIcon(attachment)}
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, mb: 0.25 }}>
          <Typography variant="caption" color="primary" sx={{ fontWeight: 700 }}>
            {getFileBadgeText(attachment.fileName, attachment.mimeType)}
          </Typography>
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {reportUnavailable
              ? t('chat.report_unavailable', { defaultValue: 'Unverified source' })
              : buildFileMetaLabel({
                  fileName: attachment.fileName,
                  mimeType: attachment.mimeType,
                  sizeBytes: attachment.sizeBytes
                })}
          </Typography>
        </Box>
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          {attachment.fileName || t('chat.file', { defaultValue: 'File' })}
        </Typography>
      </Box>
      <IconButton
        size="small"
        onClick={() => onDownloadAttachment(attachment)}
        title={t('chat.download_attachment')}
      >
        <DownloadIcon />
      </IconButton>
    </Box>
  )
}

const sortReportBundleAttachmentsForDisplay = (
  attachments: ChatAttachment[] | undefined
): ChatAttachment[] => {
  const visibleAttachments = getVisibleChatAttachments(attachments)
  if (!visibleAttachments.length) {
    return []
  }

  return [...visibleAttachments].sort((left, right) => {
    const leftRank =
      left.reportBundleRole === 'primary-report'
        ? 0
        : left.reportBundleRole === 'report-image'
          ? 1
          : left.reportBundleRole === 'report-ocr'
            ? 2
            : 3
    const rightRank =
      right.reportBundleRole === 'primary-report'
        ? 0
        : right.reportBundleRole === 'report-image'
          ? 1
          : right.reportBundleRole === 'report-ocr'
            ? 2
            : 3
    return leftRank - rightRank
  })
}

const TextDragHandle: React.FC<{
  content: string
  title: string
  columnTokens?: AgentColumnTokens
}> = ({ content, title, columnTokens }) => (
  <Tooltip title={title} placement="top">
    <IconButton
      size="small"
      draggable
      aria-label={title}
      onDragStart={(event) => {
        event.stopPropagation()
        event.dataTransfer.setData('text/plain', content || '')
        event.dataTransfer.effectAllowed = 'copy'
      }}
      sx={
        columnTokens
          ? ([
              columnActionButtonSx(columnTokens),
              { cursor: 'default', '&:active': { cursor: 'default' } }
            ] as SxProps<Theme>)
          : {
              color: 'text.disabled',
              width: 28,
              height: 28,
              cursor: 'default',
              '&:hover': { color: 'text.secondary' },
              '&:active': { cursor: 'default' }
            }
      }
    >
      <DragIndicatorIcon sx={{ fontSize: columnTokens ? COLUMN_ACTION_ICON_SIZE + 1 : 16 }} />
    </IconButton>
  </Tooltip>
)

const downloadTextContentFile = (
  content: string,
  fileName: string,
  mimeType: 'text/markdown;charset=utf-8' | 'text/plain;charset=utf-8'
) => {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

const getAttachmentDownloadFileName = (attachment: ChatAttachment): string => {
  const explicitFileName = attachment.fileName?.trim()
  if (explicitFileName) {
    return explicitFileName
  }

  const fallback =
    attachment.type === 'image'
      ? 'image.png'
      : attachment.type === 'video'
        ? 'video.mp4'
        : attachment.type === 'model3d'
          ? 'model.glb'
          : 'download'

  return getDownloadFileNameFromUrl(attachment.url, fallback)
}

const isDroppedImageFile = (file: File): boolean =>
  file.type.startsWith('image/') || /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(file.name)

const buildAttachmentDownloadMenuLabel = (
  attachment: ChatAttachment,
  t: TFunction<'translation'>
): string => {
  const fileName = getAttachmentDownloadFileName(attachment)

  switch (attachment.type) {
    case 'image':
      return t('chat.download_image_option', {
        fileName,
        defaultValue: `Image: ${fileName}`
      })
    case 'video':
      return t('chat.download_video_option', {
        fileName,
        defaultValue: `Video: ${fileName}`
      })
    case 'model3d':
      return t('chat.download_model_option', {
        fileName,
        defaultValue: `3D model: ${fileName}`
      })
    case 'file':
    default:
      return t('chat.download_file_option', {
        fileName,
        defaultValue: `File: ${fileName}`
      })
  }
}

// --- 用户消息编辑表单 ---
const UserMessageEditForm: React.FC<{
  message: ChatMessage
  index: number
  /** History the send of this edit keeps (already projected for the skill). */
  historyPrefix: ChatMessage[]
  editingContent: string
  onSetEditingContent: (content: string) => void
  onDropImageAttachments?: (files: File[]) => Promise<ChatAttachment[]>
  onRegisterEditingAttachmentReceiver?: (
    receiver: ((attachment: ChatAttachment) => void) | null
  ) => void
  preflightReports?: (
    prefix: ChatMessage[],
    attachments: ChatAttachment[] | undefined
  ) => Promise<void>
  onCancel: () => void
  onSubmit: (content: string, attachments?: ChatAttachment[]) => void
  savedChatScrollPositionRef: React.MutableRefObject<{
    bottomOffset: number
    scrollLeft: number
  } | null>
  isLight: boolean
  columnTokens?: AgentColumnTokens
}> = ({
  message,
  historyPrefix,
  editingContent,
  onSetEditingContent,
  onDropImageAttachments,
  onRegisterEditingAttachmentReceiver,
  preflightReports,
  onCancel,
  onSubmit,
  savedChatScrollPositionRef,
  isLight,
  columnTokens
}) => {
  const { t } = useTranslation()
  const nextAttachmentId = React.useRef(0)
  const makeEditingEntry = (attachment: ChatAttachment) => ({
    attachment,
    id: nextAttachmentId.current++
  })
  const [editingEntries, setEditingEntries] = React.useState(() =>
    (message.attachments ?? []).map(makeEditingEntry)
  )
  const [editingSource] = React.useState(() => structuredClone(message))
  const sourceChanged = !isEqual(editingSource, message)
  const editingAttachments = editingEntries.map((entry) => entry.attachment)
  const [attachmentError, setAttachmentError] = React.useState<string | null>(null)
  // One MAIN report preflight at a time; a result that arrives after the form closed is ignored.
  const reportPreflightRef = React.useRef<symbol | null>(null)
  // Save shows busy while MAIN verifies (bounded by the preflight's own timeout).
  const [reportChecking, setReportChecking] = React.useState(false)
  React.useEffect(
    () => () => {
      reportPreflightRef.current = null
    },
    []
  )
  // What the form holds now, read when an async report preflight returns: a submit goes ahead
  // only when the source message, the text and the attachments are still the checked ones.
  const latestEditStateRef = React.useRef({ message, content: '', attachments: editingAttachments })
  latestEditStateRef.current = {
    message,
    content: editingContent.trim(),
    attachments: editingAttachments
  }
  const [isDraggingImage, setIsDraggingImage] = React.useState(false)
  const pendingImageImportsRef = React.useRef(new Set<symbol>())
  const [pendingImageImportCount, setPendingImageImportCount] = React.useState(0)
  React.useLayoutEffect(() => {
    const pendingImports = pendingImageImportsRef.current
    return () => pendingImports.clear()
  }, [])
  const overImageLimit =
    editingAttachments.filter((attachment) => attachment.type === 'image').length >
    DEFAULT_CHAT_IMAGE_COUNT_LIMIT
  const visibleEntries = editingEntries.filter(({ attachment }) =>
    overImageLimit
      ? attachment.type === 'image' || attachment.hiddenFromChatView !== true
      : attachment.hiddenFromChatView !== true
  )
  const imageEntries = visibleEntries.filter(({ attachment }) => attachment.type === 'image')
  const nonImageEntries = visibleEntries.filter(({ attachment }) => attachment.type !== 'image')
  const removeAttachment = (id: number): void => {
    setEditingEntries((current) => current.filter((entry) => entry.id !== id))
  }
  const handleImageDragOver = React.useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      const hasFiles = Array.from(event.dataTransfer.types || []).some(
        (type) => type === 'Files' || type.startsWith('image/')
      )
      if (!hasFiles || !onDropImageAttachments) return
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      setIsDraggingImage(true)
    },
    [onDropImageAttachments]
  )
  const handleImageDragLeave = React.useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      const hasFiles = Array.from(event.dataTransfer.types || []).some(
        (type) => type === 'Files' || type.startsWith('image/')
      )
      if (!onDropImageAttachments || !hasFiles) return
      event.preventDefault()
      event.stopPropagation()
      const relatedTarget = event.relatedTarget as Node | null
      if (!relatedTarget || !event.currentTarget.contains(relatedTarget)) {
        setIsDraggingImage(false)
      }
    },
    [onDropImageAttachments]
  )
  const handleImageDrop = React.useCallback(
    async (event: React.DragEvent<HTMLDivElement>) => {
      setIsDraggingImage(false)
      const files = Array.from(event.dataTransfer.files || []).filter(isDroppedImageFile)
      if (!onDropImageAttachments || files.length === 0) return
      // ChatPage owns external image metadata, accompanying text, and destination guards.
      if (
        typeof event.dataTransfer.getData === 'function' &&
        getDroppedLocalImageContent(event.dataTransfer).fileUrls.length
      )
        return

      event.preventDefault()
      event.stopPropagation()
      if (files.length > DEFAULT_CHAT_IMAGE_COUNT_LIMIT) {
        setAttachmentError(t('chat.image_count_over_limit'))
        return
      }
      setAttachmentError(null)
      const operation = Symbol('edit-image-import')
      const pendingImports = pendingImageImportsRef.current
      pendingImports.add(operation)
      setPendingImageImportCount(pendingImports.size)
      try {
        const attachments = await onDropImageAttachments(files)
        if (!pendingImports.has(operation)) return
        if (attachments.length > 0) {
          const entries = attachments.map(makeEditingEntry)
          setEditingEntries((current) => [...current, ...entries])
        }
      } catch (error) {
        if (!pendingImports.has(operation)) return
        setAttachmentError(error instanceof Error ? error.message : String(error))
      } finally {
        if (pendingImports.delete(operation)) {
          setPendingImageImportCount(pendingImports.size)
        }
      }
    },
    [onDropImageAttachments]
  )

  React.useEffect(() => {
    if (!onRegisterEditingAttachmentReceiver) return
    const receiveAttachment = (attachment: ChatAttachment) => {
      if (attachment.type !== 'image') return
      setAttachmentError(null)
      const entry = makeEditingEntry(attachment)
      // Every receiver invocation represents a distinct incoming occurrence.
      // Source URL/name equality does not establish event identity or user intent.
      setEditingEntries((current) => [...current, entry])
    }
    onRegisterEditingAttachmentReceiver(receiveAttachment)
    return () => onRegisterEditingAttachmentReceiver(null)
  }, [onRegisterEditingAttachmentReceiver])
  const editorRef = React.useRef<HTMLTextAreaElement | null>(null)
  const initialCaretPositionRef = React.useRef(editingContent.length)
  const hasPositionedInitialCaretRef = React.useRef(false)
  const pendingSelectionRef = React.useRef<{
    start: number
    end: number
    scrollTop: number
    scrollLeft: number
    chatScrollTop: number | null
    chatScrollLeft: number | null
    value: string
  } | null>(null)
  const userBubbleBg = isLight ? '#eee7ff' : '#6f5bd6'
  const userBubbleText = columnTokens ? columnTokens.text : isLight ? '#2f235f' : '#ffffff'
  const editRadius = columnTokens ? `${columnTokens.radius.shell}px` : '18px'
  const editButtonSx = columnTokens
    ? {
        minWidth: 0,
        px: '10px',
        py: '4px',
        borderRadius: `${columnTokens.radius.control}px`,
        fontSize: columnTokens.fontSize.small,
        lineHeight: '16px',
        textTransform: 'none'
      }
    : { borderRadius: '18px', textTransform: 'none' }

  React.useLayoutEffect(() => {
    const editor = editorRef.current
    if (!editor) return

    const chatScrollContainer = editor.closest(
      '[data-chat-scroll-container="true"]'
    ) as HTMLElement | null
    const savedChatScrollPosition = savedChatScrollPositionRef.current
    const restoreSavedChatScrollPosition = () => {
      if (!chatScrollContainer || !savedChatScrollPosition) return
      chatScrollContainer.scrollTop =
        chatScrollContainer.scrollHeight -
        chatScrollContainer.clientHeight -
        savedChatScrollPosition.bottomOffset
      chatScrollContainer.scrollLeft = savedChatScrollPosition.scrollLeft
    }
    const pendingSelection = pendingSelectionRef.current
    if (pendingSelection) {
      pendingSelectionRef.current = null
      editor.setSelectionRange(pendingSelection.start, pendingSelection.end)
      editor.scrollTop = pendingSelection.scrollTop
      editor.scrollLeft = pendingSelection.scrollLeft
      if (
        chatScrollContainer &&
        pendingSelection.chatScrollTop !== null &&
        pendingSelection.chatScrollLeft !== null
      ) {
        chatScrollContainer.scrollTop = pendingSelection.chatScrollTop
        chatScrollContainer.scrollLeft = pendingSelection.chatScrollLeft
      }
      return
    }

    if (!hasPositionedInitialCaretRef.current) {
      hasPositionedInitialCaretRef.current = true
      const caretPosition = initialCaretPositionRef.current
      restoreSavedChatScrollPosition()
      editor.focus({ preventScroll: true })
      editor.setSelectionRange(caretPosition, caretPosition)
      editor.scrollTop = editor.scrollHeight
      restoreSavedChatScrollPosition()
      const frame = window.requestAnimationFrame(restoreSavedChatScrollPosition)
      return () => window.cancelAnimationFrame(frame)
    }

    return undefined
  }, [editingContent, savedChatScrollPositionRef])

  const handleEditorChange = React.useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      const editor = event.currentTarget
      const chatScrollContainer = editor.closest(
        '[data-chat-scroll-container="true"]'
      ) as HTMLElement | null
      pendingSelectionRef.current = {
        start: editor.selectionStart,
        end: editor.selectionEnd,
        scrollTop: editor.scrollTop,
        scrollLeft: editor.scrollLeft,
        chatScrollTop: chatScrollContainer?.scrollTop ?? null,
        chatScrollLeft: chatScrollContainer?.scrollLeft ?? null,
        value: editor.value
      }
      onSetEditingContent(editor.value)
    },
    [onSetEditingContent]
  )

  return (
    <Box
      sx={
        columnTokens
          ? { display: 'flex', justifyContent: 'flex-end' }
          : { px: 2, mb: 2, display: 'flex', justifyContent: 'flex-end' }
      }
    >
      <Box
        data-testid="edit-message-bubble"
        sx={
          columnTokens
            ? {
                // The bubble stays while editing; it widens to 92% of the list.
                maxWidth: '92%',
                width: '100%',
                minWidth: 0,
                boxSizing: 'border-box',
                bgcolor: columnTokens.surface,
                color: columnTokens.text,
                borderRadius: `${columnTokens.radius.shell}px`,
                padding: '9px 14px 12px'
              }
            : { maxWidth: '85%', width: '100%' }
        }
      >
        {columnTokens ? (
          <ColumnUserCaption tokens={columnTokens} label={t('chat.transcript.you')} />
        ) : null}
        {imageEntries.length > 0 ? (
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 1 }}>
            {imageEntries.map(({ attachment, id }, attachmentIndex) => (
              <Box key={id} sx={{ position: 'relative', width: 168, height: 128 }}>
                <ChatImage
                  src={normalizeLocalMediaUrl(attachment.url)}
                  media={attachment.media}
                  alt={attachment.fileName || `Edit image ${attachmentIndex + 1}`}
                  sourceWidth={attachment.sourceWidth}
                  sourceHeight={attachment.sourceHeight}
                  maxHeight={128}
                  onPreview={() => undefined}
                  onContextMenu={(event) => event.preventDefault()}
                />
                <IconButton
                  size="small"
                  aria-label={`Remove ${attachment.fileName || 'image'}`}
                  onClick={() => removeAttachment(id)}
                  sx={{
                    position: 'absolute',
                    top: 4,
                    right: 4,
                    p: 0.25,
                    color: 'common.white',
                    bgcolor: 'rgba(0,0,0,0.55)',
                    '&:hover': { bgcolor: 'rgba(0,0,0,0.75)' }
                  }}
                >
                  <CloseIcon sx={{ fontSize: 16 }} />
                </IconButton>
                <Typography
                  variant="caption"
                  sx={{
                    position: 'absolute',
                    left: 6,
                    right: 6,
                    bottom: 5,
                    px: 0.5,
                    borderRadius: 0.5,
                    color: 'common.white',
                    bgcolor: 'rgba(0,0,0,0.55)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap'
                  }}
                >
                  {attachment.fileName ||
                    t('chat.image_n', {
                      index: attachmentIndex + 1,
                      defaultValue: `Image ${attachmentIndex + 1}`
                    })}
                </Typography>
              </Box>
            ))}
          </Box>
        ) : null}
        {nonImageEntries.length > 0 ? (
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 1 }}>
            {nonImageEntries.map(({ attachment, id }) => (
              <Box
                key={id}
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 0.75,
                  maxWidth: 300,
                  pl: 1.25,
                  pr: 0.25,
                  py: 0.25,
                  borderRadius: 1,
                  bgcolor: 'action.selected'
                }}
              >
                <ImageIcon sx={{ fontSize: 16, color: 'text.secondary', flexShrink: 0 }} />
                <Typography
                  variant="body2"
                  sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                >
                  {attachment.fileName || t('chat.attachment', { defaultValue: 'Attachment' })}
                </Typography>
                <IconButton
                  size="small"
                  aria-label={t('chat.remove_attachment_named', {
                    name:
                      attachment.fileName || t('chat.attachment', { defaultValue: 'attachment' }),
                    defaultValue: `Remove ${attachment.fileName || 'attachment'}`
                  })}
                  onClick={() => removeAttachment(id)}
                  sx={{ flexShrink: 0 }}
                >
                  <CloseIcon sx={{ fontSize: 16 }} />
                </IconButton>
              </Box>
            ))}
          </Box>
        ) : null}
        <Box
          data-testid="edit-message-composer"
          aria-busy={pendingImageImportCount > 0}
          onDragOver={handleImageDragOver}
          onDragLeave={handleImageDragLeave}
          onDrop={(event) => void handleImageDrop(event)}
          sx={{
            position: 'relative',
            borderRadius: editRadius,
            outline: isDraggingImage ? '2px dashed' : 'none',
            outlineColor: 'primary.main',
            outlineOffset: 2,
            transition: 'outline-color 120ms ease'
          }}
        >
          <TextField
            fullWidth
            multiline
            inputRef={editorRef}
            value={editingContent}
            onChange={handleEditorChange}
            onKeyDown={(e) => {
              // Keys pressed during IME composition (isComposing, or keyCode 229) belong to the
              // IME: an Escape there cancels the composition, not the message edit.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Escape') onCancel()
            }}
            variant="outlined"
            sx={{
              '& .MuiOutlinedInput-root': {
                borderRadius: editRadius,
                bgcolor: columnTokens ? 'transparent' : userBubbleBg,
                ...(columnTokens
                  ? {
                      padding: '8px 12px',
                      fontSize: columnTokens.fontSize.base,
                      lineHeight: columnTokens.bodyLineHeight
                    }
                  : {})
              },
              '& .MuiInputBase-input': {
                color: userBubbleText
              }
            }}
          />
        </Box>
        {sourceChanged ? (
          <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.25 }}>
            {t('chat.edit_message_changed')}
          </Typography>
        ) : null}
        {attachmentError ? (
          <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.25 }}>
            {attachmentError}
          </Typography>
        ) : null}
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, mt: 1 }}>
          <Button variant="text" size="small" onClick={onCancel} sx={editButtonSx}>
            {t('chat.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            variant="contained"
            size="small"
            disabled={
              sourceChanged ||
              !editingContent.trim() ||
              pendingImageImportCount > 0 ||
              reportChecking
            }
            startIcon={
              pendingImageImportCount > 0 || reportChecking ? (
                <CircularProgress size={12} color="inherit" />
              ) : null
            }
            onClick={() => {
              const newContent = editingContent.trim()
              if (sourceChanged || !newContent || pendingImageImportsRef.current.size > 0) return
              try {
                assertExplicitUserImageCount(editingAttachments)
              } catch {
                setAttachmentError(t('chat.image_count_over_limit'))
                return
              }
              try {
                assertNoUnverifiedPrimaryReports([
                  ...historyPrefix,
                  { attachments: editingAttachments }
                ])
              } catch (error) {
                setAttachmentError(error instanceof Error ? error.message : String(error))
                return
              }
              const submittedAttachments =
                editingAttachments.length > 0 ? editingAttachments : undefined
              if (
                preflightReports &&
                [...historyPrefix, { attachments: editingAttachments }].some((entry) =>
                  entry.attachments?.some(isPrimaryReportFileDescriptor)
                )
              ) {
                if (reportPreflightRef.current) return
                const preflight = Symbol('edit-report-preflight')
                reportPreflightRef.current = preflight
                setReportChecking(true)
                void Promise.resolve()
                  .then(() => preflightReports(historyPrefix, submittedAttachments))
                  .then(
                    () => {
                      if (reportPreflightRef.current !== preflight) return
                      reportPreflightRef.current = null
                      setReportChecking(false)
                      // Changed while MAIN answered: keep the form, a new Save checks again.
                      const latest = latestEditStateRef.current
                      if (
                        !isEqual(editingSource, latest.message) ||
                        latest.content !== newContent ||
                        !isEqual(latest.attachments, editingAttachments) ||
                        pendingImageImportsRef.current.size > 0
                      ) {
                        return
                      }
                      onSubmit(newContent, submittedAttachments)
                    },
                    (error: unknown) => {
                      if (reportPreflightRef.current !== preflight) return
                      reportPreflightRef.current = null
                      setReportChecking(false)
                      setAttachmentError(error instanceof Error ? error.message : String(error))
                    }
                  )
                return
              }
              onSubmit(newContent, submittedAttachments)
            }}
            sx={editButtonSx}
          >
            {t('chat.save_and_rerun', { defaultValue: 'Save & Rerun' })}
          </Button>
        </Box>
      </Box>
    </Box>
  )
}

/** The muted "You" line at the top of a user bubble in the Agent column. */
const ColumnUserCaption: React.FC<{ tokens: AgentColumnTokens; label: string }> = ({
  tokens,
  label
}) => (
  <Typography
    component="div"
    data-testid="user-message-caption"
    sx={{
      mb: '4px',
      fontSize: tokens.fontSize.small,
      lineHeight: '16px',
      color: tokens.muted,
      userSelect: 'none',
      cursor: 'default'
    }}
  >
    {label}
  </Typography>
)

/** A disabled button gets no pointer events, so the tooltip with the reason needs a wrapper. */
const HistoryChangeTooltip: React.FC<{
  title: string
  unavailable?: string
  children: React.ReactElement
}> = ({ title, unavailable, children }) => (
  <Tooltip title={unavailable ?? title} placement="top">
    {unavailable ? <span>{children}</span> : children}
  </Tooltip>
)

// --- 用户消息气泡 ---
// The message rows below are memoized: every prop they get must keep its identity between list
// renders (no inline functions or objects, except on the last row), and messages and their
// attachments must never be changed in place, or a row would not update.
type UserMessageBubbleProps = {
  message: ChatMessage
  index: number
  active: boolean
  isLight: boolean
  onStartEditing: (index: number, content: string) => void
  historyChangeUnavailable?: string
  onPreviewImage: (url: string) => void
  onImageContextMenu: (event: React.MouseEvent, imageUrl: string) => void
  onDownloadAttachment: (attachment: ChatAttachment) => void
  onSendModelToDcc: (attachment: ChatAttachment, target: DccBridgeTarget) => void
  t: TFunction<'translation'>
  theme: any
  columnTokens?: AgentColumnTokens
}
const UserMessageBubble = React.memo(function UserMessageBubble({
  message,
  index,
  active,
  isLight,
  onStartEditing,
  historyChangeUnavailable,
  onPreviewImage,
  onImageContextMenu,
  onDownloadAttachment,
  onSendModelToDcc,
  t,
  theme,
  columnTokens
}: UserMessageBubbleProps) {
  const visibleAttachments = sortReportBundleAttachmentsForDisplay(message.attachments)
  const attachmentKeys = useChatAttachmentRenderKeys(visibleAttachments)
  const userBubbleBg = isLight ? '#eee7ff' : '#6f5bd6'
  const userBubbleText = isLight ? '#2f235f' : '#ffffff'
  const columnActionSx = columnTokens ? columnActionButtonSx(columnTokens) : undefined

  return (
    <Box
      sx={
        columnTokens
          ? { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', minWidth: 0 }
          : {
              display: 'flex',
              flexDirection: 'column',
              justifyContent: 'flex-end',
              alignItems: 'flex-end',
              mb: 2,
              px: 2
            }
      }
    >
      <Box
        data-testid="user-message-bubble"
        sx={{
          position: 'relative',
          wordWrap: 'break-word',
          wordBreak: 'break-word',
          overflowWrap: 'break-word',
          userSelect: 'text',
          WebkitUserSelect: 'text',
          cursor: 'text',
          ...(columnTokens
            ? {
                // Neutral surface, shrink-to-fit, at most 80% of the list.
                maxWidth: '80%',
                minWidth: 0,
                boxSizing: 'border-box',
                bgcolor: columnTokens.surface,
                color: columnTokens.text,
                borderRadius: `${columnTokens.radius.shell}px`,
                padding: '9px 14px 12px'
              }
            : { maxWidth: '85%', bgcolor: userBubbleBg, borderRadius: '18px', px: 3, py: 2 })
        }}
      >
        {columnTokens ? (
          <ColumnUserCaption tokens={columnTokens} label={t('chat.transcript.you')} />
        ) : null}
        {visibleAttachments.length > 0 && (
          <Box
            data-chat-user-attachments="true"
            sx={{
              mb: message.content ? (columnTokens ? '6px' : 1.5) : 0,
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'flex-start',
              ...(columnTokens ? { gap: '6px' } : {})
            }}
          >
            {visibleAttachments.map((attachment, attIdx) => (
              <Box
                key={attachmentKeys[attIdx]}
                sx={{
                  mb: columnTokens ? 0 : 1,
                  width: '100%',
                  display: 'flex',
                  justifyContent: 'flex-start'
                }}
              >
                {attachment.type === 'image' ? (
                  <ChatImage
                    src={normalizeLocalMediaUrl(attachment.url)}
                    media={attachment.media}
                    alt={t('chat.attachment_image_alt', {
                      index: attIdx + 1,
                      defaultValue: 'Attachment image {{index}}'
                    })}
                    sourceWidth={attachment.sourceWidth}
                    sourceHeight={attachment.sourceHeight}
                    maxHeight={200}
                    onPreview={(original) => onPreviewImage(original ?? attachment.url)}
                    onContextMenu={(event, original) =>
                      onImageContextMenu(event, original ?? attachment.url)
                    }
                  />
                ) : attachment.type === 'video' ? (
                  <video
                    src={normalizeLocalMediaUrl(attachment.url)}
                    controls
                    preload="metadata"
                    style={{
                      maxWidth: '100%',
                      maxHeight: '400px',
                      borderRadius: '12px',
                      display: 'block'
                    }}
                  />
                ) : attachment.type === 'model3d' ? (
                  <ModelAttachmentCard
                    attachment={attachment}
                    onDownloadAttachment={onDownloadAttachment}
                    onSendModelToDcc={onSendModelToDcc}
                    t={t}
                    theme={theme}
                  />
                ) : attachment.type === 'file' ? (
                  <FileAttachmentCard
                    attachment={attachment}
                    ocrResult={attachment.ocrResult ?? message.ocrResult}
                    onDownloadAttachment={onDownloadAttachment}
                    t={t}
                    theme={theme}
                  />
                ) : null}
              </Box>
            ))}
          </Box>
        )}
        {/* 用户文本 */}
        {message.content && (
          <Typography
            variant="body1"
            sx={{
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              overflowWrap: 'break-word',
              ...(columnTokens
                ? {
                    color: columnTokens.text,
                    fontSize: columnTokens.fontSize.base,
                    lineHeight: columnTokens.bodyLineHeight
                  }
                : { color: userBubbleText, lineHeight: 1.6 })
            }}
          >
            {message.content}
          </Typography>
        )}
      </Box>
      {/* Keep footer actions available without requiring a hover path from the bubble. */}
      <Box
        className="user-msg-actions"
        data-testid="user-message-actions"
        sx={{
          position: 'relative',
          zIndex: 1,
          display: 'flex',
          alignItems: 'center',
          gap: columnTokens ? '4px' : 0,
          mt: columnTokens ? '4px' : 0.5,
          mr: 0,
          opacity: 1,
          visibility: 'visible',
          pointerEvents: 'auto',
          '& .MuiIconButton-root': {
            visibility: 'visible',
            pointerEvents: 'auto'
          }
        }}
      >
        <CopiableIconButton
          copyLabel={t('chat.copy_prompt')}
          copiedLabel={t('chat.prompt_copied')}
          content={message.content || ''}
          active={active}
          iconSize={columnTokens ? COLUMN_ACTION_ICON_SIZE : undefined}
          buttonSx={
            columnActionSx ?? {
              color: 'text.disabled',
              width: 28,
              height: 28,
              '&:hover': { color: 'text.secondary' },
              '&.MuiButtonBase-root.MuiIconButton-colorSuccess': {
                color: 'success.main'
              }
            }
          }
        />
        <HistoryChangeTooltip title={t('chat.edit_message')} unavailable={historyChangeUnavailable}>
          <IconButton
            size="small"
            {...(historyChangeUnavailable
              ? { disabled: true, 'aria-label': t('chat.edit_message') }
              : {})}
            onClick={() => onStartEditing(index, message.content || '')}
            sx={
              columnActionSx ?? {
                color: 'text.disabled',
                width: 28,
                height: 28,
                '&:hover': { color: 'text.secondary' }
              }
            }
          >
            <EditIcon sx={{ fontSize: columnTokens ? COLUMN_ACTION_ICON_SIZE : 14 }} />
          </IconButton>
        </HistoryChangeTooltip>
        {message.content ? (
          <TextDragHandle
            content={message.content}
            title={t('chat.drag_prompt_to_canvas', { defaultValue: 'Drag prompt to canvas' })}
            columnTokens={columnTokens}
          />
        ) : null}
      </Box>
    </Box>
  )
})

// --- AI 消息气泡 ---
type AssistantMessageBubbleProps = {
  message: ChatMessage
  replyDownloadBaseName: string
  replyDownloadMode: AssistantReplyDownloadMode
  batchSidecarExportEntries?: AssistantSidecarExportEntry[]
  active: boolean
  isLight: boolean
  isLoading: boolean
  loadingStatus?: ChatLoadingStatus
  onPreviewImage: (url: string) => void
  onImageContextMenu: (event: React.MouseEvent, imageUrl: string) => void
  onDownloadAttachment: (attachment: ChatAttachment) => void
  onSendModelToDcc: (attachment: ChatAttachment, target: DccBridgeTarget) => void
  onPlaceAttachmentOnCanvas?: ChatMessageListProps['onPlaceAttachmentOnCanvas']
  onRegenerate?: () => void
  historyChangeUnavailable?: string
  notifySuccess: (msg: string) => void
  t: TFunction<'translation'>
  theme: any
  columnTokens?: AgentColumnTokens
  /** When set, the working line is drawn there (below the transcript tail) instead of inline. */
  workingLineHost?: HTMLElement | null
  /** No working line at all, e.g. while an approval card waits for the user. */
  workingLineHidden?: boolean
}
const AssistantMessageBubble = React.memo(function AssistantMessageBubble({
  message,
  replyDownloadBaseName,
  replyDownloadMode,
  batchSidecarExportEntries,
  active,
  isLight,
  isLoading,
  loadingStatus,
  workingLineHost,
  workingLineHidden = false,
  onPreviewImage,
  onImageContextMenu,
  onDownloadAttachment,
  onSendModelToDcc,
  onPlaceAttachmentOnCanvas,
  onRegenerate,
  historyChangeUnavailable,
  notifySuccess,
  t,
  theme,
  columnTokens
}: AssistantMessageBubbleProps) {
  const visibleAttachments = sortReportBundleAttachmentsForDisplay(message.attachments)
  const attachmentKeys = useChatAttachmentRenderKeys(visibleAttachments)
  const { visibleContent, reasoningText, isThinkingInProgress } =
    message.role === 'assistant'
      ? resolveMessageReasoning({
          content: message.content ?? '',
          reasoningContent: message.reasoningContent,
          isStreaming: isLoading
        })
      : { visibleContent: message.content ?? '', reasoningText: '', isThinkingInProgress: false }
  const hasReasoning = Boolean(reasoningText || isThinkingInProgress)
  const retry = isLoading ? loadingStatus?.retry : undefined
  // The countdown shows whole seconds, so `retryNow` (an absolute timestamp like Date.now())
  // only needs to move when the displayed second changes. The 250 ms tick still runs and
  // re-derives the remaining time from nextRetryAt, so the value the user sees at any moment is
  // the same as before; setState (and the bubble re-render) fires at most once per second.
  const retryNextRetryAt = retry?.nextRetryAt
  const [retryNow, setRetryNow] = React.useState(Date.now)
  React.useEffect(() => {
    if (retryNextRetryAt === undefined) return
    const tick = (current: number): number => {
      // Once the deadline passes the displayed second is 0 (clamped by Math.min).
      const next = Math.min(retryNextRetryAt, Date.now())
      // Same displayed second (ms differ, ceil agrees): keep the old value, no re-render.
      return Math.ceil((retryNextRetryAt - next) / 1000) ===
        Math.ceil((retryNextRetryAt - current) / 1000)
        ? current
        : next
    }
    setRetryNow(tick)
    const timer = setInterval(() => {
      setRetryNow(tick)
    }, 250)
    return () => clearInterval(timer)
  }, [retryNextRetryAt])
  const retrySeconds = retry ? Math.max(0, Math.ceil((retry.nextRetryAt - retryNow) / 1000)) : 0
  const loadingDetail = retry
    ? retrySeconds > 0
      ? t('chat.loading_auto_retry_wait', { attempt: retry.attempt, seconds: retrySeconds })
      : t('chat.loading_auto_retry_active', { attempt: retry.attempt })
    : loadingStatus?.detail
  const loadingProgress = formatChatLoadingStatusProgress(loadingStatus)
  const showLoadingStatus = isLoading && Boolean(loadingStatus?.label)
  const renderWorkingLine = (label: string): React.ReactNode => {
    // Agent column (owner's request): a running image tool shows only in its tool row, and
    // routine request phases read like Kohaku, "KohakUwUing...", without step or detail.
    if (workingLineHidden || (columnTokens && loadingStatus?.presentation === 'tool-row-only'))
      return null
    const routine =
      Boolean(columnTokens) &&
      !retry &&
      (!loadingStatus?.label || loadingStatus.presentation === 'routine')
    const line = (
      <AssistantLoadingStatus
        label={routine ? t('chat.agent_processing') : label}
        progress={routine ? undefined : loadingProgress}
        detail={routine ? undefined : loadingDetail}
        theme={theme}
        columnTokens={columnTokens}
      />
    )
    return workingLineHost ? createPortal(line, workingLineHost) : line
  }

  return (
    <Box sx={columnTokens ? { minWidth: 0 } : { px: 2 }}>
      <Box
        data-testid="assistant-message-parts"
        sx={{
          flex: 1,
          minWidth: 0,
          wordBreak: 'break-word',
          overflowWrap: 'break-word',
          // No bubble in the Agent column: a plain column of parts, 6px apart, at most 90% wide.
          ...(columnTokens
            ? {
                maxWidth: '90%',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                fontSize: columnTokens.fontSize.base,
                lineHeight: columnTokens.bodyLineHeight
              }
            : {})
        }}
      >
        {hasReasoning && (
          <ChatReasoningBlock
            reasoningText={reasoningText}
            isThinkingInProgress={isThinkingInProgress}
            durationMs={message.reasoningDurationMs}
            columnTokens={columnTokens}
          />
        )}
        <ChatToolCalls
          history={message.toolHistory}
          live={isLoading}
          columnStyle={Boolean(columnTokens)}
        />
        {/* AI 附件 */}
        {visibleAttachments.length > 0 && (
          <Box
            sx={
              columnTokens
                ? { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }
                : { mb: visibleContent ? 1.5 : 0 }
            }
          >
            {visibleAttachments.map((attachment, attIdx) => (
              <Box key={attachmentKeys[attIdx]} sx={{ mb: columnTokens ? 0 : 1 }}>
                {attachment.type === 'image' ? (
                  <ChatImage
                    src={normalizeLocalMediaUrl(attachment.url)}
                    media={attachment.media}
                    alt={t('chat.attachment_image_alt', {
                      index: attIdx + 1,
                      defaultValue: 'Attachment image {{index}}'
                    })}
                    sourceWidth={attachment.sourceWidth}
                    sourceHeight={attachment.sourceHeight}
                    maxHeight={600}
                    onPreview={(original) => onPreviewImage(original ?? attachment.url)}
                    onContextMenu={(event, original) =>
                      onImageContextMenu(event, original ?? attachment.url)
                    }
                  />
                ) : attachment.type === 'video' ? (
                  <AssistantVideoPlayer url={attachment.url} fileName={attachment.fileName} />
                ) : attachment.type === 'model3d' ? (
                  <ModelAttachmentCard
                    attachment={attachment}
                    onDownloadAttachment={onDownloadAttachment}
                    onSendModelToDcc={onSendModelToDcc}
                    t={t}
                    theme={theme}
                  />
                ) : attachment.type === 'file' ? (
                  <FileAttachmentCard
                    attachment={attachment}
                    ocrResult={attachment.ocrResult ?? message.ocrResult}
                    onDownloadAttachment={onDownloadAttachment}
                    t={t}
                    theme={theme}
                  />
                ) : null}
              </Box>
            ))}
          </Box>
        )}
        {/* AI 文本回复（Markdown 渲染） */}
        {visibleContent || (visibleAttachments.length > 0 && !showLoadingStatus) ? (
          <AssistantMarkdownContent
            content={visibleContent}
            isLoading={isLoading}
            replyDownloadBaseName={replyDownloadBaseName}
            downloadMode={replyDownloadMode}
            batchSidecarExportEntries={batchSidecarExportEntries}
            attachments={visibleAttachments}
            attachmentKeys={attachmentKeys}
            active={active}
            isLight={isLight}
            onPreviewImage={onPreviewImage}
            onImageContextMenu={onImageContextMenu}
            onDownloadAttachment={onDownloadAttachment}
            onPlaceAttachmentOnCanvas={onPlaceAttachmentOnCanvas}
            onRegenerate={onRegenerate}
            historyChangeUnavailable={historyChangeUnavailable}
            notifySuccess={notifySuccess}
            t={t}
            columnTokens={columnTokens}
          />
        ) : null}
        {showLoadingStatus ? (
          renderWorkingLine(loadingStatus?.label || '')
        ) : visibleContent || visibleAttachments.length || hasReasoning ? null : isLoading ? (
          renderWorkingLine(loadingStatus?.label || t('chat.loading_status_default'))
        ) : message.toolHistory?.length ? null : (
          <Typography variant="body2" sx={{ color: 'text.disabled', fontStyle: 'italic' }}>
            {t('chat.response_interrupted')}
          </Typography>
        )}
        {!isLoading &&
          // Cut off: the stream broke, or the run ended by a reload, a crash or quitting while
          // the reply was being written (only the exact 'streaming' value counts).
          (message.responseInterrupted || message.runState === 'streaming') &&
          Boolean(message.toolHistory?.length || visibleContent || hasReasoning) && (
            <Typography
              component="p"
              variant="caption"
              color="text.secondary"
              sx={{ mt: 0.5, mb: 0 }}
            >
              {t('chat.response_interrupted')}
            </Typography>
          )}
      </Box>
    </Box>
  )
})

const AssistantLoadingStatus: React.FC<{
  label: string
  progress?: string | null
  detail?: string
  theme: any
  columnTokens?: AgentColumnTokens
}> = ({ label, progress, detail, theme, columnTokens }) =>
  columnTokens ? (
    // The working line of the Agent column: a pulsing dot and one line of text, no box. A retry
    // or progress detail follows the label on the same line ("… · 第 2 次重试，5 秒后"), muted,
    // and the line ends in an ellipsis when it does not fit (the whole text is its tooltip).
    <Box
      data-testid="assistant-loading-status"
      sx={{ padding: '8px 4px', minWidth: 0, color: columnTokens.attention }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: '10px',
          minWidth: 0,
          fontSize: 14,
          lineHeight: 1.2
        }}
      >
        <Box
          aria-hidden="true"
          data-testid="assistant-loading-dot"
          sx={{
            width: 8,
            height: 8,
            flexShrink: 0,
            borderRadius: '50%',
            bgcolor: 'currentColor',
            ...columnPulseSx
          }}
        />
        <Box
          component="span"
          data-testid="assistant-loading-line"
          title={[progress ? `${label} ${progress}` : label, detail].filter(Boolean).join(' · ')}
          sx={{
            flex: 1,
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap'
          }}
        >
          <Box
            component="span"
            sx={{ color: alpha(columnTokens.attention, 0.8), ...columnPulseSx }}
          >
            {progress ? `${label} ${progress}` : label}
          </Box>
          {detail ? (
            <Box
              component="span"
              data-testid="assistant-loading-detail"
              sx={{ fontSize: columnTokens.fontSize.small, color: columnTokens.muted }}
            >
              {` · ${detail}`}
            </Box>
          ) : null}
        </Box>
      </Box>
    </Box>
  ) : (
    <Box
      data-testid="assistant-loading-status"
      sx={{
        mt: 0.75,
        display: 'inline-flex',
        alignItems: 'flex-start',
        gap: 1,
        px: 1.25,
        py: 0.9,
        borderRadius: '14px',
        bgcolor: theme.palette.mode === 'light' ? 'rgba(0,0,0,0.04)' : 'rgba(255,255,255,0.04)',
        border: '1px solid',
        borderColor: theme.palette.mode === 'light' ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.08)'
      }}
    >
      <CircularProgress size={16} sx={{ mt: '2px', flexShrink: 0 }} />
      <Box sx={{ minWidth: 0 }}>
        <Typography
          variant="body2"
          sx={{ color: 'text.primary', fontWeight: 600, lineHeight: 1.4 }}
        >
          {progress ? `${label} ${progress}` : label}
        </Typography>
        {detail ? (
          <Typography variant="caption" sx={{ color: 'text.secondary', lineHeight: 1.35 }}>
            {detail}
          </Typography>
        ) : null}
      </Box>
    </Box>
  )

// --- AI 视频播放器 ---
const AssistantVideoPlayer: React.FC<{ url: string; fileName?: string }> = ({ url, fileName }) => {
  return (
    <Box
      draggable
      onDragStart={(event) => {
        event.stopPropagation()
        event.dataTransfer.effectAllowed = 'copy'
        setAgentVideoDragPayload(event.dataTransfer, url, fileName)
      }}
      sx={{
        position: 'relative',
        maxWidth: '100%',
        width: 'fit-content',
        borderRadius: '16px',
        overflow: 'hidden',
        bgcolor: '#000',
        cursor: 'pointer',
        '&:hover .video-play-overlay': {
          opacity: 1
        }
      }}
      onClick={(e) => {
        const videoEl = (e.currentTarget as HTMLElement).querySelector('video')
        const overlayEl = (e.currentTarget as HTMLElement).querySelector(
          '.video-play-overlay'
        ) as HTMLElement
        if (videoEl) {
          if (videoEl.paused) {
            videoEl.play()
            if (overlayEl) overlayEl.style.display = 'none'
          } else {
            videoEl.pause()
            if (overlayEl) {
              overlayEl.style.display = 'flex'
              overlayEl.style.opacity = '1'
            }
          }
        }
      }}
    >
      <video
        src={normalizeLocalMediaUrl(url)}
        controls
        preload="metadata"
        style={{
          maxWidth: '100%',
          maxHeight: '480px',
          minWidth: '320px',
          borderRadius: '16px',
          display: 'block'
        }}
        onPlay={(e) => {
          const overlay = (e.currentTarget as HTMLVideoElement).parentElement?.querySelector(
            '.video-play-overlay'
          ) as HTMLElement
          if (overlay) overlay.style.display = 'none'
        }}
        onPause={(e) => {
          const overlay = (e.currentTarget as HTMLVideoElement).parentElement?.querySelector(
            '.video-play-overlay'
          ) as HTMLElement
          if (overlay) {
            overlay.style.display = 'flex'
            overlay.style.opacity = '1'
          }
        }}
      />
      <Box
        className="video-play-overlay"
        sx={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          pointerEvents: 'none',
          transition: 'opacity 0.2s ease'
        }}
      >
        <Box
          sx={{
            width: 64,
            height: 64,
            borderRadius: '50%',
            bgcolor: 'rgba(0, 0, 0, 0.6)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            backdropFilter: 'blur(4px)',
            border: '2px solid rgba(255, 255, 255, 0.3)'
          }}
        >
          <PlayArrowIcon sx={{ fontSize: 36, color: '#fff', ml: '3px' }} />
        </Box>
      </Box>
    </Box>
  )
}

// --- AI Markdown 文本内容 ---
type ChatMarkdownRenderContextValue = {
  active: boolean
  isLight: boolean
  onPreviewImage: (url: string) => void
  onImageContextMenu: (event: React.MouseEvent, imageUrl: string) => void
  t: TFunction<'translation'>
  /** Set in the Agent column only. */
  columnTokens?: AgentColumnTokens
}

const ChatMarkdownRenderContext = React.createContext<ChatMarkdownRenderContextValue | null>(null)

const useChatMarkdownRenderContext = (): ChatMarkdownRenderContextValue => {
  const context = React.useContext(ChatMarkdownRenderContext)
  if (!context) throw new Error('Chat Markdown render context is missing')
  return context
}

/**
 * Whether the reply is still streaming, read by code blocks when they ask for the full grammar
 * set. A ref, so the end of a stream does not render its code blocks again.
 */
const ChatMarkdownStreamingContext = React.createContext<{ readonly current: boolean }>({
  current: false
})

const ChatMarkdownParagraph: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { columnTokens } = useChatMarkdownRenderContext()
  // The Agent column spaces paragraphs from its own style sheet (class, no inline margin).
  return columnTokens ? (
    <div className="chat-md-p">{children}</div>
  ) : (
    <div style={{ margin: '0.8em 0' }}>{children}</div>
  )
}

/** True for a `code` element that is the content of a fenced block (Agent column only). */
const ChatMarkdownFencedCodeContext = React.createContext(false)

const ChatMarkdownPre: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { columnTokens } = useChatMarkdownRenderContext()
  return columnTokens ? (
    <ChatMarkdownFencedCodeContext.Provider value={true}>
      {children}
    </ChatMarkdownFencedCodeContext.Provider>
  ) : (
    <pre>{children}</pre>
  )
}

/** A wide table scrolls inside itself in the Agent column instead of widening the list. */
const ChatMarkdownTable: React.FC<React.PropsWithChildren> = ({ children }) => {
  const { columnTokens } = useChatMarkdownRenderContext()
  return columnTokens ? (
    <div className="chat-md-table-scroll">
      <table>{children}</table>
    </div>
  ) : (
    <table>{children}</table>
  )
}

const ChatMarkdownImage: React.FC<{ src?: string; alt?: string }> = ({ src, alt }) => {
  const { onPreviewImage, onImageContextMenu, t } = useChatMarkdownRenderContext()
  return src ? (
    <ChatImage
      src={src}
      alt={alt || t('chat.image_alt', { defaultValue: 'Image' })}
      maxHeight={600}
      margin="8px 0"
      onPreview={() => onPreviewImage(src)}
      onContextMenu={(event) => onImageContextMenu(event, src)}
    />
  ) : null
}

const ChatMarkdownAnchor: React.FC<React.PropsWithChildren<{ href?: string }>> = ({
  href,
  children
}) => (
  <a
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    onClick={(event) => {
      event.preventDefault()
      if (href) window.open(href, '_blank')
    }}
  >
    {children}
  </a>
)

/**
 * The highlighted part of a fenced code block. Memoized on its text, language and theme, so a
 * block that is already complete keeps its output while the reply around it streams or the
 * list renders again. `rest` holds react-markdown's other props for the element; never pass
 * `node` (a new object on every parse) or `children` here, or the memo never holds.
 */
const ChatHighlightedCode = React.memo(function ChatHighlightedCode({
  codeText,
  prismLanguage,
  variant,
  isLight,
  monoFont,
  ...rest
}: {
  codeText: string
  prismLanguage: string
  variant: 'column' | 'page'
  isLight: boolean
  monoFont?: string
  [prop: string]: unknown
}) {
  // A grammar outside the preloaded set shows as plain text until the full set has loaded.
  const needsAllLanguages = React.useSyncExternalStore(subscribeChatPrismLanguages, () =>
    chatPrismNeedsAllLanguages(prismLanguage, codeText)
  )
  const streamingRef = React.useContext(ChatMarkdownStreamingContext)
  React.useEffect(
    () =>
      needsAllLanguages
        ? scheduleAllChatPrismLanguages(prismLanguage, streamingRef.current)
        : undefined,
    [needsAllLanguages, prismLanguage, streamingRef]
  )
  return variant === 'column' ? (
    <ChatPrismLight
      style={vscDarkPlus}
      language={prismLanguage}
      PreTag="div"
      customStyle={{
        margin: 0,
        borderRadius: 0,
        background: 'transparent',
        fontSize: '0.9em',
        lineHeight: 1.5,
        padding: '0.8em 1em',
        overflowX: 'auto'
      }}
      codeTagProps={{
        style: { fontFamily: monoFont, fontSize: 'inherit', lineHeight: 'inherit' }
      }}
      {...rest}
      renderer={chatPrismRenderer}
      wrapLines={false}
    >
      {codeText}
    </ChatPrismLight>
  ) : (
    <ChatPrismLight
      style={isLight ? prism : vscDarkPlus}
      language={prismLanguage}
      PreTag="div"
      customStyle={{
        margin: 0,
        borderTopLeftRadius: 0,
        borderTopRightRadius: 0,
        borderBottomLeftRadius: '8px',
        borderBottomRightRadius: '8px',
        backgroundColor: isLight ? '#ffffff' : '#1e1e1e',
        fontSize: '14px',
        lineHeight: 1.5,
        padding: '16px'
      }}
      {...rest}
      renderer={chatPrismRenderer}
      wrapLines={false}
    >
      {codeText}
    </ChatPrismLight>
  )
})

const ChatMarkdownCode = ({ node, inline, className, children, ...props }: any) => {
  const { active, isLight, t, columnTokens } = useChatMarkdownRenderContext()
  const fenced = React.useContext(ChatMarkdownFencedCodeContext)
  const codeMatch = /language-(\w+)/.exec(className || '')
  const codeContent = children == null ? '' : String(children).replace(/\n$/, '')
  if (columnTokens && fenced) {
    // Always-dark block: a header strip with the language and a text Copy button, then the code.
    const language = (codeMatch?.[1] || 'text').toLowerCase()
    return (
      <div
        className="chat-md-code-block"
        data-testid="chat-code-block"
        style={{
          margin: '0.6em 0',
          borderRadius: columnTokens.radius.content,
          overflow: 'hidden',
          backgroundColor: isLight ? COLUMN_CODE_BLOCK_BG.light : COLUMN_CODE_BLOCK_BG.dark,
          color: '#e0def4'
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
            padding: '0.35em 0.8em',
            backgroundColor: 'rgba(255,255,255,0.05)',
            borderBottom: '1px solid rgba(255,255,255,0.08)',
            fontSize: '0.8em',
            lineHeight: 1.5,
            fontFamily: columnTokens.monoFont,
            color: '#a0a0b8',
            userSelect: 'none',
            cursor: 'default'
          }}
        >
          <span>{language}</span>
          <CopiableIconButton
            copyLabel={t('chat.copy_code', { defaultValue: 'Copy code' })}
            copiedLabel={t('chat.code_copied')}
            content={codeContent}
            active={active}
            textLabels={{
              copy: t('chat.transcript.copy_code'),
              copied: t('chat.transcript.code_copied')
            }}
            feedbackMs={COLUMN_CODE_COPIED_FEEDBACK_MS}
            buttonSx={{
              m: 0,
              flexShrink: 0,
              padding: '0.15em 0.6em',
              border: '1px solid rgba(255,255,255,0.15)',
              borderRadius: `${columnTokens.radius.control}px`,
              bgcolor: 'transparent',
              color: '#c0c0d0',
              font: 'inherit',
              cursor: 'pointer',
              '&:hover': { bgcolor: 'rgba(255,255,255,0.08)' },
              '&:focus-visible': columnTokens.focusRing,
              '&:disabled': { opacity: columnTokens.disabledOpacity, cursor: 'default' },
              '&[data-copied="true"]': {
                color: columnTokens.live,
                borderColor: alpha(columnTokens.live, 0.5)
              }
            }}
          />
        </div>
        <ChatHighlightedCode
          {...props}
          codeText={codeContent}
          prismLanguage={language}
          variant="column"
          isLight={isLight}
          monoFont={columnTokens.monoFont}
        />
      </div>
    )
  }
  return !inline && codeMatch ? (
    <div style={{ position: 'relative' }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          backgroundColor: isLight ? '#f6f8fa' : '#1e1e1e',
          padding: '4px 12px',
          borderTopLeftRadius: '8px',
          borderTopRightRadius: '8px',
          borderBottom: isLight ? '1px solid #e1e4e8' : '1px solid #333',
          fontSize: '12px',
          color: isLight ? '#24292e' : '#e1e4e8',
          fontFamily: 'monospace'
        }}
      >
        <span>{codeMatch[1]}</span>
        <CopiableIconButton
          copyLabel={t('chat.copy_code', { defaultValue: 'Copy code' })}
          copiedLabel={t('chat.code_copied')}
          iconSize="14px"
          content={codeContent}
          active={active}
          buttonSx={{
            color: 'inherit',
            padding: '2px',
            '&.MuiButtonBase-root.MuiIconButton-colorSuccess': {
              color: 'success.main'
            }
          }}
        />
      </div>
      <ChatHighlightedCode
        {...props}
        codeText={codeContent}
        prismLanguage={codeMatch[1]}
        variant="page"
        isLight={isLight}
      />
    </div>
  ) : (
    <code className={className} {...props}>
      {children}
    </code>
  )
}

const CHAT_MARKDOWN_COMPONENTS: MarkdownComponents = {
  p: ChatMarkdownParagraph,
  img: ChatMarkdownImage,
  a: ChatMarkdownAnchor,
  code: ChatMarkdownCode,
  pre: ChatMarkdownPre,
  table: ChatMarkdownTable
}
const CHAT_REMARK_PLUGINS = [remarkGfm]
const keepMarkdownUrl = (url: string): string => url

/**
 * One rendered piece of a reply's Markdown, parsed again only when its text changes. The
 * ChatMarkdown* components read everything else from ChatMarkdownRenderContext (never from
 * props here), so they still follow active, theme and callback changes.
 */
const ChatMarkdownBlock = React.memo(function ChatMarkdownBlock({ source }: { source: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={CHAT_REMARK_PLUGINS}
      urlTransform={keepMarkdownUrl}
      components={CHAT_MARKDOWN_COMPONENTS}
    >
      {source}
    </ReactMarkdown>
  )
})

/**
 * The pieces a reply's Markdown is rendered in: the whole text, or, while a long reply streams,
 * its top-level blocks (finished blocks then keep their output and only the last one is parsed
 * again per token). It goes to blocks when the text grows while loading (a finished reply that
 * is only the last row while loading stays whole) and stays so until the stream ends; the
 * finished reply is rendered whole again.
 */
const useChatMarkdownSources = (textContent: string, isLoading: boolean): string[] => {
  const splitStartedRef = React.useRef(false)
  const previousTextRef = React.useRef(textContent)
  if (!isLoading) splitStartedRef.current = false
  else if (
    textContent !== previousTextRef.current &&
    textContent.length >= STREAMING_MARKDOWN_SPLIT_MIN_LENGTH
  ) {
    splitStartedRef.current = true
  }
  previousTextRef.current = textContent
  // The splitter itself keeps texts that cannot be cut whole.
  const split = splitStartedRef.current
  return React.useMemo(
    () => (split ? splitStreamingMarkdownBlocks(textContent) : [textContent]),
    [split, textContent]
  )
}

/** Markdown typography of the Agent column: 13px / 1.65 with compact block spacing. */
const columnMarkdownSx = (tokens: AgentColumnTokens, isLight: boolean): SxProps<Theme> => ({
  wordBreak: 'break-word',
  overflowWrap: 'break-word',
  minWidth: 0,
  color: tokens.text,
  fontSize: tokens.fontSize.base,
  lineHeight: tokens.bodyLineHeight,
  userSelect: 'text',
  WebkitUserSelect: 'text',
  cursor: 'text',
  '& .chat-md-p': { m: '0 0 0.5em' },
  '& .chat-md-body > :first-child': { mt: 0 },
  '& .chat-md-body > :last-child': { mb: 0 },
  '& ul, & ol': { pl: '1.5em', my: '0.4em' },
  // The app's base style sheet removes list bullets everywhere; Markdown lists need them.
  '& ul': { listStyleType: 'disc' },
  '& li': { my: '0.2em', '&::marker': { color: tokens.muted } },
  // A task item shows its checkbox where the bullet would be.
  '& li.task-list-item': { listStyleType: 'none' },
  '& li.task-list-item input[type="checkbox"]': {
    m: '0 0.4em 0 -1.4em',
    verticalAlign: 'middle'
  },
  '& li > .chat-md-p': { m: 0 },
  '& code': {
    bgcolor: isLight ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.1)',
    padding: '0.15em 0.35em',
    borderRadius: `${tokens.radius.control}px`,
    fontFamily: tokens.monoFont,
    fontSize: '0.9em'
  },
  '& .chat-md-code-block code': { bgcolor: 'transparent', p: 0, borderRadius: 0 },
  '& blockquote': {
    m: '0.5em 0',
    pl: '0.8em',
    borderLeft: `3px solid ${tokens.accent}`,
    color: tokens.muted
  },
  '& hr': { border: 'none', borderTop: `1px solid ${tokens.border}`, my: '0.8em' },
  '& a': {
    color: tokens.accent,
    textDecoration: 'none',
    '&:hover': { textDecoration: 'underline' }
  },
  '& strong': { fontWeight: 600 },
  '& h1, & h2, & h3, & h4, & h5, & h6': { fontWeight: 600, m: '0.8em 0 0.4em', lineHeight: 1.4 },
  '& h1': { fontSize: '1.3em' },
  '& h2': { fontSize: '1.15em' },
  '& h3': { fontSize: '1.05em' },
  '& h4, & h5, & h6': { fontSize: '1em' },
  '& .chat-md-table-scroll': { maxWidth: '100%', overflowX: 'auto', my: '0.5em' },
  // Cells keep whole words, so a table that does not fit scrolls inside its wrapper.
  '& table': {
    borderCollapse: 'collapse',
    fontSize: '0.9em',
    wordBreak: 'normal',
    overflowWrap: 'normal'
  },
  '& th, & td': { border: `1px solid ${tokens.border}`, padding: '0.3em 0.6em', textAlign: 'left' },
  '& th': { fontWeight: 600, bgcolor: tokens.hover, whiteSpace: 'nowrap' }
})

const AssistantMarkdownContent: React.FC<{
  content: string
  /** This reply is still streaming. */
  isLoading: boolean
  replyDownloadBaseName: string
  downloadMode: AssistantReplyDownloadMode
  batchSidecarExportEntries?: AssistantSidecarExportEntry[]
  attachments: ChatAttachment[]
  attachmentKeys: readonly string[]
  active: boolean
  isLight: boolean
  onPreviewImage: (url: string) => void
  onImageContextMenu: (event: React.MouseEvent, imageUrl: string) => void
  onDownloadAttachment: (attachment: ChatAttachment) => void
  onPlaceAttachmentOnCanvas?: ChatMessageListProps['onPlaceAttachmentOnCanvas']
  onRegenerate?: () => void
  historyChangeUnavailable?: string
  notifySuccess: (msg: string) => void
  t: TFunction<'translation'>
  columnTokens?: AgentColumnTokens
}> = ({
  content,
  isLoading,
  replyDownloadBaseName,
  downloadMode,
  batchSidecarExportEntries,
  attachments,
  attachmentKeys,
  active,
  isLight,
  onPreviewImage,
  onImageContextMenu,
  onDownloadAttachment,
  onPlaceAttachmentOnCanvas,
  onRegenerate,
  historyChangeUnavailable,
  notifySuccess,
  t,
  columnTokens
}) => {
  const [downloadMenuAnchorEl, setDownloadMenuAnchorEl] = React.useState<HTMLElement | null>(null)
  const videos = React.useMemo(() => {
    const videoRegex = /\[Generated Video\]\(([^)]+)\)/g
    const urls: string[] = []
    let match
    while ((match = videoRegex.exec(content)) !== null) {
      urls.push(match[1])
    }
    return urls
  }, [content])
  const textContent = React.useMemo(() => extractAssistantReplyTextContent(content), [content])
  const markdownSources = useChatMarkdownSources(textContent, isLoading)
  const streamingRef = React.useRef(isLoading)
  React.useLayoutEffect(() => {
    streamingRef.current = isLoading
  }, [isLoading])
  const markdownContext = React.useMemo(
    () => ({ active, isLight, onPreviewImage, onImageContextMenu, t, columnTokens }),
    [active, isLight, onPreviewImage, onImageContextMenu, t, columnTokens]
  )
  const isDownloadMenuOpen = Boolean(downloadMenuAnchorEl)
  React.useEffect(() => {
    if (!active) {
      setDownloadMenuAnchorEl(null)
    }
  }, [active])
  const isSidecarDownload = downloadMode === 'sidecar'
  const hasTextContent = Boolean(textContent)
  const canBatchExportSidecars =
    hasTextContent && isSidecarDownload && (batchSidecarExportEntries?.length ?? 0) > 1
  const textDownloadOptions = !hasTextContent
    ? []
    : isSidecarDownload
      ? [
          {
            extension: '.txt' as const,
            label: t('chat.export_sidecar_text_option', { defaultValue: 'Sidecar (.txt)' })
          },
          {
            extension: '.md' as const,
            label: t('chat.export_sidecar_markdown_option', {
              defaultValue: 'Markdown record (.md)'
            })
          }
        ]
      : [
          {
            extension: '.md' as const,
            label: t('chat.download_reply_markdown_option', { defaultValue: 'Markdown (.md)' })
          },
          {
            extension: '.txt' as const,
            label: t('chat.download_reply_text_option', { defaultValue: 'Text (.txt)' })
          }
        ]
  const attachmentDownloadOptions = attachments.map((attachment, index) => ({
    key: attachmentKeys[index],
    attachment,
    label: buildAttachmentDownloadMenuLabel(attachment, t),
    onClick: () => {
      onDownloadAttachment(attachment)
      notifySuccess(
        t('chat.attachment_downloaded', {
          fileName: getAttachmentDownloadFileName(attachment),
          defaultValue: `${getAttachmentDownloadFileName(attachment)} downloaded`
        })
      )
      setDownloadMenuAnchorEl(null)
    }
  }))
  const placeableOptions = attachmentDownloadOptions.filter(
    ({ attachment: { type } }) => type === 'image' || type === 'video' || type === 'model3d'
  )
  const placeableAttachments = placeableOptions.map(({ attachment }) => attachment)
  const actionBarAttachmentOptions = hasTextContent
    ? attachmentDownloadOptions
    : onPlaceAttachmentOnCanvas
      ? placeableOptions
      : placeableOptions.filter(({ attachment }) => attachment.type === 'image')
  const showReplyActions = hasTextContent || actionBarAttachmentOptions.length > 0
  const handleDownloadReply = (extension: '.md' | '.txt') => {
    const fileName = `${replyDownloadBaseName}${extension}`
    downloadTextContentFile(
      textContent,
      fileName,
      extension === '.md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8'
    )
    notifySuccess(
      isSidecarDownload && extension === '.txt'
        ? t('chat.sidecar_exported', {
            fileName,
            defaultValue: `${fileName} exported as sidecar`
          })
        : t('chat.reply_downloaded', {
            fileName,
            defaultValue: `${fileName} downloaded`
          })
    )
    setDownloadMenuAnchorEl(null)
  }
  const handleDownloadBatchSidecars = (extension: '.md' | '.txt') => {
    for (const entry of batchSidecarExportEntries || []) {
      downloadTextContentFile(
        entry.textContent,
        `${entry.baseName}${extension}`,
        extension === '.md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8'
      )
    }
    notifySuccess(
      extension === '.txt'
        ? t('chat.sidecar_batch_exported', {
            count: batchSidecarExportEntries?.length || 0,
            defaultValue: `${batchSidecarExportEntries?.length || 0} sidecar files exported`
          })
        : t('chat.sidecar_markdown_batch_exported', {
            count: batchSidecarExportEntries?.length || 0,
            defaultValue: `${batchSidecarExportEntries?.length || 0} markdown records exported`
          })
    )
    setDownloadMenuAnchorEl(null)
  }
  const downloadButtonLabel =
    hasTextContent && isSidecarDownload
      ? t('chat.export_sidecar')
      : hasTextContent
        ? t('chat.download_reply')
        : t('chat.download_attachment')
  const handleOpenDownloadMenu = (event: React.MouseEvent<HTMLElement>) => {
    if (!active) {
      event.preventDefault()
      return
    }

    setDownloadMenuAnchorEl(event.currentTarget)
  }
  const columnActionSx = columnTokens ? columnActionButtonSx(columnTokens) : undefined
  // Top-level blocks are separated by "\n", as react-markdown separates them in a whole text.
  const markdown = textContent
    ? markdownSources.map((source, index) => (
        <React.Fragment key={index}>
          {index > 0 ? '\n' : null}
          <ChatMarkdownBlock source={source} />
        </React.Fragment>
      ))
    : null

  return (
    <Box
      data-testid="assistant-markdown-content"
      sx={
        columnTokens
          ? columnMarkdownSx(columnTokens, isLight)
          : {
              wordBreak: 'break-word',
              overflowWrap: 'break-word',
              color: 'text.primary',
              lineHeight: 1.8,
              fontSize: '0.95rem',
              userSelect: 'text',
              WebkitUserSelect: 'text',
              cursor: 'text',
              '& p': { my: 1.2 },
              '& p:first-of-type': { mt: 0 },
              '& p:last-child': { mb: 0 },
              '& ul, & ol': {
                pl: 3,
                my: 1.5,
                '& li': {
                  my: 0.6,
                  '&::marker': {
                    color: 'text.secondary'
                  }
                }
              },
              '& li': {
                my: 0.6,
                '& p': { my: 0.3 }
              },
              '& code': {
                bgcolor: isLight ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.1)',
                px: 0.5,
                py: 0.25,
                borderRadius: 0.5,
                fontFamily: 'monospace',
                fontSize: '0.9em'
              },
              '& pre': {
                bgcolor: isLight ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.1)',
                p: 1.5,
                borderRadius: 1,
                overflow: 'auto',
                my: 1.5,
                '& code': {
                  bgcolor: 'transparent',
                  p: 0
                }
              },
              '& blockquote': {
                borderLeft: 'none',
                pl: 3,
                ml: 2,
                mr: 0,
                my: 1,
                color: 'text.primary',
                '& p': {
                  my: 0.5
                }
              },
              '& hr': {
                border: 'none',
                borderTop: '1px solid',
                borderColor: isLight ? 'rgba(0,0,0,0.15)' : 'rgba(255,255,255,0.15)',
                my: 3
              },
              '& a': {
                color: 'primary.main',
                textDecoration: 'none',
                '&:hover': {
                  textDecoration: 'underline'
                }
              },
              '& strong': {
                fontWeight: 600
              },
              '& h1, & h2, & h3, & h4, & h5, & h6': {
                fontWeight: 600,
                mt: 2.5,
                mb: 1.5,
                lineHeight: 1.4
              }
            }
      }
    >
      {/*
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 0.5 }}>
          <TextDragHandle
            content={content}
            title={t('chat.drag_reply_to_canvas')}
          />
        </Box>
      */}
      {markdown && (
        <ChatMarkdownRenderContext.Provider value={markdownContext}>
          <ChatMarkdownStreamingContext.Provider value={streamingRef}>
            {columnTokens ? <div className="chat-md-body">{markdown}</div> : markdown}
          </ChatMarkdownStreamingContext.Provider>
        </ChatMarkdownRenderContext.Provider>
      )}
      {videos.map((url) => (
        <div
          key={url}
          draggable
          onDragStart={(event) => {
            event.stopPropagation()
            event.dataTransfer.effectAllowed = 'copy'
            setAgentVideoDragPayload(event.dataTransfer, url)
          }}
          style={{
            position: 'relative',
            display: 'inline-block',
            margin: '8px 0'
          }}
          className="video-container"
        >
          <video
            src={normalizeLocalMediaUrl(url)}
            controls
            preload="metadata"
            style={{
              maxWidth: '100%',
              maxHeight: '480px',
              minWidth: '320px',
              borderRadius: '16px',
              display: 'block',
              backgroundColor: '#000'
            }}
          />
          <IconButton
            size="small"
            sx={{
              position: 'absolute',
              top: 8,
              right: 8,
              bgcolor: 'rgba(0, 0, 0, 0.6)',
              color: '#fff',
              '&:hover': {
                bgcolor: 'rgba(0, 0, 0, 0.8)'
              }
            }}
            onClick={() => {
              onDownloadAttachment({
                type: 'video',
                url,
                fileName: getDownloadFileNameFromUrl(url, 'video.mp4')
              })
            }}
            title={t('chat.download_attachment')}
          >
            <DownloadIcon fontSize="small" />
          </IconButton>
        </div>
      ))}
      {showReplyActions ? (
        <Box
          data-testid="assistant-reply-actions"
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: columnTokens ? '4px' : 0.5,
            mt: columnTokens ? '4px' : 1,
            ...(columnTokens ? { userSelect: 'none', cursor: 'default' } : {})
          }}
        >
          {hasTextContent ? (
            <CopiableIconButton
              copyLabel={t('chat.copy_reply', { defaultValue: 'Copy reply' })}
              copiedLabel={t('chat.reply_copied', { defaultValue: 'Reply copied' })}
              content={textContent}
              active={active}
              iconSize={columnTokens ? COLUMN_ACTION_ICON_SIZE : undefined}
              buttonSx={
                columnActionSx ?? {
                  color: 'text.disabled',
                  width: 28,
                  height: 28,
                  '&:hover': { color: 'text.secondary' },
                  '&.MuiButtonBase-root.MuiIconButton-colorSuccess': {
                    color: 'success.main'
                  }
                }
              }
            />
          ) : null}
          {onPlaceAttachmentOnCanvas && placeableAttachments.length > 0 ? (
            <Tooltip title={t('chat.place_on_canvas')} placement="top">
              <IconButton
                data-testid="assistant-place-on-canvas-btn"
                aria-label={t('chat.place_on_canvas')}
                size="small"
                disabled={!active}
                onClick={() => onPlaceAttachmentOnCanvas(placeableAttachments)}
                sx={columnActionSx}
              >
                <AddPhotoAlternateOutlinedIcon
                  sx={{ fontSize: columnTokens ? COLUMN_ACTION_ICON_SIZE : 17 }}
                />
              </IconButton>
            </Tooltip>
          ) : null}
          {onRegenerate ? (
            <HistoryChangeTooltip
              title={t('chat.regenerate_reply', { defaultValue: 'Regenerate reply' })}
              unavailable={historyChangeUnavailable}
            >
              <IconButton
                size="small"
                disabled={Boolean(historyChangeUnavailable)}
                aria-label={t('chat.regenerate_reply', { defaultValue: 'Regenerate reply' })}
                data-testid="assistant-regenerate-btn"
                onClick={onRegenerate}
                sx={
                  columnActionSx ?? {
                    color: 'text.disabled',
                    width: 28,
                    height: 28,
                    '&:hover': { color: 'text.secondary' }
                  }
                }
              >
                <AutorenewIcon sx={{ fontSize: columnTokens ? COLUMN_ACTION_ICON_SIZE : 17 }} />
              </IconButton>
            </HistoryChangeTooltip>
          ) : null}
          <Tooltip title={downloadButtonLabel} placement="top">
            <IconButton
              size="small"
              aria-label={downloadButtonLabel}
              onClick={handleOpenDownloadMenu}
              sx={
                columnActionSx ?? {
                  color: 'text.disabled',
                  width: 28,
                  height: 28,
                  '&:hover': { color: 'text.secondary' }
                }
              }
            >
              <DownloadIcon sx={{ fontSize: columnTokens ? COLUMN_ACTION_ICON_SIZE + 1 : 15 }} />
            </IconButton>
          </Tooltip>
          <Menu
            anchorEl={downloadMenuAnchorEl}
            open={active && isDownloadMenuOpen}
            onClose={() => setDownloadMenuAnchorEl(null)}
            anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
            transformOrigin={{ vertical: 'top', horizontal: 'left' }}
          >
            {actionBarAttachmentOptions.map((option) => (
              <MenuItem key={option.key} onClick={option.onClick} aria-label={option.label}>
                {option.label}
              </MenuItem>
            ))}
            {actionBarAttachmentOptions.length > 0 && textDownloadOptions.length > 0 ? (
              <Divider />
            ) : null}
            {textDownloadOptions.map((option) => (
              <MenuItem
                key={option.extension}
                onClick={() => handleDownloadReply(option.extension)}
                aria-label={option.label}
              >
                {option.label}
              </MenuItem>
            ))}
            {canBatchExportSidecars
              ? [
                  <Divider key="batch-divider" />,
                  <MenuItem
                    key="batch-txt"
                    onClick={() => handleDownloadBatchSidecars('.txt')}
                    aria-label={t('chat.export_all_sidecar_text_option', {
                      defaultValue: 'All sidecars (.txt)'
                    })}
                  >
                    {t('chat.export_all_sidecar_text_option', {
                      defaultValue: 'All sidecars (.txt)'
                    })}
                  </MenuItem>,
                  <MenuItem
                    key="batch-md"
                    onClick={() => handleDownloadBatchSidecars('.md')}
                    aria-label={t('chat.export_all_sidecar_markdown_option', {
                      defaultValue: 'All markdown records (.md)'
                    })}
                  >
                    {t('chat.export_all_sidecar_markdown_option', {
                      defaultValue: 'All markdown records (.md)'
                    })}
                  </MenuItem>
                ]
              : null}
          </Menu>
          {hasTextContent ? (
            <TextDragHandle
              content={textContent}
              title={t('chat.drag_reply_to_canvas')}
              columnTokens={columnTokens}
            />
          ) : null}
        </Box>
      ) : null}
    </Box>
  )
}

const MemoizedChatMessageList = React.memo(ChatMessageList)

MemoizedChatMessageList.displayName = 'ChatMessageList'

export default MemoizedChatMessageList
