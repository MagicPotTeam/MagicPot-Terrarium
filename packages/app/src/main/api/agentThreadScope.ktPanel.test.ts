import { beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ url: 'app://magicpot/#/canvas?id=project-1', trusted: true }))
vi.mock('electron', () => {
  const contents = { id: 7, isDestroyed: () => false, getURL: () => electron.url }
  const window = { isDestroyed: () => false, webContents: contents }
  return {
    webContents: { fromId: (id: number) => (id === 7 ? contents : undefined) },
    BrowserWindow: { fromWebContents: () => window }
  }
})
vi.mock('../magicAgentRuntime/trustedRouteBinding', () => ({
  authorizeMagicAgentApprovalRenderer: () => {
    if (!electron.trusted) throw new Error('untrusted')
  }
}))

import { authorizeAgentThreadScope } from './agentThreadScope'

const scope = (projectId = 'project-1') => ({
  conversationId: 'general_1',
  route: {
    channel: 'canvas',
    scopeType: 'thread' as const,
    scopeId: projectId,
    threadId: 'kohaku-terrarium'
  }
})
const call = (methodName: string, projectId?: string) =>
  authorizeAgentThreadScope(
    scope(projectId),
    {
      methodName,
      senderId: 7,
      senderUrl: electron.url,
      frameUrl: electron.url,
      isMainFrame: true
    },
    methodName.split('.').at(-1)!
  )

describe('the KohakuTerrarium panel as the source of a thread call', () => {
  beforeEach(() => {
    electron.url = 'app://magicpot/#/canvas?id=project-1'
    electron.trusted = true
  })

  it('may act for the project that is open', () => {
    expect(call('svcKtPanel.post')).toBe(7)
  })

  it('may not do so through any other method or service', () => {
    for (const method of ['svcKtPanel.open', 'svcKtPanel.status', 'svcFs.post', 'post'])
      expect(() => call(method), method).toThrow('access denied')
  })

  it('may not name another project, another page or an untrusted window', () => {
    expect(() => call('svcKtPanel.post', 'project-2')).toThrow('access denied')
    electron.url = 'app://magicpot/#/settings?id=project-1'
    expect(() => call('svcKtPanel.post')).toThrow('access denied')
    electron.url = 'app://magicpot/#/canvas?id=project-1'
    electron.trusted = false
    expect(() => call('svcKtPanel.post')).toThrow('untrusted')
  })
})
