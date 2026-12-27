import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Fragment, createElement } from 'react'

const notifyErrorMock = vi.fn()
const notifyInfoMock = vi.fn()
const getConfigMock = vi.fn()
const fetchRemoteQAppCfgMock = vi.hoisted(() => vi.fn())
vi.mock('@renderer/utils/remoteQApp', () => ({ fetchRemoteQAppCfg: fetchRemoteQAppCfgMock }))
const comfyGetViewMock = vi.fn()
const comfyUploadImageMock = vi.fn()
const qAppGetQAppCfgMock = vi.fn()
const ownLlmKeyNodesMock = vi.fn()
/** As the main process answers: the nodes whose key is the one configured here. */
const answerOwnKeys = async ({
  workflow,
  nodeIds
}: {
  workflow: Record<string, { inputs: Record<string, unknown> }>
  nodeIds: string[]
}) => ({ nodeIds: nodeIds.filter((id) => workflow[id]?.inputs.api_key === 'sk-fake-mine') })

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifyError: (message: string, duration?: number | null) => notifyErrorMock(message, duration),
    notifyInfo: (message: string) => notifyInfoMock(message)
  })
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcState: { getConfig: getConfigMock },
    svcComfy: {
      getView: comfyGetViewMock,
      uploadImage: comfyUploadImageMock
    },
    svcQApp: {
      getQAppCfg: qAppGetQAppCfgMock,
      ownLlmKeyNodes: ownLlmKeyNodesMock
    }
  })
}))

import {
  clearCachedQAppState,
  dispatchQAppFillParams,
  getGlobalQAppCache,
  QAppContextProvider,
  renameCachedQAppState,
  restoreGlobalQAppCache,
  useQAppContext,
  useQAppInputState
} from './QAppContext'
import { encodeDeferredComfyImageInputValue } from '@shared/comfy/deferredImages'
import { MASKED_KEY } from '@shared/comfy/maskedKey'

const InputStateProbe = ({ formKey, defaultValue }: { formKey: string; defaultValue: string }) => {
  const [value, setValue] = useQAppInputState(formKey, defaultValue)

  return createElement(
    Fragment,
    null,
    createElement('div', { 'data-testid': 'probe-value' }, value),
    createElement(
      'button',
      {
        type: 'button',
        onClick: () => setValue('manual override')
      },
      'set manual override'
    )
  )
}

type SizeValue = {
  width: number
  height: number
}

const ObjectInputStateProbe = ({ width, height }: SizeValue) => {
  const [value] = useQAppInputState<SizeValue>('size', { width, height })

  return createElement(
    'div',
    { 'data-testid': 'object-probe-value' },
    `${value.width}x${value.height}`
  )
}

const FormStateValueProbe = ({ formKey }: { formKey: string }) => {
  const { formState } = useQAppContext()
  const value = formState.get(formKey)

  return createElement(
    'div',
    { 'data-testid': 'form-state-value' },
    typeof value === 'string' ? value : JSON.stringify(value ?? null)
  )
}

const ContextSnapshotProbe = ({ formKey }: { formKey: string }) => {
  const { currentQAppKey, formState, qAppCfg, workflow, isLoading } = useQAppContext()
  const value = formState.get(formKey)

  return createElement(
    'div',
    { 'data-testid': 'context-snapshot' },
    JSON.stringify({
      currentQAppKey,
      formValue: value ?? null,
      hasCfg: Boolean(qAppCfg),
      hasWorkflow: Boolean(workflow),
      isLoading
    })
  )
}

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const FormStateMutationProbe = ({ formKey, value }: { formKey: string; value: string }) => {
  const { setFormStateValue } = useQAppContext()

  return createElement(
    'button',
    {
      type: 'button',
      onClick: () => setFormStateValue(formKey, value)
    },
    `set ${formKey}`
  )
}

