// Dev-only recovery from unstable React Fast Refresh states (hooks out of order after a hot
// update). Shared by the root error boundary, the main-area route boundary and the window
// error / unhandledrejection listeners, so the renderer reloads at most once however many of them
// see the same failure.

const DEV_RELOAD_DELAY_MS = 120

let devReloadScheduled = false

export function getErrorText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.message}\n${error.stack || ''}`
  }

  return String(error || '')
}

export function shouldForceDevReload(error: unknown): boolean {
  const errorText = getErrorText(error)
  return (
    errorText.includes('Should have a queue') ||
    errorText.includes('Invalid hook call') ||
    errorText.includes('Rendered more hooks than during the previous render') ||
    errorText.includes('Rendered fewer hooks than expected')
  )
}

/**
 * In development only, reloads the renderer shortly after an error that shouldForceDevReload
 * matches. Single-shot for the life of the page. `reload` is injectable for tests (jsdom's
 * location.reload cannot be replaced).
 */
export function scheduleDevReload(
  reason: unknown,
  reload: () => void = () => window.location.reload()
): void {
  if (!import.meta.env.DEV || devReloadScheduled || !shouldForceDevReload(reason)) return

  devReloadScheduled = true
  console.warn('[renderer] Detected unstable Fast Refresh state, reloading renderer.', reason)
  window.setTimeout(() => {
    reload()
  }, DEV_RELOAD_DELAY_MS)
}
