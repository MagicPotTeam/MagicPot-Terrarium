import { describe, expect, it } from 'vitest'
import type { Config } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'

import { configuredModelKeys, isThisComputer, planKeySwap, withValues } from './llmKeySwap'

// Never real keys.
const KEY = 'sk-fake-0123456789abcdef'
const OTHER = 'sk-fake-zyxwvutsrqponmlk'
const ADDRESS = 'https://api.example.test/v1'

const node = (inputs: Record<string, unknown>, class_type = 'LLM_api_loader') => ({
  class_type,
  inputs
})
const workflow = (nodes: Record<string, unknown>): Workflow => nodes as unknown as Workflow
const plan = (
  nodes: Record<string, unknown>,
  more: { configured?: string[]; local?: boolean } = {}
) => planKeySwap(workflow(nodes), { configured: [KEY, OTHER], local: true, ...more })

const swapsOf = (result: ReturnType<typeof plan>) =>
  result.swaps.map((one) => [
    `${one.url.nodeId}.${one.url.input}`,
    `${one.key.nodeId}.${one.key.input}`,
    one.address,
    one.apiKey === KEY ? 'KEY' : one.apiKey === OTHER ? 'OTHER' : 'unknown',
    one.prefix
  ])
const exposedOf = (result: ReturnType<typeof plan>) =>
  result.exposed.map((one) => [`${one.nodeId}.${one.input}`, one.why])

