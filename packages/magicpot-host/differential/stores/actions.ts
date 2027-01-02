/**
 * The random actions of one round and how each is applied to the old class or to the store (both
 * expose the same public methods). The parameters come from the layout and a few hostile values,
 * so both sides receive exactly the same calls. Part of the stores suite (suite.ts).
 */
import type { Rng } from '../rng'
import type { Tree } from '../tree'
import type { Action } from '../suite'
import type { Layout } from './generate'
import { cfgText, workflowText } from './generate'
import type { CustomSkill } from '../../../app/src/shared/config/config'
import type { TargetScheme } from '../../../app/src/shared/targetScheme'
import type { TargetHistoryEntry } from '../../../app/src/shared/targetHistory'
import type { QAppCfg } from '../../../app/src/shared/qApp/cfgTypes'
import type { Workflow } from '../../../app/src/shared/comfy/types'
import type { QAppManifest } from '../../../app/src/shared/qApp/packageBundle'
import { resolveQAppStoragePath } from '../../../app/src/main/qApp/fs'

export type OldApi = {
  listSchemes(): Promise<TargetScheme[]>
  saveScheme(scheme: TargetScheme): Promise<void>
  deleteScheme(id: string): Promise<void>
  listHistoryTargets(): Promise<TargetHistoryEntry[]>
  saveHistoryTarget(target: TargetHistoryEntry): Promise<void>
  deleteHistoryTarget(id: string): Promise<void>
}
export type SkillApi = {
  listSkills(): Promise<{ skills: CustomSkill[]; categories: string[] }>
  saveSkill(skill: CustomSkill): Promise<void>
  deleteSkill(id: string): Promise<void>
  batchSave(skills: CustomSkill[], categories: string[]): Promise<void>
}
export type QappApi = {
  listQAppKeys(): Promise<unknown[]>
  getQApp(key: string): Promise<unknown>
  saveQApp(
    key: string,
    cfg: QAppCfg,
    workflow: Workflow,
    manifest?: Partial<QAppManifest>
  ): Promise<void>
  deleteQApp(key: string): Promise<void>
  renameQApp(key: string, name: string): Promise<string>
}
export type Api = { scheme: OldApi; skill: SkillApi; qapp: QappApi }

/**
 * After an interrupted quick app save: after a success the bundle's cfg and workflow are the new
 * content; after a failure each is the previous content, as the old class leaves it (its
 * preparation may have materialized the bundled copy meanwhile).
 */
function bundleCheck(
  key: string,
  expected: { cfg: string; workflow: string }
): Action<Api>['check'] {
  // The bundle is written under the key with / separators, as a backslash in it means.
  const base = `data/qApps/${key.split('\\').join('/')}`
  const files = { cfg: `${base}.qacfg.json`, workflow: `${base}.prompt.json` } as const
  return ({ oldTree, newTree, outcome }) => {
    const at = (tree: Tree, p: string) => tree.find((entry) => entry.path === p)
    const problems: string[] = []
    for (const [name, text] of Object.entries(expected) as Array<[keyof typeof files, string]>) {
      const p = files[name]
      const now = at(newTree, p)
      if (outcome.ok) {
        if (now?.bytes !== text) problems.push(`${p} is not the saved content after a success`)
      } else if (now?.bytes !== at(oldTree, p)?.bytes) {
        problems.push(`${p} differs from the old class's after a failed save`)
      }
    }
    return problems
  }
}

const HOSTILE = [
  '',
  ' ',
  'missing',
  '../x',
  'a\\b',
  'a/b',
  '.hidden',
  'CON',
  'x.y.',
  '~x',
  '中文',
  'emoji😀',
  'UPPER',
  'a'.repeat(120)
]

const ISO = (rng: Rng): string =>
  `2026-0${rng.range(1, 9)}-${String(rng.range(1, 28)).padStart(2, '0')}T00:00:00.000Z`

export function generateActions(rng: Rng, layout: Layout, count: number): Action<Api>[] {
  const actions: Action<Api>[] = []
  const idPool = [...layout.ids, ...rng.some(HOSTILE, 0.15)]
  const skillPool = [...layout.skillIds, ...rng.some(HOSTILE, 0.15)]
  const keyPool = [...layout.qappKeys, ...rng.some(HOSTILE, 0.2)]
  const namePool = [...layout.qappNames, ...rng.some(HOSTILE, 0.2)]
  const categories = ['tagging', 'platform', 'a/b', ' cat ', '', '中文', 'gone']
  for (let i = 0; i < count; i++) {
    const service = rng.pick([
      'targetScheme',
      'targetScheme',
      'customSkill',
      'customSkill',
      'qapp',
      'qapp',
      'qapp'
    ] as const)
    actions.push(
      service === 'targetScheme'
        ? schemeAction(rng, idPool)
        : service === 'customSkill'
          ? skillAction(rng, skillPool, categories)
          : qappAction(rng, keyPool, namePool)
    )
  }
  return actions
}

const hostile = (value: string): boolean => HOSTILE.includes(value)

