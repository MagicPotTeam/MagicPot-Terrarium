import type enLocale from '@shared/locales/en-US/renderer.json'

/**
 * The one list of slash commands the composer may suggest. Parsing and execution stay in the
 * per-command modules and ChatPage; composerCommandCatalog.test.ts fails when the two drift apart.
 */
export type ComposerCommandContext = {
  /** The remote LLM service is in use instead of a locally configured model. */
  remote: boolean
  /** The conversation is a canvas Agent thread. */
  canvasThread: boolean
  /** The working-notes view of this conversation accepts a command right now. */
  scratchpad: boolean
  /** The selected skill has tools that can be called directly. */
  boundTools: boolean
  /** The conversation belongs to a team member rather than the lead. */
  teamMember: boolean
  /** The conversation is answered by KohakuTerrarium; commands it cannot serve are hidden. */
  kohakuTerrarium: boolean
}

type ComposerSuggestionText = keyof (typeof enLocale)['chat']['composer_suggestions']
/** Locale keys of the popup texts, so a missing string is a compile error. */
export type ComposerSuggestionTextKey = `chat.composer_suggestions.${ComposerSuggestionText}`

export type ComposerCommand = {
  /** Without the leading slash. */
  name: string
  /** Other spellings the parser accepts; suggested only when the typed prefix matches them. */
  aliases?: readonly string[]
  /** Present only when the command takes arguments. */
  argumentHintKey?: ComposerSuggestionTextKey
  /**
   * The command does nothing useful without arguments (its hint starts with "<"), so Enter
   * on the bare name completes it with a trailing space instead of sending it.
   */
  argumentsRequired?: true
  descriptionKey: ComposerSuggestionTextKey
  /** Mirrors the context checks ChatPage applies before it runs the command. */
  available: (context: ComposerCommandContext) => boolean
}

const key = <Name extends ComposerSuggestionText>(name: Name) =>
  `chat.composer_suggestions.${name}` as const
const always = () => true
const local = (context: ComposerCommandContext) => !context.remote
const localThread = (context: ComposerCommandContext) => !context.remote && context.canvasThread

/**
 * The one list of commands a KohakuTerrarium conversation does not offer: they start the current
 * Agent or change/replicate the history it cannot serve. Aliases follow their command.
 */
export const KT_BLOCKED_COMPOSER_COMMAND_NAMES: readonly string[] = [
  'goal',
  'spawn',
  'start',
  'btw',
  'tool',
  'compact',
  'branch',
  'regen',
  'edit',
  'fork',
  'repair-images',
  'skill',
  'scratchpad',
  'system_prompt'
]

// A blocked command disappears from the suggestions only when the conversation is answered by
// KohakuTerrarium; with the switch off the list is exactly what it is today.
export const isComposerCommandKtBlocked = (name: string, context: ComposerCommandContext) =>
  context.kohakuTerrarium && KT_BLOCKED_COMPOSER_COMMAND_NAMES.includes(name)

export const COMPOSER_COMMANDS: readonly ComposerCommand[] = [
  { name: 'goal', descriptionKey: key('command_goal'), available: localThread },
  { name: 'status', descriptionKey: key('command_status'), available: always },
  {
    name: 'team',
    aliases: ['graph'],
    descriptionKey: key('command_team'),
    available: localThread
  },
  {
    name: 'spawn',
    argumentHintKey: key('hint_spawn'),
    argumentsRequired: true,
    descriptionKey: key('command_spawn'),
    available: (context) => localThread(context) && !context.teamMember
  },
  {
    name: 'start',
    argumentHintKey: key('hint_member'),
    descriptionKey: key('command_start'),
    available: localThread
  },
  {
    name: 'stop',
    argumentHintKey: key('hint_member'),
    descriptionKey: key('command_stop'),
    available: localThread
  },
  {
    name: 'channels',
    aliases: ['channel'],
    argumentHintKey: key('hint_member'),
    descriptionKey: key('command_channels'),
    available: localThread
  },
  { name: 'jobs', descriptionKey: key('command_jobs'), available: localThread },
  {
    name: 'triggers',
    aliases: ['trigger'],
    descriptionKey: key('command_triggers'),
    available: localThread
  },
  { name: 'compact', descriptionKey: key('command_compact'), available: always },
  {
    name: 'btw',
    argumentHintKey: key('hint_btw'),
    argumentsRequired: true,
    descriptionKey: key('command_btw'),
    available: localThread
  },
  {
    name: 'skill',
    aliases: ['skills'],
    argumentHintKey: key('hint_skill'),
    descriptionKey: key('command_skill'),
    available: localThread
  },
  {
    name: 'scratchpad',
    aliases: ['pad'],
    descriptionKey: key('command_scratchpad'),
    available: (context) => localThread(context) && context.scratchpad
  },
  { name: 'branch', descriptionKey: key('command_branch'), available: local },
  { name: 'regen', descriptionKey: key('command_regen'), available: local },
  {
    name: 'edit',
    argumentHintKey: key('hint_edit'),
    argumentsRequired: true,
    descriptionKey: key('command_edit'),
    available: local
  },
  {
    name: 'repair-images',
    aliases: ['repair_images'],
    descriptionKey: key('command_repair_images'),
    available: local
  },
  { name: 'env', descriptionKey: key('command_env'), available: always },
  { name: 'system_prompt', descriptionKey: key('command_system_prompt'), available: always },
  {
    name: 'module',
    argumentHintKey: key('hint_configure'),
    descriptionKey: key('command_module'),
    available: always
  },
  {
    name: 'tool',
    argumentHintKey: key('hint_tool'),
    argumentsRequired: true,
    descriptionKey: key('command_tool'),
    available: (context) => context.boundTools && !context.teamMember
  },
  {
    name: 'help',
    aliases: ['h', '?'],
    argumentHintKey: key('hint_help'),
    descriptionKey: key('command_help'),
    available: always
  },
  {
    name: 'fork',
    argumentHintKey: key('hint_fork'),
    descriptionKey: key('command_fork'),
    available: local
  },
  {
    name: 'plugin',
    aliases: ['plugins'],
    descriptionKey: key('command_plugin'),
    available: always
  },
  {
    name: 'drives',
    argumentHintKey: key('hint_drives'),
    descriptionKey: key('command_drives'),
    available: localThread
  }
]

export const listComposerCommands = (context: ComposerCommandContext): ComposerCommand[] =>
  COMPOSER_COMMANDS.filter(
    (command) => command.available(context) && !isComposerCommandKtBlocked(command.name, context)
  )
