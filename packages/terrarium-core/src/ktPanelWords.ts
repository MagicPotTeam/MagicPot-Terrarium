/**
 * What the panel refuses is written in English where it is thrown, much of it in code that does not
 * know the language of the user. Here is each in Chinese. What is already said in the language of
 * the page is not in this list and stays as it is, as is what KohakuTerrarium itself says.
 */

/** Said when MagicPot's agent is to be added to a conversation, or to be made something else of. */
export const KT_PANEL_ONE_AGENT =
  'A conversation has only one MagicPot agent. For another one, start a new conversation; to add a different agent, first install an extension package that brings agents.'

type InBoth = { zh: string; en: string }

/** Of MagicPot's own agent whose files were changed; the Agent of the other chat says it too. */
export const KT_PANEL_CREATURE_CHANGED: InBoth = {
  zh: 'MagicPot 智能体的文件被改过，已经恢复。请重启 MagicPot 再继续。',
  en: "The files of MagicPot's agent were changed and have been restored. Restart MagicPot before you continue."
}
export const KT_PANEL_CREATURE_NOT_RESTORED: InBoth = {
  zh: 'MagicPot 智能体的文件被改过，没能恢复。请重启 MagicPot 再继续。',
  en: "The files of MagicPot's agent were changed and could not be restored. Restart MagicPot before you continue."
}

/** For where the language of the reader is not known: both, Chinese first. */
export const ktPanelBoth = ({ zh, en }: InBoth): string => `${zh} / ${en}`

// What the panel does not offer, or only shows, each with its reason.
export const KT_PANEL_MODELS_ELSEWHERE = 'Models are set in the settings of MagicPot.'
export const KT_PANEL_ONLY_SHOWN = 'This can only be looked at here, not changed.'
export const KT_PANEL_NO_STUDIO =
  'The Studio of KohakuTerrarium is not offered in MagicPot, since it changes the files of agents.'
export const KT_PANEL_NO_APP_UPDATE =
  'MagicPot manages the version of KohakuTerrarium and its updates.'
export const KT_PANEL_NO_AUDIT =
  'The security check is not offered in MagicPot. Nothing was checked here, which does not mean that there is no problem.'
export const KT_PANEL_NO_COMPUTER =
  'Reading the settings of computer use would start programs on this computer, so MagicPot does not offer them.'
export const KT_PANEL_NO_SPAWN =
  'This version of KohakuTerrarium puts an agent made by /spawn into a session of its own that cannot be seen or stopped, so it is not available here.'
export const KT_PANEL_NO_JOIN_ONE =
  'This version of KohakuTerrarium cannot join one agent of another conversation to a channel.'
export const KT_PANEL_ENV_SECRET =
  'The variables of this agent hold a password of MagicPot, so they are not shown.'
export const KT_PANEL_FORMER_NOTES =
  'This project has no notes of its own yet, and KohakuTerrarium would list with them the notes that projects which are gone have left. So they are not shown here; they can be seen once this project has a note of its own.'

const BOTH: ReadonlyMap<string, InBoth> = new Map(
  [KT_PANEL_CREATURE_CHANGED, KT_PANEL_CREATURE_NOT_RESTORED].map((said) => [
    ktPanelBoth(said),
    said
  ])
)

