import i18n, { type BackendModule } from 'i18next'
import { initReactI18next } from 'react-i18next'
import I18nextBrowserLanguageDetector from 'i18next-browser-languagedetector'
import type enResource from '@shared/locales/en-US/renderer.json'
import type zhResource from '@shared/locales/zh-CN/renderer.json'

// Used only for key typing (i18next.d.ts and canvasTranslation.ts), not runtime resources.
export declare const resources: {
  'en-US': { translation: typeof enResource }
  'zh-CN': { translation: typeof zhResource }
}

export const supportedLanguages = ['en-US', 'zh-CN'] as const
type SupportedLanguage = (typeof supportedLanguages)[number]
const loadLocale = (language: SupportedLanguage) =>
  language === 'zh-CN'
    ? import('@shared/locales/zh-CN/renderer.json')
    : import('@shared/locales/en-US/renderer.json')

const localeBackend: BackendModule = {
  type: 'backend',
  init() {
    // No backend options: both supported bundles are local build chunks.
  },
  read(language, _namespace, callback) {
    if (language !== 'en-US' && language !== 'zh-CN') {
      callback(new Error(`Unsupported renderer language: ${language}`), false)
      return
    }
    void loadLocale(language).then(
      (resource) => callback(null, resource.default),
      (error: unknown) => callback(error instanceof Error ? error : new Error(String(error)), false)
    )
  }
}

/** Best effort: native dialogs follow the UI language, or the system locale without a bridge. */
const reportUiLanguage = (): void => {
  try {
    if (typeof window === 'undefined') return
    const language = i18n.resolvedLanguage || i18n.language
    if (!language) return
    void Promise.resolve(window.win?.setUiLanguage?.(language)).catch(() => undefined)
  } catch {
    // Test beds and non-Electron environments may refuse access to window.win.
  }
}

i18n.on('languageChanged', reportUiLanguage)

const detection = {
  convertDetectedLanguage: (lng: string) => (lng.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US')
}
const languageDetector = new I18nextBrowserLanguageDetector(undefined, detection)
const detected = languageDetector.detect()
const initialLanguage: SupportedLanguage =
  (Array.isArray(detected) ? detected[0] : detected) === 'zh-CN' ? 'zh-CN' : 'en-US'

// Seed just the detected language. Key parity is enforced at build time; the English fallback
// loads after the first commit for unexpected runtime keys. Keeping the original detector also
// preserves URL/cookie/storage/system precedence and language-switch persistence.
export const i18nReady = (async (): Promise<void> => {
  const bundle = await loadLocale(initialLanguage)
  await i18n
    .use(initReactI18next)
    .use(languageDetector)
    .use(localeBackend)
    .init({
      lng: initialLanguage,
      resources: { [initialLanguage]: { translation: bundle.default } },
      partialBundledLanguages: false,
      preload: [],
      fallbackLng: 'en-US',
      supportedLngs: [...supportedLanguages],
      detection,
      interpolation: {
        escapeValue: false
      }
    })
  // With the seeded resources, init must not ask the backend for the fallback. Subsequent
  // changeLanguage/loadLanguages calls use the normal async backend lifecycle (no key flash).
  i18n.options.partialBundledLanguages = true
})()

async function loadLanguages(languages: readonly SupportedLanguage[]): Promise<void> {
  await i18nReady
  const missing = languages.filter((language) => !i18n.hasResourceBundle(language, 'translation'))
  if (!missing.length) return
  await new Promise<void>((resolve, reject) => {
    void i18n.loadLanguages(missing, (error) => {
      if (error || missing.some((language) => !i18n.hasResourceBundle(language, 'translation')))
        reject(new Error('Failed to load renderer locale', { cause: error }))
      else resolve()
    })
  })
}

export async function loadFallbackLanguage(): Promise<void> {
  try {
    await loadLanguages(['en-US'])
  } catch (error) {
    throw new Error('Failed to load renderer fallback locale', { cause: error })
  }
}

/** Approval anti-spoofing needs every shipped label, but only when an approval is shown. */
export const loadApprovalLanguages = (): Promise<void> => loadLanguages(supportedLanguages)

export default i18n
