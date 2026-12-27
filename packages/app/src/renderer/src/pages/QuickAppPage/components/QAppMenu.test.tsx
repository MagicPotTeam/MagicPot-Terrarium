import { MASKED_KEY } from '@shared/comfy/maskedKey'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@mui/material'
import { theme } from '@renderer/theme'
import { QAPP_IMAGE_DRAG_MIME } from '@renderer/utils/droppedImageUtils'
import QAppMenu from './QAppMenu'

const setCurrentQAppKeyMock = vi.fn()
const navigateMock = vi.fn()
const listQAppCfgsMock = vi.fn()
const getQAppCfgMock = vi.fn()
const deleteQAppMock = vi.fn(() => Promise.resolve({ success: true }))
const saveQAppCfgMock = vi.fn()
const renameQAppCfgMock = vi.fn()
const getObjectInfoMock = vi.fn()
const { mockLayoutState, notifyErrorMock, notifySuccessMock } = vi.hoisted(() => ({
  mockLayoutState: {
    openTabs: [] as unknown[],
    activeTabId: undefined as string | undefined
  },
  notifyErrorMock: vi.fn(),
  notifySuccessMock: vi.fn()
}))

const alphaItem = {
  key: 'alpha',
  name: 'alpha',
  isBuiltin: false,
  isDirectory: false
} as const

const defaultQApps = [
  alphaItem,
  {
    key: 'Wan2_2_T2V',
    name: 'Wan2_2_T2V',
    isBuiltin: false,
    isDirectory: false
  },
  {
    key: 'Wan2_2_I2V',
    name: 'Wan2_2_I2V',
    isBuiltin: false,
    isDirectory: false
  },
  {
    key: 'GenericVideoBoundaryFrames',
    name: 'GenericVideoBoundaryFrames',
    isBuiltin: false,
    isDirectory: false
  }
]

const explicitVideoCategoryQApps = [
  {
    key: 'custom-neutral-name',
    name: 'custom-neutral-name',
    category: 'video',
    isBuiltin: false,
    isDirectory: false
  }
]

const nestedQApps = [
  {
    key: 'Qwen',
    name: 'Qwen',
    isBuiltin: false,
    isDirectory: true,
    children: [alphaItem]
  }
]

const createDeferred = <T,>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const clearQAppKeysMock = vi.hoisted(() => vi.fn())
const passKeys = async (req: { cfg: unknown; workflow: unknown }) => ({
  cfg: req.cfg,
  workflow: req.workflow,
  removed: 0,
  needsKey: false,
  lacksKey: false
})
beforeEach(() => {
  clearQAppKeysMock.mockReset().mockImplementation(passKeys)
})

vi.mock('react-router-dom', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifyError: notifyErrorMock,
    notifySuccess: notifySuccessMock
  })
}))

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {},
    buildEnv: {
      env: {
        packageVersion: '1.0.101'
      }
    }
  })
}))

vi.mock('@renderer/store', () => ({
  useAppDispatch: () => vi.fn(),
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      layout: mockLayoutState
    })
}))

vi.mock('@renderer/hooks/useComfyEvent', () => ({
  useComfyEventCallback: () => undefined
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcQApp: {
      listQAppCfgs: listQAppCfgsMock,
      getQAppCfg: getQAppCfgMock,
      saveQAppCfg: saveQAppCfgMock,
      deleteQApp: deleteQAppMock,
      renameQAppCfg: renameQAppCfgMock,
      clearQAppKeys: clearQAppKeysMock
    },
    svcComfy: {
      getObjectInfo: getObjectInfoMock
    }
  })
}))

vi.mock('../QAppDesignPage', () => ({
  default: ({ initialLoadQAppKey }: { initialLoadQAppKey?: string }) => (
    <div>Designer: {initialLoadQAppKey ?? 'list'}</div>
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key
  })
}))

const renderMenu = () =>
  render(
    <ThemeProvider theme={theme}>
      <QAppMenu currentQAppKey="" setCurrentQAppKey={setCurrentQAppKeyMock} />
    </ThemeProvider>
  )

const renderInlineMenu = () =>
  render(
    <ThemeProvider theme={theme}>
      <QAppMenu
        currentQAppKey="alpha"
        setCurrentQAppKey={setCurrentQAppKeyMock}
        renderExpandedContent={() => <button type="button">expanded control</button>}
      />
    </ThemeProvider>
  )

