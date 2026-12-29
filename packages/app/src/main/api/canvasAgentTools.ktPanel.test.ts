import { describe, expect, it, vi } from 'vitest'
import { prepareKtPanelCanvas } from './canvasAgentTools'

const made = vi.hoisted(() => ({ onApproved: undefined as undefined | ((name: string) => void) }))
vi.mock('./canvasCreativeTools', async (original) => ({
  ...(await original<typeof import('./canvasCreativeTools')>()),
  createCanvasCreativeToolProvider: (options: { onApproved?: (name: string) => void }) => {
    made.onApproved = options.onApproved
    return { listTools: () => [{ name: 'canvas.export' }], callTool: vi.fn() }
  }
}))
vi.mock('./agentThreadInteractions', () => ({
  agentThreadInteractions: {
    createScoped: () => ({
      signal: new AbortController().signal,
      assertLive: () => undefined,
      dispose: () => undefined
    })
  }
}))
vi.mock('electron', () => ({
  webContents: { fromId: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  app: {
    isPackaged: false,
    getPath: () => process.cwd(),
    getAppPath: () => process.cwd(),
    isReady: () => true
  }
}))
vi.mock('../config/config', () => ({ getConfig: () => ({}) }))

describe('the canvas of the KohakuTerrarium panel', () => {
  it('tells the call that is running when the user has confirmed it, and no other', async () => {
    const canvas = prepareKtPanelCanvas(
      {
        conversationId: 'general_1',
        route: { channel: 'canvas', scopeType: 'thread', scopeId: 'project', threadId: 'kt' }
      },
      { methodName: 'svcKtPanel.post', senderId: 1 }
    )
    const first = vi.fn()
    await canvas.admission.run('canvas.export', undefined, async () => undefined, first)
    made.onApproved?.('canvas.export')
    expect(first).not.toHaveBeenCalled()
    const second = vi.fn()
    await canvas.admission.run(
      'canvas.export',
      undefined,
      async () => made.onApproved?.('canvas.export'),
      second
    )
    expect(second).toHaveBeenCalledOnce()
    expect(first).not.toHaveBeenCalled()
  })
})
