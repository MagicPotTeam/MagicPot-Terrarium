/**
 * The stores against the old classes, on real temporary folders: the same scenarios run through
 * TargetSchemeFSCli / CustomSkillFSCli / QAppFSCli and through the stores in the `rust` engine,
 * and the answers, the errors and every file left on disk must be the same. The host on the other
 * end of the stores is the TypeScript reference (packages/magicpot-host/differential/referenceHost)
 * until the real program is built; when the program is at its place the scenarios run against it
 * too, and MAGICPOT_REQUIRE_RUST_HOST=1 makes its absence a failure instead of a skip.
 */
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
vi.mock('../config/config', () => ({ getConfig: vi.fn() }))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: vi.fn() }))

const hostState = vi.hoisted(() => ({ client: undefined as unknown }))
vi.mock('./rustHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rustHost')>()
  return { ...actual, getRustHostClient: () => hostState.client ?? actual.getRustHostClient() }
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config, type CustomSkill } from '@shared/config/config'
import { DEFAULT_BUILD_ENV, type BuildEnv } from '@shared/config/buildEnv'
import type { TargetScheme } from '@shared/targetScheme'
import type { TargetHistoryEntry } from '@shared/targetHistory'
import type { QAppCfg } from '@shared/qApp/cfgTypes'
import type { Workflow } from '@shared/comfy/types'
import type { QAppMenuItem } from '@shared/api/svcQApp'
import {
  RustHostLostError,
  RustHostMethodError,
  RustHostUnavailableError,
  type RustHostClient
} from './types'
import { closeRustHost, resetRustHostForTest, setRustHostOptionsForTest } from './rustHost'
import { rustHostProgramCandidates } from './hostProcess'
import { resolveWindowsCommandJobHelper } from '../magicAgentPlatform2/toolHost/windowsJobObjectConfinement'
import { TargetSchemeFSCli } from '../targetScheme/fs'
import { TargetSchemeStore } from '../targetScheme/store'
import { CustomSkillFSCli } from '../customSkill/fs'
import { CustomSkillStore } from '../customSkill/store'
import { QAppFSCli } from '../qApp/fs'
import { QAppStore } from '../qApp/store'
import { ReferenceHost } from '../../../../magicpot-host/differential/stores/referenceHost'

const ENGINE_ENV = 'MAGICPOT_RUST_HOST_ENGINE'
const config = DEFAULT_CONFIG as Config
const roots: string[] = []

async function tempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'magicpot-rust-host-'))
  roots.push(root)
  return root
}

function buildEnvFor(root: string): BuildEnv {
  return {
    ...DEFAULT_BUILD_ENV,
    env: { ...DEFAULT_BUILD_ENV.env, build: 'prod', packageVersion: 'test' },
    pathMap: { resources: root, file: path.join(root, 'file'), data: path.join(root, 'data') }
  }
}

async function withEngine<T>(engine: 'rust' | 'ts', run: () => Promise<T>): Promise<T> {
  const previous = process.env[ENGINE_ENV]
  process.env[ENGINE_ENV] = engine
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env[ENGINE_ENV]
    else process.env[ENGINE_ENV] = previous
  }
}

/** Every file and folder under a root, by relative name, with type and bytes. */
type Tree = Array<[string, string, string]>
async function snapshot(root: string): Promise<Tree> {
  const entries: Tree = []
  const walk = async (dir: string, relative: string): Promise<void> => {
    const dirents = await fs.readdir(dir, { withFileTypes: true })
    for (const dirent of dirents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      // A leftover transaction file carries the other side's time in its name; compare the spelling.
      const name = dirent.name.replace(/\.magicpot-\d+-\d+-\d+(\.(tmp|bak))$/, '.magicpot-*$1')
      const rel = relative ? `${relative}/${name}` : name
      if (dirent.isDirectory()) {
        entries.push([rel, 'dir', ''])
        await walk(path.join(dir, dirent.name), rel)
      } else if (dirent.isFile()) {
        const bytes = await fs.readFile(path.join(dir, dirent.name))
        entries.push([rel, 'file', bytes.toString('latin1')])
      } else {
        entries.push([rel, 'other', ''])
      }
    }
  }
  await walk(root, '')
  return entries
}

type ErrorFacts = { name: string; code?: string; syscall?: string; message: string }

/** What the old implementation's error says, with the root replaced so two folders compare. */
function factsOf(error: unknown, root: string): ErrorFacts {
  const err = error as NodeJS.ErrnoException
  return {
    name: err?.name ?? String(error),
    ...(typeof err?.code === 'string' ? { code: err.code } : {}),
    ...(typeof err?.syscall === 'string' ? { syscall: err.syscall } : {}),
    message: String(err?.message ?? error)
      .split(root)
      .join('<root>')
  }
}

/** The answer with the root replaced, so results that carry paths still compare. */
function plain<T>(value: T, root: string): T {
  const text = JSON.stringify(value)
  return text === undefined ? value : (JSON.parse(text.split(root).join('<root>')) as T)
}

type Outcome = { ok: true; value: unknown } | { ok: false; error: ErrorFacts }

async function outcome(root: string, run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: plain(await run(), root) }
  } catch (error) {
    return { ok: false, error: factsOf(error, root) }
  }
}

type Host = {
  name: string
  /** Connects to the host for the tree under `env`; `answers` tells what it answered, when known. */
  connect: (env: BuildEnv) => { client: RustHostClient | undefined; answers?: HostAnswers }
}
type HostAnswers = () => Array<{ method: string; outcome: string; note?: string }>

/**
 * Runs the same scenario twice on two equal fresh trees: once on the old class, once on the store
 * with the `rust` engine. Both outcomes and both trees must agree.
 */
/** The old class and the store of one service. */
type Apis<S> = { old: (env: BuildEnv) => S; next: (env: BuildEnv) => S }