describe('which keys of a workflow the relay can stand for', () => {
  it('a key with its address on the same node', () => {
    const result = plan({ '1': node({ base_url: ADDRESS, api_key: KEY, model_name: 'm' }) })
    expect(swapsOf(result)).toEqual([['1.base_url', '1.api_key', ADDRESS, 'KEY', '']])
    expect([result.exposed, result.blanks]).toEqual([[], []])
  })

  it('a key that MagicPot does not know, by the name of its input', () => {
    const unknown = 'sk-fake-typed-by-hand-000'
    const result = plan({ '1': node({ base_url: ADDRESS, api_key: unknown }) }, { configured: [] })
    expect(result.swaps.map((one) => one.apiKey === unknown)).toEqual([true])
  })

  it('a value equal to a configured key, whatever its input is called', () => {
    const result = plan({ '1': node({ openai_base_url: ADDRESS, credential: `Bearer ${KEY}` }) })
    expect(swapsOf(result)).toEqual([
      ['1.openai_base_url', '1.credential', ADDRESS, 'KEY', 'Bearer ']
    ])
  })

  it('a key and an address that are written in other nodes', () => {
    const result = plan({
      '1': node({ base_url: ['2', 0], api_key: ['3', 0] }),
      '2': node({ value: ADDRESS }, 'PrimitiveString'),
      '3': node({ text: ['4', 0] }, 'ShowText'),
      '4': node({ api_key: KEY }, 'ApiKey')
    })
    expect(swapsOf(result)).toEqual([['2.value', '4.api_key', ADDRESS, 'KEY', '']])
    expect(result.exposed).toEqual([])
  })

  it('one address that two keys of two nodes come from separately', () => {
    const result = plan({
      '1': node({ base_url: ADDRESS, api_key: KEY }),
      '2': node({ base_url: ADDRESS, api_key: OTHER })
    })
    expect(swapsOf(result)).toHaveLength(2)
    expect(result.exposed).toEqual([])
  })

  it.each([
    'none',
    'ollama',
    'EMPTY',
    'sk-no-key-required',
    'your_api_key',
    'null',
    'sk-xxx',
    'xxxxxx',
    'key',
    '-',
    '',
    '   ',
    'enter your key here'
  ])('leaves %j alone', (value) => {
    const result = plan({ '1': node({ base_url: ADDRESS, api_key: value }) }, { configured: [] })
    expect(result).toEqual({ swaps: [], blanks: [], exposed: [] })
  })

  it.each([
    'dummy',
    'FAKE',
    'local',
    'demo',
    'vllm',
    '1234',
    '123456',
    '1234567',
    'abcd',
    'sk-1234'
  ])('says nothing of the stand-in %j', (value) => {
    const result = plan({ '1': node({ base_url: ADDRESS, api_key: value }) }, { configured: [] })
    expect(result).toEqual({ swaps: [], blanks: [], exposed: [] })
  })

  it.each(['ab12', 'pw-1234', 'Bearer x7k2q9z', 'dummy42', '1235', '4321'])(
    'says of the short key %j that it is given as it is',
    (value) => {
      const result = plan({ '1': node({ base_url: ADDRESS, api_key: value }) }, { configured: [] })
      expect([result.swaps, result.blanks]).toEqual([[], []])
      expect(exposedOf(result)).toEqual([['1.api_key', 'short']])
    }
  )

  it('says so also of a short key in another node, or without an address', () => {
    expect(
      exposedOf(
        plan({
          '1': node({ base_url: ADDRESS, api_key: ['2', 0] }),
          '2': node({ text: 'pw-1234' }, 'ShowText')
        })
      )
    ).toEqual([['2.text', 'short']])
    expect(exposedOf(plan({ '1': node({ api_key: 'pw-1234' }) }))).toEqual([['1.api_key', 'short']])
  })

  it.each([
    ['starts like a key', 'sk-fake'],
    ['looks random', 'Ab3dEf9hQ2'],
    ['is part of a configured key', KEY.slice(10, 20)]
  ])('tells of a key that is put together where a piece %s', (_name, piece) => {
    const result = plan({
      '1': node({ base_url: ADDRESS, api_key: ['2', 0] }),
      '2': node({ first: ['3', 0], separator: '' }, 'StringConcatenate'),
      '3': node({ text: piece }, 'PrimitiveString')
    })
    expect(exposedOf(result)).toContainEqual(['1.api_key', 'unclear'])
  })

  it('says nothing of a key that a node takes from a file or the environment', () => {
    const result = plan(
      {
        '1': node({ base_url: ADDRESS, api_key: ['2', 0] }),
        '2': node({ path: 'config.ini', name: 'OPENAI_API_KEY', section: 'API_KEYS' }, 'ReadKey')
      },
      { configured: [KEY] }
    )
    expect(result).toEqual({ swaps: [], blanks: [], exposed: [] })
  })

  it('leaves other values alone, and a key input without an address', () => {
    const result = plan(
      {
        '1': node({ prompt: 'a long text about an api_key', max_tokens: 4096 }),
        '2': node({ base_url: ADDRESS }),
        // Left to the node’s own settings file.
        '3': node({ base_url: '', api_key: 'sk-fake-without-address' })
      },
      { configured: [] }
    )
    expect([result.swaps, result.blanks]).toEqual([[], []])
    expect(exposedOf(result)).toEqual([['3.api_key', 'no-address']])
  })

  it('empties the key of a node that talks to Ollama', () => {
    const result = plan({ '1': node({ is_ollama: true, base_url: ADDRESS, api_key: KEY }) })
    expect([result.swaps, result.blanks.map((one) => `${one.nodeId}.${one.input}`)]).toEqual([
      [],
      ['1.api_key']
    ])
    expect(result.exposed).toEqual([])
  })

  it.each([
    ['azure', { base_url: 'https://x.openai.azure.com/', api_key: KEY }],
    ['no-address', { api_key: KEY }],
    ['no-address', { key: KEY }],
    ['unclear', { base_url: ADDRESS, api_key: KEY, headers: `{"x-key":"${OTHER}"}` }],
    ['unclear', { base_url: ADDRESS, backup_base_url: ADDRESS, api_key: KEY }]
  ])('says of a key that stays that it is %s: %j', (why, inputs) => {
    const result = plan({ '1': node(inputs) })
    expect(result.exposed.map((one) => one.why)).toEqual([why])
  })

  it('finds a configured key that is part of a text', () => {
    const result = plan({ '1': node({ text: `call with ${KEY} please` }) })
    expect(exposedOf(result)).toEqual([['1.text', 'unclear']])
  })

  it('does not follow a link that it cannot tell apart', () => {
    const result = plan(
      {
        '1': node({ base_url: ADDRESS, api_key: ['2', 0] }),
        '2': node({
          openai_api_key: 'sk-fake-one-of-two-000',
          secret_key: 'sk-fake-two-of-two-000'
        })
      },
      { configured: [] }
    )
    expect(result.swaps).toEqual([])
    expect(exposedOf(result)).toContainEqual(['1.api_key', 'unclear'])
  })

  it('leaves a key that goes to two addresses, and everything that shares with it', () => {
    const result = plan({
      '1': node({ base_url: ADDRESS, api_key: ['3', 0] }),
      '2': node({ base_url: 'https://other.example.test/v1', api_key: ['3', 0] }),
      '3': node({ value: KEY }, 'PrimitiveString')
    })
    expect(result.swaps).toEqual([])
    expect(exposedOf(result)).toEqual([['3.value', 'shared']])
  })

  it('leaves a written address that something else reads too', () => {
    const result = plan({
      '1': node({ base_url: ['3', 0], api_key: KEY }),
      '2': node({ url: ['3', 0] }, 'HttpRequest'),
      '3': node({ value: ADDRESS }, 'PrimitiveString')
    })
    expect(result.swaps).toEqual([])
    expect(exposedOf(result)).toEqual([['1.api_key', 'shared']])
  })

  it('takes nothing for a ComfyUI on another computer', () => {
    const result = plan(
      {
        '1': node({ base_url: ADDRESS, api_key: KEY }),
        '2': node({ is_ollama: true, api_key: OTHER })
      },
      { local: false }
    )
    expect(result.swaps).toEqual([])
    expect(exposedOf(result)).toEqual([['1.api_key', 'remote']])
  })

  it('names places and reasons only, never a value', () => {
    const result = plan({ '1': node({ api_key: KEY }) })
    expect(JSON.stringify(result.exposed)).not.toContain(KEY)
  })

  it('puts values into a copy', () => {
    const given = workflow({ '1': node({ base_url: ADDRESS, api_key: KEY, other: ['2', 0] }) })
    const before = JSON.stringify(given)
    const copy = withValues(given, [{ nodeId: '1', input: 'api_key', value: 'x' }])
    expect(JSON.stringify(given)).toBe(before)
    expect(copy).toEqual(
      workflow({ '1': node({ base_url: ADDRESS, api_key: 'x', other: ['2', 0] }) })
    )
    expect(withValues(given, [])).toBe(given)
  })
})

