/**
 * Quick apps, stored through the resident Rust host. Every public method has the name and the
 * signature of its counterpart in QAppFSCli, and runRustHostService decides per call which of the
 * two runs (`ts`, the old class, is the default). The old class is built at every call, as the
 * services used to do, and it alone knows where the directories are.
 *
 * The host does the disk work in the old code's order: preparing the storage (materializing the
 * bundled apps and migrating legacy ones), reading and writing the files, replacing a bundle
 * atomically under a suffix given here, renaming and deleting. Everything that needs JavaScript
 * stays here: JSON, the manifest normalization, the category inference, the workflow conversion
 * and the validity rules of keys and names.
 */
import fs from 'fs/promises'
import path from 'path'
import type { Config } from '@shared/config/config'
import type { BuildEnv } from '@shared/config/buildEnv'
import type { ConfigUtils } from '@shared/config/configUtils'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import type { Workflow } from '@shared/comfy/types'
import type { QAppMenuItem } from '@shared/api/svcQApp'
import { RustHostMethodError, type RustHostClient } from '../rustHost/types'
import { isGuiWorkflow, convertGuiWorkflowToPrompt } from '@shared/comfy/guiWorkflowToPrompt'
import { normalizeExecutableWorkflow } from '@shared/comfy/funcs'
import { isWorkflow } from '@shared/comfy/typeGuards'
import { inferQAppCategory } from '@shared/qApp/category'
import {
  type QAppManifest,
  buildDefaultQAppManifest,
  normalizeQAppManifest
} from '@shared/qApp/packageBundle'
import { runRustHostService } from '../rustHost/engine'
import { callRustHost } from '../rustHost/errors'
import { stripBom } from '../rustHost/text'
import {
  isRegularFile,
  isThere,
  removeBestEffort,
  settleTransaction,
  sweepStage,
  transactionSuffix
} from '../rustHost/staging'
import { QAppFSCli, resolveQAppStoragePath } from './fs'

/** What the store needs from the old class, which keeps it private. */
type LegacyInternals = {
  configUtils: ConfigUtils
  buildEnv: BuildEnv
}

const internals = (cli: QAppFSCli): LegacyInternals => cli as unknown as LegacyInternals

type Storage = { builtinDir: string; writableDir: string }
type ManifestOverrides = Partial<QAppManifest> | null | undefined
/** What `getQApp` returns; the old class keeps the type to itself. */
type QAppBundleData = { cfg: QAppCfg; workflow: Workflow; manifest: QAppManifest }

type AppPart = {
  kind: 'app'
  key: string
  name: string
  cfg: string | null
  workflow: string | null
  manifest: string | null
}
type ListPart = AppPart | { kind: 'enter'; key: string; name: string } | { kind: 'leave' }
type GetDone = { workflowPath: string; cfg: string; workflow: string; manifest: string | null }
type ManifestDone = { manifest: string | null }
type RenameDone = { directory: boolean; manifest: string | null }

function storageOf(cli: QAppFSCli): Storage {
  const { configUtils } = internals(cli)
  return { builtinDir: configUtils.getBuiltinQAppDir(), writableDir: configUtils.getQAppDir() }
}

function appVersionOf(cli: QAppFSCli): string {
  return internals(cli).buildEnv.env.packageVersion || '0.0.0'
}

/** `readManifest` of the old class, from the text the host read: null is a missing or unreadable file. */
function manifestFromText(
  text: string | null,
  name: string,
  appVersion: string,
  overrides: ManifestOverrides
): QAppManifest {
  if (text !== null) {
    try {
      const raw = JSON.parse(stripBom(text))
      return normalizeQAppManifest(raw, { name, appVersion, source: 'local' })
    } catch {
      // A manifest that cannot be read is the default one, as before.
    }
  }
  return buildDefaultQAppManifest(name, appVersion, overrides)
}

/** The menu item of one bundle, with everything the old `buildTree` computes from its files. */
function appItem(part: AppPart, appVersion: string): QAppMenuItem {
  const { key, name } = part
  let isHidden = false
  let icon = ''
  let category: QAppMenuItem['category']
  const manifest = manifestFromText(part.manifest, path.basename(key), appVersion, {
    source: 'local'
  })
  try {
    // A file the host could not read is the read error the old code caught here.
    if (part.cfg === null || part.workflow === null) throw new Error('Quick app files unreadable')
    const cfg = JSON.parse(stripBom(part.cfg))
    const workflowData = JSON.parse(stripBom(part.workflow))
    const workflow = isWorkflow(workflowData)
      ? normalizeExecutableWorkflow(workflowData)
      : isGuiWorkflow(workflowData)
        ? convertGuiWorkflowToPrompt(workflowData)
        : null
    isHidden = cfg.isHidden === true || cfg.hidden === true
    icon = cfg.icon || ''
    category = inferQAppCategory({ key, name, category: manifest.category, cfg, workflow })
  } catch (error) {
    void error
  }
  return { key, name, isBuiltin: false, isHidden, icon, category, manifest }
}

