import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:child_process')

import { createKtDirectories, createKtStartArgs } from './ktEnvironment'

// Both guards are Python. They run when MAGICPOT_TEST_PYTHON names an interpreter (3.10 or newer),
// with stand-ins for KohakuTerrarium, so no installation of it is needed.
const python = process.env.MAGICPOT_TEST_PYTHON

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const GATE = path.resolve(TEST_DIR, '../../runtime-assets/resources/kt/creature/magicpot_gate.py')
const URL_AT_START = 'http://127.0.0.1:4567/mcp'

const tempRoots: string[] = []
const makeTempRoot = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-guard-test-'))
  tempRoots.push(root)
  return root
}
afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

const writeFiles = (root: string, files: Record<string, string[]>): void => {
  for (const [relative, lines] of Object.entries(files)) {
    const file = path.join(root, ...relative.split('/'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, lines.join('\n') + '\n')
  }
}

/** Asks the gate to let one canvas call through; "signed", or why not. */
const ASK_GATE = [
  'import asyncio, importlib.util, json, sys, types',
  'sys.dont_write_bytecode = True',
  'def module(name, **things):',
  '    sys.modules[name] = types.ModuleType(name)',
  '    sys.modules[name].__dict__.update(things)',
  'class Blocked(Exception): pass',
  'class Base:',
  '    def __init__(self): pass',
  "for name in ('', '.modules', '.modules.output', '.modules.plugin'):",
  "    module('kohakuterrarium' + name)",
  "module('kohakuterrarium.modules.output.event', OutputEvent=dict)",
  "module('kohakuterrarium.modules.plugin.base', BasePlugin=Base, PluginBlockError=Blocked,",
  '       ToolVisibility=dict)',
  'gate_path, case = sys.argv[1], json.loads(sys.argv[2])',
  "spec = importlib.util.spec_from_file_location('gate', gate_path)",
  'gate = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(gate)',
  "ticket = {'key': 'k' * 32}",
  "if 'started' in case: ticket['canvas_url'] = case['started']",
  "module('magicpot_ticket', **ticket)",
  'agent = types.SimpleNamespace()',
  "if 'server' in case:",
  '    servers = {}',
  '    sessions, connections = {}, {}',
  "    if case['server'] is not None:",
  "        config = types.SimpleNamespace(**case['server'])",
  "        servers['magicpot'] = types.SimpleNamespace(config=config)",
  '        opened = object()',
  "        connections['magicpot'] = types.SimpleNamespace(session=opened)",
  // The session in use: that of the connection, another one, or none any more.
  "        used = {'same': opened, 'other': object(), 'ended': None}[case.get('session', 'same')]",
  "        if used is not None: sessions['magicpot'] = used",
  '    agent._mcp_manager = types.SimpleNamespace(',
  '        servers=servers, _sessions=sessions, _connections=connections)',
  "listed = [{'name': name} for name in case.get('listed', ['magicpot'])]",
  "agent.config = types.SimpleNamespace(mcp_servers=listed + [{'name': 'another'}])",
  "context = types.SimpleNamespace(creature_id='magicpot_1', agent=agent)",
  'async def call():',
  "    args = {'server': 'magicpot', 'tool': 'canvas.status', 'args': {}}",
  '    gate_of_agent = gate.MagicPotGate()',
  "    more = {'job_id': case['job']} if 'job' in case else {}",
  '    result = await gate_of_agent.pre_tool_execute(',
  "        args, tool_name='mcp_call', context=context, **more)",
  "    if 'job' in case: return json.loads(result['args']['body']).get('job', 'no job')",
  "    return 'signed' if result['args']['mac'] else 'unsigned'",
  'try:',
  '    print(asyncio.run(call()))',
  'except Blocked as error:',
  '    print(error)'
].join('\n')

const ours = { transport: 'streamable_http', url: URL_AT_START, command: '' }
const started = URL_AT_START
const REFUSED = /not connected the way MagicPot set it up, so nothing was sent/

describe.skipIf(!python)("the gate signs only for MagicPot's own canvas server", () => {
  const ask = (given: object): string =>
    // -I: nothing of the machine's own Python settings, such as a PYTHONPATH, comes in.
    execFileSync(python!, ['-I', '-c', ASK_GATE, GATE, JSON.stringify(given)], {
      encoding: 'utf8'
    }).trim()

  it('signs for the server as it was started', () => {
    expect(ask({ started, server: ours })).toBe('signed')
  })

  it('signs when the server has ended, which KohakuTerrarium then connects again', () => {
    expect(ask({ started, server: ours, session: 'ended' })).toBe('signed')
  })

  it.each([
    ['mcp_call_1a2b', 'mcp_call_1a2b'],
    ['', 'no job'],
    [null, 'no job']
  ])('signs the id that KohakuTerrarium gives the call: %j', (job, signed) => {
    expect(ask({ started, server: ours, job })).toBe(signed)
  })

  it.each([
    ['no address was remembered', { server: ours }],
    ['the remembered address is empty', { started: '', server: { ...ours, url: '' } }],
    ['there is no server of that name', { started, server: null }],
    ['the address differs', { started, server: { ...ours, url: 'http://127.0.0.1:1/mcp' } }],
    ['the address is not a text', { started, server: { ...ours, url: null } }],
    ['it is a program at our address', { started, server: { ...ours, transport: 'stdio' } }],
    ['the transport is another', { started, server: { ...ours, transport: 'sse' } }],
    ['a program is named as well', { started, server: { ...ours, command: 'python' } }],
    [
      'the command cannot be read',
      { started, server: { transport: ours.transport, url: started } }
    ],
    ['two are listed under the name', { started, server: ours, listed: ['magicpot', 'magicpot'] }],
    ['the second differs by spaces', { started, server: ours, listed: ['magicpot', ' magicpot '] }],
    ['none is listed under the name', { started, server: ours, listed: [] }],
    ['the session in use is not of that connection', { started, server: ours, session: 'other' }]
  ])('refuses when %s', (_why, given) => {
    expect(ask(given)).toMatch(REFUSED)
  })

  it('refuses when the servers of the agent cannot be read', () => {
    expect(ask({ started })).toMatch(/could not check this call/)
  })
})

/** Writes bytecode that says "planted" into the cache of a source that says "source!". */
const PLANT = [
  'import importlib.util, os, py_compile, sys',
  'mode = getattr(py_compile.PycInvalidationMode, sys.argv[1])',
  'for real in sys.argv[2:]:',
  "    fake = real + '.fake'",
  "    text = open(real, newline='').read().replace('source!', 'planted')",
  "    open(fake, 'w', newline='').write(text)",
  // Same size and time as the real source, which is all a timestamp cache is checked by.
  '    os.utime(fake, ns=(os.stat(real).st_atime_ns, os.stat(real).st_mtime_ns))',
  '    py_compile.compile(fake, cfile=importlib.util.cache_from_source(real), dfile=real,',
  '                       doraise=True, invalidation_mode=mode)',
  '    os.remove(fake)'
].join('\n')

describe.skipIf(!python)("the code of the agent's folder is loaded from its sources", () => {
  it.each(['TIMESTAMP', 'UNCHECKED_HASH'])('whatever %s bytecode lies in the cache', (mode) => {
    const root = makeTempRoot()
    const directories = createKtDirectories(path.join(root, 'user data'))
    const own = path.join(directories.root, 'creature', 'magicpot_gate.py')
    const other = path.join(root, 'elsewhere', 'module.py')
    writeFiles(directories.root, { 'creature/magicpot_gate.py': ["VALUE = 'source!'"] })
    writeFiles(root, {
      'elsewhere/module.py': ["VALUE = 'source!'"],
      'source/kohakuterrarium/__init__.py': [],
      'source/kohakuterrarium/launcher/__init__.py': [],
      'source/kohakuterrarium/launcher/interpreter_mode.py': [
        'def activate_package_deps(source): pass'
      ],
      // What the check of plugin names, run at every start, reads and replaces.
      'source/kohakuterrarium/builtins/__init__.py': [],
      'source/kohakuterrarium/builtins/plugin_catalog.py': [
        'def list_catalog_plugins():',
        "    return [{'name': n, 'module': 'their.' + n, 'class': n} for n in ('permgate', 'sandbox')]"
      ],
      'source/kohakuterrarium/modules/__init__.py': [],
      'source/kohakuterrarium/modules/plugin/__init__.py': [],
      'source/kohakuterrarium/modules/plugin/manager/__init__.py': [],
      'source/kohakuterrarium/modules/plugin/manager/manager.py': [
        'class PluginManager:',
        '    def register(self, plugin):',
        '        pass'
      ],
      'source/kohakuterrarium/studio/__init__.py': [],
      'source/kohakuterrarium/studio/identity/__init__.py': [],
      'source/kohakuterrarium/serving/__init__.py': [],
      'source/kohakuterrarium/serving/desktop/__init__.py': [],
      // Loads both files as KohakuTerrarium loads a plugin.
      'source/kohakuterrarium/serving/desktop/server.py': [
        'import importlib.util, json, os, sys',
        'def load(name, path):',
        '    spec = importlib.util.spec_from_file_location(name, path)',
        '    module = importlib.util.module_from_spec(spec)',
        '    spec.loader.exec_module(module)',
        '    return module.VALUE',
        "said = {name: load(name, os.environ[name.upper()]) for name in ('own', 'other')}",
        "said['canvas'] = sys.modules['magicpot_ticket'].canvas_url",
        "said['args'] = sys.argv[1:]",
        'print(json.dumps(said))'
      ]
    })
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: path.join(root, 'source'),
      PYTHONPYCACHEPREFIX: directories.pycache,
      MAGICPOT_KT_CANVAS_URL: URL_AT_START,
      OWN: own,
      OTHER: other
    }
    delete env.PYTHONDONTWRITEBYTECODE
    execFileSync(python!, ['-c', PLANT, mode, own, other], { env })

    const args = createKtStartArgs({ directories, port: 23456, parentPid: process.pid })
    const said: unknown = JSON.parse(execFileSync(python!, args, { env, encoding: 'utf8' }))

    // The other file shows that the planted bytecode is good enough to be loaded.
    expect(said).toEqual({
      own: 'source!',
      other: 'planted',
      canvas: URL_AT_START,
      args: args.slice(3)
    })
  })
})
