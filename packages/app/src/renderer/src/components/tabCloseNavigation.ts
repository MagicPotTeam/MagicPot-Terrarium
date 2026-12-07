import { resolveTabRoutePath, type TabItem } from '../store/slices/layoutSlice'

/**
 * The route to open when a tab is closed, before closeTab is dispatched.
 * - The closed tab is active: the route of the tab the closeTab reducer activates next (the one
 *   that takes its place, else the one before it), or '/' when no tab is left. The hidden
 *   'tab-home' resolves to '/', so closing the last visible tab also lands on home.
 * - The closed tab is not active or not open, or the next tab has no route: null (stay put).
 */
export function resolveRouteAfterTabClose(
  openTabs: TabItem[],
  activeTabId: string,
  closingTabId: string
): string | null {
  if (closingTabId !== activeTabId) return null

  const idx = openTabs.findIndex((tab) => tab.id === closingTabId)
  if (idx === -1) return null

  const remaining = openTabs.filter((tab) => tab.id !== closingTabId)
  if (remaining.length === 0) return '/'

  const nextTab = remaining[Math.min(idx, remaining.length - 1)]
  return resolveTabRoutePath(nextTab) || null
}