async function agree<S>(
  host: Host,
  label: string,
  apis: Apis<S>,
  setup: (root: string, env: BuildEnv) => Promise<void>,
  run: (api: S) => Promise<unknown>,
  /**
   * `invalidKey`: a key the old code refuses comes back as bad-request and is redone by the old
   * class, by design. `migration`: the whole-folder migration of the custom skills is left to the
   * old class (the host answers unsupported), the one method that may be refused.
   */
  options: { invalidKey?: boolean; migration?: boolean } = {}
): Promise<void> {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const warns = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const oldRoot = await tempRoot()
    const newRoot = await tempRoot()
    const oldEnv = buildEnvFor(oldRoot)
    const newEnv = buildEnvFor(newRoot)
    await setup(oldRoot, oldEnv)
    await setup(newRoot, newEnv)
    const connection = host.connect(newEnv)
    hostState.client = connection.client
    const oldOutcome = await outcome(oldRoot, () => run(apis.old(oldEnv)))
    const newOutcome = await outcome(newRoot, () =>
      withEngine('rust', () => run(apis.next(newEnv)))
    )
    expect(newOutcome, label).toEqual(oldOutcome)
    expect(await snapshot(newRoot), label).toEqual(await snapshot(oldRoot))
    // The stores must have done the work through the host: a bad request or an unsupported method
    // makes the engine fall back to the old class, which would agree without proving anything.
    if (connection.answers) {
      const answers = connection.answers()
      expect(answers.length, `${label}: host calls`).toBeGreaterThan(0)
      const fallbacks = answers.filter((a) =>
        /^(error:(bad-request|unsupported|too-large)|lost|failed)$/.test(a.outcome)
      )
      if (options.migration) {
        expect(
          fallbacks.filter(
            (a) => !(a.outcome === 'error:unsupported' && a.method.startsWith('customSkill.'))
          ),
          `${label}: fallbacks`
        ).toEqual([])
      } else if (options.invalidKey) {
        // Only the invalid key may have been refused; a method the host does not know is a bug.
        expect(
          fallbacks.map((a) => a.outcome),
          `${label}: fallbacks`
        ).not.toContain('error:unsupported')
        expect(
          fallbacks.filter((a) => a.outcome !== 'error:bad-request'),
          `${label}: fallbacks`
        ).toEqual([])
      } else {
        expect(fallbacks, `${label}: fallbacks`).toEqual([])
      }
    }
  } finally {
    errors.mockRestore()
    warns.mockRestore()
    hostState.client = undefined
  }
}

// ---- fixtures ----

const scheme = (id: string, name: string, updatedAt: string): TargetScheme => ({
  id,
  name,
  description: '',
  enabled: true,
  files: [],
  createdAt: updatedAt,
  updatedAt
})

const history = (id: string, name: string, lastRunAt: string): TargetHistoryEntry => ({
  id,
  name,
  schemeId: 'scheme-1',
  controlProfileId: 'control-1',
  userIntent: '',
  stageProfiles: [],
  createdAt: lastRunAt,
  updatedAt: lastRunAt,
  lastRunAt
})

const skill = (id: string, category: string | undefined, skillName?: string): CustomSkill =>
  ({
    id,
    category,
    skillName,
    prompt: `prompt of ${id}`,
    type: 'normal',
    apiKey: ''
  }) as CustomSkill

const workflow = (classType = 'TestNode'): Workflow => ({
  node1: { class_type: classType, inputs: {} }
})
const qappCfg = (icon = ''): QAppCfg => ({ icon, inputs: [] })

async function write(dir: string, name: string, content: string | object): Promise<void> {
  await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true })
  await fs.writeFile(
    path.join(dir, name),
    typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    'utf8'
  )
}

async function bundle(
  dir: string,
  key: string,
  options: { cfg?: unknown; workflow?: unknown; manifest?: unknown } = {}
): Promise<void> {
  await write(dir, `${key}.qacfg.json`, options.cfg ?? qappCfg())
  await write(dir, `${key}.prompt.json`, options.workflow ?? workflow())
  if (options.manifest !== null) {
    await write(
      dir,
      `${key}.manifest.json`,
      options.manifest ?? {
        name: path.posix.basename(key),
        version: '1.0.0',
        source: 'local'
      }
    )
  }
}

const itemKeys = (items: QAppMenuItem[]): string[] =>
  items.map((item) =>
    item.isDirectory ? `${item.key}/[${itemKeys(item.children ?? []).join(',')}]` : item.key
  )

// ---- hosts ----

// The program under test: the one MAGICPOT_RUST_HOST_PROGRAM names (verified like the bridge
// verifies it, by its .sha256 beside it), else the bridge's own candidates.
const programCandidates = [
  process.env.MAGICPOT_RUST_HOST_PROGRAM,
  ...rustHostProgramCandidates(false)
].filter((candidate): candidate is string => Boolean(candidate))
const program = resolveWindowsCommandJobHelper(programCandidates)
if (program) setRustHostOptionsForTest({ candidates: () => programCandidates, waitForStart: true })
const hosts: Host[] = [
  {
    name: 'reference host',
    connect: (env) => {
      const reference = new ReferenceHost(config, env)
      return { client: reference.client(), answers: () => reference.answers }
    }
  }
]
if (program) hosts.push({ name: 'program', connect: () => ({ client: undefined }) })

