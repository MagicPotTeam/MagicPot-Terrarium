import { randomUUID } from 'node:crypto'
import type { PolicyRequest } from '../../shared/magicAgentPlatform2'
import type { MagicAgentPolicyAuthorizationService } from './policy/approvalStore'
import { redactPolicyRequestForAudit } from './policy/redaction'

export type TerminalApprovalReference = Readonly<{
  authorizationId?: string
  grantId: string
  expectedGrantUseCount: number
}>

/** A human refusal and an unanswered request are not tool failures: the code says which one it is. */
export const TERMINAL_APPROVAL_DENIED = 'TERMINAL_APPROVAL_DENIED'
export const TERMINAL_APPROVAL_EXPIRED = 'TERMINAL_APPROVAL_EXPIRED'
export type TerminalApprovalRefusal = 'denied' | 'expired'
/** Which approval refusal this error is, or undefined for any other failure. */
export const terminalApprovalRefusal = (error: unknown): TerminalApprovalRefusal | undefined => {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return code === TERMINAL_APPROVAL_DENIED
    ? 'denied'
    : code === TERMINAL_APPROVAL_EXPIRED
      ? 'expired'
      : undefined
}
const expiredError = (): Error =>
  Object.assign(new Error('Terminal approval expired.'), { code: TERMINAL_APPROVAL_EXPIRED })

export type PendingTerminalApproval = Readonly<{
  approvalId: string
  revision: number
  createdAt: number
  expiresAt: number
  status?: 'pending' | 'approved' | 'denied'
  updatedAt?: number
  request: ReturnType<typeof redactPolicyRequestForAudit>
  graphContext?: Readonly<{
    runId: string
    nodeId: string
    toolName: string
    requestDigest: string
  }>
}>

export type TerminalApprovalRequest = Readonly<{
  pending: PendingTerminalApproval
  decision: Promise<TerminalApprovalReference>
}>

type PendingApproval = Readonly<{
  approval: PendingTerminalApproval
  request: PolicyRequest
  resolve: (reference: TerminalApprovalReference) => void
  reject: (reason: Error) => void
  cleanup: () => void
}>

export class TerminalApprovalCoordinator {
  private readonly pending = new Map<string, PendingApproval>()

  constructor(
    private readonly authorization: MagicAgentPolicyAuthorizationService,
    private readonly createGrant: (
      request: PolicyRequest
    ) => Omit<TerminalApprovalReference, 'authorizationId'>
  ) {}

  async request(
    request: PolicyRequest,
    graphContext?: PendingTerminalApproval['graphContext'],
    signal?: AbortSignal
  ): Promise<TerminalApprovalReference> {
    return this.requestWithSnapshot(request, graphContext, signal).decision
  }

  requestWithSnapshot(
    request: PolicyRequest,
    graphContext?: PendingTerminalApproval['graphContext'],
    signal?: AbortSignal
  ): TerminalApprovalRequest {
    signal?.throwIfAborted()
    const approvalId = randomUUID()
    const authorization = this.authorization.authorize({
      authorizationId: approvalId,
      request,
      evaluatedAt: Date.now(),
      idempotencyKey: `assistant-terminal-await:${approvalId}`
    })
    if (authorization.status !== 'awaiting-approval') {
      const createdAt = Date.now()
      return {
        pending: {
          approvalId,
          revision: 0,
          createdAt,
          expiresAt: createdAt,
          request: redactPolicyRequestForAudit(request),
          ...(graphContext ? { graphContext } : {})
        },
        decision: Promise.reject(new Error('Terminal request did not enter awaiting approval.'))
      }
    }

    const createdAt = Date.now()
    const approval: PendingTerminalApproval = {
      approvalId,
      revision: 0,
      createdAt,
      expiresAt: createdAt + 5 * 60_000,
      request: redactPolicyRequestForAudit(request),
      ...(graphContext ? { graphContext } : {})
    }
    const decision = new Promise<TerminalApprovalReference>((resolve, reject) => {
      const cancel = (error: Error): void => {
        const current = this.pending.get(approvalId)
        if (!current) return
        this.pending.delete(approvalId)
        current.cleanup()
        reject(error)
      }
      const onAbort = () => {
        const error = new Error('Terminal approval was cancelled.')
        error.name = 'AbortError'
        cancel(error)
      }
      const timer = setTimeout(
        () => cancel(expiredError()),
        Math.max(1, approval.expiresAt - Date.now())
      )
      timer.unref?.()
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(approvalId, { approval, request, resolve, reject, cleanup })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
    return { pending: approval, decision }
  }

  list(): readonly PendingTerminalApproval[] {
    return [...this.pending.values()].map((item) => item.approval)
  }

  resolve(input: {
    approvalId: string
    expectedRevision: number
    approved: boolean
  }): PendingTerminalApproval {
    const pending = this.pending.get(input.approvalId)
    if (!pending || pending.approval.revision !== input.expectedRevision)
      throw new Error('Pending terminal approval was not found or has changed.')
    // Claim synchronously: two IPC decisions must never issue two one-shot grants.
    this.pending.delete(input.approvalId)
    pending.cleanup()
    if (Date.now() >= pending.approval.expiresAt) {
      const error = expiredError()
      pending.reject(error)
      throw error
    }
    const resolvedApproval: PendingTerminalApproval = {
      ...pending.approval,
      status: input.approved ? 'approved' : 'denied',
      revision: pending.approval.revision + 1,
      updatedAt: Date.now()
    }

    if (!input.approved) {
      this.pending.delete(input.approvalId)
      pending.reject(
        Object.assign(new Error('Terminal execution was denied by the user.'), {
          code: TERMINAL_APPROVAL_DENIED
        })
      )
      return resolvedApproval
    }

    try {
      const grant = this.createGrant(pending.request)
      pending.resolve({
        authorizationId: input.approvalId,
        grantId: grant.grantId,
        expectedGrantUseCount: grant.expectedGrantUseCount
      })
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error('Terminal approval grant failed.'))
      throw error
    }
    return resolvedApproval
  }

  shutdown(): void {
    for (const item of this.pending.values()) {
      item.cleanup()
      item.reject(new Error('Terminal approval service is shutting down.'))
    }
    this.pending.clear()
  }
}
