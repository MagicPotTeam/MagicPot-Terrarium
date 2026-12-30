import { renameSync } from 'node:fs'
import fs from 'fs/promises'
import path from 'path'
import { randomUUID } from 'crypto'
import type { ConfigRecoveryNotice } from '@shared/api/svcState'
import { Config, DEFAULT_CONFIG } from '@shared/config/config'
import { deepMerge, DeepPartial } from '@shared/utils/utilTypes'
import { getBuildEnv } from './buildEnv'
import { exists } from '../utils/fileUtils'
import { EventCenter, EventListener } from '../utils/eventCenter'
import { migrateConfig, removeRetiredConfigData } from './config_migration'
import { resolvePortableStorageRootForUserDataSync } from './portablePaths'

const CONFIG_FILENAME = 'config.json'
/** config.json.prev: the last committed config, kept for recovery when config.json is unreadable. */
const PREVIOUS_CONFIG_SUFFIX = '.prev'

function serializeConfig(value: unknown): string {
  return JSON.stringify(value, null, 2)
}

function sanitizeConfigText(text: string): string {
  return text.replace(/\uFEFF/g, '').replaceAll('\0', '')
}

async function writeConfigAtomically(
  configPath: string,
  contents: string,
  assertCommit?: () => void
) {
  const tempPath = `${configPath}.${randomUUID()}.tmp`
  try {
    // Flush the temp file to disk before it can replace the target, so a power cut or a system
    // crash just after a save cannot leave an empty or zero-filled file. The flush completes
    // before the guard: nothing asynchronous may run between assertCommit and renameSync.
    const handle = await fs.open(tempPath, 'w')
    try {
      // Through the handle (what handle.writeFile does), so the same handle is synced below.
      await fs.writeFile(handle, contents, 'utf-8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (assertCommit) {
      // Only guarded main-owned operations use this small synchronous commit.
      // No renderer lifecycle callback can run between the guard and rename.
      assertCommit()
      renameSync(tempPath, configPath)
    } else await fs.rename(tempPath, configPath)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

function getPreviousConfigPath(configPath: string): string {
  return `${configPath}${PREVIOUS_CONFIG_SUFFIX}`
}

function getErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code
}

/** Set at startup when config.json.prev exists but could not be read (an antivirus scan holding
 * it, access denied), as opposed to missing or unparsable. It may still hold the last good
 * settings, so it is left as it is for the rest of the session. */
let previousConfigUnreadable = false

/** Refreshes config.json.prev from the text just committed to config.json, the same crash-safe
 * way. It is never copied from the file on disk, so it never holds a broken config. */
async function writePreviousConfigCopy(configPath: string, contents: string): Promise<void> {
  if (previousConfigUnreadable) {
    return
  }
  try {
    await writeConfigAtomically(getPreviousConfigPath(configPath), contents)
  } catch (error) {
    // config.json is already committed: a stale copy only weakens recovery, so the save succeeds.
    console.warn('[Config] Failed to refresh the previous config copy:', error)
  }
}

/** Gives a user whose config.json loaded fine, but who has no config.json.prev yet, a recovery
 * copy at startup. An existing copy, or one whose presence cannot be checked, is left alone, also
 * when config.json needed normalising: it holds the last saved settings, which a config.json that
 * still parses but lost them (emptied to {}) must not replace with defaults. Saves refresh it. */
async function seedPreviousConfigCopy(configPath: string, contents: string): Promise<void> {
  try {
    await fs.stat(getPreviousConfigPath(configPath))
    return
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      return
    }
  }
  await writePreviousConfigCopy(configPath, contents)
}

/** Purge retired credentials even if the active file was already migrated. Preserve every
 * other recovery setting, and never touch forensic .broken-*.bak copies. */
async function removeRetiredPreviousConfigData(configPath: string): Promise<void> {
  try {
    const text = await fs.readFile(getPreviousConfigPath(configPath), 'utf8')
    const previous: unknown = JSON.parse(sanitizeConfigText(text))
    if (!previous || typeof previous !== 'object' || Array.isArray(previous)) return
    const cleaned = removeRetiredConfigData(previous)
    if (serializeConfig(previous) !== serializeConfig(cleaned))
      await writePreviousConfigCopy(configPath, serializeConfig(cleaned))
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT')
      console.warn('[Config] Failed to remove retired data from previous config copy:', error)
  }
}

async function readPreviousConfig(configPath: string): Promise<Record<string, unknown> | null> {
  let text: string
  try {
    text = await fs.readFile(getPreviousConfigPath(configPath), 'utf8')
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      previousConfigUnreadable = true
      console.error(
        '[Config] Failed to read the previous config copy; it is kept as it is this session:',
        error
      )
    }
    return null
  }
  try {
    const parsed: unknown = JSON.parse(sanitizeConfigText(text))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    console.error('[Config] The previous config copy does not hold a settings object.')
  } catch (error) {
    console.error('[Config] Failed to parse the previous config copy:', error)
  }
  return null
}

