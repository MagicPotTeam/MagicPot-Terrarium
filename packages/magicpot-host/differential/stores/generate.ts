/**
 * Random starting directories for one round: the two roots of the build environment (`file` and
 * `data`) with the folders the three services read, filled with the kinds of files users have:
 * good files, broken JSON, BOMs, empty files, old suffixes, names that clash or differ only in
 * case, subfolders, read-only files, Chinese and emoji names, and folders where a file should be.
 * The spec is plain data so the same tree is made twice.
 */
import path from 'node:path'
import type { Rng } from '../rng'
import type { Item, Layout as TreeLayout } from '../suite'

export type Layout = TreeLayout & {
  /** Names the actions draw from: ids, keys and names seen in the tree. */
  ids: string[]
  skillIds: string[]
  qappKeys: string[]
  qappNames: string[]
}

export const IDS = [
  'a',
  'b',
  'A',
  '中文',
  'emoji😀',
  'with space',
  'x.y',
  'skill_1',
  '~tilde',
  'UPPER',
  'z-z_z'
]
export const CATEGORIES = ['tagging', 'platform', 'a/b', ' cat ', '', '中文', 'emoji😀', 'UPPER']
export const SKILL_NAMES = [
  'Assistant',
  'runner',
  'Name:1',
  '中文技能',
  '😀',
  'with space',
  'x.y',
  ''
]
export const QAPP_NAMES = [
  'demo',
  'Demo',
  'portrait',
  '中文应用',
  'emoji😀',
  'with space',
  'a.b',
  'tool',
  '~tilde',
  'inner'
]

