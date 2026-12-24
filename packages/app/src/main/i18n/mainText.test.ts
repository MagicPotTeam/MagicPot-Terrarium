import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getLocaleMock, getPreferredSystemLanguagesMock, handleMock } = vi.hoisted(() => ({
  getLocaleMock: vi.fn<() => string>(() => 'en-US'),
  getPreferredSystemLanguagesMock: vi.fn<() => string[]>(() => []),
  handleMock: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getLocale: getLocaleMock,
    getPreferredSystemLanguages: getPreferredSystemLanguagesMock
  },
  BrowserWindow: vi.fn(),
  dialog: { showMessageBox: vi.fn() },
  ipcMain: { handle: handleMock }
}))

import {
  getUiLanguage,
  MAIN_TEXT,
  mainText,
  normalizeUiLanguage,
  resetUiLanguageForTests,
  setUiLanguage,
  type MainTextKey
} from './mainText'
import { winController } from '../winControls'

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/
const placeholdersOf = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(([, name]) => name)

describe('mainText dictionaries', () => {
  it('have the same keys in en-US and zh-CN', () => {
    const englishKeys = Object.keys(MAIN_TEXT['en-US']).sort()
    expect(englishKeys.length).toBeGreaterThan(0)
    expect(Object.keys(MAIN_TEXT['zh-CN']).sort()).toEqual(englishKeys)
  })

  it('have a non-empty text with the same placeholders in both languages, and no CJK in en-US', () => {
    for (const key of Object.keys(MAIN_TEXT['en-US']) as MainTextKey[]) {
      const english = MAIN_TEXT['en-US'][key]
      const chinese = MAIN_TEXT['zh-CN'][key]
      expect(english.trim(), key).not.toBe('')
      expect(chinese.trim(), key).not.toBe('')
      expect(CJK.test(english), key).toBe(false)
      expect(placeholdersOf(chinese), key).toEqual(placeholdersOf(english))
    }
  })

  it('keep the Chinese dialog text the app showed before it was localized', () => {
    const zh = MAIN_TEXT['zh-CN']
    expect([zh['unsaved.save'], zh['unsaved.dontSave'], zh['unsaved.cancel']]).toEqual([
      '是(Y)',
      '否(N)',
      '取消'
    ])
    expect(zh['unsaved.untitledCanvas']).toBe('未命名画布')
    expect(zh['saveImage.title']).toBe('保存图片')
    expect(zh['screenshot.shortcutRegisterFailed']).toBe('快捷键注册失败，可能被其他程序占用')
  })

  it('give the English unsaved-changes buttons access keys', () => {
    const en = MAIN_TEXT['en-US']
    expect([en['unsaved.save'], en['unsaved.dontSave'], en['unsaved.cancel']]).toEqual([
      '&Save',
      "Do&n't Save",
      'Cancel'
    ])
  })
})

describe('normalizeUiLanguage', () => {
  it.each([
    ['zh-CN', 'zh-CN'],
    ['zh', 'zh-CN'],
    ['zh-TW', 'zh-CN'],
    ['ZH-Hans', 'zh-CN'],
    [' zh-cn ', 'zh-CN'],
    ['en-US', 'en-US'],
    ['en-GB', 'en-US'],
    ['fr', 'en-US'],
    ['', 'en-US']
  ])('maps %j to %s', (value, expected) => {
    expect(normalizeUiLanguage(value)).toBe(expected)
  })

  it.each([undefined, null, 42, true, {}, ['zh-CN']])('ignores the non-string %j', (value) => {
    expect(normalizeUiLanguage(value)).toBeNull()
  })
})

