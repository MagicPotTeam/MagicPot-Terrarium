import { MASKED_KEY } from '@shared/comfy/maskedKey'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { describe, it, vi, expect, beforeEach } from 'vitest'
import { ThemeProvider } from '@mui/material'
import QAppDesignPanel from './QAppDesignPanel'
import { QAppContextProvider } from '../components/QAppContext'
import { theme } from '@renderer/theme'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import layoutSlice from '@renderer/store/slices/layoutSlice'
import comfyProcessSlice from '@renderer/store/slices/comfyProcess'
import comfyStatusSlice from '@renderer/store/slices/comfyStatus'
import projectConfigSlice from '@renderer/store/slices/projectConfigSlice'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import type { QAppCategory } from '@shared/qApp/category'

const createMockStore = () =>
  configureStore({
    reducer: {
      [layoutSlice.name]: layoutSlice.reducer,
      [comfyProcessSlice.name]: comfyProcessSlice.reducer,
      [comfyStatusSlice.name]: comfyStatusSlice.reducer,
      [projectConfigSlice.name]: projectConfigSlice.reducer
    }
  })

vi.mock(import('konva'), () => {
  return {}
})

vi.mock(import('react-konva'), () => {
  return {}
})

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useNavigate: vi.fn(),
    useLocation: vi.fn(() => ({
      pathname: '/qappdesign',
      search: '',
      hash: '',
      key: 'test',
      state: null
    }))
  }
})

vi.mock('@renderer/store/hooks/comfyStatus', () => ({
  useComfyStatus: () => ({ state: { objectInfos: {} } }),
  useComfyStatusActions: () => ({}),
  useComfyStatusSelector: <T,>(
    selector: (state: { objectInfos: Record<string, unknown> }) => T
  ): T => selector({ objectInfos: {} })
}))

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    config: {},
    buildEnv: {},
    configUtils: {
      comfySubDir: () => 'blueprints',
      getQAppDir: () => 'C:/fake/user-data/qApps',
      getBuiltinQAppDir: () => 'C:/fake/app-root/qApps'
    }
  })
}))

vi.mock('react-i18next', async () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      (
        ({
          'qapp.design.load_workflow': 'Load Workflow',
          'qapp.design.load_qapp_as_template': 'Load Quick App as Template',
          'qapp.design.set_custom_node_urls': 'Set Custom Node URLs',
          'qapp.design.set_auto_inputs': 'Configure Auto Inputs',
          'qapp.design.open_qapps_folder': 'Open qApps Folder',
          'qapp.design.edit_qapp_title': 'Edit Quick App',
          'qapp.design.edit_qapp_name': 'Quick app name',
          'qapp.design.save.category_label': 'Quick app category',
          'qapp.design.save.category_image': 'Image',
          'qapp.design.save.category_video': 'Video',
          'qapp.design.save.category_model3d': '3D',
          'qapp.design.save.category_inspection': 'Inspection',
          'qapp.design.list.search_placeholder': 'Search quick apps...',
          'qapp.design.list.qapp_folder_hint_label': 'How quick app categories work',
          'qapp.design.list.search_empty': 'No matching quick apps found',
          'qapp.design.list.category_empty': 'Uncategorized',
          'project.delete_title': 'Confirm Delete',
          'qapp.design.delete_desc': 'Delete this quick app?',
          'project.cancel': 'Cancel',
          'project.save': 'Save',
          'project.delete_confirm': 'Delete'
        }) as Record<string, string>
      )[key] ??
      options?.defaultValue ??
      key
  })
}))

const workflowJson = JSON.stringify({ '1': { class_type: 'TestNode', inputs: {} } })

const qAppCfg = {
  inputs: [],
  autoInputs: [],
  customNodeUrls: [],
  outputNodeIds: []
}
const qwenQAppItem = {
  key: 'Qwen_多角度相机',
  name: 'Qwen_多角度相机',
  isBuiltin: false,
  isDirectory: false,
  category: 'image' as QAppCategory,
  manifest: {
    name: 'Qwen_多角度相机',
    version: '1.0.0',
    category: 'image' as QAppCategory
  }
}
const getQAppCfgMock = vi.fn(() => ({
  cfg: qAppCfg,
  workflow: JSON.parse(workflowJson),
  manifest: qwenQAppItem.manifest
}))
const listQAppCfgsMock = vi.fn(() => ({
  qApps: [qwenQAppItem]
}))
const deleteQAppCfgMock = vi.fn(() => ({}))
const saveQAppCfgMock = vi.fn(() => ({}))
const renameQAppCfgMock = vi.fn(() => ({}))
const openPathMock = vi.fn()
const clearQAppKeysMock = vi.fn()
const notifyErrorMock = vi.fn()
const notifyWarningMock = vi.fn()
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifyError: notifyErrorMock,
    notifyWarning: notifyWarningMock,
    notifyInfo: vi.fn(),
    notifySuccess: vi.fn()
  })
}))
const navigateMock = vi.fn()
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcQApp: {
      getQAppCfg: getQAppCfgMock,
      listQAppCfgs: listQAppCfgsMock,
      deleteQAppCfg: deleteQAppCfgMock,
      saveQAppCfg: saveQAppCfgMock,
      renameQAppCfg: renameQAppCfgMock,
      clearQAppKeys: clearQAppKeysMock
    },
    svcShell: {
      openPath: openPathMock
    }
  })
}))