const CHINESE: ReadonlyMap<string, string> = new Map([
  [
    KT_PANEL_ONE_AGENT,
    '一个对话里只能有一个 MagicPot 智能体。想再开一个，请新建对话；想加别的智能体，先安装带智能体的扩展包。'
  ],
  [KT_PANEL_MODELS_ELSEWHERE, '模型在 MagicPot 设置里填。'],
  [KT_PANEL_ONLY_SHOWN, '这一项在 MagicPot 里只能查看，不能修改。'],
  [KT_PANEL_NO_STUDIO, 'MagicPot 里不提供 KohakuTerrarium 的 Studio：它能改智能体的文件。'],
  [KT_PANEL_NO_APP_UPDATE, 'KohakuTerrarium 的版本和更新由 MagicPot 管理。'],
  [KT_PANEL_NO_AUDIT, 'MagicPot 里不提供安全检查。这里什么都没有检查过，不代表没有问题。'],
  [KT_PANEL_NO_COMPUTER, '读取“电脑操作”的设置会在这台电脑上启动程序，MagicPot 里不提供。'],
  [
    KT_PANEL_NO_SPAWN,
    '当前版本的 KohakuTerrarium 里，/spawn 建出的智能体会落在看不见、停不掉的单独会话里，这里不可用。'
  ],
  [
    KT_PANEL_NO_JOIN_ONE,
    '当前版本的 KohakuTerrarium 不能把另一个对话里的某一个智能体单独接进频道。'
  ],
  [KT_PANEL_ENV_SECRET, '这个智能体的环境变量里带着 MagicPot 的口令，所以这里不显示。'],
  [
    KT_PANEL_FORMER_NOTES,
    '这个项目还没有自己的笔记。KohakuTerrarium 会连同其他已经不在的项目留下的笔记一起列出来，所以这里不显示；等本项目有了自己的笔记就能看。'
  ],
  [
    'This agent does not work in the folder of this project, so its notes are not shown here.',
    '这个智能体的工作目录不在本项目里，这里不显示它的笔记。'
  ],
  ['A configuration written by hand is not available here.', '这里不支持手写的配置。'],
  [
    'A terminal can only be opened in the folder of this project.',
    '终端只能在本项目的文件夹里打开。'
  ],
  ['An agent of this conversation already has this name.', '这个对话里已经有同名的智能体。'],
  ['Another computer cannot be chosen here.', '这里不能选别的电脑。'],
  ['Files must be attached, not named by a path.', '文件要作为附件添加，不能只给路径。'],
  ['KohakuTerrarium could not do this.', 'KohakuTerrarium 没能完成这个操作。'],
  [
    'KohakuTerrarium is not asking before it uses tools, so nothing was sent.',
    'KohakuTerrarium 使用工具前没有先询问，所以什么都没有发送。'
  ],
  [
    'No model is set up in MagicPot that KohakuTerrarium can use.',
    'MagicPot 里没有配置 KohakuTerrarium 能用的模型。'
  ],
  ['Only the folder of this project can be changed here.', '这里只能改本项目文件夹里的内容。'],
  ['Only the folder of this project can be opened here.', '这里只能打开本项目的文件夹。'],
  [
    'Only what an installed extension brings can be switched here.',
    '这里只能开关已安装的扩展包带来的内容。'
  ],
  ['Only your own messages can be sent here.', '这里只能发你自己的消息。'],
  ['Pictures must be attached, not named by an address.', '图片要作为附件添加，不能只给地址。'],
  ['Stopped before it was sent.', '发送前已停止。'],
  ['The attachments folder leads out of this project.', '附件文件夹指到了本项目外面。'],
  ['The canvas was not deleted.', '画布没有删除。'],
  ['The message is empty.', '消息是空的。'],
  ['The message is too large.', '内容太大，没有发送。'],
  ['This agent cannot be made a Gem.', '不能用这个智能体做 Gem。请保持默认，或换一个智能体。'],
  ['This agent runs on the account of its program.', '这个智能体用它所属程序的账号运行。'],
  ['This configuration cannot be used here.', '这里不能使用这个配置。'],
  ['This conversation has no channel of this name.', '这个对话里没有这个频道。'],
  ['No extension of this name has a screen of its own.', '没有这个名字的扩展带自己的界面。'],
  ['The typed line is not the command that would run.', '打的那行和要执行的命令不一致。'],
  [
    'This conversation is not open in this project. Only the newest 20000 saved conversations of all projects are looked through.',
    '这个对话没有在本项目里打开。（所有项目的已存对话只查了最新的 20000 条。）'
  ],
  [
    'Only the newest 20000 saved conversations of all projects are looked through, so older ones are not listed.',
    '所有项目的已存对话只查了最新的 20000 条，更早的没有列出来。'
  ],
  [
    'The file you have open is not of this project, so the agent was not told of it.',
    '你开着的文件不在本项目里，没有告诉智能体。'
  ],
  [
    'Searching by meaning needs an index to be built first, which fetches a model. Only words can be searched here.',
    '语义搜索要先建索引（需下载模型），这里只能按词搜索。'
  ],
  ['This conversation is not open in this project.', '本项目里没有打开这个对话。'],
  ['This file has no content.', '这个文件没有内容。'],
  ['This is not available in MagicPot.', 'MagicPot 里不提供这个功能。'],
  ['This model is not set up in MagicPot.', '这个模型没有在 MagicPot 里设置。'],
  ['This name is taken by MagicPot.', '这个名字由 MagicPot 占用。'],
  ['Unsupported message content.', '不支持这种消息内容。'],
  ['Unsupported message.', '不支持这个请求。'],
  // What MagicPot itself answers when a turn is to begin.
  ['KohakuTerrarium is not available.', 'KohakuTerrarium 现在不可用。'],
  [
    'KohakuTerrarium is only available in an open project.',
    'KohakuTerrarium 只能在打开的项目里使用。'
  ],
  ['The project was closed.', '项目已经关闭。'],
  ['The turn has ended.', '这一轮已经结束。'],
  ['This KohakuTerrarium panel is closed.', '这个 KohakuTerrarium 面板已经关闭。']
])

/** What the page is told: in its language alone, once that is known. */
/** Texts with a part that differs from one time to the next: a field of a request, its limit. */
const SHAPED: [RegExp, (...parts: string[]) => string][] = [
  [
    /^Too long: (\w+) may have at most (\d+) characters\.$/,
    (field, limit) => `太长了：${field} 最多 ${limit} 个字符。`
  ],
  [
    /^The extension (.+) points to a development address outside this computer, so it is not shown\.$/,
    (name) => `扩展包 ${name} 指向本机以外的开发地址，没有显示。`
  ],
  [
    /^This cannot be passed on as it is: (\w+)\.$/,
    (field) => `这一项写得不对，没法原样传过去：${field}。`
  ]
]

const inChinese = (said: string): string | undefined => {
  const exact = CHINESE.get(said)
  if (exact !== undefined) return exact
  for (const [shape, say] of SHAPED) {
    const found = shape.exec(said)
    if (found !== null) return say(...found.slice(1))
  }
  return undefined
}

export const ktPanelSaid = (said: string, language: unknown): string => {
  if (typeof language !== 'string' || language === '') return said
  const chinese = /^zh/i.test(language)
  const pair = BOTH.get(said)
  if (pair !== undefined) return chinese ? pair.zh : pair.en
  return chinese ? (inChinese(said) ?? said) : said
}
