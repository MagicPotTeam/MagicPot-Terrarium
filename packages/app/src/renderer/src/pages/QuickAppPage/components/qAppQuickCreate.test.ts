import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getObjectInfoMock, clearQAppKeysMock } = vi.hoisted(() => ({
  getObjectInfoMock: vi.fn(),
  clearQAppKeysMock: vi.fn()
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcComfy: { getObjectInfo: getObjectInfoMock },
    svcQApp: { clearQAppKeys: clearQAppKeysMock }
  })
}))

const labels = {
  image: 'Image',
  mask: 'Mask',
  video: 'Video',
  prompt: 'Prompt',
  negativePrompt: 'Negative prompt',
  seed: 'Seed'
}

const jsonFile = (data: unknown, name = 'flow.json') =>
  new File([JSON.stringify(data)], name, { type: 'application/json' })

// The node definitions are kept between calls; each test starts from fresh modules.
const load = () => import('./qAppQuickCreate')

beforeEach(() => {
  vi.resetModules()
  getObjectInfoMock.mockReset().mockRejectedValue(new Error('ComfyUI is not connected'))
  clearQAppKeysMock.mockReset().mockImplementation(async (req) => ({
    cfg: req.cfg,
    workflow: req.workflow,
    removed: 0,
    needsKey: false
  }))
})

describe('buildQAppQuickCreateDraft', () => {
  const llm = { '1': { class_type: 'LlmNode', inputs: { api_key: 'sk-fake-0123456789' } } }
  const build = async () => {
    const { buildQAppQuickCreateDraft } = await load()
    return buildQAppQuickCreateDraft(jsonFile(llm), { labels, fallbackCategory: 'image' })
  }

  it('drafts what is left after the keys that are not the user’s own are taken out', async () => {
    clearQAppKeysMock.mockImplementation(async (req) => ({
      cfg: req.cfg,
      workflow: { '1': { class_type: 'LlmNode', inputs: { api_key: '' } } },
      removed: 1,
      needsKey: true
    }))

    const draft = await build()

    expect(clearQAppKeysMock).toHaveBeenCalledWith(
      expect.objectContaining({ workflow: llm, keepConfigured: true })
    )
    expect(draft.workflow['1']!.inputs).toEqual({ api_key: '' })
    expect(draft.needsKey).toBe(true)
  })

  it('makes no draft when the keys cannot be dealt with', async () => {
    clearQAppKeysMock.mockRejectedValue(new Error('no'))
    await expect(build()).rejects.toMatchObject({ code: 'keys_not_cleared' })
  })

  it('says ComfyUI is needed for an editor workflow it cannot read without it', async () => {
    const { buildQAppQuickCreateDraft } = await load()
    const editorWorkflow = {
      nodes: [{ id: 1, type: 'LoadImage', inputs: [], outputs: [], widgets_values: ['a.png'] }],
      links: []
    }

    await expect(
      buildQAppQuickCreateDraft(jsonFile(editorWorkflow), { labels, fallbackCategory: 'image' })
    ).rejects.toMatchObject({ code: 'comfy_unavailable' })
  })

  it('says the file holds no workflow when it does not', async () => {
    const { buildQAppQuickCreateDraft } = await load()

    await expect(
      buildQAppQuickCreateDraft(jsonFile({ hello: 'world' }), {
        labels,
        fallbackCategory: 'image'
      })
    ).rejects.toMatchObject({ code: 'read_failed' })
  })

  it('offers the prompt and seed kept in Primitive nodes', async () => {
    const { buildQAppQuickCreateDraft } = await load()
    const workflow = {
      '3': {
        class_type: 'KSampler',
        inputs: { seed: ['9', 0], positive: ['6', 0], negative: ['7', 0], model: ['4', 0] }
      },
      '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
      '5': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'a cat' } },
      '6': { class_type: 'CLIPTextEncode', inputs: { text: ['5', 0], clip: ['4', 1] } },
      '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
      '8': { class_type: 'SaveImage', inputs: { filename_prefix: 'out', images: ['3', 0] } },
      '9': { class_type: 'PrimitiveInt', inputs: { value: 0 } }
    }

    const draft = await buildQAppQuickCreateDraft(jsonFile(workflow, 'cat.json'), {
      labels,
      fallbackCategory: 'image'
    })

    expect(draft.name).toBe('cat')
    expect(draft.cfg.inputs).toEqual([
      { label: 'Prompt', component: 'InputPrompt', slot: '$.5.inputs.value' },
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.7.inputs.text' },
      { label: 'Seed', component: 'InputSeed', slot: '$.9.inputs.value' }
    ])
  })

  it("uses ComfyUI's node definitions when it can get them", async () => {
    getObjectInfoMock.mockResolvedValue({
      FancyCaption: {
        input: { required: { caption: ['STRING', { multiline: true, dynamicPrompts: true }] } }
      },
      // A settings node's multiline notes are not prompts.
      'smZ Settings': {
        input: { optional: { info_RNG: ['STRING', { multiline: true, placeholder: 'RNG' }] } }
      }
    })
    const { buildQAppQuickCreateDraft } = await load()
    const workflow = {
      '1': { class_type: 'FancyCaption', inputs: { caption: 'hello' } },
      '2': { class_type: 'SaveImage', inputs: { filename_prefix: 'out', images: ['1', 0] } },
      '3': { class_type: 'smZ Settings', inputs: { info_RNG: '', RNG: 'gpu' } }
    }

    const draft = await buildQAppQuickCreateDraft(jsonFile(workflow), {
      labels,
      fallbackCategory: 'image'
    })

    expect(draft.cfg.inputs).toEqual([
      { label: 'Prompt', component: 'InputPrompt', slot: '$.1.inputs.caption' }
    ])
  })
})

