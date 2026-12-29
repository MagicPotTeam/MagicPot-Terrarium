/**
 * Agents that act without asking. An agent's configuration can switch KohakuTerrarium's approval
 * gate off, or narrow what it asks about, and the user would not see it. Such an agent gets no
 * model until the user has been told and has said to use it all the same.
 */

/**
 * Why the user has to be told: it does not ask, asks only in part, that cannot be found out, or it
 * runs on the account of a program, which decides for itself.
 */
export type KtPanelUnaskedWhy = 'does-not' | 'partly' | 'unknown' | 'program'

/** The programs as they are called. */
export const KT_PANEL_PROGRAM_NAMES: Record<string, string> = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  agy: 'Antigravity'
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []

/**
 * What KohakuTerrarium answers, judged.
 *
 * `asking` is its answer about one agent: whether it asks, and whose choice that is. A choice the
 * user made, for this agent or for all in the settings, needs no question; neither can be made by
 * a configuration or by the manifest of a package. `gate` are the options of the agent's gate and
 * `usual` those of the settings: a gate that lets more through than the settings do is told of.
 */
export function ktPanelUnasked(
  asking: unknown,
  gate: unknown,
  usual: unknown
): KtPanelUnaskedWhy | null {
  if (!isRecord(asking)) return 'unknown'
  const { asks, whose, settings } = asking
  if (asks === null) return 'does-not'
  if (asks === false) {
    if (whose === 'here') return null
    return whose === 'settings' && settings === false ? null : 'does-not'
  }
  if (asks !== true) return 'unknown'
  if (!isRecord(gate)) return 'unknown'
  const usually = isRecord(usual) ? usual : {}
  const { lets, only, dropped, skips } = ktPanelUnaskedReach(gate, usual)
  return lets.length > 0 || only !== undefined || dropped.length > 0 || skips ? 'partly' : null
}

/** What the gate of an agent lets through and that of the settings does not. */
export type KtPanelUnaskedReach = {
  /** Tools it is never asked about. */
  lets: string[]
  /** It asks about these only, where the settings ask about any. */
  only?: string[]
  /** Tools that the settings name to be asked about, and it does not. */
  dropped: string[]
  /** It does not ask about calls that change nothing, and the settings do. */
  skips: boolean
}

/** With tools named, only those are asked about; `*` among them stands for every tool. */
const gatedOf = (options: Record<string, unknown>): string[] => {
  const gated = names(options.gated_tools)
  return gated.includes('*') ? [] : gated
}

export function ktPanelUnaskedReach(gate: unknown, usual: unknown): KtPanelUnaskedReach {
  const own = isRecord(gate) ? gate : {}
  const usually = isRecord(usual) ? usual : {}
  const gated = gatedOf(own)
  const usualGated = gatedOf(usually)
  const usualAllowed = names(usually.allowlist)
  return {
    lets: names(own.allowlist).filter((name) => !usualAllowed.includes(name)),
    ...(gated.length > 0 && usualGated.length === 0 ? { only: gated } : {}),
    dropped: gated.length > 0 ? usualGated.filter((name) => !gated.includes(name)) : [],
    skips: own.skip_unchanging === true && usually.skip_unchanging !== true
  }
}

/**
 * The tools that the gate of an agent lets through and that of the settings does not. Undefined
 * where they cannot all be named: with tools named to ask about, any other is let through.
 */
export function ktPanelUnaskedTools(gate: unknown, usual: unknown): string[] | undefined {
  if (!isRecord(gate)) return undefined
  const { lets, only, dropped, skips } = ktPanelUnaskedReach(gate, usual)
  // Which calls change nothing is up to each tool, so they cannot be named.
  if (only !== undefined || skips) return undefined
  const all = [...new Set([...lets, ...dropped])]
  return all.length > 0 ? all : undefined
}

/** A list of names as a sentence has room for it. */
export function ktPanelToolList(tools: readonly string[], language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  const shown = tools.slice(0, 5).map((name) => name.slice(0, 40))
  const list = shown.join(zh ? '、' : ', ')
  if (tools.length <= shown.length) return list
  return zh ? `${list} 等 ${tools.length} 个` : `${list} and ${tools.length - shown.length} more`
}

