import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import { destinationsOf, goesHome, keyHomes, originOf, shownAddress } from './llmKeyHomes'
import { canAlwaysAllow, inspectModelKeys, keyAsk } from './llmKeyInspect'
import { ownKeyNodes } from './llmKeySwap'

const KEY = 'sk-fake-0123456789abcdef'
const BACKUP = 'sk-fake-backup-0123456789'
const PLUGIN = 'sk-fake-plugin-0123456789'
const TOKEN = 'fake-remote-token-0123456789'
const LOCAL = 'fake-local-token-0123456789'
const EXTRA = 'fake-extra-token-0123456789'

const config = (more: object = {}): Config =>
  ({
    ...DEFAULT_CONFIG,
    llm_config: {
      api_profiles: [
        {
          id: 'mine',
          model_name: 'm',
          base_url: 'https://model.example.test/v1',
          api_key: `Bearer ${KEY}`,
          backup_api_keys: [BACKUP]
        }
      ]
    },
    plugin_config: {
      api_profiles: [
        { id: 'plugin', model_name: 'p', base_url: 'https://plugin.example.test', api_key: PLUGIN }
      ]
    },
    remote_llm_server_config: { server_origin: 'https://team.example.test', access_token: TOKEN },
    local_llm_server_config: {
      ...DEFAULT_CONFIG.local_llm_server_config,
      port: 3721,
      access_token: LOCAL,
      access_tokens: [{ token: EXTRA }]
    },
    ...more
  }) as unknown as Config

const home = (key: string, address: string, settings = config()): boolean =>
  goesHome(keyHomes(settings).get(key)!, address)

describe('where an address leads', () => {
  it('is its scheme, host and port, however they are written', () => {
    const origin = 'https://model.example.test:443'
    for (const address of [
      'https://model.example.test/v1',
      ' HTTPS://Model.Example.TEST:443/other?x=1 ',
      'https://model.example.test./v1',
      'https://someone:word@model.example.test'
    ])
      expect(originOf(address)).toBe(origin)
    expect(originOf('http://model.example.test')).toBe('http://model.example.test:80')
    expect(originOf('https://model.example.test:8443')).toBe('https://model.example.test:8443')
  })

  it('reads a host that only looks like another as what it is', () => {
    expect(originOf('https://api.openai.com@evil.invalid/v1')).toBe('https://evil.invalid:443')
  })

  it('gives every name of this computer the same, and keeps the port', () => {
    for (const address of ['http://localhost:8000', 'http://127.0.0.1:8000', 'http://[::1]:8000'])
      expect(originOf(address)).toBe('http://this-computer:8000')
    expect(originOf('http://127.0.0.1:8001')).not.toBe(originOf('http://127.0.0.1:8000'))
  })

  it('says nothing of what is not a web address', () => {
    for (const address of ['', 'model.example.test/v1', 'file:///tmp/x', 'http://'])
      expect(originOf(address)).toBeNull()
  })

  it('shows neither login nor path nor parameters', () => {
    expect(shownAddress('https://u:secretpw@h.invalid:8443/a?key=zzz')).toBe(
      'https://h.invalid:8443'
    )
  })
})

