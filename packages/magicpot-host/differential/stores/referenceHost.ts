/**
 * The Rust host's methods done by the old TypeScript classes, behind the same call shape the
 * stores use (`client.call(method, params, onPart)`). It is the reference the stores are developed
 * against before the real program exists, and the stand-in the differential fuzzer must agree with
 * byte for byte: every step is the old code's, reached through the old classes (private members
 * included) so the reference never becomes a third implementation of the disk work. Two things
 * the old code does not do are the protocol's: a file the host copies "if missing" is copied
 * under the request's stage and renamed into place, so a killed copy leaves no half file, and the
 * migration of the whole skills folder is refused (`unsupported`) for the application to do.
 */
import fs from 'fs/promises'
import path from 'path'
import type { Config, CustomSkill } from '@shared/config/config'
import type { BuildEnv } from '@shared/config/buildEnv'
import type { Dirent } from 'fs'
import { CustomSkillFSCli } from '../../../app/src/main/customSkill/fs'
import { TargetSchemeFSCli } from '../../../app/src/main/targetScheme/fs'
import { QAppFSCli, resolveQAppStoragePath } from '../../../app/src/main/qApp/fs'
import { exists } from '../../../app/src/main/utils/fileUtils'
import {
  RustHostMethodError,
  type RustHostClient,
  type RustHostErrorDetail
} from '../../../app/src/main/rustHost/types'

const TARGET_SCHEME_FILE_SUFFIX = '.target.json'
const TARGET_HISTORY_FILE_SUFFIX = '.target-history.json'
const LEGACY_TARGET_SCHEME_FILE_SUFFIXES = ['.automation.json', '.check.json']
const SUPPORTED_TARGET_SCHEME_FILE_SUFFIXES = [
  TARGET_SCHEME_FILE_SUFFIX,
  ...LEGACY_TARGET_SCHEME_FILE_SUFFIXES
]
const SKILL_SUFFIX = '.skill.json'
const CATEGORIES_FILE = '_categories.json'

type Params = Readonly<Record<string, unknown>>

/** The methods that copy a file "if missing", and so carry the request's stage. */
const STAGED = new Set([
  'targetScheme.list',
  'targetScheme.save',
  'targetScheme.delete',
  'qapp.list',
  'qapp.get',
  'qapp.readManifest',
  'qapp.delete',
  'qapp.rename'
])

const badRequest = (message: string): RustHostMethodError =>
  new RustHostMethodError({ kind: 'bad-request', message })
const message = (text: string): RustHostMethodError =>
  new RustHostMethodError({ kind: 'message', message: text })
const unsupported = (text: string): RustHostMethodError =>
  new RustHostMethodError({ kind: 'unsupported', message: text })

/** A transaction suffix or a copy stage, as the application makes them: `.magicpot-<pid>-<ms>-<n>`. */
function stageOf(value: unknown, name: string): string {
  const stage = text(value, name)
  if (!/^\.magicpot-\d+-\d+-\d+$/.test(stage)) throw badRequest(`${name} is not a stage`)
  return stage
}

/** The stage of the request being served, for the copies the old code makes without one. */
let currentStage = ''

/**
 * `copyFile` of the old code under the request's stage: the copy is written next to its target
 * under `<target><stage>.tmp` and renamed into place; a copy that fails leaves nothing behind and
 * is reported with the target as its destination, as the old code's error names it.
 */
async function stagedCopy(sourcePath: string, targetPath: string): Promise<void> {
  const stagingPath = `${targetPath}${currentStage}.tmp`
  try {
    await fs.copyFile(sourcePath, stagingPath)
    await fs.rename(stagingPath, targetPath)
  } catch (error) {
    await fs.rm(stagingPath, { force: true }).catch(() => undefined)
    const err = error as NodeJS.ErrnoException & { dest?: string }
    if (typeof err.message === 'string') {
      err.message = err.message.split(stagingPath).join(targetPath)
    }
    if (err.dest === stagingPath) err.dest = targetPath
    throw error
  }
}

/** The detail of a failed system call, as the host reports it; anything else is the caller's bug. */
function ioDetail(error: unknown): RustHostErrorDetail {
  const err = error as NodeJS.ErrnoException & { dest?: string }
  if (typeof err.code !== 'string' || typeof err.syscall !== 'string') throw error
  const detail: Record<string, unknown> = {
    kind: 'io',
    code: err.code,
    syscall: err.syscall,
    path: err.path ?? ''
  }
  if (err.dest !== undefined) detail.dest = err.dest
  return detail as RustHostErrorDetail
}

function absolutePath(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.isAbsolute(value)) {
    throw badRequest(`${name} must be an absolute path without NUL`)
  }
  return value
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string') throw badRequest(`${name} must be a string`)
  return value
}