describe('checkQAppQuickCreateName', () => {
  const existing = {
    appKeys: ['Portrait', 'Flux/文生图'],
    folderKeys: ['Flux', 'Flux/Sub']
  }

  it('accepts a new name', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('  My flow ', existing)).toEqual({ key: 'My flow' })
  })

  it('asks for a name', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('   ', existing).error).toBe('required')
  })

  it('refuses a name that differs from an existing quick app only in case', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('portrait', existing).error).toBe('taken')
    expect(checkQAppQuickCreateName('flux/文生图', existing).error).toBe('taken')
  })

  it('refuses the name of a folder, which would hide the new quick app', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('Flux', existing).error).toBe('taken_folder')
    expect(checkQAppQuickCreateName('flux', existing).error).toBe('taken_folder')
  })

  it('refuses to turn an existing quick app into a folder', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('portrait/new', existing)).toEqual({
      key: 'portrait/new',
      error: 'taken_parent',
      conflict: 'Portrait'
    })
  })

  it('saves into an existing folder under the case it has', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('flux/new', existing)).toEqual({ key: 'Flux/new' })
    expect(checkQAppQuickCreateName('FLUX/sub/new', existing)).toEqual({ key: 'Flux/Sub/new' })
  })

  it('writes folders with "/" as the quick app list does', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('a\\b', existing)).toEqual({ key: 'a/b' })
  })

  it('refuses names the file system cannot hold', async () => {
    const { checkQAppQuickCreateName } = await load()
    for (const name of ['a:b', 'what?', 'a//b', '../up', 'trailing.', 'a/./b']) {
      expect(checkQAppQuickCreateName(name, existing).error).toBe('invalid')
    }
  })

  it('refuses names starting with ~, kept for the built-in quick apps', async () => {
    const { checkQAppQuickCreateName } = await load()
    expect(checkQAppQuickCreateName('~mine', existing).error).toBe('reserved')
    expect(checkQAppQuickCreateName('~remote/app', existing).error).toBe('reserved')
    expect(checkQAppQuickCreateName('Flux/~app', existing).error).toBeUndefined()
  })
})
