import fs from 'node:fs/promises'
import type { TestProject } from 'vitest/node'

/**
 * The node suite runs production code that routes the artifacts of an automated run to the
 * desktop (`testUiPolicy.ts`). `config/vitest/vitest.node.config.mjs` points
 * MAGICPOT_TEST_DESKTOP_PATH at a folder per run under the system temp directory; this global
 * setup creates it before the tests run and removes it afterwards, so a test run never writes
 * into the real Desktop and leaves nothing behind.
 */
function resolveTestDesktopPath(project: TestProject): string | undefined {
  const value = project.config.env['MAGICPOT_TEST_DESKTOP_PATH']
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed || undefined
}

// Vitest calls the teardown hook without the project, so the folder is remembered from setup.
let createdDesktopPath: string | undefined

export async function setup(project: TestProject): Promise<void> {
  createdDesktopPath = resolveTestDesktopPath(project)
  if (!createdDesktopPath) {
    return
  }
  await fs.mkdir(createdDesktopPath, { recursive: true })
}

export async function teardown(): Promise<void> {
  const desktopPath = createdDesktopPath
  createdDesktopPath = undefined
  if (!desktopPath) {
    return
  }
  // A worker that is still shutting down, an antivirus or an indexer can hold a handle on Windows
  // for a moment; one short retry usually wins. A folder left in the temp directory is harmless
  // and must not fail the run.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.rm(desktopPath, { recursive: true, force: true })
      return
    } catch {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  }
}
