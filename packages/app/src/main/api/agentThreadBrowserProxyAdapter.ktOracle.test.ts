import { createServer as createNetServer, connect as netConnect, type Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NetworkPolicy } from './agentThreadBrowserPolicy'
import { createProxyAdapterFactory } from './agentThreadBrowserProxyAdapter'
import { KT_PROXY_ORACLE } from './agentThreadBrowserProxyAdapter.ktOracle.generated'

let server: ReturnType<typeof createNetServer>
let fixturePort = 0
const sockets = new Set<Socket>()
const NL = String.fromCharCode(10)

beforeAll(async () => {
  server = createNetServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    socket.once('data', () =>
      socket.end(
        'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'
      )
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture has no port')
  fixturePort = address.port
})

afterAll(async () => {
  for (const s of sockets) s.destroy()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const send = (port: number, request: Buffer): Promise<Buffer> =>
  new Promise((resolve) => {
    const s = netConnect({ host: '127.0.0.1', port })
    const chunks: Buffer[] = []
    const done = () => {
      s.destroy()
      resolve(Buffer.concat(chunks))
    }
    s.on('data', (c) => chunks.push(c))
    s.once('close', done)
    s.once('error', done)
    setTimeout(done, 800).unref()
    s.once('connect', () => s.write(request))
  })

const parse = (raw: Buffer) => {
  const marker = raw.indexOf('\r\n\r\n')
  const head = (marker >= 0 ? raw.subarray(0, marker) : raw).toString('latin1')
  const body = (marker >= 0 ? raw.subarray(marker + 4) : Buffer.alloc(0)).toString('utf8')
  const lines = head ? head.split('\r\n') : []
  const status = Number(lines[0]?.split(' ')[1] ?? 0)
  let blockedHeader: string | null = null
  for (const line of lines.slice(1)) {
    const [k, ...rest] = line.split(':')
    if (k.trim().toLowerCase() === 'x-kt-browser-blocked') blockedHeader = rest.join(':').trim()
  }
  return { status, blockedHeader, body }
}

const CONTROL_DIFFS = ['control_tab', 'control_x01']
const CONNECT_DIFFS = ['connect_leading_zero_port', 'connect_empty_host']
const HOST_MISMATCH_DIFFS = ['http_port_65535_host_mismatch', 'http_host_mismatch']
const SLASH_DIFFS = ['connect_slash_host']
const KNOWN_DIFF_NAMES = [
  ...CONTROL_DIFFS,
  ...CONNECT_DIFFS,
  ...HOST_MISMATCH_DIFFS,
  ...SLASH_DIFFS
]
const KNOWN_DIFFS = new Set(KNOWN_DIFF_NAMES)

const requireCase = (name: string) => {
  const found = KT_PROXY_ORACLE.find((c) => c.name === name)
  if (found === undefined) throw new Error(`oracle case missing: ${name}`)
  return found
}

const runCase = async (expected: ReturnType<typeof requireCase>) => {
  const proxy = createProxyAdapterFactory({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    dial: () => netConnect({ host: '127.0.0.1', port: fixturePort }),
    recheck: () => () => undefined
  })(new NetworkPolicy({ blockHosts: ['example.com'] }))
  await proxy.start()
  const raw = await send(proxy.port, Buffer.from(expected.request, 'latin1'))
  const actual = parse(raw)
  const records = proxy.since(0).map((r) => ({
    host: r.host,
    port: r.port,
    method: r.method,
    blocked: r.blocked,
    code: r.code,
    address: r.address
  }))
  await proxy.close()
  return { actual, records }
}

const comparisonCases = KT_PROXY_ORACLE.filter((c) => !KNOWN_DIFFS.has(c.name)).map((c) => ({
  name: c.name,
  expected: c
}))

describe('B6b-4 KT oracle comparison', () => {
  it.each(comparisonCases)('$name', async ({ expected }) => {
    const { actual, records } = await runCase(expected)
    expect(actual.status).toBe(expected.status)
    expect(actual.blockedHeader).toBe(expected.blockedHeader)
    expect(actual.body).toBe(expected.body)
    expect(records).toEqual(expected.records)
  })

  it.each(CONTROL_DIFFS)('KNOWN-DIFF control chars %s (D-control-char)', async (name) => {
    const { actual, records } = await runCase(requireCase(name))
    expect(actual.status).toBe(400)
    expect(actual.blockedHeader).toBe('malformed')
    expect(actual.body).toBe('the URL cannot be parsed' + NL)
    expect(records).toEqual([])
  })

  it('KNOWN-DIFF D-connect-strict connect_leading_zero_port', async () => {
    const { actual, records } = await runCase(requireCase('connect_leading_zero_port'))
    expect(actual.status).toBe(400)
    expect(actual.blockedHeader).toBe('malformed')
    expect(actual.body).toBe('malformed CONNECT port' + NL)
    expect(records).toEqual([])
  })

  it('KNOWN-DIFF D-connect-host connect_empty_host', async () => {
    const expected = requireCase('connect_empty_host')
    const { actual, records } = await runCase(expected)
    expect(actual.status).toBe(expected.status)
    expect(actual.blockedHeader).toBe(expected.blockedHeader)
    expect(actual.body).toBe(expected.body)
    expect(records).toEqual([])
  })

  it.each(SLASH_DIFFS)('KNOWN-DIFF D-connect-slash-host %s', async (name) => {
    const { actual, records } = await runCase(requireCase(name))
    expect(actual.status).toBe(400)
    expect(actual.blockedHeader).toBe('malformed')
    expect(actual.body).toBe('malformed CONNECT port' + NL)
    expect(records).toEqual([])
  })

  it.each(HOST_MISMATCH_DIFFS)('KNOWN-DIFF D-host-mismatch %s', async (name) => {
    const { actual, records } = await runCase(requireCase(name))
    expect(actual.status).toBe(400)
    expect(actual.blockedHeader).toBe('malformed')
    expect(actual.body).toBe('the URL cannot be parsed' + NL)
    expect(records).toEqual([])
  })

  it('every KNOWN_DIFF exists in oracle and has a known-diff test', () => {
    expect(KNOWN_DIFF_NAMES.slice().sort()).toEqual(
      [...CONTROL_DIFFS, ...CONNECT_DIFFS, ...HOST_MISMATCH_DIFFS, ...SLASH_DIFFS].sort()
    )
    for (const name of KNOWN_DIFFS) expect(KT_PROXY_ORACLE.some((c) => c.name === name)).toBe(true)
    expect(KNOWN_DIFFS.size).toBe(KNOWN_DIFF_NAMES.length)
  })
})
