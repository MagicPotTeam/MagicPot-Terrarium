/**
 * What the page is shown where MagicPot itself interrupted a turn: a line that says how the call
 * failed, where KohakuTerrarium has "stopped by you".
 */

import type { KtPanelStop, KtPanelStopCode } from './ktPanelStops'

type Words = { zh: string; en: string }

/** Those for a call that was still running are made of these and `STILL_RUNNING`. */
const WORDS: Record<Exclude<KtPanelStopCode, `${string}-running`>, Words> = {
  denied: {
    zh: '你拒绝了这次操作，这一轮已结束。',
    en: 'You refused this operation, so the turn has ended.'
  },
  expired: {
    zh: '确认没人点，已超时，这件事没有做，这一轮已结束。',
    en: 'Nobody answered the confirmation in time. It was not done, and the turn has ended.'
  },
  'not-submitted': {
    zh: '这次操作没有完成，原因见上面的工具行。这一轮已结束。',
    en: 'This operation was not carried out; the line of the tool above says why. The turn has ended.'
  },
  'maybe-submitted': {
    zh: '这次操作报错了，原因见上面的工具行。任务可能已经提交并扣费，请先查看结果，再决定要不要重做。这一轮已结束。',
    en: 'This operation failed; the line of the tool above says why. It may already have been submitted and charged: check the result first, then decide whether to run it again. The turn has ended.'
  },
  'not-started': {
    zh: 'MagicPot 没能开始这一轮，已把它停下。原因见上面的提示。',
    en: 'MagicPot could not begin this turn and has stopped it; the notice above says why.'
  },
  'agent-changed': {
    zh: 'MagicPot 的智能体文件被改动了，这一轮已停下。',
    en: "The files of MagicPot's agent were changed, so this turn has been stopped."
  },
  'lost-watch': {
    zh: 'MagicPot 和 KohakuTerrarium 之间的监看连接断了，看不到它在做什么，这一轮已停下。',
    en: 'MagicPot lost sight of what KohakuTerrarium was doing, so it has stopped the turn.'
  },
  'tool-limit': {
    zh: '这一轮调用工具的次数到了上限，已停下。再发一条消息可以接着做。',
    en: 'This turn has reached the limit of tool calls and was stopped. Send another message to go on.'
  },
  'project-closed': {
    zh: '项目已关闭，这一轮已停下。',
    en: 'The project was closed, so this turn has been stopped.'
  }
}
const STILL_RUNNING: Words = {
  zh: '停下时有一项操作还没结束，可能已经提交并扣费，请先查看结果。',
  en: ' An operation had not finished: it may already have been submitted and charged, so check the result first.'
}

/** What KohakuTerrarium writes for a tool that the interruption took along. */
export const KT_TOOL_STOPPED = 'User manually interrupted this job.'
/** The same for one that had not ended when KohakuTerrarium gave up waiting for it. */
export const KT_TOOL_NOT_ENDED = `${KT_TOOL_STOPPED} It has not ended yet and may still run.`
/** How KohakuTerrarium begins the live text of a call that was interrupted. */
const HEADING = 'INTERRUPTED: '
/**
 * KohakuTerrarium waits 5 s for a tool to end, and then writes the interruption. What was stopped
 * longer before, or after it, was stopped by something else.
 */
const TOGETHER_S = 10
/** What KohakuTerrarium calls the result of a call in its history. */
const CALL_RESULTS: readonly unknown[] = ['tool_result', 'subagent_result']

const chinese = (language: unknown): boolean =>
  typeof language !== 'string' || /^zh/i.test(language)

export const ktPanelStopSaid = (code: KtPanelStopCode, language: unknown): string => {
  const running = code.endsWith('-running')
  const base = (running ? code.slice(0, -'-running'.length) : code) as keyof typeof WORDS
  const of = chinese(language) ? 'zh' : 'en'
  return WORDS[base][of] + (running ? STILL_RUNNING[of] : '')
}

/** The codes of a call that failed. Every other stop has no other operation to blame. */
const FAILED_CALL: readonly KtPanelStopCode[] = [
  'denied',
  'expired',
  'not-submitted',
  'maybe-submitted'
]

export const ktPanelStoppedTool = (code: KtPanelStopCode, language: unknown): string => {
  if (FAILED_CALL.includes(code))
    return chinese(language)
      ? '另一项操作失败，这一轮已结束，本项被一起停下。'
      : 'Another operation failed and ended the turn; this one was stopped with it.'
  return chinese(language)
    ? 'MagicPot 停下了这一轮，本项没有完成。'
    : 'MagicPot stopped this turn, and this one was not finished.'
}

/**
 * A call that KohakuTerrarium says the user stopped, told as stopped with the turn of MagicPot:
 * the live frame or the record of the history, in whichever of its fields the sentence stands.
 */
