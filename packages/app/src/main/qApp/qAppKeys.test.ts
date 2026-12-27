import { describe, expect, it } from 'vitest'
import { MASKED_KEY } from '@shared/comfy/maskedKey'
import { clearQAppKeys } from './qAppKeys'

const KEY = 'sk-fake-0123456789abcdef'
const MINE = 'sk-fake-mine-9876543210'
const node = (inputs: Record<string, unknown>) => ({ class_type: 'LlmNode', inputs })
const cleared = <T extends object>(content: T, keep: string[] = []) => {
  const out = clearQAppKeys(content, { configured: [MINE], keep })
  expect(out).not.toBeNull()
  return out!
}

describe('a quick app without its keys', () => {
  it('empties key inputs, copies of the key and the texts of the form', () => {
    const app = {
      cfg: {
        icon: '',
        inputs: [{ component: 'InputText', label: 'K', slot: '1.inputs.api_key', placeholder: KEY }]
      },
      workflow: {
        '1': node({ api_key: KEY, note: `use ${KEY}`, model: 'deepseek-chat' }),
        '2': node({ api_key: ['3', 0] }),
        '3': { class_type: 'PrimitiveString', inputs: { value: 'typed-by-hand-123' } }
      },
      manifest: { name: 'demo', description: `made with ${KEY}` }
    }
    const before = structuredClone(app)

    const out = cleared(app)

    expect(JSON.stringify(out.content)).not.toContain(KEY)
    expect(JSON.stringify(out.content)).not.toContain('typed-by-hand-123')
    expect(JSON.stringify(out.content)).not.toContain(MASKED_KEY)
    expect(out.content.workflow['1']!.inputs).toEqual({
      api_key: '',
      note: 'use ',
      model: 'deepseek-chat'
    })
    expect(out.content.manifest.description).toBe('made with ')
    expect(out.removed).toBeGreaterThan(0)
    expect(out.needsKey).toBe(true)
    expect(app).toEqual(before)
  })

  it('keeps the keys it is told to keep, and no other', () => {
    const app = {
      workflow: {
        '1': node({ api_key: MINE, note: `mine ${MINE}` }),
        '2': node({ api_key: `Bearer ${MINE}` }),
        '3': node({ api_key: KEY })
      }
    }

    const out = cleared(app, [MINE])

    expect(out.content.workflow['1']!.inputs).toEqual({ api_key: MINE, note: `mine ${MINE}` })
    expect(out.content.workflow['2']!.inputs.api_key).toBe(`Bearer ${MINE}`)
    expect(out.content.workflow['3']!.inputs.api_key).toBe('')
    expect(out.removed).toBe(1)
    expect(cleared(app).content.workflow['1']!.inputs.api_key).toBe('')
  })

  it('empties a stand-in that came from a record', () => {
    const out = cleared({ workflow: { '1': node({ api_key: MASKED_KEY }) } })
    expect(out.content.workflow['1']!.inputs.api_key).toBe('')
    expect(out).toMatchObject({ removed: 1, needsKey: true })
  })

  it('empties the access parameters of download links, and only those', () => {
    const out = cleared({
      cfg: {
        customNodeUrls: ['https://git.example.com/a.git?access_token=abc&ref=main'],
        requiredModels: [
          {
            name: 'm',
            url: 'https://h.example.com/m?api_key=abc&sig=def&X-Amz-Signature=ff&design=2#top'
          }
        ]
      }
    })

    expect(out.content.cfg).toEqual({
      customNodeUrls: ['https://git.example.com/a.git?access_token=&ref=main'],
      requiredModels: [
        {
          name: 'm',
          url: 'https://h.example.com/m?api_key=&sig=&X-Amz-Signature=&design=2#top'
        }
      ]
    })
    expect(out.removed).toBe(2)
  })

  it.each([
    ['AutoLLMAPI with its node', { autoInputs: [{ component: 'AutoLLMAPI', nodeSlot: '1' }] }],
    [
      'InputLLMAPI with separate slots',
      {
        inputs: [
          { component: 'InputLLMAPI', seperateSlots: true, apiKeySlot: '$.1.inputs.api_key' }
        ]
      }
    ]
  ])('asks for no key where %s fills it', (_how, cfg) => {
    expect(cleared({ cfg, workflow: { '1': node({ api_key: KEY }) } }).needsKey).toBe(false)
  })

  it('asks for a key only where one is missing', () => {
    expect(cleared({ workflow: { '1': node({ text: '' }) } }).needsKey).toBe(false)
    expect(cleared({ workflow: { '1': node({ api_key: MINE }) } }, [MINE]).needsKey).toBe(false)
    expect(cleared({ workflow: { '1': node({ api_key: '' }) } }).needsKey).toBe(true)
  })

  it('sees a key that is missing from the text node that feeds it', () => {
    const app = (value: string) => ({
      workflow: {
        '1': node({ api_key: ['2', 0] }),
        '2': { class_type: 'PrimitiveString', inputs: { value } }
      }
    })
    expect(cleared(app('')).needsKey).toBe(true)
    expect(cleared(app(MINE), [MINE]).needsKey).toBe(false)
  })

  it('tells a key that was missing from one that was only taken out', () => {
    const app = (value: string) => ({ workflow: { '1': node({ api_key: value }) } })
    expect(cleared(app(KEY))).toMatchObject({ needsKey: true, lacksKey: false })
    expect(cleared(app(''))).toMatchObject({ needsKey: true, lacksKey: true })
  })

  it('hands nothing on when the keys cannot be taken out', () => {
    let deep: unknown = KEY
    for (let i = 0; i < 200; i++) deep = [deep]
    expect(clearQAppKeys({ workflow: deep }, { configured: [] })).toBeNull()
  })
})