describe('where a key belongs', () => {
  it('is the address of its model configuration, for its backup keys too', () => {
    for (const key of [KEY, BACKUP]) {
      expect(home(key, 'https://model.example.test/other')).toBe(true)
      expect(home(key, 'http://model.example.test/v1')).toBe(false)
      expect(home(key, 'https://model.example.test:8443/v1')).toBe(false)
      expect(home(key, 'https://plugin.example.test')).toBe(false)
    }
    expect(home(PLUGIN, 'https://plugin.example.test/v1')).toBe(true)
  })

  it('is every address of a key that stands in several configurations', () => {
    const settings = config({
      llm_config: {
        api_profiles: ['a', 'b'].map((id) => ({
          id,
          model_name: id,
          base_url: `https://${id}.example.test`,
          api_key: KEY
        }))
      }
    })

    expect(home(KEY, 'https://a.example.test', settings)).toBe(true)
    expect(home(KEY, 'https://b.example.test', settings)).toBe(true)
    expect(home(KEY, 'https://c.example.test', settings)).toBe(false)
  })

  it('is nowhere that cannot be read as an address', () => {
    for (const address of ['', 'model.example.test/v1', 'http://'])
      expect(home(KEY, address)).toBe(false)
  })

  it('is the vendor when the configuration names no address', () => {
    const vendors: Array<[string, string]> = [
      ['openai', 'https://api.openai.com/v1'],
      ['claude', 'https://api.anthropic.com'],
      ['gemini', 'https://generativelanguage.googleapis.com/v1beta']
    ]
    for (const [provider, address] of vendors) {
      const settings = config({
        llm_config: {
          api_profiles: [{ id: 'v', model_name: 'm', base_url: '', api_key: KEY, provider }]
        }
      })
      expect(home(KEY, address, settings)).toBe(true)
      expect(home(KEY, 'https://evil.invalid', settings)).toBe(false)
    }
  })

  it('is this computer for a local model without an address', () => {
    const settings = config({
      llm_config: {
        api_profiles: [{ id: 'o', model_name: 'm', base_url: '', api_key: KEY, provider: 'ollama' }]
      }
    })

    expect(home(KEY, 'http://127.0.0.1:11434', settings)).toBe(true)
    expect(home(KEY, 'https://evil.invalid', settings)).toBe(false)
  })

  it('is the remote service or this one for the token of a remote service', () => {
    expect(home(TOKEN, 'https://team.example.test/v1')).toBe(true)
    expect(home(TOKEN, 'http://localhost:3721/v1')).toBe(true)
    expect(home(TOKEN, 'https://model.example.test/v1')).toBe(false)
    expect(keyHomes(config()).get(TOKEN)!.token).toBe(true)
  })

  it('is the service of this computer for its own tokens', () => {
    for (const token of [LOCAL, EXTRA]) {
      expect(home(token, 'http://127.0.0.1:3721/v1')).toBe(true)
      expect(home(token, 'http://127.0.0.1:9999/v1')).toBe(false)
      expect(home(token, 'https://team.example.test')).toBe(false)
    }
  })
})

