import type { LLMToolStatus, ToolHistoryEntry } from '@shared/llm/types'
import { describe, expect, it } from 'vitest'
import type { KtTurnEvent } from './ktClient'
import { KtTurnEvents } from './ktTurnEvents'

type ToolCall = {
  status: LLMToolStatus
  history: ToolHistoryEntry[]
}

type Harness = {
  events: KtTurnEvents
  texts: string[]
  toolCalls: ToolCall[]
  log: string[]
  controller: AbortController
  runId: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function createHarness(options: { runId?: string } = {}): Harness {
  const texts: string[] = []
  const toolCalls: ToolCall[] = []
  const log: string[] = []
  const controller = new AbortController()
  const runId = options.runId ?? 'run-test'
  const events = new KtTurnEvents({
    runId,
    signal: controller.signal,
    onText: (delta) => {
      texts.push(delta)
      log.push(`text:${delta}`)
    },
    onTool: (status, history) => {
      toolCalls.push({ status, history })
      log.push(`tool:${status.toolCallId}:${status.status}`)
    }
  })
  return { events, texts, toolCalls, log, controller, runId }
}

function callAt(harness: Harness, index: number): ToolCall {
  const call = harness.toolCalls[index]
  if (call === undefined) throw new Error(`missing tool call ${index}`)
  return call
}

describe('KtTurnEvents', () => {
  it('maps the real mcp_call sample, including MCP Error as a failed canvas call', () => {
    const harness = createHarness()
    const sample: KtTurnEvent[] = [
      {
        type: 'tool-start',
        jobId: 'mcp_call_097883b6',
        name: 'mcp_call',
        args: { server: 'magicpot', tool: 'canvas.status', args: {} }
      },
      {
        type: 'tool-done',
        jobId: 'mcp_call_097883b6',
        name: 'mcp_call',
        output: '[MCP Error] canvas said no'
      }
    ]
    for (const event of sample) harness.events.handle(event)

    expect(harness.toolCalls).toHaveLength(2)
    const running = callAt(harness, 0)
    expect(running.status.runId).toBe('run-test')
    expect(running.status).toEqual({
      runId: running.status.runId,
      toolCallId: 'mcp_call_097883b6',
      toolName: 'canvas.status',
      status: 'running'
    })
    expect(running.history).toEqual([
      {
        runId: running.status.runId,
        toolCallId: 'mcp_call_097883b6',
        toolName: 'canvas.status',
        args: {},
        status: 'running'
      }
    ])

    const failed = callAt(harness, 1)
    expect(failed.status).toEqual({
      runId: running.status.runId,
      toolCallId: 'mcp_call_097883b6',
      toolName: 'canvas.status',
      status: 'failed'
    })
    expect(failed.history).toEqual([
      {
        runId: running.status.runId,
        toolCallId: 'mcp_call_097883b6',
        toolName: 'canvas.status',
        args: {},
        status: 'failed',
        error: '[MCP Error] canvas said no'
      }
    ])
  })

  it('unwraps valid magicpot mcp_call names/args and keeps malformed ones unchanged', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'valid-export',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.export', args: { format: 'json' } }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'wrong-server',
      name: 'mcp_call',
      args: { server: 'other', tool: 'canvas.status', args: {} }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'empty-tool',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: '', args: {} }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'array-args',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.status', args: ['not', 'object'] }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'missing-args',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.status' }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'not-mcp',
      name: 'read',
      args: { server: 'magicpot', tool: 'canvas.status', args: {} }
    })

    expect(harness.toolCalls).toHaveLength(6)
    expect(callAt(harness, 0).status.toolName).toBe('canvas.export')
    expect(callAt(harness, 0).history[0]?.args).toEqual({ format: 'json' })

    const unchanged: Array<{ index: number; args: Record<string, unknown> }> = [
      { index: 1, args: { server: 'other', tool: 'canvas.status', args: {} } },
      { index: 2, args: { server: 'magicpot', tool: '', args: {} } },
      {
        index: 3,
        args: { server: 'magicpot', tool: 'canvas.status', args: ['not', 'object'] }
      },
      { index: 4, args: { server: 'magicpot', tool: 'canvas.status' } },
      { index: 5, args: { server: 'magicpot', tool: 'canvas.status', args: {} } }
    ]
    for (const item of unchanged) {
      const call = callAt(harness, item.index)
      expect(call.status.toolName).toBe(item.index === 5 ? 'read' : 'mcp_call')
      expect(call.history[item.index]?.toolName).toBe(item.index === 5 ? 'read' : 'mcp_call')
      expect(call.history[item.index]?.args).toEqual(item.args)
    }
  })

  it('only treats a leading [MCP Error] as failure for mcp_call, not for other tools', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'read-job',
      name: 'read',
      args: { path: 'error-log.txt' }
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'read-job',
      name: 'read',
      output: '[MCP Error] this is literal file content'
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'mcp-success',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.status', args: {} }
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'mcp-success',
      name: 'mcp_call',
      output: 'not at the start [MCP Error]'
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'mcp-failure',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.export', args: { format: 'json' } }
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'mcp-failure',
      name: 'mcp_call',
      output: '[MCP Error] export failed'
    })

    const readDone = callAt(harness, 1)
    expect(readDone.status.status).toBe('completed')
    expect(readDone.history[0]).toMatchObject({
      toolName: 'read',
      status: 'completed',
      content: '[MCP Error] this is literal file content'
    })
    expect(readDone.history[0]?.error).toBeUndefined()

    const mcpSuccess = callAt(harness, 3)
    expect(mcpSuccess.status.status).toBe('completed')
    expect(mcpSuccess.history[1]).toMatchObject({
      toolName: 'canvas.status',
      status: 'completed',
      content: 'not at the start [MCP Error]'
    })
    expect(mcpSuccess.history[1]?.error).toBeUndefined()

    const mcpFailure = callAt(harness, 5)
    expect(mcpFailure.status.status).toBe('failed')
    expect(mcpFailure.history[2]).toMatchObject({
      toolName: 'canvas.export',
      status: 'failed',
      error: '[MCP Error] export failed'
    })
    expect(mcpFailure.history[2]?.content).toBeUndefined()
  })

  it('handles tool-error, ignores unknown jobIds, and never changes a settled job again', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-error',
      name: 'read',
      args: { path: 'a.txt' }
    })
    harness.events.handle({
      type: 'tool-error',
      jobId: 'job-error',
      name: 'read',
      error: 'permission denied'
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-error',
      name: 'read',
      output: 'should be ignored'
    })
    harness.events.handle({
      type: 'tool-error',
      jobId: 'job-error',
      name: 'read',
      error: 'second error ignored'
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'missing-job',
      name: 'read',
      output: 'ignored'
    })
    harness.events.handle({
      type: 'tool-error',
      jobId: 'missing-job',
      name: 'read',
      error: 'ignored'
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-ok',
      name: 'canvas.status',
      args: {}
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-ok',
      name: 'canvas.status',
      output: 'ok'
    })
    harness.events.handle({
      type: 'tool-error',
      jobId: 'job-ok',
      name: 'canvas.status',
      error: 'must not replace success'
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-ok',
      name: 'canvas.status',
      args: { duplicate: true }
    })

    expect(harness.toolCalls).toHaveLength(4)
    expect(callAt(harness, 1).status.status).toBe('failed')
    expect(callAt(harness, 1).history[0]).toMatchObject({
      toolCallId: 'job-error',
      status: 'failed',
      error: 'permission denied'
    })
    expect(callAt(harness, 1).history[0]?.content).toBeUndefined()
    expect(callAt(harness, 3).status.status).toBe('completed')
    expect(callAt(harness, 3).history[1]).toMatchObject({
      toolCallId: 'job-ok',
      status: 'completed',
      content: 'ok'
    })
    expect(callAt(harness, 3).history[1]?.error).toBeUndefined()
  })

  it('keeps concurrent jobs paired correctly when they finish in reverse order', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-first',
      name: 'read',
      args: { path: 'first.txt' }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-second',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.status', args: { n: 2 } }
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-second',
      name: 'mcp_call',
      output: 'second done'
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-first',
      name: 'read',
      output: 'first done'
    })

    expect(harness.toolCalls).toHaveLength(4)
    expect(harness.toolCalls.map((call) => [call.status.toolCallId, call.status.status])).toEqual([
      ['job-first', 'running'],
      ['job-second', 'running'],
      ['job-second', 'completed'],
      ['job-first', 'completed']
    ])
    const secondDone = callAt(harness, 2)
    expect(secondDone.history[0]).toMatchObject({
      toolCallId: 'job-first',
      toolName: 'read',
      status: 'running'
    })
    expect(secondDone.history[1]).toMatchObject({
      toolCallId: 'job-second',
      toolName: 'canvas.status',
      args: { n: 2 },
      status: 'completed',
      content: 'second done'
    })
    const firstDone = callAt(harness, 3)
    expect(firstDone.history[0]).toMatchObject({
      toolCallId: 'job-first',
      toolName: 'read',
      status: 'completed',
      content: 'first done'
    })
    expect(firstDone.history[1]).toMatchObject({
      toolCallId: 'job-second',
      toolName: 'canvas.status',
      status: 'completed',
      content: 'second done'
    })
  })

  it('finishes unfinished tools as failed and ignores every event after finish', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-done',
      name: 'canvas.status',
      args: {}
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-done',
      name: 'canvas.status',
      output: 'finished'
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-unfinished-1',
      name: 'read',
      args: { path: 'one.txt' }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-unfinished-2',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.export', args: {} }
    })
    const beforeFinish = harness.toolCalls.length
    harness.events.finish('failed')

    expect(harness.toolCalls).toHaveLength(beforeFinish + 2)
    const firstFinish = callAt(harness, beforeFinish)
    expect(firstFinish.status.toolCallId).toBe('job-unfinished-1')
    expect(firstFinish.status.status).toBe('failed')
    expect(firstFinish.history).toEqual([
      expect.objectContaining({ toolCallId: 'job-done', status: 'completed', content: 'finished' }),
      expect.objectContaining({
        toolCallId: 'job-unfinished-1',
        status: 'failed',
        error: 'Tool did not finish.'
      }),
      expect.objectContaining({
        toolCallId: 'job-unfinished-2',
        toolName: 'canvas.export',
        status: 'failed',
        error: 'Tool did not finish.'
      })
    ])
    const secondFinish = callAt(harness, beforeFinish + 1)
    expect(secondFinish.status.toolCallId).toBe('job-unfinished-2')
    expect(secondFinish.status.status).toBe('failed')
    expect(secondFinish.history).toEqual(firstFinish.history)

    const countAfterFinish = harness.toolCalls.length
    const textsAfterFinish = harness.texts.length
    harness.events.finish('completed')
    harness.events.finish('failed')
    harness.events.handle({ type: 'text', text: 'after finish' })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'late-start',
      name: 'read',
      args: { path: 'late.txt' }
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-unfinished-1',
      name: 'read',
      output: 'late done'
    })
    harness.events.handle({
      type: 'tool-error',
      jobId: 'job-unfinished-2',
      name: 'mcp_call',
      error: 'late error'
    })

    expect(harness.toolCalls).toHaveLength(countAfterFinish)
    expect(harness.texts).toHaveLength(textsAfterFinish)
    expect(harness.toolCalls[beforeFinish]?.history[1]).toMatchObject({ status: 'failed' })
    expect(harness.toolCalls[beforeFinish]?.history[2]).toMatchObject({ status: 'failed' })
  })

  it('finishes unfinished tools as cancelled for finish(cancelled), even without an aborted signal', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-cancel',
      name: 'read',
      args: { path: 'cancel.txt' }
    })
    expect(harness.controller.signal.aborted).toBe(false)
    harness.events.finish('cancelled')

    expect(harness.toolCalls).toHaveLength(2)
    expect(callAt(harness, 1).status).toEqual({
      runId: 'run-test',
      toolCallId: 'job-cancel',
      toolName: 'read',
      status: 'cancelled'
    })
    expect(harness.events.toolHistory()).toEqual([
      {
        runId: 'run-test',
        toolCallId: 'job-cancel',
        toolName: 'read',
        args: { path: 'cancel.txt' },
        status: 'cancelled',
        error: 'Tool did not finish.'
      }
    ])
  })

  it('uses cancelled for finish(failed) when the signal is already aborted', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-aborted-finish',
      name: 'read',
      args: {}
    })
    harness.controller.abort()
    harness.events.finish('failed')

    expect(callAt(harness, 1).status.status).toBe('cancelled')
    expect(harness.events.toolHistory()[0]?.status).toBe('cancelled')
  })

  it('turns tool-error into cancelled after the signal is aborted', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-aborted-error',
      name: 'read',
      args: { path: 'a.txt' }
    })
    harness.controller.abort()
    harness.events.handle({
      type: 'tool-error',
      jobId: 'job-aborted-error',
      name: 'read',
      error: 'stopped'
    })

    expect(callAt(harness, 1).status.status).toBe('cancelled')
    expect(callAt(harness, 1).history[0]).toMatchObject({
      status: 'cancelled',
      error: 'stopped'
    })
    expect(callAt(harness, 1).history[0]?.content).toBeUndefined()
  })

  it('turns [MCP Error] into cancelled after the signal is aborted', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-aborted-mcp',
      name: 'mcp_call',
      args: { server: 'magicpot', tool: 'canvas.status', args: {} }
    })
    harness.controller.abort()
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-aborted-mcp',
      name: 'mcp_call',
      output: '[MCP Error] canvas said no'
    })

    expect(callAt(harness, 1).status).toEqual({
      runId: 'run-test',
      toolCallId: 'job-aborted-mcp',
      toolName: 'canvas.status',
      status: 'cancelled'
    })
    expect(callAt(harness, 1).history[0]).toMatchObject({
      toolName: 'canvas.status',
      status: 'cancelled',
      error: '[MCP Error] canvas said no'
    })
    expect(callAt(harness, 1).history[0]?.content).toBeUndefined()
  })

  it('keeps completed tools completed after abort and finish(cancelled)', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-completed',
      name: 'read',
      args: { path: 'done.txt' }
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-completed',
      name: 'read',
      output: 'done body'
    })
    const callsBeforeAbort = harness.toolCalls.length
    harness.controller.abort()
    harness.events.finish('cancelled')

    expect(harness.toolCalls).toHaveLength(callsBeforeAbort)
    expect(harness.events.toolHistory()).toEqual([
      {
        runId: 'run-test',
        toolCallId: 'job-completed',
        toolName: 'read',
        args: { path: 'done.txt' },
        status: 'completed',
        content: 'done body'
      }
    ])
  })

  it('passes text through unchanged and in order interleaved with tools', () => {
    const harness = createHarness()
    harness.events.handle({ type: 'text', text: '  first\n' })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-text',
      name: 'read',
      args: { path: 'a.txt' }
    })
    harness.events.handle({ type: 'text', text: '' })
    harness.events.handle({ type: 'text', text: ' ' })
    harness.events.handle({ type: 'text', text: '\tsecond  ' })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-text',
      name: 'read',
      output: 'body'
    })

    expect(harness.texts).toEqual(['  first\n', '', ' ', '\tsecond  '])
    expect(harness.log).toEqual([
      'text:  first\n',
      'tool:job-text:running',
      'text:',
      'text: ',
      'text:\tsecond  ',
      'tool:job-text:completed'
    ])
  })

  it('passes a fresh deep copy of history to every onTool call', () => {
    const harness = createHarness()
    const startArgs: Record<string, unknown> = {
      nested: { text: 'original' },
      list: ['keep']
    }
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-copy',
      name: 'read',
      args: startArgs
    })
    const first = callAt(harness, 0)
    startArgs.nested = { text: 'mutated event arg' }
    const originalList = startArgs.list
    if (Array.isArray(originalList)) originalList.push('mutated list item')

    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-copy',
      name: 'read',
      output: 'result'
    })
    const second = callAt(harness, 1)

    expect(first.history).not.toBe(second.history)
    expect(first.history[0]).not.toBe(second.history[0])
    expect(first.history[0]?.args).not.toBe(second.history[0]?.args)
    expect(first.history[0]).toMatchObject({
      status: 'running',
      args: { nested: { text: 'original' }, list: ['keep'] }
    })
    expect(first.history[0]?.content).toBeUndefined()
    expect(second.history[0]).toMatchObject({
      status: 'completed',
      content: 'result',
      args: { nested: { text: 'original' }, list: ['keep'] }
    })

    const secondArgs = second.history[0]?.args
    if (secondArgs !== undefined) {
      const nested = secondArgs.nested
      if (isRecord(nested)) {
        nested.text = 'mutated emitted snapshot'
      }
      const list = secondArgs.list
      if (Array.isArray(list)) list.push('mutated emitted list')
    }
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-after-copy',
      name: 'read',
      args: { path: 'b.txt' }
    })
    const third = callAt(harness, 2)
    expect(third.history[0]).toMatchObject({
      toolCallId: 'job-copy',
      status: 'completed',
      content: 'result',
      args: { nested: { text: 'original' }, list: ['keep'] }
    })
  })

  it('keeps 200,000 Chinese characters in args, content, and error verbatim', () => {
    const harness = createHarness()
    const bigArg = '中'.repeat(200_000)
    const bigContent = '文'.repeat(200_000)
    const bigError = '错'.repeat(200_000)
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-zh-args',
      name: 'read',
      args: { text: bigArg, nested: { text: bigArg } }
    })
    expect(harness.events.toolHistory()[0]?.args).toEqual({
      text: bigArg,
      nested: { text: bigArg }
    })

    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-zh-args',
      name: 'read',
      output: bigContent
    })
    expect(harness.events.toolHistory()[0]?.content).toBe(bigContent)

    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-zh-error',
      name: 'read',
      args: {}
    })
    harness.events.handle({
      type: 'tool-error',
      jobId: 'job-zh-error',
      name: 'read',
      error: bigError
    })
    expect(harness.events.toolHistory()[1]?.error).toBe(bigError)
  })

  it('toolHistory returns fresh complete copies and remains usable after finish', () => {
    const harness = createHarness()
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-history-a',
      name: 'read',
      args: { nested: { text: 'keep' }, list: ['one'] }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-history-b',
      name: 'canvas.status',
      args: {}
    })
    harness.events.finish('failed')

    const first = harness.events.toolHistory()
    const second = harness.events.toolHistory()
    expect(first).toHaveLength(2)
    expect(first[0]).toMatchObject({ toolCallId: 'job-history-a', status: 'failed' })
    expect(first[1]).toMatchObject({ toolCallId: 'job-history-b', status: 'failed' })
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(second[0]).not.toBe(first[0])
    expect(second[0]?.args).not.toBe(first[0]?.args)

    const firstArgs = first[0]?.args
    if (firstArgs !== undefined && isRecord(firstArgs.nested)) {
      firstArgs.nested.text = 'changed copy'
    }
    expect(harness.events.toolHistory()).toEqual(second)
  })

  it('uses one runId per instance, jobId as toolCallId, and matching status/history fields', () => {
    const harness = createHarness({ runId: 'run-custom-42' })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-a',
      name: 'read',
      args: { path: 'a.txt' }
    })
    harness.events.handle({
      type: 'tool-start',
      jobId: 'job-b',
      name: 'canvas.status',
      args: {}
    })
    harness.events.handle({
      type: 'tool-done',
      jobId: 'job-b',
      name: 'canvas.status',
      output: 'done'
    })

    const runId = callAt(harness, 0).status.runId
    expect(runId).toBe('run-custom-42')
    for (const call of harness.toolCalls) {
      expect(call.status.runId).toBe(runId)
      for (const entry of call.history) {
        expect(entry.runId).toBe(runId)
      }
      const statusEntry = call.history.find((entry) => entry.toolCallId === call.status.toolCallId)
      expect(statusEntry?.toolCallId).toBe(call.status.toolCallId)
      expect(statusEntry?.toolName).toBe(call.status.toolName)
      expect(statusEntry?.status).toBe(call.status.status)
    }
    expect(callAt(harness, 0).history[0]).not.toHaveProperty('content')
    expect(callAt(harness, 0).history[0]).not.toHaveProperty('error')
    expect(callAt(harness, 2).history[1]?.content).toBe('done')
    expect(callAt(harness, 2).history[1]).not.toHaveProperty('error')
  })
})
