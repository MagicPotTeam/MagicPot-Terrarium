import { createRef, useState } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config, type LLMAPIProfile } from '@shared/config/config'
import type { BuildEnv } from '@shared/config/buildEnv'
import type { ExeInputRef } from './types'
import buildExeInputLLMAPI from './exeInputLLMAPI'

const form = vi.hoisted(() => ({
  saved: undefined as string | undefined,
  current: undefined as string | undefined
}))
vi.mock('../../components/QAppContext', () => ({
  useQAppInputState: (_slot: string, initial: string) => {
    const [value, setValue] = useState(form.saved ?? initial)
    form.current = value
    return [value, setValue]
  }
}))

const profile = (id: string, host: string, model = 'gpt-5'): LLMAPIProfile => ({
  id,
  model_name: model,
  base_url: `https://${host}/v1`,
  api_key: `key-${id}`
})

const renderInput = (profiles: LLMAPIProfile[]) => {
  const config: Config = {
    ...DEFAULT_CONFIG,
    llm_config: { ...DEFAULT_CONFIG.llm_config, api_profiles: profiles }
  }
  const Input = buildExeInputLLMAPI(
    {
      component: 'InputLLMAPI',
      label: 'Model',
      seperateSlots: true,
      modelNameSlot: 'node.inputs.model_name',
      baseUrlSlot: 'node.inputs.base_url',
      apiKeySlot: 'node.inputs.api_key',
      isOllamaSlot: 'node.inputs.is_ollama'
    },
    {}
  )
  const ref = createRef<ExeInputRef>()
  render(<Input config={config} objectInfos={{}} buildEnv={{} as BuildEnv} ref={ref} />)
  return () => {
    const workflow = { node: { inputs: {} as Record<string, unknown> } }
    ref.current!.modifyWorkflow(workflow as never)
    return workflow.node.inputs
  }
}

describe('Quick App model choice between profiles with the same model name', () => {
  beforeEach(() => {
    form.saved = undefined
    form.current = undefined
  })

  it('runs with the profile that was picked, not the first one of that name', () => {
    const run = renderInput([profile('a', 'agent.example'), profile('b', 'other.example')])
    expect(run()).toMatchObject({ model_name: 'gpt-5', base_url: 'https://agent.example/v1' })

    fireEvent.mouseDown(screen.getByRole('combobox'))
    const options = within(screen.getByRole('listbox')).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([
      'gpt-5 (agent.example)',
      'gpt-5 (other.example)'
    ])
    act(() => fireEvent.click(options[1]))

    expect(run()).toMatchObject({
      model_name: 'gpt-5',
      base_url: 'https://other.example/v1',
      api_key: 'key-b'
    })
  })

  it('keeps a choice saved by name on the profile that came from the Quick App list', () => {
    form.saved = 'gpt-5'
    const run = renderInput([profile('a', 'agent.example'), profile('a-qapp', 'quick.example')])

    expect(run()).toMatchObject({ base_url: 'https://quick.example/v1', api_key: 'key-a-qapp' })
    expect(form.current).toBe('a-qapp')
  })

  it('still understands a choice saved by name when nothing was moved', () => {
    form.saved = 'qwen'
    const run = renderInput([
      profile('a', 'agent.example'),
      profile('b', 'first.example', 'qwen'),
      profile('c', 'second.example', 'qwen')
    ])

    expect(run()).toMatchObject({ base_url: 'https://first.example/v1' })
    expect(form.current).toBe('b')
  })

  it('falls back to the first profile when the saved choice no longer exists', () => {
    form.saved = 'deleted-id'
    const run = renderInput([profile('a', 'agent.example')])

    expect(run()).toMatchObject({ base_url: 'https://agent.example/v1' })
    expect(form.current).toBe('a')
  })
})
