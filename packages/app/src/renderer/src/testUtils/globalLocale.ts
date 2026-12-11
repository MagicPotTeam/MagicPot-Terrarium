import i18next, { i18nReady } from '../i18n'

// Tests importing this helper explicitly select Chinese for singleton calls outside React.
// The universal setup has already initialised the active locale; select rather than re-init it.
await i18nReady
await i18next.changeLanguage('zh-CN')
