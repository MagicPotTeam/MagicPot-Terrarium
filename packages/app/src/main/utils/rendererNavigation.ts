function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

/**
 * Whether two file: URLs name the same file: same host (empty for a local file, the server for a
 * network share) and same path. Windows paths ignore case, and the expected URL keeps the drive
 * letter the way the app was started (file:///c:/...) while Chromium reports file:///C:/..., so
 * on Windows the path is compared without case. The path is still percent-encoded here, so only
 * ASCII letters and the hex digits of escapes change case.
 */
function isSameLocalFile(target: URL, trusted: URL, platform: NodeJS.Platform): boolean {
  if (target.host !== trusted.host) {
    return false
  }
  if (platform === 'win32') {
    return target.pathname.toLowerCase() === trusted.pathname.toLowerCase()
  }
  return target.pathname === trusted.pathname
}

/**
 * Whether the main frame may show this URL as the app's page: the same file as the packaged
 * renderer index (query and hash aside), or the dev server's origin in development.
 * `platform` is only a test seam.
 */
export function isTrustedRendererNavigation(
  targetUrl: string,
  trustedRendererUrl: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  const target = parseUrl(targetUrl)
  const trusted = parseUrl(trustedRendererUrl)
  if (!target || !trusted) {
    return false
  }

  if (trusted.protocol === 'file:') {
    return target.protocol === 'file:' && isSameLocalFile(target, trusted, platform)
  }

  return target.origin === trusted.origin
}

const SUBFRAME_NAVIGATION_SCHEMES = new Set(['http:', 'https:', 'data:', 'blob:'])
const SUBFRAME_ABOUT_PAGES = new Set(['blank', 'srcdoc'])

/**
 * Whether a frame inside an app window (not its main frame) may go to this URL: web pages,
 * about:blank, about:srcdoc, data: and blob: documents. Never a local file, local-media: or a
 * protocol the operating system would open (search-ms:, ms-*:).
 */
export function isAllowedSubframeNavigation(targetUrl: string): boolean {
  const target = parseUrl(targetUrl)
  if (!target) {
    return false
  }

  if (target.protocol === 'about:') {
    return SUBFRAME_ABOUT_PAGES.has(target.pathname)
  }

  return SUBFRAME_NAVIGATION_SCHEMES.has(target.protocol)
}