describe('the keys MagicPot holds', () => {
  it('of models, their spares and the model servers, and no placeholders', () => {
    const config = {
      llm_config: {
        api_profiles: [
          { api_key: KEY, backup_api_keys: [`Bearer ${OTHER}`, 'none', ''] },
          { api_key: 'ollama' },
          { api_key: KEY }
        ]
      },
      plugin_config: { api_profiles: [{ api_key: 'sk-fake-plugin-000000' }] },
      remote_llm_server_config: { access_token: 'remote-token-000000' },
      local_llm_server_config: {
        access_token: 'local-token-0000000',
        access_tokens: [{ token: 'listed-token-000000' }]
      }
    } as unknown as Config
    expect(configuredModelKeys(config)).toEqual([
      KEY,
      OTHER,
      'sk-fake-plugin-000000',
      'remote-token-000000',
      'local-token-0000000',
      'listed-token-000000'
    ])
    expect(configuredModelKeys(undefined)).toEqual([])
    expect(configuredModelKeys({} as Config)).toEqual([])
  })
})

describe('whether ComfyUI is on this computer', () => {
  const interfaces = {
    lan: [{ address: '192.168.1.20' }],
    v6: [{ address: 'fe80::1' }]
  } as unknown as NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>

  it.each([
    'http://127.0.0.1:8188/',
    'http://127.0.0.2:8188',
    'http://localhost:8188',
    'http://[::1]:8188',
    'http://0.0.0.0:8188',
    'http://192.168.1.20:8188',
    'http://[fe80::1]:8188'
  ])('yes: %s', (url) => expect(isThisComputer(url, interfaces)).toBe(true))

  it.each([
    'http://192.168.1.21:8188',
    'http://comfy.example.test',
    'http://127.0.0.1.example.test',
    'nonsense',
    ''
  ])('no: %j', (url) => expect(isThisComputer(url, interfaces)).toBe(false))
})

