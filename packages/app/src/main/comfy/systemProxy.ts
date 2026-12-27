import { execFile } from 'node:child_process'

/**
 * The HTTP proxy that the Python of ComfyUI takes from Windows where its environment names none,
 * read as `getproxies_registry` of urllib reads it. Nothing is changed, and the address, which can
 * hold a name and a password, is never logged.
 */

export type QueryRegistry = (args: string[]) => Promise<string>

const SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

const query: QueryRegistry = (args) =>
  new Promise((resolve, reject) => {
    execFile('reg', args, { windowsHide: true, timeout: 5_000 }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout))
    )
  })

/**
 * `host:port` serves every protocol; else the parts are `protocol=address`, parted by `;`. A part
 * without `=` ends the reading, as the error that it raises in urllib does. A lone `socks=` is left
 * out: urllib hands it on as `socks4://`, which httpx does not take, relay or no relay.
 */
export const httpProxyOf = (server: string): string | undefined => {
  const all = !server.includes('=') && !server.includes(';')
  let found: string | undefined
  for (const part of (all ? `http=${server}` : server).split(';')) {
    const at = part.indexOf('=')
    if (at < 0) break
    if (part.slice(0, at) !== 'http') continue
    const address = part.slice(at + 1)
    found = address === '' || /^[^/:]+:\/\//.test(address) ? address : `http://${address}`
  }
  return found || undefined
}

export async function readSystemHttpProxy(
  run: QueryRegistry = query,
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  if (platform !== 'win32') return undefined
  try {
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(
      await run(['query', SETTINGS, '/v', 'ProxyEnable'])
    )
    if (!enabled || Number.parseInt(enabled[1] ?? '0', 16) === 0) return undefined
    const server = /^\s*ProxyServer\s+REG_(?:EXPAND_)?SZ[ \t]+(.*?)\s*$/im.exec(
      await run(['query', SETTINGS, '/v', 'ProxyServer'])
    )
    return httpProxyOf(server?.[1] ?? '')
  } catch {
    console.warn('[ModelKeys] The proxy settings of Windows could not be read; taken as none.')
    return undefined
  }
}
