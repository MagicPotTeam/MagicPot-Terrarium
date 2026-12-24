// The lock is a real SQLite lock on a real folder; only Electron is replaced.
import { spawn, type spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MessageBoxSyncOptions } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const electron = vi.hoisted(() => {
  const resumeListeners: Array<() => void> = []
  return {
    resumeListeners,
    app: {
      getLocale: vi.fn(() => 'en-US'),
      whenReady: vi.fn(() => Promise.resolve()),
      setPath: vi.fn(),
      releaseSingleInstanceLock: vi.fn(),
      exit: vi.fn()
    },
    dialog: { showErrorBox: vi.fn(), showMessageBoxSync: vi.fn(() => 1) },
    powerMonitor: {
      on: vi.fn((_event: string, listener: () => void) => {
        resumeListeners.push(listener)
      })
    }
  }
})
vi.mock('electron', () => ({
  app: electron.app,
  dialog: electron.dialog,
  powerMonitor: electron.powerMonitor
}))

import {
  claimDataFolder,
  isDataFolderUsedElsewhere,
  leaveDataToOtherComputer,
  quitWithoutSaving,
  type DataFolderLockOptions
} from './dataFolderLock'

const HERE = os.hostname()
const OTHER = 'OTHER-PC'
const realExec = DatabaseSync.prototype.exec
const realClose = DatabaseSync.prototype.close

let folder = ''
let connections: DatabaseSync[] = []
let waits = 0
let onWait: ((count: number) => void) | undefined

const lockPath = () => path.join(folder, 'in-use.sqlite')
const recordPath = () => path.join(folder, 'in-use.json')

/** Holds the lock the way another instance would. */
function holdLock(): DatabaseSync {
  const database = new DatabaseSync(lockPath())
  database.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
  return database
}

function isLocked(): boolean {
  const database = new DatabaseSync(lockPath())
  try {
    database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    return false
  } catch {
    return true
  } finally {
    database.close()
  }
}

const writeRecord = (host: string, token = 'their-token') =>
  fs.writeFileSync(recordPath(), JSON.stringify({ schema: 1, host, token, startedAt: 'earlier' }))

const readRecord = () =>
  JSON.parse(fs.readFileSync(recordPath(), 'utf8')) as Record<string, unknown>

const ask = vi.fn<NonNullable<DataFolderLockOptions['ask']>>()
const quit = vi.fn<NonNullable<DataFolderLockOptions['quit']>>()
const options = (extra: Partial<DataFolderLockOptions> = {}): DataFolderLockOptions => ({
  getWindow: () => null,
  childProcessIds: () => [11, 22],
  ask,
  quit,
  ...extra
})
const asked = (): MessageBoxSyncOptions[] => ask.mock.calls.map(([, box]) => box)

const granted = () => vi.fn(() => true)
const refused = () => vi.fn(() => false)

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'data-folder-lock-'))
  connections = []
  waits = 0
  onWait = undefined
  electron.resumeListeners.length = 0
  vi.clearAllMocks()
  electron.app.getLocale.mockReturnValue('en-US')
  electron.app.setPath.mockReset()
  ask.mockReset().mockReturnValue(1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  // The retries block the thread for real; here they only count, and let a test act in between.
  vi.spyOn(Atomics, 'wait').mockImplementation(() => {
    waits += 1
    onWait?.(waits)
    return 'timed-out'
  })
  // Every connection is remembered, so that each test lets go of its locks.
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
    this: DatabaseSync,
    sql: string
  ) {
    connections.push(this)
    return realExec.call(this, sql)
  })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const database of connections) {
    try {
      database.close()
    } catch {
      // Already closed by the test or the module.
    }
  }
  fs.rmSync(folder, { recursive: true, force: true })
})