function schemeAction(rng: Rng, pool: string[]): Action<Api> {
  const id = rng.pick(pool)
  const allowFallback = hostile(id)
  switch (rng.pick(['list', 'save', 'delete', 'hlist', 'hsave', 'hdelete'] as const)) {
    case 'list':
      return {
        service: 'targetScheme',
        write: false,
        label: 'listSchemes()',
        run: (api) => api.scheme.listSchemes()
      }
    case 'save': {
      const scheme: TargetScheme = {
        id,
        name: `Scheme ${id}`,
        description: rng.chance(0.5) ? 'd' : '',
        enabled: rng.chance(0.5),
        files: [],
        createdAt: ISO(rng),
        updatedAt: ISO(rng)
      }
      return {
        service: 'targetScheme',
        write: true,
        label: `saveScheme(${JSON.stringify(id)})`,
        run: (api) => api.scheme.saveScheme(scheme),
        allowFallback
      }
    }
    case 'delete':
      return {
        service: 'targetScheme',
        write: true,
        label: `deleteScheme(${JSON.stringify(id)})`,
        run: (api) => api.scheme.deleteScheme(id),
        allowFallback
      }
    case 'hlist':
      return {
        service: 'targetScheme',
        write: false,
        label: 'listHistoryTargets()',
        run: (api) => api.scheme.listHistoryTargets()
      }
    case 'hsave': {
      const target: TargetHistoryEntry = {
        id,
        name: `Target ${id}`,
        schemeId: 'a',
        controlProfileId: 'c',
        userIntent: '',
        stageProfiles: [],
        createdAt: ISO(rng),
        updatedAt: ISO(rng),
        lastRunAt: ISO(rng)
      }
      return {
        service: 'targetScheme',
        write: true,
        label: `saveHistoryTarget(${JSON.stringify(id)})`,
        run: (api) => api.scheme.saveHistoryTarget(target),
        allowFallback
      }
    }
    default:
      return {
        service: 'targetScheme',
        write: true,
        label: `deleteHistoryTarget(${JSON.stringify(id)})`,
        run: (api) => api.scheme.deleteHistoryTarget(id),
        allowFallback
      }
  }
}

function skillAction(rng: Rng, pool: string[], categories: string[]): Action<Api> {
  const id = rng.pick(pool)
  const allowFallback = hostile(id)
  const makeSkill = (skillId: string): CustomSkill =>
    ({
      id: skillId,
      category: rng.pick(categories),
      skillName: rng.pick(['Assistant', 'Name:1', '中文技能', '😀', '', 'with space']),
      prompt: `prompt of ${skillId}`,
      type: 'normal',
      apiKey: ''
    }) as CustomSkill
  switch (rng.pick(['list', 'save', 'delete', 'batch'] as const)) {
    case 'list':
      return {
        service: 'customSkill',
        write: false,
        label: 'listSkills()',
        run: (api) => api.skill.listSkills()
      }
    case 'save': {
      const skill = makeSkill(id)
      return {
        service: 'customSkill',
        write: true,
        label: `saveSkill(${JSON.stringify(id)})`,
        run: (api) => api.skill.saveSkill(skill),
        allowFallback
      }
    }
    case 'delete':
      return {
        service: 'customSkill',
        write: true,
        label: `deleteSkill(${JSON.stringify(id)})`,
        run: (api) => api.skill.deleteSkill(id),
        allowFallback
      }
    default: {
      const skills = rng.some([...pool, ''], 0.4).map(makeSkill)
      const cats = rng.some(categories, 0.5)
      return {
        service: 'customSkill',
        write: true,
        label: `batchSave(${skills.length} skills, ${JSON.stringify(cats)})`,
        run: (api) => api.skill.batchSave(skills, cats)
      }
    }
  }
}

function qappAction(rng: Rng, keys: string[], names: string[]): Action<Api> {
  const key = rng.pick(keys)
  const allowFallback = hostile(key)
  switch (rng.pick(['list', 'get', 'save', 'delete', 'rename', 'rename'] as const)) {
    case 'list':
      return {
        service: 'qapp',
        write: false,
        label: 'listQAppKeys()',
        run: (api) => api.qapp.listQAppKeys()
      }
    case 'get':
      return {
        service: 'qapp',
        write: false,
        label: `getQApp(${JSON.stringify(key)})`,
        run: (api) => api.qapp.getQApp(key),
        allowFallback
      }
    case 'save': {
      const cfg: QAppCfg = JSON.parse(cfgText(rng))
      const workflow: Workflow = JSON.parse(workflowText(rng))
      const manifest = rng.pick([
        undefined,
        undefined,
        { description: 'saved' },
        { name: `Saved ${key}` },
        { category: 'video' }
      ]) as Partial<QAppManifest> | undefined
      return {
        service: 'qapp',
        write: true,
        label: `saveQApp(${JSON.stringify(key)}, manifest=${JSON.stringify(manifest)})`,
        run: (api) => api.qapp.saveQApp(key, cfg, workflow, manifest),
        check: bundleCheck(key, {
          cfg: JSON.stringify(cfg, null, 2),
          workflow: JSON.stringify(workflow, null, 2)
        }),
        allowFallback
      }
    }
    case 'delete':
      return {
        service: 'qapp',
        write: true,
        label: `deleteQApp(${JSON.stringify(key)})`,
        run: (api) => api.qapp.deleteQApp(key),
        allowFallback
      }
    default: {
      const name = rng.pick(names)
      const refused =
        key.startsWith('~') ||
        name.trim().startsWith('~') ||
        [key, name].some((value) => {
          try {
            resolveQAppStoragePath('', value, value === name ? 'name' : 'key')
            return false
          } catch {
            return true
          }
        })
      return {
        service: 'qapp',
        write: true,
        label: `renameQApp(${JSON.stringify(key)}, ${JSON.stringify(name)})`,
        run: (api) => api.qapp.renameQApp(key, name),
        // An invalid or ~ key or name is the old class's own refusal, made without a request.
        allowFallback: allowFallback || hostile(name) || refused
      }
    }
  }
}
