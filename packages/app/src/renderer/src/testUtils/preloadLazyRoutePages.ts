/**
 * Imports the pages that the routes load lazily (lazyWithRetry), so a Layout test finds them in time.
 *
 * On a cold worker the first import of AgentManagementPage or SettingsPage (module transform) can take
 * longer than findBy's 1 s default, and the first visit is then not found: the DOM still shows only the
 * Suspense fallback. Call this from a beforeAll with a generous hook timeout (60 s); the lazy routes then
 * resolve from the module cache. The test file's vi.mock calls still apply to these imports.
 */
export async function preloadLazyRoutePages(): Promise<void> {
  await import('@renderer/pages/AgentManagementPage/AgentManagementPage')
  await import('@renderer/pages/SettingsPage/SettingsPage')
}
