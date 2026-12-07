import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zh from '@shared/locales/zh-CN/renderer.json'
import en from '@shared/locales/en-US/renderer.json'
import I18nextBrowserLanguageDetector from 'i18next-browser-languagedetector'

export const resources = {
  'en-US': { translation: en },
  'zh-CN': { translation: zh }
}

/**
 * Tells the main process the UI language, so that its native dialogs (quit with unsaved changes,
 * window recovery, ...) use it. Best effort: window.win is missing outside Electron and in the
 * web test environment, and test beds may refuse the access, so every failure is ignored (the
 * dialogs then follow the system locale).
 */
const reportUiLanguage = (): void => {
  try {
    if (typeof window === 'undefined') return
    const language = i18n.resolvedLanguage || i18n.language
    if (!language) return
    void Promise.resolve(window.win?.setUiLanguage?.(language)).catch(() => undefined)
  } catch {
    // Not reported: see above.
  }
}

i18n
  .use(initReactI18next)
  .use(I18nextBrowserLanguageDetector)
  .init({
    resources,
    fallbackLng: 'en-US',
    supportedLngs: ['en-US', 'zh-CN'],
    detection: {
      convertDetectedLanguage: (lng) => (lng.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
    },
    interpolation: {
      escapeValue: false
    }
  })
  .then(() => reportUiLanguage())

i18n.on('languageChanged', () => reportUiLanguage())

export default i18n
