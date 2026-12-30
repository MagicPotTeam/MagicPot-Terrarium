import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { DeepPartial } from '@shared/utils/utilTypes'
import AgentKohakuTerrariumSettings from './AgentKohakuTerrariumSettings'

const mocks = vi.hoisted(() => ({ api: vi.fn(), status: vi.fn() }))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/utils/windowUtils', () => ({ api: mocks.api }))

const OLD_LIMITS = 'environment.agent_kt.warning'
const NEW_LIMITS = 'environment.agent_kt.warning_new_panel'
const answered = () => act(() => new Promise((done) => setTimeout(done, 0)))

const Harness = ({
  spy,
  initial
}: {
  spy: (patch: DeepPartial<Config>) => void
  initial: Config
}) => {
  const [config, setConfig] = React.useState<Config>(initial)
  return (
    <AgentKohakuTerrariumSettings
      settingsValue={config}
      saveSettings={(patch) => {
        spy(patch)
        const trace = patch.project_trace_config
        if (trace === undefined) return
        setConfig((old) => Object.assign(structuredClone(old), { project_trace_config: trace }))
      }}
    />
  )
}

const withSwitch = (value: boolean | undefined): Config => {
  const config = structuredClone(DEFAULT_CONFIG)
  return {
    ...config,
    project_trace_config: { ...config.project_trace_config, enable_agent_kohakuterrarium: value }
  }
}

describe('agent KohakuTerrarium settings', () => {
  const fetchSpy = vi.fn()
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchSpy)
    mocks.api.mockReturnValue({ svcKtPanel: { status: mocks.status } })
    mocks.status.mockResolvedValue({ available: false, newPanel: false })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('defaults off and neither switches on nor starts anything', () => {
    const spy = vi.fn()
    render(<Harness spy={spy} initial={structuredClone(DEFAULT_CONFIG)} />)
    expect(screen.getByRole('switch', { name: 'environment.agent_kt.enable' })).not.toBeChecked()
    expect(screen.getByText('environment.agent_kt.warning')).toBeTruthy()
    expect(spy).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each([false, undefined] satisfies ReadonlyArray<boolean | undefined>)(
    'stays off when the stored value is %s',
    (value) => {
      render(<Harness spy={vi.fn()} initial={withSwitch(value)} />)
      expect(screen.getByRole('switch', { name: 'environment.agent_kt.enable' })).not.toBeChecked()
    }
  )

  it('is on only when the stored value is exactly true', () => {
    render(<Harness spy={vi.fn()} initial={withSwitch(true)} />)
    expect(screen.getByRole('switch', { name: 'environment.agent_kt.enable' })).toBeChecked()
  })

  it('saves one switch write that only flips this field, then flips it back', () => {
    const spy = vi.fn()
    render(<Harness spy={spy} initial={structuredClone(DEFAULT_CONFIG)} />)

    fireEvent.click(screen.getByRole('switch', { name: 'environment.agent_kt.enable' }))
    expect(spy).toHaveBeenLastCalledWith({
      project_trace_config: expect.objectContaining({
        ...structuredClone(DEFAULT_CONFIG).project_trace_config,
        enable_agent_kohakuterrarium: true
      })
    })

    fireEvent.click(screen.getByRole('switch', { name: 'environment.agent_kt.enable' }))
    expect(spy).toHaveBeenLastCalledWith({
      project_trace_config: expect.objectContaining({
        ...structuredClone(DEFAULT_CONFIG).project_trace_config,
        enable_agent_kohakuterrarium: false
      })
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each([
    // From what the startup default left, the record equal to the switch; and from an earlier
    // choice of the user, the record opposite to it. Either way the turn is a choice of the user.
    ['the default', true, false],
    ['the default', false, true],
    ['an earlier choice', true, false],
    ['an earlier choice', false, true]
  ] as const)(
    'marks a turn of the switch from %s to %s as the choice of the user, with the record %s beside it',
    (from, enabled, record) => {
      const spy = vi.fn()
      const initial = structuredClone(DEFAULT_CONFIG)
      initial.project_trace_config = {
        ...initial.project_trace_config,
        enable_agent_kohakuterrarium: !enabled,
        agent_kohakuterrarium_default: from === 'the default' ? !enabled : enabled
      }
      render(<Harness spy={spy} initial={initial} />)
      fireEvent.click(screen.getByRole('switch', { name: 'environment.agent_kt.enable' }))
      const trace = spy.mock.calls[0]![0].project_trace_config!
      expect(trace.enable_agent_kohakuterrarium).toBe(enabled)
      // Unequal to the switch on purpose: that is what keeps the startup default off it.
      expect(trace.agent_kohakuterrarium_default).toBe(record)
      expect(trace.enable_agent_kohakuterrarium).not.toBe(trace.agent_kohakuterrarium_default)
    }
  )

  it('tells the limits of the new panel when the app holds it, with the switch off too', async () => {
    mocks.status.mockResolvedValue({ available: false, newPanel: true })
    render(<Harness spy={vi.fn()} initial={withSwitch(false)} />)
    // Until the answer is there, the text of the old panel stands.
    expect(screen.getByText(OLD_LIMITS)).toBeTruthy()
    await answered()
    expect(screen.getByText(NEW_LIMITS)).toBeTruthy()
    expect(screen.queryByText(OLD_LIMITS)).toBeNull()
    expect(mocks.status).toHaveBeenCalledTimes(1)
  })

  it('tells the limits of the old panel when the app holds no new one', async () => {
    mocks.status.mockResolvedValue({ available: true, newPanel: false })
    render(<Harness spy={vi.fn()} initial={withSwitch(true)} />)
    await answered()
    expect(mocks.status).toHaveBeenCalledTimes(1)
    expect(screen.getByText(OLD_LIMITS)).toBeTruthy()
    expect(screen.queryByText(NEW_LIMITS)).toBeNull()
  })

  it.each([
    ['the question fails', () => mocks.status.mockRejectedValue(new Error('no disk'))],
    ['there is no one to ask', () => mocks.api.mockReturnValue({})],
    ['no answer comes', () => mocks.status.mockReturnValue(new Promise(() => undefined))]
  ])('keeps the text of the old panel when %s', async (_name, arrange) => {
    arrange()
    render(<Harness spy={vi.fn()} initial={withSwitch(true)} />)
    await answered()
    expect(screen.getByText(OLD_LIMITS)).toBeTruthy()
    expect(screen.queryByText(NEW_LIMITS)).toBeNull()
  })

  it('preserves the other project_trace_config fields untouched on save', () => {
    const spy = vi.fn()
    const initial = structuredClone(DEFAULT_CONFIG)
    initial.project_trace_config = {
      ...initial.project_trace_config,
      enable_agent_python_notebook: true,
      enable_agent_shell: true,
      agent_shell_kind: 'bash'
    }
    render(<Harness spy={spy} initial={initial} />)
    fireEvent.click(screen.getByRole('switch', { name: 'environment.agent_kt.enable' }))
    expect(spy).toHaveBeenLastCalledWith({
      project_trace_config: expect.objectContaining({
        enable_agent_python_notebook: true,
        enable_agent_shell: true,
        agent_shell_kind: 'bash',
        enable_agent_kohakuterrarium: true
      })
    })
  })
})
