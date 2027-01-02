/**
 * Target schemes and history targets, stored through the resident Rust host. Every public method
 * has the name and the signature of its counterpart in TargetSchemeFSCli, and runRustHostService
 * decides per call which of the two runs (`ts`, the old class, is the default). The old class is
 * built at every call, as the services used to do, and it alone knows where the directories are.
 */
import type { Config } from '@shared/config/config'
import type { BuildEnv } from '@shared/config/buildEnv'
import type { TargetHistoryEntry } from '@shared/targetHistory'
import type { TargetScheme } from '@shared/targetScheme'
import type { ConfigUtils } from '@shared/config/configUtils'
import type { RustHostErrorDetail } from '../rustHost/types'
import { runRustHostService } from '../rustHost/engine'
import { callRustHost, nodeErrorFromDetail } from '../rustHost/errors'
import { normalizePathKey, stripBom } from '../rustHost/text'
import { settleAfterLoss, transactionSuffix } from '../rustHost/staging'
import { TargetSchemeFSCli } from './fs'

/** What the store needs from the old class, which keeps it private. */
type LegacyInternals = {
  configUtils: ConfigUtils
  getLegacySchemeDirs(): string[]
  shouldRemoveLegacySourceAfterImport(dir: string): boolean
}

const internals = (cli: TargetSchemeFSCli): LegacyInternals => cli as unknown as LegacyInternals

type LegacyDir = { path: string; removeSource: boolean }

/** The scheme directory and the legacy directories merged into it, in the old class's order. */
function schemeDirs(cli: TargetSchemeFSCli): { dir: string; legacyDirs: LegacyDir[] } {
  const inner = internals(cli)
  const dir = inner.configUtils.getTargetSchemeDir()
  const dirKey = normalizePathKey(dir)
  const legacyDirs = inner
    .getLegacySchemeDirs()
    .filter((legacyDir) => normalizePathKey(legacyDir) !== dirKey)
    .map((legacyDir) => ({
      path: legacyDir,
      removeSource: inner.shouldRemoveLegacySourceAfterImport(legacyDir)
    }))
  return { dir, legacyDirs }
}

type ListedFile = { name: string; text?: string; error?: RustHostErrorDetail }

function sortSchemes(schemes: TargetScheme[]): TargetScheme[] {
  return schemes.sort((left, right) => {
    const leftTime = Date.parse(left.updatedAt || left.createdAt || '') || 0
    const rightTime = Date.parse(right.updatedAt || right.createdAt || '') || 0
    if (leftTime !== rightTime) return rightTime - leftTime
    return left.name.localeCompare(right.name)
  })
}

function sortHistoryTargets(targets: TargetHistoryEntry[]): TargetHistoryEntry[] {
  return targets.sort((left, right) => {
    const leftTime =
      Date.parse(left.lastRunAt || left.updatedAt || left.createdAt || '') ||
      Date.parse(left.updatedAt || left.createdAt || '') ||
      0
    const rightTime =
      Date.parse(right.lastRunAt || right.updatedAt || right.createdAt || '') ||
      Date.parse(right.updatedAt || right.createdAt || '') ||
      0
    if (leftTime !== rightTime) return rightTime - leftTime
    return left.name.localeCompare(right.name)
  })
}

/** One part of a list answer: the file's text, or the error the old code would have logged. */
function parseListed<T>(part: unknown, into: T[], label: string): void {
  const listed = part as ListedFile
  if (listed.error) {
    console.error(
      `[TargetSchemeFS] Failed to read ${label} ${listed.name}:`,
      nodeErrorFromDetail(listed.error) ?? listed.error
    )
    return
  }
  try {
    const raw = JSON.parse(stripBom(listed.text ?? ''))
    if (raw?.id) into.push(raw as T)
  } catch (error) {
    console.error(`[TargetSchemeFS] Failed to read ${label} ${listed.name}:`, error)
  }
}

export class TargetSchemeStore {
  constructor(
    private config?: Config,
    private buildEnv?: BuildEnv
  ) {}

  /** The old class as the services build it: config and build environment are read now. */
  private legacy(): TargetSchemeFSCli {
    return new TargetSchemeFSCli(this.config, this.buildEnv)
  }

