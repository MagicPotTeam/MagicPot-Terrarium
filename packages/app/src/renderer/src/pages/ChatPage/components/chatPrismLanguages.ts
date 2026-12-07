import PrismLight from 'react-syntax-highlighter/dist/esm/prism-light'
import langMarkup from 'react-syntax-highlighter/dist/esm/languages/prism/markup'
import langCss from 'react-syntax-highlighter/dist/esm/languages/prism/css'
import langClike from 'react-syntax-highlighter/dist/esm/languages/prism/clike'
import langRegex from 'react-syntax-highlighter/dist/esm/languages/prism/regex'
import langJavascript from 'react-syntax-highlighter/dist/esm/languages/prism/javascript'
import langActionscript from 'react-syntax-highlighter/dist/esm/languages/prism/actionscript'
import langSql from 'react-syntax-highlighter/dist/esm/languages/prism/sql'
import langC from 'react-syntax-highlighter/dist/esm/languages/prism/c'
import langCpp from 'react-syntax-highlighter/dist/esm/languages/prism/cpp'
import langArduino from 'react-syntax-highlighter/dist/esm/languages/prism/arduino'
import langBash from 'react-syntax-highlighter/dist/esm/languages/prism/bash'
import langYaml from 'react-syntax-highlighter/dist/esm/languages/prism/yaml'
import langMarkdown from 'react-syntax-highlighter/dist/esm/languages/prism/markdown'
import langCsharp from 'react-syntax-highlighter/dist/esm/languages/prism/csharp'
import langAspnet from 'react-syntax-highlighter/dist/esm/languages/prism/aspnet'
import langBison from 'react-syntax-highlighter/dist/esm/languages/prism/bison'
import langCilkc from 'react-syntax-highlighter/dist/esm/languages/prism/cilkc'
import langCilkcpp from 'react-syntax-highlighter/dist/esm/languages/prism/cilkcpp'
import langCoffeescript from 'react-syntax-highlighter/dist/esm/languages/prism/coffeescript'
import langRuby from 'react-syntax-highlighter/dist/esm/languages/prism/ruby'
import langCssExtras from 'react-syntax-highlighter/dist/esm/languages/prism/css-extras'
import langDiff from 'react-syntax-highlighter/dist/esm/languages/prism/diff'
import langDocker from 'react-syntax-highlighter/dist/esm/languages/prism/docker'
import langLua from 'react-syntax-highlighter/dist/esm/languages/prism/lua'
import langFsharp from 'react-syntax-highlighter/dist/esm/languages/prism/fsharp'
import langFlow from 'react-syntax-highlighter/dist/esm/languages/prism/flow'
import langGlsl from 'react-syntax-highlighter/dist/esm/languages/prism/glsl'
import langGo from 'react-syntax-highlighter/dist/esm/languages/prism/go'
import langGraphql from 'react-syntax-highlighter/dist/esm/languages/prism/graphql'
import langTextile from 'react-syntax-highlighter/dist/esm/languages/prism/textile'
import langHlsl from 'react-syntax-highlighter/dist/esm/languages/prism/hlsl'
import langJson from 'react-syntax-highlighter/dist/esm/languages/prism/json'
import langIni from 'react-syntax-highlighter/dist/esm/languages/prism/ini'
import langJava from 'react-syntax-highlighter/dist/esm/languages/prism/java'
import langJavadoclike from 'react-syntax-highlighter/dist/esm/languages/prism/javadoclike'
import langScala from 'react-syntax-highlighter/dist/esm/languages/prism/scala'
import langJavadoc from 'react-syntax-highlighter/dist/esm/languages/prism/javadoc'
import langJsTemplates from 'react-syntax-highlighter/dist/esm/languages/prism/js-templates'
import langTypescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript'
import langJsdoc from 'react-syntax-highlighter/dist/esm/languages/prism/jsdoc'
import langN4js from 'react-syntax-highlighter/dist/esm/languages/prism/n4js'
import langJsExtras from 'react-syntax-highlighter/dist/esm/languages/prism/js-extras'
import langKotlin from 'react-syntax-highlighter/dist/esm/languages/prism/kotlin'
import langMakefile from 'react-syntax-highlighter/dist/esm/languages/prism/makefile'
import langObjectivec from 'react-syntax-highlighter/dist/esm/languages/prism/objectivec'
import langOpencl from 'react-syntax-highlighter/dist/esm/languages/prism/opencl'
import langPhpdoc from 'react-syntax-highlighter/dist/esm/languages/prism/phpdoc'
import langPhpExtras from 'react-syntax-highlighter/dist/esm/languages/prism/php-extras'
import langPowershell from 'react-syntax-highlighter/dist/esm/languages/prism/powershell'
import langPython from 'react-syntax-highlighter/dist/esm/languages/prism/python'
import langCshtml from 'react-syntax-highlighter/dist/esm/languages/prism/cshtml'
import langJsx from 'react-syntax-highlighter/dist/esm/languages/prism/jsx'
import langTsx from 'react-syntax-highlighter/dist/esm/languages/prism/tsx'
import langRust from 'react-syntax-highlighter/dist/esm/languages/prism/rust'
import langShellSession from 'react-syntax-highlighter/dist/esm/languages/prism/shell-session'
import langSwift from 'react-syntax-highlighter/dist/esm/languages/prism/swift'
import langVbnet from 'react-syntax-highlighter/dist/esm/languages/prism/vbnet'
import langToml from 'react-syntax-highlighter/dist/esm/languages/prism/toml'
import langXmlDoc from 'react-syntax-highlighter/dist/esm/languages/prism/xml-doc'