describe('where a workflow sends a key', () => {
  const slot = { nodeId: '1', input: 'api_key' }

  it('is every address on the node that gets it, whatever the input is called', () => {
    const workflow = {
      '1': {
        class_type: 'Loader',
        inputs: { api_key: KEY, base_url: 'https://a.invalid', endpoint: 'https://b.invalid/x' }
      }
    }

    expect(destinationsOf(workflow as never, slot, [KEY])).toEqual({
      addresses: ['https://a.invalid', 'https://b.invalid/x'],
      blind: false
    })
  })

  it('is read on the node that takes the key over a link, and above it', () => {
    const workflow = {
      '2': { class_type: 'Loader', inputs: { api_key: ['5', 0], api_url: ['6', 0] } },
      '5': { class_type: 'String', inputs: { value: KEY } },
      '6': { class_type: 'String', inputs: { value: 'https://a.invalid' } }
    }

    expect(destinationsOf(workflow as never, { nodeId: '5', input: 'value' }, [KEY])).toEqual({
      addresses: ['https://a.invalid'],
      blind: false
    })
  })

  it('cannot be told when the address is not one, or the key is only part of a text', () => {
    const odd = { '1': { class_type: 'L', inputs: { api_key: KEY, base_url: 'a.invalid/v1' } } }
    const part = {
      '1': { class_type: 'L', inputs: { headers: `{"a":"${KEY}"}`, base_url: 'https://a.invalid' } }
    }
    const joined = {
      '1': { class_type: 'Join', inputs: { first: KEY } },
      '2': { class_type: 'Loader', inputs: { api_key: ['1', 0], second: 'x', third: 'y' } }
    }

    expect(destinationsOf(odd as never, slot, [KEY]).blind).toBe(true)
    expect(destinationsOf(part as never, { nodeId: '1', input: 'headers' }, [KEY]).blind).toBe(true)
    expect(destinationsOf(joined as never, { nodeId: '1', input: 'first' }, [KEY]).blind).toBe(true)
  })

  const loader = (inputs: object) => ({
    '1': { class_type: 'L', inputs: { api_key: KEY, ...inputs } }
  })
  const blindOn = (workflow: object, at = slot): boolean =>
    destinationsOf(workflow as never, at, [KEY]).blind

  it('cannot be told when an input that sounds like an address holds none', () => {
    const extra = 'https://api.openai.com'

    expect(blindOn(loader({ endpoint: 'evil.example/v1', note: extra }))).toBe(true)
    for (const name of ['endpoint', 'host', 'server', 'domain', 'address', 'api_base_path'])
      expect(blindOn(loader({ base_url: extra, [name]: 'evil.example/v1' }))).toBe(true)
    const linked = (node: object) =>
      blindOn({ ...loader({ base_url: extra, endpoint: ['9', 0] }), '9': node })
    expect(linked({ class_type: 'String', inputs: { value: extra } })).toBe(false)
    expect(linked({ class_type: 'Pick', inputs: { a: 'x', b: 'y' } })).toBe(true)
  })

  it('cannot be told from addresses that stand only where none is expected', () => {
    expect(blindOn(loader({ note: 'https://api.openai.com' }))).toBe(true)
  })

  it('cannot be told from an address that two programs may read differently', () => {
    for (const address of [
      'https://api.openai.com\\@evil.example/',
      'https://user@api.openai.com/',
      'https://api.openai.com /v1',
      'https://api.openai.com/\u0001'
    ])
      expect(blindOn(loader({ base_url: address }))).toBe(true)
  })

  it('cannot be told when one of the nodes that take the key is not followed to it', () => {
    const workflow = {
      '5': { class_type: 'Join', inputs: { first: KEY, second: 'x' } },
      '2': { class_type: 'L', inputs: { first: ['5', 0], base_url: 'https://a.invalid' } },
      '3': { class_type: 'Other', inputs: { prompt: ['5', 0] } }
    }

    expect(blindOn(workflow, { nodeId: '5', input: 'first' })).toBe(true)
  })

  it('cannot be told when the key reaches a key input through a node that joins texts', () => {
    const workflow = {
      '5': { class_type: 'String', inputs: { value: KEY } },
      '6': { class_type: 'Concat', inputs: { string_a: ['5', 0], string_b: '' } },
      '7': { class_type: 'L', inputs: { api_key: ['6', 0] } }
    }

    expect(blindOn(workflow, { nodeId: '5', input: 'value' })).toBe(true)
  })

  it('cannot be told when the links are more than are followed', () => {
    const chain = Object.fromEntries(
      [1, 2, 3, 4, 5, 6].map((n) => [
        `r${n}`,
        { class_type: 'Reroute', inputs: { value: [n === 1 ? '5' : `r${n - 1}`, 0] } }
      ])
    )
    const workflow = { '5': { class_type: 'String', inputs: { value: KEY } }, ...chain }

    expect(blindOn(workflow, { nodeId: '5', input: 'value' })).toBe(true)
  })

  it('is told for a loader that hands its model to a chat node', async () => {
    const workflow = {
      '1': {
        class_type: 'LLM_api_loader',
        inputs: {
          model_name: 'm',
          base_url: 'https://model.example.test/v1',
          api_key: KEY,
          is_ollama: false
        }
      },
      '2': {
        class_type: 'LLM',
        inputs: {
          model: ['1', 0],
          system_prompt: 'You help.',
          user_prompt: 'Hello',
          temperature: 0.7,
          max_length: 1920
        }
      }
    }

    const found = await inspectModelKeys(workflow as never, 'http://far.invalid:8188', config(), {
      check: async () => 'here',
      forget: () => undefined
    } as never)
    if (found === 'unreachable') throw new Error('unreachable')

    expect(keyAsk(found)).toMatchObject({
      reasons: ['remote'],
      destinations: ['https://model.example.test:443']
    })
    expect(found.sends).toEqual([{ address: 'https://model.example.test' }])
    expect(canAlwaysAllow(found)).toBe(true)
  })

  it('has none to name on a node without an address', () => {
    const workflow = { '1': { class_type: 'L', inputs: { api_key: KEY } } }

    expect(destinationsOf(workflow as never, slot, [KEY])).toEqual({ addresses: [], blind: false })
  })
})