// The bridge asks the host only on Windows. The reference host is TypeScript and runs anywhere,
// so that is what this file says it is: on another system the stores would silently run the old
// classes on both sides and prove nothing.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeAll(() => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' })
})
afterAll(async () => {
  Object.defineProperty(process, 'platform', realPlatform)
  await closeRustHost()
  await resetRustHostForTest()
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(async () => {
  hostState.client = undefined
  vi.restoreAllMocks()
  // The program's faults are counted over the run; a test must not inherit the last one's.
  if (program) await resetRustHostForTest()
  if (program)
    setRustHostOptionsForTest({ candidates: () => programCandidates, waitForStart: true })
})

if (!program && process.env.MAGICPOT_REQUIRE_RUST_HOST === '1') {
  describe('the Rust host program', () => {
    it('is at its place when MAGICPOT_REQUIRE_RUST_HOST=1', () => {
      expect(program, programCandidates.join(', ')).toBeTruthy()
    })
  })
}

for (const host of hosts) {
  describe(`${host.name}: the stores agree with the old classes`, () => {
    describe('target schemes', () => {
      type Api = TargetSchemeFSCli | TargetSchemeStore
      const check = (
        label: string,
        setup: (root: string, env: BuildEnv) => Promise<void>,
        run: (api: Api) => Promise<unknown>,
        options?: { invalidKey?: boolean; migration?: boolean }
      ) =>
        agree(
          host,
          label,
          {
            old: (env): Api => new TargetSchemeFSCli(config, env),
            next: (env): Api => new TargetSchemeStore(config, env)
          },
          setup,
          run,
          options
        )

      it('lists an empty store and creates the directories', async () => {
        await check(
          'empty',
          async () => {},
          (api) => api.listSchemes()
        )
      })

      it('merges legacy directories, renames legacy suffixes and skips what it cannot read', async () => {
        const setup = async (root: string, env: BuildEnv): Promise<void> => {
          await write(
            env.pathMap.data,
            'automationSchemes/old.check.json',
            scheme('old', 'Old', '2026-01-01T00:00:00.000Z')
          )
          await write(
            env.pathMap.file,
            'automationSchemes/other.automation.json',
            scheme('other', 'Other', '2026-01-02T00:00:00.000Z')
          )
          await write(
            env.pathMap.file,
            'customChecks/clash.check.json',
            scheme('clash', 'Legacy clash', '2026-01-03T00:00:00.000Z')
          )
          await write(
            env.pathMap.data,
            'targetSchemes/clash.target.json',
            scheme('clash', 'Kept', '2026-01-03T00:00:00.000Z')
          )
          await write(env.pathMap.data, 'targetSchemes/broken.target.json', '{not json')
          await write(
            env.pathMap.data,
            'targetSchemes/bom.target.json',
            '\uFEFF' + JSON.stringify(scheme('bom', 'Bom', '2026-01-04T00:00:00.000Z'))
          )
          await write(
            env.pathMap.data,
            'targetSchemes/noid.target.json',
            JSON.stringify({ name: 'no id' })
          )
          await write(env.pathMap.data, 'targetSchemes/notes.txt', 'x')
          await fs.mkdir(path.join(env.pathMap.data, 'targetSchemes', 'folder.target.json'), {
            recursive: true
          })
          await write(
            env.pathMap.data,
            'targetSchemes/folder.target.json/inner.target.json',
            scheme('inner', 'Inner', '2026-01-05T00:00:00.000Z')
          )
        }
        await check('legacy', setup, (api) => api.listSchemes())
      })

      it('saves over a legacy name and deletes every spelling', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await write(
            env.pathMap.data,
            'targetSchemes/keep.check.json',
            scheme('keep', 'Old', '2026-01-01T00:00:00.000Z')
          )
          await write(
            env.pathMap.data,
            'targetSchemes/gone.target.json',
            scheme('gone', 'Gone', '2026-01-01T00:00:00.000Z')
          )
          await write(
            env.pathMap.data,
            'automationSchemes/gone.automation.json',
            scheme('gone', 'Stale', '2025-01-01T00:00:00.000Z')
          )
        }
        await check('save+delete', setup, async (api) => {
          await api.saveScheme(scheme('keep', 'Kept', '2026-02-01T00:00:00.000Z'))
          await api.saveScheme(scheme('a/b:c', 'Safe', '2026-02-02T00:00:00.000Z'))
          const listed = await api.listSchemes()
          await api.deleteScheme('gone')
          return { listed, after: await api.listSchemes() }
        })
      })

      it('fails the same way when the target is a folder', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await fs.mkdir(path.join(env.pathMap.data, 'targetSchemes', 'blocked.target.json'), {
            recursive: true
          })
        }
        await check('blocked', setup, (api) =>
          api.saveScheme(scheme('blocked', 'Blocked', '2026-01-01T00:00:00.000Z'))
        )
      })

      it('keeps history targets by time and name', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await write(
            env.pathMap.data,
            'targetHistories/h1.target-history.json',
            history('h1', 'A', '2026-01-01T00:00:00.000Z')
          )
          await write(env.pathMap.data, 'targetHistories/bad.target-history.json', '{')
          await write(env.pathMap.data, 'targetHistories/other.json', '{}')
        }
        await check('history', setup, async (api) => {
          await api.saveHistoryTarget(history('h2', 'B', '2026-03-01T00:00:00.000Z'))
          await api.saveHistoryTarget(history('x y/z', 'C', '2026-02-01T00:00:00.000Z'))
          const listed = await api.listHistoryTargets()
          await api.deleteHistoryTarget('h1')
          return { listed, after: await api.listHistoryTargets() }
        })
      })
    })

    describe('custom skills', () => {
      type Api = CustomSkillFSCli | CustomSkillStore
      const check = (
        label: string,
        setup: (root: string, env: BuildEnv) => Promise<void>,
        run: (api: Api) => Promise<unknown>,
        options?: { invalidKey?: boolean; migration?: boolean }
      ) =>
        agree(
          host,
          label,
          {
            old: (env): Api => new CustomSkillFSCli(config, env),
            next: (env): Api => new CustomSkillStore(config, env)
          },
          setup,
          run,
          options
        )

      it('copies the legacy directory when the store is empty, then lists', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await write(
            env.pathMap.file,
            'customSkills/tagging-assistant.skill.json',
            skill('s1', 'tagging', 'Tagging Assistant')
          )
          await write(env.pathMap.file, 'customSkills/_categories.json', ['tagging'])
        }
        await check('legacy copy', setup, (api) => api.listSkills(), { migration: true })
      })

      it('lists flat files, folders and categories, migrating skill_ names', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await write(
            env.pathMap.data,
            'customSkills/skill_1720000000000.skill.json',
            skill('m1', 'tagging', 'Migrated')
          )
          await write(env.pathMap.data, 'customSkills/plain.skill.json', skill('p1', undefined, ''))
          await write(env.pathMap.data, 'customSkills/broken.skill.json', '{')
          await write(
            env.pathMap.data,
            'customSkills/\uFEFFbom.skill.json',
            '\uFEFF' + JSON.stringify(skill('b1', 'bom', 'Bom'))
          )
          await write(
            env.pathMap.data,
            'customSkills/platform/runner.skill.json',
            skill('r1', ' platform ', 'Runner')
          )
          await write(env.pathMap.data, 'customSkills/platform/notes.txt', 'x')
          await write(env.pathMap.data, 'customSkills/empty/keep.txt', 'x')
          await write(env.pathMap.data, 'customSkills/_categories.json', [
            'platform',
            ' ',
            3,
            'gone'
          ])
        }
        await check('mixed', setup, (api) => api.listSkills())
      })

      it('saves into a category folder with sanitized names, deletes, batch saves', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await write(env.pathMap.data, 'customSkills/_categories.json', ['a'])
          await write(env.pathMap.data, 'customSkills/old.skill.json', skill('old', 'a', 'Old'))
          await write(
            env.pathMap.data,
            'customSkills/a/keep.skill.json',
            skill('keep', 'a', 'Keep')
          )
        }
        await check('writes', setup, async (api) => {
          await api.saveSkill(skill('new', ' a/b ', ' Name:1 '))
          await api.saveSkill(skill('noname', '', undefined))
          const listed = await api.listSkills()
          await api.deleteSkill('keep')
          await api.deleteSkill('missing')
          await api.batchSave(
            [skill('batch', 'cat', 'Batch'), skill('', 'x', 'No id')],
            ['cat', ' a/b ']
          )
          return { listed, after: await api.listSkills() }
        })
      })
    })

    describe('quick apps', () => {
      type Api = QAppFSCli | QAppStore
      const check = (
        label: string,
        setup: (root: string, env: BuildEnv) => Promise<void>,
        run: (api: Api) => Promise<unknown>,
        options?: { invalidKey?: boolean; migration?: boolean }
      ) =>
        agree(
          host,
          label,
          {
            old: (env): Api => new QAppFSCli(config, env),
            next: (env): Api => new QAppStore(config, env)
          },
          setup,
          run,
          options
        )

      it('lists an empty store and prepares the bundled folder', async () => {
        await check(
          'empty',
          async () => {},
          async (api) => ({ items: itemKeys(await api.listQAppKeys()) })
        )
      })

      it('materializes bundled apps, migrates legacy ones and builds the tree', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          const builtin = path.join(env.pathMap.file, 'qApps')
          await bundle(builtin, 'bundled', {
            manifest: { name: 'Bundled', version: '1.0.0', source: 'builtin' }
          })
          await bundle(builtin, 'legacy', {
            manifest: { name: 'Legacy', version: '1.0.0', source: 'local' }
          })
          await bundle(builtin, 'nomani', { manifest: null })
          await write(builtin, 'orphan.prompt.json', workflow())
          await write(builtin, 'orphan2.qacfg.json', qappCfg())
          await bundle(builtin, 'tools/inner')
          await fs.mkdir(path.join(builtin, 'tools', 'empty'), { recursive: true })
          await bundle(builtin, 'broken', { cfg: '{' })
          await bundle(builtin, 'hidden', { cfg: { ...qappCfg(), isHidden: true, icon: 'data:x' } })
          await write(env.pathMap.data, 'qApps/only/manifest.qacfg.json', qappCfg())
          await write(env.pathMap.data, 'qApps/only/manifest.prompt.json', workflow())
          await write(env.pathMap.data, 'qApps/only/manifest.manifest.json', '{')
          await write(env.pathMap.data, '.qapps-bundled-index.json', { keys: ['bundled'] })
        }
        await check('bundled', setup, async (api) => ({ items: await api.listQAppKeys() }))
      })

      it('reads an app, its manifest and its failures', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await bundle(env.pathMap.data + '/qApps', 'demo', {
            manifest: {
              name: 'Demo',
              version: '9.9.9',
              description: 'd',
              category: 'video',
              source: 'local'
            }
          })
          await bundle(env.pathMap.data + '/qApps', 'gui', {
            workflow: { version: 0.4, nodes: [], links: [] } as unknown
          })
          await write(env.pathMap.data, 'qApps/nomani.qacfg.json', qappCfg())
          await write(env.pathMap.data, 'qApps/nomani.prompt.json', workflow())
          await write(env.pathMap.data, 'qApps/badcfg.qacfg.json', '{')
          await write(env.pathMap.data, 'qApps/badcfg.prompt.json', workflow())
          await fs.mkdir(path.join(env.pathMap.data, 'qApps', 'cfgdir.qacfg.json'), {
            recursive: true
          })
          await write(env.pathMap.data, 'qApps/cfgdir.prompt.json', workflow())
        }
        await check(
          'get',
          setup,
          async (api) => {
            const results: unknown[] = []
            for (const key of [
              'demo',
              'gui',
              'nomani',
              'badcfg',
              'cfgdir',
              'missing',
              'a\\b',
              '../x'
            ]) {
              results.push(
                await api.getQApp(key).then(
                  (value) => ({ value }),
                  (error: unknown) => ({ error: String(error) })
                )
              )
            }
            return results
          },
          { invalidKey: true }
        )
      })

      it('saves atomically, keeps the manifest and cleans up', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await bundle(env.pathMap.data + '/qApps', 'demo', {
            manifest: { name: 'Demo', version: '9.9.9', author: 'a', source: 'local' }
          })
          await write(env.pathMap.data, 'qApps/nomani.qacfg.json', qappCfg())
          await write(env.pathMap.data, 'qApps/nomani.prompt.json', workflow())
        }
        await check('save', setup, async (api) => {
          await api.saveQApp('demo', qappCfg('i1'), workflow('W1'), { description: 'new' })
          await api.saveQApp('nomani', qappCfg(), workflow())
          await api.saveQApp('deep/new one', qappCfg(), workflow(), { name: 'Deep' })
          return { items: await api.listQAppKeys() }
        })
      })

      it('deletes bundles and folders, or says not found', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await bundle(env.pathMap.data + '/qApps', 'flat')
          await bundle(env.pathMap.data + '/qApps', 'tools/tool')
          await bundle(path.join(env.pathMap.file, 'qApps'), 'builtinonly', {
            manifest: { name: 'B', version: '1', source: 'builtin' }
          })
        }
        await check(
          'delete',
          setup,
          async (api) => {
            const results: unknown[] = []
            await api.deleteQApp('flat')
            await api.deleteQApp('tools')
            results.push(
              await api.deleteQApp('missing').then(
                () => 'deleted',
                (error: unknown) => String(error)
              )
            )
            results.push(
              await api.deleteQApp('../x').then(
                () => 'deleted',
                (error: unknown) => String(error)
              )
            )
            return { results, items: await api.listQAppKeys() }
          },
          { invalidKey: true }
        )
      })

      it('renames flat bundles, folders and case, or refuses', async () => {
        const setup = async (_root: string, env: BuildEnv): Promise<void> => {
          await bundle(env.pathMap.data + '/qApps', 'portrait', {
            manifest: { name: 'portrait', version: '1', source: 'local' }
          })
          await bundle(env.pathMap.data + '/qApps', 'other')
          await bundle(env.pathMap.data + '/qApps', 'tools/tool')
        }
        await check('rename', setup, async (api) => {
          const results: unknown[] = []
          results.push(
            await api.renameQApp('portrait', 'Portrait').then(
              (v) => ({ v }),
              (error: unknown) => ({ error: String(error) })
            )
          )
          results.push(
            await api.renameQApp('Portrait', 'other').then(
              (v) => ({ v }),
              (error: unknown) => ({ error: String(error) })
            )
          )
          results.push(
            await api.renameQApp('tools', 'kit').then(
              (v) => ({ v }),
              (error: unknown) => ({ error: String(error) })
            )
          )
          results.push(
            await api.renameQApp('~x', 'y').then(
              (v) => ({ v }),
              (error: unknown) => ({ error: String(error) })
            )
          )
          results.push(
            await api.renameQApp('other', 'a/b').then(
              (v) => ({ v }),
              (error: unknown) => ({ error: String(error) })
            )
          )
          results.push(
            await api.renameQApp('missing', 'y').then(
              (v) => ({ v }),
              (error: unknown) => ({ error: String(error) })
            )
          )
          return { results, items: itemKeys(await api.listQAppKeys()) }
        })
      })
    })
  })
}

