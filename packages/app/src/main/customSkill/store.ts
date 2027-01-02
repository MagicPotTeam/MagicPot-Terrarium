/**
 * Custom skills, stored through the resident Rust host. Every public method has the name and the
 * signature of its counterpart in CustomSkillFSCli, and runRustHostService decides per call which
 * of the two runs (`ts`, the old class, is the default). The old class is built at every call, as
 * the services used to do, and it alone knows where the directories are. `listProceduralSkills`
 * stays on the old class: it is not one of the Rust host's methods.
 */
import type { Config, CustomSkill } from '@shared/config/config'
import fs from 'fs/promises'
import { normalizeCustomSkill } from '@shared/config/config'
import type { BuildEnv } from '@shared/config/buildEnv'
import type { ConfigUtils } from '@shared/config/configUtils'
import type { RustHostClient, RustHostErrorDetail } from '../rustHost/types'
import { runRustHostService } from '../rustHost/engine'
import { callRustHost, nodeErrorFromDetail } from '../rustHost/errors'
import { normalizePathKey, stripBom } from '../rustHost/text'
import { isThere } from '../rustHost/staging'
import { CustomSkillFSCli } from './fs'

/** What the store needs from the old class, which keeps it private. */
type LegacyInternals = {
  configUtils: ConfigUtils
  getLegacySkillDirs(): string[]
}

const internals = (cli: CustomSkillFSCli): LegacyInternals => cli as unknown as LegacyInternals

/** The skill directory and the legacy directories copied from it, in the old class's order. */
function skillDirs(cli: CustomSkillFSCli): { dir: string; legacyDirs: string[] } {
  const inner = internals(cli)
  const dir = inner.configUtils.getCustomSkillDir()
  const dirKey = normalizePathKey(dir)
  const legacyDirs = inner
    .getLegacySkillDirs()
    .filter((legacyDir) => normalizePathKey(legacyDir) !== dirKey)
  return { dir, legacyDirs }
}

type ListedSkill = { sub: string | null; name: string; text?: string; error?: RustHostErrorDetail }
type ListDone = { categories: string | null | { error: RustHostErrorDetail } }

type SkillPaths = Pick<CustomSkill, 'category' | 'skillName' | 'id'>

/** The parameters every write takes: the names untrimmed, the file's text as the old code writes it. */
function skillEntry(skill: CustomSkill): SkillPaths & { text: string } {
  return {
    category: skill.category ?? null,
    skillName: skill.skillName ?? null,
    id: skill.id,
    text: JSON.stringify(normalizeCustomSkill(skill), null, 2)
  }
}

function parseCategories(answer: ListDone): string[] {
  const value = answer?.categories
  if (value === null || value === undefined) return []
  if (typeof value !== 'string') {
    console.error(
      '[CustomSkillFS] Failed to read categories:',
      nodeErrorFromDetail(value.error) ?? value.error
    )
    return []
  }
  try {
    const catRaw = JSON.parse(stripBom(value))
    if (Array.isArray(catRaw)) {
      return catRaw.filter((c: unknown) => typeof c === 'string' && c.trim())
    }
    return []
  } catch (error) {
    console.error('[CustomSkillFS] Failed to read categories:', error)
    return []
  }
}

/** `listSkills` on the host: the files in the old order, then the categories. */
async function listThrough(
  client: RustHostClient,
  cli: CustomSkillFSCli
): Promise<{ skills: CustomSkill[]; categories: string[]; needMigration: boolean }> {
  const { dir, legacyDirs } = skillDirs(cli)
  const skills: CustomSkill[] = []
  let needMigration = false
  const answer = (await callRustHost(client, 'customSkill.list', { dir, legacyDirs }, (part) => {
    const listed = part as ListedSkill
    if (listed.sub === null && listed.name.startsWith('skill_')) needMigration = true
    if (listed.error) {
      console.error(
        `[CustomSkillFS] Failed to read skill file ${listed.name}:`,
        nodeErrorFromDetail(listed.error) ?? listed.error
      )
      return
    }
    try {
      const raw = JSON.parse(stripBom(listed.text ?? ''))
      if (raw?.id) skills.push(normalizeCustomSkill(raw as CustomSkill))
    } catch (error) {
      console.error(`[CustomSkillFS] Failed to read skill file ${listed.name}:`, error)
    }
  })) as ListDone
  return { skills, categories: parseCategories(answer), needMigration }
}

/**
 * What a listing that went as far as the migration knows: the listing itself, and the skills and
 * categories it handed to `batchSave`. The host rewrites every skill in place there, so a process
 * lost halfway leaves a file cut short; the copy in memory is the whole of it.
 */
type MigrationRecord = {
  listing?: { skills: CustomSkill[]; categories: string[] }
  saved?: { skills: CustomSkill[]; categories: string[] }
}

/**
 * `listSkills` in full, the migration included: a `skill_` file of the old flat naming makes the
 * old code rewrite the store through `batchSave` right away, from `deleteSkill` just the same.
 * `record` is filled in before anything leaves, so a loss can be finished from it.
 */
async function listSkillsThrough(
  client: RustHostClient,
  cli: CustomSkillFSCli,
  record: MigrationRecord
): Promise<{ skills: CustomSkill[]; categories: string[] }> {
  const { skills, categories, needMigration } = await listThrough(client, cli)
  const listing = { skills, categories }
  record.listing = listing
  if (needMigration) {
    const saved = {
      skills: skills.map((skill) => normalizeCustomSkill(skill)),
      categories: [...categories]
    }
    record.saved = saved
    await batchSaveThrough(client, cli, saved.skills, saved.categories)
    record.saved = undefined
  }
  return listing
}

