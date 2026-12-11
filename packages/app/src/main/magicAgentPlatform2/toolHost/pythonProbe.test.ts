import { describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ exec: vi.fn(), read: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: h.exec }))
vi.mock('node:fs/promises', () => ({
  realpath: async (file: string) => file,
  lstat: async () => ({ isFile: () => true, isSymbolicLink: () => false }),
  readFile: h.read
}))
import { probePythonInterpreter } from './python'

describe('asynchronous Python provenance probe', () => {
  it('returns before the child finishes and hashes its executable asynchronously', async () => {
    let done!: (error: null, stdout: string) => void
    h.exec.mockImplementation((_exe, _args, _opts, callback) => {
      done = callback
    })
    h.read.mockResolvedValue(Buffer.from('interpreter'))
    const pending = probePythonInterpreter('C:/trusted/python.exe')
    await vi.waitFor(() => expect(h.exec).toHaveBeenCalledOnce())
    expect(h.read).not.toHaveBeenCalled()
    done(null, JSON.stringify({ implementation: 'CPython', version: '3.12.1', platform: 'win32' }))
    expect(await pending).toMatchObject({
      implementation: 'CPython',
      version: '3.12.1',
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/)
    })
    expect(h.exec.mock.calls[0][2]).toMatchObject({ shell: false, timeout: 5000 })
  })
})