// ---- a process lost at a scripted point ----

/** What a scripted host does with a method: answers, or throws to report the process lost. */
type Script = (
  inner: RustHostClient,
  params: Readonly<Record<string, unknown>>,
  onPart?: (value: unknown) => void
) => Promise<unknown>

/**
 * The store against the old class with a host of the test's own making, built on the reference
 * host: the methods of the scripts go to them, every other method to the reference. Both outcomes
 * and both trees must agree; what the host was asked is returned.
 */
async function scripted<S>(
  label: string,
  apis: Apis<S>,
  setup: (root: string, env: BuildEnv) => Promise<void>,
  scripts: Record<string, Script>,
  run: (api: S) => Promise<unknown>
): Promise<{ asked: string[]; newRoot: string; tree: Tree; newOutcome: Outcome }> {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const warns = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const oldRoot = await tempRoot()
    const newRoot = await tempRoot()
    const oldEnv = buildEnvFor(oldRoot)
    const newEnv = buildEnvFor(newRoot)
    await setup(oldRoot, oldEnv)
    await setup(newRoot, newEnv)
    const asked: string[] = []
    hostState.client = scriptedClient(
      new ReferenceHost(config, newEnv).client() as RustHostClient,
      scripts,
      asked
    )
    const oldOutcome = await outcome(oldRoot, () => run(apis.old(oldEnv)))
    const newOutcome = await outcome(newRoot, () =>
      withEngine('rust', () => run(apis.next(newEnv)))
    )
    expect(newOutcome, `${label}: outcome`).toEqual(oldOutcome)
    const tree = await snapshot(newRoot)
    expect(tree, `${label}: tree`).toEqual(await snapshot(oldRoot))
    return { asked, newRoot, tree, newOutcome }
  } finally {
    errors.mockRestore()
    warns.mockRestore()
    hostState.client = undefined
    vi.restoreAllMocks()
  }
}

