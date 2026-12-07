import { describe, expect, it } from 'vitest'
import type { OpenAIRequestControl } from './openaiRequestControl'
import { extractOpenAIResponsesOutput, serializeOpenAIResponsesOutput } from './openaiResponses'
import { readOpenAIStream } from './openaiStreaming'
import type { LLMDeltaEvent } from './types'

// No network, no Response body: a control double feeds SSE bytes straight to the parser.
// Runs in both the web (jsdom) and node suites, so it only relies on TextEncoder/TextDecoder.
const encoder = new TextEncoder()
const REASONING_LIMIT_BYTES = 2 * 1024 * 1024
const STREAM_METADATA = { streaming: { upstreamProtocol: 'sse', upstreamIncremental: true } }

const sse = (events: Array<Record<string, unknown> | string>): string =>
  events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('')

const controlFor = (body: string, chunkSize = 7): OpenAIRequestControl => {
  const bytes = encoder.encode(body)
  return {
    check: () => undefined,
    // Small chunks split events and UTF-8 sequences, like a real wire.
    async *chunks() {
      for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
        yield bytes.subarray(offset, offset + chunkSize)
      }
    }
  } as unknown as OpenAIRequestControl
}

const response = { headers: { get: () => null } } as unknown as Response

const run = async (
  mode: 'responses' | 'chat-completions',
  events: Array<Record<string, unknown> | string>,
  chunkSize?: number
) => {
  const deltas: LLMDeltaEvent[] = []
  const result = await readOpenAIStream(
    response,
    controlFor(sse(events), chunkSize),
    mode,
    (event) => deltas.push(event)
  )
  return { result, deltas }
}

const reasoningDeltas = (deltas: LLMDeltaEvent[]) =>
  deltas.filter((event) => typeof event.reasoningDelta === 'string' && event.reasoningDelta)
const visibleText = (deltas: LLMDeltaEvent[]) => deltas.map((event) => event.delta ?? '').join('')
const reasoningText = (deltas: LLMDeltaEvent[]) =>
  deltas.map((event) => event.reasoningDelta ?? '').join('')

const completed = (text: string) => ({
  type: 'response.completed',
  response: {
    status: 'completed',
    output: [{ type: 'message', id: 'msg_1', content: [{ type: 'output_text', text }] }]
  }
})

describe('extractOpenAIResponsesOutput reasoning', () => {
  const reasoningItem = {
    type: 'reasoning',
    id: 'rs_1',
    summary: [{ type: 'summary_text', text: 'Summary of the plan' }],
    content: [{ type: 'reasoning_text', text: 'Detailed step' }],
    encrypted_content: 'OPAQUE_ENCRYPTED_BLOB'
  }

  it('returns the summary and content text of reasoning items as reasoning', () => {
    const output = extractOpenAIResponsesOutput({
      output: [
        reasoningItem,
        { type: 'message', content: [{ type: 'output_text', text: 'Final answer' }] }
      ]
    })
    expect(output.reasoning).toContain('Summary of the plan')
    expect(output.reasoning).toContain('Detailed step')
    expect(output.reasoning!.indexOf('Summary of the plan')).toBeLessThan(
      output.reasoning!.indexOf('Detailed step')
    )
  })

  it('never includes encrypted_content', () => {
    const output = extractOpenAIResponsesOutput({ output: [reasoningItem] })
    expect(JSON.stringify(output)).not.toContain('OPAQUE_ENCRYPTED_BLOB')
    const onlyEncrypted = extractOpenAIResponsesOutput({
      output: [{ type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'OPAQUE_ONLY' }]
    })
    expect(onlyEncrypted.reasoning ?? '').toBe('')
    expect(JSON.stringify(onlyEncrypted)).not.toContain('OPAQUE_ONLY')
  })

  it('keeps reasoning out of the visible text and the serialized reply', () => {
    const payload = {
      output: [
        reasoningItem,
        { type: 'message', content: [{ type: 'output_text', text: 'Final answer' }] }
      ]
    }
    const output = extractOpenAIResponsesOutput(payload)
    expect(output.text).toBe('Final answer')
    expect(serializeOpenAIResponsesOutput(payload)).toBe('Final answer')
  })

  it('concatenates several reasoning items and ignores malformed entries', () => {
    const output = extractOpenAIResponsesOutput({
      output: [
        { type: 'reasoning', summary: [{ text: 'First' }, null, 'bare string', { text: 7 }] },
        { type: 'reasoning', summary: [{ text: 'Second' }], content: [{}] },
        { type: 'message', content: [{ type: 'output_text', text: 'Answer' }] }
      ]
    })
    expect(output.reasoning).toContain('First')
    expect(output.reasoning).toContain('Second')
    expect(output.reasoning).not.toContain('bare string')
    expect(output.reasoning).not.toContain('7')
    expect(output.text).toBe('Answer')
  })

  it('has no reasoning when the response has no reasoning items', () => {
    const output = extractOpenAIResponsesOutput({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Answer' }] }]
    })
    expect(output.reasoning ?? '').toBe('')
    expect(output.text).toBe('Answer')
    expect(extractOpenAIResponsesOutput(null).reasoning ?? '').toBe('')
  })
})