/** `buildTree` over the parts the host sends: bundles of a folder, then its subfolders. */
function menuFromParts(parts: ListPart[], appVersion: string): QAppMenuItem[] {
  const root: QAppMenuItem[] = []
  // The lists being filled, one per open folder; the last entry of each is the folder's own item.
  const open: QAppMenuItem[][] = [root]
  for (const part of parts) {
    const current = open[open.length - 1]
    if (part.kind === 'app') {
      current.push(appItem(part, appVersion))
    } else if (part.kind === 'enter') {
      const folder: QAppMenuItem = {
        key: part.key,
        name: part.name,
        isBuiltin: false,
        isDirectory: true,
        children: []
      }
      current.push(folder)
      open.push(folder.children!)
    } else {
      open.pop()
      const parent = open[open.length - 1]
      // A folder without valid items inside is not a category.
      if (parent[parent.length - 1].children!.length === 0) parent.pop()
    }
  }
  // `listQAppKeys` merges the top-level items by key, so a folder named like a flat bundle takes
  // the bundle's place (two folders of one key would have their children merged).
  const merged = new Map<string, QAppMenuItem>()
  for (const item of root) {
    const existing = merged.get(item.key)
    merged.set(
      item.key,
      existing && existing.isDirectory && item.isDirectory
        ? {
            ...existing,
            ...item,
            children: mergeChildren(existing.children ?? [], item.children ?? [])
          }
        : item
    )
  }
  return [...merged.values()]
}

function mergeChildren(base: QAppMenuItem[], override: QAppMenuItem[]): QAppMenuItem[] {
  const merged = new Map<string, QAppMenuItem>()
  for (const item of base) merged.set(item.key, item)
  for (const item of override) {
    const existing = merged.get(item.key)
    merged.set(
      item.key,
      existing && existing.isDirectory && item.isDirectory
        ? {
            ...existing,
            ...item,
            children: mergeChildren(existing.children ?? [], item.children ?? [])
          }
        : item
    )
  }
  return [...merged.values()]
}

type BundlePaths = {
  basePath: string
  qAppPath: string
  workflowPath: string
  manifestPath: string
}

/**
 * Which of a bundle's paths are there, to tell what a lost request had already done. `directory` is
 * the folder of the same name as the old class sees it: a folder is the app, whatever files lie
 * beside it under the same name.
 */
type BundlePresence = { directory: boolean } & Record<keyof BundlePaths, boolean>

async function presenceOf(bundle: BundlePaths): Promise<BundlePresence> {
  // Strict: an error other than "not there" stops the caller, which would otherwise take the app
  // for deleted or a backup for gone.
  const [directory, basePath, qAppPath, workflowPath, manifestPath] = await Promise.all([
    fs.stat(bundle.basePath).then(
      (stat) => stat.isDirectory(),
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
        throw error
      }
    ),
    isThere(bundle.basePath),
    isThere(bundle.qAppPath),
    isThere(bundle.workflowPath),
    isThere(bundle.manifestPath)
  ])
  return { directory, basePath, qAppPath, workflowPath, manifestPath }
}

/** The three files (and the folder of the same name) a key names under a directory. */
function bundlePaths(baseDir: string, key: string): BundlePaths {
  const { basePath } = resolveQAppStoragePath(baseDir, key)
  return {
    basePath,
    qAppPath: `${basePath}.qacfg.json`,
    workflowPath: `${basePath}.prompt.json`,
    manifestPath: `${basePath}.manifest.json`
  }
}

/** `replaceFilesAtomically` of the old class: the way it has always written a file in one go. */
function writeLikeBefore(legacy: QAppFSCli, targetPath: string, contents: string): Promise<void> {
  return (
    legacy as unknown as {
      replaceFilesAtomically(files: { targetPath: string; contents: string }[]): Promise<void>
    }
  ).replaceFilesAtomically([{ targetPath, contents }])
}

