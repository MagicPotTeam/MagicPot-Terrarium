import type { ReactNode } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_CHECKPOINTS_DIR,
  DEFAULT_CLIP_DIR,
  DEFAULT_CONFIG,
  DEFAULT_CONTROLNET_DIR,
  DEFAULT_DIFFUSION_MODELS_DIR,
  DEFAULT_LORA_DIR,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_UNET_DIR,
  DEFAULT_UPSCALE_MODELS_DIR,
  DEFAULT_VAE_DIR,
  DEFAULT_WORKFLOW_DIR
} from '@shared/config/config'
import PanelEnvironment from './PanelEnvironment'

const translations: Record<string, string> = {
  'llm.proxy_mode_title': '魔壶代理模式',
  'llm.proxy_mode_desc': '魔壶代理模式说明',
  'llm.llm_server_cors_origins_label': '浏览器允许来源（逗号分隔）',
  'environment.comfyui_title': 'ComfyUI',
  'environment.comfyui_desc': 'Unified ComfyUI endpoint',
  'environment.comfy_batch_profiles_title': 'ComfyUI Instances',
  'environment.setup_title': 'Environment Setup',
  'environment.python_cmd_label': 'Python Command',
  'environment.comfy_dir_label': 'ComfyUI Directory',
  'environment.comfy_port_label': 'ComfyUI Port',
  'environment.comfy_args_label': 'ComfyUI Arguments',
  'environment.comfy_batch_profiles_desc': 'Separate ComfyUI endpoints',
  'qapp.batch.enabled': 'Enabled',
  'qapp.batch.name': 'Name',
  'qapp.batch.url': 'ComfyUI Endpoint',
  'qapp.batch.concurrency': 'Concurrency',
  'qapp.batch.test': 'Test',
  'qapp.batch.add_instance': 'Add instance',
  'qapp.batch.save_instances': 'Save instances',
  'qapp.batch.delete_instance': 'Delete instance',
  'qapp.batch.saved': 'Saved'
}

const apiMock = {
  svcHyper: {
    listFastSettingTemplates: vi.fn().mockResolvedValue({ templates: [] }),
    getFastSettingValue: vi.fn().mockResolvedValue({ pythonCmd: '', comfyuiDir: '' }),
    getExtraModelPaths: vi.fn().mockResolvedValue({})
  },
  svcDialog: {
    showOpenDialog: vi.fn()
  },
  svcState: {
    getStorageLocations: vi.fn().mockResolvedValue({ locations: [] }),
    getLlmProxyAccessUsage: vi.fn().mockResolvedValue({
      running: false,
      usage: []
    })
  },
  svcShell: {
    openPath: vi.fn()
  },
  svcComfyBatch: {
    listProfiles: vi.fn().mockResolvedValue({
      profiles: [
        {
          id: 'remote-1',
          name: 'Remote GPU',
          baseUrl: 'https://comfy.example.com',
          enabled: true,
          maxConcurrency: 2
        }
      ]
    }),
    replaceProfiles: vi.fn().mockImplementation(async ({ profiles }) => ({ profiles })),
    probeProfile: vi.fn()
  }
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string) => translations[key] ?? key
  })
}))

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => apiMock
}))

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifyError: vi.fn(),
    notifyInfo: vi.fn(),
    notifySuccess: vi.fn(),
    notifyWarning: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    buildEnv: {
      env: { buildMode: 'embedded' },
      pathMap: { file: 'C:/MagicPot' },
      embeddedDefaults: {
        comfyuiDir: 'C:/ComfyUI',
        pythonCmd: 'python',
        comfyuiArgs: ['--port', '8188']
      }
    }
  })
}))

const layoutState = vi.hoisted(() => ({ lastActiveProjectId: null as string | null }))

vi.mock('@renderer/store', () => ({
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      layout: {
        lastActiveProjectId: layoutState.lastActiveProjectId,
        openTabs: []
      }
    })
}))

vi.mock('./components/SettingSection', () => ({
  default: ({
    title,
    action,
    hint,
    children
  }: {
    title?: ReactNode
    action?: ReactNode
    hint?: ReactNode
    children: ReactNode
  }) => (
    <section>
      <header>
        {title ? <h2>{title}</h2> : null}
        {action}
      </header>
      {hint ? <p>{hint}</p> : null}
      {children}
    </section>
  )
}))

vi.mock('./components/EnvironmentInfo', () => ({
  default: () => <div>Environment info</div>
}))

vi.mock('./components/DataStorageInfo', () => ({
  default: () => <div>Data storage</div>
}))

vi.mock('./components/FastSettingErrorModal', () => ({
  FastSettingErrorModal: () => null
}))

vi.mock('@renderer/pages/ProjectCanvasPage/Dialogs/FigmaBindingDialog', () => ({
  default: () => null
}))

