import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG } from '@shared/config/config'
import SettingsPage from './SettingsPage'

const managementNavigation = vi.hoisted(() => ({
  navigate: vi.fn(),
  dispatch: vi.fn(),
  updateConfig: vi.fn(),
  isReady: true
}))

let currentLanguage = 'zh-CN'
let currentThemeMode: 'light' | 'dark' = 'light'
let translations: Record<string, string> = {
  'menu.settings': '\u8bbe\u7f6e',
  'settings.tabs.general': '\u4e00\u822c\u8bbe\u7f6e',
  'settings.tabs.environment': '\u73af\u5883\u90e8\u7f72',
  'settings.tabs.plugin': '\u63d2\u4ef6 API',
  'settings.tabs.llm': '智能体',
  'settings.tabs.mcp': 'MCP',
  'settings.tabs.updates': '\u66f4\u65b0',
  'settings.tabs.about': '\u5173\u4e8e',
  'settings.tab_descs.general': '\u8bed\u8a00\u3001\u4e3b\u9898\u3001\u4fdd\u5b58\u8def\u5f84',
  'settings.tab_descs.environment': 'ComfyUI \u90e8\u7f72\u4e0e\u6a21\u578b\u76ee\u5f55',
  'settings.tab_descs.plugin': '\u5feb\u5e94\u7528 API \u914d\u7f6e',
  'settings.tab_descs.llm': 'Agent \u7ebf\u7a0b\u6a21\u578b',
  'settings.tab_descs.mcp': 'MCP \u5916\u90e8\u5de5\u5177',
  'settings.tab_descs.updates': '\u68c0\u67e5\u5e94\u7528\u66f4\u65b0',
  'settings.tab_descs.about': '\u7248\u672c\u4fe1\u606f\u4e0e\u5f00\u53d1\u8005',
  'general.close': '\u5173\u95ed'
}

vi.mock('react-i18next', async () => {
  const { scopedLocaleTranslator } = await import('@renderer/testUtils/localeTranslator')
  return {
    useTranslation: () => ({
      i18n: { language: currentLanguage },
      // The management entry reads the locale files; the other keys use the fixture map.
      t: (key: string) =>
        scopedLocaleTranslator(
          currentLanguage,
          ['agent_management.'],
          (raw) => translations[raw] ?? raw
        )(key)
    })
  }
})

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ state: {}, search: '' }),
  useNavigate: () => managementNavigation.navigate
}))

vi.mock('@renderer/store', () => ({ useAppDispatch: () => managementNavigation.dispatch }))

vi.mock('@mui/material/styles', async () => {
  const actual =
    await vi.importActual<typeof import('@mui/material/styles')>('@mui/material/styles')
  return {
    ...actual,
    useTheme: () => ({
      palette: {
        mode: currentThemeMode,
        background: {
          default: currentThemeMode === 'light' ? '#e7eaf5' : '#1a1a1a'
        },
        text: {
          primary: currentThemeMode === 'light' ? '#111111' : '#ffffff',
          secondary: currentThemeMode === 'light' ? '#4d4d4d' : '#b0b0b0'
        }
      }
    })
  }
})

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    config: DEFAULT_CONFIG,
    buildEnv: {},
    isReady: managementNavigation.isReady,
    configUtils: {},
    updateConfig: managementNavigation.updateConfig
  })
}))

vi.mock('./PanelGeneral', () => ({
  // The button stands in for a panel link that opens another tab through onSelectTab.
  default: ({ onSelectTab }: { onSelectTab?: (tab: 'mcp') => void }) => (
    <div data-testid="panel-general">
      <button type="button" onClick={() => onSelectTab?.('mcp')}>
        open-mcp
      </button>
    </div>
  )
}))

vi.mock('./PanelEnvironment', () => ({
  default: () => <div data-testid="panel-environment" />
}))

vi.mock('./PanelLLM', () => ({
  default: () => <div data-testid="panel-llm" />
}))

vi.mock('./PanelPlugin', () => ({
  default: () => <div data-testid="panel-plugin" />
}))

vi.mock('./PanelMcp', () => ({
  default: () => <div data-testid="panel-mcp" />
}))

vi.mock('./PanelUpdates', () => ({
  default: () => <div data-testid="panel-updates" />
}))

vi.mock('./PanelAbout', () => ({
  default: () => <div data-testid="panel-about" />
}))

beforeEach(() => {
  managementNavigation.navigate.mockReset()
  managementNavigation.dispatch.mockReset()
  managementNavigation.updateConfig.mockReset()
  managementNavigation.isReady = true
  currentLanguage = 'zh-CN'
  currentThemeMode = 'light'
  translations = {
    'menu.settings': '\u8bbe\u7f6e',
    'settings.tabs.general': '\u4e00\u822c\u8bbe\u7f6e',
    'settings.tabs.environment': '\u73af\u5883\u90e8\u7f72',
    'settings.tabs.plugin': '\u63d2\u4ef6 API',
    'settings.tabs.llm': '智能体',
    'settings.tabs.mcp': 'MCP',
    'settings.tabs.updates': '\u66f4\u65b0',
    'settings.tabs.about': '\u5173\u4e8e',
    'settings.tab_descs.general': '\u8bed\u8a00\u3001\u4e3b\u9898\u3001\u4fdd\u5b58\u8def\u5f84',
    'settings.tab_descs.environment': 'ComfyUI \u90e8\u7f72\u4e0e\u6a21\u578b\u76ee\u5f55',
    'settings.tab_descs.plugin': '\u5feb\u5e94\u7528 API \u914d\u7f6e',
    'settings.tab_descs.llm': 'Agent \u7ebf\u7a0b\u6a21\u578b',
    'settings.tab_descs.mcp': 'MCP \u5916\u90e8\u5de5\u5177',
    'settings.tab_descs.updates': '\u68c0\u67e5\u5e94\u7528\u66f4\u65b0',
    'settings.tab_descs.about': '\u7248\u672c\u4fe1\u606f\u4e0e\u5f00\u53d1\u8005',
    'general.close': '\u5173\u95ed'
  }
})

