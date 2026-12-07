import fs from 'fs'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { shellOpenExternalMock, netRequestMock } = vi.hoisted(() => ({
  shellOpenExternalMock: vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()),
  netRequestMock: vi.fn()
}))

vi.mock('electron', () => ({
  net: {
    request: netRequestMock
  },
  shell: {
    openExternal: shellOpenExternalMock
  }
}))

import { DownloadFileProgressEvent } from '@shared/api/svcShell'
import { createDownloadByteLimitTransform, MAX_DOWNLOAD_BYTES, ShellSvcImpl } from './svcShellImpl'

type MockRedirect = { statusCode: number; url: string }

function mockDownloadResponse(
  statusCode: number,
  headers: Record<string, string>,
  chunks: Buffer[] = [],
  redirects: MockRedirect[] = []
): void {
  netRequestMock.mockImplementationOnce(() => {
    const request = new EventEmitter() as EventEmitter & {
      abort: ReturnType<typeof vi.fn>
      end: () => void
      followRedirect: ReturnType<typeof vi.fn>
    }
    request.abort = vi.fn()
    request.followRedirect = vi.fn()
    request.end = () => {
      queueMicrotask(() => {
        redirects.forEach((redirect) =>
          request.emit('redirect', redirect.statusCode, 'GET', redirect.url, {})
        )
        if (request.abort.mock.calls.length > 0) return
        const response = new PassThrough() as PassThrough & {
          headers: Record<string, string>
          statusCode: number
          statusMessage: string
        }
        response.statusCode = statusCode
        response.statusMessage = statusCode === 200 ? 'OK' : 'Error'
        response.headers = headers
        request.emit('response', response)
        chunks.forEach((chunk) => response.write(chunk))
        response.end()
      })
    }
    return request
  })
}

function makeStats({
  size = 1,
  blocks = 1
}: {
  size?: number
  blocks?: number
} = {}): fs.Stats {
  return {
    size,
    blocks
  } as unknown as fs.Stats
}

