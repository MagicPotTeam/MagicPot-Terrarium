import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { getSystemErrorMap } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callRustHost, nodeErrorFromDetail, type NodeThrownError } from './errors'
import {
  RustHostLostError,
  RustHostMethodError,
  RustHostUnavailableError,
  type RustHostClient
} from './types'

// The reference errors come from the real file system of this machine.
vi.unmock('node:fs')
vi.unmock('node:fs/promises')

let tempDir: string
beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'magicpot-rust-host-errors-'))
})
afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true })
})

type Errno = NodeJS.ErrnoException & { dest?: string | Buffer }

const pick = (error: Errno) => ({
  message: error.message,
  code: error.code,
  errno: error.errno,
  syscall: error.syscall,
  path: error.path,
  dest: error.dest
})

describe('nodeErrorFromDetail', () => {
  it('is the error Node throws for the same failed call, field by field', async () => {
    const from = path.join(tempDir, 'missing-a')
    const to = path.join(tempDir, 'missing-b')
    let reference: Errno
    try {
      await fs.rename(from, to)
    } catch (error) {
      reference = error as Errno
    }
    const built = nodeErrorFromDetail({
      kind: 'io',
      code: reference!.code!,
      syscall: 'rename',
      path: from,
      dest: to
    }) as Errno
    expect(pick(built)).toEqual(pick(reference!))
    expect(built).toBeInstanceOf(Error)
    expect(built.name).toBe('Error')
  })

  it.each([
    ['ENOENT', 'open', 'scandir'],
    ['EEXIST', 'mkdir', undefined],
    ['EPERM', 'unlink', 'rmdir'],
    ['EBUSY', 'open', undefined],
    ['ENOTEMPTY', 'rmdir', undefined]
  ])('uses the errno and description Node has for %s on this platform', (code, first, second) => {
    for (const syscall of [first, second]) {
      if (!syscall) continue
      const built = nodeErrorFromDetail({
        kind: 'io',
        code,
        syscall,
        path: 'C:\\some\\file'
      }) as Errno
      const entry = [...getSystemErrorMap()].find(([, [name]]) => name === code)!
      expect(built.errno).toBe(entry[0])
      expect(built.message).toBe(`${code}: ${entry[1][1]}, ${syscall} 'C:\\some\\file'`)
      expect(built).toMatchObject({ code, syscall, path: 'C:\\some\\file' })
      expect('dest' in built).toBe(false)
    }
  })

  it('reports no path when the host sends an empty one', () => {
    const built = nodeErrorFromDetail({
      kind: 'io',
      code: 'EIO',
      syscall: 'read',
      path: ''
    }) as Errno
    const entry = [...getSystemErrorMap()].find(([, [name]]) => name === 'EIO')!
    expect(built.message).toBe(`EIO: ${entry[1][1]}, read`)
    expect('path' in built).toBe(false)
    expect('dest' in built).toBe(false)
    expect(built).toMatchObject({ code: 'EIO', syscall: 'read', errno: entry[0] })
  })

  it('gives a code Node does not know no errno and an unknown description', () => {
    const built = nodeErrorFromDetail({
      kind: 'io',
      code: 'ESOMETHINGNEW',
      syscall: 'open',
      path: 'x'
    }) as Errno
    expect(built.message).toBe("ESOMETHINGNEW: unknown error, open 'x'")
    expect(built.errno).toBeUndefined()
    expect(built).toMatchObject({ code: 'ESOMETHINGNEW', syscall: 'open', path: 'x' })
  })

  it('is a plain Error for a message, and nothing for the other kinds', () => {
    const message = nodeErrorFromDetail({ kind: 'message', message: 'QApp a/b not found' })
    expect(message).toBeInstanceOf(Error)
    expect(message).toEqual(new Error('QApp a/b not found'))
    expect(nodeErrorFromDetail({ kind: 'unsupported', message: 'x' })).toBeUndefined()
    expect(nodeErrorFromDetail({ kind: 'too-large' })).toBeUndefined()
    expect(nodeErrorFromDetail({ kind: 'bad-request', message: 'x' })).toBeUndefined()
  })

  it('is a plain Error for a thrown answer, with only the fields the host sent', () => {
    const bare = nodeErrorFromDetail({ kind: 'thrown', message: 'boom' }) as NodeThrownError
    expect(bare).toEqual(new Error('boom'))
    expect(bare.name).toBe('Error')
    expect('code' in bare).toBe(false)
    expect('errno' in bare).toBe(false)
    // A class name, a code and an errno (negative for zlib) come through as they are.
    const full = nodeErrorFromDetail({
      kind: 'thrown',
      message: 'boom',
      name: 'SafeZipError',
      code: 'EZ',
      errno: -3
    }) as NodeThrownError
    expect(full).toBeInstanceOf(Error)
    expect(full.message).toBe('boom')
    expect(full).toMatchObject({ name: 'SafeZipError', code: 'EZ', errno: -3 })
    expect(String(full)).toBe('SafeZipError: boom')
    // The real class is for the service to build; this is what everyone else sees.
    expect(full).not.toBeInstanceOf(RustHostMethodError)
  })
})

