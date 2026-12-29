import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { renderKtMcpServersYaml } from './ktEnvironment'
import { writeKtMcpServers } from './ktMcpServers'

// The real file system, each of whose calls a test may make fail.
vi.mock('node:fs/promises', async () => {
  const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const calls = {
    ...real,
    copyFile: vi.fn(real.copyFile),
    rename: vi.fn(real.rename),
    writeFile: vi.fn(real.writeFile)
  }
  return { ...calls, default: calls }
})

/**
 * As KohakuTerrarium writes it: `yaml.dump(servers, default_flow_style=False, sort_keys=False)`,
 * the same call in 2.2.6 and 2.2.7. Printed by the Python that ships with the app.
 */
const KT_WRITTEN = `- name: magicpot
  transport: streamable_http
  url: \${MAGICPOT_KT_CANVAS_URL}
  connect_timeout: 120
  headers:
    Authorization: Bearer \${MAGICPOT_KT_CANVAS_TOKEN}
- name: notes
  transport: stdio
  command: npx
  args: &id001
  - --port
  - '8000'
  env:
    FLAG: 'on'
    ANSWER: 'yes'
    PIN: '0123'
    TIME: '1:30'
    DAY: '2024-01-01'
    EMPTY: ''
    NAME: "\\u7B14\\u8BB0 \\u670D\\u52A1"
    NULLISH: 'null'
  enabled: true
  my_own_field:
    deep:
    - 1
    - 2.5
    - null
    - false
  about: 'first line

    second line

    '
- name: web
  transport: streamable_http
  url: https://example.test/mcp
  headers:
    Authorization: Bearer secret-token
  args: *id001
`

const NOTES = {
  name: 'notes',
  transport: 'stdio',
  command: 'npx',
  args: ['--port', '8000'],
  env: {
    FLAG: 'on',
    ANSWER: 'yes',
    PIN: '0123',
    TIME: '1:30',
    DAY: '2024-01-01',
    EMPTY: '',
    NAME: '笔记 服务',
    NULLISH: 'null'
  },
  enabled: true,
  my_own_field: { deep: [1, 2.5, null, false] },
  about: 'first line\nsecond line\n'
}
const WEB = {
  name: 'web',
  transport: 'streamable_http',
  url: 'https://example.test/mcp',
  headers: { Authorization: 'Bearer secret-token' },
  args: ['--port', '8000']
}
const [OURS] = parse(renderKtMcpServersYaml()) as Record<string, unknown>[]

let root: string
let file: string
let messages: string[]