const SubmitIdentityProbe = ({
  clientId,
  sessionKey
}: {
  clientId?: string
  sessionKey?: string
}) => {
  const { submitClientId, submitSessionKey, setSubmitClientId, setSubmitSessionKey } =
    useQAppContext()

  return createElement(
    Fragment,
    null,
    createElement('div', { 'data-testid': 'submit-client-id' }, submitClientId || ''),
    createElement('div', { 'data-testid': 'submit-session-key' }, submitSessionKey || ''),
    createElement(
      'button',
      {
        type: 'button',
        onClick: () => setSubmitClientId(clientId)
      },
      'set submit client'
    ),
    createElement(
      'button',
      {
        type: 'button',
        onClick: () => setSubmitClientId(undefined)
      },
      'clear submit client'
    ),
    createElement(
      'button',
      {
        type: 'button',
        onClick: () => setSubmitSessionKey(sessionKey)
      },
      'set submit session'
    ),
    createElement(
      'button',
      {
        type: 'button',
        onClick: () => setSubmitSessionKey(undefined)
      },
      'clear submit session'
    )
  )
}

describe('QAppContext cache helpers', () => {
  beforeEach(() => {
    notifyErrorMock.mockClear()
    comfyGetViewMock.mockReset()
    comfyUploadImageMock.mockReset()
    qAppGetQAppCfgMock.mockReset()
    clearCachedQAppState()
  })

  it('clears stale cache for same-name quick app saves', () => {
    restoreGlobalQAppCache({
      demo: {
        cfg: { name: 'old demo' },
        workflow: { '1': { class_type: 'OldNode' } },
        formState: { prompt: 'stale prompt', strength: 0.5 }
      }
    })

    clearCachedQAppState('demo')

    expect(getGlobalQAppCache()).toEqual({})
  })

  it('dispatches cache-invalidated event when clearing a specific key', () => {
    const handler = vi.fn()
    window.addEventListener('qapp:cache-invalidated', handler)

    restoreGlobalQAppCache({
      myApp: {
        cfg: { name: 'my app' },
        workflow: { '1': { class_type: 'Node' } },
        formState: { prompt: 'old' }
      }
    })

    clearCachedQAppState('myApp')

    expect(handler).toHaveBeenCalledTimes(1)
    const event = handler.mock.calls[0][0] as CustomEvent
    expect(event.detail).toEqual({ key: 'myApp' })

    window.removeEventListener('qapp:cache-invalidated', handler)
  })

  it('moves cache to the renamed key and overwrites stale target cache', () => {
    restoreGlobalQAppCache({
      source: {
        cfg: { name: 'fresh source' },
        workflow: { '1': { class_type: 'FreshNode' } },
        formState: { prompt: 'fresh prompt' }
      },
      target: {
        cfg: { name: 'stale target' },
        workflow: { '9': { class_type: 'StaleNode' } },
        formState: { prompt: 'stale prompt' }
      }
    })

    renameCachedQAppState('source', 'target')

    expect(getGlobalQAppCache()).toEqual({
      target: {
        cfg: { name: 'fresh source' },
        workflow: { '1': { class_type: 'FreshNode' } },
        formState: { prompt: 'fresh prompt' }
      }
    })
  })
})

