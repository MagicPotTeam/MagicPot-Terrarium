import { beforeEach, describe, expect, it, vi } from 'vitest'

const { handleMock, onMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  onMock: vi.fn()
}))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => 'C:/downloads') },
  dialog: { showMessageBox: vi.fn(), showSaveDialog: vi.fn() },
  ipcMain: { handle: handleMock, on: onMock },
  MessagePortMain: class {}
}))

// HyperSvcImpl is only constructed and registered here, never run: stub its main-side imports.
vi.mock('../config/buildEnv', () => ({ getBuildEnv: vi.fn() }))
vi.mock('../config/config', () => ({ getConfig: vi.fn() }))
vi.mock('../subprocess/subprocess', () => ({
  connectSubProcess: vi.fn(),
  killSubProcess: vi.fn(),
  spawnSubProcess: vi.fn()
}))
vi.mock('../comfy/fs', () => ({ ComfyFSCli: vi.fn() }))
vi.mock('../config/portablePaths', () => ({ createPortablePythonEnv: vi.fn(() => ({})) }))
vi.mock('../system/vcRedist', () => ({ ensureVcRedistInstalled: vi.fn() }))
vi.mock('../config/fastSettingTemplates', () => ({
  getFastSettingValue: vi.fn(),
  listFastSettingTemplates: vi.fn()
}))

import { apiDef } from '@shared/api'
import { hyperSvcDef, type HyperSvc } from '@shared/api/svcHyper'
import { registerIpcServer } from '@shared/api/createServer/registerIpcServer'
import { HyperSvcImpl } from './svcHyperImpl'

// Methods that could start any process or run any command for the renderer: main-only now.
const MAIN_ONLY_METHODS = ['startProcess', 'runCommandSync', 'getGPUInfo'] as const

describe('svcHyper renderer IPC surface', () => {
  beforeEach(() => {
    handleMock.mockClear()
    onMock.mockClear()
  })

  it('does not define startProcess, runCommandSync or getGPUInfo in apiDef.svcHyper', () => {
    expect(apiDef.svcHyper).toBe(hyperSvcDef)
    const methods = Object.keys(apiDef.svcHyper)
    for (const method of MAIN_ONLY_METHODS) {
      expect(methods).not.toContain(method)
    }
    // The methods with renderer callers stay.
    expect(methods).toEqual(
      expect.arrayContaining([
        'startComfyUI',
        'comfyPortDetect',
        'killSubProcess',
        'connectSubProcess',
        'environmentDetect',
        'listDirShallow',
        'migrateLegacyAssistantImage'
      ])
    )
  })

  it('registers only apiDef methods: the main-only helpers of HyperSvcImpl get no channel', () => {
    const svc = new HyperSvcImpl()
    // Still there for comfyPortDetect / environmentDetect, as public members (tests spy on them).
    expect(svc.runCommandSync).toBeTypeOf('function')
    expect(svc.getGPUInfo).toBeTypeOf('function')
    expect('startProcess' in svc).toBe(false)

    registerIpcServer<{ svcHyper: HyperSvc }>({ svcHyper: hyperSvcDef }, { svcHyper: svc })

    const channels = [...handleMock.mock.calls, ...onMock.mock.calls].map(([channel]) => channel)
    for (const method of MAIN_ONLY_METHODS) {
      expect(channels).not.toContain(`svcHyper.${method}`)
    }
    expect([...channels].sort()).toEqual(
      Object.keys(hyperSvcDef)
        .map((method) => `svcHyper.${method}`)
        .sort()
    )
  })
})
