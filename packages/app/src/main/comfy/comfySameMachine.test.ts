import http from 'node:http'
import os from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSameMachineCheck, isSameMachine, SystemStatsWithheld } from './comfySameMachine'

const here = { memory: os.totalmem(), platform: process.platform }
const stats = (system: Record<string, unknown> = {}) => ({
  system: { os: here.platform, ram_total: here.memory, ...system }
})

describe('whether ComfyUI runs on this computer', () => {
  it('yes: same system and memory, also as older versions name the system', () => {
    const windows = { memory: 1000, platform: 'win32' }
    for (const name of ['win32', 'nt'])
      expect(isSameMachine({ system: { os: name, ram_total: 1000 } }, windows)).toBe(true)
    const linux = { memory: 1000, platform: 'linux' }
    for (const name of ['linux', 'posix'])
      expect(isSameMachine({ system: { os: name, ram_total: 1000 } }, linux)).toBe(true)
    expect(isSameMachine(stats())).toBe(true)
  })

  it.each([
    ['other memory, as a tunnel to another computer', stats({ ram_total: here.memory - 4096 })],
    ['another system, as WSL or a container', stats({ os: 'sunos' })],
    ['no memory', stats({ ram_total: undefined })],
    ['memory as text', stats({ ram_total: String(here.memory) })],
    ['no system', {}],
    ['nothing', null],
    ['a page', '<html>']
  ])('no: %s', (_name, answer) => expect(isSameMachine(answer)).toBe(false))

  const url = 'http://127.0.0.1:8188'

  it('asks once a minute, and again when told to', async () => {
    let time = 0
    const read = vi.fn(async () => stats())
    const machine = createSameMachineCheck({ stats: read, now: () => time })
    expect(await machine.check(url)).toBe('here')
    expect(await machine.check(`${url}/`)).toBe('here')
    time = 59_999
    await machine.check(url)
    expect(read).toHaveBeenCalledTimes(1)
    time = 60_000
    await machine.check(url)
    expect(read).toHaveBeenCalledTimes(2)
    machine.forget(`${url}/`)
    await machine.check(url)
    expect(read).toHaveBeenCalledTimes(3)
    machine.forget()
    await machine.check(url)
    expect(read).toHaveBeenCalledTimes(4)
    await machine.check('http://127.0.0.1:8189')
    expect(read).toHaveBeenCalledTimes(5)
  })

  it('says elsewhere of what answers and does not match, and remembers it', async () => {
    const read = vi.fn(async () => stats({ os: 'sunos' }))
    const machine = createSameMachineCheck({ stats: read })
    expect(await machine.check(url)).toBe('elsewhere')
    expect(await machine.check(url)).toBe('elsewhere')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('tries once more, and waits longer, when the answer cannot be read', async () => {
    const read = vi.fn(async (_url: string, _timeout: number): Promise<unknown> => stats())
    read.mockRejectedValueOnce(new Error('busy'))
    const machine = createSameMachineCheck({ stats: read })
    expect(await machine.check(url)).toBe('here')
    expect(read.mock.calls).toEqual([
      [url, 5_000],
      [url, 15_000]
    ])
  })

  it('keeps to "here" for a busy ComfyUI, until contact was lost', async () => {
    let time = 0
    let busy = false
    const read = vi.fn(async (): Promise<unknown> => {
      if (busy) throw new Error('busy')
      return stats()
    })
    const machine = createSameMachineCheck({ stats: read, now: () => time })
    expect(await machine.check(url)).toBe('here')
    busy = true
    time = 3_600_000
    expect(await machine.check(url)).toBe('here')
    // Nothing was learned, so it is asked again the next time.
    expect(await machine.check(url)).toBe('here')
    expect(read).toHaveBeenCalledTimes(5)
    machine.forget(url)
    expect(await machine.check(url)).toBe('unknown')
  })

  it.each([
    ['was never read', undefined],
    ['was last seen elsewhere', stats({ os: 'sunos' })]
  ])('says unknown of what cannot be read and %s', async (_name, first) => {
    let time = 0
    const read = vi.fn(async (): Promise<unknown> => {
      throw new Error('refused')
    })
    if (first !== undefined) read.mockResolvedValueOnce(first)
    const machine = createSameMachineCheck({ stats: read, now: () => time })
    if (first !== undefined) await machine.check(url)
    time = 60_000
    expect(await machine.check(url)).toBe('unknown')
  })

  it('remembers for a minute that it was not told, also over an earlier "here"', async () => {
    let time = 0
    const read = vi.fn(async (): Promise<unknown> => stats())
    const machine = createSameMachineCheck({ stats: read, now: () => time })
    expect(await machine.check(url)).toBe('here')
    read.mockRejectedValue(new SystemStatsWithheld('system_stats: 401'))
    time = 60_000
    expect(await machine.check(url)).toBe('untold')
    expect(await machine.check(url)).toBe('untold')
    expect(read).toHaveBeenCalledTimes(2)
    // And it does not make a busy one count as here again.
    read.mockRejectedValue(new Error('busy'))
    time = 120_000
    expect(await machine.check(url)).toBe('unknown')
  })

  const servers: http.Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections()
      server.close()
    }
  })

  it.each([
    [200, '', 'here', 1],
    [200, '/comfy', 'here', 1],
    [401, '', 'untold', 1],
    [403, '', 'untold', 1],
    [404, '', 'untold', 1],
    [307, '', 'untold', 1],
    [408, '', 'unknown', 2],
    [425, '', 'unknown', 2],
    [429, '', 'unknown', 2],
    [500, '', 'unknown', 2],
    [503, '', 'unknown', 2]
  ] as const)(
    'reads /system_stats itself (status %i, under %j)',
    async (status, under, where, times) => {
      const asked: string[] = []
      const server = http.createServer((request, response) => {
        asked.push(request.url!)
        response.writeHead(status, { location: '/elsewhere' })
        response.end(JSON.stringify(stats()))
      })
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const address = server.address() as { port: number }
      const machine = createSameMachineCheck()
      expect(await machine.check(`http://127.0.0.1:${address.port}${under}`)).toBe(where)
      expect(asked).toEqual(Array(times).fill(`${under}/system_stats`))
    }
  )
})
