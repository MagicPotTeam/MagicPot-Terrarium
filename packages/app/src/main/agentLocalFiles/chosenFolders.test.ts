import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ state: vi.fn(), config: vi.fn() }))
vi.mock('../config/userDataDirectory', () => ({ getCurrentUserDataDirectoryState: h.state }))
vi.mock('../config/config', () => ({ getConfig: h.config }))

import { isInChosenFolder } from './chosenFolders'

const base = path.resolve(path.sep, 'share')
const at = (...parts: string[]): string => path.join(base, ...parts)

describe('isInChosenFolder', () => {
  beforeEach(() => {
    h.state.mockReturnValue({
      currentPath: at('app', 'Data'),
      projectRoot: at('app', 'Projects'),
      autoSaveRoot: at('app', 'Projects', '.AutoSave')
    })
    h.config.mockReturnValue({ download_dir: at('work') })
  })

  it.each([
    ['app', 'Data'],
    ['app', 'Data', 'a.json'],
    ['app', 'Projects', 'p', 'a.png'],
    ['work', 'a.txt']
  ])('admits %s/%s', async (...parts) => {
    expect(await isInChosenFolder(at(...parts))).toBe(true)
  })

  it.each([
    ['app'],
    ['app', 'Data2', 'a.json'],
    ['other', 'a.txt'],
    ['app', 'Data', '..', '..', 'a.txt']
  ])('refuses %s/%s', async (...parts) => {
    expect(
      await isInChosenFolder(
        parts.includes('..') ? `${base}${path.sep}${parts.join(path.sep)}` : at(...parts)
      )
    ).toBe(false)
  })

  it('ignores a project folder that is unset or not absolute', async () => {
    for (const download_dir of [undefined, '', '  ', 'work']) {
      h.config.mockReturnValue({ download_dir })
      expect(await isInChosenFolder(at('work', 'a.txt'))).toBe(false)
    }
  })
})