describe('readOpenAIStream reasoning in responses mode', () => {
  it('emits summary and reasoning text deltas as reasoningDelta on empty text-deltas', async () => {
    const { result, deltas } = await run('responses', [
      { type: 'response.created', response: { id: 'resp_1' } },
      { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'Plan ' },
      { type: 'response.reasoning_text.delta', item_id: 'rs_1', delta: 'the answer' },
      { type: 'response.output_text.delta', delta: 'Final ' },
      { type: 'response.output_text.delta', delta: 'answer' },
      completed('Final answer')
    ])

    expect(reasoningDeltas(deltas)).toEqual([
      { type: 'text-delta', delta: '', reasoningDelta: 'Plan ', metadata: STREAM_METADATA },
      { type: 'text-delta', delta: '', reasoningDelta: 'the answer', metadata: STREAM_METADATA }
    ])
    // Reasoning never reaches the visible answer, and answer deltas carry no reasoning.
    expect(visibleText(deltas)).toBe('Final answer')
    for (const event of deltas) {
      expect(event.type).toBe('text-delta')
      if (event.delta) expect(event.reasoningDelta).toBeUndefined()
    }
    expect(result.finishReason).toBe('stop')
    expect(extractOpenAIResponsesOutput(result.payload).text).toBe('Final answer')
  })

  it('keeps the order of reasoning and answer deltas', async () => {
    const { deltas } = await run('responses', [
      { type: 'response.reasoning_summary_text.delta', delta: 'A' },
      { type: 'response.output_text.delta', delta: 'x' },
      { type: 'response.reasoning_summary_text.delta', delta: 'B' },
      completed('x')
    ])
    expect(deltas.map((event) => event.reasoningDelta ?? `text:${event.delta}`)).toEqual([
      'A',
      'text:x',
      'B'
    ])
  })

  it('does not emit the full text again from the .done events', async () => {
    const { deltas } = await run('responses', [
      { type: 'response.reasoning_summary_part.added', part: { type: 'summary_text', text: '' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'Plan step' },
      { type: 'response.reasoning_summary_text.done', text: 'Plan step' },
      {
        type: 'response.reasoning_summary_part.done',
        part: { type: 'summary_text', text: 'Plan step' }
      },
      { type: 'response.reasoning_text.done', text: 'Plan step' },
      completed('Answer')
    ])
    expect(reasoningText(deltas)).toBe('Plan step')
  })

  it('ignores empty and non-string reasoning deltas', async () => {
    const { deltas } = await run('responses', [
      { type: 'response.reasoning_summary_text.delta', delta: '' },
      { type: 'response.reasoning_summary_text.delta', delta: 42 },
      { type: 'response.reasoning_text.delta' },
      { type: 'response.reasoning_text.delta', delta: 'kept' },
      completed('Answer')
    ])
    expect(reasoningDeltas(deltas)).toHaveLength(1)
    expect(deltas.filter((event) => event.reasoningDelta !== undefined)).toHaveLength(1)
    expect(reasoningText(deltas)).toBe('kept')
  })

  it('decodes multi-byte reasoning split across chunks', async () => {
    const thought = '\u601d\u8003 \u2192 \u{1F914}'
    const { deltas } = await run(
      'responses',
      [{ type: 'response.reasoning_summary_text.delta', delta: thought }, completed('ok')],
      3
    )
    expect(reasoningText(deltas)).toBe(thought)
  })

  it('bounds emitted reasoning to 2 MiB', async () => {
    const megabyte = 'r'.repeat(1024 * 1024)
    const deltas: LLMDeltaEvent[] = []
    await readOpenAIStream(
      response,
      controlFor(
        sse([
          { type: 'response.reasoning_text.delta', delta: megabyte },
          { type: 'response.reasoning_text.delta', delta: megabyte },
          { type: 'response.reasoning_text.delta', delta: megabyte },
          { type: 'response.output_text.delta', delta: 'Answer' },
          completed('Answer')
        ]),
        64 * 1024
      ),
      'responses',
      (event) => deltas.push(event)
    ).catch(() => undefined)
    // Whether the overflow is dropped or fails the stream, no more than 2 MiB is ever emitted,
    // and none of it is visible answer text.
    expect(encoder.encode(reasoningText(deltas)).byteLength).toBeLessThanOrEqual(
      REASONING_LIMIT_BYTES
    )
    expect(['', 'Answer']).toContain(visibleText(deltas))
  })
})

describe('readOpenAIStream reasoning in chat-completions mode', () => {
  const choice = (delta: Record<string, unknown>, finish_reason?: string) => ({
    choices: [{ index: 0, delta, ...(finish_reason ? { finish_reason } : {}) }]
  })
  const messageOf = (payload: Record<string, unknown>) =>
    (payload.choices as Array<{ message: Record<string, unknown> }>)[0].message

  it('emits delta.reasoning_content as reasoningDelta and attaches the total to the final message', async () => {
    const { result, deltas } = await run('chat-completions', [
      choice({ role: 'assistant', reasoning_content: 'Think ' }),
      choice({ reasoning_content: 'hard' }),
      choice({ content: 'Answer' }),
      choice({}, 'stop'),
      '[DONE]'
    ])

    expect(reasoningDeltas(deltas)).toEqual([
      { type: 'text-delta', delta: '', reasoningDelta: 'Think ', metadata: STREAM_METADATA },
      { type: 'text-delta', delta: '', reasoningDelta: 'hard', metadata: STREAM_METADATA }
    ])
    expect(visibleText(deltas)).toBe('Answer')
    expect(result.finishReason).toBe('stop')
    const message = messageOf(result.payload)
    expect(message.content).toBe('Answer')
    expect(message.reasoning_content).toBe('Think hard')
  })

  it('falls back to delta.reasoning', async () => {
    const { result, deltas } = await run('chat-completions', [
      choice({ reasoning: 'Alt ' }),
      choice({ reasoning: 'field' }),
      choice({ content: 'Answer' }, 'stop'),
      '[DONE]'
    ])
    expect(reasoningText(deltas)).toBe('Alt field')
    expect(messageOf(result.payload).reasoning_content).toBe('Alt field')
    expect(messageOf(result.payload).content).toBe('Answer')
  })

  it('prefers reasoning_content over reasoning in the same delta', async () => {
    const { result, deltas } = await run('chat-completions', [
      choice({ reasoning_content: 'primary', reasoning: 'secondary' }),
      choice({ content: 'Answer' }, 'stop'),
      '[DONE]'
    ])
    expect(reasoningText(deltas)).toBe('primary')
    expect(messageOf(result.payload).reasoning_content).toBe('primary')
  })

  it('carries reasoning and answer in one delta without mixing them', async () => {
    const { result, deltas } = await run('chat-completions', [
      choice({ reasoning_content: 'R', content: 'A' }),
      choice({}, 'stop'),
      '[DONE]'
    ])
    expect(reasoningText(deltas)).toBe('R')
    expect(visibleText(deltas)).toBe('A')
    expect(messageOf(result.payload).content).toBe('A')
    expect(messageOf(result.payload).reasoning_content).toBe('R')
  })

  it('adds no reasoning_content to the final message when there was none', async () => {
    const { result, deltas } = await run('chat-completions', [
      choice({ content: 'Plain' }),
      choice({ reasoning_content: '' }),
      choice({}, 'stop'),
      '[DONE]'
    ])
    expect(reasoningDeltas(deltas)).toEqual([])
    expect(messageOf(result.payload)).not.toHaveProperty('reasoning_content')
    expect(messageOf(result.payload).content).toBe('Plain')
  })

  it('keeps tool calls next to the reasoning on the final message', async () => {
    const { result } = await run('chat-completions', [
      choice({ reasoning_content: 'Need a tool' }),
      choice({
        tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{}' } }]
      }),
      choice({}, 'tool_calls'),
      '[DONE]'
    ])
    expect(result.finishReason).toBe('tool_call')
    const message = messageOf(result.payload)
    expect(message.reasoning_content).toBe('Need a tool')
    expect(message.tool_calls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }
    ])
  })
})