const renderNestedInlineMenu = () =>
  render(
    <ThemeProvider theme={theme}>
      <QAppMenu
        currentQAppKey="alpha"
        setCurrentQAppKey={setCurrentQAppKeyMock}
        renderExpandedContent={() => <button type="button">expanded control</button>}
      />
    </ThemeProvider>
  )

const renderInlineDropMenu = () =>
  render(
    <ThemeProvider theme={theme}>
      <QAppMenu
        currentQAppKey="alpha"
        setCurrentQAppKey={setCurrentQAppKeyMock}
        renderExpandedContent={() => (
          <div
            onDrop={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
          >
            drop child
          </div>
        )}
      />
    </ThemeProvider>
  )

const renderRunnableMenu = (isRunning: boolean, onRunClick = vi.fn()) => ({
  onRunClick,
  ...render(
    <ThemeProvider theme={theme}>
      <QAppMenu
        currentQAppKey="alpha"
        setCurrentQAppKey={setCurrentQAppKeyMock}
        onRunClick={onRunClick}
        isRunning={isRunning}
      />
    </ThemeProvider>
  )
})

beforeEach(() => {
  setCurrentQAppKeyMock.mockClear()
  navigateMock.mockClear()
  listQAppCfgsMock.mockReset()
  getQAppCfgMock.mockReset()
  deleteQAppMock.mockReset()
  saveQAppCfgMock.mockReset().mockResolvedValue({})
  renameQAppCfgMock.mockReset()
  // ComfyUI is not connected unless a test says otherwise.
  getObjectInfoMock.mockReset().mockRejectedValue(new Error('ComfyUI is not connected'))
  notifyErrorMock.mockReset()
  notifySuccessMock.mockReset()
  mockLayoutState.openTabs = []
  mockLayoutState.activeTabId = undefined
  localStorage.clear()
  listQAppCfgsMock.mockResolvedValue({
    qApps: defaultQApps
  })
  getQAppCfgMock.mockResolvedValue({ cfg: {}, workflow: {} })
  deleteQAppMock.mockResolvedValue({ success: true })
})

// A plain image-to-image graph in ComfyUI's API format.
const img2imgWorkflow = {
  '3': {
    class_type: 'KSampler',
    inputs: { seed: 7, model: ['4', 0], positive: ['6', 0], negative: ['7', 0] }
  },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'model.safetensors' } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['4', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
  '10': { class_type: 'LoadImage', inputs: { image: 'input.png' } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'out', images: ['8', 0] } }
}

