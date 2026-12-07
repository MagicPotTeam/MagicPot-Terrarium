/**
 * QApp file system operations.
 */

import path from 'path'
import type { Dirent } from 'fs'
import { getBuildEnv } from '../config/buildEnv'
import { getConfig } from '../config/config'
import { ConfigUtils } from '@shared/config/configUtils'
import { BuildEnv } from '@shared/config/buildEnv'
import { Config } from '@shared/config/config'
import fs from 'fs/promises'
import { QAppCfg } from '@shared/qApp/cfgTypes'
import { Workflow } from '@shared/comfy/types'
import { isGuiWorkflow } from '@shared/comfy/guiWorkflowToPrompt'
import { convertGuiWorkflowToPrompt } from '@shared/comfy/guiWorkflowToPrompt'
import { normalizeExecutableWorkflow } from '@shared/comfy/funcs'
import { isWorkflow } from '@shared/comfy/typeGuards'
import { exists } from '../utils/fileUtils'
import { QAppMenuItem } from '@shared/api/svcQApp'
import { inferQAppCategory } from '@shared/qApp/category'
import {
  QAppManifest,
  buildDefaultQAppManifest,
  normalizeQAppManifest
} from '@shared/qApp/packageBundle'

/** Strip UTF-8 BOM and other invisible leading characters that cloud-sync tools may inject. */
function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/^\0+/, '')
}

type QAppSource = {
  dir: string
  isBuiltin: boolean
}

type QAppBundleData = {
  cfg: QAppCfg
  workflow: Workflow
  manifest: QAppManifest
}

type ResolvedQAppPath = {
  key: string
  basePath: string
}

type QAppPaths = {
  basePath: string
  qAppPath: string
  workflowPath: string
  manifestPath: string
}

const BUNDLED_QAPP_MATERIALIZATION_MARKER = '.qapps-bundled-index.json'

type AtomicFile = {
  targetPath: string
  contents: string
  stagedPath: string
  backupPath: string
  backedUp: boolean
  committed: boolean
}

type QAppFS = Pick<typeof fs, 'writeFile' | 'rename' | 'unlink'>

let transactionSequence = 0

function transactionSuffix(): string {
  transactionSequence += 1
  return `.magicpot-${process.pid}-${Date.now()}-${transactionSequence}`
}

