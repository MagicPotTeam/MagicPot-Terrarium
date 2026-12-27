import fs from 'node:fs'
import path from 'node:path'
import { dialog } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComfyFSCli } from '../comfy/fs'
import { resetUiLanguageForTests, setUiLanguage } from '../i18n/mainText'

const {
  getBuildEnvMock,
  getConfigMock,
  showSaveDialogMock,
  getPathMock,
  spawnSubProcessMock,
  ensureVcRedistInstalledMock
} = vi.hoisted(() => ({
  getBuildEnvMock: vi.fn(),
  getConfigMock: vi.fn(),
  showSaveDialogMock: vi.fn(),
  getPathMock: vi.fn(() => 'C:/downloads'),
  spawnSubProcessMock: vi.fn(),
  ensureVcRedistInstalledMock: vi.fn()
}))

vi.mock('electron', () => ({
  dialog: {
    showMessageBox: vi.fn(),
    showSaveDialog: showSaveDialogMock
  },
  app: {
    getPath: getPathMock
  }
}))

vi.mock('../config/buildEnv', () => ({
  getBuildEnv: getBuildEnvMock
}))

vi.mock('../config/config', () => ({
  getConfig: getConfigMock
}))

vi.mock('../subprocess/subprocess', () => ({
  connectSubProcess: vi.fn(),
  killSubProcess: vi.fn(),
  spawnSubProcess: spawnSubProcessMock
}))

vi.mock('../comfy/fs', () => ({
  ComfyFSCli: vi.fn()
}))

vi.mock('../config/portablePaths', () => ({
  createPortablePythonEnv: vi.fn(() => ({}))
}))

vi.mock('../system/vcRedist', () => ({
  ensureVcRedistInstalled: ensureVcRedistInstalledMock
}))

vi.mock('../config/fastSettingTemplates', () => ({
  getFastSettingValue: vi.fn(),
  listFastSettingTemplates: vi.fn()
}))

import {
  HyperSvcImpl,
  createProcessLoggers,
  migrateLegacyAssistantImageFile,
  sanitizeSaveImageFileName
} from './svcHyperImpl'
import { createPortablePythonEnv } from '../config/portablePaths'

const baseConfig = {
  use_remote_comfyui: false,
  local_comfyui_config: {
    comfyui_port: '8188',
    comfyui_args: [],
    comfyui_dir: '',
    python_cmd: ''
  },
  remote_comfyui_config: {
    comfyui_origin: 'http://localhost:8188',
    mapping_comfyui_dir: ''
  }
}

const getTestRoot = (): string =>
  path.join(
    process.cwd(),
    '.magicpot-trash',
    'svc-hyper-impl',
    `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`
  )

const windowsBuildEnv = {
  env: {
    build: 'development',
    platform: 'windows',
    buildMode: 'embedded',
    packageVersion: 'test'
  },
  pathMap: {
    resources: 'C:/MagicPot/resources',
    file: 'C:/MagicPot',
    data: 'C:/MagicPot/data'
  },
  embeddedDefaults: {
    pythonCmd: 'vendor/comfyui/python_embeded/python.exe',
    comfyuiDir: 'vendor/comfyui/ComfyUI',
    comfyuiArgs: ['--enable-cors-header', '--listen']
  }
}

describe('createProcessLoggers', () => {
  it('prefixes messages and emits matching process statuses', () => {
    const onData = vi.fn()
    const logInfoSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const logErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { logInfo, logError } = createProcessLoggers(
      '[test] ',
      (status, logLine) => ({ status, logLine }),
      onData
    )

    try {
      logInfo('ready')
      logError('failed')
    } finally {
      logInfoSpy.mockRestore()
      logErrorSpy.mockRestore()
    }

    expect(onData).toHaveBeenNthCalledWith(1, { status: 'running', logLine: '[test] ready' })
    expect(onData).toHaveBeenNthCalledWith(2, { status: 'error', logLine: '[test] failed' })
  })
})

describe('HyperSvcImpl.startComfyUI', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockReturnValue(baseConfig)
    getBuildEnvMock.mockReturnValue(windowsBuildEnv)
    ensureVcRedistInstalledMock.mockResolvedValue('already-installed')
  })

  it('shares one in-flight managed startup across concurrent calls', async () => {
    const svc = new HyperSvcImpl()
    vi.spyOn(svc, 'comfyPortDetect').mockResolvedValue({ pid: 0 })
    let resolveSpawn: (() => void) | undefined
    spawnSubProcessMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSpawn = resolve
        })
    )
    const firstOnData = vi.fn()
    const secondOnData = vi.fn()

    const first = svc.startComfyUI({}, { onData: firstOnData })
    const second = svc.startComfyUI({}, { onData: secondOnData })

    await vi.waitFor(() => expect(spawnSubProcessMock).toHaveBeenCalledTimes(1))
    expect(secondOnData).toHaveBeenCalledWith(
      expect.objectContaining({ logLine: '[comfyui] startup is already in progress' })
    )
    resolveSpawn?.()
    await Promise.all([first, second])
  })
})