function stringOrNull(value: unknown, name: string): string | null {
  if (value === null || value === undefined) return null
  return text(value, name)
}

async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8')
  } catch {
    return null
  }
}

type TargetSchemeInternals = {
  configUtils: { getTargetSchemeDir(): string; getTargetHistoryDir(): string }
  getLegacySchemeDirs(): string[]
  isSupportedTargetSchemeFileName(name: string): boolean
  shouldRemoveLegacySourceAfterImport(dir: string): boolean
  getTargetPathsForLegacyFileName(dir: string, name: string): string[]
  getTargetSchemeFilePaths(dir: string, schemeId: string): string[]
}

type CustomSkillInternals = {
  configUtils: { getCustomSkillDir(): string }
  getLegacySkillDirs(): string[]
  getSkillFilePath(dir: string, skill: CustomSkill): string
}

type QAppInternals = {
  configUtils: { getBuiltinQAppDir(): string; getQAppDir(): string }
  buildEnv: BuildEnv
  getWritableQAppDir(): Promise<string>
  getBuiltinQAppDir(): Promise<string>
  getQAppPaths(
    baseDir: string,
    key: string
  ): {
    basePath: string
    qAppPath: string
    workflowPath: string
    manifestPath: string
  }
  prepareQAppStorage(): Promise<void>
  getDirectoryDirents(currentDir: string, dirents: Dirent[]): Promise<Dirent[]>
  replaceFilesAtomically(entries: Array<{ targetPath: string; contents: string }>): Promise<void>
}

