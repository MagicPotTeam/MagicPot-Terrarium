import { describe, expect, it } from 'vitest'
import { hasMaskedKey, MASKED_KEY } from '@shared/comfy/maskedKey'
import { maskRecordKeys } from './recordKeyMask'

const KEY = 'sk-fake-0123456789abcdef'
const TYPED = 'sk-fake-typed-by-hand-zyxw'
const SHORT = 'ab12cd'

const node = (inputs: Record<string, unknown>, class_type = 'LlmNode') => ({ class_type, inputs })

/** The record as it comes out, and a check that what went in is as it was. */
const masked = <T>(record: T, from?: Parameters<typeof maskRecordKeys>[1]): T => {
  const before = structuredClone(record)
  const out = maskRecordKeys(record, from)
  expect(record).toEqual(before)
  expect(out).not.toBeNull()
  return out!.value
}

const historyOf = (inputs: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({
  prompt: [0, 'p-1', { '3': node(inputs) }, { client_id: 'c' }, ['9']],
  outputs: {},
  status: { status_str: 'success', completed: true, messages: [] },
  ...rest
})

describe('a key input', () => {
  it.each([TYPED, SHORT, 'qwerty', '12345678'])(
    'is emptied whatever its key %s looks like, and nothing else is touched',
    (key) => {
      const rest = { seed: 12345678, model: 'deepseek-chat', n: ['4', 0] }
      expect(masked(historyOf({ api_key: key, ...rest }))).toEqual(
        historyOf({ api_key: MASKED_KEY, ...rest })
      )
    }
  )

  it('keeps Bearer, a stand-in, an empty box, a number and a link', () => {
    const inputs = {
      access_token: `Bearer ${TYPED}`,
      api_key: 'ollama',
      auth_token: '',
      secret_key: 1234567890123456,
      apikey: ['5', 0]
    }
    expect(masked(historyOf(inputs))).toEqual(
      historyOf({ ...inputs, access_token: `Bearer ${MASKED_KEY}` })
    )
  })

  it('is emptied in what ComfyUI tells of an error', () => {
    const record = {
      current_inputs: { api_key: [TYPED], images: [[TYPED, 'other']], link: ['5', 0] },
      node_errors: {
        '3': {
          errors: [
            {
              details: `api_key: ${TYPED}`,
              extra_info: { input_name: 'api_key', received_value: TYPED }
            },
            { extra_info: { input_name: 'model', received_value: 'gpt' } }
          ]
        }
      }
    }
    expect(masked(record)).toEqual({
      current_inputs: { api_key: [MASKED_KEY], images: [[MASKED_KEY, 'other']], link: ['5', 0] },
      node_errors: {
        '3': {
          errors: [
            {
              details: `api_key: ${MASKED_KEY}`,
              extra_info: { input_name: 'api_key', received_value: MASKED_KEY }
            },
            { extra_info: { input_name: 'model', received_value: 'gpt' } }
          ]
        }
      }
    })
  })

  // What /prompt answers when a value does not pass, as it is filed in a task's history.
  it.each([TYPED, SHORT, 'qwerty'])('of a refused /prompt is emptied, with key %s', (key) => {
    const refusal = (value: string) => ({
      type: 'value_not_in_list',
      message: 'Value not in list',
      details: `api_key: '${value}' not in []`,
      extra_info: { input_name: 'api_key', input_config: [[]], received_value: value }
    })
    const history = (value: string) =>
      historyOf(
        { api_key: value },
        {
          status: {
            status_str: 'error',
            completed: false,
            messages: [['prompt_error', { node_errors: { '3': { errors: [refusal(value)] } } }]]
          }
        }
      )
    expect(masked(history(key))).toEqual(history(MASKED_KEY))
  })

  // The other shapes of ComfyUI's `validate_inputs` that quote a value.
  it.each([TYPED, SHORT])('of a failed conversion or custom check loses key %s', (key) => {
    const refusals = (value: string) => [
      {
        type: 'invalid_input_type',
        details: `api_key, ${value}, could not convert: '${value}'`,
        extra_info: {
          input_name: 'api_key',
          received_value: value,
          exception_message: `could not convert: '${value}'`
        }
      },
      {
        type: 'custom_validation_failed',
        details: `api_key - the server refused ${value}`,
        extra_info: { input_name: 'api_key' }
      }
    ]
    const record = (value: string) => ({
      workflow: { '3': node({ api_key: value }) },
      node_errors: { '3': { errors: refusals(value), class_type: 'LlmNode' } }
    })
    expect(masked(record(key))).toEqual(record(MASKED_KEY))
  })

  it('takes the default of a quick app’s entry that leads to a key input', () => {
    const app = (direct: string, linked: string) => ({
      cfg: {
        inputs: [
          { component: 'InputText', label: 'Key', slot: '2.inputs.api_key', defaultValue: direct },
          { component: 'InputText', label: 'Text', slot: '$.1.inputs.value', defaultValue: linked },
          { component: 'InputText', label: 'Cat', slot: '3.inputs.text', defaultValue: 'a cat' }
        ]
      },
      workflow: {
        '1': node({ value: '' }, 'PrimitiveString'),
        '2': node({ api_key: ['1', 0], base_url: 'https://api.example.com/v1' }),
        '3': node({ text: 'a cat' })
      }
    })
    expect(masked(app(SHORT, TYPED))).toEqual(app(MASKED_KEY, MASKED_KEY))
  })

  // A word such as `qwerty` is not looked for elsewhere, so only its own place can empty it.
  it('takes a received value of a key input that stands alone, a word as it may be', () => {
    const told = (value: string) => ({ input_name: 'api_key', received_value: value })
    expect(masked(told('qwerty'))).toEqual(told(MASKED_KEY))
  })

  it('takes a default of a key entry that is a word', () => {
    const app = (value: string) => ({
      cfg: { inputs: [{ slot: '2.inputs.api_key', defaultValue: value }] }
    })
    expect(masked(app('qwerty'))).toEqual(app(MASKED_KEY))
  })

  it('takes the key of a default out of the other words of the quick app too', () => {
    const app = (value: string) => ({
      cfg: {
        inputs: [{ slot: '2.inputs.api_key', defaultValue: value, tooltip: `starts as ${value}` }]
      }
    })
    expect(masked(app(TYPED))).toEqual(app(MASKED_KEY))
  })

  it('covers the two secrets of Comfy.org', () => {
    const extra = { api_key_comfy_org: 'short', auth_token_comfy_org: TYPED, other: 'x' }
    expect(masked({ extraData: extra })).toEqual({
      extraData: { api_key_comfy_org: MASKED_KEY, auth_token_comfy_org: MASKED_KEY, other: 'x' }
    })
  })

  it('that is named otherwise is found by where it leads', () => {
    const workflow = {
      '1': node({ value: 'qwerty-typed' }, 'PrimitiveString'),
      '2': node({ api_key: ['1', 0], base_url: 'https://api.example.com/v1' })
    }
    expect(masked(workflow)['1'].inputs).toEqual({ value: MASKED_KEY })
  })
})

describe('the same key elsewhere', () => {
  const noteOf = (key: string, note: string): string =>
    (masked(historyOf({ api_key: key }, { note })) as unknown as { note: string }).note

  it('goes from inside any text when it can be searched for', () => {
    expect(noteOf(TYPED, `401 for ${TYPED}, again ${TYPED}.`)).toBe(
      `401 for ${MASKED_KEY}, again ${MASKED_KEY}.`
    )
  })

  it('a configured key goes though no key input holds it', () => {
    expect(masked({ traceback: [`key=${KEY}`] }, { configured: [KEY] })).toEqual({
      traceback: [`key=${MASKED_KEY}`]
    })
  })

  it('is learnt from what is given besides the record', () => {
    const workflow = { '3': node({ api_key: TYPED }) }
    expect(masked({ error: `bad ${TYPED}` }, { alsoFrom: [workflow] })).toEqual({
      error: `bad ${MASKED_KEY}`
    })
  })

  it('is found as it stands in JSON inside a string', () => {
    const odd = 'sk-fake-a\\b"c-0123456789'
    expect(noteOf(odd, JSON.stringify({ sent: odd }))).toBe(JSON.stringify({ sent: MASKED_KEY }))
  })

  it('a short one with a digit goes only where it is the whole text', () => {
    expect(noteOf(SHORT, SHORT)).toBe(MASKED_KEY)
    expect(noteOf(SHORT, `Bearer ${SHORT}`)).toBe(`Bearer ${MASKED_KEY}`)
    expect(noteOf(SHORT, `file_${SHORT}.png`)).toBe(`file_${SHORT}.png`)
  })

  it('a word leaves the words as they are', () => {
    expect(noteOf('deepseek', 'deepseek')).toBe('deepseek')
    expect(noteOf('deepseek', 'use deepseek-chat')).toBe('use deepseek-chat')
  })

  it('goes from the widgets of the same node of a workflow as the page draws it', () => {
    const record = {
      prompt: { '3': node({ api_key: 'qwerty' }) },
      extra_pnginfo: {
        workflow: {
          nodes: [
            { id: 3, widgets_values: ['qwerty', 'gpt', 7] },
            { id: 4, widgets_values: ['qwerty'] }
          ]
        }
      }
    }
    expect(masked(record).extra_pnginfo.workflow.nodes).toEqual([
      { id: 3, widgets_values: [MASKED_KEY, 'gpt', 7] },
      { id: 4, widgets_values: ['qwerty'] }
    ])
  })
})

describe('what cannot be masked is not passed on', () => {
  it('a record nested too deep, or in a circle', () => {
    let deep: unknown = { api_key: TYPED }
    for (let i = 0; i < 200; i++) deep = [deep]
    expect(maskRecordKeys(deep)).toBeNull()
    const circle: Record<string, unknown> = { api_key: TYPED }
    circle.self = circle
    expect(maskRecordKeys(circle)).toBeNull()
  })

  it('a record of too many values', () => {
    expect(maskRecordKeys({ list: new Array(1_100_000).fill(1) })).toBeNull()
  })

  it('a record that throws when it is read', () => {
    const record = {
      get api_key(): string {
        throw new Error(TYPED)
      }
    }
    expect(maskRecordKeys(record)).toBeNull()
  })
})

describe('the shape of what comes out', () => {
  it('an error keeps its name, message and stack', () => {
    const out = maskRecordKeys({ error: new Error(`refused ${KEY}`) }, { configured: [KEY] })
    const error = out!.value.error
    expect(error.name).toBe('Error')
    expect(error.message).toBe(`refused ${MASKED_KEY}`)
    expect(error.stack).not.toContain(KEY)
  })

  it('masking twice changes nothing more', () => {
    const once = masked(historyOf({ api_key: TYPED }))
    expect(masked(once)).toEqual(once)
  })

  it('a masked workflow is known before it is submitted', () => {
    expect(hasMaskedKey(masked({ '3': node({ api_key: TYPED }) }))).toBe(true)
    expect(hasMaskedKey({ '3': node({ api_key: TYPED }) })).toBe(false)
    expect(hasMaskedKey(undefined)).toBe(false)
  })
})