describe('HyperSvcImpl.startComfyUI proxy of the environment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockReturnValue(baseConfig)
    getBuildEnvMock.mockReturnValue(windowsBuildEnv)
    ensureVcRedistInstalledMock.mockResolvedValue('already-installed')
  })

  // Its nodes reach the model key relay on 127.0.0.1.
  it('keeps loopback away from a proxy that the environment of ComfyUI names', async () => {
    const svc = new HyperSvcImpl()
    vi.spyOn(svc, 'comfyPortDetect').mockResolvedValue({ pid: 0 })
    vi.mocked(createPortablePythonEnv).mockReturnValueOnce({ HTTPS_PROXY: 'http://proxy:1' })
    spawnSubProcessMock.mockResolvedValue(undefined)

    await svc.startComfyUI({}, { onData: vi.fn() })

    expect(spawnSubProcessMock).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(spawnSubProcessMock.mock.calls[0])).toContain(
      '"NO_PROXY":"127.0.0.1,localhost"'
    )
  })
})

describe('HyperSvcImpl.startComfyUI VC++ runtime prompt', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockReturnValue(baseConfig)
    getBuildEnvMock.mockReturnValue(windowsBuildEnv)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    ensureVcRedistInstalledMock.mockReset()
    resetUiLanguageForTests()
  })

  it.each([
    {
      language: 'zh-CN',
      title: '需要安装 VC++ 运行库',
      message: '内置 ComfyUI 需要 Microsoft Visual C++ Redistributable x64',
      detail:
        '检测到系统缺少该运行库。缺失时 ComfyUI 可能会直接崩溃并显示 0xC0000005。是否现在安装随包附带的 Microsoft 官方运行库？',
      buttons: ['安装并继续', '取消']
    },
    {
      language: 'en-US',
      title: 'VC++ Runtime Required',
      message: 'The built-in ComfyUI needs the Microsoft Visual C++ Redistributable x64',
      detail: expect.stringContaining('0xC0000005'),
      buttons: ['Install and Continue', 'Cancel']
    }
  ])('asks in $language with Install as the default', async ({ language, ...text }) => {
    setUiLanguage(language)
    vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
    let confirmed: boolean | undefined
    ensureVcRedistInstalledMock.mockImplementation(
      async (_root: string, _log: unknown, options: { confirmInstall: () => Promise<boolean> }) => {
        confirmed = await options.confirmInstall()
        return 'declined'
      }
    )
    const svc = new HyperSvcImpl()
    vi.spyOn(svc, 'comfyPortDetect').mockResolvedValue({ pid: 0 })

    await svc.startComfyUI({}, { onData: vi.fn() })

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith({
      type: 'warning',
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      ...text
    })
    expect(confirmed).toBe(false)
    expect(spawnSubProcessMock).not.toHaveBeenCalled()
  })
})

