import { describe, expect, it } from 'vitest'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import {
  formatAgentPluginState,
  isAgentPluginCommand,
  parseAgentPluginCommand,
  readAgentPluginState
} from './agentPluginCommand'

const labels = {
  title: 'Optional capabilities',
  shell: 'Shell',
  python: 'Python',
  mcp: 'MCP',
  skills: 'Skills',
  on: 'on',
  off: 'off',
  mcpState: (configured: number, enabled: number) => `${configured}/${enabled}`,
  skillsState: (count: number) => `${count} skills`,
  moduleHint: 'Changed in /module'
}

describe('/plugin', () => {
  it('recognizes /plugin and its plugins alias, and nothing longer', () => {
    expect(isAgentPluginCommand('/plugin')).toBe(true)
    expect(isAgentPluginCommand('/plugins')).toBe(true)
    expect(isAgentPluginCommand('/PLUGIN enable shell')).toBe(true)
    expect(isAgentPluginCommand('/pluginfoo')).toBe(false)
    expect(isAgentPluginCommand('/plug')).toBe(false)
    expect(isAgentPluginCommand('plugin')).toBe(false)
  })

  it('lists with no argument and only points at /module for any argument', () => {
    expect(parseAgentPluginCommand('/plugin')).toEqual({ action: 'list' })
    expect(parseAgentPluginCommand('/plugins   ')).toEqual({ action: 'list' })
    expect(parseAgentPluginCommand('/plugin enable shell')).toEqual({ action: 'module_notice' })
    expect(parseAgentPluginCommand('/plugin disable python')).toEqual({ action: 'module_notice' })
    expect(parseAgentPluginCommand('/plugin toggle mcp')).toEqual({ action: 'module_notice' })
    expect(parseAgentPluginCommand('/module')).toBeUndefined()
  })

  it('reads the capability state from config, with missing parts off or zero', () => {
    expect(readAgentPluginState(undefined)).toEqual({
      shell: false,
      pythonNotebook: false,
      mcpConfigured: 0,
      mcpEnabled: 0,
      skills: 0
    })
    const state = readAgentPluginState({
      project_trace_config: { enable_agent_shell: true, enable_agent_python_notebook: false },
      mcp_config: {
        client: { servers: [{ enabled: true }, { enabled: false }, { enabled: true }] }
      },
      llm_config: { customSkills: [{ id: 'a' }, { id: 'b' }] }
    })
    expect(state).toEqual({
      shell: true,
      pythonNotebook: false,
      mcpConfigured: 3,
      mcpEnabled: 2,
      skills: 2
    })
  })

  it('formats the read-only state list', () => {
    expect(
      formatAgentPluginState(
        { shell: true, pythonNotebook: false, mcpConfigured: 3, mcpEnabled: 2, skills: 4 },
        labels
      )
    ).toBe(
      [
        'Optional capabilities',
        '  Shell: on',
        '  Python: off',
        '  MCP: 3/2',
        '  Skills: 4 skills',
        'Changed in /module'
      ].join('\n')
    )
  })

  it('has every /plugin word in both locales', () => {
    for (const locale of [en, zh]) {
      expect(locale.chat.agent_plugin.title).toBeTruthy()
      expect(locale.chat.agent_plugin.shell).toBeTruthy()
      expect(locale.chat.agent_plugin.python).toBeTruthy()
      expect(locale.chat.agent_plugin.mcp).toBeTruthy()
      expect(locale.chat.agent_plugin.skills).toBeTruthy()
      expect(locale.chat.agent_plugin.on).toBeTruthy()
      expect(locale.chat.agent_plugin.off).toBeTruthy()
      expect(locale.chat.agent_plugin.mcp_state).toBeTruthy()
      expect(locale.chat.agent_plugin.skills_state).toBeTruthy()
      expect(locale.chat.agent_plugin.module_hint).toBeTruthy()
      expect(locale.chat.agent_plugin.module_only).toBeTruthy()
      expect(locale.chat.composer_suggestions.command_plugin).toBeTruthy()
    }
  })
})