export type KtPanelUnaskedAgent = {
  /** Consent is kept under this: the conversation and the agent, for this run only. */
  key: string
  name: string
  /** The package or the folder of the configuration, without a path of the computer. */
  from: string
  why: KtPanelUnaskedWhy | null
  /** With `program`, the name of the program. */
  program?: string
  /** With `partly`, what it does without asking, where that can be said. */
  tools?: string[]
  /** With `partly`, all of what it does without asking: what a yes is given to. */
  reach?: KtPanelUnaskedReach
}

export type KtPanelUnaskedGate = {
  /**
   * Whether the agent may be given work. `userActs` is true where the user is at the page: only
   * then is the user asked. An agent that wakes by itself is refused without a window.
   */
  pass(
    id: string,
    userActs: boolean,
    /** A no closes the conversation, and the question says so. */
    closes?: boolean
  ): Promise<{ ok: true } | ({ ok: false } & KtPanelUnaskedAgent)>
  /**
   * As `pass`, for an agent that is not open yet and so is not looked at: the user is asked, and a
   * no leaves its conversation unopened.
   */
  ask(agent: KtPanelUnaskedAgent): Promise<{ ok: true } | ({ ok: false } & KtPanelUnaskedAgent)>
  /** Whether the user has said yes to what is kept under this key. */
  agreed(key: string): boolean
  /** An agent goes on under another key: what the user said yes to is kept there too. */
  moved(from: string, to: string): void
}

/**
 * Whether the yes that was given to `before` holds for `now`: it does while the agent lets no more
 * through than the user was told of.
 */
function ktPanelUnaskedCovers(before: KtPanelUnaskedAgent, now: KtPanelUnaskedAgent): boolean {
  // Nothing is more than never asking.
  if (before.why === 'does-not') return true
  if (before.why !== now.why) return false
  if (now.why !== 'partly') return true
  const was = before.reach
  const is = now.reach
  if (was === undefined || is === undefined) return false
  const passed = (tool: string): boolean =>
    was.lets.includes(tool) ||
    was.dropped.includes(tool) ||
    (was.only !== undefined && !was.only.includes(tool))
  if (![...is.lets, ...is.dropped].every(passed)) return false
  // Asking about some tools only lets every other through, also those that come later.
  if (is.only !== undefined) {
    if (was.only === undefined) return false
    if (!was.only.every((tool) => is.only!.includes(tool) || was.lets.includes(tool))) return false
  }
  return was.skips || !is.skips
}

export function createKtPanelUnaskedGate(deps: {
  look(id: string): Promise<KtPanelUnaskedAgent>
  /** False unless the user clearly says to use the agent. */
  confirm(agent: KtPanelUnaskedAgent, closes?: true): Promise<boolean>
}): KtPanelUnaskedGate {
  /** What the user said yes to, as it was then. An agent that asks is not kept: it may change. */
  const yes = new Map<string, KtPanelUnaskedAgent>()
  const asked = new Map<string, Promise<boolean>>()
  const through = async (
    agent: KtPanelUnaskedAgent,
    userActs: boolean,
    closes?: boolean
  ): ReturnType<KtPanelUnaskedGate['pass']> => {
    if (agent.why === null) return { ok: true }
    for (;;) {
      const before = yes.get(agent.key)
      if (before !== undefined && ktPanelUnaskedCovers(before, agent)) return { ok: true }
      if (!userActs) return { ok: false, ...agent }
      // One window for one agent, whatever waits for the answer. One that waited for the window
      // of less than it lets through is asked about again.
      // A window that says a no closes the conversation does not answer for one that does not.
      const window = closes ? `${agent.key}\nclose` : agent.key
      let answer = asked.get(window)
      if (answer === undefined) {
        answer = (closes ? deps.confirm(agent, true) : deps.confirm(agent))
          .catch(() => false)
          .then((said) => {
            if (said) yes.set(agent.key, agent)
            asked.delete(window)
            return said
          })
        asked.set(window, answer)
      }
      if (!(await answer)) return { ok: false, ...agent }
    }
  }
  // Looked at every time: a configuration, another agent or the settings can switch a gate off.
  const pass: KtPanelUnaskedGate['pass'] = async (id, userActs, closes) =>
    through(await deps.look(id), userActs, closes)
  const moved: KtPanelUnaskedGate['moved'] = (from, to) => {
    for (const prefix of ['', 'untold:']) {
      const before = yes.get(prefix + from)
      if (before !== undefined) yes.set(prefix + to, { ...before, key: prefix + to })
    }
  }
  return { pass, ask: (agent) => through(agent, true, true), moved, agreed: (key) => yes.has(key) }
}