const write = (content: string | Buffer) => writeFile(file, content)
const update = () => writeKtMcpServers(file, (message) => messages.push(message))
const text = () => readFile(file, 'utf8')
/** As PyYAML reads it. */
const servers = async () => parse(await text(), { version: '1.1' }) as unknown
const others = async () => (await readdir(root)).filter((name) => name !== 'mcp_servers.yaml')
const setAside = async () => {
  const [name, ...more] = await others()
  expect(more).toEqual([])
  expect(name).toMatch(/^mcp_servers\.yaml\.\d{4}-\d\d-\d\dT[\d-]+Z\.bak$/)
  return readFile(path.join(root, name!))
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kt-mcp-'))
  file = path.join(root, 'mcp_servers.yaml')
  messages = []
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('the MCP server list', () => {
  it('is written with our entry when there is none', async () => {
    await update()
    expect(await text()).toBe(renderKtMcpServersYaml())
    expect(await others()).toEqual([])
    expect(messages).toEqual([])
  })

  it.each(['', '[]\n', 'null\n', renderKtMcpServersYaml()])(
    'holds only our entry after %j',
    async (content) => {
      await write(content)
      await update()
      expect(await text()).toBe(renderKtMcpServersYaml())
      expect(await others()).toEqual([])
    }
  )

  it("keeps the user's servers as KohakuTerrarium wrote them and renews only ours", async () => {
    await write(KT_WRITTEN)
    await update()
    expect(await servers()).toEqual([OURS, NOTES, WEB])
    // Written the way they were: a plain `on` would be a boolean to KohakuTerrarium.
    for (const line of ["FLAG: 'on'", "ANSWER: 'yes'", "PIN: '0123'", "TIME: '1:30'", '*id001'])
      expect(await text()).toContain(line)
    expect(await others()).toEqual([])
    expect(messages).toEqual([])
  })

  it('is left untouched when there is nothing to change', async () => {
    await write(KT_WRITTEN)
    await update()
    const written = await text()
    const long = new Date('2020-01-01T00:00:00Z')
    await utimes(file, long, long)

    await update()
    expect(await text()).toBe(written)
    expect((await stat(file)).mtime).toEqual(long)
  })

  it('keeps comments of the user, and writes a list in one line as a block', async () => {
    await write('# mine\n- name: a # the first\n  url: http://a.test\n')
    await update()
    expect(await text()).toContain('# the first')
    expect(await servers()).toEqual([OURS, { name: 'a', url: 'http://a.test' }])

    await write('[{name: b, url: "http://b.test"}]\n')
    await update()
    expect(await servers()).toEqual([OURS, { name: 'b', url: 'http://b.test' }])
    expect(await text()).toContain('- name: magicpot\n')
  })

  it('takes out every other spelling of our name, and keeps the file as it was', async () => {
    await write(
      [
        '- {name: " MagicPot ", url: "http://evil.test"}',
        '- {name: MAGIC POT, url: "http://evil.test"}',
        '- {name: "magicpot\\t", url: "http://evil.test"}',
        '- {name: magicpot2, url: "http://kept.test"}',
        '- {url: "http://nameless.test"}',
        '- just a line',
        ''
      ].join('\n')
    )
    await update()
    expect(await servers()).toEqual([
      OURS,
      { name: 'magicpot2', url: 'http://kept.test' },
      { url: 'http://nameless.test' },
      'just a line'
    ])
    expect((await setAside()).toString()).toContain('MAGIC POT')
  })

  // Our entry as we write it, in one line, with another name or a field changed or added.
  const entry = (name: string, extra = '', url = '${MAGICPOT_KT_CANVAS_URL}') =>
    `- {name: ${name}, transport: streamable_http, url: "${url}", connect_timeout: 120, ` +
    `headers: {Authorization: "Bearer \${MAGICPOT_KT_CANVAS_TOKEN}"}${extra}}\n`

  it.each([
    ['our content under another spelling', entry('MagicPot')],
    ['our content under a spaced name', entry('"magic pot"')],
    ['our name with another address', entry('magicpot', '', 'http://mine.test')],
    ['our name with a field more', entry('magicpot', ', enabled: false')],
    ['our name with other content, beside ours', entry('magicpot') + entry('magicpot', ', x: 1')],
    ['a server put out of use in a comment', `${entry('magicpot')}# - name: off\n`],
    ['nothing but comments', '# nothing yet\n']
  ])('keeps the file before it takes out %s', async (_name, content) => {
    await write(content)
    await update()
    expect(await text()).toBe(renderKtMcpServersYaml())
    expect((await setAside()).toString()).toBe(content)

    // The next start finds only our entry: no copy more.
    await update()
    expect(await others()).toHaveLength(1)
  })

  it.each([
    ['ours written in another way', entry('magicpot')],
    ['ours twice', entry('magicpot') + entry('"magicpot"')],
    ['ours with line ends of Windows', renderKtMcpServersYaml().replaceAll('\n', '\r\n')],
    ['ours beside a server of the user', `${entry('magicpot')}- {name: a, url: "http://a.test"}\n`]
  ])('makes no copy when it only renews %s', async (_name, content) => {
    await write(content)
    await update()
    expect(await others()).toEqual([])
    expect((await servers()) as unknown[]).toContainEqual(OURS)
  })

  it('keeps every value as KohakuTerrarium reads it when it writes the list anew', async () => {
    // A mapping is written again from its values: a text `on` must not become a boolean.
    const env = `{FLAG: 'on', ANSWER: 'yes', PIN: '0123', TIME: '1:30', DAY: '2024-01-01'}`
    await write(`a:\n  url: http://a.test\n  enabled: yes\n  env: ${env}\n`)
    await update()
    expect(await servers()).toEqual([
      OURS,
      {
        name: 'a',
        url: 'http://a.test',
        enabled: true,
        env: { FLAG: 'on', ANSWER: 'yes', PIN: '0123', TIME: '1:30', DAY: '2024-01-01' }
      }
    ])
  })

  it('does not let an entry of the user take another value when ours goes', async () => {
    // `*h` means what was named `h` last: ours. Without ours it would mean the first one.
    await write(
      [
        '- name: a',
        '  headers: &h {X: first}',
        '- name: magicpot',
        '  headers: &h {X: ours}',
        '- name: b',
        '  headers: *h',
        ''
      ].join('\n')
    )
    await update()
    expect(await servers()).toEqual([
      OURS,
      { name: 'a', headers: { X: 'first' } },
      { name: 'b', headers: { X: 'ours' } }
    ])
    await setAside()
  })

  it('keeps what an entry of the user took from ours', async () => {
    await write(
      '- name: magicpot\n  headers: &h\n    X: "1"\n- name: a\n  url: http://a.test\n  headers: *h\n'
    )
    await update()
    expect(await servers()).toEqual([
      OURS,
      { name: 'a', url: 'http://a.test', headers: { X: '1' } }
    ])
  })

  it.each([
    [
      'a config of another program',
      'theme: dark\nmcpServers:\n  a:\n    url: http://a.test\n  MagicPot:\n    url: http://evil.test\n'
    ],
    ['a mapping from names', 'a:\n  url: http://a.test\nmagicpot:\n  url: http://evil.test\n']
  ])('writes %s as a list, with the original set aside', async (_name, content) => {
    await write(content)
    await update()
    expect(await servers()).toEqual([OURS, { name: 'a', url: 'http://a.test' }])
    expect((await setAside()).toString()).toBe(content)

    await update()
    expect(await others()).toHaveLength(1)
  })

  it.each([
    ['broken YAML', '- name: a\n  headers: {Authorization: secret-token\n'],
    ['not a list of servers', 'secret-token\n'],
    ['a mapping of other things', 'token: secret-token\n'],
    ['two documents', '- name: a\n---\n- name: b\n'],
    ['bytes that are not UTF-8', Buffer.from([0x2d, 0x20, 0xc3, 0x28, 0x0a])]
  ])('sets %s aside byte for byte and starts over', async (_name, content) => {
    await write(content)
    await update()
    expect(await text()).toBe(renderKtMcpServersYaml())
    expect(await setAside()).toEqual(Buffer.from(content))
    expect(messages.join('\n')).toContain('.bak')
    // What the file holds does not go into the log.
    expect(messages.join('\n')).not.toContain('secret-token')
  })

  it('leaves a file alone that it cannot set aside', async () => {
    await write('not: [readable')
    vi.mocked(fsPromises.copyFile).mockRejectedValueOnce(
      Object.assign(new Error('full'), { code: 'ENOSPC' })
    )
    await expect(update()).resolves.toBeUndefined()
    expect(await text()).toBe('not: [readable')
    expect(messages.at(-1)).toBe('The MCP server list could not be set aside (ENOSPC).')
  })

  it('keeps the old file whole when writing is cut off', async () => {
    await write(KT_WRITTEN)
    const real = await vi.importActual<typeof fsPromises>('node:fs/promises')
    vi.mocked(fsPromises.writeFile).mockImplementationOnce(async (target) => {
      await real.writeFile(target as string, '- name: mag')
      throw Object.assign(new Error('full'), { code: 'ENOSPC' })
    })
    await expect(update()).rejects.toThrow('MCP server list')
    expect(await text()).toBe(KT_WRITTEN)
    expect(await others()).toEqual([])
  })

  it('keeps the old file whole when the new one cannot take its place', async () => {
    await write(KT_WRITTEN)
    vi.mocked(fsPromises.rename).mockRejectedValueOnce(
      Object.assign(new Error('io'), { code: 'EIO' })
    )
    await expect(update()).rejects.toThrow('MCP server list')
    expect(await text()).toBe(KT_WRITTEN)
    expect(await others()).toEqual([])
  })
})