describe('a key that is written once and used by several nodes', () => {
  // A node that only holds a text, as a "string" node of ComfyUI does.
  const holder = (value = KEY) => node({ value }, 'PrimitiveString')
  const loader = (inputs: Record<string, unknown>) => node({ api_key: ['1', 0], ...inputs })
  const noSwap = (result: ReturnType<typeof plan>) =>
    expect([result.swaps, result.blanks]).toEqual([[], []])

  it('is kept out where every node that gets it has the address', () => {
    const result = plan({
      '1': holder(),
      '2': loader({ base_url: ADDRESS }),
      '3': loader({ base_url: ADDRESS })
    })
    expect(swapsOf(result).map((one) => one[1])).toEqual(['1.value', '1.value'])
    expect(result.exposed).toEqual([])
  })

  it.each([
    ['no input for one', {}],
    ['an empty address', { base_url: '' }]
  ])('is not replaced where one of them has %s, which is named', (_name, inputs) => {
    const result = plan({ '1': holder(), '2': loader({ base_url: ADDRESS }), '3': loader(inputs) })
    noSwap(result)
    expect(result.exposed).toEqual([
      { nodeId: '1', input: 'value', why: 'no-address', unaddressed: ['LLM_api_loader #3'] }
    ])
  })

  it('is kept out where the node without an address does not get it', () => {
    const result = plan({
      '1': holder(),
      '2': loader({ base_url: ADDRESS }),
      '3': node({ api_key: '' })
    })
    expect(swapsOf(result)).toHaveLength(1)
    expect(result.exposed).toEqual([])
  })

  it('names the node at the end, not one that only hands the key on', () => {
    const result = plan({
      '1': holder(),
      '2': loader({ base_url: ADDRESS }),
      '3': node({ api_key: ['1', 0] }, 'Reroute'),
      '4': node({ api_key: ['3', 0] })
    })
    noSwap(result)
    expect(result.exposed[0]!.unaddressed).toEqual(['LLM_api_loader #4'])
  })

  it('is given up too where the node that holds it has the address itself', () => {
    const result = plan({
      '1': node({ base_url: ADDRESS, api_key: KEY }),
      '2': node({ api_key: ['1', 0] })
    })
    noSwap(result)
    expect(result.exposed[0]).toMatchObject({ nodeId: '1', input: 'api_key', why: 'no-address' })
    expect(result.exposed[0]!.unaddressed).toEqual(['LLM_api_loader #2'])
  })

  it('is not emptied for Ollama where another node needs it', () => {
    const result = plan({ '1': holder(), '2': loader({ is_ollama: true }), '3': loader({}) })
    noSwap(result)
  })

  it('goes nowhere unseen for an Azure node that shares it', () => {
    const result = plan({
      '1': holder(),
      '2': loader({ base_url: ADDRESS }),
      '3': loader({ base_url: 'https://x.openai.azure.com/' })
    })
    noSwap(result)
    expect(exposedOf(result)).toEqual([['1.value', 'azure']])
  })

  // Typed by hand: no configured key, and the input that holds it is not named like one.
  const typed = 'sk-fake-typed-by-hand-000'
  it.each([
    ['ComfyUI runs elsewhere', { base_url: ADDRESS }, false, 'remote'],
    ['its node has no address', {}, true, 'no-address'],
    ['its address is of Azure', { base_url: 'https://x.openai.azure.com/' }, true, 'azure']
  ])('is asked about where %s, though only the link says it is a key', (_n, inputs, local, why) => {
    const result = plan({ '1': holder(typed), '2': loader(inputs) }, { configured: [], local })
    noSwap(result)
    expect(exposedOf(result)).toEqual([['1.value', why]])
  })
})