function getConfigPath() {
  const buildEnv = getBuildEnv()
  return path.join(buildEnv.pathMap.data, CONFIG_FILENAME)
}

let configCache: Config | null = null
/** Set when config.json could not be parsed at startup; taken once by the renderer notice. */
let configRecoveryNotice: ConfigRecoveryNotice | null = null
let saveQueue: Promise<void> = Promise.resolve()
const eventCenter: EventCenter<Config> = new EventCenter<Config>()
const commitListeners = new Set<() => void>()

/** Main-only synchronous invalidation, before asynchronous configuration consumers run.
 * No configuration or secrets are carried by this notification. Callers must unsubscribe.
 */
export function onConfigCommitted(listener: () => void): () => void {
  commitListeners.add(listener)
  return () => {
    commitListeners.delete(listener)
  }
}

function notifyConfigCommitted(): void {
  for (const listener of [...commitListeners]) {
    if (!commitListeners.has(listener)) continue
    try {
      listener()
    } catch {
      // One consumer must not suppress security invalidation in the others. Never log secrets.
    }
  }
}

/** Decides a default while the config loads, once per start, from the config as it was merged
 * and migrated and from what is installed. What it returns is merged into the config, which is
 * then persisted as any normalised config is; null changes nothing. One that throws or rejects
 * is logged and counts as null, so that the settings in use are never held up by it. */
export type ConfigDefaultsHook = (config: Config) => Promise<DeepPartial<Config> | null>