describe('UI language cache', () => {
  beforeEach(() => {
    resetUiLanguageForTests()
    getLocaleMock.mockReset().mockReturnValue('en-US')
    getPreferredSystemLanguagesMock.mockReset().mockReturnValue([])
  })
  afterEach(() => {
    resetUiLanguageForTests()
  })

  it('asks the system for its languages while getLocale is still empty, before ready', () => {
    getLocaleMock.mockReturnValue('')
    getPreferredSystemLanguagesMock.mockReturnValue(['zh-Hans-SG', 'en-US'])
    expect(getUiLanguage()).toBe('zh-CN')
    getPreferredSystemLanguagesMock.mockReturnValue(['de-DE', 'zh-CN'])
    expect(getUiLanguage()).toBe('en-US')
  })

  it('goes by getLocale once it answers', () => {
    getPreferredSystemLanguagesMock.mockReturnValue(['zh-Hans-SG'])
    expect(getUiLanguage()).toBe('en-US')
  })

  it('follows the system locale until the renderer reports a language', () => {
    getLocaleMock.mockReturnValue('zh-CN')
    expect(getUiLanguage()).toBe('zh-CN')
    getLocaleMock.mockReturnValue('zh-TW')
    expect(getUiLanguage()).toBe('zh-CN')
    getLocaleMock.mockReturnValue('de-DE')
    expect(getUiLanguage()).toBe('en-US')
  })

  it.each([
    ['an empty locale', () => ''],
    [
      'a throwing getLocale',
      () => {
        throw new Error('not ready')
      }
    ],
    ['a non-string locale', () => 42 as unknown as string]
  ])('falls back to en-US for %s', (_label, implementation) => {
    getLocaleMock.mockImplementation(implementation)
    expect(getUiLanguage()).toBe('en-US')
  })

  it('keeps the reported language over the system locale and ignores non-strings', () => {
    getLocaleMock.mockReturnValue('en-US')
    expect(setUiLanguage('zh-CN')).toBe('zh-CN')
    expect(getUiLanguage()).toBe('zh-CN')
    expect(setUiLanguage(undefined)).toBeNull()
    expect(setUiLanguage({ language: 'en-US' })).toBeNull()
    expect(getUiLanguage()).toBe('zh-CN')
    expect(setUiLanguage('fr-FR')).toBe('en-US')
    expect(getUiLanguage()).toBe('en-US')
    getLocaleMock.mockReturnValue('zh-CN')
    expect(getUiLanguage()).toBe('en-US')
  })

  it('forgets the reported language on reset', () => {
    getLocaleMock.mockReturnValue('zh-CN')
    setUiLanguage('en-US')
    resetUiLanguageForTests()
    expect(getUiLanguage()).toBe('zh-CN')
  })

  it('does not read the system locale while a reported language is known', () => {
    setUiLanguage('en-US')
    getLocaleMock.mockClear()
    expect(getUiLanguage()).toBe('en-US')
    expect(getLocaleMock).not.toHaveBeenCalled()
  })
})

describe('mainText', () => {
  afterEach(() => {
    resetUiLanguageForTests()
  })

  it('reads the current UI language when no language is given', () => {
    setUiLanguage('zh-CN')
    expect(mainText('saveImage.title')).toBe('保存图片')
    setUiLanguage('en-US')
    expect(mainText('saveImage.title')).toBe('Save Image')
  })

  it('fills placeholders once, inserting the value as it is', () => {
    expect(mainText('unsaved.prompt', { title: 'A {title} $& $1' }, 'en-US')).toBe(
      'Save changes to “A {title} $& $1” before quitting?'
    )
    expect(mainText('codexDevice.message', { code: 'ABCD-1234' }, 'zh-CN')).toBe(
      'Codex 设备码：ABCD-1234'
    )
    expect(mainText('codexDevice.message', {}, 'en-US')).toBe('Codex device code: {code}')
  })
})

describe('win:set-ui-language IPC', () => {
  beforeEach(() => {
    handleMock.mockClear()
    resetUiLanguageForTests()
    getLocaleMock.mockReset().mockReturnValue('en-US')
  })
  afterEach(() => {
    resetUiLanguageForTests()
  })

  const setUiLanguageHandler = () => {
    winController.initIpc()
    const handler = handleMock.mock.calls.find(
      ([channel]) => channel === 'win:set-ui-language'
    )?.[1]
    expect(handler).toBeTypeOf('function')
    return handler as (event: unknown, language: unknown) => unknown
  }

  it('is registered next to the other win:* window controls', () => {
    winController.initIpc()
    const channels = handleMock.mock.calls.map(([channel]) => channel)
    expect(channels).toEqual(
      expect.arrayContaining(['win:minimize', 'win:close', 'win:set-ui-language'])
    )
    expect(channels.filter((channel) => channel === 'win:set-ui-language')).toHaveLength(1)
  })

  it('records the renderer language, maps other strings and ignores non-strings without throwing', () => {
    const handler = setUiLanguageHandler()

    expect(() => handler({}, 'zh-CN')).not.toThrow()
    expect(getUiLanguage()).toBe('zh-CN')
    expect(() => handler({}, 42)).not.toThrow()
    expect(() => handler({}, undefined)).not.toThrow()
    expect(() => handler({}, { toString: () => 'en-US' })).not.toThrow()
    expect(getUiLanguage()).toBe('zh-CN')
    handler({}, 'en-GB')
    expect(getUiLanguage()).toBe('en-US')
    handler({}, 'zh-Hant-TW')
    expect(getUiLanguage()).toBe('zh-CN')
  })
})

describe('mainText without a usable electron app', () => {
  afterEach(() => {
    vi.doUnmock('electron')
    vi.resetModules()
  })

  it('falls back to en-US when the electron module has no app export', async () => {
    vi.resetModules()
    vi.doMock('electron', () => ({}))
    const isolated = await import('./mainText')

    expect(isolated.getUiLanguage()).toBe('en-US')
    expect(isolated.mainText('saveImage.title')).toBe('Save Image')
  })
})
