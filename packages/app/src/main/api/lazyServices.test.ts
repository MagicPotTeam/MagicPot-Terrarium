import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerStreaming } from '@shared/api/apiUtils/streaming'
import { getIpcInvocationOrigin } from '@shared/api/createServer/ipcInvocationOrigin'
import { registerIpcServer } from '@shared/api/createServer/registerIpcServer'
import { createLazyServices } from './lazyServices'

const h = vi.hoisted(() => ({ handle: vi.fn(), on: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: h, MessagePortMain: class {} }))
afterEach(() => {
  vi.restoreAllMocks()
  h.handle.mockClear()
  h.on.mockClear()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('lazy service IPC stubs', () => {
  it('registers everything without loading; validates first; single-flights and preserves this/origin', async () => {
    const loading = deferred<{
      ping: (req: { value: string }, invocation?: unknown) => Promise<{ value: string }>
    }>()
    const load = vi.fn(() => loading.promise)
    const definition = {
      svc: {
        ping: {
          type: 'unary' as const,
          request: (input: unknown) => {
            if (!(input as { value?: string })?.value) throw new Error('invalid')
            return input as { value: string }
          }
        }
      }
    }
    const registry = createLazyServices<{ svc: Awaited<typeof loading.promise> }>(definition, {
      svc: load
    })
    registerIpcServer(definition, registry.api)
    expect(load).not.toHaveBeenCalled()
    const handler = h.handle.mock.calls[0][1]
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(handler({}, {})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(load).not.toHaveBeenCalled()
    const sender = new EventEmitter(),
      frame = { url: 'file:///app/index.html', parent: null }
    const event = { sender, senderFrame: frame }
    const first = handler(event, { value: 'first' }),
      second = handler(event, { value: 'second' })
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledOnce()
    const implementation = {
      async ping(req: { value: string }, invocation?: unknown) {
        expect(this).toBe(implementation)
        expect(getIpcInvocationOrigin(invocation as never)).toEqual({ sender, frame })
        return req
      }
    }
    loading.resolve(implementation)
    await expect(first).resolves.toEqual({ value: 'first' })
    await expect(second).resolves.toEqual({ value: 'second' })
    expect(load).toHaveBeenCalledOnce()
    expect(Object.keys(registry.api.svc)).toEqual(['ping'])
  })

  it('retains a rejected factory and the original service-error envelope', async () => {
    const error = Object.assign(new Error('cannot load'), { code: 'LOAD_FAILED' })
    const load = vi.fn(async () => {
      throw error
    })
    const definition = {
      svc: { ping: { type: 'unary' as const, ipcResult: 'service-error' as const } }
    }
    const registry = createLazyServices<{ svc: { ping(): Promise<void> } }>(definition, {
      svc: load
    })
    registerIpcServer(definition, registry.api)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const handler = h.handle.mock.calls[0][1]
    for (let i = 0; i < 2; i++)
      await expect(handler({}, {})).resolves.toEqual({
        ok: false,
        error: { message: 'cannot load', code: 'LOAD_FAILED' }
      })
    expect(load).toHaveBeenCalledOnce()
  })

  it('rechecks shutdown admission after first-load completion', async () => {
    const loading = deferred<{ ping(): Promise<void> }>(),
      ping = vi.fn(async () => {})
    let quitting = false
    const registry = createLazyServices<{ svc: Awaited<typeof loading.promise> }>(
      { svc: { ping: { type: 'unary' } } },
      { svc: () => loading.promise },
      async () => {
        if (quitting) throw new Error('shutting down')
      }
    )
    const pending = registry.api.svc.ping()
    await Promise.resolve()
    quitting = true
    loading.resolve({ ping })
    await expect(pending).rejects.toThrow('shutting down')
    expect(ping).not.toHaveBeenCalled()
  })

  it('keeps streaming cancellation active while loading', async () => {
    type Service = { watch(req: object, stream: ServerStreaming<string>): Promise<void> }
    const loading = deferred<Service>()
    const definition = { svc: { watch: { type: 'serverStreaming' as const } } }
    const load = vi.fn(() => loading.promise)
    registerIpcServer(
      definition,
      createLazyServices<{ svc: Service }>(definition, { svc: load }).api
    )
    const port = Object.assign(new EventEmitter(), {
      postMessage: vi.fn(),
      start: vi.fn(),
      close: vi.fn()
    })
    const pending = h.on.mock.calls[0][1]({ ports: [port], sender: new EventEmitter() }, {})
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    port.emit('close')
    const watch = vi.fn(async (_req, stream: ServerStreaming<string>) => stream.onData('late'))
    loading.resolve({ watch })
    await pending
    expect(watch).not.toHaveBeenCalled()
    expect(port.postMessage).not.toHaveBeenCalled()
    expect(port.close).toHaveBeenCalledOnce()
  })
})
