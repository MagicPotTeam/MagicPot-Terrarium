import { describe, expect, it, vi } from 'vitest'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
import * as fsSync from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { NetworkPolicy } from './agentThreadBrowserPolicy'
import {
  createProductionCpuPool,
  createProductionProfiles,
  createProductionProxyStack,
  makeProductionLauncherFactory,
  productionLogBase
} from './agentThreadBrowserProductionDeps'

const noopLogger = { debug: () => undefined, warning: () => undefined }
const PIPE = String.raw`\\.\pipe\magicpot-browser-` + 'a'.repeat(32)
const childEnv = () => ({
  pipe: PIPE,
  nonce: 'b'.repeat(64),
  profile: path.join(process.cwd(), 'unused-profile'),
  completionNonce: 'c'.repeat(64)
})

describe('production launcher factory', () => {
  it('creates a fresh launcher per call and fails closed without spawning when the helper is null', () => {
    const factory = makeProductionLauncherFactory({
      helper: null,
      execPath: process.execPath,
      packaged: false,
      appRoot: process.cwd()
    })
    const first = factory({ requestGracefulClose: () => undefined })
    const second = factory({ requestGracefulClose: () => undefined })
    expect(first).not.toBe(second)
    expect(typeof first.launch).toBe('function')
    expect(() => first.launch(childEnv())).toThrow('Browser helper resolution is unavailable.')
  })
})

describe('production proxy stack', () => {
  it('starts a loopback proxy, registers its record source, and unregisters on close', async () => {
    const { registry, proxyFactory } = createProductionProxyStack()
    const proxy = proxyFactory(new NetworkPolicy())
    await proxy.start()
    try {
      const source = registry.proxyRecords(proxy.url)
      expect(source).toBeDefined()
      if (source === undefined) return
      expect(source.since(source.mark())).toEqual([])
      expect(Object.keys(source)).toEqual(['mark', 'since'])
    } finally {
      await proxy.close()
    }
    expect(registry.proxyRecords(proxy.url)).toBeUndefined()
  })
})

describe('production managed profiles', () => {
  it('creates the profile under <userData>/browser-profiles, writes the marker, and deletes on release', async () => {
    const base = process.env.TEMP ?? os.tmpdir()
    fsSync.mkdirSync(base, { recursive: true })
    const userData = fsSync.mkdtempSync(path.join(base, 'prod-profiles-'))
    try {
      const profiles = createProductionProfiles({ userDataDir: userData, logger: noopLogger })
      const lease = await profiles.prepareProfile()
      expect(path.dirname(lease.dir)).toBe(path.join(userData, 'browser-profiles'))
      const marker = JSON.parse(
        fsSync.readFileSync(path.join(lease.dir, '.magicpot-browser-profile'), 'utf8')
      )
      expect(marker).toEqual({ v: 1, pid: process.pid })
      lease.release()
      await profiles.settled()
      expect(fsSync.existsSync(lease.dir)).toBe(false)
    } finally {
      fsSync.rmSync(userData, { recursive: true, force: true })
    }
  })
})

describe('production cpu pool holder', () => {
  it('creates lazily, shares one pool, and keeps terminate idempotent', async () => {
    const location = {
      isPackaged: false,
      appPath: path.join(process.cwd(), 'app'),
      resourcesPath: path.join(process.cwd(), 'resources')
    }
    const beforeGet = createProductionCpuPool(location)
    await beforeGet.terminate()
    await beforeGet.terminate()
    expect(() => beforeGet.get()).toThrow('the shared CPU pool is closed')

    const holder = createProductionCpuPool(location)
    const first = holder.get()
    expect(holder.get()).toBe(first)
    const terminateA = holder.terminate()
    const terminateB = holder.terminate()
    expect(terminateB).toBe(terminateA)
    await Promise.all([terminateA, terminateB])
  })
})

describe('production log base', () => {
  it('forwards debug and warn to console', () => {
    const debugSpy = vi.spyOn(console, 'debug')
    const warnSpy = vi.spyOn(console, 'warn')
    try {
      productionLogBase.debug('debug-message')
      productionLogBase.warn('warn-message')
      expect(debugSpy).toHaveBeenCalledWith('debug-message')
      expect(warnSpy).toHaveBeenCalledWith('warn-message')
    } finally {
      debugSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })
})