describe('HyperSvcImpl.comfyPortDetect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockReturnValue(baseConfig)
    getBuildEnvMock.mockReturnValue(windowsBuildEnv)
    getPathMock.mockReturnValue('C:/downloads')
    showSaveDialogMock.mockResolvedValue({ canceled: true })
  })

  it('ignores established Windows TCP connections that mention the ComfyUI port', async () => {
    const svc = new HyperSvcImpl()
    const runCommandSync = vi.spyOn(svc, 'runCommandSync').mockResolvedValue({
      stdOut: [
        '  Proto  Local Address          Foreign Address        State           PID',
        '  TCP    127.0.0.1:7364         127.0.0.1:8188         ESTABLISHED     51112',
        '  TCP    198.18.0.1:8188        198.18.1.24:443        ESTABLISHED     51112'
      ].join('\n'),
      stdErr: ''
    })

    await expect(svc.comfyPortDetect({})).resolves.toEqual({ pid: 0 })
    expect(runCommandSync).toHaveBeenCalledWith({
      command: 'cmd',
      args: ['/c', 'netstat -ano -p tcp']
    })
  })

  it('uses the managed local port while the active ComfyUI API is remote', async () => {
    getConfigMock.mockReturnValue({
      ...baseConfig,
      use_remote_comfyui: true,
      local_comfyui_config: { ...baseConfig.local_comfyui_config, comfyui_port: '8288' },
      remote_comfyui_config: {
        ...baseConfig.remote_comfyui_config,
        comfyui_origin: 'https://remote.example.com:9443'
      }
    })
    const svc = new HyperSvcImpl()
    const runCommandSync = vi.spyOn(svc, 'runCommandSync').mockResolvedValue({
      stdOut: '  TCP    0.0.0.0:8288           0.0.0.0:0              LISTENING       60005',
      stdErr: ''
    })

    await expect(svc.comfyPortDetect({})).resolves.toEqual({ pid: 60005 })
    expect(runCommandSync).toHaveBeenCalledTimes(1)
  })

  it('returns the pid for a Windows TCP listener on the ComfyUI port', async () => {
    const svc = new HyperSvcImpl()
    vi.spyOn(svc, 'runCommandSync').mockResolvedValue({
      stdOut: [
        '  Proto  Local Address          Foreign Address        State           PID',
        '  TCP    0.0.0.0:8188           0.0.0.0:0              LISTENING       60004'
      ].join('\n'),
      stdErr: ''
    })

    await expect(svc.comfyPortDetect({})).resolves.toEqual({ pid: 60004 })
  })
})

describe('HyperSvcImpl.listComfyFiles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getConfigMock.mockReturnValue(baseConfig)
    getBuildEnvMock.mockReturnValue(windowsBuildEnv)
  })

  it('passes the streaming abort receiver to recursive Comfy file listing', async () => {
    const svc = new HyperSvcImpl()
    const forEachFileInfoMock = vi.fn().mockResolvedValue(undefined)
    vi.mocked(ComfyFSCli).mockImplementation(function MockComfyFSCli() {
      return { forEachFileInfo: forEachFileInfoMock } as unknown as ComfyFSCli
    })
    const abortReceiver = {
      isAborted: vi.fn(() => false),
      onAbort: vi.fn()
    }
    const onData = vi.fn()

    await svc.listComfyFiles({ dir: 'models', exts: ['.ckpt'] }, { onData, abortReceiver })

    expect(forEachFileInfoMock).toHaveBeenCalledWith(
      'models',
      ['.ckpt'],
      expect.any(Function),
      abortReceiver
    )
  })

  it('does not emit a pre-cancelled Comfy listing stream', async () => {
    const svc = new HyperSvcImpl()
    const forEachFileInfoMock = vi.fn(async (...args: unknown[]) => {
      const callback = args[2] as (file: { name: string }) => Promise<void>
      const receiver = args[3] as { isAborted: () => boolean }
      if (!receiver.isAborted()) await callback({ name: 'unexpected.ckpt' })
    })
    vi.mocked(ComfyFSCli).mockImplementation(function MockComfyFSCli() {
      return { forEachFileInfo: forEachFileInfoMock } as unknown as ComfyFSCli
    })
    const onData = vi.fn()

    await svc.listComfyFiles(
      { dir: 'models', exts: ['.ckpt'] },
      { onData, abortReceiver: { isAborted: () => true, onAbort: vi.fn() } }
    )

    expect(onData).not.toHaveBeenCalled()
  })
})

