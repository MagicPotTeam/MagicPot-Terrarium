// Capture run: the six test files that feed the old implementation, unchanged, plus a setup file
// that records every input they feed. Run through capture.mjs, which collects the records.
import { defineConfig } from 'vitest/config'
import nodeConfig from '../../../../../config/vitest/vitest.node.config.mjs'

const documents = 'packages/app/src/main/agentLocalFiles/documents/'

export default defineConfig({
  ...nodeConfig,
  test: {
    ...nodeConfig.test,
    name: 'corpus-capture',
    setupFiles: [
      ...nodeConfig.test.setupFiles,
      'packages/magicpot-document-text/corpus/tools/capture/record.setup.ts'
    ],
    include: [
      `${documents}ooxmlTextExtractor.test.ts`,
      `${documents}zipXmlReader.test.ts`,
      `${documents}documentTextExtractor.test.ts`,
      `${documents}documentTextExtractor.validation.test.ts`,
      `${documents}documentWorkerWire.test.ts`,
      `${documents}documentWorkerRuntime.test.ts`
    ]
  }
})
