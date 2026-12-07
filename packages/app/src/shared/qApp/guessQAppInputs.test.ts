import { describe, expect, it } from 'vitest'
import type { ObjectInfoMap, Workflow } from '../comfy/types'
import { guessQAppInputs } from './guessQAppInputs'

const labels = {
  image: 'Image',
  mask: 'Mask',
  video: 'Video',
  prompt: 'Prompt',
  negativePrompt: 'Negative prompt',
  seed: 'Seed'
}

// A plain image-to-image graph in ComfyUI's API format.
const img2img: Workflow = {
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: 42,
      steps: 20,
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['12', 0]
    }
  },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['4', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
  '10': { class_type: 'LoadImage', inputs: { image: 'input.png' } },
  '12': { class_type: 'VAEEncode', inputs: { pixels: ['10', 0], vae: ['4', 2] } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'out', images: ['8', 0] } }
}

describe('guessQAppInputs', () => {
  it('offers the loaded image, the prompts (positive first) and the seed', () => {
    expect(guessQAppInputs(img2img, labels)).toEqual([
      { label: 'Image', component: 'InputComfyImage', slot: '$.10.inputs.image' },
      { label: 'Prompt', component: 'InputPrompt', slot: '$.6.inputs.text' },
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.7.inputs.text' },
      { label: 'Seed', component: 'InputSeed', slot: '$.3.inputs.seed' }
    ])
  })

  it('skips fields fed by another node and numbers repeated inputs', () => {
    const workflow: Workflow = {
      '1': { class_type: 'LoadImage', inputs: { image: 'a.png' } },
      '2': { class_type: 'LoadImage', inputs: { image: 'b.png' } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: ['5', 0], clip: ['4', 1] } },
      '6': { class_type: 'LoadImageMask', inputs: { image: 'mask.png', channel: 'alpha' } },
      '7': { class_type: 'VHS_LoadVideo', inputs: { video: 'clip.mp4' } }
    }

    expect(guessQAppInputs(workflow, labels)).toEqual([
      { label: 'Image', component: 'InputComfyImage', slot: '$.1.inputs.image' },
      { label: 'Image 2', component: 'InputComfyImage', slot: '$.2.inputs.image' },
      { label: 'Mask', component: 'InputComfyImageMask', slot: '$.6.inputs.image' },
      { label: 'Video', component: 'InputComfyVideo', slot: '$.7.inputs.video' }
    ])
  })

  it('uses node definitions to find multiline prompt fields on custom nodes', () => {
    const workflow: Workflow = {
      '1': { class_type: 'FancyCaption', inputs: { caption: 'hello', mode: 'fast' } }
    }
    const objectInfos = {
      FancyCaption: {
        input: {
          required: {
            caption: ['STRING', { multiline: true, dynamicPrompts: true }],
            mode: [['fast', 'slow'], {}]
          }
        }
      }
    } as never

    expect(guessQAppInputs(workflow, labels, objectInfos)).toEqual([
      { label: 'Prompt', component: 'InputPrompt', slot: '$.1.inputs.caption' }
    ])
  })

  it('finds prompt boxes named like prompts, the negative one as negative', () => {
    // Efficient Loader encodes both prompts itself and hands the sampler both conditionings.
    const workflow: Workflow = {
      '1': {
        class_type: 'Efficient Loader',
        inputs: { ckpt_name: 'model.safetensors', positive: 'a cat', negative: 'blurry' }
      },
      '2': {
        class_type: 'KSampler (Efficient)',
        inputs: { seed: 3, model: ['1', 0], positive: ['1', 1], negative: ['1', 2] }
      }
    }
    const objectInfos = {
      'Efficient Loader': {
        input: {
          required: {
            positive: ['STRING', { default: 'CLIP_POSITIVE', multiline: true }],
            negative: ['STRING', { default: 'CLIP_NEGATIVE', multiline: true }]
          }
        }
      }
    } as never

    expect(guessQAppInputs(workflow, labels, objectInfos)).toEqual([
      { label: 'Prompt', component: 'InputPrompt', slot: '$.1.inputs.positive' },
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.1.inputs.negative' },
      { label: 'Seed', component: 'InputSeed', slot: '$.2.inputs.seed' }
    ])
  })

  it('does not take settings, notes or string-editing boxes for prompts', () => {
    const workflow: Workflow = {
      '1': { class_type: 'KSampler', inputs: { seed: 5, positive: ['2', 0], negative: ['3', 0] } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['9', 1] } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['9', 1] } },
      '4': { class_type: 'smZ Settings', inputs: { info_RNG: '', info_debug: '', RNG: 'gpu' } },
      '5': { class_type: 'StringReplace', inputs: { string: 'a b', find: 'a', replace: 'b' } }
    }
    const box = ['STRING', { multiline: true }]
    const objectInfos = {
      CLIPTextEncode: {
        input: { required: { text: ['STRING', { multiline: true, dynamicPrompts: true }] } }
      },
      'smZ Settings': {
        input: {
          optional: {
            info_RNG: ['STRING', { multiline: true, placeholder: 'Random number generator' }],
            info_debug: ['STRING', { multiline: true, placeholder: 'Debug' }]
          }
        }
      },
      StringReplace: { input: { required: { string: box, find: box, replace: box } } }
    } as never

    expect(guessQAppInputs(workflow, labels, objectInfos)).toEqual(
      guessQAppInputs(workflow, labels)
    )
    expect(guessQAppInputs(workflow, labels).map((input) => input.label)).toEqual([
      'Prompt',
      'Negative prompt',
      'Seed'
    ])
  })

  it('does not take multiline code or settings boxes for prompts', () => {
    const workflow: Workflow = {
      '1': { class_type: 'MathExpression|pysssss', inputs: { expression: 'a * 2', a: ['2', 0] } }
    }
    const objectInfos = {
      'MathExpression|pysssss': {
        input: { required: { expression: ['STRING', { multiline: true, dynamicPrompts: false }] } }
      }
    } as never

    expect(guessQAppInputs(workflow, labels, objectInfos)).toEqual([])
  })

  it('offers prompts and seeds kept in Primitive nodes, once each, over left-over boxes', () => {
    // The shape of the bundled Flux text-to-image app: the prompt and the seed sit in Primitive
    // nodes, and an empty encoder serves as both conditionings of a placeholder pass.
    const workflow: Workflow = {
      '20': {
        class_type: 'KSampler',
        inputs: { seed: ['57', 0], steps: 20, positive: ['52', 0], negative: ['53', 0] }
      },
      '28': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['23', 0] } },
      '30': { class_type: 'PrimitiveStringMultiline', inputs: { value: '' } },
      '31': { class_type: 'PrimitiveInt', inputs: { value: 1024 } },
      '33': {
        class_type: 'KSampler',
        inputs: { seed: ['57', 0], steps: 1, positive: ['28', 0], negative: ['28', 0] }
      },
      '40': { class_type: 'EmptyLatentImage', inputs: { width: ['31', 0], height: 1024 } },
      '52': { class_type: 'CLIPTextEncode', inputs: { text: ['30', 0], clip: ['23', 0] } },
      '53': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['23', 0] } },
      '57': { class_type: 'PrimitiveInt', inputs: { value: 0 } }
    }
    const expected = [
      { label: 'Prompt', component: 'InputPrompt', slot: '$.30.inputs.value' },
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.53.inputs.text' },
      { label: 'Seed', component: 'InputSeed', slot: '$.57.inputs.value' }
    ]

    expect(guessQAppInputs(workflow, labels)).toEqual(expected)
    // Node definitions find the Primitive's box directly; it is still offered once.
    const objectInfos = {
      PrimitiveStringMultiline: { input: { required: { value: ['STRING', { multiline: true }] } } }
    } as never
    expect(guessQAppInputs(workflow, labels, objectInfos)).toEqual(expected)
  })

  it('keeps a literal prompt holding text next to one kept in a Primitive', () => {
    // A second pass (a face detailer) with its own prompt.
    const workflow: Workflow = {
      '1': { class_type: 'KSampler', inputs: { seed: 1, positive: ['3', 0], negative: ['4', 0] } },
      '2': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'a cat' } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: ['2', 0], clip: ['9', 1] } },
      '4': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['9', 1] } },
      '5': { class_type: 'KSampler', inputs: { seed: 2, positive: ['6', 0], negative: ['4', 0] } },
      '6': { class_type: 'CLIPTextEncode', inputs: { text: 'detailed face', clip: ['9', 1] } }
    }

    expect(guessQAppInputs(workflow, labels)).toEqual([
      { label: 'Prompt', component: 'InputPrompt', slot: '$.2.inputs.value' },
      { label: 'Prompt 2', component: 'InputPrompt', slot: '$.6.inputs.text' },
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.4.inputs.text' },
      { label: 'Seed', component: 'InputSeed', slot: '$.1.inputs.seed' },
      { label: 'Seed 2', component: 'InputSeed', slot: '$.5.inputs.seed' }
    ])
  })

  it('leaves out Primitives that do not hold a prompt', () => {
    const workflow: Workflow = {
      '1': { class_type: 'KSampler', inputs: { seed: 1, positive: ['2', 0], negative: ['3', 0] } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['9', 1] } },
      '3': { class_type: 'CLIPTextEncode', inputs: { text: ['6', 0], clip: ['9', 1] } },
      // Notes run through a string node that nothing reads as a prompt.
      '4': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'notes' } },
      '5': { class_type: 'StringReplace', inputs: { string: ['4', 0], find: 'a', replace: 'b' } },
      // Text joined into the negative prompt: not a box a form can fill on its own.
      '6': {
        class_type: 'StringConcatenate',
        inputs: { string_a: ['7', 0], string_b: ', blurry', delimiter: '' }
      },
      '7': { class_type: 'PrimitiveStringMultiline', inputs: { value: 'ugly' } }
    }
    const box = ['STRING', { multiline: true }]
    const objectInfos = {
      CLIPTextEncode: {
        input: { required: { text: ['STRING', { multiline: true, dynamicPrompts: true }] } }
      },
      PrimitiveStringMultiline: { input: { required: { value: box } } },
      StringReplace: { input: { required: { string: box, find: box, replace: box } } },
      StringConcatenate: { input: { required: { string_a: box, string_b: box } } }
    } as never
    const expected = [
      { label: 'Prompt', component: 'InputPrompt', slot: '$.2.inputs.text' },
      { label: 'Seed', component: 'InputSeed', slot: '$.1.inputs.seed' }
    ]

    expect(guessQAppInputs(workflow, labels)).toEqual(expected)
    expect(guessQAppInputs(workflow, labels, objectInfos)).toEqual(expected)
  })

  it('reads the negative prompt through ControlNet and conditioning nodes', () => {
    const workflow: Workflow = {
      '1': {
        class_type: 'KSampler',
        inputs: { seed: 5, positive: ['2', 0], negative: ['2', 1] }
      },
      '2': {
        class_type: 'ControlNetApplySD3',
        inputs: { strength: 1, positive: ['3', 0], negative: ['4', 0], image: ['9', 0] }
      },
      '3': { class_type: 'FluxGuidance', inputs: { guidance: 3.5, conditioning: ['5', 0] } },
      '4': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['6', 0] } },
      '5': {
        class_type: 'TextEncodeQwenImageEditPlus',
        inputs: { prompt: 'a cat', clip: ['8', 0] }
      },
      '6': { class_type: 'TextEncodeQwenImageEditPlus', inputs: { prompt: '', clip: ['8', 0] } }
    }

    expect(guessQAppInputs(workflow, labels)).toEqual([
      { label: 'Prompt', component: 'InputPrompt', slot: '$.5.inputs.prompt' },
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.6.inputs.prompt' },
      { label: 'Seed', component: 'InputSeed', slot: '$.1.inputs.seed' }
    ])
  })

  it('keeps an encoder wired to both conditionings as a prompt', () => {
    const workflow: Workflow = {
      '1': { class_type: 'KSampler', inputs: { seed: 5, positive: ['2', 0], negative: ['3', 0] } },
      '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['8', 0] } },
      '3': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 0] } }
    }

    expect(guessQAppInputs(workflow, labels).map((input) => input.label)).toEqual([
      'Prompt',
      'Seed'
    ])
  })

  it("skips an encoder's SDXL halves unless it is told to read them", () => {
    const smz = (withSdxl: boolean): Workflow => ({
      '1': { class_type: 'KSampler', inputs: { seed: 5, positive: ['2', 0], negative: ['3', 0] } },
      '2': {
        class_type: 'smZ CLIPTextEncode',
        inputs: { text: 'a cat', with_SDXL: withSdxl, text_g: '', text_l: '', clip: ['8', 0] }
      },
      '3': { class_type: 'CLIPTextEncodeSDXL', inputs: { text_g: 'blurry', text_l: 'blurry' } }
    })

    // smZ declares all three as dynamic prompt boxes.
    const promptBox = ['STRING', { multiline: true, dynamicPrompts: true }]
    const objectInfos = {
      'smZ CLIPTextEncode': {
        input: {
          required: {
            text: promptBox,
            text_g: promptBox,
            text_l: promptBox,
            with_SDXL: ['BOOLEAN', { default: false }]
          }
        }
      },
      CLIPTextEncodeSDXL: { input: { required: { text_g: promptBox, text_l: promptBox } } }
    } as never
    const slots = (workflow: Workflow, defs: ObjectInfoMap) =>
      guessQAppInputs(workflow, labels, defs).map((input) => ('slot' in input ? input.slot : ''))

    // The same without node definitions and with them.
    for (const defs of [{}, objectInfos] as ObjectInfoMap[]) {
      expect(slots(smz(false), defs)).toEqual([
        '$.2.inputs.text',
        '$.3.inputs.text_g',
        '$.3.inputs.text_l',
        '$.1.inputs.seed'
      ])
      expect(slots(smz(true), defs)).toEqual([
        '$.2.inputs.text',
        '$.2.inputs.text_g',
        '$.2.inputs.text_l',
        '$.3.inputs.text_g',
        '$.3.inputs.text_l',
        '$.1.inputs.seed'
      ])
    }
  })

  it("offers the video of ComfyUI's own Load Video node", () => {
    const workflow: Workflow = {
      '1': { class_type: 'LoadVideo', inputs: { file: 'clip.mp4' } },
      '2': { class_type: 'GetVideoComponents', inputs: { video: ['1', 0] } }
    }

    expect(guessQAppInputs(workflow, labels)).toEqual([
      { label: 'Video', component: 'InputComfyVideo', slot: '$.1.inputs.file' }
    ])
  })
})

