import Ajv from 'ajv'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => process.cwd(),
    getAppPath: () => process.cwd(),
    on: () => undefined,
    getVersion: () => '0.0.0'
  },
  ipcMain: { handle: () => undefined, on: () => undefined },
  webContents: { fromId: () => undefined },
  BrowserWindow: { fromWebContents: () => undefined, getAllWindows: () => [] }
}))
vi.mock('../config/buildEnv', () => ({ getBuildEnv: () => ({ pathMap: { data: process.cwd() } }) }))

// 73 module-scope validators at the time they were made lazy. A new one only raises the count.
const MIN_LAZY_VALIDATORS = 73

describe('module-scope Ajv validators', () => {
  it('compile nothing at import and all compile without schema errors', async () => {
    const compile = vi.spyOn(Ajv.prototype, 'compile')
    // Every module that owns a lazy validator, imported explicitly so a bad strict schema still fails CI.
    await import('../api/agentTeamMessageTools')
    await import('../api/agentTeamStatusTools')
    await import('../api/agentThreadArchive')
    await import('../api/agentThreadGoalPolicy')
    await import('../api/agentThreadGoalProgress')
    await import('../api/agentThreadGoalStore')
    await import('../api/agentThreadHtmlStore')
    await import('../api/agentThreadHtmlTools')
    await import('../api/agentThreadImageTools')
    await import('../api/agentThreadJobTools')
    await import('../api/agentThreadMcpConnections')
    await import('../api/agentThreadMcpTools')
    await import('../api/agentThreadMemoryFiles')
    await import('../api/agentThreadMemoryTools')
    await import('../api/agentThreadScratchpadTools')
    await import('../api/agentThreadScriptTools')
    await import('../api/agentThreadShellTools')
    await import('../api/agentThreadSideStore')
    await import('../api/agentThreadSubagents')
    await import('../api/agentThreadTools')
    await import('../api/agentThreadTriggerTools')
    await import('../assistantRuntime/toolRegistry')
    await import('../llmProxy/providerDispatchLedgerPolicy')
    await import('../llmProxy/providerInvocationLedgerPolicy')
    expect(compile).not.toHaveBeenCalled()

    const { compileAllLazyValidatorsForTest } = await import('./lazyAjvValidator')
    const count = compileAllLazyValidatorsForTest()
    expect(count).toBeGreaterThanOrEqual(MIN_LAZY_VALIDATORS)
    expect(compile.mock.calls.length).toBeGreaterThanOrEqual(count)
    compile.mockRestore()
  }, 120_000)
})
