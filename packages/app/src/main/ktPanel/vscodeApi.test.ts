import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createVsCode, ktPanelLinkEnd, PanelUri } from './vscodeApi'

vi.unmock('fs')
vi.unmock('node:fs')
vi.unmock('fs/promises')
vi.unmock('node:fs/promises')

type Io = Pick<typeof import('node:fs/promises'), 'lstat' | 'readlink'>

/**
 * A file system of links alone: a path with an entry is a link to that entry, a path with
 * `missing` does not exist, every other path is a plain file or folder. Nothing is read from disk,
 * so no test can reach another computer.
 */
function links(table: Record<string, string | 'missing'>) {
  const log: string[] = []
  const lstat = vi.fn(async (at: string) => {
    log.push(`lstat ${at}`)
    if (table[at] === 'missing') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { isSymbolicLink: () => table[at] !== undefined && table[at] !== 'missing' }
  })
  const readlink = vi.fn(async (at: string) => {
    log.push(`readlink ${at}`)
    return table[at] as string
  })
  return { io: { lstat, readlink } as unknown as Io, log, lstat, readlink }
}

const project = path.resolve('project')
const inProject = (...parts: string[]) => path.join(project, ...parts)
const outside = path.resolve('elsewhere')
const cleanups: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
  vi.restoreAllMocks()
})

