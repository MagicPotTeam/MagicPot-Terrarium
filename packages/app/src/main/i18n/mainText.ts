// packages/app/src/main/i18n/mainText.ts
// Text of the main-process native dialogs (quit with unsaved changes, window recovery, VC++
// runtime, save image, screenshot, Codex device login, data folder in use on another computer)
// and of the ComfyUI task failure reasons the task queue stores, in the renderer's UI language.
//
// The dictionaries are plain synchronous objects: the hang dialog must still work while the
// renderer does not answer, so it uses the language last reported by the renderer
// ('win:set-ui-language', see winControls.ts). Until the renderer reports one, the language
// follows the system locale (zh* -> zh-CN, anything else -> en-US, the same rule as the
// renderer's language detector).
import { app } from 'electron'

export type UiLanguage = 'en-US' | 'zh-CN'

export const DEFAULT_UI_LANGUAGE: UiLanguage = 'en-US'

const EN_US = {
  'unsaved.untitledCanvas': 'Untitled canvas',
  'unsaved.prompt': 'Save changes to “{title}” before quitting?',
  'unsaved.save': '&Save',
  'unsaved.dontSave': "Do&n't Save",
  'unsaved.cancel': 'Cancel',
  'unsaved.saveFailed': 'Could not save the canvas changes.',
  'unsaved.saveFailedDetail': 'Please try again. The window stays open.',
  'unsaved.saveTimeout': 'Timed out waiting for the save to finish.',
  'unsaved.ok': 'OK',
  'recovery.title': 'Window Recovery',
  'recovery.notAutomatic': "The window's display process stopped unexpectedly.",
  'recovery.budgetExhausted':
    'The window quit unexpectedly several times. Automatic recovery is paused.',
  'recovery.reloadFailed': 'The window did not recover after reloading.',
  'recovery.hangNotEnded': 'The unresponsive window process could not be ended.',
  'recovery.detail': 'Unsaved changes may not be recoverable. Reload the window?',
  'recovery.reload': 'Reload',
  'recovery.cancel': 'Cancel',
  'hang.title': 'Window Not Responding',
  'hang.message': 'The window has not responded for more than 15 seconds.',
  'hang.detail':
    'You can keep waiting or reload the window. A reply that is being generated will be ' +
    'interrupted and is not sent again automatically; after reloading, check that your last ' +
    'message is still in the conversation.',
  'hang.wait': 'Wait',
  'hang.reload': 'Reload',
  'vcRedist.title': 'VC++ Runtime Required',
  'vcRedist.message': 'The built-in ComfyUI needs the Microsoft Visual C++ Redistributable x64',
  'vcRedist.detail':
    'This runtime is missing on this system. Without it, ComfyUI may crash right away with ' +
    'error 0xC0000005. Install the official Microsoft runtime that ships with the app now?',
  'vcRedist.install': 'Install and Continue',
  'vcRedist.cancel': 'Cancel',
  'saveImage.title': 'Save Image',
  'screenshot.overlayHint': 'Drag to select an area · Esc to cancel',
  'screenshot.shortcutRegisterFailed':
    'Could not register the shortcut. Another program may be using it.',
  'codexDevice.title': 'Codex device login',
  'codexDevice.message': 'Codex device code: {code}',
  'codexDevice.detail':
    'The code has been copied to your clipboard. Paste it into the browser page to finish signing in.',
  'codexDevice.ok': 'OK',
  'dataFolder.title': 'Data In Use',
  'dataFolder.inUse':
    'This data is being used on another computer ({host}).\n\n' +
    'Quit MagicPot on that computer first, then open it here.',
  'dataFolder.inUseUnnamed':
    'This data is being used on another computer.\n\n' +
    'Quit MagicPot on that computer first, then open it here.',
  'dataFolder.taken': 'Another computer ({host}) is now using this data.',
  'dataFolder.takenUnnamed': 'Another computer is now using this data.',
  'dataFolder.visited':
    'Another computer ({host}) used this data while this one was disconnected from it.',
  'dataFolder.outOfDate': 'What you see here is out of date.',
  'dataFolder.consequences':
    'Quit without saving: changes not yet saved on this computer are lost.\n' +
    'Keep using: saving here overwrites the changes made on the other computer.',
  'dataFolder.quitUnsaved': 'Quit Without Saving',
  'dataFolder.keepUsing': 'Keep Using',
  'comfy.lostContact':
    'Lost contact with ComfyUI. Check that it is still running, then run the task again.',
  'comfy.promptVanished': 'ComfyUI no longer has this task (it may have restarted). Run it again.'
} as const satisfies Record<string, string>

export type MainTextKey = keyof typeof EN_US