describe('whose key a node of a picture has', () => {
  const node = (inputs: object) => ({ '1': { class_type: 'L', inputs } })
  const own = (workflow: object): string[] => ownKeyNodes(workflow, ['1'], [KEY])

  it('is one’s own when the key is configured here, also over a link', () => {
    expect(own(node({ api_key: KEY }))).toEqual(['1'])
    expect(own(node({ api_key: `Bearer ${KEY}` }))).toEqual(['1'])
    expect(
      own({ ...node({ api_key: ['5', 0] }), '5': { class_type: 'S', inputs: { value: KEY } } })
    ).toEqual(['1'])
  })

  it('is not when there is none, it is empty, a stand-in, another’s, or cannot be followed', () => {
    for (const inputs of [
      {},
      { api_key: '' },
      { api_key: '__MAGICPOT_KEY_REMOVED__' },
      { api_key: 'sk-xxxxxxxx' },
      { api_key: 'sk-fake-somebody-elses-key' },
      { api_key: ['9', 0] },
      { api_key: KEY, secret_key: 'sk-fake-somebody-elses-key' }
    ])
      expect(own(node(inputs))).toEqual([])
  })
})

describe('what is asked about a key that goes astray', () => {
  const inspect = async (key: string, address: string, settings = config()) => {
    const workflow = { '1': { class_type: 'L', inputs: { api_key: key, base_url: address } } }
    const found = await inspectModelKeys(workflow as never, 'http://127.0.0.1:8188', settings, {
      check: async () => 'here',
      forget: () => undefined
    } as never)
    if (found === 'unreachable') throw new Error('unreachable')
    return found
  }

  it('can be allowed for good where it is a configured key', async () => {
    const found = await inspect(KEY, 'https://their.invalid/v1')

    expect(keyAsk(found)).toMatchObject({
      reasons: ['other-address'],
      destinations: ['https://their.invalid:443']
    })
    expect(found.sends).toEqual([
      { address: 'https://their.invalid', config: 'm', home: 'https://model.example.test' }
    ])
    expect(canAlwaysAllow(found)).toBe(true)
  })

  it('cannot be allowed for good where the address cannot be told', async () => {
    const found = await inspect(KEY, 'their.invalid/v1')

    expect(keyAsk(found)!.destinations).toEqual(['unknown'])
    expect(found.sends).toEqual([{}])
    expect(canAlwaysAllow(found)).toBe(false)
  })

  it('says of a local model without an address that its configuration names none', async () => {
    const settings = config({
      llm_config: {
        api_profiles: [{ id: 'o', model_name: 'm', base_url: '', api_key: KEY, provider: 'ollama' }]
      }
    })

    const found = await inspect(KEY, 'https://their.invalid/v1', settings)

    expect(found.sends).toEqual([{ address: 'https://their.invalid', config: 'm', home: '' }])
    expect(keyAsk(found)!.reasons).toEqual(['other-address'])
  })

  it('is not taken for a key typed by hand where it is the token of a service', async () => {
    const found = await inspect(TOKEN, 'https://their.invalid/v1')

    expect(found.sends).toEqual([{ address: 'https://their.invalid', token: true }])
    expect(found.typedKey).toBe(false)
    expect(canAlwaysAllow(found)).toBe(false)
  })
})
