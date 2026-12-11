import { defineConfig } from 'vitest/config'
import webConfig from './vitest.web.config.mjs'

export const HEAVY_WEB_TESTS = [
  'packages/app/src/renderer/src/pages/QuickAppPage/QAppDesignPanel/QAppDesignPanel.test.tsx',
  'packages/app/src/renderer/src/pages/SettingsPage/PanelPlugin.test.tsx',
  'packages/app/src/renderer/src/pages/SettingsPage/PanelLLM.test.tsx',
  'packages/app/src/renderer/src/pages/ChatPage/ChatPage.agentSkill.test.tsx',
  'packages/app/src/renderer/src/components/ImageCanvas/components/ImageEditPanel/ImageEditPanel.test.tsx',
  'packages/app/src/renderer/src/components/ImageCanvas/ImageViewer.test.tsx',
  'packages/app/src/renderer/src/components/SidePanel.test.tsx',
  'packages/app/src/renderer/src/pages/QuickAppPage/components/QAppContext.test.tsx',
  // These three assert on exact render/attempt counts or on a callback bound later in the flow, and
  // they go red when a fork is starved of CPU (they failed in serial runs too), so they stay in
  // the one-file-at-a-time heavy groups like the memory hogs.
  'packages/app/src/renderer/src/pages/ChatPage/ChatPage.runtimeFlow.test.tsx',
  'packages/app/src/renderer/src/pages/ChatPage/ChatPage.existingConversationProtection.test.tsx',
  'packages/app/src/renderer/src/pages/ProjectCanvasPage/components/ProjectCanvasWebGLImageLayer.test.tsx'
]

// CI shards run files concurrently; local runs keep the original one-file-at-a-time order.
const isCi = Boolean(process.env.CI)

export default defineConfig({
  ...webConfig,
  test: {
    ...webConfig.test,
    pool: 'forks',
    // Every file still gets a fresh fork. In CI two forks run at once: a shard holds ~166 light
    // files, a single fork at a time leaves three of the runner's four vCPUs idle, and two forks
    // still give each one half of the machine. (Shard 1 measured 803s serially and 306s with three
    // forks on a contended machine, 2.6x, but three starved forks made the load-sensitive ChatPage
    // suites fail, so CI uses two forks and four shards; the wall clock is bounded by the node and
    // quality jobs anyway.)
    // Local runs stay serial so that `npm run test:web:light:*` keeps its one-file-at-a-time
    // order; `npm run test:web:light:fast` is the parallel local run. The heavy suites always stay
    // serial (`--fileParallelism=false --maxWorkers=1`, see the `test:web:heavy:group-*` scripts)
    // because a single file there wants most of the runner's memory.
    fileParallelism: isCi,
    maxWorkers: isCi ? 2 : 1,
    exclude: [...(webConfig.test.exclude ?? []), ...HEAVY_WEB_TESTS]
  }
})
