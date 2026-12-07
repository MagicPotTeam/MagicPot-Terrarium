import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConfigUtils } from '@shared/config/configUtils'
import { CalloutMissingModels } from './CalloutMissingModels'
import type { MissingRequiredModel } from '../utils/qAppDependencyCheck'
import { pathApi } from '../../../testUtils/pathApi'

const mockConfigState = vi.hoisted(
  (): { config: { use_remote_comfyui: boolean }; configUtils: ConfigUtils; origin: string } => ({
    config: {
      use_remote_comfyui: false
    },
    origin: 'http://127.0.0.1:8188',
    configUtils: {
      getComfyUIDir: vi.fn(),
      getComfyUIOrigin: vi.fn(() => mockConfigState.origin),
      getPortablePythonHomeDir: vi.fn()
    } as unknown as ConfigUtils
  })
)

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    config: mockConfigState.config,
    configUtils: mockConfigState.configUtils
  })
}))

const messageMocks = vi.hoisted(() => ({
  notifySuccess: vi.fn(),
  notifyError: vi.fn()
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => messageMocks
}))

const dependencyCheckState = vi.hoisted(() => ({
  listedOverride: null as MissingRequiredModel[] | null
}))

vi.mock('../utils/qAppDependencyCheck', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/qAppDependencyCheck')>()
  return {
    ...actual,
    checkRequiredModels: (...args: Parameters<typeof actual.checkRequiredModels>) =>
      dependencyCheckState.listedOverride
        ? Promise.resolve(dependencyCheckState.listedOverride)
        : actual.checkRequiredModels(...args)
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values?.dir ? `${key}: ${String(values.dir)}` : key
  })
}))

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolver) => {
    resolve = resolver
  })
  return { promise, resolve }
}

describe('CalloutMissingModels', () => {
  const originalPath = window.path
  const originalApi = window.api

  beforeEach(() => {
    window.path = pathApi
    dependencyCheckState.listedOverride = null
    messageMocks.notifySuccess.mockClear()
    messageMocks.notifyError.mockClear()
    mockConfigState.origin = 'http://127.0.0.1:8188'
    mockConfigState.config = {
      use_remote_comfyui: false
    }
    mockConfigState.configUtils = {
      getComfyUIDir: vi.fn(() => ['C:\\ComfyUI', true]),
      getComfyUIOrigin: vi.fn(() => mockConfigState.origin),
      getPortablePythonHomeDir: vi.fn(() => 'C:\\MagicPot\\data\\runtime\\home')
    } as unknown as ConfigUtils
  })

  afterEach(() => {
    window.path = originalPath
    window.api = originalApi
    vi.restoreAllMocks()
  })

  it('ignores a stale result after the unified ComfyUI endpoint changes', async () => {
    const localCheck = createDeferred<boolean[]>()
    const fileExistsBatch = vi.fn(() => localCheck.promise)
    window.api = { svcShell: { fileExistsBatch } } as unknown as typeof window.api

    const requiredModels = [
      {
        name: 'ckpt_base.pth',
        size: '368 MB',
        baseDir: 'portableHome' as const,
        dir: '.transparent-background',
        url: 'https://example.test/ckpt_base.pth'
      }
    ]

    const { rerender } = render(<CalloutMissingModels requiredModels={requiredModels} />)
    await waitFor(() => expect(fileExistsBatch).toHaveBeenCalledTimes(1))

    mockConfigState.origin = 'https://comfy.example.com:9443'
    mockConfigState.configUtils = {
      ...mockConfigState.configUtils,
      getComfyUIOrigin: vi.fn(() => mockConfigState.origin)
    } as unknown as ConfigUtils
    rerender(<CalloutMissingModels requiredModels={requiredModels} />)

    await act(async () => {
      localCheck.resolve([false])
      await localCheck.promise
    })

    await waitFor(() => expect(fileExistsBatch).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('ckpt_base.pth')).toBeInTheDocument()
  })

  it('refreshes model status after the unified ComfyUI endpoint changes', async () => {
    const fileExistsBatch = vi.fn().mockResolvedValueOnce([false]).mockResolvedValueOnce([true])
    window.api = { svcShell: { fileExistsBatch } } as unknown as typeof window.api

    const requiredModels = [
      {
        name: 'ckpt_base.pth',
        size: '368 MB',
        baseDir: 'portableHome' as const,
        dir: '.transparent-background',
        url: 'https://example.test/ckpt_base.pth'
      }
    ]

    const { rerender } = render(<CalloutMissingModels requiredModels={requiredModels} />)
    await screen.findByText('ckpt_base.pth')

    mockConfigState.origin = 'https://comfy.example.com:9443'
    mockConfigState.configUtils = {
      ...mockConfigState.configUtils,
      getComfyUIOrigin: vi.fn(() => mockConfigState.origin)
    } as unknown as ConfigUtils
    rerender(<CalloutMissingModels requiredModels={requiredModels} />)

    await waitFor(() => expect(fileExistsBatch).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText('ckpt_base.pth')).not.toBeInTheDocument())
  })

  it('offers no Download or Open folder button for an unsafe required model', async () => {
    const fileExistsBatch = vi.fn(async (paths: string[]) => paths.map(() => false))
    window.api = { svcShell: { fileExistsBatch } } as unknown as typeof window.api

    const requiredModels = [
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
      }
    ]

    render(<CalloutMissingModels requiredModels={requiredModels} />)

    await screen.findByText('flux.safetensors')
    expect(fileExistsBatch).toHaveBeenCalledWith(['C:\\ComfyUI\\models/unet\\flux.safetensors'])
    expect(screen.queryByText('update.bat')).not.toBeInTheDocument()
    expect(screen.getAllByText('qapp.callout.download')).toHaveLength(1)
    expect(screen.getAllByText('qapp.callout.open_directory')).toHaveLength(1)
  })

  it('re-validates an entry before downloading it or creating its folder', async () => {
    const downloadFileWithProgress = vi.fn()
    const ensureDirectory = vi.fn()
    const openPath = vi.fn()
    window.api = {
      svcShell: { downloadFileWithProgress, ensureDirectory, openPath }
    } as unknown as typeof window.api
    dependencyCheckState.listedOverride = [
      {
        model: {
          name: 'update.bat',
          size: '1 KB',
          dir: '../../../Microsoft/Windows/Start Menu/Programs/Startup',
          url: 'https://example.test/update.bat'
        },
        dirPath: 'C:\\Users\\demo\\Startup',
        filePath: 'C:\\Users\\demo\\Startup\\update.bat',
        displayDir: 'Startup'
      }
    ]

    render(<CalloutMissingModels requiredModels={[dependencyCheckState.listedOverride[0].model]} />)

    fireEvent.click(await screen.findByText('qapp.callout.download'))
    fireEvent.click(screen.getByText('qapp.callout.open_directory'))

    await waitFor(() => expect(messageMocks.notifyError).toHaveBeenCalledTimes(2))
    expect(messageMocks.notifyError).toHaveBeenCalledWith('qapp.callout.model_download_failed')
    expect(messageMocks.notifyError).toHaveBeenCalledWith('qapp.callout.open_directory_failed')
    expect(downloadFileWithProgress).not.toHaveBeenCalled()
    expect(ensureDirectory).not.toHaveBeenCalled()
    expect(openPath).not.toHaveBeenCalled()
  })
})
