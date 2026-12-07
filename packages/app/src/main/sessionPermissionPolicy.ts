/**
 * Permission policy of the default session, which the app's windows and the canvas's ComfyUI
 * frame share.
 *
 * With no handler, Electron grants every permission a page asks for. The ComfyUI frame runs what
 * the ComfyUI server sends (third-party custom-node scripts included, often from a remote GPU
 * machine through a tunnel), so permissions are decided per frame, from the frame's own URL or
 * origin (the frame shares its WebContents with the app's page):
 * - 'openExternal' (hands a URL such as search-ms: to the operating system) is never granted;
 * - 'deprecated-sync-clipboard-read' (document.execCommand('paste')) is never granted either,
 *   as Electron's default denied it;
 * - the app's own page keeps every other permission, as before;
 * - the configured ComfyUI origin gets what its page uses: the clipboard, fullscreen, pointer lock
 *   and notifications (ComfyUI notification nodes);
 * - everything else is denied, devices included.
 */
import path from 'node:path'
import type { Session } from 'electron'
import { ConfigUtils } from '@shared/config/configUtils'
import { getBuildEnv } from './config/buildEnv'
import { getConfig } from './config/config'
import { isTrustedRendererNavigation } from './utils/rendererNavigation'

export type SessionPermissionContext = {
  /** The app's page: the file:// renderer index, or the dev server URL in development. */
  trustedRendererUrl: string
  /** The configured ComfyUI origin (normalizeComfyOrigin), or null when it is not known. */
  comfyOrigin: string | null
  /** Unpackaged builds also trust the DevTools front end (devtools://). */
  allowDevTools?: boolean
}

/**
 * Denied to every frame, the app's page included: 'deprecated-sync-clipboard-read' is the one
 * permission Electron's default denied before this policy, and 'openExternal' is denied on top.
 */
const NEVER_GRANTED_PERMISSIONS: ReadonlySet<string> = new Set([
  'openExternal',
  'deprecated-sync-clipboard-read'
])

/** What the ComfyUI page may use. */
export const COMFYUI_FRAME_PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'pointerLock',
  'notifications'
])

type PermissionSession = Pick<
  Session,
  'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler'
>

const MAX_LOGGED_DENIALS = 256
const loggedDenials = new Set<string>()

function parseUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/**
 * The origin of a configured ComfyUI address ('http://127.0.0.1:8188/', 'localhost:8288'), with
 * http:// assumed when the scheme is missing. Null for an empty, invalid or non-web address.
 */
export function normalizeComfyOrigin(value: string | null | undefined): string | null {
  const configured = value?.trim()
  if (!configured) {
    return null
  }
  const url = parseUrl(configured.includes('://') ? configured : `http://${configured}`)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    return null
  }
  return url.origin
}

/**
 * The ComfyUI origin configured right now (Settings can change it while the app runs). Null
 * while the configuration is not loaded or when the address is not valid: the frame then gets
 * nothing.
 */
export function resolveConfiguredComfyOrigin(): string | null {
  try {
    return normalizeComfyOrigin(
      new ConfigUtils(getConfig(), getBuildEnv(), path).getComfyUIOrigin()
    )
  } catch {
    return null
  }
}

function isTrustedRendererFrame(url: string, context: SessionPermissionContext): boolean {
  if (isTrustedRendererNavigation(url, context.trustedRendererUrl)) {
    return true
  }
  return context.allowDevTools === true && parseUrl(url)?.protocol === 'devtools:'
}

/**
 * Whether a frame may have a permission. `requestingUrlOrOrigin` is the frame's URL (requests)
 * or origin (checks); `isMainFrame` says whether it is its window's top frame.
 */
export function decideSessionPermission(
  permission: string,
  requestingUrlOrOrigin: string,
  isMainFrame: boolean,
  context: SessionPermissionContext
): boolean {
  if (NEVER_GRANTED_PERMISSIONS.has(permission)) {
    return false
  }

  // The app's page is always its window's main frame. Chromium reports every 'fileSystem' check
  // as a subframe one, so that permission is matched on the page alone (no frame can load the
  // renderer's page: will-frame-navigate refuses file: in frames).
  if (
    (isMainFrame || permission === 'fileSystem') &&
    isTrustedRendererFrame(requestingUrlOrOrigin, context)
  ) {
    return true
  }

  if (!context.comfyOrigin || !COMFYUI_FRAME_PERMISSIONS.has(permission)) {
    return false
  }
  const origin = parseUrl(requestingUrlOrOrigin)?.origin
  return Boolean(origin) && origin !== 'null' && origin === context.comfyOrigin
}

function describeOrigin(url: string): string {
  const parsed = parseUrl(url)
  if (!parsed) {
    return '(unknown origin)'
  }
  return parsed.origin !== 'null' ? parsed.origin : parsed.protocol
}

/**
 * Each denied request is logged once per (origin, permission). Checks are never logged:
 * Chromium makes many.
 */
function logDeniedRequest(permission: string, requestingUrl: string): void {
  const origin = describeOrigin(requestingUrl)
  const key = `${origin} ${permission}`
  if (loggedDenials.has(key)) {
    return
  }
  if (loggedDenials.size >= MAX_LOGGED_DENIALS) {
    loggedDenials.clear()
  }
  loggedDenials.add(key)
  console.warn(`[App] denied permission "${permission}" for ${origin}`)
}

/**
 * Installs the policy on a session. `getContext` is read for every decision, so a new ComfyUI
 * address applies at once.
 */
export function installSessionPermissionPolicy(
  target: PermissionSession,
  getContext: () => SessionPermissionContext
): void {
  target.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestingUrl = typeof details?.requestingUrl === 'string' ? details.requestingUrl : ''
    let allowed = false
    try {
      allowed =
        Boolean(webContents) &&
        decideSessionPermission(
          permission,
          requestingUrl,
          details?.isMainFrame === true,
          getContext()
        )
    } catch {
      allowed = false
    }
    if (!allowed) {
      logDeniedRequest(permission, requestingUrl)
    }
    callback(allowed)
  })

  target.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (!webContents) {
      return false
    }
    try {
      const context = getContext()
      const isMainFrame = details?.isMainFrame === true
      // The frame's URL tells the app's file:// page apart (its origin is only "file:///"); the
      // origin covers a frame whose URL is not given.
      return [details?.requestingUrl, requestingOrigin].some(
        (candidate) =>
          typeof candidate === 'string' &&
          candidate !== '' &&
          decideSessionPermission(permission, candidate, isMainFrame, context)
      )
    } catch {
      return false
    }
  })

  target.setDevicePermissionHandler(() => false)
}

/** Forgets which denials were logged (tests). */
export function resetSessionPermissionLogForTest(): void {
  loggedDenials.clear()
}
