/** "/plugin" is a read-only list of the optional capabilities and their config state. */
export type AgentPluginCommand = { action: 'list' } | { action: 'module_notice' }

export const isAgentPluginCommand = (text: string): boolean =>
  /^\/(?:plugin|plugins)(?:\s|$)/i.test(text.trimStart())

/** No arguments lists; any argument (enable/disable/toggle ...) only points at /module. Nothing changes. */
export function parseAgentPluginCommand(text: string): AgentPluginCommand | undefined {
  if (!isAgentPluginCommand(text)) return undefined
  const rest = text
    .trim()
    .replace(/^\/plugins?/i, '')
    .trim()
  return rest ? { action: 'module_notice' } : { action: 'list' }
}

export type AgentPluginState = {
  shell: boolean
  pythonNotebook: boolean
  mcpConfigured: number
  mcpEnabled: number
  skills: number
}

/** Read the capability switches from config; missing or malformed entries count as off/zero. */
export function readAgentPluginState(config: unknown): AgentPluginState {
  const source =
    config && typeof config === 'object'
      ? (config as { project_trace_config?: unknown; mcp_config?: unknown; llm_config?: unknown })
      : {}
  const trace =
    source.project_trace_config && typeof source.project_trace_config === 'object'
      ? (source.project_trace_config as {
          enable_agent_shell?: unknown
          enable_agent_python_notebook?: unknown
        })
      : {}
  const mcp =
    source.mcp_config && typeof source.mcp_config === 'object'
      ? (source.mcp_config as { client?: { servers?: unknown } })
      : {}
  const servers = Array.isArray(mcp.client?.servers)
    ? (mcp.client!.servers as Array<{ enabled?: unknown }>)
    : []
  const llm =
    source.llm_config && typeof source.llm_config === 'object'
      ? (source.llm_config as { customSkills?: unknown })
      : {}
  return {
    shell: trace.enable_agent_shell === true,
    pythonNotebook: trace.enable_agent_python_notebook === true,
    mcpConfigured: servers.length,
    mcpEnabled: servers.filter((server) => server?.enabled === true).length,
    skills: Array.isArray(llm.customSkills) ? llm.customSkills.length : 0
  }
}

export type AgentPluginLabels = {
  title: string
  shell: string
  python: string
  mcp: string
  skills: string
  on: string
  off: string
  mcpState: (configured: number, enabled: number) => string
  skillsState: (count: number) => string
  moduleHint: string
}

/** The read-only capability list. */
export function formatAgentPluginState(state: AgentPluginState, labels: AgentPluginLabels): string {
  const toggle = (value: boolean) => (value ? labels.on : labels.off)
  return [
    labels.title,
    `  ${labels.shell}: ${toggle(state.shell)}`,
    `  ${labels.python}: ${toggle(state.pythonNotebook)}`,
    `  ${labels.mcp}: ${labels.mcpState(state.mcpConfigured, state.mcpEnabled)}`,
    `  ${labels.skills}: ${labels.skillsState(state.skills)}`,
    labels.moduleHint
  ].join('\n')
}