/** `saveCategories` of the old class: its way of writing the registry, migration included. */
function saveCategoriesLikeBefore(cli: CustomSkillFSCli, categories: string[]): Promise<void> {
  return (cli as unknown as { saveCategories(categories: string[]): Promise<void> }).saveCategories(
    categories
  )
}

/**
 * `batchSave` on the host; skills without an id are skipped as the old code skips them. The host
 * answers `{ migrate: true }` instead of writing the registry when the folder was emptied in the
 * meantime and a legacy folder exists: the whole-folder migration is the old class's, as ever.
 */
async function batchSaveThrough(
  client: RustHostClient,
  cli: CustomSkillFSCli,
  skills: CustomSkill[],
  categories: string[]
): Promise<void> {
  const { dir, legacyDirs } = skillDirs(cli)
  const done = (await callRustHost(client, 'customSkill.batchSave', {
    dir,
    legacyDirs,
    skills: skills.filter((skill) => skill.id).map(skillEntry),
    categories,
    categoriesText: JSON.stringify(categories, null, 2)
  })) as { migrate?: boolean } | null
  if (done?.migrate === true) await saveCategoriesLikeBefore(cli, categories)
}

export class CustomSkillStore {
  constructor(
    private config?: Config,
    private buildEnv?: BuildEnv
  ) {}

  /** The old class as the services build it: config and build environment are read now. */
  private legacy(): CustomSkillFSCli {
    return new CustomSkillFSCli(this.config, this.buildEnv)
  }

  async listSkills(): Promise<{ skills: CustomSkill[]; categories: string[] }> {
    const legacy = async (): Promise<{ skills: CustomSkill[]; categories: string[] }> =>
      this.legacy().listSkills()
    const record: MigrationRecord = {}
    return runRustHostService({
      service: 'custom_skill',
      method: 'listSkills',
      readOnly: true,
      legacy,
      rust: async (client) => listSkillsThrough(client, this.legacy(), record),
      // A migration that was asked for is finished from the copies in memory: the old class
      // writes every skill of the record back, whole, before anything lists again. Listing again
      // instead would not find a file cut short, and the old `batchSave` deletes what it does not
      // find. The answer is the listing the migration was built from, as the old code returns it.
      afterLoss: async () => {
        if (!record.saved) return legacy()
        await this.legacy().batchSave(record.saved.skills, record.saved.categories)
        return record.listing ?? legacy()
      }
    })
  }

  async saveSkill(skill: CustomSkill): Promise<void> {
    const legacy = async () => {
      await this.legacy().saveSkill(skill)
    }
    await runRustHostService({
      service: 'custom_skill',
      method: 'saveSkill',
      readOnly: false,
      legacy,
      rust: async (client) => {
        const { dir, legacyDirs } = skillDirs(this.legacy())
        await callRustHost(client, 'customSkill.save', { dir, legacyDirs, ...skillEntry(skill) })
      }
    })
  }

  async deleteSkill(id: string): Promise<void> {
    const legacy = async () => {
      await this.legacy().deleteSkill(id)
    }
    // Known once the file's deletion was asked for, and once a migration was asked for.
    let deleting: { dir: string; skill: CustomSkill } | undefined
    const record: MigrationRecord = {}
    await runRustHostService({
      service: 'custom_skill',
      method: 'deleteSkill',
      readOnly: false,
      legacy,
      // The file may or may not be gone. The old class would list again and take the first file
      // of that id, which may be another one now that the first is gone: a second file of the
      // same id would go. So only the file that was asked for is seen to. A migration that was
      // under way is first written back whole from memory (see `listSkills`); the deletion then
      // goes the old way, from a listing that is complete again.
      afterLoss: async () => {
        if (record.saved)
          await this.legacy().batchSave(record.saved.skills, record.saved.categories)
        if (!deleting) return legacy()
        const filePath = (
          this.legacy() as unknown as { getSkillFilePath(dir: string, skill: CustomSkill): string }
        ).getSkillFilePath(deleting.dir, deleting.skill)
        if (await isThere(filePath)) await fs.unlink(filePath)
      },
      rust: async (client) => {
        // Filenames no longer use the id alone, so the skill is found in a full listing first,
        // which migrates the old flat naming as the old listing does.
        const cli = this.legacy()
        const { skills } = await listSkillsThrough(client, cli, record)
        const skill = skills.find((s) => s.id === id)
        if (!skill) return
        const { dir, legacyDirs } = skillDirs(cli)
        deleting = { dir, skill }
        await callRustHost(client, 'customSkill.deleteFile', {
          dir,
          legacyDirs,
          category: skill.category ?? null,
          skillName: skill.skillName ?? null,
          id
        })
      }
    })
  }

  async batchSave(skills: CustomSkill[], categories: string[]): Promise<void> {
    const legacy = async () => {
      await this.legacy().batchSave(skills, categories)
    }
    await runRustHostService({
      service: 'custom_skill',
      method: 'batchSave',
      readOnly: false,
      legacy,
      rust: async (client) => {
        await batchSaveThrough(client, this.legacy(), skills, categories)
      }
    })
  }
}