describe('ktPanelLinkEnd', () => {
  it('returns the path itself when nothing on it is a link', async () => {
    const { io, readlink } = links({})
    expect(await ktPanelLinkEnd(inProject('docs', 'report.pdf'), () => {}, io)).toBe(
      inProject('docs', 'report.pdf')
    )
    expect(readlink).not.toHaveBeenCalled()
  })

  it('follows a link in the middle to its target and keeps the segments below it', async () => {
    const { io } = links({ [inProject('docs')]: outside })
    expect(await ktPanelLinkEnd(inProject('docs', 'report.pdf'), () => {}, io)).toBe(
      path.join(outside, 'report.pdf')
    )
  })

  it('makes the path plain before it is split, so a link in the middle is still seen', async () => {
    // The same path as above, written the ways a caller may write it: with the other slash, and
    // with a segment that goes down and up again and a doubled separator. Split as it comes, the
    // first would be one segment, and the one lstat of it would follow the link in its middle.
    const plain = inProject('docs', 'report.pdf')
    // `project/other/../docs//report.pdf`: the same path as `plain`, after it is made plain.
    const dotted = `${project}${path.sep}other${path.sep}..${path.sep}docs${path.sep}${path.sep}report.pdf`
    expect(path.resolve(dotted)).toBe(plain)
    // The other slash is another way to write a path on Windows only; on Linux it is a letter.
    const otherSlash = process.platform === 'win32' ? plain.split(path.sep).join('/') : undefined
    expect(dotted).not.toBe(plain)
    // The paths the function may ask about, built the way it builds them: root, then a segment
    // at a time, for the plain path and for where the link ends.
    const stepwise = (of: string) => {
      const { root } = path.parse(of)
      const segments = of.slice(root.length).split(path.sep).filter(Boolean)
      const paths: string[] = []
      let at = root
      for (const segment of segments) paths.push((at = path.join(at, segment)))
      return paths
    }
    const allowed = new Set([
      ...stepwise(path.resolve(plain)),
      ...stepwise(path.join(outside, 'report.pdf'))
    ])
    for (const written of [otherSlash, dotted]) {
      if (written === undefined) continue
      const { io, lstat } = links({ [inProject('docs')]: outside })
      expect(await ktPanelLinkEnd(written, () => {}, io), written).toBe(
        path.join(outside, 'report.pdf')
      )
      const asked = lstat.mock.calls.map(([at]) => at)
      expect(asked.length).toBeGreaterThan(0)
      for (const at of asked) expect(allowed.has(at), `${written}: ${at}`).toBe(true)
    }
  })

  it('resolves a relative target from the folder the link is in', async () => {
    // `project/docs` is a link to `../elsewhere`: from `project`, that is outside the project.
    const { io } = links({ [inProject('docs')]: path.join('..', 'elsewhere') })
    expect(await ktPanelLinkEnd(inProject('docs', 'report.pdf'), () => {}, io)).toBe(
      path.join(outside, 'report.pdf')
    )
    // And from a folder deeper down, a relative target stays beside the link.
    const beside = links({ [inProject('docs')]: 'elsewhere' })
    expect(await ktPanelLinkEnd(inProject('docs', 'report.pdf'), () => {}, beside.io)).toBe(
      inProject('elsewhere', 'report.pdf')
    )
  })

  it('follows a link whose target is a link again', async () => {
    const { io } = links({
      [inProject('docs')]: outside,
      [path.join(outside, 'report.pdf')]: path.join(outside, 'final.pdf')
    })
    expect(await ktPanelLinkEnd(inProject('docs', 'report.pdf'), () => {}, io)).toBe(
      path.join(outside, 'final.pdf')
    )
  })

  it('looks at every new path before reading anything below it, and stops when it throws', async () => {
    const { io, log } = links({ [inProject('docs')]: outside })
    const turned = path.join(outside, 'report.pdf')
    const lookAt = vi.fn((at: string) => void log.push(`lookAt ${at}`))
    const end = await ktPanelLinkEnd(inProject('docs', 'report.pdf'), lookAt, io)
    expect(end).toBe(turned)
    // The path at the start is looked at before anything is read; the one after the turn is
    // looked at before any segment of it is read, which is after the link was read.
    const order = (line: string) => log.indexOf(line)
    const start = inProject('docs', 'report.pdf')
    const lookedAtTurned = order(`lookAt ${turned}`)
    expect(order(`lookAt ${start}`)).toBe(0)
    expect(lookedAtTurned).toBeGreaterThan(order(`readlink ${inProject('docs')}`))
    // Every read after the turn is of a segment of the turned path, and comes after its lookAt.
    const after = log.slice(lookedAtTurned + 1)
    expect(after.length).toBeGreaterThan(0)
    expect(
      after.every((line) => line.startsWith('lstat ') && turned.startsWith(line.slice(6)))
    ).toBe(true)
    expect(after.at(-1)).toBe(`lstat ${turned}`)

    const refusal = new Error('KT panel file is out of reach')
    const blocked = links({ [inProject('docs')]: outside })
    const stopped = await ktPanelLinkEnd(
      inProject('docs', 'report.pdf'),
      (at) => {
        blocked.log.push(`lookAt ${at}`)
        if (at === turned) throw refusal
      },
      blocked.io
    ).catch((error: unknown) => error)
    expect(stopped).toBe(refusal)
    // Only the link itself was read before the refusal; nothing below the turned path.
    expect(blocked.log[0]).toBe(`lookAt ${inProject('docs', 'report.pdf')}`)
    expect(blocked.log.at(-1)).toBe(`lookAt ${turned}`)
    expect(blocked.readlink).toHaveBeenCalledTimes(1)
    expect(blocked.log.filter((line) => line.includes(outside))).toEqual([`lookAt ${turned}`])
  })

  it('gives up on links that go in a circle', async () => {
    const { io } = links({
      [inProject('a')]: inProject('b'),
      [inProject('b')]: inProject('a')
    })
    await expect(ktPanelLinkEnd(inProject('a', 'report.pdf'), () => {}, io)).rejects.toThrow(
      'KT panel file is out of reach'
    )
  })

  it('throws the error of lstat as it is for a file that does not exist', async () => {
    const { io } = links({ [inProject('docs', 'report.pdf')]: 'missing' })
    const failure = await ktPanelLinkEnd(inProject('docs', 'report.pdf'), () => {}, io).catch(
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('ENOENT')
    expect((failure as Error & { code?: string }).code).toBe('ENOENT')
  })
})

describe('vscode.open', () => {
  /** A panel of a project folder in a temporary place, with a record of what its UI did. */
  async function panel(workDir: string) {
    const openFile = vi.fn(async () => true)
    const { vscode } = createVsCode({
      language: 'en',
      workDir,
      texts: {},
      settings: {},
      isClosed: () => false,
      ui: {
        confirm: async () => undefined,
        notify: () => {},
        openExternal: async () => true,
        writeClipboard: async () => {},
        saveFile: async () => undefined,
        openFile
      }
    })
    const open = (file: string) =>
      vscode.commands.executeCommand('vscode.open', PanelUri.file(file)) as Promise<void>
    return { openFile, open, vscode }
  }
  async function temporaryProject() {
    const storage = await fsp.realpath(await fsp.mkdtemp(path.join(tmpdir(), 'kt-vscode-api-')))
    cleanups.push(() => fsp.rm(storage, { recursive: true, force: true }))
    const workDir = path.join(storage, 'work')
    await fsp.mkdir(workDir)
    return { storage, workDir }
  }

  it('finds the end of a link from the links alone and asks realpath only for that end', async () => {
    const { storage, workDir } = await temporaryProject()
    const elsewhere = path.join(storage, 'elsewhere')
    await fsp.mkdir(elsewhere)
    await fsp.writeFile(path.join(elsewhere, 'note.txt'), 'x')
    // A junction needs no privilege on Windows, unlike a link to a file.
    await fsp.symlink(elsewhere, path.join(workDir, 'link'), 'junction')
    const realpath = vi.spyOn(fsp, 'realpath')
    const { openFile, open } = await panel(workDir)
    await open(path.join(workDir, 'link', 'note.txt'))
    // Opened by where the link ends. `realpath` is asked for that end only, which has no link
    // left, never for the path with the link in it.
    expect(openFile.mock.calls).toEqual([[path.join(elsewhere, 'note.txt')]])
    expect(realpath.mock.calls).toEqual([[path.join(elsewhere, 'note.txt')]])
  })

  it('asks stat for the end of a link as well, never for the path with the link in it', async () => {
    const { storage, workDir } = await temporaryProject()
    const elsewhere = path.join(storage, 'elsewhere')
    await fsp.mkdir(elsewhere)
    await fsp.writeFile(path.join(elsewhere, 'note.txt'), 'x')
    await fsp.symlink(elsewhere, path.join(workDir, 'link'), 'junction')
    const stat = vi.spyOn(fsp, 'stat')
    const { vscode } = await panel(workDir)
    const linked = PanelUri.file(path.join(workDir, 'link', 'note.txt'))
    expect(await vscode.workspace.fs.stat(linked)).toEqual({ type: 1 })
    expect(stat.mock.calls).toEqual([[path.join(elsewhere, 'note.txt')]])
  })
})