/** The client of a scripted host: a script answers its method, the reference host the others. */
function scriptedClient(
  inner: RustHostClient,
  scripts: Record<string, Script>,
  asked: string[]
): RustHostClient {
  return {
    call: async (method, params, onPart) => {
      asked.push(method)
      const script = scripts[method]
      return script ? script(inner, params, onPart) : inner.call(method, params, onPart)
    }
  }
}

/** The usual script: the reference host does the method's work, then the process is lost. */
const lostAfter =
  (method: string, before: Script = (_inner, params) => _inner.call(method, params)): Script =>
  async (inner, params) => {
    await before(inner, params)
    throw new RustHostLostError()
  }

const qappApis: Apis<QAppFSCli | QAppStore> = {
  old: (env) => new QAppFSCli(config, env),
  next: (env) => new QAppStore(config, env)
}
const skillApis: Apis<CustomSkillFSCli | CustomSkillStore> = {
  old: (env) => new CustomSkillFSCli(config, env),
  next: (env) => new CustomSkillStore(config, env)
}

const oldCfg = JSON.stringify({ icon: 'old', inputs: [] }, null, 2)
const oldWorkflow = JSON.stringify(workflow('OldNode'), null, 2)
const oldManifest = JSON.stringify({ name: 'demo', version: '1', source: 'local' }, null, 2)
const newCfg = { icon: 'new', inputs: [] } as QAppCfg
const newWorkflow = workflow('NewNode')

/**
 * The tree's files by name and text, the short way to say what is left on disk; the marker the
 * preparation of the bundled apps writes is left out.
 */
const filesOf = (tree: Tree): string[] =>
  tree
    .filter(([name, kind]) => kind === 'file' && !name.includes('.qapps-bundled-index'))
    .map(([name, , text]) => `${name}=${text}`)

/** A `rename` that refuses some destination, as a full disk or a lock would. */
function refuseRename(destination: (to: string) => boolean): () => void {
  const rename = fs.rename.bind(fs)
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to, ...rest) => {
    if (destination(String(to))) {
      throw Object.assign(new Error(`EACCES: permission denied, rename '${from}' -> '${to}'`), {
        code: 'EACCES',
        syscall: 'rename'
      })
    }
    return (rename as (...a: unknown[]) => Promise<void>)(from, to, ...rest)
  })
  return () => spy.mockRestore()
}

/** A `writeFile` that runs out of space for the staged files of the old class's transactions. */
function refuseStagedWrites(): () => void {
  const writeFile = fs.writeFile.bind(fs)
  const spy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, ...rest) => {
    if (/\.json\.magicpot-\d+-\d+-\d+\.tmp$/.test(String(file))) {
      throw Object.assign(new Error(`ENOSPC: no space left on device, write '${String(file)}'`), {
        code: 'ENOSPC',
        syscall: 'write'
      })
    }
    return (writeFile as (...a: unknown[]) => Promise<void>)(file, data, ...rest)
  })
  return () => spy.mockRestore()
}

/** A store tree with a saved app. */
async function savedApp(_root: string, env: BuildEnv): Promise<void> {
  await write(env.pathMap.data, 'qApps/demo.qacfg.json', oldCfg)
  await write(env.pathMap.data, 'qApps/demo.prompt.json', oldWorkflow)
  await write(env.pathMap.data, 'qApps/demo.manifest.json', oldManifest)
}

/**
 * The host's write as far as a kill caught it: everything moved aside, one new file staged. The
 * manifest is answered as the file has it, so the preparation is not what stands in the way.
 */
// Bound before any test spies on the module, so the script's own staging write is not refused.
const realWriteFile = fs.writeFile.bind(fs)
const interruptedSave: Record<string, Script> = {
  'qapp.readManifest': async () => ({ manifest: oldManifest }),
  'qapp.write': lostAfter('qapp.write', async (_inner, params) => {
    const { writableDir } = params.storage as { writableDir: string }
    const files = params.files as { cfg: string }
    const suffix = params.suffix as string
    const base = path.join(writableDir, String(params.key))
    for (const ext of ['qacfg', 'prompt', 'manifest']) {
      await fs.rename(`${base}.${ext}.json`, `${base}.${ext}.json${suffix}.bak`)
    }
    await realWriteFile(`${base}.qacfg.json${suffix}.tmp`, files.cfg)
  })
}

