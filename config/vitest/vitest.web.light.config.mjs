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
  'packages/app/src/renderer/src/pages/QuickAppPage/components/QAppContext.test.tsx'
]

export default defineConfig({
  ...webConfig,
  test: {
    ...webConfig.test,
    pool: 'forks',
    // Vitest 4 runs each file in a fresh fork, one at a time. The former
    // poolOptions.forks.singleFork was removed in Vitest 4 and only printed a deprecation
    // warning. For a faster local run use `npm run test:web:light:fast`; re-run a failure there
    // serially before investigating it.
    fileParallelism: false,
    exclude: [...(webConfig.test.exclude ?? []), ...HEAVY_WEB_TESTS]
  }
})
