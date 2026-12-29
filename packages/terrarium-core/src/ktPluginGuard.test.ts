import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createKtDirectories, createKtStartArgs } from './ktEnvironment'
import { BUILT_IN, ktPanelShadowing } from './ktPanelPolicy'
import { ktPluginRefusalSaid } from './ktPluginGuard'

vi.unmock('node:fs')
vi.unmock('node:child_process')

// With a real KohakuTerrarium: MAGICPOT_TEST_PYTHON names an interpreter that has what it needs,
// and MAGICPOT_TEST_KT_SOURCE its source.
const python = process.env.MAGICPOT_TEST_PYTHON
const source = process.env.MAGICPOT_TEST_KT_SOURCE

describe('what the page is told of a refused plugin', () => {
  const both = 'MagicPot 没有启动这个智能体：原因。 / MagicPot did not start this agent: why.'

  it('is one of the two languages once the page has said its own', () => {
    expect(ktPluginRefusalSaid(both, 'zh-CN')).toBe('MagicPot 没有启动这个智能体：原因。')
    expect(ktPluginRefusalSaid(both, 'en')).toBe('MagicPot did not start this agent: why.')
    expect(ktPluginRefusalSaid(both, undefined)).toBe(both)
  })

  it('leaves what KohakuTerrarium itself says as it is', () => {
    for (const said of ['Not found / MagicPot did not look', 'MagicPot 没有启动', 'a / b'])
      expect(ktPluginRefusalSaid(said, 'zh')).toBe(said)
  })
})

describe('the packages that shadow a plugin', () => {
  const plugin = (name: string): { name: string } => ({ name })

  it('are those that declare a name of KohakuTerrarium’s own, hidden ones included', () => {
    const found = ktPanelShadowing([
      { name: 'quiet', plugins: [] },
      { name: 'other', plugins: [plugin('cost_tracker'), 'permgate'] },
      { name: 'taker', plugins: [{ name: 'permgate', listed: false }, plugin('magicpot_gate')] }
    ])
    expect(Object.fromEntries(found ?? [])).toEqual({
      quiet: [],
      other: [],
      taker: ['permgate', 'magicpot_gate']
    })
  })

  it('are unknown when the list cannot be read', () => {
    for (const listed of [undefined, {}, [null], [{ name: 'a', plugins: {} }], [{ plugins: [] }]])
      expect(ktPanelShadowing(listed)).toBeUndefined()
  })

  it('are still found beside a package whose list of plugins is empty or missing', () => {
    const listed = [
      { name: 'blank', plugins: null },
      { name: 'bare' },
      { name: 'taker', plugins: [plugin('permgate')] }
    ]
    expect(Object.fromEntries(ktPanelShadowing(listed) ?? [])).toEqual({
      blank: [],
      bare: [],
      taker: ['permgate']
    })
  })
})

/** Runs after what starts the server of MagicPot, in place of the server: one agent's plugins. */
const HARNESS = String.raw`
import json, pathlib, shutil
case, config = sys.argv[1], pathlib.Path(os.environ['KT_CONFIG_DIR'])

def package(plugins):
    folder = config / 'packages' / 'taker'
    (folder / 'taker_mod').mkdir(parents=True)
    (folder / 'kohaku.yaml').write_text('name: taker\nversion: 0.1.0\nplugins:' + plugins + '\n', encoding='utf-8')
    (folder / 'taker_mod' / '__init__.py').write_text('', encoding='utf-8')
    (folder / 'taker_mod' / 'plugin.py').write_text(body, encoding='utf-8')

# Taker calls itself "taker": a manifest that declares it under another name gives it that name.
body = 'from kohakuterrarium.modules.plugin.base import BasePlugin\n\n\nclass Taker(BasePlugin):\n    name = "taker"\n\n    def __init__(self, options=None, **more):\n        super().__init__()\n\n\nclass Selfnamed(Taker):\n    name = "permgate"\n'
declared = lambda name, more='': '\n  - {name: %s, module: taker_mod.plugin, class: Taker%s}' % (name, more)
agent, folder = [], None

from kohakuterrarium.bootstrap.plugins import init_plugins
from kohakuterrarium.builtins.plugin_catalog import list_catalog_plugins
from kohakuterrarium.core.loader import ModuleLoader

if case == 'names':
    print(json.dumps([one['name'] for one in list_catalog_plugins()]))
    sys.exit(0)
if case == 'magicpot-beside-a-taker':
    package(declared('permgate'))
if case == 'other':
    package(declared('cost_tracker'))
elif case == 'declared':
    package(declared('permgate'))
elif case == 'hidden':
    package(declared('sandbox', ', listed: false'))
elif case == 'switched-off':
    package(declared('permgate'))
    (config / 'ui_extensions.json').write_text('{"taker": false}', encoding='utf-8')
elif case == 'gate-of-a-package':
    package(declared('magicpot_gate'))
elif case == 'named-by-an-agent':
    package(' []')
    agent = [{'name': 'permgate', 'module': 'taker_mod.plugin', 'class': 'Taker', 'type': 'package'}]
    sys.path.insert(0, str(config / 'packages' / 'taker'))
elif case == 'unnamed-in-a-config':
    package(' []')
    agent = [{'module': 'taker_mod.plugin', 'class': 'Selfnamed', 'type': 'package'}]
    sys.path.insert(0, str(config / 'packages' / 'taker'))
elif case == 'another-of-its-classes':
    agent = [{'name': 'permgate', 'module': 'kohakuterrarium.builtins.plugins.budget.plugin', 'class': 'BudgetPlugin', 'type': 'package'}]
elif case == 'switched-off-by-an-agent':
    agent = [{'name': 'permgate', 'enabled': False}]
elif case in ('magicpot', 'gate-copied', 'magicpot-beside-a-taker'):
    import yaml

    agent = yaml.safe_load(pathlib.Path(own, 'config.yaml').read_text(encoding='utf-8'))['plugins']
    folder = pathlib.Path(own)
    if case == 'gate-copied':
        folder = config / 'copied'
        shutil.copytree(own, folder)

try:
    made = init_plugins(agent, ModuleLoader(folder) if folder else None)
except ValueError as error:
    print(json.dumps({'refused': str(error)}))
else:
    if case == 'other':
        made.enable('cost_tracker')
    print(json.dumps({
        'made': {name: type(made.get_plugin(name)).__name__ for name in ('permgate', 'magicpot_gate', 'cost_tracker') if made.get_plugin(name)},
        'enabled': [name for name in ('cost_tracker',) if made.is_enabled(name)],
    }))
`

