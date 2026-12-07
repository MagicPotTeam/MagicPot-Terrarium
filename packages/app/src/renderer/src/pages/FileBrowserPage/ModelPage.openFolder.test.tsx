import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ModelPage from './ModelPage'

const shell = vi.hoisted(() => ({
  ensureDirectory: vi.fn(),
  openPath: vi.fn(),
  notifyError: vi.fn(),
  unsetDirs: new Set<string>()
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcShell: { ensureDirectory: shell.ensureDirectory, openPath: shell.openPath },
    svcHyper: { listDirShallow: vi.fn().mockResolvedValue({ entries: [] }) }
  })
}))
vi.mock('@renderer/hooks/useConfig', () => {
  const dir = (name: string) => () => (shell.unsetDirs.has(name) ? '' : `C:/comfy/models/${name}`)
  return {
    useConfig: () => ({
      configUtils: {
        getCheckpointsDir: dir('checkpoints'),
        getClipDir: dir('clip'),
        getLoraDir: dir('loras'),
        getControlnetDir: dir('controlnet'),
        getDiffusionModelsDir: dir('diffusion_models'),
        getUNetDir: dir('unet'),
        getVAEDir: dir('vae'),
        getUpscaleModelsDir: dir('upscale_models'),
        getWorkflowDir: dir('workflows'),
        getComfyUIDir: () => [shell.unsetDirs.has('comfy') ? '' : 'C:/comfy', true]
      }
    })
  }
})
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: shell.notifyError })
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { error?: string }) =>
      options?.error === undefined ? key : `${key}: ${options.error}`
  })
}))
vi.mock('./FileBrowserPannel', () => ({ default: () => null }))
vi.mock('@renderer/assets/whitehu.png', () => ({ default: '' }))

const openFolder = () => screen.getByRole('button', { name: /model\.open_folder/ })

beforeEach(() => {
  shell.ensureDirectory.mockReset().mockImplementation(async ({ path }) => ({ path }))
  shell.openPath.mockReset().mockResolvedValue('')
  shell.notifyError.mockReset()
  shell.unsetDirs.clear()
})

describe('ModelPage open folder', () => {
  it('creates a missing model folder before opening it', async () => {
    render(<ModelPage />)
    fireEvent.click(openFolder())

    await waitFor(() => expect(shell.openPath).toHaveBeenCalledWith('C:/comfy/models/checkpoints'))
    expect(shell.ensureDirectory).toHaveBeenCalledWith({ path: 'C:/comfy/models/checkpoints' })
    expect(shell.ensureDirectory.mock.invocationCallOrder[0]).toBeLessThan(
      shell.openPath.mock.invocationCallOrder[0]
    )
    expect(shell.notifyError).not.toHaveBeenCalled()
  })

  it('shows a failure without the shell text, which can carry local paths', async () => {
    shell.openPath.mockResolvedValue('Failed to open path')
    render(<ModelPage />)
    fireEvent.click(openFolder())

    await waitFor(() =>
      expect(shell.notifyError).toHaveBeenCalledWith(
        'qapp.callout.open_directory_failed: chat.unknown_error'
      )
    )
  })

  it('does not open the folder when it cannot be created', async () => {
    shell.ensureDirectory.mockRejectedValue(new Error('EPERM: operation not permitted'))
    render(<ModelPage />)
    fireEvent.click(openFolder())

    await waitFor(() =>
      expect(shell.notifyError).toHaveBeenCalledWith(
        'qapp.callout.open_directory_failed: chat.unknown_error'
      )
    )
    expect(shell.openPath).not.toHaveBeenCalled()
  })
})

describe('ModelPage in the quick-app side panel', () => {
  it('picks the model type from a list and opens that type folder', async () => {
    render(<ModelPage variant="panel" />)

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'menu.models' }))
    fireEvent.click(await screen.findByRole('option', { name: 'model.tabs.lora' }))
    fireEvent.click(openFolder())

    await waitFor(() => expect(shell.openPath).toHaveBeenCalledWith('C:/comfy/models/loras'))
    expect(shell.ensureDirectory).toHaveBeenCalledWith({ path: 'C:/comfy/models/loras' })
  })
})

describe('ModelPage without a configured model folder', () => {
  it.each(['page', 'panel'] as const)(
    'disables the %s open-folder button instead of failing silently',
    (variant) => {
      shell.unsetDirs.add('checkpoints')
      render(<ModelPage variant={variant} />)
      const button = openFolder()
      expect(button).toBeDisabled()
      fireEvent.click(button)
      expect(shell.ensureDirectory).not.toHaveBeenCalled()
      expect(shell.openPath).not.toHaveBeenCalled()
      expect(shell.notifyError).not.toHaveBeenCalled()
    }
  )

  it('explains the disabled panel button and enables it for a type whose folder is set', async () => {
    shell.unsetDirs.add('checkpoints')
    render(<ModelPage variant="panel" />)
    fireEvent.mouseOver(openFolder())
    expect(await screen.findByRole('tooltip')).toHaveTextContent('model.dir_not_set')

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'menu.models' }))
    fireEvent.click(await screen.findByRole('option', { name: 'model.tabs.lora' }))
    expect(openFolder()).toBeEnabled()
    fireEvent.click(openFolder())
    await waitFor(() => expect(shell.openPath).toHaveBeenCalledWith('C:/comfy/models/loras'))
  })

  it('words the compact tree placeholder through translations', () => {
    shell.unsetDirs.add('comfy')
    render(<ModelPage compact />)
    expect(screen.getByText('model.tree.dir_not_set')).toBeInTheDocument()
  })
})