/**
 * Code highlighting for the chat with a small grammar set loaded up front and the rest on demand.
 *
 * react-syntax-highlighter's `Prism` registers all ~300 refractor grammars when its module is
 * evaluated (about 0.9 MB of code and a 200-300 ms task, paid whenever the chat module loads).
 * The chat now uses `PrismLight` on the same refractor registry with the grammars below, and
 * loads the full set (RSH's `prism` module, which registers `refractor/all`) the first time a
 * block needs a grammar that is not here.
 *
 * The highlighted output must stay what the full set gives, token for token. Several grammars
 * change others when they register (js-extras, js-templates, jsdoc, css-extras, xml-doc...),
 * read others while registering (javascript reads regex and markup), or clone others (typescript,
 * flow, jsx...). So this list is closed under those relations and kept in `refractor/all`'s
 * order: every grammar here ends up exactly as the full set builds it, and loading the full
 * set afterwards builds every other grammar exactly as before. `chatPrismLanguages.test.ts`
 * checks both against a fresh `refractor/all` in a separate process; rerun it after a
 * react-syntax-highlighter or refractor upgrade.
 */
const CHAT_PRISM_PRELOADED_GRAMMARS = [
  langMarkup,
  langCss,
  langClike,
  langRegex,
  langJavascript,
  langActionscript,
  langSql,
  langC,
  langCpp,
  langArduino,
  langBash,
  langYaml,
  langMarkdown,
  langCsharp,
  langAspnet,
  langBison,
  langCilkc,
  langCilkcpp,
  langCoffeescript,
  langRuby,
  langCssExtras,
  langDiff,
  langDocker,
  langLua,
  langFsharp,
  langFlow,
  langGlsl,
  langGo,
  langGraphql,
  langTextile,
  langHlsl,
  langJson,
  langIni,
  langJava,
  langJavadoclike,
  langScala,
  langJavadoc,
  langJsTemplates,
  langTypescript,
  langJsdoc,
  langN4js,
  langJsExtras,
  langKotlin,
  langMakefile,
  langObjectivec,
  langOpencl,
  langPhpdoc,
  langPhpExtras,
  langPowershell,
  langPython,
  langCshtml,
  langJsx,
  langTsx,
  langRust,
  langShellSession,
  langSwift,
  langVbnet,
  langToml,
  langXmlDoc
] as const

type PrismRegistry = { languages: Record<string, unknown> }
type RefractorSyntax = ((prism: PrismRegistry) => void) & { displayName: string }

