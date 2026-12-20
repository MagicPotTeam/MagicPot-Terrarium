/** "/help" lists the composer commands; "/help <command>" shows one. Read-only, no model call. */
export type AgentHelpCommand = { name?: string }
export type AgentHelpEntry = {
  name: string
  aliases?: readonly string[]
  argumentHint?: string
  description: string
}
export type AgentHelpLabels = { commands: string; aliases: string; none: string }

/** KT aliases /help with h and ?; the composer catalog supports aliases, so the parser takes them. */
export const isAgentHelpCommand = (text: string): boolean =>
  /^\/(?:help|h|\?)(?:\s|$)/i.test(text.trimStart())

/** User-composer grammar only. A command name is normalized without its slash; anything else is invalid. */
export function parseAgentHelpCommand(text: string): AgentHelpCommand | undefined {
  if (!isAgentHelpCommand(text)) return undefined
  const match = /^\/(?:help|h|\?)(?:\s+(\S+))?\s*$/i.exec(text.trim())
  if (!match) throw new Error('Use /help or /help <command>.')
  if (!match[1]) return {}
  const name = match[1].replace(/^\//, '').toLowerCase()
  // "?" is the one symbolic alias the catalog advertises; any other name is a plain command word.
  if (name !== '?' && !/^[a-z0-9_-]{1,32}$/.test(name))
    throw new Error('Use /help or /help <command>.')
  return { name }
}

/** One command line: /name <hint> (aliases: /a, /b) — description. */
export function formatAgentHelpCommand(entry: AgentHelpEntry, aliasesLabel: string): string {
  const usage = `/${entry.name}${entry.argumentHint ? ` ${entry.argumentHint}` : ''}`
  const aliases = entry.aliases?.length
    ? ` (${aliasesLabel}: ${entry.aliases.map((alias) => `/${alias}`).join(', ')})`
    : ''
  return `${usage}${aliases} — ${entry.description}`
}

/** Every command of the catalog, in catalog order. */
export function formatAgentHelp(
  entries: readonly AgentHelpEntry[],
  labels: AgentHelpLabels
): string {
  if (!entries.length) return labels.none
  return [
    labels.commands,
    ...entries.map((entry) => `  ${formatAgentHelpCommand(entry, labels.aliases)}`)
  ].join('\n')
}

/** The command a name or alias points at, or undefined for an unknown name. */
export function findAgentHelpEntry(
  entries: readonly AgentHelpEntry[],
  name: string
): AgentHelpEntry | undefined {
  const wanted = name.toLowerCase()
  return entries.find(
    (entry) =>
      entry.name.toLowerCase() === wanted ||
      (entry.aliases ?? []).some((alias) => alias.toLowerCase() === wanted)
  )
}