describe('QAppMenu rename', () => {
  const renderOpenAlpha = () =>
    render(
      <ThemeProvider theme={theme}>
        <QAppMenu currentQAppKey="alpha" setCurrentQAppKey={setCurrentQAppKeyMock} />
      </ThemeProvider>
    )
  const openRenameDialog = async () => {
    fireEvent.contextMenu(await screen.findByText('alpha'))
    fireEvent.click(await screen.findByText('qapp.menu.rename'))
    return (await screen.findByLabelText('qapp.create.name')) as HTMLInputElement
  }

  it('renames a quick app in a dialog and carries its key over', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'
    localStorage.setItem('qapp.selected.tab-project-1', JSON.stringify(['alpha', 'Wan2_2_T2V']))
    localStorage.setItem('qapp.selected.tab-project-2', JSON.stringify(['alpha']))
    localStorage.setItem('qapp.pinned', JSON.stringify(['alpha']))
    localStorage.setItem('qapp.currentQAppKey.project-2', 'alpha')
    // The list shows the new name only once the rename has happened.
    let renamed = false
    renameQAppCfgMock.mockImplementation(async () => {
      renamed = true
      return { key: 'beta' }
    })
    listQAppCfgsMock.mockImplementation(async () => ({
      qApps: renamed
        ? [{ ...alphaItem, key: 'beta', name: 'beta' }, ...defaultQApps.slice(1)]
        : defaultQApps
    }))
    renderOpenAlpha()

    const input = await openRenameDialog()
    expect(input.value).toBe('alpha')
    fireEvent.change(input, { target: { value: 'Wan2_2_T2V' } })
    expect(screen.getByText('qapp.create.name_taken')).toBeTruthy()
    fireEvent.change(input, { target: { value: 'folder/beta' } })
    expect(screen.getByText('qapp.menu.rename_no_slash')).toBeTruthy()
    fireEvent.change(input, { target: { value: '~beta' } })
    expect(screen.getByText('qapp.create.name_reserved')).toBeTruthy()
    fireEvent.change(input, { target: { value: ' beta ' } })
    fireEvent.click(screen.getByRole('button', { name: 'qapp.menu.rename_confirm' }))

    await waitFor(() => {
      expect(renameQAppCfgMock).toHaveBeenCalledWith({ key: 'alpha', name: 'beta' })
      expect(setCurrentQAppKeyMock).toHaveBeenCalledWith('beta')
    })
    expect(JSON.parse(localStorage.getItem('qapp.selected.tab-project-1') ?? '[]')).toEqual([
      'beta',
      'Wan2_2_T2V'
    ])
    expect(JSON.parse(localStorage.getItem('qapp.selected.tab-project-2') ?? '[]')).toEqual([
      'beta'
    ])
    expect(localStorage.getItem('qapp.currentQAppKey.project-2')).toBe('beta')
    // The new name is now taken by the renamed app itself; the closing dialog must not say so.
    expect(screen.queryByText('qapp.create.name_taken')).toBeNull()
    await waitFor(() => {
      expect(JSON.parse(localStorage.getItem('qapp.pinned') ?? '[]')).toEqual(['beta'])
      expect(screen.queryByRole('dialog')).toBeNull()
    })
    expect(notifyErrorMock).not.toHaveBeenCalled()
  })

  it('keeps the dialog open and says so when the rename fails', async () => {
    renameQAppCfgMock.mockRejectedValue(new Error('QApp beta already exists'))
    renderOpenAlpha()

    const input = await openRenameDialog()
    fireEvent.change(input, { target: { value: 'beta' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => {
      expect(notifyErrorMock).toHaveBeenCalledWith('qapp.menu.rename_failed')
    })
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(setCurrentQAppKeyMock).not.toHaveBeenCalledWith('beta')
  })
})

describe('QAppMenu quick create', () => {
  it('adds a quick app from a workflow file with its inputs picked out', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'
    localStorage.setItem('qapp.selected.tab-project-1', JSON.stringify(['alpha']))
    const switches: unknown[] = []
    const onSwitch = (event: Event) => switches.push((event as CustomEvent).detail)
    window.addEventListener('qapp:switch', onSwitch)
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'qapp.menu.new_quick_app' }))
    expect(await screen.findByRole('menuitem', { name: 'qapp.menu.new_quick_app' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'qapp.menu.open_designer' })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'qapp.menu.config_project_app' })).toBeTruthy()

    const file = new File([JSON.stringify(img2imgWorkflow)], 'my-flow.json', {
      type: 'application/json'
    })
    fireEvent.change(screen.getByTestId('qapp-create-file-input'), { target: { files: [file] } })

    const dialog = await screen.findByRole('dialog', { name: 'qapp.create.title' })
    const name = within(dialog).getByRole('textbox', { name: 'qapp.create.name' })
    expect(name).toHaveValue('my-flow')
    expect(
      within(within(dialog).getByTestId('qapp-create-inputs'))
        .getAllByText(/^qapp.create.label_/)
        .map((chip) => chip.textContent)
    ).toEqual([
      'qapp.create.label_image',
      'qapp.create.label_prompt',
      'qapp.create.label_negative_prompt',
      'qapp.create.label_seed'
    ])

    // An existing name cannot be reused.
    fireEvent.change(name, { target: { value: 'alpha' } })
    expect(within(dialog).getByText('qapp.create.name_taken')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'qapp.create.save' })).toBeDisabled()

    fireEvent.change(name, { target: { value: 'my-flow' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'qapp.create.save' }))

    await waitFor(() => expect(setCurrentQAppKeyMock).toHaveBeenCalledWith('my-flow'))
    const saved = saveQAppCfgMock.mock.calls[0][0]
    expect(saved).toMatchObject({ key: 'my-flow', manifest: { category: 'image' } })
    expect(saved.cfg.inputs.map((input: { slot: string }) => input.slot)).toEqual([
      '$.10.inputs.image',
      '$.6.inputs.text',
      '$.7.inputs.text',
      '$.3.inputs.seed'
    ])
    expect(JSON.parse(localStorage.getItem('qapp.selected.tab-project-1') ?? '[]')).toEqual([
      'alpha',
      'my-flow'
    ])
    expect(switches).toContainEqual({ qAppKey: 'my-flow' })
    window.removeEventListener('qapp:switch', onSwitch)
  })

  it('opens a quick app in the designer from its menu', async () => {
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    fireEvent.contextMenu(screen.getByText('alpha'))
    fireEvent.click(await screen.findByText('qapp.menu.edit'))

    expect(await screen.findByText('Designer: alpha')).toBeTruthy()
  })

  const listedApp = (key: string) =>
    ({ key, name: key, category: 'image', isBuiltin: false, isDirectory: false }) as const
  const listQApps = (...keys: string[]) =>
    listQAppCfgsMock.mockResolvedValue({ qApps: [...defaultQApps, ...keys.map(listedApp)] })
  const pickQuickCreateFile = (file: File) =>
    fireEvent.change(screen.getByTestId('qapp-create-file-input'), { target: { files: [file] } })
  const saveQuickCreate = async () => {
    const dialog = await screen.findByRole('dialog', { name: 'qapp.create.title' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'qapp.create.save' }))
  }
  const savedProjectSelection = () => localStorage.getItem('qapp.selected.tab-project-1')

  it('keeps showing every quick app in a project that never picked its own', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    pickQuickCreateFile(
      new File([JSON.stringify(img2imgWorkflow)], 'my-flow.json', { type: 'application/json' })
    )
    listQApps('my-flow')
    await saveQuickCreate()

    expect(await screen.findByText('my-flow')).toBeTruthy()
    expect(savedProjectSelection()).toBeNull()

    // A quick app added later in any other way shows up too.
    listQApps('my-flow', 'added-later')
    act(() => {
      window.dispatchEvent(new Event('qapp:refresh-list'))
    })
    expect(await screen.findByText('added-later')).toBeTruthy()
    expect(savedProjectSelection()).toBeNull()
  })

  it('adds a .mpqapp picked from the new quick app menu to the project list', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'
    localStorage.setItem('qapp.selected.tab-project-1', JSON.stringify(['alpha']))
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    const bundle = {
      magic: 'MAGICPOT_QAPP',
      version: 1,
      name: 'bundled-app',
      cfg: { icon: '', inputs: [], autoInputs: [] },
      workflow: img2imgWorkflow
    }
    // Listed once it is saved.
    saveQAppCfgMock.mockImplementationOnce(async () => listQApps('bundled-app'))
    const json = JSON.stringify(bundle)
    // jsdom's File has no text().
    pickQuickCreateFile(
      Object.assign(new File([json], 'bundled-app.mpqapp'), { text: async () => json })
    )

    expect(await screen.findByText('bundled-app')).toBeTruthy()
    expect(saveQAppCfgMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'bundled-app' }))
    expect(JSON.parse(savedProjectSelection() ?? '[]')).toEqual(['alpha', 'bundled-app'])
  })

  it('does not import a .mpqapp whose key was removed', async () => {
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    const json = JSON.stringify({
      magic: 'MAGICPOT_QAPP',
      version: 1,
      name: 'bundled-app',
      cfg: { icon: '', inputs: [], autoInputs: [] },
      workflow: { '1': { class_type: 'LlmNode', inputs: { api_key: MASKED_KEY } } }
    })
    const file = Object.assign(new File([json], 'bundled-app.mpqapp'), { text: async () => json })
    pickQuickCreateFile(file)

    await waitFor(() =>
      expect(notifyErrorMock).toHaveBeenCalledWith('qapp.create.save_key_removed')
    )
    expect(saveQAppCfgMock).not.toHaveBeenCalled()
  })

  const packageFile = (name: string, inputs: Record<string, unknown> = {}) => {
    const json = JSON.stringify({
      magic: 'MAGICPOT_QAPP',
      version: 1,
      name,
      cfg: { icon: '', inputs: [], autoInputs: [] },
      workflow: { '1': { class_type: 'LlmNode', inputs } }
    })
    // jsdom's File has no text().
    return Object.assign(new File([json], `${name}.mpqapp`), { text: async () => json })
  }
  const importOverAlpha = async () => {
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()
    pickQuickCreateFile(packageFile('alpha'))
    return screen.findByRole('dialog', { name: 'qapp.menu.import_taken_title' })
  }

  it.each([
    ['says a package without a key needs one', true, 'qapp.menu.imported_needs_key'],
    ['says only that it is imported otherwise', false, 'qapp.menu.imported']
  ])('%s', async (_what, lacksKey, message) => {
    clearQAppKeysMock.mockImplementation(async (req) => ({ ...(await passKeys(req)), lacksKey }))
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    pickQuickCreateFile(packageFile('incoming'))

    await waitFor(() => expect(notifySuccessMock).toHaveBeenCalledWith(message))
  })

  it('asks before a package goes over a quick app, and offers a free name first', async () => {
    const dialog = await importOverAlpha()
    expect(saveQAppCfgMock).not.toHaveBeenCalled()
    expect(within(dialog).getByText('qapp.menu.import_overwrite_warning')).toBeTruthy()

    fireEvent.keyDown(within(dialog).getByLabelText('qapp.create.name'), { key: 'Enter' })

    await waitFor(() => expect(saveQAppCfgMock).toHaveBeenCalledTimes(1))
    expect(saveQAppCfgMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'alpha (2)' }))
  })

  it('writes over the quick app only when told to', async () => {
    const dialog = await importOverAlpha()

    fireEvent.click(within(dialog).getByRole('button', { name: 'qapp.menu.import_overwrite' }))

    await waitFor(() => expect(saveQAppCfgMock).toHaveBeenCalledTimes(1))
    expect(saveQAppCfgMock).toHaveBeenCalledWith(expect.objectContaining({ key: 'alpha' }))
  })

  it('writes nothing when the import is called off', async () => {
    const dialog = await importOverAlpha()

    fireEvent.click(within(dialog).getByRole('button', { name: 'qapp.create.cancel' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(saveQAppCfgMock).not.toHaveBeenCalled()
  })

  it('exports what the main process cleared of keys, and nothing when it could not', async () => {
    const blobs: Blob[] = []
    URL.createObjectURL = vi.fn((blob: Blob) => (blobs.push(blob), 'blob:x')) as never
    URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    getQAppCfgMock.mockResolvedValue({
      cfg: { icon: '', inputs: [] },
      workflow: { '1': { class_type: 'LlmNode', inputs: { api_key: 'sk-fake-local' } } }
    })
    clearQAppKeysMock.mockImplementation(async (req) => ({
      ...req,
      workflow: { '1': { class_type: 'LlmNode', inputs: { api_key: '' } } },
      removed: 1,
      needsKey: true
    }))
    const exportAlpha = async () => {
      fireEvent.contextMenu(await screen.findByText('alpha'))
      fireEvent.click(await screen.findByText('qapp.menu.export'))
    }
    renderMenu()

    await exportAlpha()
    await waitFor(() => expect(blobs).toHaveLength(1))
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(blobs[0]!)
    })
    expect(text).not.toContain('sk-fake-local')
    expect(clearQAppKeysMock.mock.calls[0]![0]).not.toHaveProperty('keepConfigured')

    clearQAppKeysMock.mockRejectedValue(new Error('no'))
    await exportAlpha()
    await waitFor(() =>
      expect(notifyErrorMock).toHaveBeenCalledWith('qapp.menu.export_keys_failed')
    )
    expect(blobs).toHaveLength(1)
    click.mockRestore()
  })

  it('adds the quick apps saved in the designer to the project list', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'
    localStorage.setItem('qapp.selected.tab-project-1', JSON.stringify(['alpha']))
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'qapp.menu.new_quick_app' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'qapp.menu.open_designer' }))
    expect(await screen.findByText('Designer: list')).toBeTruthy()

    listQApps('designed-app')
    fireEvent.click(screen.getByRole('button', { name: 'qapp.create.cancel' }))

    expect(await screen.findByText('designed-app')).toBeTruthy()
    expect(JSON.parse(savedProjectSelection() ?? '[]')).toEqual(['alpha', 'designed-app'])
    // Apps that were there before stay as the project picked them.
    expect(screen.queryByText('Wan2_2_T2V')).toBeNull()
  })

  it('adds only what the designer saved when it opens before the list has loaded', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'
    localStorage.setItem('qapp.selected.tab-project-1', JSON.stringify(['alpha']))
    // The menu starts from an out-of-date cache while its first listing is still on its way.
    localStorage.setItem('qapp.menu.cachedItems.v1', JSON.stringify([alphaItem]))
    const firstListing = createDeferred<{ qApps: typeof defaultQApps }>()
    listQAppCfgsMock.mockReturnValueOnce(firstListing.promise)
    renderMenu()
    expect(screen.getByText('alpha')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'qapp.menu.new_quick_app' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'qapp.menu.open_designer' }))
    expect(await screen.findByText('Designer: list')).toBeTruthy()
    await act(async () => {
      firstListing.resolve({ qApps: defaultQApps })
      await Promise.resolve()
    })

    listQApps('designed-app')
    fireEvent.click(screen.getByRole('button', { name: 'qapp.create.cancel' }))

    expect(await screen.findByText('designed-app')).toBeTruthy()
    expect(JSON.parse(savedProjectSelection() ?? '[]')).toEqual(['alpha', 'designed-app'])
    expect(screen.queryByText('Wan2_2_T2V')).toBeNull()
  })

  it('leaves a project that never picked its quick apps alone when the designer adds one', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'qapp.menu.new_quick_app' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'qapp.menu.open_designer' }))
    expect(await screen.findByText('Designer: list')).toBeTruthy()

    listQApps('designed-app')
    fireEvent.click(screen.getByRole('button', { name: 'qapp.create.cancel' }))

    expect(await screen.findByText('designed-app')).toBeTruthy()
    expect(savedProjectSelection()).toBeNull()
  })

  it('says ComfyUI is needed for a workflow it cannot read without it', async () => {
    renderMenu()
    expect(await screen.findByText('alpha')).toBeTruthy()

    const editorWorkflow = {
      nodes: [{ id: 1, type: 'LoadImage', inputs: [], outputs: [], widgets_values: ['a.png'] }],
      links: []
    }
    pickQuickCreateFile(
      new File([JSON.stringify(editorWorkflow)], 'saved.json', { type: 'application/json' })
    )

    await waitFor(() =>
      expect(notifyErrorMock).toHaveBeenCalledWith('qapp.create.comfy_unavailable')
    )
    expect(screen.queryByRole('dialog', { name: 'qapp.create.title' })).toBeNull()
  })
})