/** The text of a manifest that names `safeName`, or null for one the old code leaves alone. */
function manifestNaming(manifestText: string, safeName: string): string | null {
  try {
    const raw: unknown = JSON.parse(stripBom(manifestText))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    return JSON.stringify({ ...raw, name: safeName }, null, 2)
  } catch {
    return null
  }
}

/** What a rename decided before its request left, to finish it without the host. */
type RenamePlan = {
  storage: Storage
  safeName: string
  newKey: string
  stage: string
  /** Set once the manifest write was asked for. */
  suffix?: string
  before: { from: BundlePresence; to: BundlePresence }
}

export class QAppStore {
  constructor(
    private config?: Config,
    private buildEnv?: BuildEnv
  ) {}

  /** The old class as the services build it: config and build environment are read now. */
  private legacy(): QAppFSCli {
    return new QAppFSCli(this.config, this.buildEnv)
  }

  async listQAppKeys(): Promise<QAppMenuItem[]> {
    let stage: string | undefined
    return runRustHostService({
      service: 'qapp',
      method: 'listQAppKeys',
      readOnly: true,
      legacy: async () => this.legacy().listQAppKeys(),
      rust: async (client) => {
        const cli = this.legacy()
        const appVersion = appVersionOf(cli)
        const parts: ListPart[] = []
        stage = transactionSuffix()
        await callRustHost(client, 'qapp.list', { storage: storageOf(cli), stage }, (part) => {
          parts.push(part as ListPart)
        })
        return menuFromParts(parts, appVersion)
      },
      afterLoss: () => this.recover(stage, async () => this.legacy().listQAppKeys())
    })
  }

  async getQApp(key: string): Promise<QAppBundleData> {
    let stage: string | undefined
    return runRustHostService({
      service: 'qapp',
      method: 'getQApp',
      readOnly: true,
      legacy: async () => this.legacy().getQApp(key),
      rust: async (client) => {
        const cli = this.legacy()
        stage = transactionSuffix()
        const done = (await callRustHost(client, 'qapp.get', {
          storage: storageOf(cli),
          key,
          stage
        })) as GetDone
        const manifest = manifestFromText(done.manifest, path.basename(key), appVersionOf(cli), {
          source: 'local'
        })
        const qAppCfg = JSON.parse(stripBom(done.cfg))
        const workflow = JSON.parse(stripBom(done.workflow))
        if (isWorkflow(workflow)) {
          return { cfg: qAppCfg, workflow: normalizeExecutableWorkflow(workflow), manifest }
        }
        if (isGuiWorkflow(workflow)) {
          const converted = convertGuiWorkflowToPrompt(workflow)
          if (converted) return { cfg: qAppCfg, workflow: converted, manifest }
        }
        throw new Error(`Workflow ${done.workflowPath} is not a valid workflow`)
      },
      afterLoss: () => this.recover(stage, async () => this.legacy().getQApp(key))
    })
  }

  async saveQApp(
    key: string,
    cfg: QAppCfg,
    workflow: Workflow,
    manifest?: Partial<QAppManifest>
  ): Promise<void> {
    // Known as the request goes; a loss before the write leaves them undefined.
    let computed: Partial<QAppManifest> | undefined
    let stage: string | undefined
    let suffix: string | undefined
    await runRustHostService({
      service: 'qapp',
      method: 'saveQApp',
      readOnly: false,
      legacy: async () => {
        await this.legacy().saveQApp(key, cfg, workflow, manifest)
      },
      rust: async (client) => {
        const cli = this.legacy()
        const storage = storageOf(cli)
        const appVersion = appVersionOf(cli)
        const name = path.basename(key)
        stage = transactionSuffix()
        const existing = (await callRustHost(client, 'qapp.readManifest', {
          storage,
          key,
          stage
        })) as ManifestDone
        const existingManifest = manifestFromText(existing.manifest, name, appVersion, undefined)
        computed = buildDefaultQAppManifest(name, appVersion, {
          ...(existingManifest || {}),
          ...(manifest || {})
        })
        suffix = transactionSuffix()
        await callRustHost(client, 'qapp.write', {
          storage,
          key,
          files: {
            cfg: JSON.stringify(cfg, null, 2),
            workflow: JSON.stringify(workflow, null, 2),
            manifest: JSON.stringify(computed, null, 2)
          },
          suffix
        })
      },
      // What the host was replacing is settled first, then the old class saves with the manifest
      // that was computed: should that fail too, an app that had files shows every file as it was,
      // or keeps them in a backup that stays because it could not be put back. An app without
      // files before may keep a file of the new one (see `settleTransaction`).
      afterLoss: async () => {
        const legacy = this.legacy()
        const { writableDir } = storageOf(legacy)
        try {
          let stuck: string[] = []
          if (suffix) {
            let targets: string[]
            try {
              const { qAppPath, workflowPath, manifestPath } = bundlePaths(writableDir, key)
              targets = [qAppPath, workflowPath, manifestPath]
            } catch {
              // A key the old class refuses: it was never written, and it refuses the same way.
              targets = []
            }
            // What the settling finds wrong is not hidden: the files are not known to be whole.
            stuck = await settleTransaction(targets, suffix)
          }
          await legacy.saveQApp(key, cfg, workflow, computed ?? manifest)
          await removeBestEffort(stuck)
        } finally {
          if (stage) await this.sweep(writableDir, stage)
        }
      }
    })
  }