describe('ShellSvcImpl', () => {
  beforeEach(() => {
    shellOpenExternalMock.mockResolvedValue(undefined)
    netRequestMock.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    shellOpenExternalMock.mockReset()
  })

  it('treats regular files as available', async () => {
    vi.spyOn(fs, 'statSync').mockReturnValue(makeStats({ size: 1024, blocks: 8 }))

    const svc = new ShellSvcImpl()

    await expect(svc.fileExists('C:/models/ok.safetensors')).resolves.toBe(true)
  })

  it('treats cloud placeholder files as available when the path exists', async () => {
    vi.spyOn(fs, 'statSync').mockReturnValue(makeStats({ size: 16_479_334_424, blocks: 0 }))

    const svc = new ShellSvcImpl()

    await expect(svc.fileExists('C:/models/offline.safetensors')).resolves.toBe(true)
  })

  it('keeps zero-byte files available', async () => {
    vi.spyOn(fs, 'statSync').mockReturnValue(makeStats({ size: 0, blocks: 0 }))

    const svc = new ShellSvcImpl()

    await expect(svc.fileExists('C:/empty.txt')).resolves.toBe(true)
  })

  it('returns false when stat fails', async () => {
    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('ENOENT')
    })

    const svc = new ShellSvcImpl()

    await expect(svc.fileExistsBatch(['C:/missing-a', 'C:/missing-b'])).resolves.toEqual([
      false,
      false
    ])
  })

  it('returns the current user home directory', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue('C:/Users/demo')

    const svc = new ShellSvcImpl()

    await expect(svc.getHomeDir()).resolves.toBe('C:/Users/demo')
  })

  it('normalizes safe external URLs before handing them to Electron shell', async () => {
    const svc = new ShellSvcImpl()

    await expect(svc.openExternal(' https://example.com/path ')).resolves.toBeUndefined()

    expect(shellOpenExternalMock).toHaveBeenCalledWith('https://example.com/path')
  })

  it('rejects unsafe external URL protocols before calling Electron shell', async () => {
    const svc = new ShellSvcImpl()

    await expect(svc.openExternal('javascript:alert(1)')).rejects.toThrow(
      /Unsupported external URL protocol/
    )

    expect(shellOpenExternalMock).not.toHaveBeenCalled()
  })

  const makeTempDir = async (name: string) => {
    const root = path.join('/tmp', name)
    await fs.promises.mkdir(root, { recursive: true })
    return fs.promises.mkdtemp(path.join(root, 'case-'))
  }

  it('creates directories before opening or downloading dependency assets', async () => {
    const tempDir = await makeTempDir('magicpot-shell-dir')
    const targetDir = path.join(tempDir, 'models', 'controlnet')

    const svc = new ShellSvcImpl()

    await expect(svc.ensureDirectory({ path: targetDir })).resolves.toEqual({
      path: path.resolve(targetDir)
    })
    expect(fs.existsSync(targetDir)).toBe(true)

    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('rejects non-HTTPS and private download targets before connecting', async () => {
    const svc = new ShellSvcImpl()
    const request = { outputDir: '/tmp', filename: 'model.bin' }

    await expect(
      svc.downloadFile({ ...request, url: 'http://example.com/model.bin' })
    ).rejects.toThrow('must use https')
    await expect(
      svc.downloadFile({ ...request, url: 'https://127.0.0.1/model.bin' })
    ).rejects.toThrow('public host')
    expect(netRequestMock).not.toHaveBeenCalled()
  })

  it.each([
    'update.bat',
    'update.bat.',
    'update.bat ',
    '__init__.py',
    'run.exe',
    'link.lnk',
    'model'
  ])('refuses to download %j because it is not a model file type', async (filename) => {
    const tempDir = await makeTempDir('magicpot-shell-disallowed-extension')
    const outputDir = path.join(tempDir, 'Startup')
    mockDownloadResponse(200, {}, [Buffer.from('@echo off')])
    const svc = new ShellSvcImpl()

    await expect(
      svc.downloadFile({ url: 'https://public.example/update.bat', outputDir, filename })
    ).rejects.toThrow('not an allowed model file type')
    await expect(
      svc.downloadFileWithProgress(
        { url: 'https://public.example/update.bat', outputDir, filename },
        { onData: vi.fn() }
      )
    ).rejects.toThrow('not an allowed model file type')
    expect(netRequestMock).not.toHaveBeenCalled()
    expect(fs.existsSync(outputDir)).toBe(false)
    expect(await fs.promises.readdir(tempDir)).toEqual([])
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it.each([
    ['a venv root', 'pyvenv.cfg', 'zzz.pth'],
    ['a Windows Python install', 'python.exe', 'zzz.pth'],
    ['a venv root, with a trailing dot', 'pyvenv.cfg', 'zzz.PTH.']
  ])('refuses a .pth download into %s', async (_label, marker, filename) => {
    const tempDir = await makeTempDir('magicpot-shell-pth-prefix')
    await fs.promises.writeFile(path.join(tempDir, marker), '')
    mockDownloadResponse(200, {}, [Buffer.from('import os')])
    const svc = new ShellSvcImpl()

    await expect(
      svc.downloadFile({ url: 'https://public.example/zzz.pth', outputDir: tempDir, filename })
    ).rejects.toThrow('Python environment folder')
    expect(netRequestMock).not.toHaveBeenCalled()
    expect(await fs.promises.readdir(tempDir)).toEqual([marker])
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('refuses a .pth download into a site-packages folder without creating it', async () => {
    const tempDir = await makeTempDir('magicpot-shell-pth-site-packages')
    const outputDir = path.join(tempDir, 'Lib', 'Site-Packages')
    mockDownloadResponse(200, {}, [Buffer.from('import os')])
    const svc = new ShellSvcImpl()

    await expect(
      svc.downloadFile({ url: 'https://public.example/zzz.pth', outputDir, filename: 'zzz.pth' })
    ).rejects.toThrow('Python environment folder')
    expect(netRequestMock).not.toHaveBeenCalled()
    expect(await fs.promises.readdir(tempDir)).toEqual([])
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('downloads a .pth model into an ordinary model folder', async () => {
    const tempDir = await makeTempDir('magicpot-shell-pth-model')
    const outputDir = path.join(tempDir, 'models', 'upscale_models')
    const bytes = Buffer.from('weights')
    mockDownloadResponse(200, {}, [bytes])
    const svc = new ShellSvcImpl()

    await expect(
      svc.downloadFile({
        url: 'https://public.example/RealESRGAN_x4plus.pth',
        outputDir,
        filename: 'RealESRGAN_x4plus.pth'
      })
    ).resolves.toMatchObject({ alreadyExists: false })
    expect(fs.readFileSync(path.join(outputDir, 'RealESRGAN_x4plus.pth'))).toEqual(bytes)
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it.each([302, 307])(
    'safely follows a ModelScope-style %s redirect to a public CDN',
    async (statusCode) => {
      const tempDir = await makeTempDir(`magicpot-shell-public-redirect-${statusCode}`)
      const bytes = Buffer.from('model-data')
      mockDownloadResponse(
        200,
        { 'content-length': String(bytes.length) },
        [bytes],
        [{ statusCode, url: 'https://cdn.modelscope.example/models/model.bin' }]
      )
      const svc = new ShellSvcImpl()

      await expect(
        svc.downloadFile({
          url: 'https://modelscope.example/api/v1/models/model.bin',
          outputDir: tempDir,
          filename: 'model.bin'
        })
      ).resolves.toMatchObject({ alreadyExists: false })
      expect(fs.readFileSync(path.join(tempDir, 'model.bin'))).toEqual(bytes)
      const request = netRequestMock.mock.results[0]?.value
      expect(request.followRedirect).toHaveBeenCalledOnce()
      expect(netRequestMock).toHaveBeenCalledWith({
        method: 'GET',
        url: 'https://modelscope.example/api/v1/models/model.bin',
        redirect: 'manual'
      })
      await fs.promises.rm(tempDir, { recursive: true, force: true })
    }
  )

  it('rejects a redirect to a private host without following it', async () => {
    const tempDir = await makeTempDir('magicpot-shell-private-redirect')
    mockDownloadResponse(200, {}, [], [{ statusCode: 302, url: 'https://127.0.0.1/secret' }])
    const svc = new ShellSvcImpl()

    await expect(
      svc.downloadFile({
        url: 'https://public.example/model.bin',
        outputDir: tempDir,
        filename: 'model.bin'
      })
    ).rejects.toThrow('public host')
    const request = netRequestMock.mock.results[0]?.value
    expect(request.followRedirect).not.toHaveBeenCalled()
    expect(request.abort).toHaveBeenCalledOnce()
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('enforces the actual streamed byte limit without buffering', async () => {
    const transform = createDownloadByteLimitTransform(MAX_DOWNLOAD_BYTES, vi.fn())
    const errors: Error[] = []
    transform.on('error', (error) => errors.push(error))

    transform.write(Buffer.alloc(1))
    transform.write(Buffer.alloc(1), () => undefined)
    transform.destroy()

    const tinyLimitTransform = createDownloadByteLimitTransform(1, vi.fn())
    const error = new Promise<Error>((resolve) => tinyLimitTransform.once('error', resolve))
    tinyLimitTransform.write(Buffer.alloc(2))
    await expect(error).resolves.toMatchObject({
      message: expect.stringContaining('response is too large')
    })
    expect(errors).toEqual([])
  })

  it('rejects oversized Content-Length and removes partial temp files', async () => {
    const tempDir = await makeTempDir('magicpot-shell-oversize')
    mockDownloadResponse(200, { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) })
    const svc = new ShellSvcImpl()

    await expect(
      svc.downloadFile({
        url: 'https://public.example/model.bin',
        outputDir: tempDir,
        filename: 'model.bin'
      })
    ).rejects.toThrow('response is too large')
    expect(await fs.promises.readdir(tempDir)).toEqual([])
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('routes downloads through Electron net.request', async () => {
    const tempDir = await makeTempDir('magicpot-shell-timeout')
    mockDownloadResponse(200, {}, [Buffer.from('ok')])
    const svc = new ShellSvcImpl()
    await svc.downloadFile({
      url: 'https://public.example/model.bin',
      outputDir: tempDir,
      filename: 'model.bin'
    })

    expect(netRequestMock).toHaveBeenCalledWith({
      method: 'GET',
      url: 'https://public.example/model.bin',
      redirect: 'manual'
    })
    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('streams downloads to the requested filename', async () => {
    const tempDir = await makeTempDir('magicpot-shell-download')
    const bytes = new Uint8Array([1, 2, 3, 4])
    mockDownloadResponse(200, {}, [Buffer.from(bytes)])

    const svc = new ShellSvcImpl()
    const result = await svc.downloadFile({
      url: 'https://example.com/model.bin',
      outputDir: tempDir,
      filename: 'model.bin'
    })

    expect(result.alreadyExists).toBe(false)
    expect(fs.readFileSync(result.fullPath)).toEqual(Buffer.from(bytes))

    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('emits download progress while streaming files', async () => {
    const tempDir = await makeTempDir('magicpot-shell-download-progress')
    const bytes = new Uint8Array([1, 2, 3, 4, 5])
    mockDownloadResponse(200, { 'content-length': String(bytes.byteLength) }, [Buffer.from(bytes)])

    const events: DownloadFileProgressEvent[] = []
    const svc = new ShellSvcImpl()
    await svc.downloadFileWithProgress(
      {
        url: 'https://example.com/model.bin',
        outputDir: tempDir,
        filename: 'model.bin'
      },
      { onData: (event) => events.push(event) }
    )

    const progressEvents = events.filter((event) => event.type === 'progress')
    const completeEvent = events.find((event) => event.type === 'complete')

    expect(progressEvents.length).toBeGreaterThan(0)
    expect(progressEvents.at(-1)).toMatchObject({
      downloadedBytes: bytes.byteLength,
      totalBytes: bytes.byteLength,
      percent: 100
    })
    expect(progressEvents.at(-1)?.bytesPerSecond).toBeGreaterThan(0)
    expect(completeEvent).toMatchObject({
      type: 'complete',
      result: {
        alreadyExists: false
      }
    })

    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('continues downloading when the progress listener disconnects', async () => {
    const tempDir = await makeTempDir('magicpot-shell-download-progress-disconnect')
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6])
    mockDownloadResponse(200, { 'content-length': String(bytes.byteLength) }, [Buffer.from(bytes)])
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const events: DownloadFileProgressEvent[] = []
    const svc = new ShellSvcImpl()
    await svc.downloadFileWithProgress(
      {
        url: 'https://example.com/model.bin',
        outputDir: tempDir,
        filename: 'model.bin'
      },
      {
        onData: (event) => {
          if (event.type === 'progress') {
            throw new Error('port closed')
          }
          events.push(event)
        }
      }
    )

    const completeEvent = events.find((event) => event.type === 'complete')
    expect(completeEvent).toMatchObject({
      type: 'complete',
      result: {
        alreadyExists: false
      }
    })
    expect(fs.readFileSync(path.join(tempDir, 'model.bin'))).toEqual(Buffer.from(bytes))

    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })

  it('does not clone custom nodes over an existing non-empty directory', async () => {
    const tempDir = await makeTempDir('magicpot-shell-git')
    const targetDir = path.join(tempDir, 'ComfyUI-Test-Node')
    await fs.promises.mkdir(targetDir)
    await fs.promises.writeFile(path.join(targetDir, 'README.md'), 'installed')

    const svc = new ShellSvcImpl()
    const result = await svc.installGitRepository({
      url: 'https://github.com/example/ComfyUI-Test-Node.git',
      outputDir: tempDir,
      directoryName: 'ComfyUI-Test-Node'
    })

    expect(result).toEqual({
      targetDir: path.resolve(targetDir),
      alreadyExists: true
    })

    await fs.promises.rm(tempDir, { recursive: true, force: true })
  })
})