describe('SettingsPage', () => {
  it('shows the 智能体 (Agent), Quick App API, and MCP tabs in the Chinese UI', async () => {
    render(<SettingsPage />)

    const agentTab = await screen.findByText('智能体')
    const quickAppTab = screen.getByText('\u63d2\u4ef6 API')

    expect(agentTab).toBeTruthy()
    expect(quickAppTab).toBeTruthy()
    expect(
      quickAppTab.compareDocumentPosition(agentTab) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(screen.getByText('MCP')).toBeTruthy()
    expect(screen.queryByTestId('panel-assistant')).toBeNull()
  })

  it('does not repeat the active tab title in the content area', () => {
    render(<SettingsPage />)

    expect(screen.getAllByText('\u4e00\u822c\u8bbe\u7f6e')).toHaveLength(1)
  })

  it.each(['en', 'zh-CN'])('shows no Agent management entry (%s)', (language) => {
    currentLanguage = language
    render(<SettingsPage />)
    expect(screen.queryByRole('button', { name: 'Agent management' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Agent 管理' })).toBeNull()
    expect(managementNavigation.dispatch).not.toHaveBeenCalled()
    expect(managementNavigation.navigate).not.toHaveBeenCalled()
  })
  it('uses the light theme background and text colors when the UI mode is light', () => {
    const { container } = render(<SettingsPage />)

    const root = container.firstElementChild as HTMLElement
    const styles = window.getComputedStyle(root)

    expect(styles.backgroundColor).toBe('rgb(231, 234, 245)')
    expect(styles.color).toBe('rgb(17, 17, 17)')
  })
})

describe('SettingsPage tab strip keyboard access', () => {
  const expectActiveTab = (tabs: HTMLElement[], activeIndex: number): void => {
    tabs.forEach((tab, index) => {
      expect(tab).toHaveAttribute('aria-selected', String(index === activeIndex))
      expect(tab).toHaveAttribute('tabindex', index === activeIndex ? '0' : '-1')
    })
    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveAttribute('aria-labelledby', tabs[activeIndex].id)
    expect(panel).toHaveAccessibleName(tabs[activeIndex].textContent ?? '')
  }

  it('renders the seven tabs as a labelled tablist with one tab stop on the open tab', () => {
    render(<SettingsPage />)

    const tablist = screen.getByRole('tablist', { name: '设置' })
    const tabs = within(tablist).getAllByRole('tab')
    expect(tabs).toHaveLength(7)
    expect(tabs[0]).toHaveAccessibleName('一般设置')
    expectActiveTab(tabs, 0)
    const panel = screen.getByRole('tabpanel')
    for (const tab of tabs) expect(tab).toHaveAttribute('aria-controls', panel.id)
    expect(within(panel).getByTestId('panel-general')).toBeTruthy()
  })

  it('moves focus with ArrowRight and opens the focused tab only on Enter', () => {
    render(<SettingsPage />)
    const tabs = screen.getAllByRole('tab')

    tabs[0].focus()
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' })
    expect(tabs[1]).toHaveFocus()
    // Manual activation: moving focus alone keeps the open panel.
    expect(screen.getByTestId('panel-general')).toBeTruthy()
    expect(screen.queryByTestId('panel-environment')).toBeNull()

    fireEvent.keyDown(tabs[1], { key: 'Enter' })
    expect(screen.getByTestId('panel-environment')).toBeTruthy()
    expectActiveTab(tabs, 1)
  })

  it('jumps with End and Home, wraps with the arrows, and opens a tab with Space', () => {
    render(<SettingsPage />)
    const tabs = screen.getAllByRole('tab')

    tabs[0].focus()
    fireEvent.keyDown(tabs[0], { key: 'End' })
    expect(tabs[6]).toHaveFocus()
    fireEvent.keyDown(tabs[6], { key: 'Enter' })
    expect(screen.getByTestId('panel-about')).toBeTruthy()
    expectActiveTab(tabs, 6)

    fireEvent.keyDown(tabs[6], { key: 'Home' })
    expect(tabs[0]).toHaveFocus()
    fireEvent.keyDown(tabs[0], { key: 'ArrowLeft' })
    expect(tabs[6]).toHaveFocus()
    fireEvent.keyDown(tabs[6], { key: 'ArrowRight' })
    expect(tabs[0]).toHaveFocus()

    fireEvent.keyDown(tabs[0], { key: ' ' })
    expect(screen.getByTestId('panel-general')).toBeTruthy()
    expectActiveTab(tabs, 0)
  })

  it('moves the tab stop when a panel opens another tab', () => {
    render(<SettingsPage />)
    const tabs = screen.getAllByRole('tab')

    fireEvent.click(screen.getByRole('button', { name: 'open-mcp' }))

    expect(screen.getByTestId('panel-mcp')).toBeTruthy()
    expectActiveTab(tabs, 4)
  })

  it('keeps the tabpanel that the tabs control while the settings load', () => {
    managementNavigation.isReady = false
    render(<SettingsPage />)

    const panel = screen.getByRole('tabpanel')
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute('aria-controls', panel.id)
    expect(within(panel).getByRole('progressbar')).toBeTruthy()
  })
})