export function resolveQAppStoragePath(
  baseDir: string,
  value: string,
  kind: 'key' | 'name' = 'key'
): ResolvedQAppPath {
  const normalized = value.split(String.fromCharCode(92)).join('/')
  const segments = normalized.split('/')
  const label = kind === 'name' ? 'name' : 'key'
  const invalidSegment = (segment: string): boolean =>
    !segment ||
    segment === '.' ||
    segment === '..' ||
    /[<>:"|?*]/.test(segment) ||
    Array.from(segment).some((char) => char.charCodeAt(0) < 32) ||
    segment.endsWith('.') ||
    segment.endsWith(' ')

  if (
    value !== value.trim() ||
    !normalized ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(value) ||
    (kind === 'name' && segments.length !== 1) ||
    segments.some(invalidSegment)
  ) {
    throw new Error(`Invalid QApp ${label}`)
  }

  const key = segments.join('/')
  const root = path.resolve(baseDir)
  const basePath = path.resolve(root, ...segments)
  const relative = path.relative(root, basePath)
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Invalid QApp ${label}`)
  }
  return { key, basePath }
}

export class QAppFSCli {
  private configUtils: ConfigUtils

  constructor(
    private config: Config = getConfig(),
    private buildEnv: BuildEnv = getBuildEnv(),
    private fileSystem: QAppFS = fs
  ) {
    this.configUtils = new ConfigUtils(this.config, this.buildEnv, path)
  }

  private async ensureDir(dir: string): Promise<string> {
    if (!(await exists(dir))) {
      await fs.mkdir(dir, { recursive: true })
    }
    return dir
  }

  private async getWritableQAppDir(): Promise<string> {
    const dir = this.configUtils.getQAppDir()
    return this.ensureDir(dir)
  }

  private async getReadableQAppSources(): Promise<QAppSource[]> {
    // 内置 qApps are materialized into the writable directory before scanning so
    // the renderer and file browser expose one unified qApps location.
    await this.prepareQAppStorage()
    const writableDir = await this.getWritableQAppDir()
    return [{ dir: writableDir, isBuiltin: false }]
  }

  private getManifestPath(baseDir: string, key: string): string {
    return this.getQAppPaths(baseDir, key).manifestPath
  }

  private async getBuiltinQAppDir(): Promise<string> {
    const dir = this.configUtils.getBuiltinQAppDir()
    return this.ensureDir(dir)
  }

  private async getDirectoryDirents(currentDir: string, dirents: Dirent[]): Promise<Dirent[]> {
    const directories: Dirent[] = []

    for (const dirent of dirents) {
      if (dirent.isDirectory()) {
        directories.push(dirent)
        continue
      }

      if (!dirent.isSymbolicLink()) {
        continue
      }

      const isDirectory = await fs
        .stat(path.join(currentDir, dirent.name))
        .then((stat) => stat.isDirectory())
        .catch(() => false)
      if (isDirectory) {
        directories.push(dirent)
      }
    }

    return directories
  }

  private getQAppPaths(baseDir: string, key: string): QAppPaths {
    const { basePath } = resolveQAppStoragePath(baseDir, key)
    return {
      basePath,
      qAppPath: `${basePath}.qacfg.json`,
      workflowPath: `${basePath}.prompt.json`,
      manifestPath: `${basePath}.manifest.json`
    }
  }

  private getCurrentAppVersion(): string {
    return this.buildEnv.env.packageVersion || '0.0.0'
  }

  private async removeFilesBestEffort(paths: string[]): Promise<void> {
    await Promise.all(
      paths.map(async (filePath) => {
        try {
          await this.fileSystem.unlink(filePath)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT') {
            console.warn(`[QAppFSCli] Failed to clean up temporary file ${filePath}:`, error)
          }
        }
      })
    )
  }

  private async rollbackAtomicFiles(files: AtomicFile[]): Promise<void> {
    let rollbackError: unknown

    for (const file of [...files].reverse()) {
      try {
        if (file.committed) {
          await this.fileSystem.unlink(file.targetPath)
        }
        if (file.backedUp) {
          await this.fileSystem.rename(file.backupPath, file.targetPath)
          file.backedUp = false
        }
      } catch (error) {
        rollbackError ||= error
      }
    }

    if (rollbackError) {
      throw rollbackError
    }
  }

  private async replaceFilesAtomically(
    entries: Array<{ targetPath: string; contents: string }>
  ): Promise<void> {
    const suffix = transactionSuffix()
    const files: AtomicFile[] = entries.map(({ targetPath, contents }) => ({
      targetPath,
      contents,
      stagedPath: `${targetPath}${suffix}.tmp`,
      backupPath: `${targetPath}${suffix}.bak`,
      backedUp: false,
      committed: false
    }))

    try {
      for (const file of files) {
        await this.fileSystem.writeFile(file.stagedPath, file.contents, { flag: 'wx' })
      }

      for (const file of files) {
        try {
          await this.fileSystem.rename(file.targetPath, file.backupPath)
          file.backedUp = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error
          }
        }
      }

      for (const file of files) {
        await this.fileSystem.rename(file.stagedPath, file.targetPath)
        file.committed = true
      }
    } catch (error) {
      try {
        await this.rollbackAtomicFiles(files)
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'QApp transaction and rollback failed')
      } finally {
        await this.removeFilesBestEffort(
          files.flatMap((file) => [file.stagedPath, file.backupPath])
        )
      }
      throw error
    }

    await this.removeFilesBestEffort(files.map((file) => file.backupPath))
  }

  private createDefaultManifest(
    key: string,
    overrides?: Partial<QAppManifest> | null
  ): QAppManifest {
    return buildDefaultQAppManifest(path.basename(key), this.getCurrentAppVersion(), overrides)
  }

  private async readManifest(
    baseDir: string,
    key: string,
    overrides?: Partial<QAppManifest> | null
  ): Promise<QAppManifest> {
    const manifestPath = this.getManifestPath(baseDir, key)
    if (await exists(manifestPath)) {
      try {
        const raw = JSON.parse(stripBom(await fs.readFile(manifestPath, 'utf8')))
        return normalizeQAppManifest(raw, {
          name: path.basename(key),
          appVersion: this.getCurrentAppVersion(),
          source: 'local'
        })
      } catch (error) {
        void error
      }
    }

    return this.createDefaultManifest(key, overrides)
  }

  private async copyQAppBundleToWritableDir(baseDir: string, key: string): Promise<boolean> {
    const writableDir = await this.getWritableQAppDir()
    const sourcePaths = this.getQAppPaths(baseDir, key)
    const targetPaths = this.getQAppPaths(writableDir, key)

    await fs.mkdir(path.dirname(targetPaths.qAppPath), { recursive: true })

    const copyIfMissing = async (sourcePath: string, targetPath: string) => {
      if ((await exists(sourcePath)) && !(await exists(targetPath))) {
        await fs.copyFile(sourcePath, targetPath)
      }
    }

    await copyIfMissing(sourcePaths.qAppPath, targetPaths.qAppPath)
    await copyIfMissing(sourcePaths.workflowPath, targetPaths.workflowPath)
    await copyIfMissing(sourcePaths.manifestPath, targetPaths.manifestPath)

    return (await exists(targetPaths.qAppPath)) && (await exists(targetPaths.workflowPath))
  }

  private getBundledQAppMaterializationMarkerPath(writableDir: string): string {
    return path.join(path.dirname(writableDir), BUNDLED_QAPP_MATERIALIZATION_MARKER)
  }

  private async readBundledQAppMaterializationKeys(writableDir: string): Promise<Set<string>> {
    const markerPath = this.getBundledQAppMaterializationMarkerPath(writableDir)
    try {
      const raw = JSON.parse(stripBom(await fs.readFile(markerPath, 'utf8'))) as {
        keys?: unknown
      }
      if (Array.isArray(raw.keys)) {
        return new Set(raw.keys.filter((key): key is string => typeof key === 'string'))
      }
    } catch {
      // Rebuild the marker when it is missing or invalid.
    }

    return new Set()
  }

  private async writeBundledQAppMaterializationKeys(
    writableDir: string,
    keys: Set<string>
  ): Promise<void> {
    const markerPath = this.getBundledQAppMaterializationMarkerPath(writableDir)
    await fs.writeFile(
      markerPath,
      JSON.stringify({ keys: Array.from(keys).sort() }, null, 2),
      'utf8'
    )
  }

  private async materializeBundledQApps(
    bundledDir: string,
    relativeDir: string,
    materializedKeys: Set<string>
  ): Promise<void> {
    const currentDir = relativeDir ? path.join(bundledDir, relativeDir) : bundledDir
    const dirents = await fs.readdir(currentDir, { withFileTypes: true })
    const fileNames = dirents.filter((dirent) => dirent.isFile()).map((dirent) => dirent.name)
    const promptNames = new Set(
      fileNames
        .filter((name) => name.endsWith('.prompt.json'))
        .map((name) => name.replace('.prompt.json', ''))
    )
    const qacfgNames = new Set(
      fileNames
        .filter((name) => name.endsWith('.qacfg.json'))
        .map((name) => name.replace('.qacfg.json', ''))
    )

    for (const name of promptNames) {
      if (!qacfgNames.has(name)) {
        continue
      }

      const key = relativeDir ? `${relativeDir.split(path.sep).join('/')}/${name}` : name
      if (!materializedKeys.has(key)) {
        const copied = await this.copyQAppBundleToWritableDir(bundledDir, key)
        if (copied) {
          materializedKeys.add(key)
        }
      }
    }

    for (const dirent of await this.getDirectoryDirents(currentDir, dirents)) {
      const subRelative = relativeDir ? path.join(relativeDir, dirent.name) : dirent.name
      await this.materializeBundledQApps(bundledDir, subRelative, materializedKeys)
    }
  }

  private async removeQAppBundle(baseDir: string, key: string): Promise<void> {
    const { qAppPath, workflowPath, manifestPath } = this.getQAppPaths(baseDir, key)
    if (await exists(qAppPath)) {
      await fs.unlink(qAppPath)
    }
    if (await exists(workflowPath)) {
      await fs.unlink(workflowPath)
    }
    if (await exists(manifestPath)) {
      await fs.unlink(manifestPath)
    }
  }

  private async migrateLegacyQApps(baseDir: string, relativeDir: string = ''): Promise<void> {
    const currentDir = relativeDir ? path.join(baseDir, relativeDir) : baseDir
    const dirents = await fs.readdir(currentDir, { withFileTypes: true })

    const fileNames = dirents.filter((d) => d.isFile()).map((d) => d.name)
    const promptNames = new Set(
      fileNames.filter((n) => n.endsWith('.prompt.json')).map((n) => n.replace('.prompt.json', ''))
    )
    const qacfgNames = new Set(
      fileNames.filter((n) => n.endsWith('.qacfg.json')).map((n) => n.replace('.qacfg.json', ''))
    )

    for (const name of promptNames) {
      if (!qacfgNames.has(name)) {
        continue
      }

      const key = relativeDir ? `${relativeDir.split(path.sep).join('/')}/${name}` : name
      const manifest = await this.readManifest(baseDir, key, {
        source: 'builtin'
      })
      if (manifest.source === 'builtin') {
        continue
      }

      const migrated = await this.copyQAppBundleToWritableDir(baseDir, key)
      if (migrated) {
        try {
          await this.removeQAppBundle(baseDir, key)
        } catch (error) {
          console.warn('[QAppFSCli] Failed to remove legacy qApp bundle after migration:', error)
        }
      }
    }

    for (const dirent of await this.getDirectoryDirents(currentDir, dirents)) {
      const subRelative = relativeDir ? path.join(relativeDir, dirent.name) : dirent.name
      await this.migrateLegacyQApps(baseDir, subRelative)
    }
  }

  private async prepareQAppStorage(): Promise<void> {
    const builtinDir = await this.getBuiltinQAppDir()
    const writableDir = await this.getWritableQAppDir()
    await this.migrateLegacyQApps(builtinDir)

    const materializedKeys = await this.readBundledQAppMaterializationKeys(writableDir)
    const previousKeyCount = materializedKeys.size
    await this.materializeBundledQApps(builtinDir, '', materializedKeys)
    if (materializedKeys.size !== previousKeyCount || previousKeyCount === 0) {
      await this.writeBundledQAppMaterializationKeys(writableDir, materializedKeys)
    }
  }

  private async buildTree(
    baseDir: string,
    isBuiltin: boolean,
    relativeDir: string = ''
  ): Promise<QAppMenuItem[]> {
    const currentDir = relativeDir ? path.join(baseDir, relativeDir) : baseDir
    const dirents = await fs.readdir(currentDir, { withFileTypes: true })

    const fileNames = dirents.filter((d) => d.isFile()).map((d) => d.name)
    const promptNames = new Set(
      fileNames.filter((n) => n.endsWith('.prompt.json')).map((n) => n.replace('.prompt.json', ''))
    )
    const qacfgNames = new Set(
      fileNames.filter((n) => n.endsWith('.qacfg.json')).map((n) => n.replace('.qacfg.json', ''))
    )

    const items: QAppMenuItem[] = []

    for (const name of promptNames) {
      if (!qacfgNames.has(name)) {
        continue
      }

      // key always uses POSIX style separators for web UI compatibility
      const key = relativeDir ? `${relativeDir.split(path.sep).join('/')}/${name}` : name
      let isHidden = false
      let icon = ''
      let category: QAppMenuItem['category']
      const manifest = await this.readManifest(baseDir, key, {
        source: isBuiltin ? 'builtin' : 'local'
      })

      try {
        const cfgPath = path.join(currentDir, `${name}.qacfg.json`)
        const cfg = JSON.parse(stripBom(await fs.readFile(cfgPath, 'utf8')))
        const workflowPath = path.join(currentDir, `${name}.prompt.json`)
        const workflowData = JSON.parse(stripBom(await fs.readFile(workflowPath, 'utf8')))
        const workflow = isWorkflow(workflowData)
          ? normalizeExecutableWorkflow(workflowData)
          : isGuiWorkflow(workflowData)
            ? convertGuiWorkflowToPrompt(workflowData)
            : null
        isHidden = cfg.isHidden === true || cfg.hidden === true
        icon = cfg.icon || ''
        category = inferQAppCategory({
          key,
          name,
          category: manifest.category,
          cfg,
          workflow
        })
      } catch (error) {
        void error
      }

      items.push({
        key,
        name,
        isBuiltin,
        isHidden,
        icon,
        category,
        manifest
      })
    }

    // A category only contains sub-QApps
    for (const dirent of await this.getDirectoryDirents(currentDir, dirents)) {
      const subRelative = relativeDir ? path.join(relativeDir, dirent.name) : dirent.name
      const children = await this.buildTree(baseDir, isBuiltin, subRelative)

      // If it has `.qacfg.json` matching its own dir name, it's a QApp bundle, but for now we only need it to have valid items inside.
      if (children.length > 0) {
        items.push({
          key: subRelative.split(path.sep).join('/'),
          name: dirent.name,
          isBuiltin,
          isDirectory: true,
          children
        })
      }
    }

    return items
  }

  async listQAppKeys(): Promise<QAppMenuItem[]> {
    const sources = await this.getReadableQAppSources()
    const merged = new Map<string, QAppMenuItem>()

    for (const source of sources) {
      const tree = await this.buildTree(source.dir, source.isBuiltin)
      for (const item of tree) {
        const existing = merged.get(item.key)
        merged.set(item.key, existing ? this.mergeQAppMenuItem(existing, item) : item)
      }
    }

    return Array.from(merged.values())
  }

  private mergeQAppMenuItems(
    baseItems: QAppMenuItem[] = [],
    overrideItems: QAppMenuItem[] = []
  ): QAppMenuItem[] {
    const merged = new Map<string, QAppMenuItem>()

    for (const item of baseItems) {
      merged.set(item.key, item)
    }

    for (const item of overrideItems) {
      const existing = merged.get(item.key)
      merged.set(item.key, existing ? this.mergeQAppMenuItem(existing, item) : item)
    }

    return Array.from(merged.values())
  }

  private mergeQAppMenuItem(baseItem: QAppMenuItem, overrideItem: QAppMenuItem): QAppMenuItem {
    if (baseItem.isDirectory && overrideItem.isDirectory) {
      return {
        ...baseItem,
        ...overrideItem,
        children: this.mergeQAppMenuItems(baseItem.children, overrideItem.children)
      }
    }

    return overrideItem
  }

  async getQApp(key: string): Promise<QAppBundleData> {
    const sources = await this.getReadableQAppSources()

    // User directory should override bundled resources when keys collide.
    for (let i = sources.length - 1; i >= 0; i -= 1) {
      const qAppDir = sources[i].dir
      const { workflowPath, qAppPath } = this.getQAppPaths(qAppDir, key)

      if (!(await exists(workflowPath)) || !(await exists(qAppPath))) {
        continue
      }

      const qAppCfg = JSON.parse(stripBom(await fs.readFile(qAppPath, 'utf8')))
      const workflow = JSON.parse(stripBom(await fs.readFile(workflowPath, 'utf8')))
      const manifest = await this.readManifest(qAppDir, key, {
        source: sources[i].isBuiltin ? 'builtin' : 'local'
      })
      if (isWorkflow(workflow)) {
        return { cfg: qAppCfg, workflow: normalizeExecutableWorkflow(workflow), manifest }
      }
      if (isGuiWorkflow(workflow)) {
        const converted = convertGuiWorkflowToPrompt(workflow)
        if (converted) {
          return { cfg: qAppCfg, workflow: converted, manifest }
        }
      }
      throw new Error(`Workflow ${workflowPath} is not a valid workflow`)
    }

    throw new Error(`QApp ${key} not found`)
  }

  async saveQApp(
    key: string,
    cfg: QAppCfg,
    workflow: Workflow,
    manifest?: Partial<QAppManifest>
  ): Promise<void> {
    await this.prepareQAppStorage()
    const qAppDir = await this.getWritableQAppDir()
    const { qAppPath, workflowPath, manifestPath } = this.getQAppPaths(qAppDir, key)
    const targetDir = path.dirname(qAppPath)
    await fs.mkdir(targetDir, { recursive: true })
    const existingManifest = await this.readManifest(qAppDir, key).catch(() => null)

    await this.replaceFilesAtomically([
      { targetPath: qAppPath, contents: JSON.stringify(cfg, null, 2) },
      { targetPath: workflowPath, contents: JSON.stringify(workflow, null, 2) },
      {
        targetPath: manifestPath,
        contents: JSON.stringify(
          this.createDefaultManifest(key, {
            ...(existingManifest || {}),
            ...(manifest || {})
          }),
          null,
          2
        )
      }
    ])
  }

  async deleteQApp(key: string): Promise<void> {
    await this.prepareQAppStorage()
    const deleteFromDir = async (qAppDir: string): Promise<boolean> => {
      const { basePath, qAppPath, workflowPath, manifestPath } = this.getQAppPaths(qAppDir, key)
      const hasDirectory = await exists(basePath)
      const hasBundle = (await exists(qAppPath)) || (await exists(workflowPath))

      if (!hasDirectory && !hasBundle) {
        return false
      }

      if (hasDirectory) {
        const stat = await fs.stat(basePath)
        if (stat.isDirectory()) {
          await fs.rm(basePath, { recursive: true, force: true })
          return true
        }
      }

      if (await exists(qAppPath)) await fs.unlink(qAppPath)
      if (await exists(workflowPath)) await fs.unlink(workflowPath)
      if (await exists(manifestPath)) await fs.unlink(manifestPath)
      return true
    }

    if (await deleteFromDir(await this.getWritableQAppDir())) {
      return
    }
    if (await deleteFromDir(await this.getBuiltinQAppDir())) {
      return
    }

    throw new Error(`QApp ${key} not found`)
  }

  /** Renames a quick app or folder in place and returns its new key. */
  async renameQApp(key: string, name: string): Promise<string> {
    const qAppDir = await this.getWritableQAppDir()
    const { key: safeKey } = resolveQAppStoragePath(qAppDir, key)
    const { key: safeName } = resolveQAppStoragePath(qAppDir, name, 'name')
    if (safeKey.startsWith('~') || safeName.startsWith('~')) {
      throw new Error('Names starting with ~ are reserved for built-in apps')
    }

    await this.prepareQAppStorage()
    const parentKey = path.posix.dirname(safeKey)
    const newKey = parentKey === '.' ? safeName : `${parentKey}/${safeName}`
    const { basePath, qAppPath, workflowPath, manifestPath } = this.getQAppPaths(qAppDir, safeKey)
    const isDirectory = await fs
      .stat(basePath)
      .then((stat) => stat.isDirectory())
      .catch(() => false)
    const hasBundle = (await exists(qAppPath)) && (await exists(workflowPath))

    if (!isDirectory && !hasBundle) {
      throw new Error(`QApp ${key} is read-only`)
    }

    const { basePath: newBasePath } = resolveQAppStoragePath(qAppDir, newKey)
    const newQAppPath = `${newBasePath}.qacfg.json`
    const newPromptPath = `${newBasePath}.prompt.json`
    const newManifestPath = `${newBasePath}.manifest.json`
    // A rename that only changes case finds its own files under the new name where the file
    // system ignores case (Windows, macOS); those are not another app's.
    const isOwnFile = async (sourcePath: string, targetPath: string) =>
      newKey !== safeKey &&
      newKey.toLowerCase() === safeKey.toLowerCase() &&
      (await isSameFile(sourcePath, targetPath))
    const isTaken = async (sourcePath: string, targetPath: string) =>
      (await exists(targetPath)) && !(await isOwnFile(sourcePath, targetPath))
    if (
      (await isTaken(qAppPath, newQAppPath)) ||
      (await isTaken(workflowPath, newPromptPath)) ||
      (await isTaken(manifestPath, newManifestPath))
    ) {
      throw new Error(`QApp ${newKey} already exists`)
    }

    if (isDirectory) {
      await fs.rename(basePath, newBasePath)
      return newKey
    }

    const renames = [
      { sourcePath: qAppPath, targetPath: newQAppPath },
      { sourcePath: workflowPath, targetPath: newPromptPath }
    ]
    if (await exists(manifestPath)) {
      renames.push({ sourcePath: manifestPath, targetPath: newManifestPath })
    }

    const completed: typeof renames = []
    try {
      for (const rename of renames) {
        await this.fileSystem.rename(rename.sourcePath, rename.targetPath)
        completed.push(rename)
      }
    } catch (error) {
      let rollbackError: unknown
      for (const rename of [...completed].reverse()) {
        try {
          await this.fileSystem.rename(rename.targetPath, rename.sourcePath)
        } catch (rollbackFailure) {
          rollbackError ||= rollbackFailure
        }
      }
      if (rollbackError) {
        throw new AggregateError([error, rollbackError], 'QApp rename and rollback failed')
      }
      throw error
    }

    // The manifest names the app too (an export is named after it and imports under it), so it
    // follows the rename. The rename stands if that fails; only the old name stays inside.
    if (renames.some((rename) => rename.targetPath === newManifestPath)) {
      try {
        const raw: unknown = JSON.parse(stripBom(await fs.readFile(newManifestPath, 'utf8')))
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          await this.replaceFilesAtomically([
            {
              targetPath: newManifestPath,
              contents: JSON.stringify({ ...raw, name: safeName }, null, 2)
            }
          ])
        }
      } catch (error) {
        void error
      }
    }
    return newKey
  }
}

/** Whether two paths name the same file, as two spellings differing in case do on Windows. */
async function isSameFile(first: string, second: string): Promise<boolean> {
  try {
    const [firstReal, secondReal] = await Promise.all([fs.realpath(first), fs.realpath(second)])
    return firstReal === secondReal
  } catch {
    return false
  }
}
