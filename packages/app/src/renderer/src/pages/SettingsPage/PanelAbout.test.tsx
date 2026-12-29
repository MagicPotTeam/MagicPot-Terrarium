import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config/config'
import PanelAbout from './PanelAbout'

const mocks = vi.hoisted(() => ({
  resources: '',
  fileExists: vi.fn(),
  openPath: vi.fn(),
  notifyError: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key} ${JSON.stringify(values)}` : key
  })
}))

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({ buildEnv: { pathMap: { resources: mocks.resources } } })
}))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: mocks.notifyError })
}))
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcShell: { fileExists: mocks.fileExists, openPath: mocks.openPath } })
}))

vi.mock('@renderer/components/ExternalLInk', () => ({
  default: ({ children }: { children: React.ReactNode }) => <span>{children}</span>
}))

describe('PanelAbout', () => {
  it('renders pure about content without the updater card', () => {
    render(
      <PanelAbout settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} onSelectTab={vi.fn()} />
    )

    expect(screen.getByText('about.version_label')).toBeInTheDocument()
    expect(screen.getByText('about.developer_label')).toBeInTheDocument()
    expect(screen.queryByText('about.update.title')).not.toBeInTheDocument()
  })

  it('credits KohakuTerrarium with a link to its project', () => {
    render(
      <PanelAbout settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} onSelectTab={vi.fn()} />
    )

    expect(screen.getByText('about.kohaku_label')).toBeInTheDocument()
    expect(screen.getByText(/about\.kohaku_notice/)).toHaveTextContent(
      'https://github.com/Kohaku-Lab/KohakuTerrarium'
    )
  })
})

describe('the license texts that ship with the app', () => {
  const KT = 'about.kt_license_open'
  const PANEL = 'about.kt_panel_notices_open'
  const open = (button: string) => {
    render(
      <PanelAbout settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} onSelectTab={vi.fn()} />
    )
    fireEvent.click(screen.getByRole('button', { name: button }))
  }
  const told = () => waitFor(() => expect(mocks.notifyError).toHaveBeenCalled())

  beforeEach(() => {
    mocks.resources = '/app/packages/runtime-assets/resources'
    mocks.fileExists.mockResolvedValue(true)
    mocks.openPath.mockResolvedValue('')
    vi.stubGlobal('path', { join: (...parts: string[]) => parts.join('/') })
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it.each([
    [KT, '/app/packages/runtime-assets/resources', 'LICENSE.KohakuTerrarium.txt'],
    [PANEL, '/app/packages/runtime-assets/resources', 'THIRD_PARTY_KT_PANEL.txt'],
    [PANEL, '/work/tree/packages/runtime-assets/resources', 'THIRD_PARTY_KT_PANEL.txt']
  ])('are opened by %s from the resources folder %s', async (button, folder, name) => {
    mocks.resources = folder
    open(button)
    await waitFor(() => expect(mocks.openPath).toHaveBeenCalledWith(`${folder}/licenses/${name}`))
    expect(mocks.fileExists).toHaveBeenCalledWith(`${folder}/licenses/${name}`)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mocks.notifyError).not.toHaveBeenCalled()
  })

  it('are reported as missing, and nothing is opened', async () => {
    mocks.fileExists.mockResolvedValue(false)
    open(PANEL)
    await told()
    expect(mocks.notifyError.mock.calls[0]![0]).toContain('about.license_file_missing')
    expect(mocks.notifyError.mock.calls[0]![0]).toContain('THIRD_PARTY_KT_PANEL.txt')
    expect(mocks.openPath).not.toHaveBeenCalled()
  })

  it('are reported as missing while the folder is not known', async () => {
    mocks.resources = ''
    open(KT)
    await told()
    expect(mocks.notifyError.mock.calls[0]![0]).toContain('about.license_file_missing')
    expect(mocks.fileExists).not.toHaveBeenCalled()
  })

  it.each([
    [
      'the system cannot open it',
      () => mocks.openPath.mockResolvedValue('no program'),
      'no program'
    ],
    ['asking fails', () => mocks.fileExists.mockRejectedValue(new Error('gone')), 'gone']
  ])('say why when %s', async (_name, fail, reason) => {
    fail()
    open(KT)
    await told()
    expect(mocks.notifyError.mock.calls[0]![0]).toContain('about.license_file_failed')
    expect(mocks.notifyError.mock.calls[0]![0]).toContain(reason)
  })
})
