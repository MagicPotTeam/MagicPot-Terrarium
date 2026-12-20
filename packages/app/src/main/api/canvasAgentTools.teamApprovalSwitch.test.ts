import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({ fromId: vi.fn(), parent: vi.fn() }))
// The one switch in generalAssistant.ts: when it is on, a general turn that leads a live team is
// approval-free again.
vi.mock('./generalAssistant', async (orig) => ({
  ...(await orig<typeof import('./generalAssistant')>()),
  TEAM_TURNS_SKIP_APPROVAL: true
}))
vi.mock('electron', () => ({
  webContents: { fromId: electron.fromId },
  BrowserWindow: { fromWebContents: electron.parent },
  app: {
    isPackaged: false,
    getPath: () => process.cwd(),
    getAppPath: () => process.cwd(),
    isReady: () => true
  }
}))
vi.mock('../config/config', () => ({ getConfig: () => ({}) }))
vi.mock('../mcp/platform/managedHttpBridge', () => ({
  handleManagedMagicPotMcpHttpBridgeRequest: vi.fn()
}))

import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import { prepareCanvasAgentTools } from './canvasAgentTools'
import { TEAM_TURNS_SKIP_APPROVAL } from './generalAssistant'
import type { AgentTeamRuntime } from './agentTeamRuntime'
import {
  registerMagicAgentTrustedRouteBinding,
  clearMagicAgentTrustedRouteBindingsForTest
} from '../magicAgentRuntime/trustedRouteBinding'

const url = 'file:///D:/owned/app/out/renderer/index.html#/canvas?id=owned-project'
const route = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: 'owned-project',
  threadId: 'pane-a'
} as const
const invocation = () => ({
  methodName: 'svcLLMProxy.chatStream',
  senderId: 83,
  frameUrl: url,
  senderUrl: url,
  isMainFrame: true
})
const request = (): LLMChatReq => ({
  route,
  conversationId: 'owned-chat',
  assistantPreset: 'general',
  messages: [{ role: 'user', content: 'Write a file' }]
})
const trust = () =>
  registerMagicAgentTrustedRouteBinding(83, route, {
    trustedUrl: url,
    trustedWebContents: { id: 83, isDestroyed: () => false }
  })
afterEach(() => {
  electron.fromId.mockReset()
  electron.parent.mockReset()
  clearMagicAgentTrustedRouteBindingsForTest()
})

describe('TEAM_TURNS_SKIP_APPROVAL on', () => {
  it('makes a general turn of a live-team lead approval-free again', () => {
    expect(TEAM_TURNS_SKIP_APPROVAL).toBe(true)
    trust()
    const live = Object.assign(new EventEmitter(), {
      id: 83,
      isDestroyed: () => false,
      getURL: () => url
    })
    electron.fromId.mockReturnValue(live)
    electron.parent.mockReturnValue({ isDestroyed: () => false, webContents: live })
    const team = { leadsLiveTeam: () => true, isLead: () => true, section: () => '' }
    const prepared = prepareCanvasAgentTools(request(), invocation(), {
      local: true,
      terminalEnabled: true,
      general: () => {},
      team: team as unknown as AgentTeamRuntime
    } as never)
    expect(prepared.generalApprovalFree).toBe(true)
    expect(prepared.request.systemPrompt).toContain(
      'Workspace file writes and edits run directly without per-edit approval prompts.'
    )
    prepared.dispose?.()
  })
})
