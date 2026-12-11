import React from 'react'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const titleKey = 'app_shell.root_error.title'
const bodyKey = 'app_shell.root_error.body'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.resetModules()
  localStorage.clear()
  sessionStorage.clear()
  document.cookie = 'i18next=; max-age=0'
  window.history.replaceState(null, '', '/')
})
afterEach(() => {
  vi.doUnmock('@shared/locales/en-US/renderer.json')
  vi.doUnmock('@shared/locales/zh-CN/renderer.json')
})

function mockBundles() {
  const en = deferred()
  const zh = deferred()
  const loads = { en: vi.fn(), zh: vi.fn() }
  vi.doMock('@shared/locales/en-US/renderer.json', async () => {
    loads.en()
    await en.promise
    return {
      default: { app_shell: { root_error: { title: 'Renderer crashed', body: 'Fallback body' } } }
    }
  })
  vi.doMock('@shared/locales/zh-CN/renderer.json', async () => {
    loads.zh()
    await zh.promise
    return { default: { app_shell: { root_error: { title: '渲染器崩溃' } } } }
  })
  return { en, zh, loads }
}

describe('renderer locale startup', () => {
  it('loads English before the first render, and Chinese only on a persisted language switch', async () => {
    localStorage.setItem('i18nextLng', 'en-US')
    const { en, zh, loads } = mockBundles()
    const { default: i18n, i18nReady } = await import('./i18n')
    const renders: string[] = []
    function FirstRender() {
      const text = i18n.t(titleKey)
      renders.push(text)
      return <div>{text}</div>
    }
    const startup = i18nReady.then(() => render(<FirstRender />))
    expect(renders).toEqual([])
    expect(loads.zh).not.toHaveBeenCalled()
    en.resolve()
    await startup
    expect(renders).toEqual(['Renderer crashed'])
    expect(screen.getByText('Renderer crashed')).toBeVisible()
    expect(loads.en).toHaveBeenCalledTimes(1)
    expect(loads.zh).not.toHaveBeenCalled()

    const changed = vi.fn(() => i18n.t(titleKey))
    i18n.on('languageChanged', changed)
    const switching = i18n.changeLanguage('zh-CN')
    expect(i18n.t(titleKey)).toBe('Renderer crashed')
    expect(changed).not.toHaveBeenCalled()
    zh.resolve()
    await switching
    expect(changed.mock.results[0].value).toBe('渲染器崩溃')
    expect(i18n.t(bodyKey)).toBe('Fallback body')
    expect(localStorage.getItem('i18nextLng')).toBe('zh-CN')
  })

  it.each(['active', 'fallback'] as const)(
    'reports a failed %s locale chunk without blocking the active-only startup on fallback',
    async (failed) => {
      localStorage.setItem('i18nextLng', 'zh-CN')
      vi.doMock('@shared/locales/en-US/renderer.json', () => {
        if (failed === 'fallback') throw new Error('Missing fallback chunk')
        return { default: { app_shell: { root_error: { title: 'Renderer crashed' } } } }
      })
      vi.doMock('@shared/locales/zh-CN/renderer.json', () => {
        if (failed === 'active') throw new Error('Missing active chunk')
        return { default: { app_shell: { root_error: { title: 'Translated title' } } } }
      })
      const { i18nReady, loadFallbackLanguage } = await import('./i18n')
      if (failed === 'active') await expect(i18nReady).rejects.toThrow()
      else {
        await i18nReady
        await expect(loadFallbackLanguage()).rejects.toThrow('Failed to load renderer fallback locale')
      }
    }
  )

  it.each(['saved', 'query', 'cookie', 'system'] as const)(
    'preserves %s detection, renders Chinese without English, then loads runtime fallback',
    async (source) => {
      localStorage.setItem('i18nextLng', source === 'saved' ? 'zh-CN' : 'en-US')
      if (source === 'query') window.history.replaceState(null, '', '/?lng=zh-TW')
      if (source === 'cookie') document.cookie = 'i18next=zh-CN'
      if (source === 'system') {
        localStorage.clear()
        vi.spyOn(window.navigator, 'languages', 'get').mockReturnValue(['zh-HK'])
      }
      const { en, zh, loads } = mockBundles()
      const { default: i18n, i18nReady, loadFallbackLanguage } = await import('./i18n')
      zh.resolve()
      await i18nReady
      // English is still unresolved: it neither loads nor gates the first React render.
      render(<div>{i18n.t(titleKey)}</div>)
      expect(screen.getByText('渲染器崩溃')).toBeVisible()
      expect(i18n.language).toBe('zh-CN')
      expect(loads.en).not.toHaveBeenCalled()
      expect(loads.zh).toHaveBeenCalledTimes(1)
      const fallback = loadFallbackLanguage()
      en.resolve()
      await fallback
      expect(i18n.t(bodyKey)).toBe('Fallback body')
      expect(loads.en).toHaveBeenCalledTimes(1)
      vi.restoreAllMocks()
    }
  )
})