/** The folder of the configuration that KohakuTerrarium itself gives a Gem. */
const GEM_TEMPLATE =
  /[/\\]kohakuterrarium[/\\]studio[/\\]gems[/\\]creature(?:[/\\]config\.\w+)?[/\\]?$/i

export function ktPanelGemTemplateSaid(language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh ? 'KohakuTerrarium 自带的 Gem' : "KohakuTerrarium's own Gem template"
}

/** Where an agent's configuration is from, as a user can read it. */
export function ktPanelAgentFrom(configRef: unknown, language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  const ref = typeof configRef === 'string' ? configRef : ''
  if (GEM_TEMPLATE.test(ref)) return ktPanelGemTemplateSaid(language)
  const inPackage = /^@([^/\\]+)/.exec(ref)?.[1]
  if (inPackage !== undefined) return zh ? `扩展包 ${inPackage}` : `the package ${inPackage}`
  const folder = ref
    .split(/[/\\]/)
    .filter((part) => part !== '' && !/^config\.(ya?ml|json|toml)$/i.test(part))
    .pop()
  if (folder) return zh ? `配置文件夹 ${folder}` : `the configuration folder ${folder}`
  return zh ? '一份来历不明的配置' : 'a configuration of unknown origin'
}

/**
 * What the page is told where an agent is given no model or no message. With `removed` it was new
 * and is taken away, so there is nobody left to write to.
 */
export function ktPanelUnaskedSaid(
  agent: KtPanelUnaskedAgent,
  language: unknown,
  removed = false
): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  if (removed) {
    const reason =
      agent.why === 'unknown'
        ? zh
          ? '没法确认它动手前会不会问你'
          : 'whether it asks before it acts could not be found out'
        : agent.why === 'program'
          ? zh
            ? `它用 ${agent.program} 账号跑，动手前问不问由 ${agent.program} 自己决定，MagicPot 管不到`
            : `it runs on your ${agent.program} account, and whether it asks before it acts is up to ${agent.program}, not MagicPot`
          : agent.why === 'partly'
            ? zh
              ? `它有些操作动手前不会问你（${agent.from}）`
              : `it does some things without asking you (${agent.from})`
            : zh
              ? `它写文件、运行命令前不会问你（${agent.from}）`
              : `it writes files and runs commands without asking you (${agent.from})`
    return zh
      ? `没有用智能体 ${agent.name}：${reason}。想用的话再添加一次，会重新问你。`
      : `The agent ${agent.name} was not used: ${reason}. To use it, add it again: you are asked again.`
  }
  if (agent.why === 'unknown')
    return zh
      ? `智能体 ${agent.name} 没有运行：没法确认它动手前会不会问你。发一条消息可以重新决定。`
      : `The agent ${agent.name} was not run: whether it asks before it acts could not be found out. Send a message to decide again.`
  if (agent.why === 'program')
    return zh
      ? `智能体 ${agent.name} 已停住，没有运行：它用 ${agent.program} 账号跑，动手前问不问由 ${agent.program} 自己决定，MagicPot 管不到。发一条消息可以重新决定。`
      : `The agent ${agent.name} is stopped and was not run: it runs on your ${agent.program} account, and whether it asks before it acts is up to ${agent.program}, not MagicPot. Send a message to decide again.`
  if (agent.why === 'partly')
    return zh
      ? `智能体 ${agent.name} 没有运行：它有些操作动手前不会问你（${agent.from}）。发一条消息可以重新决定。`
      : `The agent ${agent.name} was not run: it does some things without asking you (${agent.from}). Send a message to decide again.`
  return zh
    ? `智能体 ${agent.name} 没有运行：它写文件、运行命令前不会问你（${agent.from}）。发一条消息可以重新决定。`
    : `The agent ${agent.name} was not run: it writes files and runs commands without asking you (${agent.from}). Send a message to decide again.`
}