describe('claiming the data folder', () => {
  it('takes a free folder and records who holds it, writing nothing to the lock file', () => {
    const requestInstanceLock = granted()
    expect(claimDataFolder(folder, requestInstanceLock, options())).toBe('open')

    expect(requestInstanceLock).toHaveBeenCalledOnce()
    expect(waits).toBe(0)
    expect(readRecord()).toEqual({
      schema: 1,
      host: HERE,
      token: expect.any(String),
      startedAt: expect.any(String)
    })
    expect(isLocked()).toBe(true)
    expect(fs.statSync(lockPath()).size).toBe(0)
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled()
  })

  it('does not start while another computer holds the folder, after about three seconds', () => {
    holdLock()
    writeRecord(OTHER)

    expect(claimDataFolder(folder, granted(), options())).toEqual({ usedBy: OTHER })
    expect(waits).toBe(14)
    expect(vi.mocked(Atomics.wait).mock.calls[0]?.[3]).toBe(200)
    expect(readRecord().token).toBe('their-token')
  })

  it.each([
    ['garbled', () => fs.writeFileSync(recordPath(), '{"host":')],
    ['missing', () => {}],
    ['out of reach', () => fs.mkdirSync(recordPath())]
  ])('takes a holder whose record is %s for another computer, unnamed', (_label, arrange) => {
    holdLock()
    arrange()

    expect(claimDataFolder(folder, granted(), options())).toEqual({ usedBy: undefined })
  })

  it('reads the record only after the last try: an old one of this computer may be there', () => {
    holdLock()
    writeRecord(HERE, 'stale')
    onWait = (count) => {
      if (count === 3) writeRecord(OTHER)
    }

    expect(claimDataFolder(folder, granted(), options())).toEqual({ usedBy: OTHER })
  })

  it('lets a second instance on this computer carry on, whatever the case of its name', () => {
    holdLock()
    const otherCase = HERE === HERE.toUpperCase() ? HERE.toLowerCase() : HERE.toUpperCase()
    writeRecord(otherCase, 'dev')

    expect(claimDataFolder(folder, granted(), options())).toBe('open')
    expect(waits).toBe(14)
    expect(readRecord().token).toBe('dev')
  })

  it('takes the folder when its holder lets go in time', () => {
    const holder = holdLock()
    writeRecord(OTHER)
    onWait = (count) => {
      if (count === 3) holder.close()
    }

    expect(claimDataFolder(folder, granted(), options())).toBe('open')
    expect(readRecord().host).toBe(HERE)
  })

  it('starts anyway when the folder cannot be locked at all', () => {
    fs.mkdirSync(lockPath())

    expect(claimDataFolder(folder, granted(), options())).toBe('open')
    expect(fs.existsSync(recordPath())).toBe(false)
    expect(console.warn).toHaveBeenCalled()
  })

  it('keeps out of a folder another process holds, and takes it once that one is gone', async () => {
    vi.mocked(Atomics.wait).mockRestore()
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const { DatabaseSync } = require('node:sqlite')
         const database = new DatabaseSync(process.argv[1])
         database.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE')
         process.stdout.write('held')
         process.stdin.resume().on('end', () => process.exit(0))`,
        lockPath()
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    )
    try {
      await once(holder.stdout, 'data')
      writeRecord(OTHER)

      expect(claimDataFolder(folder, granted(), options())).toEqual({ usedBy: OTHER })

      const gone = once(holder, 'exit')
      holder.kill('SIGKILL')
      await gone
      expect(claimDataFolder(folder, granted(), options())).toBe('open')
    } finally {
      holder.kill('SIGKILL')
    }
  }, 30_000)
})

describe("when Electron's single-instance lock is refused", () => {
  it('leaves at once for another instance on this computer', () => {
    holdLock()
    writeRecord(HERE, 'first')
    const requestInstanceLock = refused()

    expect(claimDataFolder(folder, requestInstanceLock, options())).toBe('second-instance')
    expect(waits).toBe(0)
    expect(requestInstanceLock).toHaveBeenCalledOnce()
    expect(readRecord().token).toBe('first')
    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled()
  })

  it('leaves quietly when the lock of this module is free, and does not keep it', () => {
    const requestInstanceLock = refused()

    expect(claimDataFolder(folder, requestInstanceLock, options())).toBe('second-instance')
    expect(requestInstanceLock).toHaveBeenCalledOnce()
    expect(isLocked()).toBe(false)
    expect(fs.existsSync(recordPath())).toBe(false)
  })

  it('names the other computer that still holds the folder after a few seconds', () => {
    holdLock()
    writeRecord(OTHER)

    expect(claimDataFolder(folder, refused(), options())).toEqual({ usedBy: OTHER })
    expect(waits).toBe(14)
  })

  it('takes an unreadable record for another computer', () => {
    holdLock()
    fs.writeFileSync(recordPath(), 'half a rec')

    expect(claimDataFolder(folder, refused(), options())).toEqual({ usedBy: undefined })
  })

  it('leaves quietly if the record turns out to be of this computer', () => {
    holdLock()
    fs.writeFileSync(recordPath(), '')
    onWait = (count) => {
      if (count === 2) writeRecord(HERE, 'first')
    }

    expect(claimDataFolder(folder, refused(), options())).toBe('second-instance')
  })

  it.each([
    [true, 'open'],
    [false, 'second-instance']
  ] as const)(
    'asks for that lock again once the holder has gone (granted: %s)',
    (second, outcome) => {
      const holder = holdLock()
      writeRecord(OTHER)
      onWait = (count) => {
        if (count === 3) holder.close()
      }
      const requestInstanceLock = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(second)

      expect(claimDataFolder(folder, requestInstanceLock, options())).toBe(outcome)
      expect(requestInstanceLock).toHaveBeenCalledTimes(2)
      expect(isLocked()).toBe(second)
    }
  )
})

describe('while the app runs', () => {
  /** Claims the folder and lets the watch start, which happens once the app is ready. */
  async function start(extra: Partial<DataFolderLockOptions> = {}): Promise<void> {
    expect(claimDataFolder(folder, granted(), options(extra))).toBe('open')
    await vi.advanceTimersByTimeAsync(0)
  }

  /** The state after a same-computer start: someone else on this computer holds the lock. */
  async function startBeside(extra: Partial<DataFolderLockOptions> = {}): Promise<DatabaseSync> {
    const holder = holdLock()
    writeRecord(HERE, 'dev')
    await start(extra)
    return holder
  }

  const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000)

  const answers = (async (file: fs.PathLike) => fs.statSync(file)) as typeof fs.promises.stat
  let stat: MockInstance<typeof fs.promises.stat>
  beforeEach(() => {
    // Answered from the same turn, so that the fake clock does not run ahead of the disk.
    stat = vi.spyOn(fs.promises, 'stat').mockImplementation(answers)
  })

  it('takes the folder silently once the other instance on this computer has gone', async () => {
    const holder = await startBeside()
    await seconds(10)
    expect(readRecord().token).toBe('dev')

    holder.close()
    await seconds(10)

    expect(readRecord()).toMatchObject({ host: HERE })
    expect(readRecord().token).not.toBe('dev')
    expect(isLocked()).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('asks as soon as another computer turns out to hold the folder', async () => {
    await startBeside()
    writeRecord(OTHER, 'a')
    await seconds(10)

    expect(asked()).toEqual([
      {
        type: 'warning',
        title: 'Data In Use',
        message: 'Another computer (OTHER-PC) is now using this data.',
        detail:
          'Quit without saving: changes not yet saved on this computer are lost.\n' +
          'Keep using: saving here overwrites the changes made on the other computer.',
        buttons: ['Quit Without Saving', 'Keep Using'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      }
    ])
    expect(quit).not.toHaveBeenCalled()
  })

  it('words the question in the interface language', async () => {
    electron.app.getLocale.mockReturnValue('zh-CN')
    await startBeside()
    writeRecord(OTHER, 'a')
    await seconds(10)

    expect(asked()[0]?.message).toBe('另一台电脑（OTHER-PC）现在正在使用这份数据。')
    expect(asked()[0]?.buttons).toEqual(['退出，不保存', '继续使用'])
  })

  it('quits without saving, with the child processes, when told to', async () => {
    ask.mockReturnValue(0)
    await startBeside()
    writeRecord(OTHER, 'a')
    await seconds(10)

    expect(quit).toHaveBeenCalledExactlyOnceWith([11, 22])
  })

  it('tells of a computer that used the folder and left while this one was cut off', async () => {
    await start()
    writeRecord(OTHER, 'visitor')
    await seconds(60)

    expect(asked()).toHaveLength(1)
    expect(asked()[0]?.message).toBe(
      'Another computer (OTHER-PC) used this data while this one was disconnected from it.'
    )
    expect(asked()[0]?.detail).toMatch(/^What you see here is out of date\.\n\nQuit without saving/)
    expect(readRecord().host).toBe(HERE)
    expect(isLocked()).toBe(true)

    await seconds(60)
    expect(asked()).toHaveLength(1)
  })

  it('says the folder is taken when the other computer still holds it', async () => {
    await start()
    takeOverOnRelease()
    writeRecord(OTHER, 'taker')
    await seconds(60)

    expect(asked().map((box) => box.message)).toEqual([
      'Another computer (OTHER-PC) is now using this data.'
    ])
    expect(readRecord().token).toBe('taker')
  })

  it('says nothing of a record another computer left before this run', async () => {
    fs.mkdirSync(lockPath())
    writeRecord(OTHER, 'old')
    await start()

    fs.rmdirSync(lockPath())
    await seconds(10)

    expect(readRecord().host).toBe(HERE)
    expect(ask).not.toHaveBeenCalled()
  })

  /** Neither the lock nor the record can be had at the start, and the drive is back after it. */
  async function startBlind(record: 'cannot be read' | 'seems missing'): Promise<void> {
    fs.mkdirSync(lockPath())
    if (record === 'cannot be read') fs.mkdirSync(recordPath())
    await start()

    fs.rmdirSync(lockPath())
    if (record === 'cannot be read') fs.rmdirSync(recordPath())
    writeRecord(OTHER, 'from-before')
    await seconds(10)
  }

  it.each(['cannot be read', 'seems missing'] as const)(
    'takes the record found first as an old one when at the start it %s',
    async (record) => {
      await startBlind(record)

      expect(readRecord().host).toBe(HERE)
      expect(isLocked()).toBe(true)
      expect(ask).not.toHaveBeenCalled()
    }
  )

  it('tells of a computer that comes by after a start without the record', async () => {
    await startBlind('cannot be read')
    writeRecord(OTHER, 'visitor')
    await seconds(60)

    expect(asked().map((box) => box.message)).toEqual([
      'Another computer (OTHER-PC) used this data while this one was disconnected from it.'
    ])
  })

  it('tells of a computer whose old record was there at the start, once it comes by again', async () => {
    writeRecord(OTHER, 'sleeper')
    await start()
    writeRecord(OTHER, 'sleeper')
    await seconds(60)

    expect(asked().map((box) => box.message)).toEqual([
      'Another computer (OTHER-PC) used this data while this one was disconnected from it.'
    ])
  })

  it('looks again before writing over a record it could not read', async () => {
    const holder = await startBeside()
    holder.close()
    fs.rmSync(recordPath())
    fs.mkdirSync(recordPath())
    await seconds(10)
    expect(isLocked()).toBe(false)

    fs.rmdirSync(recordPath())
    writeRecord(OTHER, 'visitor')
    await seconds(10)

    expect(asked()).toHaveLength(1)
    expect(isLocked()).toBe(true)
  })

  it('is quiet for ten minutes after Keep Using, but not about another instance', async () => {
    await startBeside()
    writeRecord(OTHER, 'a')
    await seconds(10)
    expect(ask).toHaveBeenCalledTimes(1)

    await seconds(9 * 60)
    expect(ask).toHaveBeenCalledTimes(1)
    await seconds(2 * 60)
    expect(ask).toHaveBeenCalledTimes(2)

    writeRecord(OTHER, 'b')
    await seconds(60)
    expect(ask).toHaveBeenCalledTimes(3)
  })

  /** Our lock is lost: another computer gets it the moment it is let go. */
  function takeOverOnRelease(): { other?: DatabaseSync } {
    const taken: { other?: DatabaseSync } = {}
    const held = connections.at(-1)
    vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      realClose.call(this)
      if (this === held) taken.other = holdLock()
    })
    return taken
  }

  it('keeps quiet when the computer the user chose to work beside then leaves', async () => {
    await start()
    const taken = takeOverOnRelease()
    writeRecord(OTHER, 'taker')
    await seconds(60)
    expect(ask).toHaveBeenCalledOnce()

    taken.other?.close()
    await seconds(60)

    expect(readRecord().host).toBe(HERE)
    expect(isLocked()).toBe(true)
    expect(ask).toHaveBeenCalledOnce()
  })

  it('writes its record at the next check when it could not at first', async () => {
    fs.mkdirSync(recordPath())
    await start()
    fs.rmdirSync(recordPath())
    await seconds(60)

    expect(readRecord().host).toBe(HERE)
    expect(isLocked()).toBe(true)
    expect(ask).not.toHaveBeenCalled()
  })

  it('leaves the record of a computer that took over before its own was written', async () => {
    fs.mkdirSync(recordPath())
    await start()
    takeOverOnRelease()
    fs.rmdirSync(recordPath())
    writeRecord(OTHER, 'taker')
    await seconds(60)

    expect(readRecord().token).toBe('taker')
    expect(asked().map((box) => box.message)).toEqual([
      'Another computer (OTHER-PC) is now using this data.'
    ])
  })

  it('asks no second question while one is open', async () => {
    ask.mockImplementation(() => {
      electron.resumeListeners[0]?.()
      return 1
    })
    await startBeside()
    writeRecord(OTHER, 'a')
    await seconds(10)

    expect(ask).toHaveBeenCalledOnce()
  })

  it('believes a garbled record only the second time, and names nobody', async () => {
    await startBeside()
    fs.writeFileSync(recordPath(), '{"sche')
    await seconds(10)
    expect(ask).not.toHaveBeenCalled()

    await seconds(10)
    expect(asked().map((box) => box.message)).toEqual(['Another computer is now using this data.'])
  })

  it('takes a record it cannot reach as no news', async () => {
    await startBeside()
    fs.rmSync(recordPath())
    fs.mkdirSync(recordPath())
    await seconds(120)

    expect(ask).not.toHaveBeenCalled()
  })

  it('looks every few seconds after waking, for two minutes, until it can tell', async () => {
    await startBeside()
    fs.rmSync(recordPath())
    fs.mkdirSync(recordPath())
    const before = connections.length
    const looks = () => connections.length - before

    electron.resumeListeners[0]?.()
    await seconds(0)
    expect(looks()).toBe(1)
    await seconds(30)
    expect(looks()).toBe(7)
    await seconds(90)
    expect(looks()).toBe(25)
    await seconds(20)
    expect(looks()).toBe(27)
  })

  it('goes back to the usual pace as soon as it can tell', async () => {
    await startBeside()
    const before = connections.length

    electron.resumeListeners[0]?.()
    await seconds(30)

    // One look at once, then one every ten seconds.
    expect(connections.length - before).toBe(4)
  })

  it('opens nothing while the drive does not answer, which would hold up the app', async () => {
    await startBeside()
    writeRecord(OTHER, 'a')
    const before = connections.length
    stat.mockRejectedValue(new Error('gone'))
    await seconds(60)
    expect(connections.length).toBe(before)
    expect(ask).not.toHaveBeenCalled()

    stat.mockImplementation(answers)
    await seconds(10)
    expect(ask).toHaveBeenCalledOnce()
  })

  it('waits for one answer at a time', async () => {
    await start()
    stat.mockReturnValue(new Promise(() => {}))
    await seconds(60)
    electron.resumeListeners[0]?.()
    await seconds(600)

    expect(stat).toHaveBeenCalledOnce()
  })

  it('only logs in an automated run', async () => {
    await startBeside({ automated: true })
    writeRecord(OTHER, 'a')
    await seconds(10)

    expect(ask).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith(
      '[DataFolder] Another computer (OTHER-PC) is now using this data.'
    )
  })
})

describe('quitWithoutSaving', () => {
  const platform = process.platform
  const setPlatform = (value: string) =>
    Object.defineProperty(process, 'platform', { configurable: true, value })
  afterEach(() => {
    setPlatform(platform)
  })

  function record(failing = false) {
    const calls: unknown[][] = []
    const run = vi.fn((...args: unknown[]) => {
      calls.push(['run', ...args])
      if (failing) throw new Error('spawn failed')
      return {}
    })
    const kill = vi.fn((...args: unknown[]) => {
      calls.push(['kill', ...args])
    })
    return { calls, run: run as unknown as typeof spawnSync, kill }
  }

  it('ends the child processes with their trees, then itself', () => {
    setPlatform('win32')
    const { calls, run, kill } = record()

    quitWithoutSaving([11, 22], run, kill)

    const how = { windowsHide: true, timeout: 5000 }
    expect(calls).toEqual([
      ['run', 'taskkill', ['/F', '/T', '/PID', '11'], how],
      ['run', 'taskkill', ['/F', '/T', '/PID', '22'], how],
      ['kill', process.pid, 'SIGKILL']
    ])
  })

  it('never ends its own process tree: programs opened for the user are in it', () => {
    setPlatform('win32')
    const { run, kill } = record()

    quitWithoutSaving([11, 22], run, kill)

    const targets = vi.mocked(run).mock.calls.map(([, args]) => args?.at(-1))
    expect(targets).toEqual(['11', '22'])
    expect(targets).not.toContain(String(process.pid))
  })

  it('uses signals elsewhere', () => {
    setPlatform('linux')
    const { calls, run, kill } = record()

    quitWithoutSaving([11], run, kill)

    expect(calls).toEqual([
      ['kill', 11, 'SIGKILL'],
      ['kill', process.pid, 'SIGKILL']
    ])
  })

  it('ends itself even when a child cannot be ended', () => {
    setPlatform('win32')
    const { calls, run, kill } = record(true)

    quitWithoutSaving([11], run, kill)

    expect(calls.at(-1)).toEqual(['kill', process.pid, 'SIGKILL'])
  })
})

describe('leaveDataToOtherComputer', () => {
  const standInDirectory = () => path.join(folder, 'stand-in')
  const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
    mock.mock.invocationCallOrder[0] ?? Number.NaN

  it("lets go of Electron's lock, says who has the data, and exits", () => {
    leaveDataToOtherComputer({ usedBy: OTHER }, { standInDirectory: standInDirectory() })

    const { app, dialog } = electron
    expect(dialog.showErrorBox).toHaveBeenCalledExactlyOnceWith(
      'Data In Use',
      'This data is being used on another computer (OTHER-PC).\n\n' +
        'Quit MagicPot on that computer first, then open it here.'
    )
    expect(app.exit).toHaveBeenCalledExactlyOnceWith(0)
    expect(order(app.releaseSingleInstanceLock)).toBeLessThan(order(dialog.showErrorBox))
    expect(order(dialog.showErrorBox)).toBeLessThan(order(app.exit))
    expect(app.setPath).not.toHaveBeenCalled()
    expect(fs.existsSync(standInDirectory())).toBe(false)
  })

  it('names no computer when it does not know one', () => {
    leaveDataToOtherComputer({ usedBy: undefined }, { standInDirectory: standInDirectory() })

    expect(electron.dialog.showErrorBox.mock.calls[0]?.[1]).toContain('on another computer.\n\n')
  })

  it('shows nothing in an automated run, and still exits', () => {
    leaveDataToOtherComputer(
      { usedBy: OTHER },
      { automated: true, standInDirectory: standInDirectory() }
    )

    expect(electron.dialog.showErrorBox).not.toHaveBeenCalled()
    expect(electron.app.exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  describe('in a run the launcher started', () => {
    const leave = (confirmLaunch: () => Promise<unknown>) =>
      leaveDataToOtherComputer(
        { usedBy: OTHER },
        { confirmLaunch, standInDirectory: standInDirectory() }
      )

    it('moves Chromium off the data folder, confirms the start, then tells', async () => {
      let confirm = () => {}
      const confirmLaunch = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            confirm = resolve
          })
      )
      leave(confirmLaunch)

      expect(fs.statSync(standInDirectory()).isDirectory()).toBe(true)
      expect(electron.app.setPath.mock.calls).toEqual([
        ['userData', standInDirectory()],
        ['sessionData', standInDirectory()]
      ])
      expect(order(electron.app.setPath)).toBeLessThan(order(confirmLaunch))
      await vi.advanceTimersByTimeAsync(0)
      expect(electron.dialog.showErrorBox).not.toHaveBeenCalled()
      expect(electron.app.exit).not.toHaveBeenCalled()

      confirm()
      await vi.advanceTimersByTimeAsync(0)

      expect(electron.dialog.showErrorBox).toHaveBeenCalledOnce()
      expect(electron.app.exit).toHaveBeenCalledExactlyOnceWith(0)
    })

    it('tells after ten seconds without an answer', async () => {
      leave(() => new Promise(() => {}))

      await vi.advanceTimersByTimeAsync(9_999)
      expect(electron.dialog.showErrorBox).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      expect(electron.dialog.showErrorBox).toHaveBeenCalledOnce()
      expect(electron.app.exit).toHaveBeenCalledExactlyOnceWith(0)
    })

    it('tells when the confirmation fails', async () => {
      leave(() => Promise.reject(new Error('no launcher')))
      await vi.advanceTimersByTimeAsync(0)

      expect(electron.dialog.showErrorBox).toHaveBeenCalledOnce()
      expect(electron.app.exit).toHaveBeenCalledExactlyOnceWith(0)
    })

    it('tells at once, without waiting, when Chromium cannot be moved', () => {
      electron.app.setPath.mockImplementation(() => {
        throw new Error('refused')
      })
      const confirmLaunch = vi.fn(async () => true)

      leave(confirmLaunch)

      expect(confirmLaunch).not.toHaveBeenCalled()
      expect(electron.app.exit).toHaveBeenCalledExactlyOnceWith(0)
    })
  })
})

describe('isDataFolderUsedElsewhere', () => {
  it('creates nothing in a folder that was never locked', () => {
    expect(isDataFolderUsedElsewhere(folder)).toBe(false)
    expect(fs.readdirSync(folder)).toEqual([])
  })

  it.each([
    ['another computer', OTHER, true],
    ['this computer', HERE, false]
  ])('when %s holds the folder, is %s -> %s', (_label, host, elsewhere) => {
    holdLock()
    writeRecord(host)

    expect(isDataFolderUsedElsewhere(folder)).toBe(elsewhere)
  })

  it('is true for a holder whose record cannot be read', () => {
    holdLock()

    expect(isDataFolderUsedElsewhere(folder)).toBe(true)
  })

  it('is false, and keeps no lock, when the folder is free', () => {
    holdLock().close()
    writeRecord(OTHER)

    expect(isDataFolderUsedElsewhere(folder)).toBe(false)
    expect(isLocked()).toBe(false)
    expect(readRecord().token).toBe('their-token')
  })
})