describe('a process lost while writing (scripted)', () => {
  it('saves with the old class after a lost write, and keeps the old bundle when that fails too', async () => {
    const restore = refuseStagedWrites()
    try {
      const asked: string[] = []
      const root = await tempRoot()
      const env = buildEnvFor(root)
      await savedApp(root, env)
      hostState.client = scriptedClient(
        new ReferenceHost(config, env).client() as RustHostClient,
        interruptedSave,
        asked
      )
      const result = await outcome(root, () =>
        withEngine('rust', () => new QAppStore(config, env).saveQApp('demo', newCfg, newWorkflow))
      )
      expect(asked).toEqual(['qapp.readManifest', 'qapp.write'])
      if (result.ok) throw new Error('the old class fails too')
      expect(result.error.code).toBe('ENOSPC')
      // Settled first, then saved the old way: the old way failing leaves every file as it was.
      expect(filesOf(await snapshot(root))).toEqual([
        'data/qApps/demo.manifest.json=' + oldManifest,
        'data/qApps/demo.prompt.json=' + oldWorkflow,
        'data/qApps/demo.qacfg.json=' + oldCfg
      ])
    } finally {
      restore()
    }
  })

  it('keeps a backup it could not put back, and still fails', async () => {
    let refused = false
    const unrefuseRename = refuseRename((to) => {
      if (!refused && to.endsWith('demo.qacfg.json')) {
        refused = true
        return true
      }
      return false
    })
    const unrefuseWrites = refuseStagedWrites()
    try {
      const asked: string[] = []
      const root = await tempRoot()
      const env = buildEnvFor(root)
      await savedApp(root, env)
      hostState.client = scriptedClient(
        new ReferenceHost(config, env).client() as RustHostClient,
        interruptedSave,
        asked
      )
      const result = await outcome(root, () =>
        withEngine('rust', () => new QAppStore(config, env).saveQApp('demo', newCfg, newWorkflow))
      )
      expect(refused, 'the backup was put back').toBe(true)
      if (result.ok) throw new Error('the old class fails too')
      expect(result.error.code).toBe('ENOSPC')
      // The file that could not be put back is only in its backup, which stays for that reason.
      expect(filesOf(await snapshot(root))).toEqual([
        'data/qApps/demo.manifest.json=' + oldManifest,
        'data/qApps/demo.prompt.json=' + oldWorkflow,
        'data/qApps/demo.qacfg.json.magicpot-*.bak=' + oldCfg
      ])
    } finally {
      unrefuseRename()
      unrefuseWrites()
    }
  })

  it('saves on with the old class after a lost write when the old class manages, and removes the backup', async () => {
    let refused = false
    const unrefuseRename = refuseRename((to) => {
      if (!refused && to.endsWith('demo.qacfg.json')) {
        refused = true
        return true
      }
      return false
    })
    try {
      const asked: string[] = []
      const root = await tempRoot()
      const env = buildEnvFor(root)
      await savedApp(root, env)
      hostState.client = scriptedClient(
        new ReferenceHost(config, env).client() as RustHostClient,
        interruptedSave,
        asked
      )
      const result = await outcome(root, () =>
        withEngine('rust', () => new QAppStore(config, env).saveQApp('demo', newCfg, newWorkflow))
      )
      expect(refused, 'the backup was put back').toBe(true)
      expect(result, 'the old class saves').toEqual({ ok: true, value: undefined })
      // The backup that could not be put back goes once the old class has saved over the file.
      const names = filesOf(await snapshot(root)).map((name) => name.split('=')[0])
      expect(names).toEqual([
        'data/qApps/demo.manifest.json',
        'data/qApps/demo.prompt.json',
        'data/qApps/demo.qacfg.json'
      ])
      expect(await fs.readFile(path.join(env.pathMap.data, 'qApps/demo.qacfg.json'), 'utf8')).toBe(
        JSON.stringify(newCfg, null, 2)
      )
    } finally {
      unrefuseRename()
    }
  })

  it('names the app with the old class once a lost rename is found finished', async () => {
    const setup = async (_root: string, env: BuildEnv): Promise<void> => {
      await write(env.pathMap.data, 'qApps/old.qacfg.json', oldCfg)
      await write(env.pathMap.data, 'qApps/old.prompt.json', oldWorkflow)
      await write(env.pathMap.data, 'qApps/old.manifest.json', oldManifest)
    }
    // The host did the whole rename and died before it could say so.
    const { asked, tree } = await scripted(
      'rename finished',
      qappApis,
      setup,
      { 'qapp.rename': lostAfter('qapp.rename') },
      async (api) => api.renameQApp('old', 'new')
    )
    expect(asked, 'the manifest is not sent to the host again').toEqual(['qapp.rename'])
    expect(filesOf(tree)).toEqual([
      'data/qApps/new.manifest.json=' +
        JSON.stringify({ name: 'new', version: '1', source: 'local' }, null, 2),
      'data/qApps/new.prompt.json=' + oldWorkflow,
      'data/qApps/new.qacfg.json=' + oldCfg
    ])
  })

  it('puts a rename back under the old name when the rest of it fails', async () => {
    const setup = async (_root: string, env: BuildEnv): Promise<void> => {
      await write(env.pathMap.data, 'qApps/old.qacfg.json', oldCfg)
      await write(env.pathMap.data, 'qApps/old.prompt.json', oldWorkflow)
      await write(env.pathMap.data, 'qApps/old.manifest.json', oldManifest)
    }
    const unrefuse = refuseRename((to) => to.endsWith('new.prompt.json'))
    try {
      const { asked, tree, newOutcome } = await scripted(
        'rename half',
        qappApis,
        setup,
        {
          'qapp.rename': lostAfter('qapp.rename', async (inner, params) => {
            // The preparation, as the host does it first; then the first file only.
            await inner.call('qapp.readManifest', {
              storage: params.storage,
              key: params.key,
              stage: params.stage
            })
            const { writableDir } = params.storage as { writableDir: string }
            await fs.rename(
              path.join(writableDir, 'old.qacfg.json'),
              path.join(writableDir, 'new.qacfg.json')
            )
          })
        },
        async (api) => api.renameQApp('old', 'new')
      )
      // The old class fails on the second file and puts the first back; the store, finishing
      // the host's work, fails on the same file and puts the host's file back the same way.
      expect(asked).toEqual(['qapp.rename'])
      if (newOutcome.ok) throw new Error('the store must fail')
      expect(newOutcome.error.code).toBe('EACCES')
      expect(filesOf(tree)).toEqual([
        'data/qApps/old.manifest.json=' + oldManifest,
        'data/qApps/old.prompt.json=' + oldWorkflow,
        'data/qApps/old.qacfg.json=' + oldCfg
      ])
    } finally {
      unrefuse()
    }
  })

  it('deletes only the folder of a name that is a folder and a flat bundle, after a loss', async () => {
    const setup = async (_root: string, env: BuildEnv): Promise<void> => {
      await bundle(path.join(env.pathMap.data, 'qApps'), 'demo', {
        cfg: { icon: 'old', inputs: [] },
        workflow: workflow('OldNode')
      })
      await bundle(path.join(env.pathMap.data, 'qApps'), 'demo/tool')
    }
    const { asked, tree } = await scripted(
      'delete',
      qappApis,
      setup,
      { 'qapp.delete': lostAfter('qapp.delete') },
      async (api) => api.deleteQApp('demo')
    )
    expect(asked).toEqual(['qapp.delete'])
    expect(filesOf(tree).map((name) => name.split('=')[0])).toEqual([
      'data/qApps/demo.manifest.json',
      'data/qApps/demo.prompt.json',
      'data/qApps/demo.qacfg.json'
    ])
  })

  it('deletes one file of two with the same id when the process is lost, as the old class does', async () => {
    // Named exactly as the store names them: where case counts, another spelling is another file.
    const setup = async (_root: string, env: BuildEnv): Promise<void> => {
      await write(env.pathMap.data, 'customSkills/a_b/Dup.skill.json', skill('dup', 'a/b', 'Dup'))
      await write(env.pathMap.data, 'customSkills/中文/Dup.skill.json', skill('dup', '中文', 'Dup'))
      await write(env.pathMap.data, 'customSkills/_categories.json', ['a/b', '中文'])
    }
    for (const deleted of [false, true]) {
      const { asked, tree } = await scripted(
        `deleteSkill (file ${deleted ? 'deleted' : 'kept'} before the loss)`,
        skillApis,
        setup,
        {
          'customSkill.deleteFile': deleted
            ? lostAfter('customSkill.deleteFile')
            : async () => {
                throw new RustHostLostError()
              }
        },
        async (api) => api.deleteSkill('dup')
      )
      expect(asked).toEqual(['customSkill.list', 'customSkill.deleteFile'])
      // Which of the two goes first is the folder's order, the same for both sides.
      const remaining = filesOf(tree).map((name) => name.split('=')[0])
      expect(remaining).toContain('data/customSkills/_categories.json')
      expect(remaining.filter((name) => name.endsWith('/Dup.skill.json'))).toHaveLength(1)
    }
  })
})

