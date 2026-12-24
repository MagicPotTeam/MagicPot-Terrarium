// Opening a WAL database that another computer holds over a share can hang the process beyond
// killing, so no database may be opened before the data folder is claimed, and none when another
// computer has it. Everything the main process imports is real here; only Electron is replaced.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const opened = vi.hoisted(() => [] as string[])
vi.mock('node:sqlite', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:sqlite')>()
  return {
    ...real,
    DatabaseSync: class extends real.DatabaseSync {
      constructor(...args: ConstructorParameters<typeof real.DatabaseSync>) {
        opened.push(String(args[0]))
        super(...args)
      }
    }
  }
})

const electron = vi.hoisted(() => {
  // Takes any call, construction or property read, and gives the same again.
  const anything = (): unknown => {
    const members = new Map<PropertyKey, unknown>()
    const callable = function (): void {
      // Only there so that the proxy can be called and constructed.
    }
    return new Proxy(callable, {
      get: (_target, key) => {
        if (key === 'then') return undefined
        if (key === Symbol.toPrimitive) return () => ''
        if (!members.has(key)) members.set(key, anything())
        return members.get(key)
      },
      apply: () => anything(),
      construct: () => anything() as object
    })
  }
  const paths = new Map<string, string>()
  const known = new Map<PropertyKey, unknown>(
    Object.entries({
      isPackaged: false,
      getPath: (name: string) => paths.get(name) ?? paths.get('home') ?? '',
      setPath: (name: string, value: string) => void paths.set(name, value),
      getAppPath: () => paths.get('home') ?? '',
      getName: () => 'MagicPot',
      getVersion: () => '0.0.0',
      getLocale: () => 'en-US',
      isReady: () => false,
      whenReady: () => new Promise(() => {}),
      exit: vi.fn(),
      quit: vi.fn()
    })
  )
  const rest = anything() as Record<PropertyKey, unknown>
  const app = new Proxy(
    {},
    { get: (_target, key) => (known.has(key) ? known.get(key) : rest[key]) }
  )
  return { anything, paths, app, exit: known.get('exit') as ReturnType<typeof vi.fn> }
})

vi.mock('electron', () => {
  const module: Record<string, unknown> = { app: electron.app }
  for (const name of [
    'BrowserWindow',
    'Menu',
    'clipboard',
    'crashReporter',
    'desktopCapturer',
    'dialog',
    'globalShortcut',
    'ipcMain',
    'nativeImage',
    'nativeTheme',
    'net',
    'powerMonitor',
    'protocol',
    'safeStorage',
    'screen',
    'session',
    'shell',
    'utilityProcess',
    'webContents'
  ]) {
    module[name] = electron.anything()
  }
  return { ...module, default: module }
})

let root = ''

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'database-order-'))
  electron.paths.set('home', root)
  vi.stubEnv('MAGICPOT_USER_DATA_DIR', path.join(root, 'userData'))
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, root)
})

afterAll(() => {
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

describe('starting while another computer has the data folder', () => {
  it('opens no database but the lock of the folder', async () => {
    const userData = path.join(root, 'userData')
    fs.mkdirSync(userData, { recursive: true })
    const { DatabaseSync } = await vi.importActual<typeof import('node:sqlite')>('node:sqlite')
    const holder = new DatabaseSync(path.join(userData, 'in-use.sqlite'))
    holder.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
    fs.writeFileSync(
      path.join(userData, 'in-use.json'),
      JSON.stringify({ host: 'OTHER-PC', token: 'theirs' })
    )

    try {
      await import('./index')
      await vi.waitFor(() => expect(electron.exit).toHaveBeenCalled())
    } finally {
      holder.close()
    }

    expect([...new Set(opened)]).toEqual([path.join(userData, 'in-use.sqlite')])
  }, 60_000)
})