async function loadConfigFromFile(defaults?: ConfigDefaultsHook): Promise<Config> {
  const configPath = getConfigPath()
  let rawConfig: unknown = {}
  let shouldPersistNormalizedConfig = false
  let shouldPersistRestoredConfig = false
  let loadedConfigFile = false
  previousConfigUnreadable = false

  // A missing config.json means fresh defaults (users delete it to reset settings); only an
  // existing but unreadable one is recovered from config.json.prev.
  if (await exists(configPath)) {
    try {
      rawConfig = JSON.parse(sanitizeConfigText(await fs.readFile(configPath, 'utf8')))
      shouldPersistNormalizedConfig = true
      loadedConfigFile = true
    } catch (error) {
      const backupPath = `${configPath}.broken-${Date.now()}.bak`
      console.error('[Config] Failed to parse config, trying the previous copy:', error)
      let backedUp = false
      try {
        await fs.copyFile(configPath, backupPath)
        backedUp = true
        console.warn(`[Config] Backed up invalid config to ${backupPath}`)
      } catch (backupError) {
        console.error('[Config] Failed to back up invalid config:', backupError)
      }
      const previousConfig = await readPreviousConfig(configPath)
      // Paths only: the notice never carries configuration values.
      const notice = { configPath, ...(backedUp ? { backupPath } : {}) }
      if (previousConfig) {
        console.warn('[Config] Restored settings from the previous config copy.')
        rawConfig = previousConfig
        configRecoveryNotice = { kind: 'restored-previous', ...notice }
        // Replace the broken file only once a copy of it is kept.
        shouldPersistRestoredConfig = backedUp
      } else {
        console.error('[Config] No usable previous config copy, falling back to defaults.')
        rawConfig = {}
        configRecoveryNotice = { kind: 'reset-to-defaults', ...notice }
      }
      // Never overwrite the broken file with defaults during init.
      shouldPersistNormalizedConfig = false
    }
  } else {
    shouldPersistNormalizedConfig = true
  }

  const migratedConfig = migrateConfig(rawConfig)
  // Config stays JSON-serializable, but DeepPartial with record-like MCP fields is wider than JsonValue.
  configCache = deepMerge(DEFAULT_CONFIG as never, migratedConfig as never) as Config
  const userDataDir = getBuildEnv().pathMap.data
  const storageRoot = resolvePortableStorageRootForUserDataSync(userDataDir)
  if (storageRoot) {
    configCache = { ...configCache, download_dir: path.join(storageRoot, 'Projects') }
  }
  // A default that depends on what is installed is decided here, before the one write below
  // (see ktPanelDefault): a broken config that is not overwritten now stays as it is, and the
  // default is in memory only until the next save.
  if (defaults) {
    let patch: DeepPartial<Config> | null = null
    try {
      patch = await defaults(configCache)
    } catch (error) {
      // A default that cannot be decided is no default: the rest of the load goes on as without it.
      console.error('[Config] Failed to decide the startup config defaults:', error)
    }
    if (patch) configCache = deepMerge(configCache as never, patch as never) as Config
  }
  // Persist the normalized structure once so later launches do not depend on migration.
  if (
    shouldPersistNormalizedConfig &&
    serializeConfig(rawConfig) !== serializeConfig(configCache)
  ) {
    const serialized = serializeConfig(configCache)
    await writeConfigAtomically(configPath, serialized)
    if (loadedConfigFile) {
      // A normalised config.json never replaces an existing copy; see seedPreviousConfigCopy.
      await seedPreviousConfigCopy(configPath, serialized)
    } else {
      // config.json was deleted to reset settings: the old copy must not outlive that reset (it
      // holds the discarded settings and keys) or come back through a later recovery.
      await writePreviousConfigCopy(configPath, serialized)
    }
  } else if (shouldPersistRestoredConfig) {
    const serialized = serializeConfig(configCache)
    try {
      await writeConfigAtomically(configPath, serialized)
      await writePreviousConfigCopy(configPath, serialized)
    } catch (error) {
      // The restored settings are in use; the next save replaces the broken file instead.
      console.error('[Config] Failed to write the restored config:', error)
    }
  } else if (loadedConfigFile) {
    // config.json needed no normalising, so nothing above checked for the copy.
    await seedPreviousConfigCopy(configPath, serializeConfig(configCache))
  }

  await removeRetiredPreviousConfigData(configPath)
  return configCache
}

/** One-shot startup recovery record: the first call in this main-process launch returns it, later
 * calls return null. It holds only the kind and file paths, never configuration values. */
export function consumeConfigRecoveryNotice(): ConfigRecoveryNotice | null {
  const notice = configRecoveryNotice
  configRecoveryNotice = null
  return notice
}

export async function initConfig(defaults?: ConfigDefaultsHook) {
  await loadConfigFromFile(defaults)
  notifyConfigCommitted()
  await eventCenter.emit(configCache!)
}

export function getConfig(): Config {
  if (configCache === null) {
    throw new Error('Config not initialized')
  }
  return configCache
}

export function saveConfig(config: DeepPartial<Config>, assertCommit?: () => void): Promise<void> {
  const save = saveQueue.then(async () => {
    assertCommit?.()
    const configPath = getConfigPath()
    const newConfig = deepMerge(getConfig() as never, config as never) as Config
    const serialized = serializeConfig(newConfig)

    await writeConfigAtomically(configPath, serialized, assertCommit)
    configCache = newConfig
    notifyConfigCommitted()
    await writePreviousConfigCopy(configPath, serialized)
    await eventCenter.emit(newConfig)
  })

  // Keep the internal queue fulfilled so one rejected save cannot block later calls.
  saveQueue = save.catch(() => undefined)
  return save
}

export function listenConfig(listener: EventListener<Config>) {
  eventCenter.addListener(listener)
}
