import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getObjectInfoMock } = vi.hoisted(() => ({ getObjectInfoMock: vi.fn() }))

vi.mock('./windowUtils', () => ({
  api: () => ({ svcComfy: { getObjectInfo: getObjectInfoMock } })
}))

// A workflow as ComfyUI's editor saves it: its widget values only make sense with the node
// definitions.
const guiWorkflow = {
  nodes: [
    { id: 1, type: 'LoadImage', inputs: [], outputs: [], widgets_values: ['a.png', 'image'] }
  ],
  links: []
}
const apiWorkflow = { '1': { class_type: 'LoadImage', inputs: { image: 'a.png' } } }
const objectInfos = {
  LoadImage: { input: { required: { image: [['a.png'], {}] } }, output: ['IMAGE'] }
}

// The module keeps fetched node definitions; each test starts from a fresh copy.
const load = () => import('./resolveImportedWorkflow')

beforeEach(() => {
  vi.resetModules()
  getObjectInfoMock.mockReset()
})

describe('resolveImportedWorkflow', () => {
  it('says ComfyUI is needed when an editor workflow cannot get node definitions', async () => {
    getObjectInfoMock.mockRejectedValue(new Error('No compatible ComfyUI instance is available'))
    const { resolveImportedWorkflow, ResolveImportedWorkflowError } = await load()

    const error = await resolveImportedWorkflow(guiWorkflow).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ResolveImportedWorkflowError)
    expect(error).toMatchObject({ code: 'object_info_unavailable' })
    // Callers that show the message keep showing the same text.
    expect(String(error)).toBe(
      'Error: 无法读取 ComfyUI 节点定义，请先连接 ComfyUI 后再导入该工作流'
    )
  })

  it('says the data holds no workflow when it does not', async () => {
    const { resolveImportedWorkflow } = await load()

    await expect(resolveImportedWorkflow({ hello: 'world' })).rejects.toMatchObject({
      code: 'unrecognized'
    })
    expect(getObjectInfoMock).not.toHaveBeenCalled()
  })

  it('returns the node definitions it fetched for an editor workflow', async () => {
    getObjectInfoMock.mockResolvedValue(objectInfos)
    const { resolveImportedWorkflow } = await load()

    const resolved = await resolveImportedWorkflow(guiWorkflow)

    expect(resolved.workflow['1']).toMatchObject({
      class_type: 'LoadImage',
      inputs: { image: 'a.png' }
    })
    expect(resolved.objectInfos).toBe(objectInfos)
  })

  it('reads an API workflow without asking ComfyUI', async () => {
    const { resolveImportedWorkflow } = await load()

    const resolved = await resolveImportedWorkflow(apiWorkflow)

    expect(resolved.workflow).toEqual(apiWorkflow)
    expect(resolved.objectInfos).toBeUndefined()
    expect(getObjectInfoMock).not.toHaveBeenCalled()
  })
})

describe('loadObjectInfosIfAvailable', () => {
  it('gives the node definitions when ComfyUI answers', async () => {
    getObjectInfoMock.mockResolvedValue(objectInfos)
    const { loadObjectInfosIfAvailable } = await load()

    await expect(loadObjectInfosIfAvailable()).resolves.toBe(objectInfos)
  })

  it('gives nothing when ComfyUI is not connected', async () => {
    getObjectInfoMock.mockRejectedValue(new Error('offline'))
    const { loadObjectInfosIfAvailable } = await load()

    await expect(loadObjectInfosIfAvailable()).resolves.toBeUndefined()
  })

  it('stops waiting for a ComfyUI that does not answer', async () => {
    vi.useFakeTimers()
    try {
      getObjectInfoMock.mockReturnValue(new Promise(() => undefined))
      const { loadObjectInfosIfAvailable } = await load()

      const pending = loadObjectInfosIfAvailable(1000)
      await vi.advanceTimersByTimeAsync(1000)

      await expect(pending).resolves.toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})
