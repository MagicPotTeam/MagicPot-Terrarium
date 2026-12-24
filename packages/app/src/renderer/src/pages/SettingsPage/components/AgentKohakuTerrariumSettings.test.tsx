import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, type Config } from '@shared/config/config'
import type { DeepPartial } from '@shared/utils/utilTypes'
import AgentKohakuTerrariumSettings from './AgentKohakuTerrariumSettings'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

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
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('defaults off and neither switches on nor probes KohakuTerrarium', () => {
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
