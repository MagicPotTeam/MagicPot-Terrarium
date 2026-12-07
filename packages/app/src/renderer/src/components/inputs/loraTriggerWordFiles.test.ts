import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractFrequentTriggerWordsFromMetadataObject,
  extractTriggerWordsFromMetadataObject,
  extractTriggerWordsFromSafetensorsMetadata,
  readLoraTriggerWordsAuto,
  readLoraTriggerWordsComfyUIMetadata,
  resolveLoraComfyUIMetadataFilenames,
  resolveLoraModelFile,
  resolveLoraTriggerWordsFile,
  toLoraOptionName
} from './loraTriggerWordFiles'

const encodeSafetensorsHeader = (headerObject: unknown) => {
  const header = new TextEncoder().encode(JSON.stringify(headerObject))
  const prefix = new Uint8Array(8)
  let length = header.length
  for (let index = 0; index < prefix.length; index += 1) {
    prefix[index] = length % 256
    length = Math.floor(length / 256)
  }
  return { prefix, header }
}

type TestApi = {
  svcFs?: Record<string, unknown>
  svcShell?: Record<string, unknown>
  viewLoraMetadata?: ReturnType<typeof vi.fn>
}

/**
 * Install window.api with the ComfyUI metadata lookup on svcComfy (main reads ComfyUI),
 * and a global fetch spy that must stay unused: the renderer never fetches ComfyUI itself.
 */
const installApi = ({ svcFs = {}, svcShell, viewLoraMetadata = vi.fn() }: TestApi) => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('path', path.win32)
  window.path = path.win32 as typeof window.path
  window.api = {
    svcFs,
    ...(svcShell ? { svcShell } : {}),
    svcComfy: { viewLoraMetadata }
  } as unknown as typeof window.api
  return { fetchMock, viewLoraMetadata }
}

