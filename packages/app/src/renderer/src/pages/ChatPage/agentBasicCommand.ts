export type AgentBasicCommand = 'status' | 'team' | 'jobs' | 'triggers' | 'compact' | 'video_gen'
export const isAgentBasicCommand = (text: string) =>
  /^\/(?:status|team|graph|jobs|triggers?|compact|video_gen)(?:\s|$)/i.test(text.trimStart())
export function parseAgentBasicCommand(text: string): AgentBasicCommand | undefined {
  if (!isAgentBasicCommand(text)) return undefined
  const match = /^\/(status|team|graph|jobs|triggers?|compact|video_gen)$/i.exec(text.trim())
  if (!match) throw new Error('Use /status, /team, /jobs, /triggers or /compact without arguments.')
  const command = match[1].toLowerCase()
  // KohakuTerrarium's /triggers also answers to /trigger; /graph aliases /team.
  if (command === 'trigger') return 'triggers'
  if (command === 'graph') return 'team'
  return command as AgentBasicCommand
}