const bundledQApps = import.meta.glob('../../../../qapps/**/*.json', {
  eager: true,
  query: '?raw',
  import: 'default'
}) as Record<string, string>

const parseBundled = (text: string) => JSON.parse(text.replace(/^\uFEFF/, ''))

describe('guessQAppInputs on the bundled quick apps', () => {
  const apps = Object.keys(bundledQApps)
    .filter((path) => path.endsWith('.prompt.json'))
    .map((path) => ({
      path,
      workflow: parseBundled(bundledQApps[path]) as Workflow,
      cfg: parseBundled(bundledQApps[path.replace(/\.prompt\.json$/, '.qacfg.json')]) as {
        inputs: { component: string; label?: string; slot?: string }[]
      }
    }))

  it('finds the bundled quick apps', () => {
    expect(apps.length).toBeGreaterThan(5)
  })

  it.each(apps.map((app) => [app.path, app] as const))(
    'offers the image, prompt and seed inputs the designer chose for %s',
    (_path, { workflow, cfg }) => {
      const guessed = guessQAppInputs(workflow, labels).map(
        (input) => `${input.component} ${'slot' in input ? input.slot : ''}`
      )
      const chosen = cfg.inputs
        .filter((input) =>
          ['InputComfyImage', 'InputPrompt', 'InputSeed'].includes(input.component)
        )
        .map((input) => `${input.component} ${input.slot}`)

      expect(guessed).toEqual(expect.arrayContaining(chosen))
    }
  )

  it('labels the bundled positive and negative prompts as the designer did', () => {
    const app = apps.find((entry) => /illustriousXL\/文生图\.prompt\.json$/.test(entry.path))
    expect(app).toBeTruthy()
    expect(guessQAppInputs(app!.workflow, labels)).toEqual([
      { label: 'Prompt', component: 'InputPrompt', slot: '$.46.inputs.value' },
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.47.inputs.value' },
      { label: 'Seed', component: 'InputSeed', slot: '$.45.inputs.value' }
    ])
  })

  // The text boxes of the nodes these apps use, as ComfyUI and the custom node packs declare them.
  const promptBox = ['STRING', { multiline: true, dynamicPrompts: true }]
  const nodeDefinitions = (workflows: Workflow[]): ObjectInfoMap => {
    const smzSettingsFields = new Set(
      workflows.flatMap((workflow) =>
        Object.values(workflow)
          .filter((node) => node.class_type === 'smZ Settings')
          .flatMap((node) => Object.keys(node.inputs).filter((field) => field.startsWith('info_')))
      )
    )
    return {
      CLIPTextEncode: { input: { required: { text: promptBox } } },
      TextEncodeQwenImageEditPlus: { input: { required: { prompt: promptBox } } },
      'smZ CLIPTextEncode': {
        input: {
          required: {
            text: promptBox,
            text_g: ['STRING', { multiline: true, placeholder: 'CLIP_G', dynamicPrompts: true }],
            text_l: ['STRING', { multiline: true, placeholder: 'CLIP_L', dynamicPrompts: true }],
            with_SDXL: ['BOOLEAN', { default: false }]
          }
        }
      },
      'smZ Settings': {
        input: {
          optional: Object.fromEntries(
            Array.from(smzSettingsFields, (field) => [
              field,
              ['STRING', { multiline: true, placeholder: field }]
            ])
          )
        }
      },
      PrimitiveStringMultiline: { input: { required: { value: ['STRING', { multiline: true }] } } },
      'MathExpression|pysssss': {
        input: { required: { expression: ['STRING', { multiline: true, dynamicPrompts: false }] } }
      },
      SaveImage: { input: { required: { filename_prefix: ['STRING', { default: 'ComfyUI' }] } } }
    } as never
  }

  it.each(apps.map((app) => [app.path, app] as const))(
    'guesses the same for %s with ComfyUI connected',
    (_path, { workflow }) => {
      expect(guessQAppInputs(workflow, labels, nodeDefinitions([workflow]))).toEqual(
        guessQAppInputs(workflow, labels)
      )
    }
  )

  it('offers no settings or unused SDXL boxes with ComfyUI connected', () => {
    const app = apps.find((entry) => /illustriousXL\/文生图\.prompt\.json$/.test(entry.path))
    expect(app).toBeTruthy()
    // The same app with its prompts typed straight into the encoders.
    const workflow = structuredClone(app!.workflow)
    workflow['44'].inputs.text = 'a cat'
    workflow['35'].inputs.text = 'blurry'
    delete workflow['46']
    delete workflow['47']
    const definitions = nodeDefinitions([workflow])
    expect(Object.keys(definitions['smZ Settings'].input?.optional ?? {}).length).toBeGreaterThan(5)

    const guessed = guessQAppInputs(workflow, labels, definitions)
    expect(guessed).toEqual(guessQAppInputs(workflow, labels))
    const slots = guessed.map((input) => ('slot' in input ? input.slot : ''))
    expect(slots).toEqual(expect.arrayContaining(['$.44.inputs.text', '$.35.inputs.text']))
    expect(slots.filter((slot) => /\.inputs\.(info_|text_[gl]$)/.test(slot))).toEqual([])
    expect(guessed.filter((input) => input.label === 'Negative prompt')).toEqual([
      { label: 'Negative prompt', component: 'InputPrompt', slot: '$.35.inputs.text' }
    ])
  })
})
