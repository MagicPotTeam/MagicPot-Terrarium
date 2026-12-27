import { describe, expect, it } from 'vitest'
import { hasRelayAddress, isRelayAddress, modelSlots } from './llmInputs'

const ID = '0123456789abcdef0123456789abcdef'

describe('the parts of a model among the slots of a form', () => {
  const template = {
    '1': {
      class_type: 'Loader',
      inputs: { model_name: 'm', base_url: ['5', 0], api_key: '', seed: 1 }
    },
    '5': { class_type: 'String', inputs: { value: 'http://here.invalid' } },
    '7': { class_type: 'UpscaleModelLoader', inputs: { model_name: 'x4' } }
  }
  const slot = modelSlots(template)

  it('are told by the name of the input, with or without the leading $', () => {
    expect(slot('1.inputs.base_url')).toEqual({ of: ['1'], address: true })
    expect(slot('$.1.inputs.api_key')).toEqual({ of: ['1'], address: false })
    expect(slot('1.inputs.model_name')).toEqual({ of: ['1'], address: false })
    expect(slot('1.inputs.seed')).toBeNull()
  })

  it('are followed up a link to where the text is written', () => {
    expect(slot('5.inputs.value')).toEqual({ of: ['1'], address: true })
  })

  it('include an address or key input the workflow does not have yet', () => {
    expect(slot('9.inputs.api_base')).toEqual({ of: ['9'], address: true })
    expect(slot('9.inputs.access_token')).toEqual({ of: ['9'], address: false })
  })

  it('include a whole node or its inputs, which would bring the parts along', () => {
    expect(slot('1')).toEqual({ of: ['1'], address: true })
    expect(slot('1.inputs')).toEqual({ of: ['1'], address: true })
  })

  it('leave the model of a node that has neither address nor key', () => {
    expect(slot('7.inputs.model_name')).toBeNull()
  })

  it('hold by the name alone when there is no workflow to read', () => {
    expect(modelSlots(null)('1.inputs.base_url')).toEqual({ of: ['1'], address: true })
  })
})

describe('an address the relay gave out', () => {
  it('is told on this computer only, with the id the relay makes', () => {
    for (const address of [
      `http://127.0.0.1:5123/r/${ID}`,
      `http://127.0.0.1:5123/r/${ID}/v1/`,
      `http://localhost:5123/r/${ID}/v1`
    ])
      expect(isRelayAddress(address)).toBe(true)
    for (const address of [
      `https://model.example.invalid/r/${ID}`,
      'http://127.0.0.1:8000/r/abc/v1',
      `http://127.0.0.1:5123/v1/${ID}`
    ])
      expect(isRelayAddress(address)).toBe(false)
  })

  it('is found wherever in a workflow it is written', () => {
    const address = `http://127.0.0.1:5123/r/${ID}/v1`
    expect(hasRelayAddress({ '5': { class_type: 'String', inputs: { value: address } } })).toBe(
      true
    )
    expect(hasRelayAddress({ '5': { class_type: 'String', inputs: { value: 'x' } } })).toBe(false)
  })
})
