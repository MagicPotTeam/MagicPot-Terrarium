import { describe, expect, it } from 'vitest'
import { createProjectRecord, PROJECT_NAME_MAX_LENGTH } from '../pages/MainPage/projectStore'
import { getCanvasProjectName, isCanvasSceneFile } from './canvasProjectDropUtils'

const FALLBACK = 'Imported Canvas'
const hasLoneSurrogate = (value: string) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)

describe('canvasProjectDropUtils', () => {
  it('uses the .mpcanvas filename without its extension as the project name', () => {
    expect(getCanvasProjectName('\u89d2\u8272\u8bbe\u8ba1.mpcanvas', FALLBACK)).toBe(
      '\u89d2\u8272\u8bbe\u8ba1'
    )
    expect(getCanvasProjectName('Scene.MPCANVAS', FALLBACK)).toBe('Scene')
  })

  it('uses the caller fallback for a file with no name', () => {
    expect(getCanvasProjectName('.mpcanvas', FALLBACK)).toBe(FALLBACK)
    expect(getCanvasProjectName('   .mpcanvas', 'Localized fallback')).toBe('Localized fallback')
  })

  it('only accepts mpcanvas files', () => {
    expect(isCanvasSceneFile(new File(['{}'], 'scene.mpcanvas'))).toBe(true)
    expect(isCanvasSceneFile(new File(['{}'], 'scene.png'))).toBe(false)
  })

  it.each([
    ['a 200-character ASCII stem', 'a'.repeat(200)],
    ['an emoji stem', '\u{1F3A8}'.repeat(100)],
    ['an emoji stem cut at an odd length', `x${'\u{1F5BC}\uFE0F'.repeat(80)}`],
    ['a CJK stem', '\u753b\u5e03'.repeat(100)],
    ['a stem with a space at the cut', `${'b'.repeat(119)} tail`]
  ])('shortens %s to a name createProjectRecord accepts', (_label, stem) => {
    const name = getCanvasProjectName(`${stem}.mpcanvas`, FALLBACK)
    expect(name.length).toBeLessThanOrEqual(PROJECT_NAME_MAX_LENGTH)
    expect(name.length).toBeGreaterThan(PROJECT_NAME_MAX_LENGTH - 3)
    expect(hasLoneSurrogate(name)).toBe(false)
    expect(name).toBe(name.trim())
    expect(stem.startsWith(name)).toBe(true)
    expect(createProjectRecord({ id: 'tab-project-test', name, createdAt: 1 }).name).toBe(name)
  })

  it('keeps a name that already fits unchanged', () => {
    const stem = 'c'.repeat(PROJECT_NAME_MAX_LENGTH)
    expect(getCanvasProjectName(`${stem}.mpcanvas`, FALLBACK)).toBe(stem)
  })
})