  async deleteQApp(key: string): Promise<void> {
    // Whether the writable directory holds this app before the request leaves: a loss is only
    // "the host deleted it" when there was something to delete.
    let before: BundlePresence | undefined
    let stage: string | undefined
    await runRustHostService({
      service: 'qapp',
      method: 'deleteQApp',
      readOnly: false,
      legacy: async () => {
        await this.legacy().deleteQApp(key)
      },
      rust: async (client) => {
        const cli = this.legacy()
        const storage = storageOf(cli)
        try {
          before = await presenceOf(bundlePaths(storage.writableDir, key))
        } catch {
          // A key the old class refuses: it prepares the storage and throws; nothing is sent.
        }
        // Nothing of the app in the writable directory: the old class goes on to the bundled
        // copy, which must not be removed once by the host and again by the old class.
        if (!before || (!before.directory && !before.qAppPath && !before.workflowPath)) {
          return cli.deleteQApp(key)
        }
        stage = transactionSuffix()
        await callRustHost(client, 'qapp.delete', { storage, key, stage })
      },
      // The old class deletes the bundled copy when the writable one is gone, so it is not simply
      // rerun. A folder of the name was the app: gone, it is done, and the files of the same name
      // beside it are another app. A flat bundle is done when its cfg and workflow are gone; a
      // manifest left is removed. Anything else is the old class's work.
      afterLoss: async () => {
        const legacy = this.legacy()
        const { writableDir } = storageOf(legacy)
        try {
          if (!before) return legacy.deleteQApp(key)
          const bundle = bundlePaths(writableDir, key)
          const now = await presenceOf(bundle)
          if (before.directory) {
            if (now.basePath) await legacy.deleteQApp(key)
            return
          }
          if (!now.qAppPath && !now.workflowPath) {
            if (now.manifestPath) await fs.unlink(bundle.manifestPath)
            return
          }
          await legacy.deleteQApp(key)
        } finally {
          if (stage) await this.sweep(writableDir, stage)
        }
      }
    })
  }

  async renameQApp(key: string, name: string): Promise<string> {
    // Known before the request leaves, so the work can be finished without the host.
    let plan: RenamePlan | undefined
    return runRustHostService({
      service: 'qapp',
      method: 'renameQApp',
      readOnly: false,
      legacy: async () => this.legacy().renameQApp(key, name),
      rust: async (client) => {
        const cli = this.legacy()
        const storage = storageOf(cli)
        let safeKey: string
        let safeName: string
        try {
          ;({ key: safeKey } = resolveQAppStoragePath(storage.writableDir, key))
          ;({ key: safeName } = resolveQAppStoragePath(storage.writableDir, name, 'name'))
        } catch (error) {
          // A key or name the old class refuses: it makes the same folders and throws the same error.
          return cli.renameQApp(key, name)
        }
        if (safeKey.startsWith('~') || safeName.startsWith('~')) return cli.renameQApp(key, name)
        const parentKey = path.posix.dirname(safeKey)
        const newKey = parentKey === '.' ? safeName : `${parentKey}/${safeName}`
        const caseOnly = newKey !== safeKey && newKey.toLowerCase() === safeKey.toLowerCase()
        const stage = transactionSuffix()
        plan = {
          storage,
          safeName,
          newKey,
          stage,
          before: {
            from: await presenceOf(bundlePaths(storage.writableDir, key)),
            to: await presenceOf(bundlePaths(storage.writableDir, newKey))
          }
        }
        const done = (await callRustHost(client, 'qapp.rename', {
          storage,
          key,
          newKey,
          caseOnly,
          stage
        })) as RenameDone
        if (done.directory) return newKey
        if (done.manifest !== null) {
          // The manifest names the app, so it follows; the host has its text already.
          const text = manifestNaming(done.manifest, safeName)
          if (text !== null) {
            const suffix = transactionSuffix()
            plan.suffix = suffix
            try {
              await callRustHost(client, 'qapp.writeManifest', {
                storage,
                key: newKey,
                text,
                suffix
              })
            } catch (error) {
              // An io, message or thrown answer: the rename stands and the old name stays inside,
              // as the old code leaves it. Anything else (lost, or not sent) goes to the recovery,
              // which finishes the rename the old way and writes the manifest itself.
              const answered =
                error instanceof RustHostMethodError &&
                ['io', 'message', 'thrown'].includes(error.detail.kind)
              if (!answered) throw error
            }
          }
        }
        return newKey
      },
      // When any file that was there is gone and its new name is there, the host had started the
      // rename: the rest is renamed after it and the rename stands, or everything goes back under
      // the old name. When nothing of the kind happened, the old class renames as before.
      afterLoss: async () => {
        const { writableDir } = storageOf(this.legacy())
        try {
          return await this.finishRenameAfterLoss(key, name, plan)
        } finally {
          if (plan) await this.sweep(writableDir, plan.stage)
        }
      }
    })
  }