describe('HyperSvcImpl.saveImageToDir', () => {
  let testRoot: string

  beforeEach(() => {
    vi.clearAllMocks()
    testRoot = getTestRoot()
    fs.mkdirSync(testRoot, { recursive: true })
    getConfigMock.mockReturnValue(baseConfig)
    getBuildEnvMock.mockReturnValue(windowsBuildEnv)
    // The save dialog title asserted below is the Chinese one.
    setUiLanguage('zh-CN')
  })

  afterEach(() => {
    resetUiLanguageForTests()
    if (testRoot) {
      fs.rmSync(testRoot, { recursive: true, force: true })
    }
  })

  it('sanitizes simple filenames and rejects path traversal', () => {
    expect(sanitizeSaveImageFileName(' image.png ')).toBe('image.png')
    expect(() => sanitizeSaveImageFileName('../payload.js')).toThrow(/path separators|traversal/i)
    expect(() => sanitizeSaveImageFileName('folder/payload.js')).toThrow(
      /path separators|traversal/i
    )
    expect(() => sanitizeSaveImageFileName('CON')).toThrow(/reserved/i)
  })

  it('does not write outside the requested directory when saving an attachment', async () => {
    const svc = new HyperSvcImpl()
    const targetDir = path.join(testRoot, 'downloads')

    await expect(
      svc.saveImageToDir({
        data: new Uint8Array([1, 2, 3]),
        fileName: '..\\startup\\payload.js',
        dir: targetDir
      })
    ).rejects.toThrow(/path separators|traversal/i)

    expect(fs.existsSync(path.join(testRoot, 'startup', 'payload.js'))).toBe(false)
  })

  it('opens a save dialog and does not write when image saving is canceled', async () => {
    const svc = new HyperSvcImpl()
    const writeFileSpy = vi.spyOn(fs.promises, 'writeFile')

    await expect(
      svc.saveImageToDir({
        data: new Uint8Array([1, 2, 3]),
        fileName: 'openai-image_2026-07-29T09-30-45_1.png'
      })
    ).resolves.toEqual({ savedPath: '', canceled: true })

    expect(showSaveDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '保存图片',
        defaultPath: expect.stringContaining('openai-image_2026-07-29T09-30-45_1.png')
      })
    )
    expect(writeFileSpy).not.toHaveBeenCalled()
  })

  it('titles the save dialog in the UI language', async () => {
    setUiLanguage('en-US')
    showSaveDialogMock.mockResolvedValue({ canceled: true })
    const svc = new HyperSvcImpl()

    await svc.saveImageToDir({ data: new Uint8Array([1]), fileName: 'image.png' })

    expect(showSaveDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Save Image' })
    )
  })

  it('uses exclusive writes and suffixes conflicting filenames', async () => {
    const svc = new HyperSvcImpl()
    const targetDir = path.join(testRoot, 'downloads')
    fs.mkdirSync(targetDir, { recursive: true })
    fs.writeFileSync(path.join(targetDir, 'image.png'), Buffer.from([9]))

    const response = await svc.saveImageToDir({
      data: new Uint8Array([1, 2, 3]),
      fileName: 'image.png',
      dir: targetDir
    })

    expect(response.savedPath).toBe(path.resolve(targetDir, 'image_1.png'))
    expect(fs.readFileSync(path.join(targetDir, 'image.png'))).toEqual(Buffer.from([9]))
    expect(fs.readFileSync(response.savedPath)).toEqual(Buffer.from([1, 2, 3]))
  })

  it('rejects traversal filenames before opening the save dialog', async () => {
    const svc = new HyperSvcImpl()

    await expect(
      svc.saveImageToDir({
        data: new Uint8Array([1]),
        fileName: '../outside.png'
      })
    ).rejects.toThrow(/path separators|traversal/i)

    expect(showSaveDialogMock).not.toHaveBeenCalled()
  })
})

describe('migrateLegacyAssistantImageFile', () => {
  let testRoot: string
  let legacyRoot: string
  let userDataRoot: string

  beforeEach(() => {
    testRoot = getTestRoot()
    legacyRoot = path.join(testRoot, 'home', 'Desktop', '魔壶图片保存')
    userDataRoot = path.join(testRoot, 'user-data')
    fs.mkdirSync(legacyRoot, { recursive: true })
    fs.mkdirSync(userDataRoot, { recursive: true })
  })

  afterEach(() => {
    if (testRoot) {
      fs.rmSync(testRoot, { recursive: true, force: true })
    }
  })

  it('copies a validated legacy PNG into the app-owned media directory idempotently', async () => {
    const fileName = 'agent_auto_2026-07-14T02-44-00.png'
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    fs.writeFileSync(path.join(legacyRoot, fileName), png)

    const first = await migrateLegacyAssistantImageFile({ fileName, legacyRoot, userDataRoot })
    const second = await migrateLegacyAssistantImageFile({ fileName, legacyRoot, userDataRoot })

    expect(first.savedPath).toBe(second.savedPath)
    expect(path.relative(userDataRoot, first.savedPath)).toMatch(
      /^\.chat_media[\\/]assistant-images[\\/]legacy[\\/]legacy-[a-f0-9]{64}\.png$/
    )
    expect(fs.readFileSync(first.savedPath)).toEqual(png)
  })

  it('rejects unrecognized names and files without a PNG signature', async () => {
    await expect(
      migrateLegacyAssistantImageFile({
        fileName: '../agent_auto_2026-07-14T02-44-00.png',
        legacyRoot,
        userDataRoot
      })
    ).rejects.toThrow(/file name/i)

    const fileName = 'agent_auto_2026-07-14T02-44-00_1.png'
    fs.writeFileSync(path.join(legacyRoot, fileName), Buffer.from('not-a-png'))
    await expect(
      migrateLegacyAssistantImageFile({ fileName, legacyRoot, userDataRoot })
    ).rejects.toThrow(/valid PNG/i)
  })
})
