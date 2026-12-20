import { app } from 'electron'
import { startHtmlChildRuntime } from './api/agentThreadHtmlChild'
import { enableMainV8CompileCache } from './v8CompileCache'

// Keep the HTML helper process out of normal application initialization, profile,
// preload registration, configuration, model credentials and IPC handlers.
if (process.argv.includes('--magicpot-isolated-html-child')) {
  try {
    startHtmlChildRuntime()
  } catch {
    app.exit(1)
  }
} else if (process.argv.includes('--magicpot-isolated-browser-child')) {
  // Keep the browser child module (and the vendored aria script it will later pull in) out of
  // the main startup path: only a dynamic import reaches it from the early flag branch.
  void import('./api/agentThreadBrowserChild')
    .then(({ startBrowserChildRuntime }) => startBrowserChildRuntime())
    .catch(() => {
      app.exit(1)
    })
} else {
  // Before the main chunk is loaded, so its compilation can come from the cache. Never throws.
  enableMainV8CompileCache()
  void import('./index').catch((error) => {
    console.error('Application bootstrap failed:', error)
    app.exit(1)
  })
}
