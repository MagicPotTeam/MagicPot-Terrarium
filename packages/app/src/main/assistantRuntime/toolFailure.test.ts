import { describe, expect, it, vi } from 'vitest'
import {
  AssistantToolResultError,
  isEffectUncertain,
  markEffectUncertain,
  settleToolFailure,
  takeSettledToolFailure,
  toAssistantToolIpcError
} from './toolFailure'
import { IpcServiceError } from '@shared/api/apiUtils/unaryIpcResult'

describe('MAIN typed tool receipt projection', () => {
  it('projects only known receipt fields and does not forward Error diagnostics', () => {
    const result = { content: 'failed', metadata: { rollback: { succeeded: false } }, extra: 'not a result field' }
    const failure = new AssistantToolResultError({ message: 'failed', code: 'E_FAILED' }, result)
    Object.assign(failure, { body: 'provider secret', headers: { secret: true }, metadata: { ignored: 'unrelated', toolHistory: [{ runId: 'run', toolCallId: 'call', toolName: 'file', args: {}, status: 'failed', content: 'failed', extra: 'not a history field' }] } })
    const projected = toAssistantToolIpcError(failure)
    expect(projected).toBeInstanceOf(IpcServiceError)
    expect(projected.payload).toEqual({ kind: 'agent-tool-failure/v1', toolResult: { content: 'failed', metadata: result.metadata }, toolHistory: [{ runId: 'run', toolCallId: 'call', toolName: 'file', args: {}, status: 'failed', content: 'failed' }] })
    expect(projected).not.toHaveProperty('body')
    expect(projected).not.toHaveProperty('headers')
    expect(projected).not.toHaveProperty('toolResult')
  })
  it.each(['getter', 'proxy', 'large', 'cycle'] as const)('omits the whole %s receipt without masking failure or invoking hooks', kind => {
    const hook = vi.fn(() => { throw new Error('must not run') }), metadata: Record<string, unknown> = {}
    if (kind === 'getter') Object.defineProperty(metadata, 'rollback', { enumerable: true, get: hook })
    if (kind === 'cycle') metadata.self = metadata
    const failure = new AssistantToolResultError({ message: 'still failed', code: 'E_FAILED' }, { content: kind === 'large' ? 'x'.repeat(65537) : 'failed', metadata: kind === 'proxy' ? new Proxy({}, { ownKeys: hook }) : metadata })
    expect(toAssistantToolIpcError(failure)).toMatchObject({ message: 'still failed', code: 'E_FAILED', payload: { kind: 'agent-tool-failure/v1', receiptOmitted: true } })
    expect(hook).not.toHaveBeenCalled()
    expect(failure.toolResult.content.length).toBe(kind === 'large' ? 65537 : 6)
  })
})

describe('a settled tool failure: MAIN identity, never serialized authority', () => {
  const identity = { routeKey: 'canvas:thread:owned', runId: 'run', toolCallId: 'run:tool:0' }
  const receipt = { content: '{"error":"failed"}', metadata: { report: { failed: 1 } } }
  const failure = (code = 'MAGIC_AGENT_FILES_EDIT_FAILED') =>
    new AssistantToolResultError({ message: 'Exact replacement failed.', code }, receipt)

  it.each([
    ['a tool report', () => failure()],
    ['a plain error', () => new Error('no such file')]
  ] as const)('is answered once, for %s', (_name, make) => {
    const error = make()
    expect(takeSettledToolFailure(error, identity)).toBe(false)
    settleToolFailure(error, identity)
    expect(takeSettledToolFailure(error, identity)).toBe(true)
    expect(takeSettledToolFailure(error, identity)).toBe(false)
    expect(Object.getOwnPropertySymbols(error)).toEqual([])
  })

  it.each(['routeKey', 'runId', 'toolCallId'] as const)('belongs to one call: another %s uses it up', field => {
    const error = failure()
    settleToolFailure(error, identity)
    expect(takeSettledToolFailure(error, { ...identity, [field]: 'other' })).toBe(false)
    expect(takeSettledToolFailure(error, identity)).toBe(false)
  })

  it.each(['TOOL_EXECUTION_OUTCOME_UNKNOWN', 'COMFY_SUBMISSION_OUTCOME_UNKNOWN', 'UNKNOWN_OUTCOME_REQUIRES_REVIEW', 'TOOL_REPLAY_REQUIRES_REVIEW', 'TOOL_EXECUTION_ALREADY_SETTLED', 'QUARANTINED'])('never covers %s', code => {
    const error = failure(code)
    settleToolFailure(error, identity)
    expect(takeSettledToolFailure(error, identity)).toBe(false)
  })

  it('is not carried by a copy or by a value that is no object', () => {
    const error = failure()
    settleToolFailure(error, identity)
    expect(takeSettledToolFailure(Object.assign(failure(), JSON.parse(JSON.stringify(error))), identity)).toBe(false)
    settleToolFailure('text', identity)
    expect(takeSettledToolFailure('text', identity)).toBe(false)
  })
})

describe('an uncertain effect: MAIN identity, never serialized', () => {
  it('is marked on the error itself and not on a copy or a serialized value', () => {
    const error = markEffectUncertain(new Error('MCP call failed or was cancelled'))
    expect(isEffectUncertain(error)).toBe(true)
    expect(isEffectUncertain(new Error('MCP call failed or was cancelled'))).toBe(false)
    expect(isEffectUncertain(JSON.parse(JSON.stringify(error)))).toBe(false)
    expect(isEffectUncertain('text')).toBe(false)
    expect(isEffectUncertain(undefined)).toBe(false)
    expect(Object.getOwnPropertySymbols(error)).toEqual([])
    expect(Object.keys(error)).toEqual([])
    expect(markEffectUncertain(error)).toBe(error)
  })
})
