/**
 * The canvas's `send-to-agent` events, carried to the message box of KohakuTerrarium's page.
 *
 * The canvas sends them 200 ms after it opens the Agent column, before a closed column is there to
 * listen. So this module listens from the moment it is loaded and holds them for a short while.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type { ChatAttachment } from '@shared/llm/types'

/** Understood by the script in the page (main/ktPanel/composerBridge.ts). */
export const COMPOSER_PUT = 'magicpot:composer-put'
export const COMPOSER_RESULT = 'magicpot:composer-result'

const HOLD_MS = 30_000
/**
 * Longer than the page may need: it waits 2 s before it says there is no box and 10 s for what it
 * dropped to show, and a send that comes while one is being placed waits for that one first.
 */
const ANSWER_MS = 25_000
/** What one message of KohakuTerrarium carries itself. */
const MESSAGE_BYTES = 10 * 1024 * 1024

export type CanvasSendDetail = {
  text?: string
  hiddenText?: string
  image?: string
  attachment?: ChatAttachment
  attachments?: ChatAttachment[]
  targetScope?: string
}

export type CanvasSendNotice =
  'placed' | 'waiting' | 'failed' | 'unreadable' | 'oversized' | 'nothing'

type Batch = {
  id: string
  text: string
  files: File[]
  /** The load of the page it was posted to. */
  postedTo?: number
  timer?: ReturnType<typeof setTimeout>
}

let held: { detail: CanvasSendDetail; at: number }[] = []
let deliver: (() => void) | undefined
let ownPanels = 0
/**
 * What was read and is not in the box yet. It outlives the panel, so that closing the column does
 * not lose it, and belongs to one project; `epoch` counts the times it was thrown away.
 */
const outbox = { projectId: '', epoch: 0, batches: [] as Batch[] }

const forgetOutbox = (): void => {
  for (const batch of outbox.batches) clearTimeout(batch.timer)
  outbox.batches = []
  outbox.epoch += 1
}

window.addEventListener('send-to-agent', (event) => {
  const detail = (event as CustomEvent<CanvasSendDetail | undefined>).detail
  if (ownPanels > 0 || !detail) return
  held.push({ detail, at: Date.now() })
  // The canvas sends one event per picture, all in one go: they are taken together.
  setTimeout(() => deliver?.(), 0)
})

/** MagicPot's own panel takes these events itself, so nothing is held while it is shown. */
export function leaveCanvasSendsToOwnPanel(): () => void {
  ownPanels += 1
  held = []
  forgetOutbox()
  return () => {
    ownPanels -= 1
  }
}

/** Hands `take` what was sent for the project, held or new. Other projects' events are dropped. */
export function takeCanvasSends(
  projectId: string,
  take: (details: CanvasSendDetail[]) => void
): () => void {
  const drain = (): void => {
    const now = Date.now()
    const details = held
      .filter(({ at }) => now - at < HOLD_MS)
      .map(({ detail }) => detail)
      // A canvas event names `<project>.<pane of MagicPot's own panel>`; this page has no panes.
      .filter(({ targetScope }) => targetScope?.startsWith(`${projectId}.`) ?? true)
    held = []
    if (details.length > 0) take(details)
  }
  deliver = drain
  const first = setTimeout(drain, 0)
  return () => {
    clearTimeout(first)
    if (deliver === drain) deliver = undefined
  }
}

const fileName = (attachment: ChatAttachment, type: string, index: number): string => {
  const given = attachment.fileName?.split(/[/\\]/).pop()?.trim()
  if (given) return given
  const extension = type.split('/')[1]?.split('+')[0] || 'bin'
  return `canvas-${attachment.type}-${index + 1}.${extension}`
}

const readFile = async (attachment: ChatAttachment, index: number): Promise<File> => {
  const response = await fetch(attachment.url)
  if (!response.ok) throw new Error(`Could not read ${attachment.url}`)
  const blob = await response.blob()
  const type = attachment.mimeType || blob.type || 'application/octet-stream'
  return new File([blob], fileName(attachment, type, index), { type })
}

/**
 * The text and files of one send. `hiddenText`, the canvas's notes for the model, is left out:
 * the page has no place for text the user does not see.
 */
