import { isProxy } from 'node:util/types'
import { IpcServiceError } from '@shared/api/apiUtils/unaryIpcResult'
import { omittedAgentToolFailure, readAgentToolFailurePayload } from '@shared/api/agentThreadToolFailure'
import type { AgentToolFailurePayload } from '@shared/api/agentThreadToolFailure'
import type { AssistantToolCallResult } from './toolRegistry'

/** Main-only reported failure data, not evidence that an effect was rolled back or completed. */
export class AssistantToolResultError extends Error {
  readonly code?: string

  constructor(error: { message: string; code?: string }, readonly toolResult: AssistantToolCallResult) {
    super(error.message)
    this.name = 'AssistantToolResultError'
    if (error.code !== undefined) this.code = error.code
  }
}

// MAIN identity-only provenance, deliberately absent from errors/results/IPC/JSON.
// Reported data alone is never proof of successful journal/observer publication.
type ToolFailureIdentity = Readonly<{ routeKey: string; runId: string; toolCallId: string }>
const settledFailures = new WeakMap<object, ToolFailureIdentity>()
/** The effect of these failures is not known: a person reviews them, the model never goes on from them. */
const UNKNOWN_OUTCOME = /OUTCOME_UNKNOWN|UNKNOWN_OUTCOME|UNKNOWN_RESULT|REQUIRES_REVIEW|ALREADY_SETTLED|QUARANTINED/

/** Adapter calls only after the known failure's journal AND observer fulfilled. */
export function settleToolFailure(error: unknown, identity: ToolFailureIdentity): void {
  if (!error || typeof error !== 'object') return
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string' && UNKNOWN_OUTCOME.test(code)) return
  settledFailures.set(error, { ...identity })
}

/** Whether this exact call is known to have failed. Answered once; not retry, resume or rollback authority. */
export function takeSettledToolFailure(error: unknown, identity: ToolFailureIdentity): boolean {
  if (!error || typeof error !== 'object') return false
  const settled = settledFailures.get(error)
  settledFailures.delete(error)
  return Boolean(settled && settled.routeKey === identity.routeKey && settled.runId === identity.runId && settled.toolCallId === identity.toolCallId)
}

// MAIN identity-only marker: these failures carry no unknown-outcome code but their effect may
// have happened. Never serialised; it only tells the tool loop not to hand the call back blindly.
const uncertainEffects = new WeakSet<object>()

/** The effect of this failure is not known: it may have happened, or may still be happening. */
export function markEffectUncertain<T extends object>(error: T): T {
  if (error && typeof error === 'object') uncertainEffects.add(error)
  return error
}

export function isEffectUncertain(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && uncertainEffects.has(error))
}

/** Project only the existing receipt/history fields at the final unary IPC exit.
 * Journal data is untouched. Unsafe/large data is explicitly omitted as a whole.
 */
export function toAssistantToolIpcError(error: AssistantToolResultError): IpcServiceError {
  let payload: AgentToolFailurePayload = omittedAgentToolFailure()
  try {
    const own = (value: unknown, key: string): unknown => {
      if (!value || typeof value !== 'object' || isProxy(value)) throw new Error('Unsafe receipt')
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor && !('value' in descriptor)) throw new Error('Unsafe receipt')
      return descriptor?.value
    }
    const select = (value: unknown, fields: string[]): Record<string, unknown> => Object.fromEntries(fields.flatMap(key => {
      const item = own(value, key)
      return item === undefined ? [] : [[key, item]]
    }))
    const metadata = own(error, 'metadata')
    const history = metadata === undefined ? [] : own(metadata, 'toolHistory') ?? []
    if (!Array.isArray(history) || isProxy(history) || history.length > 256) throw new Error('Unsafe receipt')
    // Read array descriptors, never caller-defined iterators/getters or toJSON.
    const projectedHistory = Array.from({ length: history.length }, (_, index) => select(own(history, String(index)), ['runId', 'toolCallId', 'toolName', 'args', 'status', 'content', 'error', 'metadata']))
    const candidate = { kind: 'agent-tool-failure/v1', toolResult: select(own(error, 'toolResult'), ['content', 'metadata']), toolHistory: projectedHistory }
    let nodes = 0
    const rejectProxies = (value: unknown, depth: number): void => {
      if (++nodes > 2048 || depth > 16) throw new Error('Unsafe receipt')
      if (value && typeof value === 'object') {
        if (isProxy(value)) throw new Error('Unsafe receipt')
        const descriptors = Object.entries(Object.getOwnPropertyDescriptors(value))
        if (descriptors.length > 257) throw new Error('Unsafe receipt')
        for (const [key, descriptor] of descriptors) {
          if (Array.isArray(value) && key === 'length') continue
          if (!('value' in descriptor)) throw new Error('Unsafe receipt')
          rejectProxies(descriptor.value, depth + 1)
        }
      }
    }
    rejectProxies(candidate, 0)
    payload = readAgentToolFailurePayload(candidate) ?? payload
  } catch { /* Preserve failure; do not replace it with a serialization exception. */ }
  return new IpcServiceError(error.message, { code: error.code, payload })
}
