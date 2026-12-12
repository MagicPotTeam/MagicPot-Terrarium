import { afterEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import {
  buildCanvasSmoothAppEnv,
  resolveCanvasSmoothPaths,
  resolveCanvasSmoothRunId
} from './canvasSmoothBench.mjs'
import {
  readTestUiEnv,
  resolveTestArtifactRoot,
  resolveTestUiPolicy
} from '../../packages/app/src/main/testUiPolicy'

// Exercise the actual Node entry point and filesystem; the node setup defaults to memfs.
vi.unmock('node:fs')

describe('canvasSmoothBench automated runtime isolation', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each(['100', '500'])('uses the accepted per-board profile for %s images', (board) => {
    const inherited = {
      MB_OUT: path.resolve('.benchmark-output'),
      MB_BLOCK_NETWORK: '1',
      MAGICPOT_TEST_DESKTOP_PATH: path.resolve('.foreign-desktop'),
      MAGICPOT_TEST_RUN_ID: 'foreign-run',
      MAGICPOT_TEST_ARTIFACT_ROOT: path.resolve('.foreign-artifact'),
      MAGICPOT_STORAGE_ROOT: path.resolve('.foreign-storage'),
      ELECTRON_RUN_AS_NODE: '1',
      NODE_OPTIONS: '--inspect'
    }
    const runId = resolveCanvasSmoothRunId({ MB_RUN_ID: 'r5/profile\\first run' })
    const paths = resolveCanvasSmoothPaths(inherited, runId)
    const userData = path.join(paths.artifactRoot, `small-${board}`, 'user-data')
    const env = buildCanvasSmoothAppEnv(inherited, paths, runId, userData, 'offscreen')
    // The application receives this environment when Electron starts. Match it here too:
    // resolveTestArtifactRoot consults process.env before its desktopPath argument.
    vi.stubEnv('MAGICPOT_TEST_DESKTOP_PATH', env.MAGICPOT_TEST_DESKTOP_PATH)
    const policy = resolveTestUiPolicy(readTestUiEnv(env))
    const actualRoot = resolveTestArtifactRoot({
      desktopPath: env.MAGICPOT_TEST_DESKTOP_PATH,
      tempPath: path.resolve('.unused-temp'),
      policy
    })
    expect(actualRoot).toBe(paths.artifactRoot)
    expect(env.MAGICPOT_USER_DATA_DIR).toBe(userData)
    expect(path.relative(actualRoot, userData)).toBe(path.join(`small-${board}`, 'user-data'))
    expect(policy.runId).toBe(runId)
    expect(policy.automatedRun).toBe(true)
    expect(policy.noFocus).toBe(true)
    expect(policy.forceOffscreen).toBe(true)
    expect(env).not.toHaveProperty('MAGICPOT_STORAGE_ROOT')
    expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE')
    expect(env).not.toHaveProperty('NODE_OPTIONS')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:9')
  })

  it('keeps a default output base inside the checkout', () => {
    const paths = resolveCanvasSmoothPaths({}, 'run-42')
    expect(paths.artifactRoot).toBe(
      path.join(paths.desktop, '.magicpot-trash', 'MagicPot', 'run-42')
    )
    expect(path.relative(process.cwd(), paths.desktop).startsWith('..')).toBe(false)
  })

  it('runs main through a linked checkout without launching Electron for an empty matrix', () => {
    const temporaryRoot = path.join(process.cwd(), '.magicpot-trash')
    fs.mkdirSync(temporaryRoot, { recursive: true })
    const temporary = fs.mkdtempSync(path.join(temporaryRoot, 'canvas-smooth-entry-'))
    const linkedScripts = path.join(temporary, 'scripts-link')
    try {
      fs.symlinkSync(
        path.join(process.cwd(), 'scripts/projectCanvas'),
        linkedScripts,
        process.platform === 'win32' ? 'junction' : 'dir'
      )
      const runId = 'linked-entry'
      const paths = resolveCanvasSmoothPaths({ MB_OUT: path.join(temporary, 'output') }, runId)
      const result = spawnSync(
        process.execPath,
        [path.join(linkedScripts, 'canvasSmoothBench.mjs')],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            MP_REPO: process.cwd(),
            MB_COUNTS: '0',
            MB_OUT: paths.desktop,
            MB_RUN_ID: runId
          },
          encoding: 'utf8',
          timeout: 20_000,
          windowsHide: true
        }
      )
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      expect(
        JSON.parse(fs.readFileSync(path.join(paths.artifactRoot, 'summary.json'), 'utf8'))
      ).toEqual([])
    } finally {
      // Unlink the junction itself before deleting only this test's temporary output.
      if (fs.existsSync(linkedScripts)) fs.unlinkSync(linkedScripts)
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  })

  it('keeps visible runs on their isolated profile without automated placement flags', () => {
    const paths = resolveCanvasSmoothPaths({ MB_OUT: '.benchmark-output' }, 'visible-1')
    const userData = path.join(paths.artifactRoot, 'small-100', 'user-data')
    const env = buildCanvasSmoothAppEnv(
      { MAGICPOT_TEST_AUTOMATED_RUN: '1' },
      paths,
      'visible-1',
      userData,
      'visible'
    )
    expect(readTestUiEnv(env).automatedRun).toBe(false)
    expect(env.MAGICPOT_USER_DATA_DIR).toBe(userData)
  })
})
