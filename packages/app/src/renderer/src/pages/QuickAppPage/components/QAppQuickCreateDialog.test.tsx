import { MASKED_KEY } from '@shared/comfy/maskedKey'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import QAppQuickCreateDialog from './QAppQuickCreateDialog'
import type { QAppQuickCreateDraft } from './qAppQuickCreate'

const { saveQAppCfgMock, clearCachedQAppStateMock, notifyErrorMock } = vi.hoisted(() => ({
  notifyErrorMock: vi.fn(),
  saveQAppCfgMock: vi.fn(),
  clearCachedQAppStateMock: vi.fn()
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcQApp: { saveQAppCfg: saveQAppCfgMock } })
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: notifyErrorMock, notifySuccess: vi.fn() })
}))

vi.mock('./QAppContext', () => ({ clearCachedQAppState: clearCachedQAppStateMock }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      options?.name ? `${key} ${options.name}` : key
  })
}))

const draft: QAppQuickCreateDraft = {
  workflow: { '1': { class_type: 'LoadImage', inputs: { image: 'a.png' } } },
  cfg: { icon: '', inputs: [], autoInputs: [] },
  name: 'portrait',
  category: 'image'
}

const renderDialog = (onSaved = vi.fn()) => {
  render(
    <QAppQuickCreateDialog
      draft={draft}
      existingKeys={new Set(['Portrait', 'Flux/文生图'])}
      existingFolderKeys={new Set(['Flux'])}
      onClose={vi.fn()}
      onSaved={onSaved}
    />
  )
  const dialog = screen.getByRole('dialog', { name: 'qapp.create.title' })
  return {
    dialog,
    onSaved,
    name: within(dialog).getByRole('textbox', { name: 'qapp.create.name' }),
    save: within(dialog).getByRole('button', { name: 'qapp.create.save' })
  }
}

beforeEach(() => {
  saveQAppCfgMock.mockReset().mockResolvedValue({})
  clearCachedQAppStateMock.mockReset()
})

describe('QAppQuickCreateDialog', () => {
  it('does not let a name that differs only in case overwrite a quick app', () => {
    const { dialog, save } = renderDialog()

    // The file was portrait.json and "Portrait" exists: on Windows they are the same files.
    expect(within(dialog).getByText('qapp.create.name_taken')).toBeTruthy()
    expect(save).toBeDisabled()
  })

  it('does not let a new quick app take the name of a folder', () => {
    const { dialog, name, save } = renderDialog()

    fireEvent.change(name, { target: { value: 'flux' } })

    expect(within(dialog).getByText('qapp.create.name_taken_folder')).toBeTruthy()
    expect(save).toBeDisabled()
  })

  it('does not turn an existing quick app into a folder', () => {
    const { dialog, name, save } = renderDialog()

    fireEvent.change(name, { target: { value: 'portrait/close-up' } })

    expect(within(dialog).getByText('qapp.create.name_taken_parent Portrait')).toBeTruthy()
    expect(save).toBeDisabled()
  })

  it('refuses characters a file name cannot have', () => {
    const { dialog, name, save } = renderDialog()

    fireEvent.change(name, { target: { value: 'what?' } })

    expect(within(dialog).getByText('qapp.create.name_invalid')).toBeTruthy()
    expect(save).toBeDisabled()
  })

  it('does not save a draft whose key was removed, and says why', () => {
    render(
      <QAppQuickCreateDialog
        draft={{
          ...draft,
          workflow: { '1': { class_type: 'LlmNode', inputs: { api_key: MASKED_KEY } } }
        }}
        existingKeys={new Set()}
        existingFolderKeys={new Set()}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'qapp.create.save' }))

    expect(saveQAppCfgMock).not.toHaveBeenCalled()
    expect(notifyErrorMock).toHaveBeenCalledWith('qapp.create.save_key_removed')
  })

  it('says where to give the app a key when it is left without one', () => {
    const show = (needsKey: boolean) =>
      render(
        <QAppQuickCreateDialog
          draft={{ ...draft, needsKey }}
          existingKeys={new Set()}
          existingFolderKeys={new Set()}
          onClose={vi.fn()}
          onSaved={vi.fn()}
        />
      )
    const without = show(false)
    expect(screen.queryByText('qapp.create.key_left_out')).toBeNull()
    without.unmount()

    show(true)
    expect(screen.getByText('qapp.create.key_left_out')).toBeTruthy()
  })

  it('saves under the key the quick app list will show', async () => {
    const { name, save, onSaved } = renderDialog()

    fireEvent.change(name, { target: { value: 'flux\\close-up' } })
    fireEvent.click(save)

    await waitFor(() =>
      expect(onSaved).toHaveBeenCalledWith({
        key: 'Flux/close-up',
        category: 'image',
        openDesigner: false
      })
    )
    expect(saveQAppCfgMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'Flux/close-up' }))
    expect(clearCachedQAppStateMock).toHaveBeenCalledWith('Flux/close-up')
  })
})