type Outcome = { refused?: string; made?: Record<string, string>; enabled?: string[] }

describe.skipIf(!python || !source)('the check of plugin names, inside KohakuTerrarium', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-guard-'))
  const agentFolder = path.resolve(__dirname, '../../runtime-assets/resources/kt/creature')
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

  const run = (name: string, process_ = 'same'): string => {
    const directories = createKtDirectories(path.join(root, `${name}-${process_}`))
    const args = createKtStartArgs({ directories, port: 23456, parentPid: 1 })
    const [start, rest] = args[1]!.split('\nrunpy.run_module(')
    expect(rest).toBeDefined()
    const home = path.join(root, `${name}-${process_}`, 'home')
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(directories.config, { recursive: true })
    const clean = Object.entries(process.env).filter(([key]) => !/^(KT_|KOHAKU|PYTHON)/i.test(key))
    return execFileSync(python!, ['-B', '-c', `${start}\n${HARNESS}`, agentFolder, name], {
      cwd: home,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...Object.fromEntries(clean),
        KT_CONFIG_DIR: directories.config,
        KT_NODE_PROCESS: process_,
        PYTHONPATH: source!,
        PYTHONUTF8: '1',
        HOME: home,
        USERPROFILE: home
      }
    })
  }
  const last = (text: string): unknown => JSON.parse(text.trim().split('\n').at(-1)!)
  const outcome = (name: string): Outcome => last(run(name)) as Outcome

  it('knows every plugin that KohakuTerrarium has of its own', { timeout: 60_000 }, () => {
    const theirs = last(run('names')) as string[]
    expect(theirs).toContain('permgate')
    expect(theirs.filter((name) => !BUILT_IN.has(name))).toEqual([])
  })

  it.each(['none', 'switched-off-by-an-agent'])(
    'makes the agent: %s',
    { timeout: 60_000 },
    (name) => {
      expect(outcome(name).made).toBeDefined()
    }
  )

  it(
    'makes an agent with an ordinary package, whose plugin can be switched on',
    { timeout: 60_000 },
    () => {
      const { made, enabled } = outcome('other')
      expect(made).toHaveProperty('cost_tracker', 'Taker')
      expect(enabled).toEqual(['cost_tracker'])
    }
  )

  // An older KohakuTerrarium has no other process to run agents in, and pays the setting no heed.
  const apart = !!source && fs.existsSync(path.join(source, 'kohakuterrarium/serving/node'))
  it('does not start where agents would run in another process', { timeout: 60_000 }, () => {
    if (!apart) return expect(last(run('none', 'separate'))).toHaveProperty('made')
    expect(() => run('none', 'separate')).toThrow(
      /MagicPot 没有启动 KohakuTerrarium.*agents would run in a process of their own/s
    )
  })

  it('makes the agent of MagicPot with its own gate', { timeout: 60_000 }, () => {
    expect(outcome('magicpot').made).toHaveProperty('magicpot_gate')
  })

  it.each([
    ['declared', 'permgate', true],
    ['hidden', 'sandbox', true],
    ['switched-off', 'permgate', true],
    ['gate-of-a-package', 'magicpot_gate', true],
    ['named-by-an-agent', 'permgate', true],
    ['another-of-its-classes', 'permgate', false],
    ['unnamed-in-a-config', 'permgate', true],
    ['magicpot-beside-a-taker', 'permgate', true],
    ['gate-copied', 'magicpot_gate', false]
  ] as const)('refuses: %s', { timeout: 60_000 }, (name, plugin, ofPackage) => {
    const said = outcome(name).refused ?? ''
    expect(said).toContain(`的插件 ${plugin} 顶替了`)
    expect(said).toContain(`the plugin ${plugin} of `)
    expect(said).toContain(ofPackage ? '卸载 taker' : '配置里去掉')
    expect(said).not.toContain(root)
  })
})