describe('QAppMenu', () => {
  it('renders cached quick apps immediately while a fresh list is loading', async () => {
    const pendingRefresh = createDeferred<{ qApps: typeof defaultQApps }>()
    listQAppCfgsMock.mockReturnValueOnce(pendingRefresh.promise)
    localStorage.setItem('qapp.menu.cachedItems.v1', JSON.stringify(defaultQApps))

    renderMenu()

    expect(screen.getByText('alpha')).toBeTruthy()

    await act(async () => {
      pendingRefresh.resolve({ qApps: defaultQApps })
      await Promise.resolve()
    })

    expect(screen.getByText('alpha')).toBeTruthy()
  })

  it('defaults project quick apps to all selected when the project has no saved selection', async () => {
    mockLayoutState.activeTabId = 'tab-project-1'

    renderMenu()

    expect(await screen.findByText('alpha')).toBeTruthy()
    expect(localStorage.getItem('qapp.selected.tab-project-1')).toBeNull()
  })

  it('lists every quick app whatever its category, with no built-in 3D, video or inspection app', async () => {
    renderMenu()

    expect(await screen.findByText('alpha')).toBeTruthy()
    // Quick apps that read as video still show: the panel has no category tabs any more.
    expect(screen.getByText('Wan2_2_T2V')).toBeTruthy()
    expect(screen.getByText('Wan2_2_I2V')).toBeTruthy()
    expect(screen.getByText('GenericVideoBoundaryFrames')).toBeTruthy()
    for (const removed of ['hunyuan3d', 'tripo3d', 'ai_video_generation', '重复图检查']) {
      expect(screen.queryByText(removed)).toBeNull()
    }
    expect(screen.queryByText(/~builtin/)).toBeNull()
  })

  it('drops removed built-in quick apps a cached or listed menu still names', async () => {
    const removedBuiltins = [
      {
        key: '~builtin/hunyuan3d',
        name: 'hunyuan3d',
        isBuiltin: true,
        isDirectory: true,
        children: []
      },
      {
        key: '~builtin/video-generation',
        name: 'ai_video_generation',
        isBuiltin: true,
        isDirectory: false
      },
      {
        key: '~builtin/inspection/duplicate-check',
        name: 'duplicate-check',
        category: 'inspection',
        isBuiltin: true,
        isDirectory: false
      }
    ]
    const pendingRefresh = createDeferred<{ qApps: unknown[] }>()
    listQAppCfgsMock.mockReturnValueOnce(pendingRefresh.promise)
    localStorage.setItem(
      'qapp.menu.cachedItems.v1',
      JSON.stringify([...removedBuiltins, alphaItem])
    )

    renderMenu()

    expect(screen.getByText('alpha')).toBeTruthy()
    expect(screen.queryByText('hunyuan3d')).toBeNull()
    expect(screen.queryByText('ai_video_generation')).toBeNull()
    expect(screen.queryByText('duplicate-check')).toBeNull()

    await act(async () => {
      pendingRefresh.resolve({ qApps: [...removedBuiltins, ...defaultQApps] })
      await Promise.resolve()
    })

    expect(screen.getByText('Wan2_2_T2V')).toBeTruthy()
    expect(screen.queryByText('ai_video_generation')).toBeNull()
    expect(screen.queryByText('duplicate-check')).toBeNull()
    expect(JSON.parse(localStorage.getItem('qapp.menu.cachedItems.v1') ?? '[]')).toEqual(
      defaultQApps
    )
  })

  it('opens the first quick app when the open one is a removed built-in', async () => {
    render(
      <ThemeProvider theme={theme}>
        <QAppMenu
          currentQAppKey="~builtin/video-generation"
          setCurrentQAppKey={setCurrentQAppKeyMock}
        />
      </ThemeProvider>
    )

    await waitFor(() => expect(setCurrentQAppKeyMock).toHaveBeenCalledWith('alpha'))
  })

  it('shows quick apps saved with an explicit video category', async () => {
    listQAppCfgsMock.mockResolvedValueOnce({ qApps: explicitVideoCategoryQApps })

    renderMenu()

    expect(await screen.findByText('custom-neutral-name')).toBeTruthy()
  })

  it('keeps a deleted quick app removed when an older refresh resolves later', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const staleRefresh = createDeferred<{ qApps: typeof defaultQApps }>()

    listQAppCfgsMock
      .mockResolvedValueOnce({ qApps: defaultQApps })
      .mockReturnValueOnce(staleRefresh.promise)
      .mockResolvedValueOnce({ qApps: defaultQApps.filter((item) => item.key !== alphaItem.key) })

    renderMenu()

    expect(await screen.findByText('alpha')).toBeTruthy()

    fireEvent.contextMenu(screen.getByText('alpha'))
    const deleteMenuItem = await screen.findByText('qapp.menu.delete')

    act(() => {
      window.dispatchEvent(new Event('qapp:refresh-list'))
    })
    await waitFor(() => {
      expect(listQAppCfgsMock).toHaveBeenCalledTimes(2)
    })

    fireEvent.click(deleteMenuItem)

    await waitFor(() => {
      expect(deleteQAppMock).toHaveBeenCalledWith({ key: 'alpha' })
      expect(listQAppCfgsMock).toHaveBeenCalledTimes(3)
      expect(screen.queryByText('alpha')).toBeNull()
    })

    await act(async () => {
      staleRefresh.resolve({ qApps: defaultQApps })
      await Promise.resolve()
    })

    expect(screen.queryByText('alpha')).toBeNull()

    confirmSpy.mockRestore()
  })

  it('allows collapsing the selected inline quick app from its row', async () => {
    renderInlineMenu()

    const alphaButton = (await screen.findAllByRole('button', { name: 'alpha' }))[0]

    setCurrentQAppKeyMock.mockClear()

    fireEvent.click(alphaButton)

    expect(setCurrentQAppKeyMock).toHaveBeenCalledWith('')
  })

  it('keeps the parent directory expanded when interacting with nested inline controls', async () => {
    listQAppCfgsMock.mockResolvedValueOnce({ qApps: nestedQApps })

    renderNestedInlineMenu()

    expect(await screen.findByText('Qwen')).toBeTruthy()
    const expandedControl = await screen.findByRole('button', { name: 'expanded control' })

    fireEvent.click(expandedControl)

    expect(screen.getByText('Qwen')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'expanded control' })).toBeTruthy()
  })

  it('clears the menu drag highlight when a nested drop target handles the drop', async () => {
    renderInlineDropMenu()

    const dropChild = await screen.findByText('drop child')
    const menuRoot = dropChild.closest('[data-dragging-over]')

    expect(menuRoot).toBeTruthy()
    expect(menuRoot).toHaveAttribute('data-dragging-over', 'false')

    fireEvent.dragOver(dropChild, {
      dataTransfer: {
        files: [],
        getData: () => ''
      }
    })

    expect(menuRoot).toHaveAttribute('data-dragging-over', 'true')

    fireEvent.drop(dropChild, {
      dataTransfer: {
        files: [],
        getData: () => ''
      }
    })

    expect(menuRoot).toHaveAttribute('data-dragging-over', 'false')
  })

  it('keeps the normal quick app run button as a run action while running', async () => {
    const { onRunClick } = renderRunnableMenu(true)

    const playIcon = await screen.findByTestId('PlayArrowIcon')
    const runButton = playIcon.closest('button')

    expect(runButton).toBeTruthy()

    fireEvent.click(runButton!)

    expect(onRunClick).toHaveBeenCalledWith('alpha')
  })

  it('shows a progress bar for a running quick app before the first progress event', async () => {
    renderRunnableMenu(true)

    expect(await screen.findByRole('progressbar')).toBeTruthy()
  })

  it('keeps the run button inset from the clipped menu edge', async () => {
    renderRunnableMenu(false)

    const playIcon = await screen.findByTestId('PlayArrowIcon')
    const runButton = playIcon.closest('button')

    expect(runButton).toHaveStyle({ marginRight: '4px' })
  })

  it('rejects an internal 3d drag instead of restoring a removed built-in quick app', async () => {
    const switchEvents: unknown[] = []
    const hy3dEvents: string[] = []
    const handleQAppSwitch = (event: Event) => switchEvents.push((event as CustomEvent).detail)
    const handleHy3dEvent = (event: Event) => hy3dEvents.push(event.type)

    window.addEventListener('qapp:switch', handleQAppSwitch)
    window.addEventListener('hy3d:params-updated', handleHy3dEvent)
    window.addEventListener('hy3d:media-state-updated', handleHy3dEvent)

    try {
      renderMenu()

      const alphaButton = await screen.findByText('alpha')
      const menuRoot = alphaButton.closest('[data-dragging-over]') as HTMLElement | null
      expect(menuRoot).toBeTruthy()
      setCurrentQAppKeyMock.mockClear()

      fireEvent.drop(menuRoot as HTMLElement, {
        dataTransfer: {
          files: [],
          getData: (type: string) =>
            type === QAPP_IMAGE_DRAG_MIME
              ? JSON.stringify({
                  objectUrl: 'blob:model3d-card',
                  itemTypes: ['model3d'],
                  hy3dQuickAppKey: '~builtin/hunyuan3d/texture',
                  hy3dParams: {
                    apiAction: 'SubmitTextureTo3DJob',
                    modelUrl: 'https://example.com/source-model.glb'
                  }
                })
              : ''
        }
      })

      await waitFor(() => expect(notifyErrorMock).toHaveBeenCalledTimes(1))
      expect(setCurrentQAppKeyMock).not.toHaveBeenCalled()
      expect(switchEvents).toEqual([])
      expect(hy3dEvents).toEqual([])
      expect(getQAppCfgMock).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('qapp:switch', handleQAppSwitch)
      window.removeEventListener('hy3d:params-updated', handleHy3dEvent)
      window.removeEventListener('hy3d:media-state-updated', handleHy3dEvent)
    }
  })
})