/** Windows refuses these in names; files made directly use the safe spelling, the actions still try the raw one. */
const safe = (name: string): string => name.replace(/[\\/:*?"<>|]/g, '_')

const SCHEME_SUFFIXES = ['.target.json', '.automation.json', '.check.json', '.txt']
const ISO = (rng: Rng): string =>
  `2026-0${rng.range(1, 9)}-${String(rng.range(1, 28)).padStart(2, '0')}T00:00:00.000Z`

const schemeText = (rng: Rng, id: string): string =>
  JSON.stringify(
    {
      id,
      name: `Scheme ${id}`,
      description: '',
      enabled: true,
      files: [],
      createdAt: ISO(rng),
      updatedAt: ISO(rng)
    },
    null,
    2
  )

const historyText = (rng: Rng, id: string): string =>
  JSON.stringify(
    {
      id,
      name: `Target ${id}`,
      schemeId: 'a',
      controlProfileId: 'c',
      userIntent: '',
      stageProfiles: [],
      createdAt: ISO(rng),
      updatedAt: ISO(rng),
      lastRunAt: ISO(rng)
    },
    null,
    2
  )

const skillText = (rng: Rng, id: string, category: string, skillName: string): string =>
  JSON.stringify(
    {
      id,
      category,
      skillName,
      prompt: `prompt of ${id}`,
      type: 'normal',
      apiKey: '',
      description: rng.chance(0.3) ? 'described' : undefined
    },
    null,
    2
  )

export const workflowText = (
  rng: Rng,
  kind: 'api' | 'gui' | 'invalid' | 'text' = 'api'
): string => {
  switch (kind) {
    case 'gui':
      return JSON.stringify(
        {
          last_node_id: 1,
          last_link_id: 1,
          nodes: [
            {
              id: 1,
              type: 'TestNode',
              pos: [0, 0],
              size: { 0: 2, 1: 4 },
              flags: {},
              order: 0,
              mode: 0,
              inputs: [],
              outputs: [],
              properties: {},
              widgets_values: []
            }
          ],
          links: [],
          groups: [],
          config: {},
          extra: {},
          version: 0.4
        },
        null,
        2
      )
    case 'invalid':
      return JSON.stringify({ not: 'a workflow' })
    case 'text':
      return 'this is not json at all'
    default:
      return JSON.stringify(
        {
          [rng.chance(0.5) ? '1' : 'node-1']: {
            class_type: rng.pick(['TestNode', 'LoadVideo', 'SaveVideo', 'Hunyuan3D', 'KSampler']),
            inputs: rng.chance(0.5) ? { image: 'x.png' } : {}
          },
          ...(rng.chance(0.3) ? { __meta: { title: 'v' } } : {})
        },
        null,
        2
      )
  }
}

export const cfgText = (rng: Rng): string =>
  JSON.stringify(
    {
      icon: rng.pick(['', '', 'data:image/png;base64,AAAA']),
      inputs: [],
      ...(rng.chance(0.3) ? { isHidden: true } : {}),
      ...(rng.chance(0.2) ? { hidden: true } : {})
    },
    null,
    2
  )

const manifestText = (rng: Rng, name: string): string => {
  const variant = rng.int(8)
  switch (variant) {
    case 0:
      return JSON.stringify({ name, version: '1.0.0', source: 'builtin' }, null, 2)
    case 1:
      return JSON.stringify(
        { name, version: '2.0.0', source: 'local', author: 'someone', description: 'd' },
        null,
        2
      )
    case 2:
      return JSON.stringify({ name, version: '1.0.0' }, null, 2)
    case 3:
      return JSON.stringify({ name, source: '' }, null, 2)
    case 4:
      return JSON.stringify({ name, source: 'something else' }, null, 2)
    case 5:
      return '{ broken manifest'
    case 6:
      return JSON.stringify([name], null, 2)
    default:
      return '\uFEFF' + JSON.stringify({ name, version: '1.0.0', source: 'local' }, null, 2)
  }
}

const markerText = (rng: Rng): string => {
  switch (rng.int(5)) {
    case 0:
      return JSON.stringify({ keys: rng.some(QAPP_NAMES, 0.4) }, null, 2)
    case 1:
      return '{ broken'
    case 2:
      return JSON.stringify({ keys: 'demo' }, null, 2)
    case 3:
      return '\uFEFF' + JSON.stringify({ keys: ['demo', 3, 'tool'] }, null, 2)
    default:
      return JSON.stringify({ keys: [] }, null, 2)
  }
}

/** The two roots of one round, as a list of folders and files with their text. */
export function generateLayout(rng: Rng): Layout {
  const items: Item[] = []
  const dir = (p: string) => items.push({ kind: 'dir', path: p })
  const file = (p: string, text: string, readOnly = false) =>
    items.push({ kind: 'file', path: p, text, readOnly })

  const maybe = (p: string, probability: number): boolean => {
    if (rng.chance(probability)) {
      dir(p)
      return true
    }
    return false
  }

  // ---- target schemes: the preferred folder and the five legacy ones ----
  const schemeDirs = [
    'data/targetSchemes',
    'file/targetSchemes',
    'file/automationSchemes',
    'data/automationSchemes',
    'file/customChecks',
    'data/customChecks'
  ]
  const schemeIds: string[] = []
  for (const folder of schemeDirs) {
    if (!maybe(folder, folder === 'data/targetSchemes' ? 0.7 : 0.45)) continue
    for (const id of rng.some(IDS.map(safe), 0.35)) {
      const suffix = rng.pick(SCHEME_SUFFIXES)
      const variant = rng.int(7)
      const p = `${folder}/${id}${suffix}`
      switch (variant) {
        case 0:
          dir(p)
          file(`${p}/nested.target.json`, schemeText(rng, `${id}/nested`))
          break
        case 1:
          file(p, '')
          break
        case 2:
          file(p, '{ broken json')
          break
        case 3:
          file(p, JSON.stringify({ name: 'no id here' }, null, 2))
          break
        case 4:
          file(p, '\uFEFF' + schemeText(rng, id), rng.chance(0.15))
          break
        default:
          file(p, schemeText(rng, id), rng.chance(0.15))
          if (suffix === '.target.json') schemeIds.push(id)
      }
    }
    if (rng.chance(0.3)) dir(`${folder}/empty folder`)
    if (rng.chance(0.3)) file(`${folder}/notes.txt`, 'not a scheme')
  }

  // ---- target history ----
  if (maybe('data/targetHistories', 0.5)) {
    for (const id of rng.some(IDS.map(safe), 0.4)) {
      const p = `data/targetHistories/${id}.target-history.json`
      const variant = rng.int(6)
      if (variant === 0) file(p, '{')
      else if (variant === 1) file(p, '')
      else if (variant === 2) file(p, '\uFEFF' + historyText(rng, id))
      else file(p, historyText(rng, id))
    }
    if (rng.chance(0.3)) file('data/targetHistories/other.json', '{}')
  }

  // ---- custom skills ----
  const skillIds: string[] = []
  for (const folder of ['data/customSkills', 'file/customSkills']) {
    if (!maybe(folder, 0.6)) continue
    if (rng.chance(0.6)) {
      const variant = rng.int(5)
      const p = `${folder}/_categories.json`
      if (variant === 0) file(p, JSON.stringify(rng.some(CATEGORIES, 0.5), null, 2))
      else if (variant === 1) file(p, '{ broken')
      else if (variant === 2) file(p, '\uFEFF' + JSON.stringify(['a', 3, ' ', 'b'], null, 2))
      else if (variant === 3) file(p, JSON.stringify({ not: 'an array' }, null, 2))
      else file(p, JSON.stringify([], null, 2))
    }
    for (const id of rng.some(IDS.map(safe), 0.4)) {
      const variant = rng.int(9)
      const category = rng.pick(CATEGORIES)
      const skillName = rng.pick(SKILL_NAMES)
      const flatName = rng.chance(0.5)
        ? `${safe(skillName || id)}.skill.json`
        : `skill_${rng.int(1e6)}.skill.json`
      const sub = rng.pick(['platform', 'a_b', '中文', 'emoji😀', 'UPPER', 'with space'])
      switch (variant) {
        case 0:
          file(`${folder}/${flatName}`, skillText(rng, id, category, skillName))
          skillIds.push(id)
          break
        case 1:
          file(
            `${folder}/${safe(sub)}/${safe(skillName || id)}.skill.json`,
            skillText(rng, id, category, skillName)
          )
          skillIds.push(id)
          break
        case 2:
          file(`${folder}/${flatName}`, '{ broken skill')
          break
        case 3:
          file(`${folder}/${flatName}`, '')
          break
        case 4:
          file(
            `${folder}/${flatName}`,
            '\uFEFF' + skillText(rng, id, category, skillName),
            rng.chance(0.15)
          )
          skillIds.push(id)
          break
        case 5:
          file(`${folder}/${flatName}`, JSON.stringify({ name: 'no id' }, null, 2))
          break
        case 6:
          dir(`${folder}/${flatName}`)
          break
        case 7:
          file(`${folder}/deep/inner/${id}.skill.json`, skillText(rng, id, category, skillName))
          break
        default:
          file(`${folder}/${safe(sub)}/notes.txt`, 'x')
      }
    }
    if (rng.chance(0.4)) dir(`${folder}/empty`)
    if (rng.chance(0.3)) file(`${folder}/readme.md`, '# skills')
  }
  if (rng.chance(0.5)) {
    // Two files with one id: deleting the id removes the first one the listing meets only.
    file(`data/customSkills/a_b/dup.skill.json`, skillText(rng, 'dup', 'a/b', 'dup'))
    file(`data/customSkills/中文/dup.skill.json`, skillText(rng, 'dup', '中文', 'dup'))
    skillIds.push('dup')
  }

  // ---- quick apps: the bundled folder and the writable one ----
  const qappKeys: string[] = []
  const qappNames: string[] = [...QAPP_NAMES]
  const bundle = (folder: string, key: string, withManifest: number) => {
    file(`${folder}/${key}.qacfg.json`, rng.chance(0.1) ? '{ broken cfg' : cfgText(rng))
    file(
      `${folder}/${key}.prompt.json`,
      workflowText(rng, rng.pick(['api', 'api', 'gui', 'invalid', 'text']))
    )
    if (withManifest === 0)
      file(`${folder}/${key}.manifest.json`, manifestText(rng, path.posix.basename(key)))
    else if (withManifest === 1) dir(`${folder}/${key}.manifest.json`)
  }
  let unindexed: string | undefined
  if (maybe('file/qApps', 0.7)) {
    if (rng.chance(0.6)) {
      // Bundled, yet not in the materialization index: the preparation copies it into the
      // writable folder, so a save or delete right after meets a bundle that was not there.
      unindexed = rng.pick(['fresh', '新'])
      file(`file/qApps/${unindexed}.qacfg.json`, cfgText(rng))
      file(`file/qApps/${unindexed}.prompt.json`, workflowText(rng))
      file(
        `file/qApps/${unindexed}.manifest.json`,
        JSON.stringify({ name: unindexed, version: '1.0.0', source: 'builtin' }, null, 2)
      )
      qappKeys.push(unindexed)
    }
    for (const name of rng.some(QAPP_NAMES.map(safe), 0.45)) {
      const variant = rng.int(10)
      switch (variant) {
        case 0:
          bundle('file/qApps', name, rng.int(3))
          qappKeys.push(name)
          break
        case 1:
          file(`file/qApps/${name}.prompt.json`, workflowText(rng))
          break
        case 2:
          file(`file/qApps/${name}.qacfg.json`, cfgText(rng))
          break
        case 3:
          bundle(`file/qApps/${name}`, 'inner', rng.int(3))
          qappKeys.push(`${name}/inner`)
          break
        case 4:
          dir(`file/qApps/${name}`)
          break
        case 5:
          bundle('file/qApps/~builtin', name.replace(/^~/, ''), rng.int(3))
          break
        case 6:
          dir(`file/qApps/${name}.qacfg.json`)
          break
        case 7:
          // Read-only bundled files make every later preparation fail; rare, so the rest is exercised.
          if (rng.chance(0.2)) {
            file(`file/qApps/${name}.prompt.json`, workflowText(rng), true)
            file(`file/qApps/${name}.qacfg.json`, cfgText(rng), true)
          } else {
            bundle('file/qApps', name, rng.int(3))
            qappKeys.push(name)
          }
          break
        case 8:
          bundle(`file/qApps/${name}`, `${name}`, rng.int(3))
          break
        default:
          file(`file/qApps/${name}.txt`, 'x')
      }
    }
    if (rng.chance(0.4)) dir('file/qApps/empty folder')
  }
  if (maybe('data/qApps', 0.7)) {
    for (const name of rng.some(QAPP_NAMES.map(safe), 0.4)) {
      const variant = rng.int(8)
      switch (variant) {
        case 0:
        case 1:
          bundle('data/qApps', name, rng.int(3))
          qappKeys.push(name)
          break
        case 2:
          dir(`data/qApps/${name}`)
          file(`data/qApps/${name}/readme.txt`, 'folder app')
          bundle(`data/qApps/${name}`, 'tool', rng.int(3))
          qappKeys.push(`${name}/tool`)
          break
        case 3:
          file(`data/qApps/${name}.prompt.json`, workflowText(rng))
          break
        case 4:
          file(`data/qApps/${name}.qacfg.json`, cfgText(rng))
          break
        case 5:
          bundle(`data/qApps/中文`, name, rng.int(3))
          qappKeys.push(`中文/${name}`)
          break
        case 6:
          file(`data/qApps/${name}.manifest.json`, manifestText(rng, name))
          break
        default:
          file(`data/qApps/${name}.txt`, 'x')
      }
    }
    const marker = rng.int(4)
    if (unindexed)
      file('data/.qapps-bundled-index.json', JSON.stringify({ keys: ['demo', 'tool'] }, null, 2))
    else if (marker === 0) file('data/.qapps-bundled-index.json', markerText(rng))
    else if (marker === 1) dir('data/.qapps-bundled-index.json')
    if (rng.chance(0.6)) {
      // A folder and a flat bundle of one name: the old delete removes the folder only.
      const both = rng.pick(['demo', 'Demo', 'tool', 'inner'])
      bundle('data/qApps', both, 0)
      dir(`data/qApps/${both}`)
      bundle(`data/qApps/${both}`, 'tool', 0)
      qappKeys.push(both, `${both}/tool`)
    }
  }
  if (unindexed && !items.some((item) => item.path === 'data/.qapps-bundled-index.json')) {
    file('data/.qapps-bundled-index.json', JSON.stringify({ keys: ['demo', 'tool'] }, null, 2))
  }

  return {
    items,
    ids: [...new Set([...IDS, ...schemeIds])],
    skillIds: [...new Set([...IDS, ...skillIds])],
    qappKeys: [...new Set([...qappKeys, ...qappNames])],
    qappNames
  }
}