// ---- a write whose later request never left ----

/** The answers that mean "nothing was sent", as the bridge hands them to `afterLoss` after a `done`. */
const notSent = ['not-started', 'bad-request', 'unsupported', 'too-large'] as const
const notSentError = (kind: (typeof notSent)[number]): Error =>
  kind === 'not-started'
    ? new RustHostUnavailableError('not-started')
    : kind === 'bad-request'
      ? new RustHostMethodError({ kind, message: 'refused' })
      : kind === 'unsupported'
        ? new RustHostMethodError({ kind, message: 'not here' })
        : new RustHostMethodError({ kind })

const schemeApis: Apis<TargetSchemeFSCli | TargetSchemeStore> = {
  old: (env) => new TargetSchemeFSCli(config, env),
  next: (env) => new TargetSchemeStore(config, env)
}

describe('a write whose later request could not be sent', () => {
  // The bridge runs `afterLoss`, not the old class from the start, when a write had an answer
  // already and its next request is not sent: the disk may have moved.
  for (const kind of notSent) {
    it(`finishes a quick app rename with the old class when the manifest write is ${kind}`, async () => {
      const setup = async (_root: string, env: BuildEnv): Promise<void> => {
        await write(env.pathMap.data, 'qApps/old.qacfg.json', oldCfg)
        await write(env.pathMap.data, 'qApps/old.prompt.json', oldWorkflow)
        await write(env.pathMap.data, 'qApps/old.manifest.json', oldManifest)
      }
      const { asked, tree } = await scripted(
        `rename, manifest write ${kind}`,
        qappApis,
        setup,
        {
          'qapp.rename': async (inner, params) => inner.call('qapp.rename', params),
          'qapp.writeManifest': async () => {
            throw notSentError(kind)
          }
        },
        async (api) => api.renameQApp('old', 'new')
      )
      expect(asked).toEqual(['qapp.rename', 'qapp.writeManifest'])
      expect(filesOf(tree)).toEqual([
        'data/qApps/new.manifest.json=' +
          JSON.stringify({ name: 'new', version: '1', source: 'local' }, null, 2),
        'data/qApps/new.prompt.json=' + oldWorkflow,
        'data/qApps/new.qacfg.json=' + oldCfg
      ])
    })

    it(`saves a quick app with the old class when the write is ${kind}`, async () => {
      // The manifest computed before the request is the one the old class saves, so its tree is
      // the old class's, and nothing of a transaction stays.
      const { asked } = await scripted(
        `save, write ${kind}`,
        qappApis,
        savedApp,
        {
          'qapp.readManifest': async () => ({ manifest: oldManifest }),
          'qapp.write': async () => {
            throw notSentError(kind)
          }
        },
        async (api) => api.saveQApp('demo', newCfg, newWorkflow)
      )
      expect(asked).toEqual(['qapp.readManifest', 'qapp.write'])
    })

    it(`deletes a skill's file itself when the deletion is ${kind}`, async () => {
      const setup = async (_root: string, env: BuildEnv): Promise<void> => {
        await write(env.pathMap.data, 'customSkills/a_b/Dup.skill.json', skill('dup', 'a/b', 'Dup'))
        await write(
          env.pathMap.data,
          'customSkills/中文/Dup.skill.json',
          skill('dup', '中文', 'Dup')
        )
        await write(env.pathMap.data, 'customSkills/_categories.json', ['a/b', '中文'])
      }
      const { asked, tree } = await scripted(
        `deleteSkill, deletion ${kind}`,
        skillApis,
        setup,
        {
          'customSkill.list': async (inner, params, onPart) =>
            inner.call('customSkill.list', params, onPart),
          'customSkill.deleteFile': async () => {
            throw notSentError(kind)
          }
        },
        async (api) => api.deleteSkill('dup')
      )
      expect(asked).toEqual(['customSkill.list', 'customSkill.deleteFile'])
      // The file the listing picked is removed; the other one of the id stays, as with the old class.
      const remaining = filesOf(tree).map((name) => name.split('=')[0])
      expect(remaining).toContain('data/customSkills/_categories.json')
      expect(remaining.filter((name) => name.endsWith('/Dup.skill.json'))).toHaveLength(1)
    })
  }

  it('does a scheme save from the start with the old class when its only request is not sent', async () => {
    // A scheme write is one request: nothing of it was answered before, so there is no "later"
    // request and `afterLoss` is not reached; the old class does the whole action.
    const setup = async (_root: string, env: BuildEnv): Promise<void> => {
      await write(env.pathMap.data, 'targetSchemes/x.y.target.json', '{"broken"')
    }
    const { asked, tree } = await scripted(
      'scheme save not sent',
      schemeApis,
      setup,
      {
        'targetScheme.save': async () => {
          throw notSentError('bad-request')
        }
      },
      async (api) => api.saveScheme(scheme('a', 'Scheme a', '2026-01-01T00:00:00.000Z'))
    )
    expect(asked).toEqual(['targetScheme.save'])
    expect(filesOf(tree).map((name) => name.split('=')[0])).toEqual([
      'data/targetSchemes/a.target.json',
      'data/targetSchemes/x.y.target.json'
    ])
  })
})

