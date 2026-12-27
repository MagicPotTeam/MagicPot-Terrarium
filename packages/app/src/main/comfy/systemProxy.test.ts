import { describe, expect, it, vi } from 'vitest'
import { httpProxyOf, readSystemHttpProxy } from './systemProxy'

const line = (name: string, type: string, value: string): string =>
  `\r\nHKEY_CURRENT_USER\\Software\\X\r\n    ${name}    ${type}    ${value}\r\n\r\n`

const registry = (enabled: string, server: string) =>
  vi.fn(async (args: string[]) =>
    args[3] === 'ProxyEnable'
      ? line('ProxyEnable', 'REG_DWORD', enabled)
      : line('ProxyServer', 'REG_SZ', server)
  )

describe('the HTTP proxy that Python takes from Windows', () => {
  it.each([
    ['proxy.test:8080', 'http://proxy.test:8080'],
    ['http://proxy.test:8080', 'http://proxy.test:8080'],
    ['https://proxy.test:8443', 'https://proxy.test:8443'],
    ['http=a.test:1;https=b.test:2', 'http://a.test:1'],
    ['https=b.test:2;http=a.test:1;', 'http://a.test:1'],
    ['https=b.test:2', undefined],
    ['socks=c.test:3', undefined],
    ['https=b.test:2;junk;http=a.test:1', undefined],
    ['', undefined]
  ])('reads %j', (server, proxy) => {
    expect(httpProxyOf(server)).toBe(proxy)
  })

  it('reads the two values of the Internet Settings, and no other', async () => {
    const run = registry('0x1', 'proxy.test:8080')
    expect(await readSystemHttpProxy(run, 'win32')).toBe('http://proxy.test:8080')
    const settings = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ['query', settings, '/v', 'ProxyEnable'],
      ['query', settings, '/v', 'ProxyServer']
    ])
  })

  it('finds none where the proxy is off, and asks no further', async () => {
    const run = registry('0x0', 'proxy.test:8080')
    expect(await readSystemHttpProxy(run, 'win32')).toBeUndefined()
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('reads nothing elsewhere than on Windows', async () => {
    const run = registry('0x1', 'proxy.test:8080')
    expect(await readSystemHttpProxy(run, 'linux')).toBeUndefined()
    expect(run).not.toHaveBeenCalled()
  })

  it('takes a failed reading for no proxy, and logs no address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const run = vi.fn(async (): Promise<string> => {
      throw new Error('denied http://name:word@proxy.test')
    })
    expect(await readSystemHttpProxy(run, 'win32')).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('proxy.test')
    warn.mockRestore()
  })
})
