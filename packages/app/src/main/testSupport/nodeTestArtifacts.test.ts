import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Both cases below resolve the suite's fallback, not the redirect the node config installs.
beforeEach(() => {
  delete process.env['MAGICPOT_TEST_DESKTOP_PATH']
})

afterEach(() => {
  delete process.env['MAGICPOT_TEST_DESKTOP_PATH']
  vi.resetModules()
})

describe('nodeTestArtifacts', () => {
  it('keeps disposable node test artifacts in the repository .magicpot-trash/MagicPot/<run-id>', async () => {
    const { resolveNodeTestArtifactPath, resolveNodeTestArtifactRoot } =
      await import('./nodeTestArtifacts')

    expect(resolveNodeTestArtifactRoot()).toMatch(
      /[\\/]\.magicpot-trash[\\/]MagicPot[\\/]run-[^\\/]+$/
    )
    // Never the real Desktop: without the override the root stays inside the repository.
    expect(resolveNodeTestArtifactRoot().startsWith(process.cwd())).toBe(true)
    expect(resolveNodeTestArtifactPath('logs', 'run.json')).toBe(
      join(resolveNodeTestArtifactRoot(), 'node-tests', 'logs', 'run.json')
    )
  })

  it('honors the standardized desktop override for node-only test artifacts', async () => {
    process.env['MAGICPOT_TEST_DESKTOP_PATH'] = 'D:/Redirected/Desktop'
    const { resolveNodeTestArtifactRoot } = await import('./nodeTestArtifacts')
    const root = resolveNodeTestArtifactRoot()

    expect(root).toMatch(
      /^D:[\\/]+Redirected[\\/]+Desktop[\\/]+\.magicpot-trash[\\/]+MagicPot[\\/]+[^\\/]+$/
    )
  })
})