// ---- a process lost while the migration rewrote the skills ----

/** The root the harness made for the new side: the last one, as `scripted` makes the new one last. */
function newRootOf(): string {
  return roots[roots.length - 1]
}

describe('a process lost while the migration rewrote the skills', () => {
  // A `skill_` file of the old naming makes the listing send `batchSave`, which rewrites every
  // skill in place. Lost halfway, a file in a category folder is cut short; the copies in memory
  // are written back whole before anything lists again, so no skill goes.
  const withOldNaming = async (_root: string, env: BuildEnv): Promise<void> => {
    await write(env.pathMap.data, 'customSkills/skill_1.skill.json', {
      id: 'skill_1',
      skillName: 'Old',
      prompt: 'prompt of skill_1',
      type: 'normal',
      apiKey: ''
    })
    // The one in `a_b` has the name the host gives it, so the migration rewrites it in place;
    // the other is renamed by it. (A name that differs only by case is not used: the old
    // `batchSave` writes the new file, then finds the old name and unlinks what is by then the
    // new one, on Windows.)
    await write(env.pathMap.data, 'customSkills/a_b/Dup.skill.json', skill('dup', 'a/b', 'Dup'))
    await write(
      env.pathMap.data,
      'customSkills/中文/dup_old.skill.json',
      skill('dup', '中文', 'Dup')
    )
    await write(env.pathMap.data, 'customSkills/_categories.json', ['a/b', '中文'])
  }
  /** Cuts a file of the new root short, as the host's write stopped in the middle does. */
  const cutShort = async (relative: string): Promise<void> => {
    const file = path.join(newRootOf(), relative)
    const text = await fs.readFile(file, 'utf8')
    await fs.writeFile(file, text.slice(0, Math.floor(text.length / 2)))
  }

  for (const via of ['listSkills', 'deleteSkill'] as const) {
    it(`keeps every skill whole when the process is lost during the migration, through ${via}`, async () => {
      const { asked, tree } = await scripted(
        `${via}, migration lost`,
        skillApis,
        withOldNaming,
        {
          'customSkill.list': async (inner, params, onPart) =>
            inner.call('customSkill.list', params, onPart),
          'customSkill.batchSave': async () => {
            await cutShort('data/customSkills/a_b/Dup.skill.json')
            throw new RustHostLostError()
          }
        },
        async (api) => (via === 'listSkills' ? api.listSkills() : api.deleteSkill('dup'))
      )
      expect(asked.slice(0, 2)).toEqual(['customSkill.list', 'customSkill.batchSave'])
      const entries = filesOf(tree)
      const names = entries.map((name) => name.split('=')[0])
      // The migration happened (the old flat file is gone, the old one is in its folder) and the
      // file that was cut short is whole again, with the old class's text.
      expect(names).not.toContain('data/customSkills/skill_1.skill.json')
      // (its file is named by its skill name, at the top level: it has no category)
      expect(names).toContain('data/customSkills/Old.skill.json')
      // (a file is named by its skill name, so both are Dup.skill.json, in their category folders)
      const dup = entries.filter((entry) => entry.split('=')[0].endsWith('/Dup.skill.json'))
      expect(dup.length).toBe(via === 'listSkills' ? 2 : 1)
      for (const entry of dup) expect(entry).toContain('prompt of dup')
    })
  }

  it('removes what the lost request staged from the folder above the writable one, and nothing else', async () => {
    // The host writes the bundled-apps index through `<index><stage>.tmp` in the parent of the
    // writable folder; the recovery looks there too, at that level only, and only for this stage.
    const setup = async (_root: string, env: BuildEnv): Promise<void> => {
      await write(env.pathMap.data, 'qApps/demo.qacfg.json', oldCfg)
      await write(env.pathMap.data, 'qApps/demo.prompt.json', oldWorkflow)
      await write(env.pathMap.data, 'qApps/demo.manifest.json', oldManifest)
      // Another request's staged index, on both sides: not this recovery's to touch.
      await write(env.pathMap.data, '.qapps-bundled-index.json.magicpot-1-1-1.tmp', 'other')
    }
    let stage = ''
    const { newRoot } = await scripted(
      'staged files above the writable folder',
      qappApis,
      setup,
      {
        'qapp.get': async (_inner, params) => {
          stage = String(params.stage)
          const data = path.join(newRootOf(), 'data')
          await fs.writeFile(path.join(data, `.qapps-bundled-index.json${stage}.tmp`), 'half')
          await fs.writeFile(path.join(data, 'qApps', `demo.qacfg.json${stage}.tmp`), 'half')
          throw new RustHostLostError()
        }
      },
      async (api) => api.getQApp('demo')
    )
    expect(stage).toMatch(/^\.magicpot-/)
    // This stage's files are gone wherever they lay; another stage's file is not touched.
    const staged = (await snapshot(newRoot)).filter(([name]) => name.endsWith('.tmp'))
    expect(staged).toEqual([['data/.qapps-bundled-index.json.magicpot-*.tmp', 'file', 'other']])
  })
})
