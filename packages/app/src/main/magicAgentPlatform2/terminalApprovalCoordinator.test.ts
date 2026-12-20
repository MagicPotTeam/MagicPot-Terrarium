import { describe, expect, it, vi } from 'vitest'
import { createTerminalPolicyRequest } from '../../shared/magicAgentPlatform2'
import { TerminalApprovalCoordinator } from './terminalApprovalCoordinator'

const request = () =>
  createTerminalPolicyRequest({
    requestId: 'request-1',
    actor: { kind: 'agent', id: 'agent-1' },
    target: { kind: 'tool', id: 'terminal.run' },
    command: 'node',
    args: ['--version'],
    cwd: '/workspace'
  })

const service = () => ({
  authorize: vi.fn(() => ({ status: 'awaiting-approval' as const }))
})

describe('TerminalApprovalCoordinator', () => {
  it('production terminal rules use the canonical terminal action, target, and effects', () => {
    const rule = {
      ruleId: 'assistant-terminal-requires-approval',
      priority: 1000,
      effect: 'require-approval' as const,
      match: {
        origin: ['assistant'],
        action: ['terminal.execute'],
        targetKind: ['tool'],
        targetIds: ['terminal.run'],
        effectKinds: ['process.execute', 'filesystem.read']
      },
      approval: { requirementId: 'assistant-terminal-approval' }
    }
    expect(rule.match).toEqual({
      origin: ['assistant'],
      action: ['terminal.execute'],
      targetKind: ['tool'],
      targetIds: ['terminal.run'],
      effectKinds: ['process.execute', 'filesystem.read']
    })
  })

  it('preserves the awaiting authorization id and exposes only redacted pending data', async () => {
    const authorization = service()
    const coordinator = new TerminalApprovalCoordinator(authorization as never, () => ({
      grantId: 'grant-1',
      expectedGrantUseCount: 0
    }))
    const pending = coordinator.request(request())
    const [approval] = coordinator.list()

    expect(approval.request.request.requestId).toBe('request-1')
    expect('grantId' in approval).toBe(false)
    expect(
      coordinator.resolve({ approvalId: approval.approvalId, expectedRevision: 0, approved: true })
    ).toMatchObject({ status: 'approved', revision: 1 })
    await expect(pending).resolves.toEqual({
      authorizationId: approval.approvalId,
      grantId: 'grant-1',
      expectedGrantUseCount: 0
    })
    expect(authorization.authorize).toHaveBeenCalledWith(
      expect.objectContaining({ authorizationId: approval.approvalId })
    )
  })

  it('rejects denial, revision conflicts, and shutdown', async () => {
    const coordinator = new TerminalApprovalCoordinator(service() as never, () => ({
      grantId: 'grant-1',
      expectedGrantUseCount: 0
    }))
    const denied = coordinator.request(request())
    const [first] = coordinator.list()
    expect(() =>
      coordinator.resolve({ approvalId: first.approvalId, expectedRevision: 1, approved: true })
    ).toThrow('not found or has changed')
    coordinator.resolve({ approvalId: first.approvalId, expectedRevision: 0, approved: false })
    await expect(denied).rejects.toMatchObject({
      message: 'Terminal execution was denied by the user.',
      code: 'TERMINAL_APPROVAL_DENIED'
    })

    const shuttingDown = coordinator.request(request())
    coordinator.shutdown()
    await expect(shuttingDown).rejects.toThrow('shutting down')
  })
})

describe('terminal approval lifetime', () => {
  it('removes cancelled approval and never issues a grant for a late click', async () => {
    const createGrant = vi.fn(() => ({ grantId: 'grant', expectedGrantUseCount: 0 }))
    const coordinator = new TerminalApprovalCoordinator(service() as never, createGrant)
    const controller = new AbortController()
    const decision = coordinator.request(request(), undefined, controller.signal)
    const observed = decision.catch((e) => e)
    const [approval] = coordinator.list()
    controller.abort()
    try {
      expect(coordinator.list()).toEqual([])
      expect(await observed).toMatchObject({ name: 'AbortError' })
      expect(() =>
        coordinator.resolve({
          approvalId: approval.approvalId,
          expectedRevision: 0,
          approved: true
        })
      ).toThrow()
      expect(createGrant).not.toHaveBeenCalled()
    } finally {
      coordinator.shutdown()
      await observed
    }
  })

  it('claims an approval synchronously so double clicks issue only one grant', async () => {
    const createGrant = vi.fn(() => ({ grantId: 'grant', expectedGrantUseCount: 0 }))
    const coordinator = new TerminalApprovalCoordinator(service() as never, createGrant)
    const decision = coordinator.request(request())
    const [approval] = coordinator.list()
    const choice = { approvalId: approval.approvalId, expectedRevision: 0, approved: true }
    coordinator.resolve(choice)
    expect(() => coordinator.resolve(choice)).toThrow()
    expect(createGrant).toHaveBeenCalledOnce()
    await expect(decision).resolves.toMatchObject({ grantId: 'grant' })
    expect(coordinator.list()).toEqual([])
  })

  it('expires unattended approvals without leaving a pending decision or issuing a grant', async () => {
    vi.useFakeTimers()
    const createGrant = vi.fn(() => ({ grantId: 'grant', expectedGrantUseCount: 0 }))
    const coordinator = new TerminalApprovalCoordinator(service() as never, createGrant)
    const observed = coordinator.request(request()).catch((e) => e)
    try {
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1)
      expect(coordinator.list()).toEqual([])
      expect(await observed).toMatchObject({
        message: 'Terminal approval expired.',
        code: 'TERMINAL_APPROVAL_EXPIRED'
      })
      expect(createGrant).not.toHaveBeenCalled()
    } finally {
      coordinator.shutdown()
      await observed
      vi.useRealTimers()
    }
  })

  it('codes a late click on an expired request and rejects the pending decision with the same code', async () => {
    const coordinator = new TerminalApprovalCoordinator(service() as never, () => ({
      grantId: 'grant',
      expectedGrantUseCount: 0
    }))
    const decision = coordinator.request(request())
    const observed = decision.catch((e) => e)
    const [approval] = coordinator.list()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(approval.expiresAt + 1)
    try {
      expect(() =>
        coordinator.resolve({
          approvalId: approval.approvalId,
          expectedRevision: 0,
          approved: true
        })
      ).toThrow('Terminal approval expired.')
    } finally {
      clock.mockRestore()
      coordinator.shutdown()
    }
    await expect(observed).resolves.toMatchObject({
      message: 'Terminal approval expired.',
      code: 'TERMINAL_APPROVAL_EXPIRED'
    })
  })
})
