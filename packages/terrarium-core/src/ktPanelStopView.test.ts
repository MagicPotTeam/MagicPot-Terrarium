import { describe, expect, it } from 'vitest'
import {
  failedCallRecord,
  interruptFrame,
  interruptRecord,
  stoppedCallFrame,
  stoppedCallRecord
} from './ktPanelStopSamples'
import type { KtPanelStop } from './ktPanelStops'
import {
  KT_TOOL_NOT_ENDED,
  KT_TOOL_STOPPED,
  ktPanelLastEvent,
  ktPanelNewStop,
  ktPanelStopAnswerId,
  ktPanelStopFrame,
  ktPanelStopHistory,
  ktPanelStopSaid,
  ktPanelStoppedCall,
  ktPanelStoppedTool
} from './ktPanelStopView'

const interrupt = (eventId: number, ts: number, turn = 1) => ({
  ...interruptRecord,
  event_id: eventId,
  ts,
  turn_index: turn
})
/** The record of a call that the interruption took along: written a moment before it. */
const tool = (turn = 1, more: Record<string, unknown> = {}) => ({
  ...stoppedCallRecord,
  event_id: 13,
  ts: 1.4,
  turn_index: turn,
  ...more
})
const noted: KtPanelStop = { conversationId: 'general_1', eventId: 14, ts: 1.5, code: 'denied' }
const told = (page: unknown) => (page as { events: Array<Record<string, unknown>> }).events

describe('the history as the page gets it', () => {
  it('tells an interruption of MagicPot as such, and a tool that it took along', () => {
    const page = { events: [tool(), interrupt(14, 1.5)], messages: [] }
    const events = told(ktPanelStopHistory(page, [noted], 'zh-CN'))
    expect(events[0]).toEqual({ ...tool(), error: ktPanelStoppedTool('denied', 'zh-CN') })
    expect(events[1]).toMatchObject({
      type: 'activity:command_error',
      detail: '你拒绝了这次操作，这一轮已结束。',
      event_id: 14
    })
    expect(events[1]).not.toHaveProperty('stopped_by')
  })

  it.each([
    { cancelled: true, interrupted: false, final_state: 'cancelled' },
    { cancelled: true },
    { interrupted: false }
  ])('leaves a call that the user cancelled on its own as it is: %o', (more) => {
    const page = { events: [tool(1, more), interrupt(14, 1.5)] }
    const events = told(ktPanelStopHistory(page, [noted], 'zh-CN'))
    expect(events[0]).toEqual(tool(1, more))
    expect(events[1]).toMatchObject({ type: 'activity:command_error' })
    const call = { ...stoppedCallFrame, ...more }
    expect(ktPanelStoppedCall(call, 'denied', 'zh-CN')).toBe(call)
  })

  it('tells the records of a real run', () => {
    const page = { events: [failedCallRecord, stoppedCallRecord, interruptRecord] }
    const real: KtPanelStop = {
      conversationId: 'general_1',
      eventId: interruptRecord.event_id,
      ts: interruptRecord.ts,
      code: 'maybe-submitted'
    }
    const events = told(ktPanelStopHistory(page, [real], 'zh-CN'))
    expect(events[0]).toBe(failedCallRecord)
    expect(events[1]?.error).toContain('另一项操作失败')
    expect(events[2]?.type).toBe('activity:command_error')
  })

  it('replaces the sentence in whichever field it stands, and in no other words', () => {
    const page = {
      events: [
        tool(1, { output: KT_TOOL_STOPPED, error: '' }),
        tool(1, { output: KT_TOOL_STOPPED }),
        tool(1, { type: 'subagent_result' }),
        tool(1, { error: KT_TOOL_NOT_ENDED }),
        tool(1, { error: '', output: `a file that says: ${KT_TOOL_STOPPED}` }),
        interrupt(14, 1.5)
      ]
    }
    const said = ktPanelStoppedTool('denied', 'zh-CN')
    const events = told(ktPanelStopHistory(page, [noted], 'zh-CN'))
    expect(events[0]).toMatchObject({ output: said, error: '' })
    expect(events[1]).toMatchObject({ output: said, error: said })
    expect(events[2]?.error).toBe(said)
    expect(events[3]?.error).toBe(`${said}它还没有结束，可能还在运行。`)
    expect(events[4]).toEqual(page.events[4])
  })

  it.each([
    ['another record', interrupt(15, 1.5), [noted]],
    ['another time', interrupt(14, 1.6), [noted]],
    ['nothing written down', interrupt(14, 1.5), []]
  ])('leaves a stop of the user as it is: %s', (_what, event, stops) => {
    const page = { events: [tool(), event] }
    expect(ktPanelStopHistory(page, stops, 'en')).toBe(page)
  })

  it.each([
    ['of another turn', tool(2)],
    ['of another branch', tool(1, { branch_id: 2 })],
    ['with words of its own', tool(1, { error: 'the file is missing' })],
    ['stopped after the interruption', tool(1, { event_id: 16, ts: 1.6 })],
    ['stopped long before it', tool(1, { ts: -20 })]
  ])('does not touch a call %s', (_what, call) => {
    const events = told(ktPanelStopHistory({ events: [call, interrupt(14, 1.5)] }, [noted], 'en'))
    expect(events[0]).toBe(call)
  })

  it('numbers each line of a stop: as the live one was, or the same at every reading', () => {
    const page = { events: [interrupt(14, 1.5), interrupt(17, 2.5, 2)] }
    const stops = [noted, { ...noted, eventId: 17, ts: 2.5 }]
    const numbers = (answerOf?: (stop: KtPanelStop) => string | undefined) =>
      told(ktPanelStopHistory(page, stops, 'en', answerOf)).map((event) => event.answer_id)
    expect(numbers()).toEqual(['magicpot-stop-14-1.5', 'magicpot-stop-17-2.5'])
    expect(numbers()).toEqual(numbers())
    expect(numbers((stop) => (stop.eventId === 14 ? 'live' : undefined))).toEqual([
      'live',
      ktPanelStopAnswerId({ eventId: 17, ts: 2.5 })
    ])
  })

  it('leaves alone what is no page of history', () => {
    for (const page of [null, [], { messages: [] }, 'text'])
      expect(ktPanelStopHistory(page, [noted], 'en')).toBe(page)
  })
})