  /** The recovery of a rename whose process was lost; see the call site for the rule. */
  private async finishRenameAfterLoss(
    key: string,
    name: string,
    plan: RenamePlan | undefined
  ): Promise<string> {
    const legacy = this.legacy()
    if (!plan) return legacy.renameQApp(key, name)
    const { storage, safeName, newKey, before, suffix } = plan
    const from = bundlePaths(storage.writableDir, key)
    const to = bundlePaths(storage.writableDir, newKey)
    const now = { from: await presenceOf(from), to: await presenceOf(to) }
    const moved = (kind: keyof BundlePresence): boolean =>
      before.from[kind] && !now.from[kind] && now.to[kind]
    if (moved('basePath')) return newKey
    const files = [
      ['qAppPath', from.qAppPath, to.qAppPath],
      ['workflowPath', from.workflowPath, to.workflowPath],
      ['manifestPath', from.manifestPath, to.manifestPath]
    ] as const
    if (!files.some(([kind]) => moved(kind))) return legacy.renameQApp(key, name)
    try {
      for (const [, source, target] of files) {
        if ((await isThere(source)) && !(await isThere(target))) await fs.rename(source, target)
      }
    } catch (error) {
      // Half under one name and half under the other is no app at all: everything that was under
      // the old name, was not under the new one before, and is under the new one now goes back.
      // What lies under the old name meanwhile is not written over.
      let rollbackError: unknown
      for (const [kind, source, target] of [...files].reverse()) {
        if (!before.from[kind] || before.to[kind] || !(await isThere(target))) continue
        try {
          if (await isThere(source)) throw new Error(`${source} is taken meanwhile`)
          await fs.rename(target, source)
        } catch (failure) {
          rollbackError ??= failure
        }
      }
      if (rollbackError !== undefined) {
        throw new AggregateError([error, rollbackError], 'QApp rename and rollback failed')
      }
      throw error
    }
    // A manifest write that was under way is settled, then done the old way: the host is not
    // asked again, as a second loss would otherwise reach the caller. Best effort, as before.
    if (suffix) await settleTransaction([to.manifestPath], suffix)
    if (before.from.manifestPath && (await isThere(to.manifestPath))) {
      try {
        const text = manifestNaming(await fs.readFile(to.manifestPath, 'utf8'), safeName)
        if (text !== null) await writeLikeBefore(legacy, to.manifestPath, text)
      } catch (error) {
        void error
      }
    }
    return newKey
  }

  /** The old class redoes a read that was lost, then what the request staged is removed. */
  private async recover<T>(stage: string | undefined, redo: () => Promise<T>): Promise<T> {
    const { writableDir } = storageOf(this.legacy())
    try {
      return await redo()
    } finally {
      if (stage) await this.sweep(writableDir, stage)
    }
  }

  /**
   * What a request staged: below the writable folder, and the one level above it, where the host
   * writes the bundled-apps index through a `.tmp` of the same stage.
   */
  private sweep(writableDir: string, stage: string): Promise<void> {
    return Promise.all([
      sweepStage([writableDir], stage, true),
      sweepStage([path.dirname(writableDir)], stage, false)
    ]).then(() => undefined)
  }
}