  async listSchemes(): Promise<TargetScheme[]> {
    const legacy = async (): Promise<TargetScheme[]> => this.legacy().listSchemes()
    let stage: string | undefined
    return runRustHostService({
      service: 'target_scheme',
      method: 'listSchemes',
      readOnly: true,
      legacy,
      afterLoss: () => this.recover(stage, legacy),
      rust: async (client) => {
        const { dir, legacyDirs } = schemeDirs(this.legacy())
        const schemes: TargetScheme[] = []
        stage = transactionSuffix()
        await callRustHost(client, 'targetScheme.list', { dir, legacyDirs, stage }, (part) =>
          parseListed(part, schemes, 'scheme file')
        )
        return sortSchemes(schemes)
      }
    })
  }

  async saveScheme(scheme: TargetScheme): Promise<void> {
    const legacy = async () => {
      await this.legacy().saveScheme(scheme)
    }
    let stage: string | undefined
    await runRustHostService({
      service: 'target_scheme',
      method: 'saveScheme',
      readOnly: false,
      legacy,
      afterLoss: () => this.recover(stage, legacy),
      rust: async (client) => {
        const { dir, legacyDirs } = schemeDirs(this.legacy())
        stage = transactionSuffix()
        await callRustHost(client, 'targetScheme.save', {
          dir,
          legacyDirs,
          id: scheme.id,
          text: JSON.stringify(scheme, null, 2),
          stage
        })
      }
    })
  }

  async deleteScheme(id: string): Promise<void> {
    const legacy = async () => {
      await this.legacy().deleteScheme(id)
    }
    let stage: string | undefined
    await runRustHostService({
      service: 'target_scheme',
      method: 'deleteScheme',
      readOnly: false,
      legacy,
      afterLoss: () => this.recover(stage, legacy),
      rust: async (client) => {
        const { dir, legacyDirs } = schemeDirs(this.legacy())
        stage = transactionSuffix()
        await callRustHost(client, 'targetScheme.delete', { dir, legacyDirs, id, stage })
      }
    })
  }

  async listHistoryTargets(): Promise<TargetHistoryEntry[]> {
    const legacy = async (): Promise<TargetHistoryEntry[]> => this.legacy().listHistoryTargets()
    return runRustHostService({
      service: 'target_scheme',
      method: 'listHistoryTargets',
      readOnly: true,
      legacy,
      afterLoss: () => this.recover(undefined, legacy),
      rust: async (client) => {
        const dir = internals(this.legacy()).configUtils.getTargetHistoryDir()
        const targets: TargetHistoryEntry[] = []
        await callRustHost(client, 'targetHistory.list', { dir }, (part) =>
          parseListed(part, targets, 'history target file')
        )
        return sortHistoryTargets(targets)
      }
    })
  }

  async saveHistoryTarget(target: TargetHistoryEntry): Promise<void> {
    const legacy = async () => {
      await this.legacy().saveHistoryTarget(target)
    }
    await runRustHostService({
      service: 'target_scheme',
      method: 'saveHistoryTarget',
      readOnly: false,
      legacy,
      afterLoss: () => this.recover(undefined, legacy),
      rust: async (client) => {
        const dir = internals(this.legacy()).configUtils.getTargetHistoryDir()
        await callRustHost(client, 'targetHistory.save', {
          dir,
          id: target.id,
          text: JSON.stringify(target, null, 2)
        })
      }
    })
  }

  async deleteHistoryTarget(id: string): Promise<void> {
    const legacy = async () => {
      await this.legacy().deleteHistoryTarget(id)
    }
    await runRustHostService({
      service: 'target_scheme',
      method: 'deleteHistoryTarget',
      readOnly: false,
      legacy,
      afterLoss: () => this.recover(undefined, legacy),
      rust: async (client) => {
        const dir = internals(this.legacy()).configUtils.getTargetHistoryDir()
        await callRustHost(client, 'targetHistory.delete', { dir, id })
      }
    })
  }

  /**
   * A lost request: the old class redoes the whole action, then what the request staged beside the
   * scheme files is removed (the host copies the legacy folders' files in only at that level).
   */
  private recover<T>(stage: string | undefined, redo: () => Promise<T>): Promise<T> {
    const cli = this.legacy()
    return settleAfterLoss([schemeDirs(cli).dir], stage, false, redo)
  }
}
