import { beforeEach, describe, expect, it } from 'vitest'
import { listProjects, saveProjects } from '@renderer/pages/MainPage/projectStore'
import {
  isRetiredBuiltinQAppKey,
  readCurrentQAppKey,
  renameStoredQAppKey
} from './qAppSelectionStorage'

const project = (id: string, defaultQAppKey: string) => ({
  id,
  name: id,
  createdAt: 1,
  updatedAt: 1,
  canvasStorageKey: id,
  chatStorageScopePrefix: id,
  defaultQAppKey,
  storageDirName: id
})

describe('renameStoredQAppKey', () => {
  beforeEach(() => localStorage.clear())

  it("moves every project's open app and quick app list to the new key", () => {
    localStorage.setItem('qapp.currentQAppKey', 'Flux/old')
    localStorage.setItem('qapp.currentQAppKey.p1', 'Flux/old')
    localStorage.setItem('qapp.currentQAppKey.p2', 'other')
    localStorage.setItem('qapp.selected.tab-project-p1', JSON.stringify(['a', 'Flux/old', 'b']))
    localStorage.setItem('qapp.selected.tab-project-p2', JSON.stringify(['b']))
    saveProjects([project('p1', 'Flux/old'), project('p2', 'other')])

    renameStoredQAppKey('Flux/old', 'Flux/new')

    expect(localStorage.getItem('qapp.currentQAppKey')).toBe('Flux/new')
    expect(localStorage.getItem('qapp.currentQAppKey.p1')).toBe('Flux/new')
    expect(localStorage.getItem('qapp.currentQAppKey.p2')).toBe('other')
    expect(JSON.parse(localStorage.getItem('qapp.selected.tab-project-p1') ?? '[]')).toEqual([
      'a',
      'Flux/new',
      'b'
    ])
    expect(JSON.parse(localStorage.getItem('qapp.selected.tab-project-p2') ?? '[]')).toEqual(['b'])
    expect(listProjects().map((entry) => [entry.id, entry.defaultQAppKey])).toEqual([
      ['p1', 'Flux/new'],
      ['p2', 'other']
    ])
  })

  it('still updates the other lists when one cannot be read', () => {
    localStorage.setItem('qapp.selected.tab-project-a', '{not json')
    localStorage.setItem('qapp.selected.tab-project-b', JSON.stringify(['old']))
    localStorage.setItem('qapp.selected.tab-project-c', JSON.stringify(['old']))

    renameStoredQAppKey('old', 'new')

    expect(localStorage.getItem('qapp.selected.tab-project-a')).toBe('{not json')
    expect(JSON.parse(localStorage.getItem('qapp.selected.tab-project-b') ?? '[]')).toEqual(['new'])
    expect(JSON.parse(localStorage.getItem('qapp.selected.tab-project-c') ?? '[]')).toEqual(['new'])
  })
})

describe('readCurrentQAppKey', () => {
  beforeEach(() => localStorage.clear())

  it('reads a removed built-in quick app as none and falls back to the shared key', () => {
    localStorage.setItem('qapp.currentQAppKey.p1', '~builtin/hunyuan3d/concept')
    expect(readCurrentQAppKey('p1')).toBe('')

    localStorage.setItem('qapp.currentQAppKey', 'Flux/text2img')
    expect(readCurrentQAppKey('p1')).toBe('Flux/text2img')

    localStorage.setItem('qapp.currentQAppKey', '~builtin/video-generation')
    localStorage.setItem('qapp.currentQAppKey.p2', '~builtin/inspection/duplicate-check')
    expect(readCurrentQAppKey('p2')).toBe('')
    expect(readCurrentQAppKey()).toBe('')
  })

  it('keeps any other saved quick app', () => {
    localStorage.setItem('qapp.currentQAppKey.p1', 'my-builtin-looking/app')
    expect(readCurrentQAppKey('p1')).toBe('my-builtin-looking/app')
    expect(isRetiredBuiltinQAppKey('~remote/app')).toBe(false)
    expect(isRetiredBuiltinQAppKey(' ~builtin/tripo3d ')).toBe(true)
  })
})