// Typed as Record<MainTextKey, string>: a missing key or an extra key is a compile error, so
// both dictionaries always have the same keys.
const ZH_CN: Record<MainTextKey, string> = {
  'unsaved.untitledCanvas': '未命名画布',
  'unsaved.prompt': '要在退出之前存储对「{title}」的更改吗？',
  'unsaved.save': '是(Y)',
  'unsaved.dontSave': '否(N)',
  'unsaved.cancel': '取消',
  'unsaved.saveFailed': '无法存储画布更改。',
  'unsaved.saveFailedDetail': '请重试，窗口将保持打开。',
  'unsaved.saveTimeout': '等待保存响应超时。',
  'unsaved.ok': '确定',
  'recovery.title': '窗口恢复',
  'recovery.notAutomatic': '窗口的显示进程已意外停止。',
  'recovery.budgetExhausted': '窗口多次意外退出，自动恢复已暂停。',
  'recovery.reloadFailed': '窗口重新加载后仍未恢复。',
  'recovery.hangNotEnded': '未能结束没有响应的窗口进程。',
  'recovery.detail': '未保存的更改可能无法恢复。是否尝试重新加载窗口？',
  'recovery.reload': '重新加载',
  'recovery.cancel': '取消',
  'hang.title': '窗口没有响应',
  'hang.message': '窗口已超过 15 秒没有响应。',
  'hang.detail':
    '可以继续等待，或重新加载窗口。正在生成的回复会中断，不会自动重新发送；重新加载后请确认你最后发送的消息仍在对话中。',
  'hang.wait': '等待',
  'hang.reload': '重新加载',
  'vcRedist.title': '需要安装 VC++ 运行库',
  'vcRedist.message': '内置 ComfyUI 需要 Microsoft Visual C++ Redistributable x64',
  'vcRedist.detail':
    '检测到系统缺少该运行库。缺失时 ComfyUI 可能会直接崩溃并显示 0xC0000005。是否现在安装随包附带的 Microsoft 官方运行库？',
  'vcRedist.install': '安装并继续',
  'vcRedist.cancel': '取消',
  'saveImage.title': '保存图片',
  'screenshot.overlayHint': '拖拽选择截图区域 · ESC 取消',
  'screenshot.shortcutRegisterFailed': '快捷键注册失败，可能被其他程序占用',
  'codexDevice.title': 'Codex 设备登录',
  'codexDevice.message': 'Codex 设备码：{code}',
  'codexDevice.detail': '设备码已复制到剪贴板。请将其粘贴到浏览器页面中完成登录。',
  'codexDevice.ok': '确定',
  'dataFolder.title': '数据正在使用',
  'dataFolder.inUse':
    '这份数据正在另一台电脑（{host}）上使用。\n\n请先在那台电脑上退出 MagicPot，再在这里打开。',
  'dataFolder.inUseUnnamed':
    '这份数据正在另一台电脑上使用。\n\n请先在那台电脑上退出 MagicPot，再在这里打开。',
  'dataFolder.taken': '另一台电脑（{host}）现在正在使用这份数据。',
  'dataFolder.takenUnnamed': '另一台电脑现在正在使用这份数据。',
  'dataFolder.visited': '本机与数据断开期间，另一台电脑（{host}）用过这份数据。',
  'dataFolder.outOfDate': '这里显示的内容已经过时。',
  'dataFolder.consequences':
    '退出，不保存：这台电脑上还没保存的改动会丢掉。\n继续使用：这台电脑一保存，就会盖掉另一台电脑上的改动。',
  'dataFolder.quitUnsaved': '退出，不保存',
  'dataFolder.keepUsing': '继续使用',
  'comfy.lostContact': '与 ComfyUI 失去连接。请确认 ComfyUI 仍在运行，然后重新运行任务。',
  'comfy.promptVanished': 'ComfyUI 中已没有这个任务（它可能已重启）。请重新运行。'
}

export const MAIN_TEXT: Readonly<Record<UiLanguage, Readonly<Record<MainTextKey, string>>>> = {
  'en-US': EN_US,
  'zh-CN': ZH_CN
}

/** zh* (any case, any region) -> zh-CN, any other string -> en-US, anything else -> null. */
export function normalizeUiLanguage(value: unknown): UiLanguage | null {
  if (typeof value !== 'string') return null
  return value.trim().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
}

// The language the renderer reported last; null until it reports one.
let reportedLanguage: UiLanguage | null = null

/**
 * The system locale, read lazily: app.getLocale() is empty until the app is ready, when the
 * operating system's own language list already answers, and several test mocks of 'electron' have
 * no `app` or no getLocale (accessing a missing export of a mocked module throws, hence the
 * try/catch around the access too).
 */
function readSystemUiLanguage(): UiLanguage {
  try {
    const system = app as { getLocale?: unknown; getPreferredSystemLanguages?: unknown } | undefined
    const ask = (method: unknown): unknown =>
      typeof method === 'function' ? method.call(app) : undefined
    let locale = ask(system?.getLocale)
    if (typeof locale !== 'string' || !locale.trim()) {
      const preferred = ask(system?.getPreferredSystemLanguages)
      locale = Array.isArray(preferred) ? preferred[0] : undefined
    }
    if (typeof locale === 'string' && locale.trim()) {
      return normalizeUiLanguage(locale) ?? DEFAULT_UI_LANGUAGE
    }
  } catch {
    // No usable locale: fall back below.
  }
  return DEFAULT_UI_LANGUAGE
}

/** The UI language for main-process dialogs: the renderer's, else the system locale's. */
export function getUiLanguage(): UiLanguage {
  return reportedLanguage ?? readSystemUiLanguage()
}

/**
 * Records the renderer's UI language. Values that are not strings are ignored (null is
 * returned); zh* maps to zh-CN and every other string to en-US. Never throws.
 */
export function setUiLanguage(value: unknown): UiLanguage | null {
  const language = normalizeUiLanguage(value)
  if (language) reportedLanguage = language
  return language
}

/** Tests only: forget the reported language, so the system locale applies again. */
export function resetUiLanguageForTests(): void {
  reportedLanguage = null
}

/**
 * The text for `key` in `language` (default: the current UI language). `{name}` placeholders are
 * replaced in one pass, so a value that itself contains braces is inserted as it is.
 */
export function mainText(
  key: MainTextKey,
  params?: Readonly<Record<string, string>>,
  language: UiLanguage = getUiLanguage()
): string {
  const text = MAIN_TEXT[language][key]
  if (!params) return text
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? params[name] : placeholder
  )
}