beforeEach(() => {
  navigateMock.mockClear()
  getQAppCfgMock.mockClear()
  listQAppCfgsMock.mockReset()
  deleteQAppCfgMock.mockReset()
  saveQAppCfgMock.mockReset()
  renameQAppCfgMock.mockReset()
  openPathMock.mockReset()
  notifyErrorMock.mockClear()
  notifyWarningMock.mockClear()
  clearQAppKeysMock.mockReset().mockImplementation(async (req) => ({
    cfg: req.cfg,
    workflow: req.workflow,
    removed: 0
  }))
  listQAppCfgsMock.mockResolvedValue({
    qApps: [qwenQAppItem]
  })
  deleteQAppCfgMock.mockResolvedValue({})
  saveQAppCfgMock.mockResolvedValue({})
  renameQAppCfgMock.mockResolvedValue({})
  vi.mocked(useNavigate).mockReturnValue(navigateMock)
  vi.mocked(useLocation).mockReturnValue({
    pathname: '/qappdesign',
    search: '',
    hash: '',
    key: 'test',
    state: null
  } as ReturnType<typeof useLocation>)
})

describe('QAppDesignPanel', () => {
  it('should render', async () => {
    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <QAppDesignPanel />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    expect(await screen.findByText('Load Workflow')).toBeTruthy()
  })

  it('clicking load workflow shows the design panel form', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const btn = await screen.findByText('Load Workflow')

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    expect(fileInput).toBeTruthy()

    const file = new File([workflowJson], 'test.json', { type: 'application/json' })
    if (!file.text) {
      file.text = async () => workflowJson
    }

    act(() => {
      fireEvent.click(btn)
    })

    await act(async () => {
      Object.defineProperty(fileInput, 'files', {
        value: [file],
        configurable: true
      })
      fireEvent.change(fileInput)
    })

    await waitFor(() => {
      expect(screen.getAllByText('Set Custom Node URLs').length).toBeGreaterThan(0)
      expect(screen.getAllByText('Configure Auto Inputs').length).toBeGreaterThan(0)
    })
  })

  it('shows the design footer category selector and saves its value', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const btn = await screen.findByText('Load Workflow')
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File([workflowJson], 'test.json', { type: 'application/json' })
    if (!file.text) {
      file.text = async () => workflowJson
    }

    act(() => {
      fireEvent.click(btn)
    })

    await act(async () => {
      Object.defineProperty(fileInput, 'files', {
        value: [file],
        configurable: true
      })
      fireEvent.change(fileInput)
    })

    const categorySelect = await screen.findByLabelText('Quick app category')
    fireEvent.mouseDown(categorySelect)
    fireEvent.click(await screen.findByRole('option', { name: 'Video' }))

    fireEvent.click(screen.getByRole('button', { name: 'qapp.design.save.button' }))
    const nameInput = await screen.findByLabelText('qapp.design.save.label')
    fireEvent.change(nameInput, {
      target: { value: 'my-video-app' }
    })
    fireEvent.blur(nameInput)
    const saveButtons = screen.getAllByRole('button', { name: 'qapp.design.save.button' })
    fireEvent.click(saveButtons[saveButtons.length - 1])

    await waitFor(() => {
      expect(saveQAppCfgMock).toHaveBeenCalledWith(
        expect.objectContaining({
          key: 'my-video-app',
          manifest: {
            category: 'video'
          }
        })
      )
    })
  })

  const llm = (apiKey: string) => ({
    '1': { class_type: 'LlmNode', inputs: { api_key: apiKey } }
  })
  const showDesigner = async () => {
    const { default: Tested } = await import('./QAppDesignPanel')
    return render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )
  }
  const loadFile = async (workflow: object) => {
    await screen.findByText('Load Workflow')
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    const json = JSON.stringify(workflow)
    // jsdom's File has no text().
    const file = Object.assign(new File([json], 'other.json', { type: 'application/json' }), {
      text: async () => json
    })
    await act(async () => {
      Object.defineProperty(input, 'files', { value: [file], configurable: true })
      fireEvent.change(input)
    })
  }
  const saveAsShown = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'qapp.design.save.button' }))
    const name = await screen.findByLabelText('qapp.design.save.label')
    fireEvent.change(name, { target: { value: 'mine' } })
    // The box hands its text on when it is left.
    fireEvent.blur(name)
    const buttons = screen.getAllByRole('button', { name: 'qapp.design.save.button' })
    fireEvent.click(buttons[buttons.length - 1]!)
    await waitFor(() => expect(saveQAppCfgMock).toHaveBeenCalledTimes(1))
    return (saveQAppCfgMock.mock.calls[0] as unknown as [{ workflow: unknown }])[0].workflow
  }

  it('takes in a loaded file without the keys that are not the user’s own, and says so', async () => {
    clearQAppKeysMock.mockImplementation(async (req) => ({
      cfg: req.cfg,
      workflow: llm(''),
      removed: 1
    }))
    await showDesigner()

    await loadFile(llm('sk-fake-theirs'))

    expect(await saveAsShown()).toEqual(llm(''))
    expect(clearQAppKeysMock).toHaveBeenCalledTimes(1)
    expect(clearQAppKeysMock).toHaveBeenCalledWith(
      expect.objectContaining({ workflow: llm('sk-fake-theirs'), keepConfigured: true })
    )
    expect(notifyWarningMock).toHaveBeenCalledWith('qapp.create.key_left_out')
  })

  it('says nothing about keys when none was taken out', async () => {
    await showDesigner()

    await loadFile(llm(''))

    expect(await screen.findByRole('button', { name: 'qapp.design.save.button' })).toBeTruthy()
    expect(notifyWarningMock).not.toHaveBeenCalled()
  })

  it('does not load a file whose keys cannot be dealt with', async () => {
    clearQAppKeysMock.mockRejectedValue(new Error('no'))
    await showDesigner()

    await loadFile(llm('sk-fake-theirs'))

    await waitFor(() =>
      expect(notifyErrorMock).toHaveBeenCalledWith('qapp.design.err_keys_not_cleared')
    )
    expect(screen.queryByRole('button', { name: 'qapp.design.save.button' })).toBeNull()
  })

  it.each([
    ['from its card', false],
    ['by the name in the address', true]
  ])('keeps the key of a saved quick app opened %s, through to saving', async (_how, byRoute) => {
    getQAppCfgMock.mockReturnValue({
      cfg: qAppCfg,
      workflow: llm('sk-fake-saved'),
      manifest: qwenQAppItem.manifest
    } as never)
    if (byRoute)
      vi.mocked(useLocation).mockReturnValue({
        pathname: '/qappdesign',
        search: '',
        hash: '',
        key: 'test',
        state: { loadQAppKey: qwenQAppItem.key }
      } as never)
    await showDesigner()
    if (!byRoute) fireEvent.click(await screen.findByText('Qwen 多角度相机'))

    expect(await saveAsShown()).toEqual(llm('sk-fake-saved'))
    expect(clearQAppKeysMock).not.toHaveBeenCalled()
    getQAppCfgMock.mockReturnValue({
      cfg: qAppCfg,
      workflow: JSON.parse(workflowJson),
      manifest: qwenQAppItem.manifest
    })
  })

  it('clicking the bundled multi-angle camera entry loads the bundled qApp', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const entry = await screen.findByText('Qwen 多角度相机')
    act(() => {
      fireEvent.click(entry)
    })

    await waitFor(() => {
      expect(getQAppCfgMock).toHaveBeenCalledWith({ key: 'Qwen_多角度相机' })
    })
  })

  it('does not rename or save a quick app whose stored copy had its key removed', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')
    getQAppCfgMock.mockResolvedValueOnce({
      cfg: { icon: '', inputs: [] },
      workflow: { '1': { class_type: 'LlmNode', inputs: { api_key: MASKED_KEY } } }
    } as never)

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const entry = await screen.findByText('Qwen 多角度相机')
    const card = entry.closest('.MuiCard-root') as HTMLElement
    fireEvent.click(within(card).getByRole('button', { name: 'Edit Quick App' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Quick app name' }), {
      target: { value: 'renamed' }
    })
    const asked = getQAppCfgMock.mock.calls.length
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(getQAppCfgMock.mock.calls.length).toBeGreaterThan(asked))
    await act(async () => {})
    expect(renameQAppCfgMock).not.toHaveBeenCalled()
    expect(saveQAppCfgMock).not.toHaveBeenCalled()
  })

  it('clicking the quick app card body opens the quick app editor', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const entry = await screen.findByText('Qwen 多角度相机')
    const card = entry.closest('.MuiCard-root') as HTMLElement
    expect(card).toBeTruthy()

    act(() => {
      fireEvent.click(card)
    })

    await waitFor(() => {
      expect(getQAppCfgMock).toHaveBeenCalledWith({ key: 'Qwen_多角度相机' })
      expect(screen.getAllByText('Set Custom Node URLs').length).toBeGreaterThan(0)
      expect(screen.getAllByText('Configure Auto Inputs').length).toBeGreaterThan(0)
    })
  })

  it('auto-loads the multi-angle qApp when the route state provides a key', async () => {
    getQAppCfgMock.mockClear()
    const { default: Tested } = await import('./QAppDesignPanel')
    vi.mocked(useLocation).mockReturnValue({
      pathname: '/qappdesign',
      search: '',
      hash: '',
      key: 'test',
      state: { loadQAppKey: 'Qwen_多角度相机' }
    } as never)

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <MemoryRouter
              initialEntries={[
                {
                  pathname: '/qappdesign',
                  state: { loadQAppKey: 'Qwen_多角度相机' }
                }
              ]}
            >
              <Tested />
            </MemoryRouter>
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    await waitFor(() => {
      expect(getQAppCfgMock).toHaveBeenCalledWith({ key: 'Qwen_多角度相机' })
    })
  })

  it('keeps the workflow import action before the bundled quick app cards', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    expect(screen.queryByText('Open App Builder')).toBeNull()
    const loadWorkflow = await screen.findByText('Load Workflow')
    const bundledApp = screen.getByText(/Qwen/)

    expect(
      loadWorkflow.compareDocumentPosition(bundledApp) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('shows the list texts from the qapp.design.list keys', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    expect(await screen.findByText('Uncategorized')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'How quick app categories work' })).toBeTruthy()

    const search = screen.getByPlaceholderText('Search quick apps...')
    fireEvent.change(search, { target: { value: 'no-such-quick-app' } })

    expect(await screen.findByText('No matching quick apps found')).toBeTruthy()
  })

  it('opens the unified user qApps folder from the toolbar action', async () => {
    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const openFolderButton = await screen.findByRole('button', { name: 'Open qApps Folder' })
    fireEvent.click(openFolderButton)

    expect(openPathMock).toHaveBeenCalledWith('C:/fake/user-data/qApps')
  })

  it('saves category changes from the quick app edit dialog', async () => {
    listQAppCfgsMock.mockResolvedValueOnce({ qApps: [qwenQAppItem] }).mockResolvedValueOnce({
      qApps: [
        {
          ...qwenQAppItem,
          key: 'video-app',
          name: 'video-app',
          category: 'video' as QAppCategory
        }
      ]
    })

    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const entry = await screen.findByText('Qwen 多角度相机')
    const card = entry.closest('.MuiCard-root') as HTMLElement
    expect(card).toBeTruthy()

    fireEvent.click(within(card).getByRole('button', { name: 'Edit Quick App' }))

    const dialog = await screen.findByRole('dialog', { name: 'Edit Quick App' })
    fireEvent.change(within(dialog).getByLabelText('Quick app name'), {
      target: { value: 'video-app' }
    })

    fireEvent.mouseDown(within(dialog).getByLabelText('Quick app category'))
    fireEvent.click(await screen.findByRole('option', { name: 'Video' }))

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(renameQAppCfgMock).toHaveBeenCalledWith({
        key: 'Qwen_多角度相机',
        name: 'video-app'
      })
    })

    expect(saveQAppCfgMock).toHaveBeenCalledWith({
      key: 'video-app',
      cfg: qAppCfg,
      workflow: JSON.parse(workflowJson),
      manifest: {
        ...qwenQAppItem.manifest,
        name: 'video-app',
        category: 'video'
      }
    })
  })

  it('removes the card from the grid after deleting its qApp file', async () => {
    listQAppCfgsMock
      .mockResolvedValueOnce({ qApps: [qwenQAppItem] })
      .mockResolvedValueOnce({ qApps: [] })

    const { default: Tested } = await import('./QAppDesignPanel')

    render(
      <Provider store={createMockStore()}>
        <ThemeProvider theme={theme}>
          <QAppContextProvider>
            <Tested />
          </QAppContextProvider>
        </ThemeProvider>
      </Provider>
    )

    const entry = await screen.findByText('Qwen 多角度相机')
    const card = entry.closest('.MuiCard-root') as HTMLElement
    expect(card).toBeTruthy()

    fireEvent.click(within(card).getAllByRole('button')[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(deleteQAppCfgMock).toHaveBeenCalledWith({ key: 'Qwen_多角度相机' })
      expect(screen.queryByText('Qwen 多角度相机')).toBeNull()
    })
  })
})
