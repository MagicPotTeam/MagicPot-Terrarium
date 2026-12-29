// packages/app/src/preload/index.ts
// With `nodeIntegrationInSubFrames` this script runs in every frame of the window, an app that a
// model wrote among them, each with Node behind it. A frame inside the window is locked down before
// anything else. Import nothing here but what that takes: what stands in an `import` runs in every
// frame. Each window that loads this script has `sandbox: false`, which the `require` below needs.
import { lockDownSubFrame } from './subFrame'

if (process.isMainFrame !== true) lockDownSubFrame()
else {
  // The page of the window gets its bridges at once, before any script of its own runs. The build
  // writes the module beside this file (`preload` in config/electron/electron.vite.config.ts).
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- late and still synchronous
  const mainFrame = require('./mainFrame') as typeof import('./mainFrame')
  mainFrame.exposeToMainFrame()
}
