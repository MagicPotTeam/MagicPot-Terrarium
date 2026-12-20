import { describe, expect, it, vi } from 'vitest'
vi.unmock('node:fs')
vi.unmock('node:fs/promises')
import * as fsSync from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { BrowserOptions } from './agentThreadBrowserOptions'
import { DriverDisconnectedError } from './agentThreadBrowserErrors'
import type { SessionProxy } from './agentThreadBrowserSessionTypes'
import type { ProxyFactory } from './agentThreadBrowserSessionLifecycle'
import type { ProxyRecordRegistry } from './agentThreadBrowserProxyRegistry'
import * as productionDeps from './agentThreadBrowserProductionDeps'
import * as remoteLaunch from './agentThreadBrowserRemoteLaunch'
import {
  createAgentThreadBrowserRuntime,
  type AgentThreadBrowserRuntime
} from './agentThreadBrowserRuntime'

const tempDir = (): string => {
  const base = process.env.TEMP ?? os.tmpdir()
  fsSync.mkdirSync(base, { recursive: true })
  return fsSync.mkdtempSync(path.join(base, 'runtime-b5b-'))
}

const inputFor = (userDataDir: string) => ({
  userDataDir,
  execPath: process.execPath,
  packaged: false,
  appRoot: process.cwd(),
  cpuWorker: {
    isPackaged: false,
    appPath: process.cwd(),
    resourcesPath: path.join(process.cwd(), 'resources')
  },
  helper: null,
  downloadsDirFor: (threadId: string) => path.join(userDataDir, 'downloads', threadId),
  externalCheckFor: () => () => null,
  writeCheckFor: () => () => null
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const waitUntil = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil timed out')
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
}

describe('agent thread browser runtime', () => {
  it('fails the full launch chain with helper=null, cleans profile and proxy registration, and disposes in time', async () => {
    const userData = tempDir()
    const realCreateStack = productionDeps.createProductionProxyStack
    let capturedRegistry: ProxyRecordRegistry | undefined
    let capturedUrl: string | undefined
    const stackSpy = vi
      .spyOn(productionDeps, 'createProductionProxyStack')
      .mockImplementation(() => {
        const stack = realCreateStack()
        capturedRegistry = stack.registry
        const proxyFactory: ProxyFactory = (policy) => {
          const proxy = stack.proxyFactory(policy)
          const wrapped: SessionProxy = {
            get url(): string {
              return proxy.url
            },
            get port(): number {
              return proxy.port
            },
            async start(options): Promise<void> {
              await proxy.start(options)
              capturedUrl = proxy.url
            },
            close: () => proxy.close(),
            mark: () => proxy.mark(),
            since: (mark) => proxy.since(mark),
            drainBlocked: () => proxy.drainBlocked(),
            forgetBlocked: (records) => proxy.forgetBlocked(records),
            dropConnections: () => proxy.dropConnections(),
            rejudge: () => proxy.rejudge()
          }
          return wrapped
        }
        return { registry: stack.registry, proxyFactory }
      })
    let runtime: AgentThreadBrowserRuntime | null = null
    try {
      runtime = createAgentThreadBrowserRuntime(inputFor(userData))
      const session = await runtime.manager.acquire('thread-fail', BrowserOptions.fromMapping({}))
      const error = await session.snapshot().catch((e) => e)
      expect(error).toBeInstanceOf(Error)
      if (error instanceof Error) {
        expect(error.message).toBe(
          'the browser failed to start (tried bundled chromium: browser process could not start)'
        )
      }
      const profilesRoot = path.join(userData, 'browser-profiles')
      await waitUntil(() => {
        if (!fsSync.existsSync(profilesRoot)) return true
        return fsSync.readdirSync(profilesRoot).every((name) => !UUID_RE.test(name))
      })
      expect(capturedRegistry).toBeDefined()
      expect(capturedUrl).toBeDefined()
      if (capturedRegistry !== undefined && capturedUrl !== undefined) {
        expect(capturedRegistry.proxyRecords(capturedUrl)).toBeUndefined()
      }
      const started = Date.now()
      const firstDispose = runtime.dispose()
      const secondDispose = runtime.dispose()
      expect(secondDispose).toBe(firstDispose)
      await firstDispose
      expect(Date.now() - started).toBeLessThan(5000)
      runtime = null
    } finally {
      stackSpy.mockRestore()
      if (runtime !== null) await runtime.dispose()
      fsSync.rmSync(userData, { recursive: true, force: true })
    }
  })

  it('creates one remote driver per session and both start without a downscaler', async () => {
    const userData = tempDir()
    const runtime = createAgentThreadBrowserRuntime(inputFor(userData))
    try {
      const spy = vi.spyOn(remoteLaunch, 'createRemoteSessionDriver')
      try {
        const first = await runtime.manager.acquire('t1', BrowserOptions.fromMapping({}))
        const second = await runtime.manager.acquire('t2', BrowserOptions.fromMapping({}))
        expect(spy).toHaveBeenCalledTimes(2)
        expect(first).not.toBe(second)
        const error1 = await first.cpuOffload
          .downscale(new Uint8Array([1]), 1)
          .catch((error) => error)
        const error2 = await second.cpuOffload
          .downscale(new Uint8Array([1]), 1)
          .catch((error) => error)
        expect(error1).toBeInstanceOf(DriverDisconnectedError)
        expect(error2).toBeInstanceOf(DriverDisconnectedError)
      } finally {
        spy.mockRestore()
      }
    } finally {
      await runtime.dispose()
      fsSync.rmSync(userData, { recursive: true, force: true })
    }
  })

  it('rejects acquire after dispose with the fixed message', async () => {
    const userData = tempDir()
    const runtime = createAgentThreadBrowserRuntime(inputFor(userData))
    try {
      await runtime.dispose()
      await expect(runtime.manager.acquire('t1', BrowserOptions.fromMapping({}))).rejects.toThrow(
        'the browser manager is disposed'
      )
    } finally {
      fsSync.rmSync(userData, { recursive: true, force: true })
    }
  })
})