export async function composerContent(
  details: readonly CanvasSendDetail[]
): Promise<{ text: string; files: File[]; unreadable: string[] }> {
  const attachments = details.flatMap(({ attachment, attachments: several, image }) => [
    ...(several ?? []),
    ...(attachment ? [attachment] : []),
    ...(image ? [{ type: 'image' as const, url: image }] : [])
  ])
  const read = await Promise.allSettled(attachments.map(readFile))
  return {
    text: details
      .map(({ text }) => text)
      .filter(Boolean)
      .join('\n'),
    files: read.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])),
    unreadable: read.flatMap((result, index) =>
      result.status === 'rejected' ? [attachments[index]!.fileName || attachments[index]!.type] : []
    )
  }
}

/** The page makes a large picture small itself, except a GIF, which may move. */
const tooLarge = (file: File): boolean =>
  file.size > MESSAGE_BYTES && (!file.type.startsWith('image/') || file.type === 'image/gif')

/**
 * Delivers the canvas's sends to the page in `frameRef`, and tells the user what became of each.
 * Returns the reader of the page's answers; the caller checks that they come from the page.
 */
export function useCanvasDelivery(options: {
  projectId: string
  frameRef: RefObject<HTMLIFrameElement | null>
  origin: string | undefined
  /** Counts the loads of the page; 0 while there is none. */
  page: number
  /** The panel did not open. */
  failed: boolean
  tell(notice: CanvasSendNotice, names?: string): void
}): (data: unknown) => void {
  const { projectId, frameRef, origin, page, failed } = options
  const [arrived, setArrived] = useState(0)
  const tell = useRef(options.tell)
  useEffect(() => {
    tell.current = options.tell
  })

  const drop = useCallback((batch: Batch): void => {
    clearTimeout(batch.timer)
    outbox.batches = outbox.batches.filter((other) => other !== batch)
  }, [])

  useEffect(() => {
    // Another project: what the one before still waited for is forgotten.
    if (outbox.projectId !== projectId) {
      forgetOutbox()
      outbox.projectId = projectId
    }
    let mounted = true
    const stop = takeCanvasSends(projectId, (details) => {
      const { epoch } = outbox
      void composerContent(details).then(({ text, files, unreadable }) => {
        if (outbox.epoch !== epoch) return
        if (unreadable.length > 0) tell.current('unreadable', unreadable.join(', '))
        if (!text && files.length === 0) {
          if (unreadable.length === 0) tell.current('nothing')
          return
        }
        const large = files.filter(tooLarge).map((file) => file.name)
        if (large.length > 0) tell.current('oversized', large.join(', '))
        outbox.batches.push({ id: crypto.randomUUID(), text, files })
        // A column closed meanwhile leaves it for the next panel.
        if (mounted) setArrived((count) => count + 1)
      })
    })
    return () => {
      mounted = false
      stop()
      for (const batch of outbox.batches) {
        clearTimeout(batch.timer)
        batch.postedTo = undefined
      }
    }
  }, [projectId])

  // A page that is loaded anew has lost what it held, so it gets it again.
  useEffect(() => {
    const target = frameRef.current?.contentWindow
    if (!page || origin === undefined || !target) return
    for (const batch of outbox.batches) {
      if (batch.postedTo === page) continue
      batch.postedTo = page
      const { id, text, files } = batch
      target.postMessage({ type: COMPOSER_PUT, id, text, files }, origin)
      clearTimeout(batch.timer)
      batch.timer = setTimeout(() => {
        drop(batch)
        tell.current('failed')
      }, ANSWER_MS)
    }
  }, [page, origin, arrived, frameRef, drop])

  useEffect(() => {
    if (!failed || outbox.batches.length === 0) return
    for (const batch of [...outbox.batches]) drop(batch)
    tell.current('failed')
  }, [failed, arrived, drop])

  return useCallback(
    (data: unknown): void => {
      const answer = data as { type?: unknown; id?: unknown; status?: unknown } | null
      if (answer?.type !== COMPOSER_RESULT) return
      const batch = outbox.batches.find(({ id }) => id === answer.id)
      if (!batch) return
      if (answer.status === 'waiting') {
        // The page holds it now; it answers again when the box is there.
        clearTimeout(batch.timer)
        tell.current('waiting')
      } else if (answer.status === 'placed' || answer.status === 'failed') {
        drop(batch)
        tell.current(answer.status)
      }
    },
    [drop]
  )
}