const hasOwn = (target: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(target, key)

// refractor runs a syntax function with its registry: this one only keeps a handle on the
// registry PrismLight uses (it registers no language).
// Typed by assertion: the probe sets it inside registerLanguage, where TypeScript cannot see it.
let chatPrismRegistry = null as PrismRegistry | null
const captureRegistry: RefractorSyntax = Object.assign(
  (prism: PrismRegistry) => {
    chatPrismRegistry = prism
  },
  { displayName: 'chat-prism-registry-probe' }
)
PrismLight.registerLanguage(captureRegistry.displayName, captureRegistry)

for (const syntax of CHAT_PRISM_PRELOADED_GRAMMARS as readonly RefractorSyntax[]) {
  PrismLight.registerLanguage(syntax.displayName, syntax)
}

/**
 * refractor skips a syntax whose name is already a language. The grammars that only change
 * other grammars (js-templates, js-extras, css-extras...) add no language under their name, so
 * the full set would run them a second time (js-templates then throws, the others apply their
 * changes twice). An empty entry under their name makes refractor skip them. Code blocks never
 * ask for these names: the chat reads the language with `\w+`, which stops at the hyphen.
 */
export const CHAT_PRISM_REGISTRATION_MARKERS: readonly string[] = (() => {
  const registry = chatPrismRegistry
  if (!registry) return []
  const markers: string[] = []
  for (const syntax of CHAT_PRISM_PRELOADED_GRAMMARS as readonly RefractorSyntax[]) {
    if (hasOwn(registry.languages, syntax.displayName)) continue
    registry.languages[syntax.displayName] = {}
    markers.push(syntax.displayName)
  }
  return markers
})()

let allLanguagesLoaded = false
let allLanguagesLoad: Promise<void> | null = null
const allLanguagesListeners = new Set<() => void>()

/** Loads and registers every refractor grammar once; a failed load can be retried. */
export const loadAllChatPrismLanguages = (): Promise<void> => {
  if (allLanguagesLoaded) return Promise.resolve()
  // Without the registry the markers above are missing, and the full set would break it.
  if (!chatPrismRegistry) return Promise.reject(new Error('Chat Prism registry is missing'))
  if (!allLanguagesLoad) {
    allLanguagesLoad = import('react-syntax-highlighter/dist/esm/prism').then(
      () => {
        allLanguagesLoaded = true
        for (const listener of allLanguagesListeners) listener()
      },
      (error: unknown) => {
        allLanguagesLoad = null
        throw error
      }
    )
  }
  return allLanguagesLoad
}

export const subscribeChatPrismLanguages = (listener: () => void): (() => void) => {
  allLanguagesListeners.add(listener)
  return () => {
    allLanguagesListeners.delete(listener)
  }
}

// A Markdown code block (```lang inside the code) is highlighted with whatever grammar its
// language names, at highlight time: that can be any grammar. Markdown is tokenized that way
// (with its hooks) only as the language itself, or in md`...` templates, which js-templates
// handles for these languages only (by the name given to the highlighter).
const NESTED_FENCE = /```|~~~/
const NESTED_FENCE_LANGUAGES = new Set([
  'markdown',
  'md',
  'javascript',
  'js',
  'typescript',
  'ts',
  'jsx',
  'tsx'
])

/**
 * Whether highlighting `code` as `language` can differ from what the full grammar set gives,
 * i.e. whether the full set still has to be loaded for it. False once it is loaded.
 */
export const chatPrismNeedsAllLanguages = (language: string | undefined, code: string): boolean => {
  if (allLanguagesLoaded) return false
  // react-syntax-highlighter shows these as plain text with any grammar set.
  if (!language || language === 'text') return false
  const registry = chatPrismRegistry
  if (!registry || !hasOwn(registry.languages, language)) return true
  return NESTED_FENCE_LANGUAGES.has(language) && NESTED_FENCE.test(code)
}

// While a reply streams, a fence's language arrives a few characters at a time ("t", "ty"...).
const PARTIAL_LANGUAGE_DELAY_MS = 400

/**
 * Starts loading the full grammar set for a block whose language is not here. In a streaming
 * reply, a language that is the start of a known one (likely still arriving) waits a moment
 * first. Returns a cancel function for the effect that calls it.
 */
export const scheduleAllChatPrismLanguages = (
  language: string | undefined,
  streaming: boolean
): (() => void) => {
  const registry = chatPrismRegistry
  const partial =
    streaming &&
    Boolean(language) &&
    Boolean(registry) &&
    Object.keys(registry!.languages).some(
      (name) => name !== language && name.startsWith(language as string)
    )
  const start = () => {
    void loadAllChatPrismLanguages().catch(() => undefined)
  }
  if (!partial) {
    start()
    return () => undefined
  }
  const timer = setTimeout(start, PARTIAL_LANGUAGE_DELAY_MS)
  return () => clearTimeout(timer)
}

export const areAllChatPrismLanguagesLoaded = (): boolean => allLanguagesLoaded

/** The refractor registry PrismLight highlights with (tests compare its grammars). */
export const getChatPrismRegistryForTests = (): PrismRegistry | null => chatPrismRegistry

export { PrismLight as ChatPrismLight }
