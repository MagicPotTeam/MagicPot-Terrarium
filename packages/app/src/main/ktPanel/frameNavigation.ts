import type { WebContents, WebFrameMain } from 'electron'
import { isAllowedSubframeNavigation } from '../utils/rendererNavigation'
import { isKtPanelDocumentUrl } from './panelProtocol'

type Navigation = {
  url: string
  isMainFrame: boolean
  frame?: WebFrameMain | null
  initiator?: WebFrameMain | null
  preventDefault(): void
}

function panelScheme(value: string): boolean {
  try {
    return new URL(value).protocol === 'kt-panel:'
  } catch {
    return false
  }
}

function currentPanelDocument(frame: WebFrameMain | null | undefined): boolean | undefined {
  if (!frame) return undefined
  try {
    for (let current: WebFrameMain | null = frame; current; current = current.parent) {
      // Closing a site removes its URL from the registry, not its frame's restrictions.
      if (panelScheme(current.url) || panelScheme(current.origin)) return true
    }
    return false
  } catch {
    return undefined
  }
}

/** A document that a page writes into a frame of its own, such as an app of a creature. */
const INLINE_DOCUMENT = /^(data:|blob:|about:(blank|srcdoc)$)/

function madeByThePanel(frame: WebFrameMain | null | undefined): boolean {
  try {
    return currentPanelDocument(frame?.parent) === true
  } catch {
    return false
  }
}

/**
 * Keep the panel's document origin in its frame. Ordinary frames retain the existing navigation
 * policy; the frame check is deliberately stateful because Electron can report a detached frame
 * as null during a redirect.
 */
export function installKtPanelFrameNavigation(contents: WebContents): void {
  const panelFrameIds = new Set<number>()
  const navigate = (details: Navigation) => {
    if (details.isMainFrame) return

    const targetIsPanel = isKtPanelDocumentUrl(details.url)
    let frame: WebFrameMain | null | undefined
    let currentIsPanel: boolean | undefined
    try {
      frame = details.frame
      currentIsPanel = currentPanelDocument(frame)
      if (frame && panelFrameIds.has(frame.frameTreeNodeId)) currentIsPanel = true
      if (currentPanelDocument(details.initiator) === true) currentIsPanel = true
      if (targetIsPanel && frame) panelFrameIds.add(frame.frameTreeNodeId)
    } catch {
      /* Detached frame metadata cannot authorize navigation away. */
    }

    if (targetIsPanel) return

    if (currentIsPanel === true) {
      // A frame below the panel cannot speak as the panel: only the panel's own window is heard.
      if (madeByThePanel(frame) && INLINE_DOCUMENT.test(details.url)) return
      details.preventDefault()
      console.warn('[App] blocked kt-panel frame navigation:', details.url.slice(0, 300))
      return
    }

    if (currentIsPanel === undefined) {
      // A live ordinary target takes the normal branch. An unavailable target cannot be
      // identified by its initiator (the parent could have navigated a panel), so fail closed
      // while any panel exists. Before a panel exists, preserve ordinary-frame behavior.
      let hasPanel = panelFrameIds.size > 0
      try {
        const frames = contents.mainFrame.framesInSubtree
        const liveIds = new Set(frames.map((entry) => entry.frameTreeNodeId))
        for (const id of panelFrameIds) if (!liveIds.has(id)) panelFrameIds.delete(id)
        hasPanel =
          panelFrameIds.size > 0 || frames.some((entry) => currentPanelDocument(entry) === true)
      } catch {
        /* Keep the remembered restriction if the frame tree is unavailable. */
      }
      if (hasPanel) {
        details.preventDefault()
        console.warn(
          '[App] blocked navigation from an unavailable frame:',
          details.url.slice(0, 300)
        )
        return
      }
    }

    if (isAllowedSubframeNavigation(details.url)) return
    details.preventDefault()
    console.warn('[App] blocked frame navigation:', details.url.slice(0, 300))
  }

  contents.on('will-frame-navigate', navigate)
  // Server redirects can skip will-frame-navigate; apply the same frame-origin check to them.
  contents.on('will-redirect', navigate)
}
