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
} else {
  // Before the main chunk is loaded, so its compilation can come from the cache. Never throws.
  enableMainV8CompileCache()
  void import('./index').catch((error) => {
    console.error('Application bootstrap failed:', error)
    app.exit(1)
  })
}
