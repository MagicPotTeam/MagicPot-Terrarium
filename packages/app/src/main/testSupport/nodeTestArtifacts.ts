import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  readTestUiEnv,
  resolveConfiguredDesktopPath,
  resolveTestArtifactPath,
  resolveTestUiPolicy
} from '../testUiPolicy'

const nodeTestPolicy = resolveTestUiPolicy({
  ...readTestUiEnv(),
  automatedRun: true
})

/** The desktop of the node suite. `config/vitest/vitest.node.config.mjs` sets
 * MAGICPOT_TEST_DESKTOP_PATH to a folder per run under the system temp directory; this fallback
 * keeps the artifacts inside the repository as well when that variable is unset, so a test run
 * never writes into the real Desktop. */
const NODE_TEST_DESKTOP_FALLBACK = path.join(
  process.cwd(),
  '.magicpot-trash',
  'vitest-node',
  'desktop'
)

export function resolveNodeTestArtifactRoot(): string {
  return resolveTestArtifactPath({
    desktopPath: resolveConfiguredDesktopPath(NODE_TEST_DESKTOP_FALLBACK),
    tempPath: os.tmpdir(),
    policy: nodeTestPolicy,
    segments: []
  })
}

export function resolveNodeTestArtifactPath(...segments: string[]): string {
  return path.join(resolveNodeTestArtifactRoot(), 'node-tests', ...segments)
}

export async function createNodeTestArtifactDir(label: string, prefix = 'run-'): Promise<string> {
  const baseDir = resolveNodeTestArtifactPath(label)
  await fs.mkdir(baseDir, { recursive: true })
  return fs.mkdtemp(path.join(baseDir, prefix))
}
