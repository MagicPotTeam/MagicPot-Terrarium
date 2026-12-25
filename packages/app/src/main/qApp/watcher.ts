/**
 * Watch the qApps directory for external file changes (add/delete/rename).
 * When a change is detected, notify the renderer to refresh the quick app list.
 */

import { BrowserWindow } from 'electron'
import * as fs from 'fs'
import path from 'path'
import { getBuildEnv } from '../config/buildEnv'
import { getConfig } from '../config/config'
import { ConfigUtils } from '@shared/config/configUtils'

let watcher: fs.FSWatcher | null = null
let debounceTimer: NodeJS.Timeout | null = null
let pollTimer: NodeJS.Timeout | null = null
/** Counts starts and stops, so that a poll still running then neither notifies nor continues. */
let generation = 0

const DEBOUNCE_MS = 500
export const QAPP_POLL_MS = 5000

/** The names, sizes and times of everything in the folder, as one text to compare. */
async function describeFolder(directory: string): Promise<string> {
  const names = (await fs.promises.readdir(directory, { recursive: true })).sort()
  const lines: string[] = []
  for (const name of names) {
    const stat = await fs.promises.stat(path.join(directory, name)).catch(() => null)
    if (stat) lines.push(`${name}|${stat.isDirectory() ? 'dir' : `${stat.size}|${stat.mtimeMs}`}`)
  }
  return lines.join('\n')
}

/** For a drive that does not report changes, such as many network shares. */
function startPolling(directory: string, notify: () => void): void {
  const current = generation
  let known: string | null = null
  const poll = async (): Promise<void> => {
    try {
      const state = await describeFolder(directory)
      if (current !== generation) return
      if (known !== null && state !== known) notify()
      known = state
    } catch {
      // The share does not answer now: compare with the last known state once it does.
    }
    if (current === generation) pollTimer = setTimeout(() => void poll(), QAPP_POLL_MS)
  }
  void poll()
}

export function startQAppWatcher(mainWindow: BrowserWindow): void {
  stopQAppWatcher()

  const config = getConfig()
  const buildEnv = getBuildEnv()
  const configUtils = new ConfigUtils(config, buildEnv, path)
  const qAppDir = configUtils.getQAppDir()

  // Ensure the directory exists before watching
  if (!fs.existsSync(qAppDir)) {
    fs.mkdirSync(qAppDir, { recursive: true })
  }

  const notify = (): void => {
    // Debounce: multiple events may fire in quick succession
    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        console.log('[QAppWatcher] 检测到 qApps 目录变更，通知界面刷新')
        mainWindow.webContents.send('qapp:dir-changed')
      }
    }, DEBOUNCE_MS)
  }
  const pollInstead = (err: unknown): void => {
    console.warn('[QAppWatcher] 目录监视不可用，改为定时检查:', err)
    startPolling(qAppDir, notify)
  }

  try {
    const started = fs.watch(qAppDir, { recursive: true }, notify)
    watcher = started
    // A network share may refuse to report changes only after the watcher was created.
    started.on('error', (err) => {
      if (watcher !== started) return
      watcher = null
      started.close()
      pollInstead(err)
    })
    console.log(`[QAppWatcher] 开始监视目录: ${qAppDir}`)
  } catch (err) {
    pollInstead(err)
  }
}

export function stopQAppWatcher(): void {
  generation++
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (watcher) {
    watcher.close()
    watcher = null
    console.log('[QAppWatcher] 已停止目录监视')
  }
}