vi.mock('@renderer/pages/ProjectCanvasPage/canvasStorage', () => ({
  loadCanvasItems: vi.fn().mockResolvedValue({
    items: [],
    groups: [],
    groupBranches: [],
    figmaBinding: null
  }),
  saveCanvasItems: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@renderer/pages/ProjectCanvasPage/projectCanvasPageShared', () => ({
  getCanvasItemsBounds: vi.fn(() => null)
}))

beforeEach(() => {
  layoutState.lastActiveProjectId = null
  ;(
    window as typeof window & {
      path: {
        isAbsolute: (value: string) => boolean
        normalize: (value: string) => string
        relative: (from: string, to: string) => string
        join: (...parts: string[]) => string
      }
    }
  ).path = {
    isAbsolute: (value: string) => /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('/'),
    normalize: (value: string) => value.replace(/\\/g, '/'),
    relative: (_from: string, to: string) => to,
    join: (...parts: string[]) => parts.join('/').replace(/\/+/g, '/')
  } as typeof window.path
})

/** Everything past ComfyUI and storage sits behind the page-level Advanced disclosure. */
const openAdvancedSettings = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'settings.common.advanced_settings' }))
}

describe('PanelEnvironment', () => {
  it('keeps ComfyUI and storage visible and the rest behind Advanced settings', async () => {
    const { loadCanvasItems } = await import('@renderer/pages/ProjectCanvasPage/canvasStorage')
    const load = vi.mocked(loadCanvasItems)
    load.mockClear()
    layoutState.lastActiveProjectId = 'board-1'

    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} />)

    expect(await screen.findByRole('heading', { name: 'ComfyUI' })).toBeTruthy()
    expect(screen.getByText('Data storage')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: '魔壶代理模式' })).toBeNull()
    expect(screen.queryByText('Environment info')).toBeNull()

    await openAdvancedSettings()

    expect(screen.getByText('Environment info')).toBeTruthy()
    // Figma binding lives on the canvas now: Settings only points there and never reads a canvas.
    expect(screen.getByText('environment.figma_canvas_hint')).toBeTruthy()
    expect(load).not.toHaveBeenCalled()
  })

  it('shows the proxy mode section and bridge sections in Chinese UI', async () => {
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} />)

    expect(await screen.findByText('Data storage')).toBeTruthy()
    await openAdvancedSettings()
    expect(screen.getByRole('heading', { name: '魔壶代理模式' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'DCC 桥接' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Adobe 桥接' })).toBeTruthy()
  })

  it('lets the user opt into scripts without changing the independent terminal flag', async () => {
    const saveSettings = vi.fn()
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={saveSettings} />)
    await openAdvancedSettings()
    const toggle = await screen.findByRole('switch', { name: 'environment.agent_scripts.enable' })
    expect((toggle as HTMLInputElement).checked).toBe(false)
    expect(screen.getByText('environment.agent_scripts.warning')).toBeTruthy()
    fireEvent.click(toggle)
    expect(saveSettings).toHaveBeenLastCalledWith({
      project_trace_config: {
        ...DEFAULT_CONFIG.project_trace_config,
        enable_agent_python_notebook: true
      }
    })
    expect(DEFAULT_CONFIG.project_trace_config.enable_agent_terminal).toBe(false)
  })

  it('keeps HTML execution opt-in independent from Python, terminal and Shell', async () => {
    const saveSettings = vi.fn()
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={saveSettings} />)
    await openAdvancedSettings()
    const toggle = await screen.findByRole('switch', { name: 'environment.agent_html.enable' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByText('environment.agent_html.warning')).toBeTruthy()
    fireEvent.click(toggle)
    expect(saveSettings).toHaveBeenLastCalledWith({
      project_trace_config: { ...DEFAULT_CONFIG.project_trace_config, enable_agent_html_apps: true }
    })
    expect(DEFAULT_CONFIG.project_trace_config.enable_agent_python_notebook).toBe(false)
    expect(DEFAULT_CONFIG.project_trace_config.enable_agent_shell).toBe(false)
  })

  it('edits the general shell configuration independently inside the actual environment panel', async () => {
    const saveSettings = vi.fn()
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={saveSettings} />)
    await openAdvancedSettings()
    const toggle = await screen.findByRole('switch', { name: 'environment.agent_shell.enable' })
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    expect(saveSettings).toHaveBeenLastCalledWith({
      project_trace_config: { ...DEFAULT_CONFIG.project_trace_config, enable_agent_shell: true }
    })
    expect(screen.getByText('environment.agent_shell.warning')).toBeTruthy()
  })

  it('edits the explicit browser CORS allowlist without changing bearer tokens', async () => {
    const saveSettings = vi.fn()
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={saveSettings} />)
    await openAdvancedSettings()

    const origins = await screen.findByLabelText('浏览器允许来源（逗号分隔）')
    fireEvent.change(origins, {
      target: { value: ' http://localhost:3000, http://localhost:3000, https://lan.example ' }
    })
    fireEvent.blur(origins)

    expect(saveSettings).toHaveBeenLastCalledWith({
      local_llm_server_config: {
        cors_allowed_origins: ['http://localhost:3000', 'https://lan.example']
      }
    })
  })

  it('renders unified ComfyUI settings and batch profiles without a mode switch', async () => {
    render(
      <PanelEnvironment
        settingsValue={{ ...DEFAULT_CONFIG, use_remote_comfyui: true }}
        saveSettings={vi.fn()}
      />
    )

    const comfyHeading = await screen.findByRole('heading', { name: 'ComfyUI' })
    // The ComfyUI section's own Advanced holds the port and launch arguments.
    fireEvent.click(screen.getByRole('button', { name: 'settings.common.advanced' }))
    await openAdvancedSettings()
    const comfySection = comfyHeading.closest('section')
    const proxySection = (await screen.findByRole('heading', { name: '魔壶代理模式' })).closest(
      'section'
    )

    expect(comfySection).toBeTruthy()
    expect(proxySection).toBeTruthy()
    if (!comfySection || !proxySection) {
      throw new Error('Expected settings sections to render.')
    }
    expect(
      comfySection.compareDocumentPosition(proxySection) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(screen.getAllByText('ComfyUI Endpoint').length).toBeGreaterThan(0)
    expect(screen.queryByText('Unified ComfyUI endpoint')).toBeNull()
    expect(screen.queryByText('Separate ComfyUI endpoints')).toBeNull()
    const testButton = screen.getByRole('button', { name: 'Test' })
    expect(comfyHeading.parentElement?.contains(testButton)).toBe(true)
    expect(screen.getAllByText('Python Command').length).toBeGreaterThan(0)
    expect(screen.getAllByText('ComfyUI Directory').length).toBeGreaterThan(0)
    expect(screen.getAllByText('ComfyUI Port').length).toBeGreaterThan(0)
    expect(screen.getAllByText('ComfyUI Arguments').length).toBeGreaterThan(0)
    expect(screen.getByText('ComfyUI Instances')).toBeTruthy()
    expect(await screen.findByDisplayValue('https://comfy.example.com')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add instance' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'ComfyUI Mode' })).toBeNull()
  })

  it('resets the paths to their defaults only after the reset is confirmed', async () => {
    const saveSettings = vi.fn()
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={saveSettings} />)

    await screen.findByRole('heading', { name: 'ComfyUI' })
    // The ComfyUI section's own Advanced holds the Reset Paths row.
    fireEvent.click(screen.getByRole('button', { name: 'settings.common.advanced' }))
    fireEvent.click(await screen.findByRole('button', { name: 'settings.common.reset' }))

    const confirm = await screen.findByRole('alertdialog', {
      name: 'environment.reset_paths_hint'
    })
    expect(saveSettings).not.toHaveBeenCalled()

    fireEvent.click(within(confirm).getByRole('button', { name: 'settings.common.reset' }))

    expect(saveSettings).toHaveBeenCalledTimes(1)
    expect(saveSettings).toHaveBeenCalledWith({
      checkpoints_dir: DEFAULT_CHECKPOINTS_DIR,
      clip_dir: DEFAULT_CLIP_DIR,
      vae_dir: DEFAULT_VAE_DIR,
      lora_dir: DEFAULT_LORA_DIR,
      controlnet_dir: DEFAULT_CONTROLNET_DIR,
      diffusion_models_dir: DEFAULT_DIFFUSION_MODELS_DIR,
      unet_dir: DEFAULT_UNET_DIR,
      upscale_models_dir: DEFAULT_UPSCALE_MODELS_DIR,
      output_dir: DEFAULT_OUTPUT_DIR,
      workflow_dir: DEFAULT_WORKFLOW_DIR,
      // The mocked build is embedded, so the Python command and ComfyUI folder clear too.
      local_comfyui_config: { python_cmd: '', comfyui_dir: '' }
    })
  })

  it('shows probe latency beside the ComfyUI startup switch instead of Enabled', async () => {
    apiMock.svcComfyBatch.probeProfile.mockResolvedValueOnce({
      result: {
        ok: true,
        baseUrl: 'https://comfy.example.com',
        latencyMs: 7
      }
    })
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} />)

    await screen.findByDisplayValue('https://comfy.example.com')
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }))

    expect(await screen.findByRole('switch', { name: '7 ms' })).toBeTruthy()
    expect(screen.queryByText('Enabled')).toBeNull()
  })

  it('shows probe errors below the ComfyUI endpoint field', async () => {
    apiMock.svcComfyBatch.probeProfile.mockRejectedValueOnce(new Error('fetch failed'))
    render(<PanelEnvironment settingsValue={DEFAULT_CONFIG} saveSettings={vi.fn()} />)

    const endpoint = await screen.findByDisplayValue('https://comfy.example.com')
    fireEvent.click(await screen.findByRole('button', { name: 'Test' }))

    const error = await screen.findByText('fetch failed')
    expect(endpoint.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('switch', { name: 'fetch failed' })).toBeNull()
    expect(screen.queryByText('Enabled')).toBeNull()
  })
})
