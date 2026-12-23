import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'scripts/prepare-embedded-staging.test.js',
      'scripts/prepare-embedded-python.test.js',
      'scripts/prepare-embedded-python-entry.test.js',
      'scripts/prepare-embedded-kt.test.js'
    ]
  }
})