describe('the live frames', () => {
  it('make of an interruption a line that says why, with nothing of who stopped', () => {
    const { stopped_by: _by, ...kept } = interruptFrame
    const frame = ktPanelStopFrame(
      { ...interruptFrame, written_by: 'you' },
      'maybe-submitted',
      'en',
      'magicpot-stop-1'
    )
    expect(frame).toEqual({
      ...kept,
      activity_type: 'command_error',
      detail: expect.stringContaining('may already have been submitted'),
      command: '\u200b',
      answer_id: 'magicpot-stop-1'
    })
  })

  it('tell a stopped call in its error and in its text', () => {
    expect(ktPanelStoppedCall(stoppedCallFrame, 'maybe-submitted', 'zh-CN')).toEqual({
      ...stoppedCallFrame,
      error: ktPanelStoppedTool('maybe-submitted', 'zh-CN'),
      detail: `INTERRUPTED: ${ktPanelStoppedTool('maybe-submitted', 'zh-CN')}`
    })
  })
})

describe('the record of an interruption that was just sent', () => {
  const before = { events: [interrupt(9, 1), { type: 'tool_call', event_id: 12 }] }

  it('is found by what is new, whatever the clocks say', () => {
    expect(ktPanelLastEvent(before)).toBe(12)
    expect(ktPanelLastEvent({ events: [] })).toBe(0)
    expect(ktPanelLastEvent({ messages: [] })).toBeUndefined()
    const after = { events: [...before.events, interrupt(14, 0.5)] }
    expect(ktPanelNewStop(after, 12)).toEqual({ eventId: 14, ts: 0.5 })
  })

  it('is not one that was there before, however late its time is', () => {
    expect(ktPanelNewStop({ events: [interrupt(9, 9e9)] }, 12)).toBeUndefined()
    expect(ktPanelNewStop(before, 12)).toBeUndefined()
  })

  it('is not told apart from a second one', () => {
    const two = { events: [interrupt(14, 1), interrupt(15, 2)] }
    expect(ktPanelNewStop(two, 12)).toBe('several')
  })
})

describe('a stop that no failed call made', () => {
  it('says that a running operation may have been submitted', () => {
    for (const code of ['lost-watch', 'agent-changed', 'project-closed'] as const) {
      expect(ktPanelStopSaid(`${code}-running`, 'zh-CN')).toBe(
        `${ktPanelStopSaid(code, 'zh-CN')}停下时有一项操作还没结束，可能已经提交并扣费，请先查看结果。`
      )
      expect(ktPanelStopSaid(`${code}-running`, 'en')).toContain('may already have been submitted')
      expect(ktPanelStopSaid(code, 'zh-CN')).not.toContain('扣费')
    }
    expect(ktPanelStopSaid('tool-limit', 'zh-CN')).toContain('再发一条消息可以接着做')
    expect(ktPanelStopSaid('project-closed', 'en')).toContain('project was closed')
  })

  it('blames no other operation for the tool that was stopped', () => {
    for (const code of ['denied', 'expired', 'not-submitted', 'maybe-submitted'] as const)
      expect(ktPanelStoppedTool(code, 'zh-CN')).toContain('另一项操作失败')
    for (const code of ['lost-watch-running', 'tool-limit', 'not-started'] as const) {
      expect(ktPanelStoppedTool(code, 'zh-CN')).toBe('MagicPot 停下了这一轮，本项没有完成。')
      expect(ktPanelStoppedTool(code, 'en')).not.toContain('Another')
    }
    const page = {
      events: [tool(1, { event_id: 8, ts: 0.9 }), interrupt(9, 1)]
    }
    const seen = ktPanelStopHistory(
      page,
      [{ conversationId: 'a', eventId: 9, ts: 1, code: 'lost-watch' }],
      'zh-CN'
    ) as { events: Array<{ error?: string }> }
    expect(seen.events[0].error).toBe('MagicPot 停下了这一轮，本项没有完成。')
  })
})