describe('useQAppInputState', () => {
  beforeEach(() => {
    notifyErrorMock.mockClear()
    comfyGetViewMock.mockReset()
    comfyUploadImageMock.mockReset()
    qAppGetQAppCfgMock.mockReset()
    clearCachedQAppState()
  })

  it('resets to the latest default value when the same quick app key is reused with fresh params', () => {
    const { rerender } = render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <InputStateProbe formKey="prompt" defaultValue="old prompt" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('probe-value').textContent).toBe('old prompt')

    rerender(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <InputStateProbe formKey="prompt" defaultValue="new prompt" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('probe-value').textContent).toBe('new prompt')
  })

  it('keeps user-entered values when only the default value changes', () => {
    const { rerender } = render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <InputStateProbe formKey="prompt" defaultValue="old prompt" />
      </QAppContextProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'set manual override' }))
    expect(screen.getByTestId('probe-value').textContent).toBe('manual override')

    rerender(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <InputStateProbe formKey="prompt" defaultValue="new prompt" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('probe-value').textContent).toBe('manual override')
  })

  it('restores persisted quick app input values after the in-memory cache is empty', () => {
    localStorage.setItem(
      'qapp.formState.v1.demo',
      JSON.stringify({ prompt: 'persisted prompt', size: { width: 768, height: 1024 } })
    )

    const { rerender } = render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <InputStateProbe formKey="prompt" defaultValue="default prompt" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('probe-value').textContent).toBe('persisted prompt')

    rerender(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <ObjectInputStateProbe width={512} height={512} />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('object-probe-value').textContent).toBe('768x1024')
  })

  it('writes user-entered quick app input values to persistent storage', () => {
    render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <InputStateProbe formKey="prompt" defaultValue="old prompt" />
      </QAppContextProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'set manual override' }))

    expect(JSON.parse(localStorage.getItem('qapp.formState.v1.demo') || '{}')).toMatchObject({
      prompt: 'manual override'
    })
  })

  it('keeps what the form holds where a record had its key taken out', async () => {
    ownLlmKeyNodesMock.mockImplementation(answerOwnKeys)
    const input = (slot: string) => ({ label: slot, component: 'InputString', slot })
    const slots = ['1.inputs.api_key', '1.inputs.model', '1.inputs.prompt']
    restoreGlobalQAppCache({
      demo: {
        cfg: { icon: 'image', inputs: slots.map(input) },
        workflow: { '1': { inputs: { api_key: '', model: '', prompt: '' } } },
        formState: { '1.inputs.api_key': 'sk-fake-typed-by-hand' }
      }
    })
    render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        {slots.map((slot) => (
          <InputStateProbe key={slot} formKey={slot} defaultValue="" />
        ))}
      </QAppContextProvider>
    )

    act(() => {
      dispatchQAppFillParams({
        qAppKey: 'demo',
        workflow: {
          '1': {
            class_type: 'LlmNode',
            inputs: { api_key: MASKED_KEY, model: 'deepseek-chat', prompt: 'a cat' }
          }
        }
      })
    })

    await waitFor(() => expect(screen.getAllByTestId('probe-value')[2]!.textContent).toBe('a cat'))
    await waitFor(() => expect(ownLlmKeyNodesMock).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.getAllByTestId('probe-value')[0]!.textContent).toBe('sk-fake-typed-by-hand')
    expect(screen.getAllByTestId('probe-value')[1]!.textContent).toBe('')
  })

  // A record has a configured key taken out of any text it stands in, not only out of a key box.
  it('keeps what a box outside the model holds where a record had a key taken out of it', async () => {
    const input = (slot: string) => ({ label: slot, component: 'InputString', slot })
    const slots = ['1.inputs.headers', '1.inputs.prompt']
    const typed = 'Authorization: Bearer sk-fake-typed-by-hand'
    restoreGlobalQAppCache({
      demo: {
        cfg: { icon: 'image', inputs: slots.map(input) },
        workflow: { '1': { inputs: { headers: '', prompt: '' } } },
        formState: { '1.inputs.headers': typed }
      }
    })
    render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        {slots.map((slot) => (
          <InputStateProbe key={slot} formKey={slot} defaultValue="" />
        ))}
      </QAppContextProvider>
    )

    act(() => {
      dispatchQAppFillParams({
        qAppKey: 'demo',
        workflow: {
          '1': {
            class_type: 'HttpRequestNode',
            inputs: { headers: `Authorization: Bearer ${MASKED_KEY}`, prompt: 'a cat' }
          }
        }
      })
    })

    await waitFor(() => expect(screen.getAllByTestId('probe-value')[1]!.textContent).toBe('a cat'))
    expect(screen.getAllByTestId('probe-value')[0]!.textContent).toBe(typed)
  })

  describe('the model address, key and name of a dropped workflow', () => {
    const SLOTS = ['1.inputs.model_name', '1.inputs.base_url', '1.inputs.api_key']
    const MINE = ['my-model', 'https://mine.example.test/v1', 'sk-fake-typed-by-hand']
    const separate = {
      label: 'llm',
      component: 'InputLLMAPI',
      seperateSlots: true,
      modelNameSlot: SLOTS[0],
      baseUrlSlot: SLOTS[1],
      apiKeySlot: SLOTS[2]
    }
    const whole = {
      label: 'llm',
      component: 'InputLLMAPI',
      seperateSlots: false,
      nodeSlot: '1.inputs'
    }
    const text = (slot: string) => ({ label: slot, component: 'InputString', slot })
    const shapes = [
      ['separate slots', [separate]],
      ['one node slot', [whole]],
      ['plain text boxes', SLOTS.map(text)]
    ] as const
    const others = (apiKey: unknown) => ({
      model_name: 'their-model',
      base_url: 'https://theirs.example.test/v1',
      ...(apiKey === undefined ? {} : { api_key: apiKey })
    })

    beforeEach(() => {
      notifyInfoMock.mockClear()
      ownLlmKeyNodesMock.mockReset().mockImplementation(answerOwnKeys)
    })

    const show = (inputs: readonly object[]) => {
      restoreGlobalQAppCache({
        demo: {
          cfg: { icon: 'image', inputs: [...inputs, text('1.inputs.prompt')] },
          workflow: {
            '1': { inputs: { model_name: '', base_url: '', api_key: '', prompt: '' } }
          },
          formState: Object.fromEntries(SLOTS.map((slot, i) => [slot, MINE[i]]))
        }
      })
      render(
        <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
          {[...SLOTS, '1.inputs.prompt'].map((slot) => (
            <FormStateValueProbe key={slot} formKey={slot} />
          ))}
        </QAppContextProvider>
      )
    }
    const drop = async (inputs: object, prompt = 'a cat') => {
      await act(async () => {
        dispatchQAppFillParams({
          qAppKey: 'demo',
          workflow: { '1': { class_type: 'LlmNode', inputs: { ...inputs, prompt } } }
        })
      })
      await waitFor(() => expect(values()[3]).toBe(prompt))
    }
    const values = () =>
      screen.getAllByTestId('form-state-value').map((element) => element.textContent)

    describe.each(shapes)('through %s', (_name, inputs) => {
      it.each([
        ['an empty key', ''],
        ['no key', undefined],
        ['the stand-in', MASKED_KEY],
        ['another’s key', 'sk-fake-somebody-elses']
      ])('leaves all three as they were with %s, and says so', async (_what, apiKey) => {
        show(inputs)

        await drop(others(apiKey))

        await waitFor(() => expect(notifyInfoMock).toHaveBeenCalledTimes(1))
        expect(values().slice(0, 3)).toEqual(MINE)
        const kept = getGlobalQAppCache().demo as { formState: Record<string, unknown> }
        expect(kept.formState['1.inputs.base_url']).toBe(MINE[1])
      })

      it('takes all three with a key of one’s own', async () => {
        show(inputs)

        await drop(others('sk-fake-mine'))

        await waitFor(() =>
          expect(values().slice(0, 3)).toEqual([
            'their-model',
            'https://theirs.example.test/v1',
            'sk-fake-mine'
          ])
        )
        expect(notifyInfoMock).not.toHaveBeenCalled()
      })
    })

    it.each([
      ['the address in the form', MINE[1]],
      ['an address the relay gave out', `http://127.0.0.1:5123/r/${'0'.repeat(32)}/v1`],
      ['empty', '']
    ])('says nothing when the address left out is %s', async (_what, baseUrl) => {
      show([separate])

      await drop({ ...others(MASKED_KEY), base_url: baseUrl })

      await act(async () => {})
      expect(values().slice(0, 3)).toEqual(MINE)
      expect(notifyInfoMock).not.toHaveBeenCalled()
    })

    it('takes nothing when it cannot be told whose the key is', async () => {
      ownLlmKeyNodesMock.mockRejectedValue(new Error('no'))
      vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      show([separate])

      await drop(others('sk-fake-mine'))

      await act(async () => {})
      expect(values().slice(0, 3)).toEqual(MINE)
    })

    it('ignores the answer for a filling that another has followed', async () => {
      const first = createDeferred<{ nodeIds: string[] }>()
      ownLlmKeyNodesMock.mockReturnValueOnce(first.promise)
      show([separate])

      await drop(others('sk-fake-mine'))
      await drop(others(''), 'a dog')
      await act(async () => first.resolve({ nodeIds: ['1'] }))

      expect(values().slice(0, 3)).toEqual(MINE)
    })
  })

  it('fills deferred Comfy image params without fetching or reuploading the image', async () => {
    const deferredValue = encodeDeferredComfyImageInputValue({
      fileName: 'reference.png',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,cmVmZXJlbmNl',
      sizeBytes: 9
    })

    restoreGlobalQAppCache({
      demo: {
        cfg: {
          icon: 'image',
          inputs: [
            {
              label: 'Reference',
              component: 'InputComfyImage',
              slot: '1.inputs.image'
            }
          ]
        },
        workflow: { '1': { inputs: { image: '' } } },
        formState: {}
      }
    })

    render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <FormStateValueProbe formKey="1.inputs.image" />
      </QAppContextProvider>
    )

    fireEvent(
      window,
      new CustomEvent('qapp:fillParams', {
        detail: { workflow: { '1': { inputs: { image: deferredValue } } } }
      })
    )

    await waitFor(() => {
      expect(screen.getByTestId('form-state-value').textContent).toBe(deferredValue)
    })
    expect(comfyGetViewMock).not.toHaveBeenCalled()
    expect(comfyUploadImageMock).not.toHaveBeenCalled()
  })

  it('does not downgrade a blank scoped fill-param dispatch to a global fill', async () => {
    restoreGlobalQAppCache({
      demo: {
        cfg: {
          inputs: [
            {
              label: 'Prompt',
              component: 'InputPrompt',
              slot: '1.inputs.text'
            }
          ]
        },
        workflow: { '1': { inputs: { text: '' } } },
        formState: {}
      }
    })

    render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <FormStateValueProbe formKey="1.inputs.text" />
      </QAppContextProvider>
    )

    const dispatchSpy = vi.spyOn(window, 'dispatchEvent')
    dispatchQAppFillParams({
      qAppKey: '   ',
      workflow: { '1': { inputs: { text: 'should not fill' } } }
    })

    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(dispatchSpy).not.toHaveBeenCalled()
    expect(screen.getByTestId('form-state-value').textContent).toBe('null')
    dispatchSpy.mockRestore()
  })

  it('keeps a keyed fill pending until the provider mounts and fetches its config', async () => {
    const serverFetch = createDeferred<{
      cfg: { inputs: Array<{ label: string; component: 'InputPrompt'; slot: string }> }
      workflow: Record<string, never>
    }>()
    qAppGetQAppCfgMock.mockReturnValueOnce(serverFetch.promise)
    const workflow = { '1': { inputs: { text: 'filled after server fetch' } } }

    dispatchQAppFillParams({ qAppKey: 'server-app', workflow })

    render(
      <QAppContextProvider qAppKey="server-app">
        <FormStateValueProbe formKey="1.inputs.text" />
      </QAppContextProvider>
    )

    expect(qAppGetQAppCfgMock).toHaveBeenCalledWith({ key: 'server-app' })
    expect(screen.getByTestId('form-state-value').textContent).toBe('null')

    await act(async () => {
      serverFetch.resolve({
        cfg: {
          inputs: [
            {
              label: 'Prompt',
              component: 'InputPrompt',
              slot: '1.inputs.text'
            }
          ]
        },
        workflow: {}
      })
      await serverFetch.promise
    })

    await waitFor(() => {
      expect(screen.getByTestId('form-state-value').textContent).toBe('filled after server fetch')
    })
  })

  it('scopes keyed fill-param events to the matching quick app and applies them after mount', async () => {
    restoreGlobalQAppCache({
      old: {
        cfg: {
          inputs: [
            {
              label: 'Prompt',
              component: 'InputPrompt',
              slot: '1.inputs.text'
            }
          ]
        },
        workflow: { '1': { inputs: { text: '' } } },
        formState: {}
      },
      next: {
        cfg: {
          inputs: [
            {
              label: 'Prompt',
              component: 'InputPrompt',
              slot: '1.inputs.text'
            }
          ]
        },
        workflow: { '1': { inputs: { text: '' } } },
        formState: {}
      }
    })

    const workflow = { '1': { inputs: { text: 'restored for next app' } } }
    const { rerender } = render(
      <QAppContextProvider qAppKey="old" skipServerFetch={true}>
        <FormStateValueProbe formKey="1.inputs.text" />
      </QAppContextProvider>
    )

    dispatchQAppFillParams({ qAppKey: 'next', workflow })

    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(screen.getByTestId('form-state-value').textContent).toBe('null')

    rerender(
      <QAppContextProvider qAppKey="next" skipServerFetch={true}>
        <FormStateValueProbe formKey="1.inputs.text" />
      </QAppContextProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId('form-state-value').textContent).toBe('restored for next app')
    })
  })

  it('clears stale form state when an unkeyed provider changes quick app keys', async () => {
    restoreGlobalQAppCache({
      old: {
        cfg: { inputs: [] },
        workflow: {},
        formState: { prompt: 'old prompt' }
      }
    })

    const { rerender } = render(
      <QAppContextProvider qAppKey="old" skipServerFetch={true}>
        <FormStateValueProbe formKey="prompt" />
        <FormStateMutationProbe formKey="prompt" value="fresh next prompt" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('form-state-value').textContent).toBe('old prompt')

    rerender(
      <QAppContextProvider qAppKey="next" skipServerFetch={true}>
        <FormStateValueProbe formKey="prompt" />
        <FormStateMutationProbe formKey="prompt" value="fresh next prompt" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('form-state-value').textContent).toBe('null')
    await waitFor(() => {
      expect(screen.getByTestId('form-state-value').textContent).toBe('null')
    })
    expect(localStorage.getItem('qapp.formState.v1.next')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'set prompt' }))

    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('qapp.formState.v1.next') || '{}')).toMatchObject({
        prompt: 'fresh next prompt'
      })
      expect(getGlobalQAppCache()).toMatchObject({
        next: {
          formState: { prompt: 'fresh next prompt' }
        }
      })
    })
  })

  it('does not expose old cfg/workflow/form state during an unkeyed quick app change render', () => {
    restoreGlobalQAppCache({
      old: {
        cfg: { name: 'old cfg', inputs: [] },
        workflow: { '1': { class_type: 'OldNode', inputs: {} } },
        formState: { prompt: 'old prompt' }
      }
    })

    const { rerender } = render(
      <QAppContextProvider qAppKey="old" skipServerFetch={true}>
        <ContextSnapshotProbe formKey="prompt" />
      </QAppContextProvider>
    )

    expect(JSON.parse(screen.getByTestId('context-snapshot').textContent || '{}')).toMatchObject({
      currentQAppKey: 'old',
      formValue: 'old prompt',
      hasCfg: true,
      hasWorkflow: true,
      isLoading: false
    })

    rerender(
      <QAppContextProvider qAppKey="next" skipServerFetch={true}>
        <ContextSnapshotProbe formKey="prompt" />
      </QAppContextProvider>
    )

    expect(JSON.parse(screen.getByTestId('context-snapshot').textContent || '{}')).toMatchObject({
      currentQAppKey: 'next',
      formValue: null,
      hasCfg: false,
      hasWorkflow: false
    })
  })

  it('unblocks cache writeback when skipServerFetch handles a cache invalidation', async () => {
    restoreGlobalQAppCache({
      demo: {
        cfg: { inputs: [] },
        workflow: {},
        formState: { prompt: 'stale prompt' }
      }
    })

    render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <FormStateValueProbe formKey="prompt" />
        <FormStateMutationProbe formKey="prompt" value="fresh prompt" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('form-state-value').textContent).toBe('stale prompt')

    act(() => {
      clearCachedQAppState('demo')
    })
    await waitFor(() => {
      expect(screen.getByTestId('form-state-value').textContent).toBe('null')
    })

    fireEvent.click(screen.getByRole('button', { name: 'set prompt' }))

    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('qapp.formState.v1.demo') || '{}')).toMatchObject({
        prompt: 'fresh prompt'
      })
      expect(getGlobalQAppCache()).toMatchObject({
        demo: {
          formState: { prompt: 'fresh prompt' }
        }
      })
    })
  })

  it('keeps restored deferred image form state stable across rerenders', async () => {
    const deferredValue = encodeDeferredComfyImageInputValue({
      fileName: 'persisted-reference.png',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,cGVyc2lzdGVk',
      sizeBytes: 9
    })
    localStorage.setItem(
      'qapp.formState.v1.demo',
      JSON.stringify({ '1.inputs.image': deferredValue })
    )
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')

    const { rerender } = render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <FormStateValueProbe formKey="1.inputs.image" />
      </QAppContextProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId('form-state-value').textContent).toBe(deferredValue)
      expect(setItemSpy).toHaveBeenCalled()
    })
    setItemSpy.mockClear()

    rerender(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <FormStateValueProbe formKey="1.inputs.image" />
      </QAppContextProvider>
    )
    rerender(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <FormStateValueProbe formKey="1.inputs.image" />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('form-state-value').textContent).toBe(deferredValue)
    expect(setItemSpy).not.toHaveBeenCalled()
    setItemSpy.mockRestore()
  })

  it('does not persist equivalent object defaults on rerender', () => {
    const { rerender } = render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <ObjectInputStateProbe width={512} height={512} />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('object-probe-value').textContent).toBe('512x512')

    rerender(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <ObjectInputStateProbe width={512} height={512} />
      </QAppContextProvider>
    )
    rerender(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <ObjectInputStateProbe width={512} height={512} />
      </QAppContextProvider>
    )

    expect(getGlobalQAppCache()).toEqual({
      demo: {
        cfg: null,
        workflow: null,
        formState: {}
      }
    })
  })
})