describe('loraTriggerWordFiles', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('resolves a selected LoRA model inside the LoRA directory', () => {
    expect(
      resolveLoraModelFile('C:\\ComfyUI\\models\\loras', 'anime\\style.safetensors', path.win32)
    ).toEqual({
      outputPath: 'C:\\ComfyUI\\models\\loras\\anime',
      filename: 'style.safetensors',
      fullPath: 'C:\\ComfyUI\\models\\loras\\anime\\style.safetensors'
    })
  })

  it('rejects LoRA model names outside the LoRA directory', () => {
    expect(
      resolveLoraModelFile('C:\\ComfyUI\\models\\loras', '..\\style.safetensors', path.win32)
    ).toBeNull()
    expect(
      resolveLoraModelFile('C:\\ComfyUI\\models\\loras', 'C:\\other\\style.safetensors', path.win32)
    ).toBeNull()
  })

  it('resolves a same-name trigger words txt file next to the LoRA model', () => {
    expect(
      resolveLoraTriggerWordsFile(
        'C:\\ComfyUI\\models\\loras',
        'anime\\style.safetensors',
        path.win32
      )
    ).toEqual({
      outputPath: 'C:\\ComfyUI\\models\\loras\\anime',
      filename: 'style.txt',
      fullPath: 'C:\\ComfyUI\\models\\loras\\anime\\style.txt'
    })
    expect(
      resolveLoraTriggerWordsFile('C:\\ComfyUI\\models\\loras', '..\\style.safetensors', path.win32)
    ).toBeNull()
  })

  it('normalizes LoRA file paths to ComfyUI option names', () => {
    expect(
      toLoraOptionName(
        'C:\\ComfyUI\\models\\loras',
        'C:\\ComfyUI\\models\\loras\\anime\\style.safetensors',
        path.win32
      )
    ).toBe('anime/style.safetensors')
    expect(
      toLoraOptionName(
        'C:\\ComfyUI\\models\\loras',
        'C:\\ComfyUI\\models\\checkpoints\\style.safetensors',
        path.win32
      )
    ).toBeNull()
  })

  it('extracts trigger words from explicit metadata payloads', () => {
    expect(
      extractTriggerWordsFromMetadataObject({
        trainedWords: ['hero_style', 'cinematic'],
        modelVersions: [{ trainedWords: ['nested_token'] }]
      })
    ).toBe('hero_style, cinematic, nested_token')
    expect(
      extractTriggerWordsFromMetadataObject(
        JSON.stringify({ modelVersion: { triggerWords: 'alpha, beta' } })
      )
    ).toBe('alpha, beta')
  })

  it('extracts the most frequent training tag from LoRA metadata', () => {
    expect(
      extractFrequentTriggerWordsFromMetadataObject({
        __metadata__: {
          ss_tag_frequency: JSON.stringify({
            '12_character': { real_trigger: 12, background: 3 },
            '8_character': { real_trigger: 8, secondary_token: 16 }
          })
        }
      })
    ).toBe('real_trigger')
    expect(
      extractFrequentTriggerWordsFromMetadataObject({
        __metadata__: {
          ss_output_name: 'qwen_image_lora_task01_kv',
          'modelspec.title': '20260402\\qwen_image_lora_task01_kv.safetensors'
        }
      })
    ).toBe('')
  })

  it('extracts trigger words from safetensors metadata explicit fields or tag frequency', () => {
    expect(
      extractTriggerWordsFromSafetensorsMetadata({
        __metadata__: {
          trigger_words: 'main_style\nsecondary_style'
        }
      })
    ).toBe('main_style, secondary_style')
    expect(
      extractTriggerWordsFromSafetensorsMetadata({
        __metadata__: {
          ss_dataset_dirs: JSON.stringify({ '12_char_style': { n_repeats: 12 } }),
          ss_tag_frequency: JSON.stringify({ char_style: 20 })
        }
      })
    ).toBe('char_style')
    expect(
      extractTriggerWordsFromSafetensorsMetadata({
        __metadata__: {
          ss_dataset_dirs: JSON.stringify({ '1_complete_split41': { n_repeats: 1 } })
        }
      })
    ).toBe('')
  })

  it('uses the native Rust reader before ComfyUI and JS file fallbacks', async () => {
    const readTextFileMock = vi.fn()
    const readFileSliceMock = vi.fn()
    const readLoraTriggerWordsNativeMock = vi.fn().mockResolvedValue({
      triggerWords: 'native style\nnative token',
      source: 'safetensors:C:\\ComfyUI\\models\\loras\\anime\\style.safetensors',
      nativeAvailable: true
    })
    const { fetchMock, viewLoraMetadata } = installApi({
      svcFs: {
        readLoraTriggerWordsNative: readLoraTriggerWordsNativeMock,
        readTextFile: readTextFileMock,
        readFileSlice: readFileSliceMock
      }
    })

    await expect(
      readLoraTriggerWordsAuto('anime/style.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('native style, native token')

    expect(readLoraTriggerWordsNativeMock).toHaveBeenCalledWith({
      loraDir: 'C:\\ComfyUI\\models\\loras',
      loraName: 'anime/style.safetensors'
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(viewLoraMetadata).not.toHaveBeenCalled()
    expect(readTextFileMock).not.toHaveBeenCalled()
    expect(readFileSliceMock).not.toHaveBeenCalled()
  })

  it('reads trigger words from ComfyUI /view_metadata/loras before local txt sidecars', async () => {
    const readTextFileMock = vi.fn()
    const { fetchMock, viewLoraMetadata } = installApi({
      svcFs: { readTextFile: readTextFileMock },
      viewLoraMetadata: vi.fn().mockResolvedValue({
        metadata: { trigger_words: 'remote style, remote token' }
      })
    })

    const configUtils = {
      getComfyUIOrigin: () => 'http://remote-comfyui:8188',
      getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
    }

    await expect(
      readLoraTriggerWordsComfyUIMetadata('anime/style.safetensors', configUtils as never)
    ).resolves.toBe('remote style, remote token')
    await expect(
      readLoraTriggerWordsAuto('anime/style.safetensors', configUtils as never)
    ).resolves.toBe('remote style, remote token')

    expect(readTextFileMock).not.toHaveBeenCalled()
    expect(viewLoraMetadata).toHaveBeenCalledTimes(2)
    // Main fixes the folder to 'loras'; the renderer only names the file.
    expect(viewLoraMetadata).toHaveBeenCalledWith({ filename: 'anime/style.safetensors' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('normalizes Windows-style extensionless LoRA names before querying ComfyUI metadata', async () => {
    const { fetchMock, viewLoraMetadata } = installApi({
      viewLoraMetadata: vi.fn().mockResolvedValue({
        metadata: { trainedWords: ['hhct_style', 'restaurant_token'] }
      })
    })

    const selectedLoraName = '马上用\\20260615\\Qwen\\HHCT_qwen_image_lora_complete-000022'
    expect(resolveLoraComfyUIMetadataFilenames(selectedLoraName)).toEqual([
      '马上用/20260615/Qwen/HHCT_qwen_image_lora_complete-000022.safetensors'
    ])

    await expect(
      readLoraTriggerWordsComfyUIMetadata(selectedLoraName, {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188'
      } as never)
    ).resolves.toBe('hhct_style, restaurant_token')

    expect(viewLoraMetadata).toHaveBeenCalledWith({
      filename: '马上用/20260615/Qwen/HHCT_qwen_image_lora_complete-000022.safetensors'
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('uses ComfyUI tag-frequency metadata when no explicit trigger words exist', async () => {
    const readTextFileMock = vi.fn().mockRejectedValue(new Error('no sidecar'))
    const { fetchMock, viewLoraMetadata } = installApi({
      svcFs: { readTextFile: readTextFileMock },
      viewLoraMetadata: vi.fn().mockResolvedValue({
        metadata: {
          ss_output_name: 'qwen_image_lora_task01_kv',
          'modelspec.title': 'qwen_image_lora_task01_kv',
          ss_tag_frequency: JSON.stringify({
            dataset_a: { qwen_image_lora_task01_kv: 1, real_trigger: 30 },
            dataset_b: { secondary_token: 7 }
          })
        }
      })
    })

    await expect(
      readLoraTriggerWordsAuto('20260402\\qwen_image_lora_task01_kv.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('real_trigger')

    expect(viewLoraMetadata).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('treats a missing ComfyUI metadata answer like an unavailable one', async () => {
    const readTextFileMock = vi.fn().mockResolvedValue({ content: 'sidecar token' })
    const { viewLoraMetadata } = installApi({
      svcFs: { readTextFile: readTextFileMock },
      viewLoraMetadata: vi.fn().mockResolvedValue({ metadata: null })
    })

    await expect(
      readLoraTriggerWordsComfyUIMetadata('anime/style.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188'
      } as never)
    ).resolves.toBe('')
    await expect(
      readLoraTriggerWordsAuto('anime/style.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('sidecar token')
    expect(viewLoraMetadata).toHaveBeenCalledTimes(2)
  })

  it('reads local safetensors tag-frequency metadata when ComfyUI metadata and sidecars are unavailable', async () => {
    const readTextFileMock = vi.fn().mockRejectedValue(new Error('no sidecar'))
    const { prefix, header } = encodeSafetensorsHeader({
      __metadata__: {
        ss_output_name: 'qwen_image_lora_task01_kv',
        'modelspec.title': 'qwen_image_lora_task01_kv',
        ss_tag_frequency: JSON.stringify({
          dataset_a: { qwen_image_lora_task01_kv: 1, real_trigger: 30 },
          dataset_b: { secondary_token: 7 }
        })
      }
    })
    const readFileSliceMock = vi.fn(async ({ offset }: { offset?: number }) => ({
      data: offset === 8 ? header : prefix,
      filename: 'qwen_image_lora_task01_kv.safetensors',
      fileSizeBytes: prefix.length + header.length
    }))
    const { fetchMock, viewLoraMetadata } = installApi({
      svcFs: { readTextFile: readTextFileMock, readFileSlice: readFileSliceMock },
      viewLoraMetadata: vi.fn().mockRejectedValue(new Error('ComfyUI is not ready'))
    })

    await expect(
      readLoraTriggerWordsAuto('20260402\\qwen_image_lora_task01_kv.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('real_trigger')

    expect(viewLoraMetadata).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readTextFileMock).toHaveBeenCalled()
    expect(readFileSliceMock).toHaveBeenCalledWith({
      fullPath: 'C:\\ComfyUI\\models\\loras\\20260402\\qwen_image_lora_task01_kv.safetensors',
      offset: 0,
      length: 8
    })
    expect(readFileSliceMock).toHaveBeenCalledWith({
      fullPath: 'C:\\ComfyUI\\models\\loras\\20260402\\qwen_image_lora_task01_kv.safetensors',
      offset: 8,
      length: header.length
    })
  })

  it('does not use the selected LoRA filename stem when metadata and sidecars are unavailable', async () => {
    const readTextFileMock = vi.fn().mockRejectedValue(new Error('no sidecar'))
    const readFileSliceMock = vi.fn().mockRejectedValue(new Error('cannot read safetensors'))
    const { fetchMock, viewLoraMetadata } = installApi({
      svcFs: { readTextFile: readTextFileMock, readFileSlice: readFileSliceMock },
      viewLoraMetadata: vi.fn().mockRejectedValue(new Error('ComfyUI is not ready'))
    })

    await expect(
      readLoraTriggerWordsAuto('20260402\\qwen_image_lora_task01_kv.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('')

    expect(viewLoraMetadata).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readTextFileMock).toHaveBeenCalled()
    expect(readFileSliceMock).toHaveBeenCalled()
  })

  it('prefers local sidecar trigger words over local safetensors tag-frequency metadata', async () => {
    const readTextFileMock = vi.fn().mockResolvedValue({ content: 'sidecar real token' })
    const { fetchMock, viewLoraMetadata } = installApi({
      svcFs: { readTextFile: readTextFileMock },
      viewLoraMetadata: vi.fn().mockResolvedValue({
        metadata: { ss_output_name: 'fallback_model_name' }
      })
    })

    await expect(
      readLoraTriggerWordsAuto('anime/style.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('sidecar real token')

    expect(viewLoraMetadata).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readTextFileMock).toHaveBeenCalledWith({
      fullPath: 'C:\\ComfyUI\\models\\loras\\anime\\style.txt'
    })
  })

  it('falls back to a same-name local txt sidecar when ComfyUI metadata has no triggers', async () => {
    const readTextFileMock = vi.fn().mockResolvedValue({ content: 'sidecar style\nsidecar token' })
    installApi({
      svcFs: { readTextFile: readTextFileMock },
      viewLoraMetadata: vi.fn().mockResolvedValue({
        metadata: { ss_dataset_dirs: '{"12_style": {"n_repeats": 12}}' }
      })
    })

    await expect(
      readLoraTriggerWordsAuto('anime/style.safetensors', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('sidecar style, sidecar token')

    expect(readTextFileMock).toHaveBeenCalledWith({
      fullPath: 'C:\\ComfyUI\\models\\loras\\anime\\style.txt'
    })
  })

  it('reads local civitai metadata sidecars for Windows-style extensionless LoRA names', async () => {
    // Main stats every path given to this on its event loop: the lookup must not use it.
    const fileExistsBatchMock = vi.fn(async (paths: string[]) => paths.map(() => true))
    // Main reports a missing sidecar as missing; the lookup tries the next naming convention.
    const readTextFileMock = vi.fn(async ({ fullPath }: { fullPath: string }) => {
      if (!fullPath.endsWith('HHCT_qwen_image_lora_complete-000022.civitai.info')) {
        throw new Error(`File not found: ${fullPath}`)
      }
      return {
        content: JSON.stringify({
          modelVersions: [{ trainedWords: ['hhct_style', 'dining_room'] }]
        })
      }
    })
    installApi({
      svcFs: { readTextFile: readTextFileMock },
      svcShell: { fileExistsBatch: fileExistsBatchMock },
      viewLoraMetadata: vi.fn().mockResolvedValue({ metadata: null })
    })

    await expect(
      readLoraTriggerWordsAuto('马上用\\20260615\\Qwen\\HHCT_qwen_image_lora_complete-000022', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('hhct_style, dining_room')

    expect(fileExistsBatchMock).not.toHaveBeenCalled()
    expect(readTextFileMock).toHaveBeenLastCalledWith({
      fullPath:
        'C:\\ComfyUI\\models\\loras\\马上用\\20260615\\Qwen\\HHCT_qwen_image_lora_complete-000022.civitai.info'
    })
  })

  it('skips ComfyUI metadata for non-safetensors files but can still read txt sidecars', async () => {
    const readTextFileMock = vi.fn().mockResolvedValue({ content: 'ckpt sidecar token' })
    const { fetchMock, viewLoraMetadata } = installApi({
      svcFs: { readTextFile: readTextFileMock }
    })

    await expect(
      readLoraTriggerWordsComfyUIMetadata('anime/style.ckpt', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188'
      } as never)
    ).resolves.toBe('')
    await expect(
      readLoraTriggerWordsAuto('anime/style.ckpt', {
        getComfyUIOrigin: () => 'http://remote-comfyui:8188',
        getLoraDir: () => 'C:\\ComfyUI\\models\\loras'
      } as never)
    ).resolves.toBe('ckpt sidecar token')

    expect(viewLoraMetadata).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(readTextFileMock).toHaveBeenCalledWith({
      fullPath: 'C:\\ComfyUI\\models\\loras\\anime\\style.txt'
    })
  })
})