const normalizePathKey = (targetPath: string): string => {
  const normalized = path.normalize(targetPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** `replaceFilesAtomically` of the old class with the suffix the caller gives instead of its own. */
async function replaceFilesAtomically(
  fileSystem: Pick<typeof fs, 'writeFile' | 'rename' | 'unlink'>,
  entries: Array<{ targetPath: string; contents: string }>,
  suffix: string
): Promise<void> {
  const files = entries.map(({ targetPath, contents }) => ({
    targetPath,
    contents,
    stagedPath: `${targetPath}${suffix}.tmp`,
    backupPath: `${targetPath}${suffix}.bak`,
    backedUp: false,
    committed: false
  }))
  const removeFilesBestEffort = async (paths: string[]): Promise<void> => {
    await Promise.all(
      paths.map(async (filePath) => {
        try {
          await fileSystem.unlink(filePath)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT') {
            console.warn(`[QAppFSCli] Failed to clean up temporary file ${filePath}:`, error)
          }
        }
      })
    )
  }
  const rollbackAtomicFiles = async (): Promise<void> => {
    let rollbackError: unknown
    for (const file of [...files].reverse()) {
      try {
        if (file.committed) await fileSystem.unlink(file.targetPath)
        if (file.backedUp) {
          await fileSystem.rename(file.backupPath, file.targetPath)
          file.backedUp = false
        }
      } catch (error) {
        rollbackError ||= error
      }
    }
    if (rollbackError) throw rollbackError
  }

  try {
    for (const file of files) {
      await fileSystem.writeFile(file.stagedPath, file.contents, { flag: 'wx' })
    }
    for (const file of files) {
      try {
        await fileSystem.rename(file.targetPath, file.backupPath)
        file.backedUp = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    for (const file of files) {
      await fileSystem.rename(file.stagedPath, file.targetPath)
      file.committed = true
    }
  } catch (error) {
    try {
      await rollbackAtomicFiles()
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'QApp transaction and rollback failed')
    } finally {
      await removeFilesBestEffort(files.flatMap((file) => [file.stagedPath, file.backupPath]))
    }
    throw error
  }
  await removeFilesBestEffort(files.map((file) => file.backupPath))
}

/** The methods the reference answers, as its hello says. */
export const METHODS = [
  'customSkill.batchSave',
  'customSkill.deleteFile',
  'customSkill.list',
  'customSkill.save',
  'qapp.delete',
  'qapp.get',
  'qapp.list',
  'qapp.readManifest',
  'qapp.rename',
  'qapp.write',
  'qapp.writeManifest',
  'targetHistory.delete',
  'targetHistory.list',
  'targetHistory.save',
  'targetScheme.delete',
  'targetScheme.list',
  'targetScheme.save'
]

export class ReferenceHost {
  private readonly scheme: TargetSchemeFSCli
  private readonly skill: CustomSkillFSCli
  private readonly qapp: QAppFSCli

  constructor(
    config: Config,
    private readonly buildEnv: BuildEnv
  ) {
    this.scheme = new TargetSchemeFSCli(config, buildEnv)
    this.skill = new CustomSkillFSCli(config, buildEnv)
    this.qapp = new QAppFSCli(config, buildEnv)
    // The two copies the old code makes without a stage go through the request's instead; every
    // other step stays the old classes' own.
    const scheme = this.scheme as unknown as { mergeLegacySchemeDirs(dir: string): Promise<void> }
    scheme.mergeLegacySchemeDirs = (dir) => this.mergeLegacySchemeDirs(dir)
    const qapp = this.qapp as unknown as {
      copyQAppBundleToWritableDir(baseDir: string, key: string): Promise<boolean>
    }
    qapp.copyQAppBundleToWritableDir = (baseDir, key) => this.copyWithStage(baseDir, key)
  }

  /** `mergeLegacySchemeDirs` of the old class, each copy under the request's stage. */
  private async mergeLegacySchemeDirs(dir: string): Promise<void> {
    const inner = this.schemeInternals()
    for (const legacyDir of inner.getLegacySchemeDirs()) {
      if (normalizePathKey(legacyDir) === normalizePathKey(dir)) continue
      if (!(await exists(legacyDir))) continue
      const dirents = await fs.readdir(legacyDir, { withFileTypes: true })
      for (const dirent of dirents) {
        if (!dirent.isFile() || !inner.isSupportedTargetSchemeFileName(dirent.name)) continue
        const sourcePath = path.join(legacyDir, dirent.name)
        const shouldRemoveSource = inner.shouldRemoveLegacySourceAfterImport(legacyDir)
        const targetPaths = inner.getTargetPathsForLegacyFileName(dir, dirent.name)
        const targetExists = await Promise.all(targetPaths.map((target) => exists(target)))
        if (targetExists.some(Boolean)) {
          if (shouldRemoveSource) await fs.unlink(sourcePath)
          continue
        }
        await stagedCopy(sourcePath, path.join(dir, dirent.name))
        if (shouldRemoveSource) await fs.unlink(sourcePath)
      }
    }
  }

  /** `copyQAppBundleToWritableDir` of the old class, each copy under the request's stage. */
  private async copyWithStage(baseDir: string, key: string): Promise<boolean> {
    const inner = this.qappInternals()
    const writableDir = await inner.getWritableQAppDir()
    const sourcePaths = inner.getQAppPaths(baseDir, key)
    const targetPaths = inner.getQAppPaths(writableDir, key)
    await fs.mkdir(path.dirname(targetPaths.qAppPath), { recursive: true })
    const copyIfMissing = async (sourcePath: string, targetPath: string): Promise<void> => {
      if ((await exists(sourcePath)) && !(await exists(targetPath))) {
        await stagedCopy(sourcePath, targetPath)
      }
    }
    await copyIfMissing(sourcePaths.qAppPath, targetPaths.qAppPath)
    await copyIfMissing(sourcePaths.workflowPath, targetPaths.workflowPath)
    await copyIfMissing(sourcePaths.manifestPath, targetPaths.manifestPath)
    return (await exists(targetPaths.qAppPath)) && (await exists(targetPaths.workflowPath))
  }

  /** What was answered, in order, so a test can tell a real host answer from a fallback. */
  readonly answers: Array<{ method: string; outcome: string; note?: string }> = []

  /** The client shape the stores use, so the same code runs against this host and the program. */
  client(): RustHostClient {
    return {
      call: async (method, params, onPart) => {
        try {
          const value = await this.call(method, params, onPart)
          this.answers.push({ method, outcome: 'done' })
          return value
        } catch (error) {
          if (error instanceof RustHostMethodError) {
            const detail = error.detail as { kind: string; message?: string }
            this.answers.push({
              method,
              outcome: `error:${detail.kind}`,
              note: 'message' in detail ? String(detail.message) : undefined
            })
          }
          throw error
        }
      }
    }
  }

  /**
   * One request. A failed system call leaves the method as the `io` detail the host would send;
   * anything else that escapes is a bug of this reference and is left to crash the program.
   */
  async call(method: string, params: Params, onPart?: (value: unknown) => void): Promise<unknown> {
    try {
      return await this.dispatch(method, params, onPart)
    } catch (error) {
      if (error instanceof RustHostMethodError) throw error
      throw new RustHostMethodError(ioDetail(error))
    }
  }

  private async dispatch(
    method: string,
    params: Params,
    onPart?: (value: unknown) => void
  ): Promise<unknown> {
    const [service, name] = method.split('.')
    currentStage = STAGED.has(`${service}.${name}`) ? stageOf(params.stage, 'stage') : ''
    switch (`${service}.${name}`) {
      case 'targetScheme.list':
        return this.targetSchemeList(params, onPart!)
      case 'targetScheme.save':
        return this.targetSchemeSave(params)
      case 'targetScheme.delete':
        return this.targetSchemeDelete(params)
      case 'targetHistory.list':
        return this.targetHistoryList(params, onPart!)
      case 'targetHistory.save':
        return this.targetHistorySave(params)
      case 'targetHistory.delete':
        return this.targetHistoryDelete(params)
      case 'customSkill.list':
        return this.customSkillList(params, onPart!)
      case 'customSkill.save':
        return this.customSkillSave(params)
      case 'customSkill.deleteFile':
        return this.customSkillDeleteFile(params)
      case 'customSkill.batchSave':
        return this.customSkillBatchSave(params)
      case 'qapp.list':
        return this.qappList(params, onPart!)
      case 'qapp.get':
        return this.qappGet(params)
      case 'qapp.readManifest':
        return this.qappReadManifest(params)
      case 'qapp.write':
        return this.qappWrite(params)
      case 'qapp.writeManifest':
        return this.qappWriteManifest(params)
      case 'qapp.delete':
        return this.qappDelete(params)
      case 'qapp.rename':
        return this.qappRename(params)
      default:
        throw badRequest(`Unknown method ${method}`)
    }
  }

  // ---- targetScheme ----

  private schemeInternals(): TargetSchemeInternals {
    return this.scheme as unknown as TargetSchemeInternals
  }

  /** Checks that the caller computed the directories the old class computes, then returns them. */
  private checkSchemeDirs(params: Params): { dir: string; legacyDirs: string[] } {
    const inner = this.schemeInternals()
    const dir = absolutePath(params.dir, 'dir')
    if (dir !== inner.configUtils.getTargetSchemeDir()) {
      throw badRequest('dir is not the target scheme directory')
    }
    const dirKey = normalizePathKey(dir)
    const expected = inner
      .getLegacySchemeDirs()
      .filter((legacyDir) => normalizePathKey(legacyDir) !== dirKey)
    const given = params.legacyDirs
    if (!Array.isArray(given)) throw badRequest('legacyDirs must be an array')
    const paths = given.map((entry) => {
      if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') {
        throw badRequest('legacyDirs entries must be {path, removeSource}')
      }
      const p = absolutePath(entry.path, 'legacyDirs.path')
      if (typeof entry.removeSource !== 'boolean') {
        throw badRequest('legacyDirs entries must be {path, removeSource}')
      }
      const expectedRemove = inner.shouldRemoveLegacySourceAfterImport(p)
      if (entry.removeSource !== expectedRemove) {
        throw badRequest(`removeSource of ${p} must be ${expectedRemove}`)
      }
      return p
    })
    if (paths.length !== expected.length || paths.some((p, i) => p !== expected[i])) {
      throw badRequest('legacyDirs differ from the ones the old class merges')
    }
    return { dir, legacyDirs: paths }
  }

  private async targetSchemeList(params: Params, onPart: (value: unknown) => void) {
    const { dir } = this.checkSchemeDirs(params)
    await this.scheme.getTargetSchemeDir()
    const dirents = await fs.readdir(dir, { withFileTypes: true })
    for (const dirent of dirents) {
      if (
        !dirent.isFile() ||
        !SUPPORTED_TARGET_SCHEME_FILE_SUFFIXES.some((suffix) => dirent.name.endsWith(suffix))
      ) {
        continue
      }
      try {
        onPart({ name: dirent.name, text: await fs.readFile(path.join(dir, dirent.name), 'utf8') })
      } catch (error) {
        onPart({ name: dirent.name, error: ioDetail(error) })
      }
    }
    return {}
  }

  private async targetSchemeSave(params: Params) {
    const { dir } = this.checkSchemeDirs(params)
    const id = text(params.id, 'id')
    const content = text(params.text, 'text')
    await this.scheme.getTargetSchemeDir()
    const [preferredFilePath, legacyFilePath] = this.schemeInternals().getTargetSchemeFilePaths(
      dir,
      id
    )
    await fs.writeFile(preferredFilePath, content, 'utf8')
    if (await exists(legacyFilePath)) {
      await fs.unlink(legacyFilePath)
    }
    return {}
  }

  private async targetSchemeDelete(params: Params) {
    const { dir } = this.checkSchemeDirs(params)
    const id = text(params.id, 'id')
    await this.scheme.getTargetSchemeDir()
    for (const filePath of this.schemeInternals().getTargetSchemeFilePaths(dir, id)) {
      if (await exists(filePath)) {
        await fs.unlink(filePath)
      }
    }
    return {}
  }

  private checkHistoryDir(params: Params): string {
    const dir = absolutePath(params.dir, 'dir')
    if (dir !== this.schemeInternals().configUtils.getTargetHistoryDir()) {
      throw badRequest('dir is not the target history directory')
    }
    return dir
  }

  private async targetHistoryList(params: Params, onPart: (value: unknown) => void) {
    const dir = this.checkHistoryDir(params)
    await this.scheme.getTargetHistoryDir()
    const dirents = await fs.readdir(dir, { withFileTypes: true })
    for (const dirent of dirents) {
      if (!dirent.isFile() || !dirent.name.endsWith(TARGET_HISTORY_FILE_SUFFIX)) continue
      try {
        onPart({ name: dirent.name, text: await fs.readFile(path.join(dir, dirent.name), 'utf8') })
      } catch (error) {
        onPart({ name: dirent.name, error: ioDetail(error) })
      }
    }
    return {}
  }

  private async targetHistorySave(params: Params) {
    const dir = this.checkHistoryDir(params)
    const id = text(params.id, 'id')
    const content = text(params.text, 'text')
    await this.scheme.getTargetHistoryDir()
    const safeId = id.replace(/[\\/:*?"<>|]/g, '_')
    await fs.writeFile(path.join(dir, `${safeId}${TARGET_HISTORY_FILE_SUFFIX}`), content, 'utf8')
    return {}
  }

  private async targetHistoryDelete(params: Params) {
    const dir = this.checkHistoryDir(params)
    const id = text(params.id, 'id')
    await this.scheme.getTargetHistoryDir()
    const safeId = id.replace(/[\\/:*?"<>|]/g, '_')
    const filePath = path.join(dir, `${safeId}${TARGET_HISTORY_FILE_SUFFIX}`)
    if (await exists(filePath)) {
      await fs.unlink(filePath)
    }
    return {}
  }

  // ---- customSkill ----

  private skillInternals(): CustomSkillInternals {
    return this.skill as unknown as CustomSkillInternals
  }

  private checkSkillDirs(params: Params): { dir: string; legacyDirs: string[] } {
    const inner = this.skillInternals()
    const dir = absolutePath(params.dir, 'dir')
    if (dir !== inner.configUtils.getCustomSkillDir()) {
      throw badRequest('dir is not the custom skill directory')
    }
    const dirKey = normalizePathKey(dir)
    const expected = inner
      .getLegacySkillDirs()
      .filter((legacyDir) => normalizePathKey(legacyDir) !== dirKey)
    const given = params.legacyDirs
    if (!Array.isArray(given)) throw badRequest('legacyDirs must be an array')
    const paths = given.map((entry) => absolutePath(entry, 'legacyDirs entry'))
    if (paths.length !== expected.length || paths.some((p, i) => p !== expected[i])) {
      throw badRequest('legacyDirs differ from the ones the old class copies from')
    }
    return { dir, legacyDirs: paths }
  }

  /**
   * `getSkillDir` of the old class up to the migration: the folder is made when it is missing,
   * and the migration of a whole legacy folder is refused for the application to do, as the
   * protocol has it, so nothing on disk is touched then.
   */
  private async readySkillDir(dir: string, legacyDirs: string[]): Promise<void> {
    if ((await this.skillFolderIsEmpty(dir)) && (await this.someLegacyFolder(dir, legacyDirs))) {
      throw unsupported('the skills folder is empty and a legacy folder exists')
    }
    await fs.mkdir(dir, { recursive: true })
  }

  /** Whether `getSkillDir` of the old class would migrate the legacy folder now. */
  private async skillFolderIsEmpty(dir: string): Promise<boolean> {
    if (!(await exists(dir))) return true
    return (await fs.readdir(dir)).length === 0
  }

  private async someLegacyFolder(dir: string, legacyDirs: string[]): Promise<boolean> {
    const dirKey = normalizePathKey(dir)
    for (const legacyDir of legacyDirs) {
      if (normalizePathKey(legacyDir) === dirKey) continue
      if (await exists(legacyDir)) return true
    }
    return false
  }

  private skillPaths(skill: Params): {
    category: string | null
    skillName: string | null
    id: string
  } {
    return {
      category: stringOrNull(skill.category, 'category'),
      skillName: stringOrNull(skill.skillName, 'skillName'),
      id: text(skill.id, 'id')
    }
  }

  /** `getSkillFilePath` of the old class, from the untrimmed names the host receives. */
  private skillFilePath(
    dir: string,
    names: { category: string | null; skillName: string | null; id: string }
  ): string {
    const categoryStr = names.category?.trim() || ''
    const sanitizedCategory = categoryStr.replace(/[\\/:*?"<>|]/g, '_')
    const skillNameStr = names.skillName?.trim() || names.id
    const sanitizedSkillName = skillNameStr.replace(/[\\/:*?"<>|]/g, '_')
    const fileName = `${sanitizedSkillName}${SKILL_SUFFIX}`
    if (sanitizedCategory) return path.join(dir, sanitizedCategory, fileName)
    return path.join(dir, fileName)
  }

  private async customSkillList(params: Params, onPart: (value: unknown) => void) {
    const { dir, legacyDirs } = this.checkSkillDirs(params)
    await this.readySkillDir(dir, legacyDirs)
    const dirents = await fs.readdir(dir, { withFileTypes: true })
    const read = async (sub: string | null, filePath: string, name: string) => {
      try {
        onPart({ sub, name, text: await fs.readFile(filePath, 'utf8') })
      } catch (error) {
        onPart({ sub, name, error: ioDetail(error) })
      }
    }
    for (const dirent of dirents) {
      if (dirent.isFile() && dirent.name.endsWith(SKILL_SUFFIX)) {
        await read(null, path.join(dir, dirent.name), dirent.name)
      } else if (dirent.isDirectory()) {
        const subDir = path.join(dir, dirent.name)
        const subDirents = await fs.readdir(subDir, { withFileTypes: true })
        for (const subDirent of subDirents) {
          if (subDirent.isFile() && subDirent.name.endsWith(SKILL_SUFFIX)) {
            await read(dirent.name, path.join(subDir, subDirent.name), subDirent.name)
          }
        }
      }
    }
    const catPath = path.join(dir, CATEGORIES_FILE)
    let categories: string | null | { error: RustHostErrorDetail } = null
    if (await exists(catPath)) {
      try {
        categories = await fs.readFile(catPath, 'utf8')
      } catch (error) {
        categories = { error: ioDetail(error) }
      }
    }
    return { categories }
  }

  private async customSkillSave(params: Params) {
    const { dir, legacyDirs } = this.checkSkillDirs(params)
    const names = this.skillPaths(params)
    const content = text(params.text, 'text')
    await this.readySkillDir(dir, legacyDirs)
    const filePath = this.skillFilePath(dir, names)
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await fs.writeFile(filePath, content, 'utf8')
    return {}
  }

  private async customSkillDeleteFile(params: Params) {
    const { dir, legacyDirs } = this.checkSkillDirs(params)
    const names = this.skillPaths(params)
    await this.readySkillDir(dir, legacyDirs)
    const filePath = this.skillFilePath(dir, names)
    if (await exists(filePath)) {
      await fs.unlink(filePath)
    }
    return {}
  }

  private async customSkillBatchSave(params: Params) {
    const { dir, legacyDirs } = this.checkSkillDirs(params)
    const skills = params.skills
    if (!Array.isArray(skills)) throw badRequest('skills must be an array')
    const categories = params.categories
    if (!Array.isArray(categories) || categories.some((c) => typeof c !== 'string')) {
      throw badRequest('categories must be an array of strings')
    }
    const categoriesText = text(params.categoriesText, 'categoriesText')
    await this.readySkillDir(dir, legacyDirs)

    // 1. Gather all existing skill files
    const existingFiles = new Set<string>()
    const dirents = await fs.readdir(dir, { withFileTypes: true })
    for (const d of dirents) {
      if (d.isFile() && d.name.endsWith(SKILL_SUFFIX)) {
        existingFiles.add(path.join(dir, d.name))
      } else if (d.isDirectory()) {
        const subDir = path.join(dir, d.name)
        const subDirents = await fs.readdir(subDir, { withFileTypes: true })
        for (const subD of subDirents) {
          if (subD.isFile() && subD.name.endsWith(SKILL_SUFFIX)) {
            existingFiles.add(path.join(subDir, subD.name))
          }
        }
      }
    }

    // 2. Write new files and remove them from existingFiles set
    for (const skill of skills as Params[]) {
      const filePath = this.skillFilePath(dir, this.skillPaths(skill))
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, text(skill.text, 'skills[].text'), 'utf8')
      existingFiles.delete(filePath)
    }

    // 3. Delete files that are no longer needed
    for (const oldFile of existingFiles) {
      if (await exists(oldFile)) {
        await fs.unlink(oldFile)
      }
    }

    // 4. Create empty directories for explicitly managed categories
    for (const cat of categories as string[]) {
      const catStr = cat.trim()
      if (catStr) {
        const sanitizedCat = catStr.replace(/[\\/:*?"<>|]/g, '_')
        await fs.mkdir(path.join(dir, sanitizedCat), { recursive: true })
      }
    }

    // 5. Clean up empty directories
    const afterDirents = await fs.readdir(dir, { withFileTypes: true })
    for (const d of afterDirents) {
      if (d.isDirectory()) {
        const dPath = path.join(dir, d.name)
        const contents = await fs.readdir(dPath)
        if (contents.length === 0) {
          const isManaged = (categories as string[]).some(
            (c) => c.trim().replace(/[\\/:*?"<>|]/g, '_') === d.name
          )
          if (!isManaged) {
            await fs.rmdir(dPath)
          }
        }
      }
    }

    // 6. Save categories registry: saveCategories() runs getSkillDir() first, so a directory the
    // steps above emptied would get the legacy copy again before the categories are written.
    // That copy is the application's to make now: it is told, and writes the registry itself.
    if ((await this.skillFolderIsEmpty(dir)) && (await this.someLegacyFolder(dir, legacyDirs))) {
      return { migrate: true }
    }
    await fs.writeFile(path.join(dir, CATEGORIES_FILE), categoriesText, 'utf8')
    return {}
  }

  // ---- qapp ----

  private qappInternals(): QAppInternals {
    return this.qapp as unknown as QAppInternals
  }

  private checkStorage(params: Params): { builtinDir: string; writableDir: string } {
    const inner = this.qappInternals()
    const storage = params.storage
    if (!storage || typeof storage !== 'object') throw badRequest('storage is required')
    const builtinDir = absolutePath((storage as Params).builtinDir, 'storage.builtinDir')
    const writableDir = absolutePath((storage as Params).writableDir, 'storage.writableDir')
    if (
      builtinDir !== inner.configUtils.getBuiltinQAppDir() ||
      writableDir !== inner.configUtils.getQAppDir()
    ) {
      throw badRequest('storage differs from the directories the old class uses')
    }
    return { builtinDir, writableDir }
  }

  /** The key rule of the old class; a key it refuses is a bad request here. */
  private resolveKey(baseDir: string, value: unknown, kind: 'key' | 'name'): string {
    if (typeof value !== 'string') throw badRequest(`${kind} must be a string`)
    try {
      return resolveQAppStoragePath(baseDir, value, kind).key
    } catch {
      throw badRequest(`Invalid QApp ${kind}`)
    }
  }

  private async qappList(params: Params, onPart: (value: unknown) => void) {
    const { writableDir } = this.checkStorage(params)
    await this.qappInternals().prepareQAppStorage()
    const walk = async (baseDir: string, relativeDir: string): Promise<void> => {
      const currentDir = relativeDir ? path.join(baseDir, relativeDir) : baseDir
      const dirents = await fs.readdir(currentDir, { withFileTypes: true })
      const fileNames = dirents.filter((d) => d.isFile()).map((d) => d.name)
      const promptNames = new Set(
        fileNames
          .filter((n) => n.endsWith('.prompt.json'))
          .map((n) => n.replace('.prompt.json', ''))
      )
      const qacfgNames = new Set(
        fileNames.filter((n) => n.endsWith('.qacfg.json')).map((n) => n.replace('.qacfg.json', ''))
      )
      for (const name of promptNames) {
        if (!qacfgNames.has(name)) continue
        const key = relativeDir ? `${relativeDir.split(path.sep).join('/')}/${name}` : name
        const manifestPath = path.join(currentDir, `${name}.manifest.json`)
        onPart({
          kind: 'app',
          key,
          name,
          cfg: await readTextOrNull(path.join(currentDir, `${name}.qacfg.json`)),
          workflow: await readTextOrNull(path.join(currentDir, `${name}.prompt.json`)),
          manifest: (await exists(manifestPath)) ? await readTextOrNull(manifestPath) : null
        })
      }
      for (const dirent of await this.qappInternals().getDirectoryDirents(currentDir, dirents)) {
        const subRelative = relativeDir ? path.join(relativeDir, dirent.name) : dirent.name
        onPart({ kind: 'enter', key: subRelative.split(path.sep).join('/'), name: dirent.name })
        await walk(baseDir, subRelative)
        onPart({ kind: 'leave' })
      }
    }
    await walk(writableDir, '')
    return {}
  }

  private async qappGet(params: Params) {
    const { writableDir } = this.checkStorage(params)
    const key = text(params.key, 'key')
    await this.qappInternals().prepareQAppStorage()
    const { qAppPath, workflowPath, manifestPath } = this.qappInternals().getQAppPaths(
      writableDir,
      this.resolveKey(writableDir, key, 'key')
    )
    if (!(await exists(workflowPath)) || !(await exists(qAppPath))) {
      throw message(`QApp ${key} not found`)
    }
    const cfg = await fs.readFile(qAppPath, 'utf8')
    const workflow = await fs.readFile(workflowPath, 'utf8')
    return {
      workflowPath,
      cfg,
      workflow,
      manifest: (await exists(manifestPath)) ? await readTextOrNull(manifestPath) : null
    }
  }

  private async qappReadManifest(params: Params) {
    const { writableDir } = this.checkStorage(params)
    const key = text(params.key, 'key')
    await this.qappInternals().prepareQAppStorage()
    const { qAppPath, manifestPath } = this.qappInternals().getQAppPaths(
      writableDir,
      this.resolveKey(writableDir, key, 'key')
    )
    await fs.mkdir(path.dirname(qAppPath), { recursive: true })
    return { manifest: (await exists(manifestPath)) ? await readTextOrNull(manifestPath) : null }
  }

  private async qappWrite(params: Params) {
    const { writableDir } = this.checkStorage(params)
    const key = text(params.key, 'key')
    const files = params.files
    if (!files || typeof files !== 'object') throw badRequest('files is required')
    const suffix = text(params.suffix, 'suffix')
    const { qAppPath, workflowPath, manifestPath } = this.qappInternals().getQAppPaths(
      writableDir,
      this.resolveKey(writableDir, key, 'key')
    )
    await replaceFilesAtomically(
      fs,
      [
        { targetPath: qAppPath, contents: text((files as Params).cfg, 'files.cfg') },
        { targetPath: workflowPath, contents: text((files as Params).workflow, 'files.workflow') },
        {
          targetPath: manifestPath,
          contents: text((files as Params).manifest, 'files.manifest')
        }
      ],
      suffix
    )
    return {}
  }

  private async qappWriteManifest(params: Params) {
    const { writableDir } = this.checkStorage(params)
    const key = text(params.key, 'key')
    const suffix = text(params.suffix, 'suffix')
    const { manifestPath } = this.qappInternals().getQAppPaths(
      writableDir,
      this.resolveKey(writableDir, key, 'key')
    )
    await replaceFilesAtomically(
      fs,
      [{ targetPath: manifestPath, contents: text(params.text, 'text') }],
      suffix
    )
    return {}
  }

  private async qappDelete(params: Params) {
    this.checkStorage(params)
    const key = text(params.key, 'key')
    this.resolveKey(this.qappInternals().configUtils.getQAppDir(), key, 'key')
    await this.qapp.deleteQApp(key)
    return {}
  }

  private async qappRename(params: Params) {
    const inner = this.qappInternals()
    const { writableDir } = this.checkStorage(params)
    const key = text(params.key, 'key')
    const newKey = text(params.newKey, 'newKey')
    if (typeof params.caseOnly !== 'boolean') throw badRequest('caseOnly must be a boolean')
    const qAppDir = await inner.getWritableQAppDir()
    const safeKey = this.resolveKey(qAppDir, key, 'key')
    const safeName = this.resolveKey(qAppDir, newKey.split('/').pop() ?? '', 'name')
    if (newKey !== safeName && newKey !== `${path.posix.dirname(safeKey)}/${safeName}`) {
      throw badRequest('newKey does not follow from key and the name')
    }
    if (safeKey.startsWith('~') || safeName.startsWith('~')) {
      throw message('Names starting with ~ are reserved for built-in apps')
    }
    await inner.prepareQAppStorage()
    const { basePath, qAppPath, workflowPath, manifestPath } = inner.getQAppPaths(qAppDir, safeKey)
    const isDirectory = await fs
      .stat(basePath)
      .then((stat) => stat.isDirectory())
      .catch(() => false)
    const hasBundle = (await exists(qAppPath)) && (await exists(workflowPath))
    if (!isDirectory && !hasBundle) {
      throw message(`QApp ${key} is read-only`)
    }
    const { basePath: newBasePath } = resolveQAppStoragePath(qAppDir, newKey)
    const newQAppPath = `${newBasePath}.qacfg.json`
    const newPromptPath = `${newBasePath}.prompt.json`
    const newManifestPath = `${newBasePath}.manifest.json`
    const isSameFile = async (first: string, second: string): Promise<boolean> => {
      try {
        const [firstReal, secondReal] = await Promise.all([fs.realpath(first), fs.realpath(second)])
        return firstReal === secondReal
      } catch {
        return false
      }
    }
    const isOwnFile = async (sourcePath: string, targetPath: string) =>
      params.caseOnly === true && (await isSameFile(sourcePath, targetPath))
    const isTaken = async (sourcePath: string, targetPath: string) =>
      (await exists(targetPath)) && !(await isOwnFile(sourcePath, targetPath))
    if (
      (await isTaken(qAppPath, newQAppPath)) ||
      (await isTaken(workflowPath, newPromptPath)) ||
      (await isTaken(manifestPath, newManifestPath))
    ) {
      throw message(`QApp ${newKey} already exists`)
    }
    if (isDirectory) {
      await fs.rename(basePath, newBasePath)
      return { directory: true, manifest: null }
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
        await fs.rename(rename.sourcePath, rename.targetPath)
        completed.push(rename)
      }
    } catch (error) {
      let rollbackError: unknown
      for (const rename of [...completed].reverse()) {
        try {
          await fs.rename(rename.targetPath, rename.sourcePath)
        } catch (rollbackFailure) {
          rollbackError ||= rollbackFailure
        }
      }
      if (rollbackError) throw message('QApp rename and rollback failed')
      throw error
    }
    const manifest = renames.some((rename) => rename.targetPath === newManifestPath)
      ? await readTextOrNull(newManifestPath)
      : null
    return { directory: false, manifest }
  }
}
