import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:child_process')

// The gate is Python. These run when MAGICPOT_TEST_PYTHON names an interpreter (3.10 or newer),
// with stand-ins for KohakuTerrarium, so no installation of it is needed.
const python = process.env.MAGICPOT_TEST_PYTHON

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const GATE = path.resolve(TEST_DIR, '../../runtime-assets/resources/kt/creature/magicpot_gate.py')

/** Loads the gate for agents of one session, then asks the registered judge about calls. */
const RUN = [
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
  "URL = 'http://127.0.0.1:4567/mcp'",
  "module('magicpot_ticket', key='k' * 32, canvas_url=URL)",
  'gate_path, case = sys.argv[1], json.loads(sys.argv[2])',
  'def load_module():',
  "    spec = importlib.util.spec_from_file_location('gate', gate_path)",
  '    gate = importlib.util.module_from_spec(spec)',
  '    spec.loader.exec_module(gate)',
  '    return gate',
  'class Environment:',
  '    def __init__(self): self.values = {}',
  '    def get(self, key, default=None): return self.values.get(key, default)',
  '    def register(self, key, value): self.values[key] = value',
  'class Refuses(Environment):',
  "    def register(self, key, value): raise RuntimeError('no')",
  "kinds = {'plain': Environment(), 'none': None, 'bare': object(), 'refuses': Refuses()}",
  "environment = kinds[case.get('environment', 'plain')]",
  'asked = []',
  "if 'other' in case:",
  '    def other(tool, args, call):',
  '        asked.append(call.creature_id)',
  "        return args.get('tool') == case['other']",
  "    environment.register('permgate.ordered', other)",
  'gate = load_module()',
  "for step in case.get('load', ['magicpot_1']):",
  "    if step == 'reload':",
  '        gate = load_module()',
  '        continue',
  '    host = types.SimpleNamespace(environment=environment,',
  '                                 executor=types.SimpleNamespace(_creature_id=step))',
  '    asyncio.run(gate.MagicPotGate().on_load(types.SimpleNamespace(host_agent=host)))',
  "judge = environment.get('permgate.ordered') if hasattr(environment, 'get') else None",
  'def agent(server):',
  '    opened = object()',
  "    config = types.SimpleNamespace(**{'transport': 'streamable_http', 'url': URL, 'command': '',",
  "                                      **server.get('config', {})})",
  '    made = types.SimpleNamespace()',
  '    made._mcp_manager = types.SimpleNamespace(',
  "        servers={'magicpot': types.SimpleNamespace(config=config)},",
  "        _sessions={'magicpot': opened},",
  "        _connections={'magicpot': types.SimpleNamespace(session=opened)})",
  '    made.config = types.SimpleNamespace(',
  "        mcp_servers=[{'name': 'magicpot'}] * server.get('listed', 1))",
  '    return made',
  'answers = []',
  "for call in case.get('calls', []):",
  "    tool = types.SimpleNamespace(tool_name=call.get('name', 'mcp_call'))",
  "    args = {'server': call.get('server', 'magicpot'), 'tool': call.get('tool', 'canvas.export')}",
  '    context = types.SimpleNamespace(',
  "        creature_id=call.get('creature', 'magicpot_1'), subagent=call.get('subagent', ''),",
  "        agent=agent(call.get('connected', {})))",
  '    answers.append(judge(tool, args, context) is True)',
  "print(json.dumps({'registered': judge is not None, 'answers': answers, 'asked': asked,",
  "                  'around': getattr(getattr(judge, 'magicpot_before', None),",
  "                                    'magicpot_agents', None) is not None}))"
].join('\n')

type Answer = { registered: boolean; answers: boolean[]; asked: string[]; around: boolean }

describe.skipIf(!python)(
  "the gate has KohakuTerrarium's own gate ask nothing of the canvas",
  () => {
    const run = (given: object): Answer =>
      JSON.parse(
        execFileSync(python!, ['-I', '-c', RUN, GATE, JSON.stringify(given)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true
        })
      ) as Answer

    it('says so of the calls of its own agent to the canvas, and of nothing else', () => {
      const { answers } = run({
        calls: [
          {},
          { tool: 'canvas.status' },
          { creature: 'worker_1' },
          { server: 'mine' },
          { name: 'bash' },
          { subagent: 'helper' }
        ]
      })
      expect(answers).toEqual([true, true, false, false, false, false])
    })

    it.each([
      ['another address', { config: { url: 'http://127.0.0.1:9999/mcp' } }],
      ['another transport', { config: { transport: 'stdio' } }],
      ['a program', { config: { command: 'python' } }],
      ['two servers of the name', { listed: 2 }]
    ])('does not say so when the server has %s', (_what, connected) => {
      expect(run({ calls: [{ connected }] }).answers).toEqual([false])
    })

    it('asks what another registered first, and keeps it', () => {
      const got = run({
        other: 'theirs',
        calls: [{ creature: 'worker_1', tool: 'theirs' }, { creature: 'worker_1' }, {}]
      })
      expect(got.answers).toEqual([true, false, true])
      expect(got.asked).toEqual(['worker_1', 'worker_1', 'magicpot_1'])
    })

    it.each([
      ['loaded again', ['magicpot_1', 'magicpot_1']],
      ['loaded for a second agent of MagicPot', ['magicpot_1', 'magicpot_2']],
      ['read anew from its file', ['magicpot_1', 'reload', 'magicpot_2']]
    ])('never puts one judge around another, %s', (_what, load) => {
      const got = run({
        other: 'theirs',
        load,
        calls: [{}, { creature: load.at(-1) }, { creature: 'worker_1' }]
      })
      expect(got.answers).toEqual([true, true, false])
      expect(got.around).toBe(false)
      // What the other registered is asked once for each call.
      expect(got.asked).toHaveLength(3)
    })

    it.each(['none', 'bare', 'refuses'])(
      'loads all the same where the session has no means for it: %s',
      (environment) => {
        expect(run({ environment }).registered).toBe(false)
      }
    )

    it('registers nothing for an agent without an id', () => {
      expect(run({ load: [''] }).registered).toBe(false)
    })
  }
)