describe('QAppContext remote quick app', () => {
  beforeEach(() => {
    notifyInfoMock.mockClear()
    getConfigMock.mockResolvedValue({
      config: { remote_llm_server_config: { server_origin: 'http://127.0.0.1:1' } }
    })
    clearCachedQAppState()
  })

  it.each([
    ['says so when keys were left out', 2, 1],
    ['says nothing when none were', 0, 0],
    ['says nothing to an older server that does not tell', undefined, 0]
  ])('%s', async (_what, keysRemoved, told) => {
    fetchRemoteQAppCfgMock.mockReset().mockResolvedValue({
      cfg: { icon: '', inputs: [], autoInputs: [] },
      workflow: { '1': { class_type: 'LlmNode', inputs: { api_key: '' } } },
      keysRemoved
    })

    render(
      <QAppContextProvider qAppKey="~remote/demo">
        <span>ready</span>
      </QAppContextProvider>
    )

    await waitFor(() => expect(fetchRemoteQAppCfgMock).toHaveBeenCalled())
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(notifyInfoMock).toHaveBeenCalledTimes(told)
    if (told) expect(notifyInfoMock.mock.calls[0]![0]).toMatch(/was not sent with it/)
  })
})

describe('QAppContext submit identity', () => {
  beforeEach(() => {
    notifyErrorMock.mockClear()
    comfyGetViewMock.mockReset()
    comfyUploadImageMock.mockReset()
    qAppGetQAppCfgMock.mockReset()
    clearCachedQAppState()
  })

  it('stores and clears the submit client and session identity through context state', () => {
    render(
      <QAppContextProvider qAppKey="demo" skipServerFetch={true}>
        <SubmitIdentityProbe clientId=" renderer-panel " sessionKey=" quickapp:topic:demo " />
      </QAppContextProvider>
    )

    expect(screen.getByTestId('submit-client-id').textContent).toBe('')
    expect(screen.getByTestId('submit-session-key').textContent).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'set submit client' }))
    expect(screen.getByTestId('submit-client-id').textContent).toBe('renderer-panel')

    fireEvent.click(screen.getByRole('button', { name: 'set submit session' }))
    expect(screen.getByTestId('submit-session-key').textContent).toBe('quickapp:topic:demo')

    fireEvent.click(screen.getByRole('button', { name: 'clear submit client' }))
    expect(screen.getByTestId('submit-client-id').textContent).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'clear submit session' }))
    expect(screen.getByTestId('submit-session-key').textContent).toBe('')
  })
})
