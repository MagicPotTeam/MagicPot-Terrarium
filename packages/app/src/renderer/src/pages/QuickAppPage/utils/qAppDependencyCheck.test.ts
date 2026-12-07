import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigUtils } from '@shared/config/configUtils'
import type { QAppRequiredModel } from '@shared/qApp/cfgTypes'
import {
  checkQAppDependencies,
  checkRequiredModels,
  hasBlockingQAppDependencyIssues,
  resolveRequiredModelPaths
} from './qAppDependencyCheck'
import { pathApi } from '../../../testUtils/pathApi'

describe('qAppDependencyCheck', () => {
  const originalPath = window.path
  const originalApi = window.api

  beforeEach(() => {
    window.path = pathApi
  })

  afterEach(() => {
    window.path = originalPath
    window.api = originalApi
  })

  it('resolves portableHome models under the embedded Python home', () => {
    const resolved = resolveRequiredModelPaths(
      {
        name: 'ckpt_base.pth',
        size: '368 MB',
        baseDir: 'portableHome',
        dir: '.transparent-background',
        url: 'https://example.test/ckpt_base.pth'
      },
      'C:\\ComfyUI',
      'C:\\MagicPot\\data\\runtime\\home'
    )

    expect(resolved).toEqual({
      dirPath: 'C:\\MagicPot\\data\\runtime\\home\\.transparent-background',
      displayDir: 'C:\\MagicPot\\data\\runtime\\home\\.transparent-background',
      filePath: 'C:\\MagicPot\\data\\runtime\\home\\.transparent-background\\ckpt_base.pth'
    })
  })

  it('checks portableHome under the embedded Python home', async () => {
    const fileExistsBatch = vi.fn(async () => [false])
    window.api = {
      svcShell: {
        fileExistsBatch
      }
    } as unknown as typeof window.api

    const configUtils = {
      getComfyUIDir: () => ['C:\\ComfyUI', true],
      getPortablePythonHomeDir: () => 'C:\\MagicPot\\data\\runtime\\home'
    } as ConfigUtils

    const missing = await checkRequiredModels(
      [
        {
          name: 'ckpt_base.pth',
          size: '368 MB',
          baseDir: 'portableHome',
          dir: '.transparent-background',
          url: 'https://example.test/ckpt_base.pth'
        }
      ],
      configUtils,
      { use_remote_comfyui: false }
    )

    expect(fileExistsBatch).toHaveBeenCalledWith([
      'C:\\MagicPot\\data\\runtime\\home\\.transparent-background\\ckpt_base.pth'
    ])
    expect(missing).toHaveLength(1)
  })

  it('checks required model files when the unified endpoint is configured', async () => {
    const fileExistsBatch = vi.fn(async () => [false])
    window.api = {
      svcShell: {
        fileExistsBatch
      }
    } as unknown as typeof window.api

    const configUtils = {
      getComfyUIDir: vi.fn(() => ['C:\\ComfyUI', true]),
      getPortablePythonHomeDir: vi.fn(() => 'C:\\MagicPot\\data\\runtime\\home')
    } as unknown as ConfigUtils

    const missing = await checkRequiredModels(
      [
        {
          name: 'ckpt_base.pth',
          size: '368 MB',
          baseDir: 'portableHome',
          dir: '.transparent-background',
          url: 'https://example.test/ckpt_base.pth'
        }
      ],
      configUtils,
      { use_remote_comfyui: true }
    )

    expect(missing).toHaveLength(1)
    expect(fileExistsBatch).toHaveBeenCalled()
    expect(configUtils.getComfyUIDir).toHaveBeenCalled()
  })

  it('keeps object_info node checks with a non-local endpoint', async () => {
    const fileExistsBatch = vi.fn(async () => [false])
    window.api = {
      svcShell: {
        fileExistsBatch
      }
    } as unknown as typeof window.api

    const configUtils = {
      getComfyUIDir: vi.fn(() => ['C:\\ComfyUI', true]),
      getPortablePythonHomeDir: vi.fn(() => 'C:\\MagicPot\\data\\runtime\\home')
    } as unknown as ConfigUtils

    const report = await checkQAppDependencies({
      cfg: {
        icon: '',
        inputs: [],
        requiredModels: [
          {
            name: 'ckpt_base.pth',
            size: '368 MB',
            baseDir: 'portableHome',
            dir: '.transparent-background',
            url: 'https://example.test/ckpt_base.pth'
          }
        ]
      },
      workflow: {
        '1': {
          class_type: 'InstalledNode',
          inputs: {}
        },
        '2': {
          class_type: 'RemoteOnlyCustomNode',
          inputs: {}
        }
      },
      objectInfos: {
        InstalledNode: {}
      },
      configUtils,
      config: { use_remote_comfyui: true }
    })

    expect(report.missingModels).toHaveLength(1)
    expect(report.missingNodeClasses).toEqual(['RemoteOnlyCustomNode'])
    expect(hasBlockingQAppDependencyIssues(report)).toBe(true)
    expect(fileExistsBatch).toHaveBeenCalled()
  })

  it('keeps the friendly ComfyUI folder display for valid entries', () => {
    expect(
      resolveRequiredModelPaths(
        {
          name: 'MTEED.pth',
          size: '41 MB',
          dir: 'custom_nodes/comfyui_controlnet_aux/ckpts/TheMistoAI/MistoLine/Anyline',
          url: 'https://example.test/MTEED.pth'
        },
        'C:\\ComfyUI',
        'C:\\MagicPot\\data\\runtime\\home'
      )
    ).toEqual({
      dirPath:
        'C:\\ComfyUI\\custom_nodes/comfyui_controlnet_aux/ckpts/TheMistoAI/MistoLine/Anyline',
      displayDir:
        'ComfyUI\\custom_nodes\\comfyui_controlnet_aux\\ckpts\\TheMistoAI\\MistoLine\\Anyline',
      filePath:
        'C:\\ComfyUI\\custom_nodes/comfyui_controlnet_aux/ckpts/TheMistoAI/MistoLine/Anyline\\MTEED.pth'
    })
  })

  it('does not resolve entries that fail the required model policy', () => {
    const resolve = (dir: string, name = 'model.safetensors') =>
      resolveRequiredModelPaths(
        { name, size: '1 GB', dir, url: 'https://example.test/model.safetensors' },
        'C:\\ComfyUI',
        'C:\\MagicPot\\data\\runtime\\home'
      )

    expect(resolve('../../../Microsoft/Windows/Start Menu/Programs/Startup', 'update.bat')).toBe(
      null
    )
    expect(resolve('models/../../x')).toBeNull()
    expect(resolve('C:/x')).toBeNull()
    expect(resolve('\\\\host\\share')).toBeNull()
    expect(resolve('custom_nodes/evil', '__init__.py')).toBeNull()
    expect(resolve('models/unet', 'sub/model.safetensors')).toBeNull()
  })

  it('does not resolve a folder that lands outside the root', () => {
    window.path = { ...pathApi, relative: () => '..\\Startup' }

    expect(
      resolveRequiredModelPaths(
        { name: 'flux.safetensors', size: '1 GB', dir: 'models/unet', url: '' },
        'C:\\ComfyUI',
        'C:\\MagicPot\\data\\runtime\\home'
      )
    ).toBeNull()
  })

  it('checks containment with the resolve and relative of a real Windows path module', () => {
    window.path = path.win32 as unknown as typeof window.path

    expect(
      resolveRequiredModelPaths(
        { name: 'flux.safetensors', size: '1 GB', dir: 'models/unet', url: '' },
        'C:\\ComfyUI',
        'C:\\MagicPot\\data\\runtime\\home'
      )
    ).toEqual({
      dirPath: 'C:\\ComfyUI\\models\\unet',
      displayDir: 'ComfyUI\\models\\unet',
      filePath: 'C:\\ComfyUI\\models\\unet\\flux.safetensors'
    })
  })

  it('skips invalid required models when listing missing models', async () => {
    const fileExistsBatch = vi.fn(async (paths: string[]) => paths.map(() => false))
    window.api = {
      svcShell: {
        fileExistsBatch
      }
    } as unknown as typeof window.api

    const configUtils = {
      getComfyUIDir: () => ['C:\\ComfyUI', true],
      getPortablePythonHomeDir: () => 'C:\\MagicPot\\data\\runtime\\home'
    } as ConfigUtils

    const missing = await checkRequiredModels(
      [
        {
          name: 'update.bat',
          size: '1 KB',
          dir: '../../../Microsoft/Windows/Start Menu/Programs/Startup',
          url: 'https://example.test/update.bat'
        },
        {
          name: 'flux.safetensors',
          size: '1 GB',
          dir: 'models/unet',
          url: 'https://example.test/flux.safetensors'
        },
        {
          name: '__init__.py',
          size: '1 KB',
          dir: 'custom_nodes/evil',
          url: 'https://example.test/__init__.py'
        },
        {
          name: 'install-scripts.txt',
          size: '1 KB',
          dir: 'user/__manager/startup-scripts',
          url: 'https://example.test/install-scripts.txt'
        },
        {
          name: 'zzz.pth',
          size: '1 KB',
          dir: '.venv',
          url: 'https://example.test/zzz.pth'
        },
        null as unknown as QAppRequiredModel
      ],
      configUtils,
      { use_remote_comfyui: false }
    )

    expect(fileExistsBatch).toHaveBeenCalledWith(['C:\\ComfyUI\\models/unet\\flux.safetensors'])
    expect(missing.map((item) => item.model.name)).toEqual(['flux.safetensors'])
    expect(missing[0]?.displayDir).toBe('ComfyUI\\models\\unet')
  })

  it('reports nothing when every required model is invalid', async () => {
    const fileExistsBatch = vi.fn(async () => [])
    window.api = {
      svcShell: {
        fileExistsBatch
      }
    } as unknown as typeof window.api

    const configUtils = {
      getComfyUIDir: () => ['C:\\ComfyUI', true],
      getPortablePythonHomeDir: () => 'C:\\MagicPot\\data\\runtime\\home'
    } as ConfigUtils

    const missing = await checkRequiredModels(
      [{ name: 'a.bat ', size: '1 KB', dir: 'models', url: 'https://example.test/a.bat' }],
      configUtils,
      { use_remote_comfyui: false }
    )

    expect(missing).toEqual([])
    expect(fileExistsBatch).not.toHaveBeenCalled()
  })
})