describe('callRustHost', () => {
  const clientOf = (outcome: () => Promise<unknown>): RustHostClient => ({ call: outcome })

  it('answers with the value of the client', async () => {
    const onPart = vi.fn()
    const call = vi.fn(async () => ({ ok: 1 }))
    await expect(callRustHost(clientOf(call), 'qapp.list', { a: 1 }, onPart)).resolves.toEqual({
      ok: 1
    })
    expect(call).toHaveBeenCalledWith('qapp.list', { a: 1 }, onPart)
  })

  it('throws the error of an io, message or thrown answer as the old implementation would', async () => {
    const entry = [...getSystemErrorMap()].find(([, [name]]) => name === 'ENOENT')!
    const io = callRustHost(
      clientOf(() =>
        Promise.reject(
          new RustHostMethodError({ kind: 'io', code: 'ENOENT', syscall: 'open', path: 'a' })
        )
      ),
      'x.y',
      {}
    )
    await expect(io).rejects.toMatchObject({
      message: `ENOENT: ${entry[1][1]}, open 'a'`,
      code: 'ENOENT',
      errno: entry[0],
      syscall: 'open',
      path: 'a'
    })
    await expect(
      callRustHost(
        clientOf(() =>
          Promise.reject(new RustHostMethodError({ kind: 'message', message: 'nope' }))
        ),
        'x.y',
        {}
      )
    ).rejects.toThrow('nope')
    const thrown = await callRustHost(
      clientOf(() =>
        Promise.reject(
          new RustHostMethodError({
            kind: 'thrown',
            message: 'bad zip',
            name: 'SafeZipError',
            code: 'EZ'
          })
        )
      ),
      'x.y',
      {}
    ).catch((error: unknown) => error)
    expect(thrown).toMatchObject({ name: 'SafeZipError', message: 'bad zip', code: 'EZ' })
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).not.toBeInstanceOf(RustHostMethodError)
  })

  it('leaves the other details and the three host errors to the caller', async () => {
    const unsupported = new RustHostMethodError({ kind: 'unsupported', message: 'x' })
    const lost = new RustHostLostError()
    const unavailable = new RustHostUnavailableError('not-found')
    for (const error of [unsupported, lost, unavailable]) {
      await expect(
        callRustHost(
          clientOf(() => Promise.reject(error)),
          'x.y',
          {}
        )
      ).rejects.toBe(error)
    }
    const plain = new Error('not JSON')
    await expect(
      callRustHost(
        clientOf(() => Promise.reject(plain)),
        'x.y',
        {}
      )
    ).rejects.toBe(plain)
  })
})
