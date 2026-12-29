// packages/app/src/main/i18n/mainText.ts
// Text of the main-process native dialogs (quit with unsaved changes, window recovery, VC++
// runtime, save image, screenshot, Codex device login), of the ComfyUI task failure reasons the
// task queue stores and of a missing KohakuTerrarium, in the renderer's UI language.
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
  'comfyKeys.relayUnavailable':
    'Not sent: MagicPot could not start the local relay that keeps your model key out of the picture. Restart MagicPot and try again.',
  'comfyKeys.comfyUnreachable':
    'Not sent: ComfyUI cannot be reached at the moment. Please try again later.',
  'comfyKeys.comfyUnreachableLive':
    'Not sent: ComfyUI cannot be reached at the moment. It is tried again when the picture changes.',
  'comfyKeys.notAllowed':
    'Not sent: your model key would be written into the pictures, and this has not been allowed. {why} Open the quick app, run it once and choose "Always send".',
  'comfyKeys.notAllowedOnce':
    'Not sent: your model key would be written into the pictures, and this has not been allowed. {why} Run it from its page and choose "Send this time".',
  'comfyKeys.notAskedYet':
    'Not sent: you were not asked about this ComfyUI just now, it did not answer then. {why} Run it once more.',
  'comfyKeys.reason.join': '{first} {next}',
  'comfyKeys.batch.stopped':
    'The batch stopped, and the pictures that were not run are kept. {why} Click "Retry unfinished items" to confirm and go on.',
  'comfyKeys.batch.afterRestart': 'MagicPot was restarted, so it needs your confirmation again.',
  'comfyKeys.reason.remote': 'This ComfyUI runs on another computer.',
  'comfyKeys.reason.untold': 'This ComfyUI does not say which computer it runs on.',
  'comfyKeys.reason.azure': 'The key cannot be hidden for Azure yet.',
  'comfyKeys.reason.unclear': 'MagicPot cannot tell where this key comes from or what it is for.',
  'comfyKeys.reason.noAddress': 'This key has no model address.',
  'comfyKeys.reason.shared': 'One value is used in two places.',
  'comfyKeys.reason.short': 'This key is shorter than 8 characters.',
  'comfyKeys.reason.addressRefused': 'This model address cannot be relayed.',
  'comfyKeys.reason.proxy':
    'The system proxy does not let 127.0.0.1 through, so ComfyUI cannot reach the relay that keeps the key out. Let 127.0.0.1 go direct in the proxy program, or turn the system proxy off.',
  'comfyKeys.reason.otherAddress':
    'The key would go to an address that is not the one in your model configuration.',
  'comfyKeys.goesTo': 'The key would be sent to: {address}.',
  'comfyKeys.goesUnknown': 'There is no telling where the key would be sent.',
  'comfyKeys.goesMaybe': 'The key may be sent to {address}, or to some other address.',
  'comfyKeys.notAllowedAddress':
    'Not sent: your model key would go to an address that is not the one in your model configuration, and this has not been allowed. {where} Run it from its page and choose in the question, or add a model configuration for that address in Settings.',
  'comfyKeys.oldRelayAddress':
    'Not sent: the model address in this workflow is a temporary one that MagicPot gave out before. Choose a model configuration again.',
  'comfyKeys.unaddressed':
    'Nodes without a model address: {nodes}. With it filled in, the key can be protected.',
  'comfyKeys.why.notWeb': 'The address is not a web address.',
  'comfyKeys.why.scheme': 'Only http and https addresses can be relayed.',
  'comfyKeys.why.credentials': 'The address holds a user name or password.',
  'comfyKeys.why.query': 'The address has a ? or # part.',
  'comfyKeys.why.shortKey': 'The key is too short.',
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
  'comfy.lostContact':
    'Lost contact with ComfyUI. Check that it is still running, then run the task again.',
  'comfy.promptVanished': 'ComfyUI no longer has this task (it may have restarted). Run it again.',
  'comfy.submissionUnknown':
    'ComfyUI did not confirm the task, so it may be running. Look for {promptId} in the queue and history of that ComfyUI before you submit again.',
  'comfy.taskFailed': 'The task failed.',
  'comfy.maskedKeySubmitted':
    'The key was removed from this record. Enter it again, or choose a model configuration.',
  'comfy.recordNotShown': 'This record is not shown, because the keys in it could not be removed.',
  'comfy.maskedKeySaved':
    'Not saved: the key was removed from this content, so it would be saved without one. Use the original file or image instead.',
  'mcp.connectionFailed':
    'The connection failed. The reason was not sent to the remote computer; ask the assistant on the computer that runs MagicPot to check the MCP status.',
  'comfy.keysNotCleared':
    'Could not make sure the keys were removed from the quick app, so it was not handed on.',
  'kt.notInstalled':
    'KohakuTerrarium is not installed. Download the file of this version whose name ends in ' +
    '-kohakuterrarium.7z from {url} and extract it into the MagicPot folder (the one with ' +
    'magicpot.exe). Or turn KohakuTerrarium off in Settings.',
  'kt.notInstalledFromSource':
    'KohakuTerrarium is not set up. Running from source, it needs the sub-repository ' +
    '(git submodule update --init vendor/kohakuterrarium) and a Python 3.13 virtual environment ' +
    '(venv) with the packages of scripts/kt-python/requirements.lock, a list for Windows only. ' +
    'Give the full path of the python.exe in that environment in the environment variable ' +
    'MAGICPOT_KT_PYTHON, then restart MagicPot. Or turn KohakuTerrarium off in Settings.',
  'ktPanel.deletePearl.message':
    'Delete the KohakuTerrarium pearl “{name}”?\nAll its versions are removed. This cannot be undone.',
  'ktPanel.deletePearl.confirm': 'Delete',
  'ktPanel.deletePearl.untitled': '(untitled)',
  'ktPanel.unasked.doesNot':
    'The agent "{name}" ({from}) writes files and runs commands without asking you. Use it all the same?',
  'ktPanel.unasked.partly':
    'The agent "{name}" ({from}) does some things without asking you. Use it all the same?',
  'ktPanel.unasked.unknown':
    'Whether the agent "{name}" ({from}) asks you before it acts could not be found out. Use it all the same?',
  'ktPanel.unasked.tools':
    'The agent "{name}" ({from}) does these without asking you: {tools}. Use it all the same?',
  'ktPanel.unasked.program':
    'Whether an agent on your {program} account asks before it acts is up to {program}; MagicPot cannot control it. Use it all the same?',
  'ktPanel.unasked.use': 'Use anyway',
  'ktPanel.unasked.closes':
    'Cancel leaves this conversation unopened. The conversation and its scheduled tasks are kept.',
  'ktPanel.unasked.gem': 'If you cancel, the Gem is kept but does not run.',
  'ktPanel.openLink.message': 'Open this address in your browser?\n\nSite: {site}\n\n{address}',
  'ktPanel.openLink.more': '… ({count} more characters are not shown)',
  'ktPanel.openLink.confirm': 'Open',
  'ktPanel.openLink.paused': 'Opening addresses is paused for 1 minute.',
  'ktPanel.openLink.ownScreens':
    "This extension's own screens cannot be shown in MagicPot; its tools work as usual.",
  // Red notes of the page when a turn of the panel is stopped by a failure. The reason itself is
  // for the model and for the panel; what the user did themselves gets no note.
  'ktPanel.toast.maybeSubmitted':
    'An operation may already have been submitted and charged. Check its result in the panel before running it again.',
  'ktPanel.toast.expired': 'An operation got no confirmation in time and was not run.',
  'ktPanel.toast.toolLimit':
    'The turn used too many tools and was stopped. Send another message to go on.',
  'ktPanel.toast.stopped':
    'An operation in the panel failed, so its turn was stopped. The reason is in the panel.'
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
  'comfyKeys.relayUnavailable':
    '没有提交：MagicPot 没能启动本机中转，模型密钥会被写进图片。请重启 MagicPot 后再试。',
  'comfyKeys.comfyUnreachable': '没有提交：暂时连不上 ComfyUI，请稍后再试。',
  'comfyKeys.comfyUnreachableLive': '没有提交：暂时连不上 ComfyUI。改动画面后会再试。',
  'comfyKeys.notAllowed':
    '没有提交：模型密钥会被写进图片，而这还没有得到允许。{why}请打开这个快应用运行一次，选"以后都照发"。',
  'comfyKeys.notAllowedOnce':
    '没有提交：模型密钥会被写进图片，而这还没有得到允许。{why}请在它的页面上运行，选"这次照发"。',
  'comfyKeys.notAskedYet':
    '没有提交：刚才提问时这台 ComfyUI 没有答话，没有问到它。{why}请再运行一次。',
  'comfyKeys.reason.join': '{first}{next}',
  'comfyKeys.batch.stopped': '批量已停下，没跑完的图片都还在。{why}点“重试未完成项”确认后接着跑。',
  'comfyKeys.batch.afterRestart': '重启后需要你重新确认。',
  'comfyKeys.reason.remote': '这台 ComfyUI 在另一台电脑上。',
  'comfyKeys.reason.untold': '这台 ComfyUI 没有告诉 MagicPot 它在哪台机器上运行。',
  'comfyKeys.reason.azure': 'Azure 的接口暂时没法替你藏住密钥。',
  'comfyKeys.reason.unclear': 'MagicPot 看不准这个密钥从哪来、给谁用。',
  'comfyKeys.reason.noAddress': '这个密钥没有配模型地址。',
  'comfyKeys.reason.shared': '同一个值被两处共用。',
  'comfyKeys.reason.short': '这个密钥不到 8 个字符。',
  'comfyKeys.reason.addressRefused': '这个模型地址没法中转。',
  'comfyKeys.reason.proxy':
    '系统代理没有放行 127.0.0.1，ComfyUI 连不到代管密钥的中转。在代理软件里让 127.0.0.1 直连，或关掉系统代理。',
  'comfyKeys.reason.otherAddress': '密钥要发去的地址和模型配置里的不一样。',
  'comfyKeys.goesTo': '密钥会发给：{address}。',
  'comfyKeys.goesUnknown': '看不出密钥会发到哪里。',
  'comfyKeys.goesMaybe': '密钥可能会发给：{address}，也可能是别的地址。',
  'comfyKeys.notAllowedAddress':
    '没有发送：密钥要发去的地址和模型配置里的不一样，还没有得到允许。{where}请在快应用页面运行一次并在弹窗里选择，或者在设置里为这个地址添加模型配置。',
  'comfyKeys.oldRelayAddress':
    '没有发送：工作流里的模型地址是 MagicPot 以前的临时地址，请重新选模型配置。',
  'comfyKeys.unaddressed': '没填模型地址的节点：{nodes}。填上地址就能走保护。',
  'comfyKeys.why.notWeb': '地址不是网址。',
  'comfyKeys.why.scheme': '只能中转 http 和 https 地址。',
  'comfyKeys.why.credentials': '地址里带有用户名或密码。',
  'comfyKeys.why.query': '地址里带有 ? 或 # 部分。',
  'comfyKeys.why.shortKey': '密钥太短。',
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
  'comfy.lostContact': '与 ComfyUI 失去连接。请确认 ComfyUI 仍在运行，然后重新运行任务。',
  'comfy.promptVanished': 'ComfyUI 中已没有这个任务（它可能已重启）。请重新运行。',
  'comfy.submissionUnknown':
    '没有收到 ComfyUI 的确认，任务可能已经在运行。请先到那台 ComfyUI 的队列和历史里找任务 {promptId}，确认没有再重新提交。',
  'comfy.taskFailed': '任务失败。',
  'comfy.maskedKeySubmitted': '记录里的密钥已去掉，请重新填写或选用模型配置。',
  'comfy.recordNotShown': '记录里的密钥无法去掉，所以不显示这条记录。',
  'comfy.maskedKeySaved':
    '没有保存：这份内容里的密钥已被去掉，存下去会缺密钥。请换原来的文件或图片。',
  'mcp.connectionFailed':
    '连接出错。原因没有发给远程电脑，可以在运行 MagicPot 的电脑上让助手查 MCP 状态。',
  'comfy.keysNotCleared': '无法确认快应用里的密钥已清干净，所以没有交出去。',
  'kt.notInstalled':
    '还没装 KohakuTerrarium。请到 {url} 下载同一版本里以 -kohakuterrarium.7z 结尾的包，解压到 MagicPot 所在的文件夹（有 magicpot.exe 的那个）。不想用可以在设置里关掉 KohakuTerrarium。',
  'kt.notInstalledFromSource':
    '从源码运行时要用 KohakuTerrarium，需要先拉取 vendor/kohakuterrarium 子仓（git submodule update --init vendor/kohakuterrarium），再用 Python 3.13 建一个虚拟环境（venv），在里面装好 scripts/kt-python/requirements.lock 里的依赖（这份清单只适用于 Windows），把环境变量 MAGICPOT_KT_PYTHON 设成虚拟环境里 python.exe 的完整路径，然后重新启动 MagicPot。不想用可以在设置里关掉 KohakuTerrarium。',
  'ktPanel.deletePearl.message':
    '要删除 KohakuTerrarium 的珍珠「{name}」吗？\n它的所有版本都会删除，无法恢复。',
  'ktPanel.deletePearl.confirm': '删除',
  'ktPanel.deletePearl.untitled': '（未命名）',
  'ktPanel.unasked.doesNot': '智能体“{name}”（{from}）写文件、运行命令前不会问你。仍然使用吗？',
  'ktPanel.unasked.partly': '智能体“{name}”（{from}）有些操作动手前不会问你。仍然使用吗？',
  'ktPanel.unasked.unknown': '没法确认智能体“{name}”（{from}）动手前会不会问你。仍然使用吗？',
  'ktPanel.unasked.tools': '智能体“{name}”（{from}）动手前不会问你这些操作：{tools}。仍然使用吗？',
  'ktPanel.unasked.program':
    '用 {program} 账号跑的智能体，动手前问不问由 {program} 自己决定，MagicPot 管不到。仍然使用吗？',
  'ktPanel.unasked.use': '仍然使用',
  'ktPanel.unasked.closes': '点“取消”就不打开这个对话；对话和定时任务都还在。',
  'ktPanel.unasked.gem': '点“取消”，这个 Gem 会留着，但不会运行。',
  'ktPanel.openLink.message': '要用系统浏览器打开这个网址吗？\n\n网站：{site}\n\n{address}',
  'ktPanel.openLink.more': '……（还有 {count} 个字符没有显示）',
  'ktPanel.openLink.confirm': '打开',
  'ktPanel.openLink.paused': '已暂停打开网址 1 分钟。',
  'ktPanel.openLink.ownScreens': '这个扩展的界面在 MagicPot 里看不了，它的工具照常能用。',
  'ktPanel.toast.maybeSubmitted':
    '有一项操作可能已经提交并扣费，请先到面板里查看结果，不要直接重做。',
  'ktPanel.toast.expired': '有一项操作没等到你确认，没有执行。',
  'ktPanel.toast.toolLimit': '这一轮用的工具次数太多，已经停下；需要的话再发一条消息。',
  'ktPanel.toast.stopped': '面板里有一项操作失败，这一轮已停下，原因写在面板里。'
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
 * The system locale, read lazily: app.getLocale() is only meaningful once the app is ready, and
 * several test mocks of 'electron' have no `app` or no getLocale (accessing a missing export of a
 * mocked module throws, hence the try/catch around the access too).
 */
function readSystemUiLanguage(): UiLanguage {
  try {
    const getLocale = (app as { getLocale?: unknown } | undefined)?.getLocale
    if (typeof getLocale === 'function') {
      const locale: unknown = getLocale.call(app)
      if (typeof locale === 'string' && locale.trim()) {
        return normalizeUiLanguage(locale) ?? DEFAULT_UI_LANGUAGE
      }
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