export function ktPanelStoppedCall(
  call: Record<string, unknown>,
  code: KtPanelStopCode,
  language: unknown
): Record<string, unknown> {
  // What the user cancelled on its own was not stopped with the turn.
  if (call.interrupted !== true || call.cancelled === true) return call
  const told = ktPanelStoppedTool(code, language)
  const still = chinese(language)
    ? '它还没有结束，可能还在运行。'
    : ' It has not ended yet and may still run.'
  const said = (value: unknown): string | undefined =>
    value === KT_TOOL_STOPPED ? told : value === KT_TOOL_NOT_ENDED ? told + still : undefined
  const changed: Record<string, unknown> = {}
  for (const key of ['output', 'error', 'detail']) {
    const value = call[key]
    const heading = typeof value === 'string' && value.startsWith(HEADING) ? HEADING : ''
    const replaced = said(heading ? (value as string).slice(heading.length) : value)
    if (replaced !== undefined) changed[key] = heading + replaced
  }
  return Object.keys(changed).length > 0 ? { ...call, ...changed } : call
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const eventsOf = (page: unknown): Record<string, unknown>[] | undefined =>
  isRecord(page) && Array.isArray(page.events) ? page.events.filter(isRecord) : undefined

/** The number of the last record of a page of history; undefined where the page says nothing. */
export function ktPanelLastEvent(page: unknown): number | undefined {
  return eventsOf(page)?.reduce(
    (last, event) => (typeof event.event_id === 'number' ? Math.max(last, event.event_id) : last),
    0
  )
}

/**
 * The interruption that is new after the record with the number `after`. `'several'` where there
 * is more than one: which of them is MagicPot's is then not known.
 */
export function ktPanelNewStop(
  page: unknown,
  after: number
): { eventId: number; ts: number } | 'several' | undefined {
  const found = (eventsOf(page) ?? []).filter(
    (event) =>
      event.type === 'activity:interrupt' &&
      typeof event.event_id === 'number' &&
      event.event_id > after
  )
  if (found.length > 1) return 'several'
  const [one] = found
  if (one?.stopped_by !== 'user' || typeof one.ts !== 'number') return undefined
  return { eventId: one.event_id as number, ts: one.ts }
}

/**
 * The live frame of an interruption that MagicPot has made, as the page is to get it. The page
 * takes such a line for the answer to a command:
 * - `answer_id` is what lets it see that the line in the history is this one, not a second;
 * - `command` it looks for among the messages, to take that message away. Without one, a message
 *   that has files and no text would go. No message is a zero-width space, and it shows nothing.
 */
export const ktPanelStopFrame = (
  frame: Record<string, unknown>,
  code: KtPanelStopCode,
  language: unknown,
  answerId: string
): Record<string, unknown> => {
  const { stopped_by: _by, written_by: _writer, ...kept } = frame
  return {
    ...kept,
    activity_type: 'command_error',
    detail: ktPanelStopSaid(code, language),
    command: '\u200b',
    answer_id: answerId
  }
}

/** For a line of the history whose live one is not remembered: the same at every reading. */
export const ktPanelStopAnswerId = (stop: { eventId: number; ts: number }): string =>
  `magicpot-stop-${stop.eventId}-${stop.ts}`

/**
 * A page of history with the interruptions of MagicPot told as such. One is replaced only where
 * both its `event_id` and its `ts` are the ones written down; all else is as KohakuTerrarium has it.
 */
export function ktPanelStopHistory(
  page: unknown,
  stops: readonly KtPanelStop[],
  language: unknown,
  answerOf?: (stop: KtPanelStop) => string | undefined
): unknown {
  if (stops.length === 0 || !isRecord(page) || !Array.isArray(page.events)) return page
  const events: unknown[] = page.events
  const ours = (event: unknown): KtPanelStop | undefined =>
    isRecord(event) && event.type === 'activity:interrupt'
      ? stops.find((stop) => stop.eventId === event.event_id && stop.ts === event.ts)
      : undefined
  const turnOf = (event: Record<string, unknown>): string =>
    `${event.turn_index}:${event.branch_id}`
  // The turns that MagicPot ended: a call of one of them that says the user stopped it did not.
  const ended: Array<{ turn: string; stop: KtPanelStop }> = []
  for (const event of events) {
    const stop = ours(event)
    if (stop && isRecord(event)) ended.push({ turn: turnOf(event), stop })
  }
  if (ended.length === 0) return page
  return {
    ...page,
    events: events.map((event) => {
      if (!isRecord(event)) return event
      const stop = ours(event)
      if (stop) {
        const { stopped_by: _by, written_by: _writer, ...kept } = event
        return {
          ...kept,
          type: 'activity:command_error',
          detail: ktPanelStopSaid(stop.code, language),
          answer_id: answerOf?.(stop) ?? ktPanelStopAnswerId(stop)
        }
      }
      const { event_id: at, ts } = event
      if (!CALL_RESULTS.includes(event.type) || typeof at !== 'number' || typeof ts !== 'number')
        return event
      const turn = turnOf(event)
      const end = ended.find(
        (one) => one.turn === turn && at < one.stop.eventId && one.stop.ts - ts <= TOGETHER_S
      )
      return end ? ktPanelStoppedCall(event, end.stop.code, language) : event
    })
  }
}