/** Said where KohakuTerrarium did not stop an agent that may not run. */
export function ktPanelUnstoppedSaid(name: string, language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh
    ? `没能停住智能体 ${name}，它可能还在干活。你还没有同意用它，请关掉这个对话。`
    : `The agent ${name} could not be stopped and may still be working. You have not said to use it: close this conversation.`
}

/** Said of a newcomer that may not run, where KohakuTerrarium did not remove it. */
export function ktPanelNotRemovedSaid(name: string, language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh
    ? `没有使用智能体 ${name}，但没能删掉它，已经把它停住了。可以在面板里手动删掉它。`
    : `The agent ${name} was not used, but it could not be removed. It is stopped: you can remove it by hand in this panel.`
}

/** Said of an agent that a stop took scheduled tasks from: only loading it anew brings them back. */
export function ktPanelTasksLaterSaid(language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh
    ? '它的定时任务要关掉这个对话再打开才会恢复，在那之前先别加新的。'
    : 'Its scheduled tasks come back only after you close this conversation and open it again. Do not add new ones before that.'
}

/** Said where MagicPot cannot read which agents are without their scheduled tasks. */
export function ktPanelTasksUnreadSaid(language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh
    ? '记着定时任务的文件读不了。为了不弄丢原有的定时任务，这次没有改。'
    : 'The file that keeps track of scheduled tasks cannot be read. Nothing was changed, so that no scheduled task is lost.'
}

/** Said where a saved conversation that was not to be opened could not be closed. */
export function ktPanelNotClosedSaid(language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh
    ? '这个对话没能关上。你没有同意用的智能体，请不要在里面发消息，并手动关掉这个对话。'
    : 'The conversation could not be closed. Do not write to the agents you have not said to use, and close this conversation yourself.'
}

/** Said of a saved conversation that was closed again, since a stop would take scheduled tasks. */
export function ktPanelNotOpenedSaid(name: string, program: string, language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  if (program === '')
    return zh
      ? `没有打开这个对话：没法确认智能体 ${name} 动手前会不会问你，你选了不用它。对话和定时任务都还在，再打开时会重新问你。`
      : `The conversation was not opened: whether the agent ${name} asks before it acts could not be found out, and you chose not to use it. The conversation and its scheduled tasks are kept, and you are asked again when you open it.`
  return zh
    ? `没有打开这个对话：智能体 ${name} 会用你的 ${program} 账号自己干活，你选了不用它。对话和定时任务都还在，再打开时会重新问你。`
    : `The conversation was not opened: the agent ${name} works on its own with your ${program} account, and you chose not to use it. The conversation and its scheduled tasks are kept, and you are asked again when you open it.`
}

/** Said where it could not be found out before opening who is in a saved conversation. */
export function ktPanelNotLookedIntoSaid(language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh
    ? '没有打开这个对话：没能查清里面有没有用你自己账号的智能体，它们一打开就可能自己干活。对话没有改动，可以再试一次。'
    : 'The conversation was not opened: MagicPot could not find out whether it has agents on your own accounts, which may work by themselves once it is open. Nothing was changed: you can try again.'
}

/** Said of an agent that another one made on the account of a program, and that was stopped. */
export function ktPanelSwitchedSaid(name: string, program: string, language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  return zh
    ? `智能体 ${name} 已停住：它原本要用你的 ${program} 账号跑，你还没有同意过。它的模型已换成 MagicPot 的，发一条消息可以决定要不要用它。`
    : `The agent ${name} is stopped: it was to run on your ${program} account, which you have not agreed to. It now has a model of MagicPot: send a message to decide whether to use it.`
}
