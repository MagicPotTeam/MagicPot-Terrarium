import type { ChatMessage } from '@shared/llm/types'
import { COMPOSER_COMMANDS, KT_BLOCKED_COMPOSER_COMMAND_NAMES } from './composerCommandCatalog'
import { collectKtUserKeys } from './ktSend'

/**
 * A KohakuTerrarium conversation: the switch is on, and the conversation is either still empty or
 * every user message in it was sent through KohakuTerrarium into this conversation. A message from
 * another conversation, a branch or a copy counts as foreign (`collectKtUserKeys` yields null).
 */
export function isKtConversation(
  on: boolean,
  sessionId: string,
  messages: readonly ChatMessage[]
): boolean {
  if (!on) return false
  return collectKtUserKeys(sessionId, messages).every((key) => key !== null)
}

// The blocked names resolved through the composer catalog, so aliases follow their command and a
// newly added command that is not classified fails the tests rather than silently running.
const ktBlockedSpellings: readonly string[] = COMPOSER_COMMANDS.flatMap((command) =>
  KT_BLOCKED_COMPOSER_COMMAND_NAMES.includes(command.name)
    ? [command.name, ...(command.aliases ?? [])]
    : []
)

/**
 * Whether the input is one of the commands a KohakuTerrarium conversation does not accept. As for the
 * commands themselves, a space or the end of the input must follow the name.
 */
export function isKtBlockedCommand(input: string): boolean {
  const name = /^\/(\S+)/.exec(input.trimStart())?.[1]
  return name !== undefined && ktBlockedSpellings.includes(name.toLowerCase())
}
