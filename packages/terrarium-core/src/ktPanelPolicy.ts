/**
 * What the page of KohakuTerrarium's VS Code extension may ask of the KohakuTerrarium inside
 * MagicPot. Only what the page needs is known here; everything else is refused. Requests are
 * built again from the fields that are known, so nothing unknown is passed on.
 */
import {
  KT_PANEL_MODELS_ELSEWHERE,
  KT_PANEL_NO_APP_UPDATE,
  KT_PANEL_NO_AUDIT,
  KT_PANEL_NO_COMPUTER,
  KT_PANEL_NO_STUDIO,
  KT_PANEL_ONLY_SHOWN
} from './ktPanelWords'

export class KtPanelRefusal extends Error {
  constructor(
    /** Never 401: the page would take that as a question for a password. */
    readonly status: 400 | 403 | 404,
    message: string
  ) {
    super(message)
    this.name = 'KtPanelRefusal'
  }
}

type Target = { path: string; sessionId: string; creatureId: string }

/** What can be done to a canvas. `message` and `errors` reach the agent. */
export type PearlWrite = 'make' | 'version' | 'restore' | 'state' | 'message' | 'errors'

/**
 * Agents of a session and how they are wired. A creature is named by its id or its name, and the
 * gateway finds out whether it belongs to the project.
 */
export type KtPanelTeamRoute =
  | { kind: 'create-team' | 'add-agent' | 'apply-recipe'; path: string; sessionId: string }
  | {
      kind: 'member'
      method: 'POST' | 'DELETE'
      sessionId: string
      creature: string
      action: 'remove' | 'start' | 'stop' | 'look'
      query: string
    }
  | { kind: 'close-agent'; creature: string }
  | { kind: 'connect' | 'disconnect'; sessionId: string }
  | { kind: 'wire'; method: 'POST' | 'DELETE'; sessionId: string; creature: string }
  | {
      kind: 'outputs'
      method: 'GET' | 'POST' | 'DELETE'
      sessionId: string
      creature: string
      edge: string | undefined
    }
  | {
      kind: 'merge'
      path: string
      sessionId: string
      other: string
      channel?: string
      creature?: string
      direction?: string
    }
  | {
      kind: 'channel'
      method: 'POST' | 'PATCH' | 'DELETE'
      path: string
      sessionId: string
      action: 'add' | 'change' | 'rename' | 'send' | 'remove'
    }
  | {
      kind: 'room'
      method: 'POST' | 'PUT' | 'DELETE'
      path: string
      sessionId: string
      action: 'read' | 'read-now' | 'stop' | 'decision'
    }

/** Extension packages, their switches, and the programs that run on the user's own accounts. */
export type KtPanelExtensionRoute =
  | { kind: 'ask'; method: 'GET' | 'POST'; path: string }
  /** What the budget plugin of one agent says of itself; the gateway looks at what is asked. */
  | { kind: 'budget'; path: string }
  | { kind: 'install'; path: string; from: 'address' | 'market' }
  | { kind: 'install-file'; path: string }
  | { kind: 'uninstall' | 'update'; path: string }
  | { kind: 'prepare'; program: KtPanelProgram; path: string }
  | { kind: 'codex-login'; path: string }
  | {
      kind: 'switch'
      method: 'GET' | 'PUT' | 'POST'
      path: string
      sessionId: string
      creatureId: string
      type: 'plugin' | 'tool'
      name: string
    }

export const KT_PANEL_PROGRAMS = ['codex', 'claude-code', 'agy'] as const
export type KtPanelProgram = (typeof KT_PANEL_PROGRAMS)[number]

type FileRequest = {
  kind: 'files'
  op: 'tree' | 'find' | 'read' | 'raw'
  params: Record<string, string>
}

/** `path` is the request to pass on. Routes without one are answered by the gateway itself. */
export type KtPanelRoute =
  | { kind: 'capabilities' | 'models' | 'default-model' | 'setup' | 'folders' | 'creatures' }
  | { kind: 'answer'; value: unknown }
  | { kind: 'list' | 'active-list' | 'sidebar' | 'rooms' | 'diagnostics' | 'host'; path: string }
  | { kind: 'saved-list' | 'projects' | 'graph-snapshot'; path: string }
  | { kind: 'prefs' | 'save-prefs'; path: string }
  | { kind: 'preflight'; path: string; savedName: string }
  | { kind: 'read' | 'media'; path: string; sessionId: string }
  /**
   * The notes of an agent, and the variables it runs with: looked at before the page gets them,
   * for what they may name and hold.
   */
  | { kind: 'memory' | 'variables'; path: string; sessionId: string; creatureId: string }
  /** The history of a channel. The gateway looks that the conversation has one of this name. */
  | { kind: 'channel-history'; path: string; sessionId: string; channel: string }
  /** Not offered, or only shown: said with its reason. */
  | { kind: 'refused'; status: 400 | 403 | 404; message: string }
  /** The rows for the screens of extension packages, and the switch of one of them. */
  | { kind: 'extensions'; path: string }
  | { kind: 'extension-switch'; path: string; name: string }
  | { kind: 'create'; path: string }
  | { kind: 'resume'; path: string; savedName: string }
  | { kind: 'go-on-session'; path: string; sessionId: string }
  | { kind: 'close-session' | 'drive-transition'; path: string; sessionId: string }
  | ({ kind: 'inventory' | 'interrupt' | 'switch-model' | 'command' | 'input' } & Target)
  | ({ kind: 'regenerate' | 'edit' | 'read' | 'go-on' } & Target)
  | FileRequest
  | {
      kind: 'upload'
      name: string
      /** Of the working folder of the creature: where messages put files, or the folder itself. */
      folder: 'attachments' | '.'
      sessionId: string
      creatureId: string
    }
  | { kind: 'file-write'; op: 'write' | 'mkdir' | 'rename' | 'delete' }
  | { kind: 'file-upload'; target: string; replace: boolean }
  // Named by a saved conversation, or by a running one.
  | { kind: 'saved-read' | 'saved-bytes' | 'saved-post'; path: string; savedName: string }
  | { kind: 'saved-write'; path: string; savedName: string; field: 'title' | 'text' }
  | { kind: 'delete-saved'; path: string; savedName: string; team: boolean }
  | { kind: 'delete-several'; path: string }
  | { kind: 'marks' | 'set-marks' | 'pearl-list'; path: string }
  | { kind: 'rename'; path: string; sessionId: string | undefined; creature: string | undefined }
  | ({ kind: 'bytes' | 'job' | 'trigger-delete' } & Target)
  | ({ kind: 'trigger-write'; method: 'POST' | 'PUT' } & Target)
  | KtPanelTeamRoute
  | KtPanelExtensionRoute
  | { kind: 'gems' | 'gem-create' | 'looks'; path: string }
  | { kind: 'gem-options'; path: string; gem: string | undefined }
  | {
      kind: 'gem'
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
      path: string
      gem: string
      what: 'whole' | 'change' | 'chat' | 'bytes' | 'other'
    }
  | { kind: 'terrariums'; path: string }
  | { kind: 'mcp-list' | 'mcp-read' | 'mcp-add' }
  | { kind: 'mcp-usage' | 'mcp-test'; name: string }
  | { kind: 'mcp-change'; method: 'PATCH' | 'DELETE'; name: string }
  | ({ kind: 'pearl-write'; what: PearlWrite } & Target)
  | {
      kind: 'saved-pearl-write'
      path: string
      savedName: string
      creature: string
      what: PearlWrite
    }
  | { kind: 'delete-pearl'; path: string; sessionId: string; creature: string; pearlId: string }

export type KtPanelSocketRoute =
  { kind: 'graph' | 'changes' | 'silent'; path: string } | ({ kind: 'chat' | 'terminal' } & Target)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The decoded parts of a path, or null unless every part is one plain name. */
const segmentsOf = (path: string): string[] | null => {
  if (!path.startsWith('/')) return null
  const segments: string[] = []
  for (const raw of path.slice(1).split('/')) {
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return null
    }
    // eslint-disable-next-line no-control-regex
    if (segment === '' || /^\.+$/.test(segment) || /[/\\\u0000-\u001f\u007f]/.test(segment))
      return null
    segments.push(segment)
  }
  return segments
}

const pathOf = (segments: readonly string[]): string =>
  `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`

/** The query as a plain list of options, or null when it is anything else. */
const optionsOf = (query: string | undefined): Record<string, string> | null => {
  const params = new URLSearchParams(query ?? '')
  const keys = [...params.keys()]
  if (new Set(keys).size !== keys.length || keys.some((key) => !/^[a-z_]{1,32}$/.test(key)))
    return null
  return Object.fromEntries(params)
}

const only = (options: Record<string, string>, ...names: string[]): boolean =>
  Object.keys(options).every((key) => names.includes(key))

// Where Python splits a line into words, which is not quite where `\s` of JavaScript does.
const SPACE =
  // eslint-disable-next-line no-control-regex
  /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/
const LEADING_SPACE = new RegExp(`^${SPACE.source}`)
const BLANK = new RegExp(`^${SPACE.source}$`)

/**
 * Python's `str.strip()`, by which KohakuTerrarium takes blanks off names and paths. `trim` of
 * JavaScript leaves some of them (U+0085, U+001C to U+001F) and takes off one more (U+FEFF).
 */
export function ktStrip(text: string): string {
  let from = 0
  let to = text.length
  while (from < to && BLANK.test(text[from]!)) from += 1
  while (to > from && BLANK.test(text[to - 1]!)) to -= 1
  return text.slice(from, to)
}

/** Without what is at the ends of a text and not one of `ends`. */
const without = (text: string, ends: string): string => {
  let from = 0
  let to = text.length
  while (from < to && ends.includes(text[from]!)) from += 1
  while (to > from && ends.includes(text[to - 1]!)) to -= 1
  return text.slice(from, to)
}

/**
 * The name under which a file of this name lands in the working folder: what KohakuTerrarium makes
 * of it (`_new_path` and `resolve_from` in `studio/node/files/conversation.py`), as Windows then
 * keeps it. It is compared with the one of KohakuTerrarium itself in `ktSavedName.test.ts`.
 */
export function ktSavedName(name: string): string {
  // `Path(name.replace('\\', '/')).name`, which on Windows also drops a drive.
  const parts = name
    .replace(/\\/g, '/')
    .replace(/^[^/]:/, '')
    .split('/')
    .filter((part) => part !== '' && part !== '.')
  // eslint-disable-next-line no-control-regex
  const plain = without((parts.at(-1) ?? '').replace(/[<>:"|?*\x00-\x1f]/g, '_'), ' .')
  // The stem and the suffix as `pathlib` tells them apart, each cut to its length in characters.
  const whole = [...(plain || 'attachment')]
  const dot = whole.lastIndexOf('.')
  const split = dot > 0 && dot < whole.length - 1 ? dot : whole.length
  const tail = [...whole.slice(0, split).slice(0, 100), ...whole.slice(split).slice(0, 20)].join('')
  // The whole of `./<name>` is stripped, and Windows keeps no dot or space at the end.
  let end = ktStrip(`./${tail}`).slice(2)
  while (end.endsWith('.') || end.endsWith(' ')) end = end.slice(0, -1)
  return end
}

/** Without blanks and characters of no width at the ends, as somebody reading the name sees it. */
const asRead = (name: string): string => {
  let seen = name
  for (;;) {
    let next = ktStrip(
      seen.replace(/^[\u200b-\u200d\u2060\ufeff]+|[\u200b-\u200d\u2060\ufeff]+$/g, '')
    )
    while (next.endsWith('.')) next = next.slice(0, -1)
    if (next === seen) return seen
    seen = next
  }
}
/** Files that agents read as their instructions. */
const INSTRUCTION_FILE = /^(agents|claude|gemini)\.md$/i

/** The names that Windows takes for a device, also with an ending. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\..*)?$/i

/**
 * Refuses a name for a new file in the working folder of an agent, which holds more than what a
 * canvas is saved as: a name that begins with a dot could write `.mcp.json` or `.kt`, which change
 * what the agent does. The name is the title of a canvas, so a model may have chosen it.
 */
export function ktPanelSaveName(name: string, language: unknown): void {
  const saved = ktSavedName(name)
  const read = asRead(name)
  if (INSTRUCTION_FILE.test(saved) || INSTRUCTION_FILE.test(read))
    refuse(
      typeof language === 'string' && /^zh/i.test(language)
        ? '这个名字会被智能体当成指令来读，请先改画布标题再存。'
        : 'Agents read a file of this name as their instructions. Change the title of the canvas and save again.',
      404
    )
  const plain =
    !read.startsWith('.') &&
    !/[. ]$/.test(name) &&
    !DEVICE_NAME.test(read) &&
    !DEVICE_NAME.test(saved) &&
    // eslint-disable-next-line no-control-regex
    !/[/\\:\u0000-\u001f\u007f]/.test(name)
  if (!plain)
    refuse(
      typeof language === 'string' && /^zh/i.test(language)
        ? '不能用这个文件名存：只能是一个不带路径的文件名，不能以点开头、不能以点或空格结尾，也不能是 Windows 保留名。请改画布标题后再存。'
        : 'This file name cannot be used: one name without a path, not beginning with a dot, not ending with a dot or a space, and not a reserved name of Windows. Change the title of the canvas and save again.',
      404
    )
}

/** A name of one file, which cannot lead anywhere else. */
const isFileName = (name: string): boolean =>
  name.length <= 200 &&
  name !== '' &&
  !/^\.+$/.test(name) &&
  !/[. ]$/.test(name) &&
  // eslint-disable-next-line no-control-regex
  !/[/\\:\u0000-\u001f\u007f]/.test(name)

const fileRequest = (
  op: FileRequest['op'],
  options: Record<string, string>
): KtPanelRoute | null => {
  const names = {
    tree: ['root', 'depth', 'node'],
    find: ['root', 'query', 'node'],
    read: ['path', 'session', 'creature', 'node'],
    raw: ['path', 'session', 'creature', 'node']
  }[op]
  const { node, ...params } = options
  // Only this computer.
  if (!only(options, ...names) || (node !== undefined && node !== '_host')) return null
  const place = op === 'tree' || op === 'find' ? params.root : params.path
  if (!place || (params.session === undefined) !== (params.creature === undefined)) return null
  if (params.depth !== undefined && !/^[1-5]$/.test(params.depth)) return null
  return { kind: 'files', op, params }
}

/** What the page asks of a KT in its first run, so that it does not begin one here. */
const answered = (value: unknown): KtPanelRoute => ({ kind: 'answer', value })

const readRoute = (
  segments: string[],
  path: string,
  options: Record<string, string>,
  query: string
): KtPanelRoute | null => {
  const [, area, first = '', second, third = '', fourth, fifth, sixth] = segments
  const count = segments.length
  const whole = `${path}${query}`

  switch (path) {
    case '/api/auth/capabilities':
      return { kind: 'capabilities' }
    case '/api/auth/access':
      return answered({ limited: false, folders: [] })
    case '/api/configs/models':
      return { kind: 'models' }
    // Read as MagicPot's first model; the gateway refuses to change it, and says where to.
    case '/api/settings/default-model':
      return { kind: 'default-model' }
    case '/api/auth/host':
      return { kind: 'host', path }
    // The gateway puts MagicPot's own agent first, and asks KohakuTerrarium for the rest.
    case '/api/configs/creatures':
      return { kind: 'creatures' }
    case '/api/configs/creatures/before-start':
      return answered({})
    case '/api/configs/terrariums':
      return { kind: 'terrariums', path }
    case '/api/configs/server-info':
    case '/api/catalog/server-info':
      return { kind: 'folders' }
    case '/api/configs/server-info/diagnostics':
    case '/api/catalog/server-info/diagnostics':
      return { kind: 'diagnostics', path }
    case '/api/settings/ui-prefs':
      return { kind: 'prefs', path }
    case '/api/sidebar':
      return { kind: 'sidebar', path: whole }
    case '/api/given':
      return answered({ given: [] })
    case '/api/symbionts':
      return answered({ symbionts: [], invitations: [] })
    case '/api/setup':
      return { kind: 'setup' }
    case '/api/sessions/open':
      return { kind: 'list', path: whole }
    case '/api/sessions/active':
      return { kind: 'active-list', path }
    case '/api/sessions/rooms':
      return { kind: 'rooms', path }
    case '/api/sessions':
      return { kind: 'saved-list', path: whole }
    case '/api/projects':
      return { kind: 'projects', path: whole }
    case '/api/runtime/graph':
      return { kind: 'graph-snapshot', path }
  }
  if (area === 'files' && count === 3)
    return first === 'tree' || first === 'find' || first === 'read' || first === 'raw'
      ? fileRequest(first, options)
      : null
  if (path === '/api/pearls') return { kind: 'pearl-list', path: whole }
  if (area === 'pearls') {
    // /api/pearls/{conversation}/{creature}/{pearl}[/versions/{version}[/content]]
    if (count === 5 || (count === 7 && fourth === 'versions'))
      return { kind: 'saved-read', path: whole, savedName: first }
    return count === 8 && fourth === 'versions' && sixth === 'content'
      ? { kind: 'saved-bytes', path, savedName: first }
      : null
  }
  if (area !== 'sessions') return null
  if (path === '/api/sessions/marks') return { kind: 'marks', path }
  if (path === '/api/sessions/choices') return answered({ oldest: null, creatures: [] })
  if (count === 4 && second === 'deletion')
    return { kind: 'saved-read', path: whole, savedName: first }
  if (
    (count === 4 && second === 'search') ||
    (count === 5 && second === 'memory' && third === 'search') ||
    (count === 5 && second === 'search' && third === 'status')
  )
    return { kind: 'saved-read', path: whole, savedName: first }
  const read = (sessionId: string): KtPanelRoute => ({ kind: 'read', path: whole, sessionId })
  if (first === 'active') return count === 4 && second !== undefined ? read(second) : null
  if (second === 'artifacts' && count >= 5) return { kind: 'media', path, sessionId: first }
  if (second === 'subagents')
    return count === 4 || (count === 5 && third === 'conversation') ? read(first) : null
  if ((second === 'drives' || second === 'pearls') && count === 4) return read(first)
  // What the page reads of a saved conversation as its viewer asks for it: read-only, and this one
  // conversation only. The tree, the diff, the export and a new search are not among them.
  const savedRead = (): KtPanelRoute => ({ kind: 'saved-read', path: whole, savedName: first })
  if (second === 'summary' && count === 4)
    return only(options, 'agent', 'only') && (options.only ?? 'subagents') === 'subagents'
      ? savedRead()
      : null
  if (
    second !== undefined &&
    ((count === 4 && ['exchanges', 'turns', 'events', 'timeline', 'history'].includes(second)) ||
      (second === 'history' && (count === 5 || (count === 6 && fourth === 'detail'))))
  )
    return savedRead()
  if (second !== 'creatures') return null
  if (fourth === 'command-inventory' && count === 6)
    return { kind: 'inventory', path, sessionId: first, creatureId: third }
  const target = { sessionId: first, creatureId: third }
  if (count === 6 && query === '') {
    if (fourth === 'memory') return { kind: 'memory', path, ...target }
    if (fourth === 'working-dir') return { kind: 'read', path, ...target }
    if (fourth === 'env') return { kind: 'variables', path, ...target }
  }
  if (fourth === 'pearls' && count === 10 && sixth === 'versions' && segments[9] === 'content')
    return { kind: 'bytes', path: whole, ...target }
  const known =
    fourth === 'history'
      ? count === 6 || (count === 7 && fifth === 'detail')
      : fourth === 'subagents'
        ? fifth === 'conversation' && count === 7
        : fourth === 'jobs'
          ? count === 6 || (count === 8 && sixth === 'output')
          : fourth === 'pearls'
            ? count === 6 ||
              (count === 7 && fifth === 'saved-as') ||
              (count === 9 && sixth === 'versions')
            : count === 6 &&
              [
                'triggers',
                'input',
                'asking',
                'modules',
                'plugins',
                'changes',
                'undone',
                'native-tool-options'
              ].includes(fourth ?? '')
  return known ? { kind: 'read', path: whole, ...target } : null
}

/** The routes that add agents to a session, or wire them. */
function teamRoute(
  method: string,
  segments: string[],
  options: Record<string, string>
): KtPanelRoute | null {
  const [, area, first, second, third, fourth, fifth, sixth] = segments
  if (area !== 'sessions') return null
  const count = segments.length
  // The page may ask to be answered at once and to read on later.
  const { wait, ...rest } = options
  if (wait !== undefined && wait !== 'false') return null
  const bare = Object.keys(rest).length === 0
  const path = pathOf(segments)
  // /topology/{session}/merge/{other}: two sessions made one, or one agent of `other` wired to a
  // channel of `session`. What it asks is looked at by the gateway.
  if (first === 'topology' && method === 'POST' && count === 6 && third === 'merge') {
    const { channel, creature, direction, ...unknown } = rest
    if (Object.keys(unknown).length > 0) return null
    return {
      kind: 'merge',
      path,
      sessionId: second!,
      other: fourth!,
      ...(channel === undefined ? {} : { channel }),
      ...(creature === undefined ? {} : { creature }),
      ...(direction === undefined ? {} : { direction })
    }
  }
  if (first === 'active') {
    if (second === 'terrariums' || second === 'terrarium') {
      if (method === 'POST' && count === 4 && bare)
        return { kind: 'create-team', path, sessionId: '' }
      return method === 'DELETE' && count === 5 && bare
        ? { kind: 'close-session', path, sessionId: third! }
        : null
    }
    if (second === 'agents')
      return method === 'DELETE' && count === 5 && bare
        ? { kind: 'close-agent', creature: third! }
        : null
    if (second === undefined) return null
    if (method === 'POST' && count === 5 && bare && third === 'creatures')
      return { kind: 'add-agent', path, sessionId: second }
    if (method === 'POST' && count === 5 && bare && third === 'recipes')
      return { kind: 'apply-recipe', path, sessionId: second }
    const member = { kind: 'member', sessionId: second, creature: fourth! } as const
    if (third !== 'creatures') return null
    if (method === 'DELETE' && count === 6) {
      const { subtree, ...more } = rest
      if (Object.keys(more).length > 0) return null
      const query = subtree === 'true' ? '?subtree=true' : ''
      return { ...member, method, action: 'remove', query }
    }
    return method === 'POST' && count === 7 && bare && fifth === 'look'
      ? { ...member, method, action: 'look', query: '' }
      : null
  }
  if (!bare) return null
  if (first === 'topology') {
    const sessionId = second!
    if (method === 'GET')
      return third === 'channels' && (count === 5 || count === 6)
        ? { kind: 'read', path, sessionId }
        : null
    if (method === 'POST' && count === 5 && (third === 'connect' || third === 'disconnect'))
      return { kind: third, sessionId }
    if (count === 7 && third === 'creatures' && fifth === 'wire')
      return method === 'POST' || method === 'DELETE'
        ? { kind: 'wire', method, sessionId, creature: fourth! }
        : null
    if (third !== 'channels') return null
    const channel = { kind: 'channel', path, sessionId } as const
    if (method === 'POST' && count === 5) return { ...channel, method, action: 'add' }
    if (count === 6 && (method === 'PATCH' || method === 'DELETE'))
      return { ...channel, method, action: method === 'PATCH' ? 'change' : 'remove' }
    return method === 'POST' && count === 7 && (fifth === 'rename' || fifth === 'send')
      ? { ...channel, method, action: fifth }
      : null
  }
  if (first === 'wiring') {
    // /wiring/{session}/creatures/{creature}/outputs[/{edge}]
    if (third !== 'creatures' || fifth !== 'outputs') return null
    const outputs = { kind: 'outputs', sessionId: second!, creature: fourth! } as const
    if (count === 7 && (method === 'GET' || method === 'POST'))
      return { ...outputs, method, edge: undefined }
    return count === 8 && method === 'DELETE' ? { ...outputs, method, edge: sixth } : null
  }
  if (first === 'rooms' && second !== undefined && third !== undefined) {
    const room = { kind: 'room', path, sessionId: second } as const
    if (method === 'GET')
      return count === 6 && (fourth === 'find' || fourth === 'decisions')
        ? { kind: 'read', path, sessionId: second }
        : null
    if (
      method === 'POST' &&
      count === 6 &&
      (fourth === 'read' || fourth === 'read-now' || fourth === 'stop')
    )
      return { ...room, method, action: fourth }
    return count === 7 && fourth === 'decisions' && (method === 'PUT' || method === 'DELETE')
      ? { ...room, method, action: 'decision' }
      : null
  }
  if (
    method === 'POST' &&
    count === 7 &&
    second === 'creatures' &&
    (fourth === 'start' || fourth === 'stop' || fourth === undefined)
  )
    return null
  return null
}

/**
 * Gems, and the looks they can be given. Nothing that joins a Gem to a chat program outside
 * passes, which would let others talk to it, and no look is made or changed.
 */
function gemRoute(
  method: string,
  segments: string[],
  options: Record<string, string>
): KtPanelRoute | null {
  const [, area, id, what, item, sub, ...more] = segments
  if (more.length > 0) return null
  const query = new URLSearchParams(options).toString()
  const path = `${pathOf(segments)}${query === '' ? '' : `?${query}`}`
  if (area === 'looks') {
    if (method !== 'GET') return null
    if (id === undefined) return { kind: 'looks', path }
    return what?.endsWith('.webp') && item === undefined ? { kind: 'looks', path } : null
  }
  if (method !== 'GET' && method !== 'POST' && method !== 'PATCH' && method !== 'DELETE')
    return null
  if (id === undefined) {
    if (method === 'GET') return { kind: 'gems', path }
    return method === 'POST' ? { kind: 'gem-create', path } : null
  }
  if (id === 'options') {
    if (method !== 'GET' || (what !== undefined && what !== 'month') || item !== undefined)
      return null
    // The model is MagicPot's to choose.
    const { gem } = options
    const kept = gem ? `?${new URLSearchParams({ gem })}` : ''
    return { kind: 'gem-options', path: `${pathOf(segments)}${kept}`, gem }
  }
  const to = { kind: 'gem', method, path, gem: id } as const
  if (what === undefined) {
    if (method === 'POST') return null
    return { ...to, what: method === 'PATCH' ? 'change' : 'whole' }
  }
  if (what === 'chat') {
    if (method !== 'GET') return null
    if (item === undefined) return { ...to, what: 'chat' }
    if (item !== 'symbols') return null
    if (sub === undefined) return { ...to, what: 'other' }
    return sub === 'picture' ? { ...to, what: 'bytes' } : null
  }
  const known =
    (method === 'GET' && ['diary', 'used', 'work', 'results'].includes(what) && !item) ||
    (method === 'POST' && ['open', 'wake', 'rest', 'work'].includes(what) && !item) ||
    (method === 'POST' && what === 'questions' && item !== undefined && !sub) ||
    (method === 'POST' && what === 'results' && item !== undefined && sub === 'opened') ||
    (what === 'work' && item !== undefined && !sub && (method === 'PATCH' || method === 'DELETE'))
  return known ? { ...to, what: 'other' } : null
}

// What KohakuTerrarium brings itself keeps its place: among them its own questions to the user,
// and what would let an agent use the browser or the computer.
export const BUILT_IN: ReadonlySet<string> = new Set([
  'browser',
  'budget',
  'compact.auto',
  'computer',
  'goal',
  'permgate',
  'gems',
  'persistent',
  'repeat_guard',
  'sandbox',
  'ui.apps',
  'ui.declarative',
  'ui.view',
  'magicpot_gate'
])

/**
 * What installs extensions, switches what they bring, and readies the programs. Nothing of
 * another computer passes, and nothing that changes the files of a package.
 */
function extensionRoute(
  method: string,
  segments: string[],
  options: Record<string, string>
): KtPanelRoute | null {
  const [, area, first, second, third, fourth, fifth, sixth, seventh] = segments
  const count = segments.length
  const path = pathOf(segments)
  const query = new URLSearchParams(options).toString()
  const whole = query === '' ? path : `${path}?${query}`
  const ask = { kind: 'ask', method: 'GET', path: whole } as const
  const none = only(options)
  /** Only this computer. */
  const here = only(options, 'on_node') && (options.on_node ?? '_host') === '_host'
  if (area === 'registry') {
    if (method === 'GET') {
      const listed =
        count === 2 ||
        (count === 3 && (first === 'newer' || first === 'extensions')) ||
        (count === 4 && second === 'parts') ||
        (count === 5 && first === 'extensions')
      return listed && none ? ask : null
    }
    if (method !== 'POST') return null
    if (count === 3 && first === 'install')
      return none ? { kind: 'install', path, from: 'address' } : null
    if (count === 3 && first === 'uninstall') return none ? { kind: 'uninstall', path } : null
    if (count === 3 && first === 'update-all') return none ? { kind: 'update', path } : null
    return count === 4 && second === 'update' && here ? { kind: 'update', path } : null
  }
  if (area === 'catalog' && first === 'marketplace') {
    if (method === 'GET') {
      if (count === 4 && second === 'search')
        return only(options, 'q', 'tag', 'author') ? ask : null
      const listed =
        (count === 4 && (second === 'packages' || second === 'sources')) ||
        (count === 5 && second === 'packages')
      return listed && none ? ask : null
    }
    if (method !== 'POST' || count !== 4) return null
    if (second === 'refresh') return none ? { kind: 'ask', method, path } : null
    if (second === 'install') return none ? { kind: 'install', path, from: 'market' } : null
    const { filename, ...rest } = options
    // The page sends the bytes of the file that the user picked, and its name.
    if (second !== 'install-file' || filename === undefined) return null
    if (!isFileName(filename) || !/\.zip$/i.test(filename)) return null
    if (Object.keys(rest).some((key) => key !== 'on_node')) return null
    if ((rest.on_node ?? '_host') !== '_host') return null
    return { kind: 'install-file', path: `${path}?${new URLSearchParams({ filename })}` }
  }
  if (area === 'programs') {
    const lang = only(options, 'lang', 'wait') && (options.wait ?? 'false') === 'false'
    if (!lang) return null
    const text = options.lang ? `?${new URLSearchParams({ lang: options.lang })}` : ''
    if (method === 'GET' && count === 2) return { kind: 'ask', method, path: `${path}${text}` }
    const program = KT_PANEL_PROGRAMS.find((name) => name === first)
    return method === 'POST' && count === 4 && second === 'prepare' && program !== undefined
      ? { kind: 'prepare', program, path: `${path}${text}` }
      : null
  }
  // The rows that the library and the settings show for the screens of extension packages, and
  // their switch. Nothing of a package's code is served: no file of it, no token, no route of its
  // own, none of the sockets.
  if (area === 'extensions' && first === 'ui' && none) {
    if (count === 3) return method === 'GET' ? { kind: 'extensions', path } : null
    return count === 4 && method === 'PUT'
      ? { kind: 'extension-switch', path, name: second! }
      : null
  }
  // The budget page reads through the address that serves every owner of a screen: which owner and
  // whose agent stand in the body. Its calls and its socket stay closed.
  if (area === 'extensions' && first === 'owner' && second === 'state' && count === 4)
    return method === 'POST' && query === '' ? { kind: 'budget', path } : null
  // The installed packages, for the pages of the library. Installing them is allowed already.
  if (area === 'studio' && first === 'packages' && count === 3 && method === 'GET')
    return only(options, 'with_missing', 'on_node') && (options.on_node ?? '_host') === '_host'
      ? ask
      : null
  if (area === 'settings') {
    // Read only, each looked at: no key in it, nothing of another project, and no program is
    // started or fetched to answer.
    if (method === 'GET' && count === 3) {
      if (SHOWN_READS.includes(first) && none) return ask
      if (first === 'prices' && only(options, 'model')) return ask
      // MagicPot's models are not KohakuTerrarium's providers: it has none of its own here.
      if (first === 'backends' && none) return answered({ backends: [], stored_in: '' })
    }
    const way = options.way
    return method === 'POST' &&
      count === 3 &&
      first === 'codex-login-stream' &&
      only(options, 'way') &&
      (way === 'browser' || way === 'code')
      ? { kind: 'codex-login', path: whole }
      : null
  }
  // /sessions/{session}/creatures/{creature}/plugins/{name}/toggle, and the same of modules
  if (area !== 'sessions' || second !== 'creatures' || !none) return null
  const target = { sessionId: first!, creatureId: third! }
  if (method === 'POST' && count === 8 && fourth === 'plugins' && sixth === 'toggle')
    return BUILT_IN.has(fifth!)
      ? null
      : { kind: 'switch', method, path, ...target, type: 'plugin', name: fifth! }
  if (count !== 9 || fourth !== 'modules' || (fifth !== 'plugin' && fifth !== 'tool')) return null
  if (BUILT_IN.has(sixth!)) return null
  const to = { kind: 'switch', path, ...target, type: fifth, name: sixth! } as const
  if (seventh === 'toggle') return method === 'POST' ? { ...to, method } : null
  return seventh === 'options' && (method === 'GET' || method === 'PUT') ? { ...to, method } : null
}

/** Whether `name` is taken for the server that MagicPot brings, however it is written. */
const isOwnServer = (name: string): boolean =>
  name.split(SPACE).join('').toLowerCase() === 'magicpot'

/** The MCP servers that the user adds. The one of MagicPot does not exist for the page. */
function mcpRoute(
  method: string,
  segments: string[],
  options: Record<string, string>
): KtPanelRoute | null {
  // Only of this computer: the computer that the page names is left out.
  if (!only(options, 'node') || (options.node ?? '_host') !== '_host') return null
  const [, , , name, action, ...more] = segments
  if (more.length > 0) return null
  if (name === undefined) {
    if (method === 'GET') return { kind: 'mcp-list' }
    return method === 'POST' ? { kind: 'mcp-add' } : null
  }
  if (name === 'read' && action === undefined && method === 'POST') return { kind: 'mcp-read' }
  if (isOwnServer(name)) return null
  if (action === 'usage') return method === 'GET' ? { kind: 'mcp-usage', name } : null
  if (action === 'test') return method === 'POST' ? { kind: 'mcp-test', name } : null
  return action === undefined && (method === 'PATCH' || method === 'DELETE')
    ? { kind: 'mcp-change', method, name }
    : null
}

/** The parts of KohakuTerrarium's settings that say which models there are. */
const MODEL_SETTINGS = [
  'default-model',
  'compact-model',
  'compact-idle',
  'profiles',
  'backends',
  'keys'
]
/** What the page may read, and not change. */
const SHOWN_SETTINGS = ['module-defaults', 'media', 'browser', 'codex-reset-consume']
const APP_UPDATE = ['state', 'settings', 'runtime', 'check', 'update', 'rollback', 'feeds']

const SHOWN_READS = [
  'codex-status',
  'codex-usage',
  'grok-usage',
  'module-defaults',
  'compact-model',
  'media',
  'browser'
]

/** What the panel says more of than that it is not available. */
const refusedRoute = (method: string, segments: string[]): KtPanelRoute | null => {
  const [, area, first = '', second, , fourth] = segments
  const reads = method === 'GET'
  const not = (message: string): KtPanelRoute => ({ kind: 'refused', status: 404, message })
  const shown = (message: string): KtPanelRoute => ({ kind: 'refused', status: 403, message })
  // A check that was not made must not look like one that found nothing.
  if (area === 'audit') return not(KT_PANEL_NO_AUDIT)
  if (area === 'studio' && first === 'workspace' && !reads) return not(KT_PANEL_NO_STUDIO)
  if (area === 'app' && APP_UPDATE.includes(first)) return not(KT_PANEL_NO_APP_UPDATE)
  if (area === 'settings') {
    // Each place for computer use is asked how it is, and some run a program to answer.
    if (first === 'computer') return not(KT_PANEL_NO_COMPUTER)
    if (reads) return null
    if (MODEL_SETTINGS.includes(first)) return shown(KT_PANEL_MODELS_ELSEWHERE)
    return SHOWN_SETTINGS.includes(first) ? shown(KT_PANEL_ONLY_SHOWN) : null
  }
  const ofAgent = area === 'sessions' && second === 'creatures' && !reads
  return ofAgent && (fourth === 'memory' || fourth === 'working-dir')
    ? shown(KT_PANEL_ONLY_SHOWN)
    : null
}

/** The page names the tab of a channel `ch:<name>`, where it names an agent. */
const namesChannel = (segments: readonly string[]): boolean =>
  segments.some((segment, at) => segments[at - 1] === 'creatures' && segment.startsWith('ch:'))

/**
 * A channel is read by that name where the history of an agent is, with the same questions.
 * Nothing else is asked of a channel by it.
 */
const channelTabRoute = (
  method: string,
  segments: string[],
  options: Record<string, string>
): KtPanelRoute | null => {
  const [, area, sessionId = '', second, tab = '', fourth, fifth] = segments
  const history = segments.length === 6 || (segments.length === 7 && fifth === 'detail')
  if (method !== 'GET' || area !== 'sessions' || second !== 'creatures') return null
  const channel = tab.slice('ch:'.length)
  if (!tab.startsWith('ch:') || fourth !== 'history' || !history) return null
  if (channel === '' || channel.length > 200 || channel.includes('..')) return null
  const query = new URLSearchParams(options).toString()
  const path = pathOf(segments)
  return {
    kind: 'channel-history',
    path: query === '' ? path : `${path}?${query}`,
    sessionId,
    channel
  }
}

export function ktPanelRoute(method: string, url: string): KtPanelRoute | null {
  const [rawPath = '', query, ...more] = url.split('?')
  const segments = more.length === 0 && !url.includes('#') ? segmentsOf(rawPath) : null
  if (segments === null || segments[0] !== 'api') return null
  const path = pathOf(segments)
  const [, area, first = '', second, third = '', fourth, fifth, sixth] = segments
  const count = segments.length
  // Searching by meaning would fetch a model from the internet, so it is always by words. Given
  // twice KohakuTerrarium takes the last, so every `mode` of the page goes. `type` may repeat.
  if (
    method === 'GET' &&
    area === 'sessions' &&
    ((count === 4 && second === 'search') ||
      (count === 5 && second === 'memory' && third === 'search'))
  ) {
    const asked = new URLSearchParams(query ?? '')
    // Said, rather than answered with a search by words that looks like one by meaning.
    if (!asked.getAll('mode').every((mode) => ['', 'auto', 'fts'].includes(mode)))
      return {
        kind: 'refused',
        status: 400,
        message:
          'Searching by meaning needs an index to be built first, which fetches a model. Only words can be searched here.'
      }
    asked.delete('mode')
    asked.set('mode', 'fts')
    return { kind: 'saved-read', path: `${path}?${asked}`, savedName: first }
  }
  const options = optionsOf(query)
  if (options === null) return null

  if (namesChannel(segments)) return channelTabRoute(method, segments, options)
  const refused = refusedRoute(method, segments)
  if (refused !== null) return refused
  if (area === 'settings' && first === 'mcp') return mcpRoute(method, segments, options)
  if (area === 'gems' || area === 'looks') return gemRoute(method, segments, options)
  const team = teamRoute(method, segments, options)
  if (team !== null) return team
  const extension = extensionRoute(method, segments, options)
  if (extension !== null) return extension
  if (method === 'GET') {
    const text = new URLSearchParams(options).toString()
    return readRoute(segments, path, options, text === '' ? '' : `?${text}`)
  }

  if (path === '/api/files/upload') {
    const { path: name, session, creature, folder, replace, ...rest } = options
    if (method !== 'POST' || Object.keys(rest).length > 0 || !name) return null
    // The file panel names the whole place. The gateway looks whether it is in the project.
    if (session === undefined && creature === undefined && folder === undefined)
      return replace === undefined || replace === 'true' || replace === 'false'
        ? { kind: 'file-upload', target: name, replace: replace === 'true' }
        : null
    if (replace !== undefined || !session || !creature) return null
    // How the page saves a canvas as a file: the gateway says what is wrong with the name.
    if (folder === '.')
      return { kind: 'upload', name, folder, sessionId: session, creatureId: creature }
    // How the page puts aside a file that is too large for a message.
    return folder === 'attachments' && isFileName(name)
      ? { kind: 'upload', name, folder, sessionId: session, creatureId: creature }
      : null
  }
  if (area === 'files')
    return method === 'POST' &&
      count === 3 &&
      query === undefined &&
      (first === 'write' || first === 'mkdir' || first === 'rename' || first === 'delete')
      ? { kind: 'file-write', op: first }
      : null
  if (path === '/api/settings/ui-prefs')
    return method === 'POST' && query === undefined ? { kind: 'save-prefs', path } : null
  if (path === '/api/setup/detect') return method === 'POST' ? { kind: 'setup' } : null
  if (path === '/api/setup/answered' || path === '/api/setup/dismiss')
    return method === 'POST' && query === undefined ? answered({}) : null
  if (area === 'pearls') {
    if (query !== undefined) return null
    const saved = { path, savedName: first, creature: second ?? '' }
    if (method === 'DELETE')
      return count === 5
        ? { kind: 'delete-pearl', path, sessionId: first, creature: saved.creature, pearlId: third }
        : null
    if (method !== 'POST') return null
    if (count === 6 && (fourth === 'versions' || fourth === 'state' || fourth === 'messages')) {
      const what = fourth === 'versions' ? 'version' : fourth === 'state' ? 'state' : 'message'
      return { kind: 'saved-pearl-write', ...saved, what }
    }
    return count === 8 && fourth === 'versions' && sixth === 'restore'
      ? { kind: 'saved-pearl-write', ...saved, what: 'restore' }
      : null
  }
  if (area !== 'sessions') return null

  // The page may ask to be answered at once and to read on later. The gateway answers when done,
  // which the page takes as well, so the option is left out.
  const detached = only(options, 'wait') && (options.wait ?? 'false') === 'false'
  if (method === 'DELETE') {
    if (first === 'active')
      return detached && second !== undefined && count === 4
        ? { kind: 'close-session', path, sessionId: second }
        : null
    if (count === 7 && second === 'creatures' && fourth === 'triggers' && query === undefined)
      return { kind: 'trigger-delete', path, sessionId: first, creatureId: third }
    if (count === 7 && second === 'creatures' && fourth === 'pearls' && query === undefined)
      return { kind: 'delete-pearl', path, sessionId: first, creature: third, pearlId: fifth ?? '' }
    const { artifacts, team, wait, ...rest } = options
    const flag = (value: string | undefined): boolean =>
      value === undefined || value === 'true' || value === 'false'
    if (count !== 3 || Object.keys(rest).length > 0 || !flag(artifacts) || !flag(team)) return null
    if (wait !== undefined && wait !== 'false') return null
    const kept = known({ artifacts, team })
    const text = new URLSearchParams(kept as Record<string, string>).toString()
    return {
      kind: 'delete-saved',
      path: text === '' ? path : `${path}?${text}`,
      savedName: first,
      team: team === 'true'
    }
  }
  if (method === 'PUT') {
    if (query !== undefined) return null
    if (count === 7 && second === 'creatures' && fourth === 'triggers') {
      const target = { sessionId: first, creatureId: third }
      return { kind: 'trigger-write', method, path, ...target }
    }
    if (path === '/api/sessions/marks') return { kind: 'set-marks', path }
    if (count === 4 && second === 'title')
      return { kind: 'saved-write', path, savedName: first, field: 'title' }
    return count === 5 && second === 'summary' && third === 'text'
      ? { kind: 'saved-write', path, savedName: first, field: 'text' }
      : null
  }
  if (method !== 'POST') return null
  if (path === '/api/sessions/deletion' || path === '/api/sessions/delete')
    return detached ? { kind: 'delete-several', path } : null
  if (first === 'active' && query === undefined) {
    // /active/agents/{creature}/rename, /active/terrariums/{session}/rename
    if (count === 6 && fourth === 'rename' && second === 'agents')
      return { kind: 'rename', path, sessionId: undefined, creature: third }
    if (count === 6 && fourth === 'rename' && second === 'terrariums')
      return { kind: 'rename', path, sessionId: third, creature: undefined }
    // /active/{session}/creatures/{creature}/rename
    if (count === 7 && third === 'creatures' && fifth === 'rename')
      return { kind: 'rename', path, sessionId: second, creature: fourth }
  }
  if (count === 5 && second === 'search' && third === 'prepare') {
    const { wait, ...rest } = options
    if (Object.keys(rest).length > 0 || (wait !== undefined && !/^\d{1,3}$/.test(wait))) return null
    const text = wait === undefined ? '' : `?wait=${wait}`
    return { kind: 'saved-post', path: `${path}${text}`, savedName: first }
  }
  if (path === '/api/sessions/active/creature' || path === '/api/sessions/active/agents')
    return detached ? { kind: 'create', path } : null
  if (second === 'resume' && count === 4)
    return detached ? { kind: 'resume', path, savedName: first } : null
  if (second === 'resume' && third === 'preflight' && count === 5)
    return query === undefined ? { kind: 'preflight', path, savedName: first } : null
  // The go-on of all that one restart cut off, as the row of it asks; by the id of that restart.
  if (second === 'go-on' && count === 4)
    return detached ? { kind: 'go-on-session', path, sessionId: first } : null
  const target: Target = { path, sessionId: first, creatureId: third }
  if (second === 'creatures' && count === 6 && fourth === 'command')
    return detached ? { kind: 'command', ...target } : null
  if (query !== undefined) return null
  if (first === 'active') return null
  if (second === 'drives' && fourth === 'transition' && count === 6)
    return { kind: 'drive-transition', path, sessionId: first }
  if (second !== 'creatures') return null
  if (count === 6 && (fourth === 'start' || fourth === 'stop'))
    return {
      kind: 'member',
      method,
      sessionId: first,
      creature: third,
      action: fourth,
      query: ''
    }
  if (count === 6 && fourth === 'triggers') return { kind: 'trigger-write', method, ...target }
  if (count === 8 && fourth === 'tasks' && sixth === 'stop') return { kind: 'job', ...target }
  if (count === 7 && fourth === 'promote') return { kind: 'job', ...target }
  if (fourth === 'pearls') {
    if (count === 6) return { kind: 'pearl-write', what: 'make', ...target }
    if (count === 8 && sixth === 'versions')
      return { kind: 'pearl-write', what: 'version', ...target }
    if (count !== 10 || sixth !== 'versions') return null
    const what = segments[9]
    return what === 'restore' || what === 'errors' ? { kind: 'pearl-write', what, ...target } : null
  }
  if (count === 6) {
    if (fourth === 'model') return { kind: 'switch-model', ...target }
    if (
      fourth === 'interrupt' ||
      fourth === 'regenerate' ||
      fourth === 'input' ||
      fourth === 'go-on'
    )
      return { kind: fourth, ...target }
  }
  if (count === 8 && fourth === 'messages' && /^\d{1,9}$/.test(fifth ?? '') && sixth === 'edit')
    return { kind: 'edit', ...target }
  return null
}

export function ktPanelSocketRoute(url: string): KtPanelSocketRoute | null {
  const segments = /[?#]/.test(url) ? null : segmentsOf(url)
  if (segments === null) return null
  const path = pathOf(segments)
  if (path === '/ws/runtime/graph') return { kind: 'graph', path }
  if (path === '/ws/changes') return { kind: 'changes', path }
  // The guide of KohakuTerrarium points at things for managers that see all projects. What it
  // says names no conversation, so none of it is passed on.
  if (path === '/ws/page') return { kind: 'silent', path }
  const [ws, sessions, sessionId, creatures, creatureId, last] = segments
  return segments.length === 6 &&
    // No socket of a channel: the page hears of channels over the socket of an agent.
    !namesChannel(segments) &&
    ws === 'ws' &&
    sessions === 'sessions' &&
    creatures === 'creatures' &&
    (last === 'chat' || last === 'pty')
    ? {
        kind: last === 'chat' ? 'chat' : 'terminal',
        path,
        sessionId: sessionId!,
        creatureId: creatureId!
      }
    : null
}

/** What goes into a terminal: what is typed, and the size of the window. */
export function ktPanelTerminalInput(frame: unknown): Record<string, unknown> | null {
  if (!isRecord(frame)) return null
  if (frame.type === 'input' && typeof frame.data === 'string')
    return { type: 'input', data: frame.data }
  const size = (value: unknown): number | undefined => {
    const lines = wholeNumber(value)
    return lines !== undefined && lines > 0 && lines <= 10_000 ? lines : undefined
  }
  const [rows, cols] = [size(frame.rows), size(frame.cols)]
  return frame.type === 'resize' && rows !== undefined && cols !== undefined
    ? { type: 'resize', rows, cols }
    : null
}

/** What comes out of a terminal. */
export const ktPanelTerminalOutput = (frame: unknown): Record<string, unknown> | null =>
  isRecord(frame) && (frame.type === 'output' || frame.type === 'error')
    ? { type: frame.type, data: typeof frame.data === 'string' ? frame.data : '' }
    : null

const refuse = (message: string, status: 400 | 404 = 400): never => {
  throw new KtPanelRefusal(status, message)
}

const optionalText = (value: unknown, limit = 300): string | undefined =>
  typeof value === 'string' && value.length > 0 && value.length <= limit ? value : undefined

/**
 * A text of the page that may be left out. One that is there and cannot be passed on as it is
 * refuses the request, which would otherwise go on without it, or with another value in its place.
 */
const saidText = (value: unknown, field: string, limit: number): string | undefined => {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return refuse(`This cannot be passed on as it is: ${field}.`)
  if (value.length > limit)
    return refuse(`Too long: ${field} may have at most ${limit} characters.`)
  return value
}

/** The same where an empty text stands for nothing said. */
const saidName = (value: unknown, field: string, limit = 300): string | undefined =>
  saidText(value, field, limit) || undefined

/**
 * What the page says of the file it shows beside the chat (`features/files/reference/viewing.js`);
 * an empty one says that none is open any more. The gateway looks where the file is.
 */
const VIEWING_FIELDS: Record<string, (value: unknown) => boolean> = {
  path: (value) => typeof value === 'string' && value !== '' && value.length <= 4096,
  machine: (value) => typeof value === 'string' && value.length <= 200,
  lines: (value) =>
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((line) => Number.isSafeInteger(line) && line >= 0),
  // KohakuTerrarium cuts the marked lines to what it says to the model.
  text: (value) => typeof value === 'string' && value.length <= 1_000_000,
  unsaved: (value) => typeof value === 'boolean'
}
const viewingOf = (value: unknown): Record<string, unknown> | undefined => {
  if (value === undefined || value === null) return undefined
  const fits =
    isRecord(value) &&
    Object.entries(value).every(([key, item]) => VIEWING_FIELDS[key]?.(item) === true)
  return fits ? value : refuse('This cannot be passed on as it is: viewing.')
}

/** Without the entries that are undefined. */
const known = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))

const isImageUrl = (url: unknown): url is string => {
  if (typeof url !== 'string') return false
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(url)) return true
  // A picture that KohakuTerrarium keeps with a conversation, in a message that is edited.
  return ktPanelRoute('GET', url)?.kind === 'media'
}

const NO_FILES: ReadonlyMap<string, string> = new Map()

/** The paths that the files of a message name instead of carrying what they hold. */
export function ktPanelNamedFiles(content: unknown): string[] {
  const parts = Array.isArray(content) ? content.filter(isRecord) : []
  return parts.flatMap((part) => {
    const path = part.type === 'file' && isRecord(part.file) ? part.file.path : undefined
    return typeof path === 'string' && path !== '' ? [path] : []
  })
}

/**
 * `files` has the paths that the gateway has looked at, each with the path that is passed on for it;
 * no other one is passed on.
 */
const contentPart = (
  part: unknown,
  files: ReadonlyMap<string, string>
): Record<string, unknown> => {
  if (!isRecord(part)) return refuse('Unsupported message content.')
  if (part.type === 'text' && typeof part.text === 'string')
    return { type: 'text', text: part.text }
  if (part.type === 'image_url' && isRecord(part.image_url)) {
    const { url, detail } = part.image_url
    if (!isImageUrl(url)) return refuse('Pictures must be attached, not named by an address.', 404)
    const meta = isRecord(part.meta) ? part.meta : {}
    const source = known({
      source_type: saidName(meta.source_type, 'source_type'),
      source_name: saidName(meta.source_name, 'source_name')
    })
    return {
      type: 'image_url',
      image_url: known({ url, detail: ['auto', 'low', 'high'].find((level) => level === detail) }),
      ...(Object.keys(source).length > 0 ? { meta: source } : {})
    }
  }
  if (part.type === 'file' && isRecord(part.file)) {
    const { path, name, mime, content, data_base64: data, size } = part.file
    // KohakuTerrarium would open this file of the computer without asking anybody.
    if (path !== undefined && path !== null && path !== '') {
      const sent = typeof path === 'string' ? files.get(path) : undefined
      if (sent === undefined) return refuse('Files must be attached, not named by a path.', 404)
      // One that also carries bytes is not what the page sends, and only one of the two is read.
      if (typeof content === 'string' || typeof data === 'string')
        return refuse('Unsupported message content.')
      return {
        type: 'file',
        file: known({
          name: saidName(typeof name === 'string' ? name.split(/[/\\]/).pop() : name, 'name'),
          mime: saidName(mime, 'mime'),
          path: sent,
          size: wholeNumber(size)
        })
      }
    }
    const inline = typeof data === 'string'
    if (!inline && typeof content !== 'string') return refuse('This file has no content.')
    return {
      type: 'file',
      file: known({
        name: saidName(typeof name === 'string' ? name.split(/[/\\]/).pop() : name, 'name'),
        mime: saidName(mime, 'mime'),
        ...(inline ? { data_base64: data, encoding: 'base64', is_inline: true } : { content })
      })
    }
  }
  return refuse('Unsupported message content.')
}

export function ktPanelContent(
  content: unknown,
  files: ReadonlyMap<string, string> = NO_FILES
): Record<string, unknown>[] {
  const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  if (!Array.isArray(parts)) return refuse('Unsupported message content.')
  const clean = parts.map((part) => contentPart(part, files))
  if (!clean.some((part) => part.type !== 'text' || String(part.text).trim() !== ''))
    return refuse('The message is empty.')
  return clean
}

export type KtPanelTyped = { name: string; args: string }

/** A command line split as KohakuTerrarium does it (`modules/user_command/base.py`). */
function ktPanelLine(text: string): KtPanelTyped {
  const rest = text.replace(/^\/+/, '').replace(LEADING_SPACE, '')
  const end = rest.search(SPACE)
  return {
    name: (end < 0 ? rest : rest.slice(0, end)).toLowerCase(),
    args: end < 0 ? '' : rest.slice(end).replace(LEADING_SPACE, '')
  }
}

/**
 * The command line that KohakuTerrarium reads in `content`, or null when it can only take it as a
 * message. It runs a single text part that begins with a slash
 * (`terrarium/creature/typed_input.py`).
 */
export function ktPanelTyped(content: unknown): KtPanelTyped | null {
  if (!Array.isArray(content) || content.length !== 1) return null
  const [part] = content as unknown[]
  if (!isRecord(part) || part.type !== 'text') return null
  const { text } = part
  if (typeof text !== 'string' || !text.startsWith('/')) return null
  const line = ktPanelLine(text)
  // A slash alone names nothing.
  return line.name === '' ? null : line
}

/** `runs` answers without the model; `turn` can ask it, and counts as sending a message. */
export type KtPanelUse = 'runs' | 'turn' | 'refused'

type Rule = (words: readonly string[], first: string) => KtPanelUse
type Command = { use: Rule; sources?: readonly string[] }

const always: Rule = () => 'runs'
const asTurn: Rule = () => 'turn'
const bare: Rule = (words) => (words.length === 0 ? 'runs' : 'refused')

const COMMANDS: ReadonlyMap<string, Command> = new Map<string, Command>([
  ['help', { use: always }],
  ['status', { use: always }],
  ['jobs', { use: always }],
  ['channels', { use: always }],
  ['system_prompt', { use: always }],
  ['compact', { use: always }],
  ['clear', { use: always }],
  ['branch', { use: always }],
  ['fork', { use: always }],
  ['skill', { use: always }],
  ['repair-images', { use: always }],
  ['btw', { use: asTurn }],
  ['regen', { use: asTurn }],
  ['edit', { use: asTurn }],
  ['unsent', { use: asTurn }],
  // With an argument these reach other folders, other projects or the settings of KT.
  // Adds agents to the team, which the user may do here as in KohakuTerrarium.
  ['spawn', { use: (words) => (noVariable(words.join(' ')) ? 'runs' : 'refused') }],
  ['workspace', { use: bare }],
  ['plugin', { use: bare }],
  ['stop', { use: bare }],
  ['start', { use: bare }],
  [
    'tool_options',
    {
      use: (words) =>
        words.length === 0 || (words.length === 1 && /^[\w-]+$/.test(words[0]!))
          ? 'runs'
          : 'refused'
    }
  ],
  [
    'module',
    { use: (_words, first) => (['', 'list', 'show'].includes(first) ? 'runs' : 'refused') }
  ],
  [
    'memory',
    { use: (_words, first) => (['from', 'delete', 'clear'].includes(first) ? 'refused' : 'runs') }
  ],
  // These set the agent to work by itself, which the user does here as in KohakuTerrarium.
  ['triggers', { use: always }],
  ['persistent', { use: always, sources: ['builtin', 'plugin'] }],
  [
    'goal',
    {
      use: (_words, first) =>
        first === 'assign'
          ? 'refused'
          : ['', 'show', 'list', 'pause', 'cancel', 'complete'].includes(first)
            ? 'runs'
            : 'turn',
      sources: ['builtin', 'plugin']
    }
  ],
  [
    'drives',
    {
      use: (_words, first) =>
        ['', 'list', 'show', 'pause', 'cancel'].includes(first)
          ? 'runs'
          : first === 'resume'
            ? 'turn'
            : 'refused'
    }
  ]
])

const ALIASES: ReadonlyMap<string, string> = new Map([
  ['h', 'help'],
  ['?', 'help'],
  ['info', 'status'],
  ['sysprompt', 'system_prompt'],
  ['system-prompt', 'system_prompt'],
  ['br', 'branch'],
  ['regenerate', 'regen'],
  ['retry', 'regen'],
  ['skills', 'skill'],
  ['pwd', 'workspace'],
  ['cwd', 'workspace'],
  ['plugins', 'plugin'],
  ['tool-options', 'tool_options'],
  ['tooloptions', 'tool_options'],
  ['modules', 'module'],
  ['mod', 'module'],
  ['trigger', 'triggers'],
  ['scratchpad', 'memory'],
  ['pad', 'memory']
])

// The other commands of KohakuTerrarium and its own plugins. It runs a built-in one also when a
// creature does not list it, so a skill of the same name is not reached.
const NEVER: ReadonlySet<string> = new Set(
  (
    'bud computer env environment exit quit q give-back give_back model llm more settings ' +
    'config'
  ).split(' ')
)

const recordsOf = (value: unknown, key: string): Record<string, unknown>[] | null => {
  const list = isRecord(value) ? value[key] : undefined
  return Array.isArray(list) ? list.filter(isRecord) : null
}

// A package or a creature could put its own command in the place of one of these.
const fromKt = (command: Record<string, unknown>): boolean => {
  const rule = typeof command.name === 'string' ? COMMANDS.get(command.name) : undefined
  return (
    rule !== undefined &&
    typeof command.source === 'string' &&
    (rule.sources ?? ['builtin']).includes(command.source)
  )
}

/**
 * What a command line does here. `inventory` is what KohakuTerrarium lists for the conversation;
 * without it nothing is certain. What is neither a command of the list above nor a skill of the
 * conversation is refused.
 */
/** The command that a name stands for: one of the list, by its name or another name of it. */
const commandName = (name: unknown, inventory: unknown): unknown => {
  const listed = recordsOf(inventory, 'commands')?.find(
    (command) =>
      command.name === name || (Array.isArray(command.aliases) && command.aliases.includes(name))
  )
  return listed === undefined
    ? typeof name === 'string'
      ? (ALIASES.get(name) ?? name)
      : name
    : listed.name
}

/** Commands that this copy of KohakuTerrarium cannot be let run. */
const NONE_LEFT_OUT: ReadonlySet<unknown> = new Set()

export function ktPanelUse(
  typed: KtPanelTyped,
  inventory: unknown,
  without: ReadonlySet<unknown> = NONE_LEFT_OUT
): KtPanelUse {
  if (without.has(commandName(typed.name, inventory))) return 'refused'
  const commands = recordsOf(inventory, 'commands')
  if (commands === null) return 'refused'
  const words = typed.args.split(SPACE).filter(Boolean)
  const first = (words[0] ?? '').toLowerCase()
  const run = (name: string): KtPanelUse => COMMANDS.get(name)!.use(words, first)
  const listed = commands.find(
    (command) =>
      command.name === typed.name ||
      (Array.isArray(command.aliases) && command.aliases.includes(typed.name))
  )
  if (listed !== undefined) return fromKt(listed) ? run(String(listed.name)) : 'refused'
  const name = ALIASES.get(typed.name) ?? typed.name
  if (COMMANDS.has(name)) return run(name)
  if (NEVER.has(name)) return 'refused'
  return recordsOf(inventory, 'skills')?.some((skill) => skill.name === typed.name)
    ? 'turn'
    : 'refused'
}

// The commands that run without the model and set nothing going: they show something, stop it or
// shorten the conversation. `true` is for any argument, a list for these first words only. What is
// not named here counts as setting an agent to work.
const SETS_NOTHING_GOING: ReadonlyMap<unknown, true | readonly string[]> = new Map<
  unknown,
  true | readonly string[]
>([
  ...[
    'help status jobs channels system_prompt compact clear branch fork skill repair-images',
    'workspace plugin stop tool_options module memory'
  ]
    .join(' ')
    .split(' ')
    .map((name) => [name, true] as const),
  ['triggers', ['', 'remove']],
  ['persistent', ['', 'off', 'status']],
  ['goal', ['', 'show', 'list', 'pause', 'cancel', 'complete']],
  ['drives', ['', 'list', 'show', 'pause', 'cancel']]
])

/**
 * Whether a command that `ktPanelUse` lets run sets the agent to work, now or later: it is then
 * asked about like a message.
 */
export function ktPanelSetsToWork(typed: KtPanelTyped, inventory: unknown): boolean {
  const harmless = SETS_NOTHING_GOING.get(commandName(typed.name, inventory))
  if (harmless === true) return false
  const first = (typed.args.split(SPACE).filter(Boolean)[0] ?? '').toLowerCase()
  return harmless?.includes(first) !== true
}

/** Whether the line adds a task that goes by a clock. */
export function ktPanelAddsTimer(typed: KtPanelTyped, inventory: unknown): boolean {
  return commandName(typed.name, inventory) === 'triggers' && ktPanelSetsToWork(typed, inventory)
}

/**
 * Whether the line lists the notes of an agent. Behind that list, and behind it only, KohakuTerrarium
 * names the projects that are gone (`_about_files`): the name it reads is empty then, once blanks
 * and quotes are off its ends.
 */
export function ktPanelListsNotes(typed: KtPanelTyped, inventory: unknown): boolean {
  const listed = recordsOf(inventory, 'commands')?.find(
    (command) =>
      command.name === typed.name ||
      (Array.isArray(command.aliases) && command.aliases.includes(typed.name))
  )
  const name = listed === undefined ? (ALIASES.get(typed.name) ?? typed.name) : listed.name
  // eslint-disable-next-line no-control-regex
  return name === 'memory' && !/[^\s"\u001c-\u001f\u0085]/.test(typed.args)
}

/**
 * Whether an answer about the notes of an agent names no other project. Anything that is not
 * what KohakuTerrarium answers when it names none counts as naming one.
 */
export function ktPanelNamesNoOtherProject(memory: unknown): boolean {
  if (!isRecord(memory) || !('kept' in memory)) return false
  const { kept } = memory
  // No kept notes at all: there is then no list of former projects either.
  if (kept === null) return true
  return isRecord(kept) && Array.isArray(kept.former) && kept.former.length === 0
}

/** In the language of the page. */
export function ktPanelNotRun(name: string, language: unknown): string {
  const command = `/${name.slice(0, 40)}`
  return typeof language === 'string' && /^zh/i.test(language)
    ? `MagicPot 里不能用 ${command}（或它的这种写法），这条没有发出去。要换模型，请用输入框旁的模型选择。`
    : `${command}, or this form of it, is not available in MagicPot, so it was not sent. To change the model, use the model picker next to the input box.`
}

const branchView = (value: unknown): Record<string, number> | undefined => {
  if (!isRecord(value)) return undefined
  const entries = Object.entries(value).filter(
    (entry): entry is [string, number] => /^\d{1,9}$/.test(entry[0]) && Number.isInteger(entry[1])
  )
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

const wholeNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/**
 * The tab of the page that a frame is about. The page has one connection for a whole session, so
 * without it KohakuTerrarium takes the frame for the creature of the connection. It is passed on as
 * written: the answer names it, and the page finds its tab by that.
 */
const tabOf = (frame: Record<string, unknown>): string | undefined => {
  const { target } = frame
  if (target === undefined || target === null) return undefined
  if (typeof target !== 'string' || target.length > 300) return refuse('Unsupported message.')
  return ktStrip(target) === '' ? undefined : target
}

/** The answers that the sender of a message gave before it, each to the creature that asked. */
const answersOf = (answers: unknown): Record<string, unknown>[] | undefined =>
  Array.isArray(answers) && answers.length > 0
    ? answers
        .filter(isRecord)
        .filter((one) => one.type === 'ui_reply' || one.type === 'widget_msg')
        .map((one) => ktPanelFrame(one))
    : undefined

const inputFields = (
  frame: Record<string, unknown>,
  files: ReadonlyMap<string, string>
): Record<string, unknown> =>
  known({
    type: 'input',
    target: tabOf(frame),
    content: ktPanelContent(frame.content ?? frame.message, files),
    answers: answersOf(frame.answers),
    event_id: saidName(frame.event_id, 'event_id'),
    viewing: viewingOf(frame.viewing),
    branch_view: branchView(frame.branch_view),
    // The language of the answer to a command, and whether a phone or a computer sent it.
    language: optionalText(frame.language, 20),
    by: ['page', 'phone'].find((side) => side === frame.by),
    confirm: saidName(frame.confirm, 'confirm', 100)
  })

/** A message of the page on the socket of a session, for the creature it names. */
export function ktPanelFrame(
  frame: unknown,
  files: ReadonlyMap<string, string> = NO_FILES
): Record<string, unknown> {
  if (!isRecord(frame)) return refuse('Unsupported message.')
  const event = saidName(frame.event_id, 'event_id')
  const target = tabOf(frame)
  // Under this the page waits to hear that what it sent is written down.
  const confirm = saidName(frame.confirm, 'confirm', 100)
  switch (frame.type) {
    case 'input':
      return inputFields(frame, files)
    case 'input_edit':
      if (event === undefined) break
      return known({
        type: 'input_edit',
        target,
        event_id: event,
        content: ktPanelContent(frame.content, files)
      })
    case 'input_cancel':
      if (event === undefined) break
      // With `give_back` the answer says all that the message held, pictures and files too.
      return known({
        type: 'input_cancel',
        target,
        event_id: event,
        give_back: frame.give_back === true ? true : undefined
      })
    // Sends a message that KohakuTerrarium kept unsent.
    case 'input_send':
      if (event === undefined) break
      return known({ type: 'input_send', target, event_id: event })
    case 'ui_reply':
      if (event === undefined) break
      return known({
        type: 'ui_reply',
        target,
        event_id: event,
        action_id: saidText(frame.action_id, 'action_id', 300) ?? '',
        values: isRecord(frame.values) ? frame.values : {},
        ts: typeof frame.ts === 'number' ? frame.ts : undefined,
        confirm
      })
    // How the page answers a question of KohakuTerrarium, such as whether a tool may run.
    case 'widget_msg': {
      const name = saidName(frame.name, 'name')
      if (event === undefined || name === undefined) break
      const data = isRecord(frame.data) ? frame.data : {}
      return known({
        type: 'widget_msg',
        target,
        event_id: event,
        name,
        data,
        // Only what the page itself marks as the user's click counts as one: the code of a small
        // app, which a model wrote, speaks as `app` and is not trusted.
        origin: frame.origin === 'renderer' ? 'renderer' : 'app',
        confirm
      })
    }
    case 'widget_state':
      if (event === undefined || !isRecord(frame.state)) break
      return known({
        type: 'widget_state',
        target,
        event_id: event,
        state: frame.state,
        confirm
      })
    // How the reader has set a block of an answer, such as the order of a table. The page also
    // says when (`ts`), which KohakuTerrarium does not read here.
    case 'inline_ui_state': {
      const { ui_turn, ui_branch, block, state } = frame
      const sent = frame.confirm === '' ? undefined : frame.confirm
      if (!isWhole(ui_turn) || !isWhole(ui_branch) || !isShort(40)(block) || !isRecord(state)) break
      if (sent !== undefined && confirm === undefined) break
      return known({
        type: 'inline_ui_state',
        target,
        ui_turn,
        ui_branch,
        block,
        state,
        confirm
      })
    }
    // Which kinds of cards the page can draw. The page says so each time it connects.
    case 'client_hello':
      if (!isRecord(frame.renderers)) break
      return known({
        type: 'client_hello',
        protocol: wholeNumber(frame.protocol),
        renderers: frame.renderers
      })
  }
  return refuse('Unsupported message.')
}

/**
 * A message that the page sends by a request because the socket of the session is not up. The
 * creature is named by the address of the request.
 */
export function ktPanelInputBody(
  body: unknown,
  files: ReadonlyMap<string, string> = NO_FILES
): Record<string, unknown> {
  if (!isRecord(body)) return refuse('Unsupported message.')
  return inputFields({ ...body, target: undefined }, files)
}

/**
 * The creature that a name of the page means among those of a session, found the way
 * KohakuTerrarium finds it (`find_addressed` in `studio/node/find.py`): the one of the connection
 * by its current name, then by id, by current name, by an earlier or record name, by the id of an
 * earlier run, and `root`. Undefined when that is none, or could be more than one.
 */
export function ktPanelAddressee(
  members: unknown,
  called: string,
  bound: string,
  earlierNames: (creatureId: string) => ReadonlySet<string> | undefined
): string | undefined {
  const all = Array.isArray(members) ? members.filter(isRecord) : []
  const id = (member: Record<string, unknown>): string =>
    typeof member.creature_id === 'string' ? member.creature_id : ''
  const only = (found: Record<string, unknown>[]): string | undefined =>
    found.length === 1 ? id(found[0]!) || undefined : undefined
  const goneBy = (member: Record<string, unknown>): boolean =>
    member.name === called ||
    member.config_name === called ||
    earlierNames(id(member))?.has(called) === true
  const shown = all.filter((member) => member.name === called)
  if (shown.some((member) => id(member) === bound)) return only(shown)
  const byId = all.find((member) => id(member) === called)
  if (byId !== undefined) {
    // An id that was also its creature's name means the one now shown under it.
    const gaveUp = byId.name !== called && goneBy(byId)
    return gaveUp && shown.length === 1 ? only(shown) : only([byId])
  }
  if (shown.length > 0) return only(shown)
  const earlier = all.filter(goneBy)
  if (earlier.length > 0) return only(earlier)
  const former = all.filter(
    (member) => Array.isArray(member.former_ids) && member.former_ids.includes(called)
  )
  if (former.length > 0) return only(former)
  if (called !== 'root') return undefined
  return only(all.filter((member) => member.is_privileged === true && !member.guest))
}

/**
 * What the page asks the socket of the changes to watch. Only names of kinds pass; KohakuTerrarium
 * answers with which of them changed, never with their content.
 */
export function ktPanelWatchFrame(frame: unknown): Record<string, unknown> | null {
  if (!isRecord(frame)) return null
  if (Array.isArray(frame.watch))
    return known({
      watch: frame.watch.filter(
        (kind) => typeof kind === 'string' && /^[a-z_]{1,32}(:\S{1,300})?$/.test(kind)
      ),
      quiet: frame.quiet === true ? true : undefined
    })
  return isRecord(frame.here) ? { here: frame.here } : null
}

export const ktPanelChangeFrame = (frame: unknown): Record<string, unknown> | null =>
  isRecord(frame)
    ? known({ type: frame.type, kinds: frame.kinds, stamps: frame.stamps, ask: frame.ask })
    : null

const isId = (value: unknown): value is string | number => isShort(300)(value) || isWhole(value)
const isBranchView = (value: unknown): value is Record<string, number> =>
  isRecord(value) &&
  Object.entries(value).every(
    ([turn, branch]) => /^\d{1,9}$/.test(turn) && Number.isInteger(branch)
  )
const isBusyChoice = (value: unknown): value is 'reject' | 'clear' =>
  value === 'reject' || value === 'clear'

// What does not fit would have KohakuTerrarium do something else, such as rerun the last turn.
const rerunFields = (body: Record<string, unknown>): Record<string, unknown> => {
  const target = given(body.target, isRecord)
  return {
    turn_index: given(body.turn_index, isWhole),
    branch_view: given(body.branch_view, isBranchView),
    request_id: given(body.request_id, isShort(300)),
    // Whether a turn that runs makes way for this one.
    on_busy: given(body.on_busy, isBusyChoice),
    target:
      target &&
      known({
        event_id: given(target.event_id, isId),
        turn_index: given(target.turn_index, isWhole),
        branch_id: given(target.branch_id, isId)
      })
  }
}

export const ktPanelRegenerateBody = (body: unknown): Record<string, unknown> =>
  known(rerunFields(isRecord(body) ? body : {}))

/** What may be asked of a go-on: nothing, or whether more is wanted. Anything else is refused, so that
 * it cannot make KohakuTerrarium do something else, such as run another turn. */
export const ktPanelGoOnBody = (body: unknown): Record<string, unknown> => {
  if (!isRecord(body)) return refuse('Unsupported message.')
  const { more, ...rest } = body
  if (Object.keys(rest).length > 0 || (more !== undefined && typeof more !== 'boolean'))
    return refuse('Unsupported message.')
  return known({ more })
}

/** What the go-on of a whole session may say: the id of the one restart that cut the turns off, as
 * KohakuTerrarium names it and the row of it carries. Nothing else, so that it cannot be pointed at
 * anything else. */
export const ktPanelGoOnAllBody = (body: unknown): { id: string } => {
  if (!isRecord(body)) return refuse('Unsupported message.')
  const { id, ...rest } = body
  if (Object.keys(rest).length > 0 || typeof id !== 'string' || !/^cut_off:[\w.-]{1,120}$/.test(id))
    return refuse('Unsupported message.')
  return { id }
}

export function ktPanelEditBody(
  body: unknown,
  files: ReadonlyMap<string, string> = NO_FILES
): Record<string, unknown> {
  if (!isRecord(body)) return refuse('Unsupported message.')
  return known({
    content: ktPanelContent(body.content, files),
    user_position: given(body.user_position, isWhole),
    ...rerunFields(body)
  })
}

/** With `sendNow` the turn makes way for a waiting message; without it the user stops. */
export const ktPanelInterruptBody = (body: unknown): { send_now: string } | undefined => {
  // One that does not fit must not turn into a stop.
  const sendNow = isRecord(body) ? given(body.send_now, isShort(300)) : undefined
  return sendNow === undefined ? undefined : { send_now: sendNow }
}

/** Only what stops a goal or lets it go on. */
export function ktPanelTransitionBody(body: unknown): Record<string, unknown> {
  const status = isRecord(body) ? body.target_status : undefined
  const revision = isRecord(body) ? wholeNumber(body.expected_revision) : undefined
  if (!['paused', 'cancelled', 'active'].includes(String(status)) || revision === undefined)
    return refuse('This is not available in MagicPot.', 404)
  const fields = isRecord(body) ? body : {}
  return known({
    target_status: status,
    expected_revision: revision,
    status_reason: saidName(fields.status_reason, 'status_reason', 2000),
    idempotency_key: saidName(fields.idempotency_key, 'idempotency_key')
  })
}

/** Only this computer: naming another is refused, not answered with this one. */
const here = (value: unknown): '_host' | undefined => {
  if (value === undefined || value === null || value === '') return undefined
  return value === '_host' ? value : refuse('Another computer cannot be chosen here.', 404)
}

/** The gateway says which folder and which model, having looked at what the page asks. */
export const ktPanelCreateBody = (
  body: unknown,
  chosen: { configPath: string; workDir: string; llm?: string }
): Record<string, unknown> => {
  const fields = isRecord(body) ? body : {}
  return known({
    config_path: chosen.configPath,
    pwd: chosen.workDir,
    llm: chosen.llm,
    on_node: here(fields.on_node),
    name: saidName(fields.name, 'name', 100),
    name_suggested: fields.name_suggested === true ? true : undefined,
    // A person sees the conversation and can be asked.
    watched: fields.watched === true ? true : undefined
  })
}

/** A command that the page runs by a request. The same commands pass as when typed. */
export function ktPanelCommandBody(
  body: unknown,
  inventory: unknown,
  without: ReadonlySet<unknown> = NONE_LEFT_OUT
): { use: 'runs' | 'turn'; body: Record<string, unknown> } {
  const fields = isRecord(body) ? body : {}
  const { command } = fields
  const args = fields.args ?? ''
  // As the route of KohakuTerrarium takes it: the name by itself, without a slash.
  const named = typeof command === 'string' && /^[a-z0-9_?-]{1,60}$/.test(command)
  const use =
    named && typeof args === 'string'
      ? ktPanelUse({ name: command, args: args.replace(LEADING_SPACE, '') }, inventory, without)
      : 'refused'
  if (use === 'refused')
    throw new KtPanelRefusal(404, ktPanelNotRun(String(command ?? ''), fields.language))
  // The line that KohakuTerrarium writes into the conversation. One that says another command than
  // the one that runs would leave a wrong record.
  const typed = fields.typed ?? ''
  if (typed !== '') {
    const line = typeof typed === 'string' ? ktPanelTyped([{ type: 'text', text: typed }]) : null
    if (line === null || commandName(line.name, inventory) !== commandName(command, inventory))
      throw new KtPanelRefusal(404, 'The typed line is not the command that would run.')
  }
  return {
    use,
    body: known({
      command,
      args,
      language: optionalText(fields.language, 20),
      typed: typed === '' ? undefined : typed
    })
  }
}

/** The commands of a conversation, for the menu of the page: only those that can be used here. */
export const ktPanelInventory = (
  value: unknown,
  without: ReadonlySet<unknown> = NONE_LEFT_OUT
): Record<string, unknown> => ({
  commands: (recordsOf(value, 'commands') ?? []).filter(
    (command) => fromKt(command) && !without.has(command.name)
  ),
  skills: recordsOf(value, 'skills') ?? []
})

// A path of this computer or of a share. `http://` is none, and one backslash is none.
const NAMES_A_PATH = /(?<![A-Za-z])[A-Za-z]:[\\/]|\\\\[^\\/\s]+\\|\/(home|Users)\//

/** Looks at every text in a value, also in one that the page keeps as a text of JSON. */
const namesPath = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(namesPath)
  if (isRecord(value))
    return Object.entries(value).some(([key, item]) => namesPath(key) || namesPath(item))
  if (typeof value !== 'string') return false
  if (/^\s*[[{"]/.test(value)) {
    try {
      return namesPath(JSON.parse(value) as unknown)
    } catch {
      // Not one of JSON: it is looked at as it is.
    }
  }
  return NAMES_A_PATH.test(value)
}

/**
 * The preferences of the page, without any that names a folder, which could be another project:
 * they are kept for all projects together. The page keeps its own copy of what is left out, so
 * nothing is said of it.
 */
export const ktPanelPrefs = (values: unknown): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(isRecord(values) ? values : {}).filter(
      ([key, value]) => !namesPath(key) && !namesPath(value)
    )
  )

/** A development server of this computer. A package that names another is not listed at all. */
const LOCAL_DEV = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?(\/|$)/
const ROW_KINDS: ReadonlySet<unknown> = new Set(['tab', 'panel', 'settings'])
const ROW_TEXTS = ['id', 'label', 'icon', 'description', 'minDensity', 'owner']

/**
 * The extension packages with screens of their own, as what the rows that the page shows for them
 * in an editor are made of. Nothing from which it could load a package's code is left in (entry,
 * styles, frame, the development address), nor anything that runs by itself. `away` are those
 * that are left out for their development address.
 */
export function ktPanelExtensions(value: unknown): {
  packages: Record<string, unknown>[]
  away: string[]
} {
  const away: string[] = []
  const packages = (recordsOf(value, 'packages') ?? []).flatMap((record) => {
    const dev = record.dev_url ?? ''
    if (dev !== '' && !(typeof dev === 'string' && LOCAL_DEV.test(dev))) {
      away.push(String(record.package).slice(0, 100))
      return []
    }
    const rows = (Array.isArray(record.contributes) ? record.contributes : [])
      .filter(isRecord)
      .filter((row) => ROW_KINDS.has(row.kind))
      .map((row) =>
        known({
          kind: row.kind,
          order: typeof row.order === 'number' ? row.order : undefined,
          dock: typeof row.dock === 'boolean' ? row.dock : undefined,
          ...Object.fromEntries(
            ROW_TEXTS.map((field) => [
              field,
              typeof row[field] === 'string' ? row[field] : undefined
            ])
          )
        })
      )
    const { package: name, sdk, enabled, error } = record
    return [known({ package: name, sdk, enabled, error, contributes: rows })]
  })
  return { packages, away }
}

/** What of the diagnostics of KohakuTerrarium the page may see. */
export function ktPanelDiagnostics(value: unknown): Record<string, unknown> {
  const all = isRecord(value) ? value : {}
  const daemon = isRecord(all.daemon) ? all.daemon : {}
  const platform = isRecord(all.platform) ? all.platform : {}
  return known({
    version: optionalText(all.version, 50),
    daemon: known({
      pid: wholeNumber(daemon.pid),
      mode: optionalText(daemon.mode, 50),
      uptime_seconds: wholeNumber(daemon.uptime_seconds),
      lab_bind: optionalText(daemon.lab_bind, 100)
    }),
    platform: known({ raw: optionalText(platform.raw, 200) })
  })
}

/** A first run that is over, so that the page does not begin one. */
export const KT_PANEL_SETUP_DONE = {
  audience: 'owner',
  language: 'en',
  host_name: '',
  needed: false,
  fresh: false,
  connected: true,
  step: 'done',
  model: null,
  searched: true,
  found: [],
  other: [],
  lessons_over: true,
  approvals: { answered: true, chosen: 'ask', options: [] },
  logins: [],
  practice: ''
}

type NamedModel = { label: string; contextTokens: number }
const PROVIDER = 'magicpot'

const withNames = <T extends NamedModel>(models: readonly T[]): { name: string; model: T }[] => {
  const taken = new Set<string>()
  return models.map((model) => {
    let name = model.label
    for (let copy = 2; taken.has(name); copy += 1) name = `${model.label} (${copy})`
    taken.add(name)
    return { name, model }
  })
}

/** The models of MagicPot in the form of KohakuTerrarium's list. No address and no key. */
export const ktPanelModels = (models: readonly NamedModel[]): Record<string, unknown>[] =>
  withNames(models).map(({ name, model }, index) => ({
    name,
    model: name,
    provider: PROVIDER,
    login_provider: PROVIDER,
    backend_type: 'openai',
    exclusive_to: null,
    available: true,
    source: 'user',
    is_default: index === 0,
    max_context: model.contextTokens,
    reasoning_effort: '',
    variation_groups: {},
    selected_variations: {}
  }))

/** What the page calls a model, `magicpot/<name>`. */
export function ktPanelModelName<T extends NamedModel>(models: readonly T[], model: T): string {
  const found = withNames(models).find((entry) => entry.model === model)
  return `${PROVIDER}/${found?.name ?? model.label}`
}

export const ktPanelModelOf = <T extends NamedModel>(
  models: readonly T[],
  selector: unknown
): T | undefined =>
  withNames(models).find(({ name }) => selector === `${PROVIDER}/${name}` || selector === name)
    ?.model

/**
 * KohakuTerrarium knows the model of a conversation by the id of that conversation. `nameOf` gives
 * what to show instead, `magicpot/<name>`.
 */
export function withKtPanelModelNames(
  value: unknown,
  nameOf: (conversationId: string) => string | undefined,
  key?: string
): unknown {
  if (typeof value === 'string') {
    if (key === 'model' || key === 'llm_name') {
      const name = nameOf(value.replace(/^magicpot\//, ''))
      if (name !== undefined) return name
    }
    return value.includes('magicpot/')
      ? value.replace(/magicpot\/([\w-]+)/g, (whole, id: string) => nameOf(id) ?? whole)
      : value
  }
  if (Array.isArray(value)) return value.map((item) => withKtPanelModelNames(item, nameOf))
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, withKtPanelModelNames(item, nameOf, name)])
  )
}

const asText = (value: unknown, limit: number): string | undefined =>
  typeof value === 'string' && value.length <= limit ? value : undefined

/** What a change of a canvas may hold. */
export function ktPanelPearlBody(what: PearlWrite, body: unknown): Record<string, unknown> {
  const fields = isRecord(body) ? body : {}
  const long = 64 * 1024 * 1024
  switch (what) {
    case 'make':
      return known({
        kind: ['page', 'doc', 'code', 'image'].find((kind) => kind === fields.kind),
        title: saidText(fields.title, 'title', 1000),
        content: saidText(fields.content, 'content', long),
        artifact: saidText(fields.artifact, 'artifact', 1000)
      })
    case 'version':
      return known({
        based_on: saidText(fields.based_on, 'based_on', 200),
        content: saidText(fields.content, 'content', long),
        title: saidText(fields.title, 'title', 1000)
      })
    case 'state':
      return { state: isRecord(fields.state) ? fields.state : {} }
    case 'message':
      return known({
        name: saidText(fields.name, 'name', 200),
        data: isRecord(fields.data) ? fields.data : {},
        origin: ['app', 'renderer'].find((origin) => origin === fields.origin)
      })
    case 'errors': {
      // How many are kept and how long one may be is for KohakuTerrarium to say.
      const { errors } = fields
      if (!Array.isArray(errors) || !errors.every(isRecord))
        return refuse('This cannot be passed on as it is: errors.')
      return {
        errors: errors.map((error) => known({ message: error.message, line: error.line }))
      }
    }
    case 'restore':
      return {}
  }
}

/** The names of conversations that a request is about, each once. */
export function ktPanelNames(body: unknown): string[] {
  const names = isRecord(body) ? body.names : undefined
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    names.length > 10_000 ||
    !names.every((name) => typeof name === 'string' && name.length > 0 && name.length <= 255)
  )
    return refuse('Unsupported message.')
  return [...new Set(names as string[])]
}

export const ktPanelNewName = (body: unknown): string =>
  (isRecord(body) ? optionalText(body.name, 100) : undefined) ?? refuse('Unsupported message.')

/** Every weekday, every day of a month, and `last`, which KohakuTerrarium takes mixed. */
const MOST_DAYS = 7 + 31 + 1

/** A field that may be absent, and is refused when it is not of the kind KohakuTerrarium takes. */
const given = <T>(value: unknown, fits: (value: unknown) => value is T): T | undefined => {
  if (value === undefined || value === null) return undefined
  return fits(value) ? value : refuse('Unsupported message.')
}
const isWhole = (value: unknown): value is number => wholeNumber(value) !== undefined
const isShort =
  (limit: number) =>
  (value: unknown): value is string =>
    typeof value === 'string' && value.length <= limit
// Which days there are is for KohakuTerrarium to say (`read_days`).
const isDays = (value: unknown): value is (string | number)[] =>
  Array.isArray(value) &&
  value.length <= MOST_DAYS &&
  value.every((day) => isWhole(day) || isShort(20)(day))

/** What a creature is told at a time of the clock, and which time that is. */
export function ktPanelTriggerBody(body: unknown): Record<string, unknown> {
  const fields = isRecord(body) ? body : {}
  return known({
    prompt: given(fields.prompt, isShort(100_000)) ?? refuse('Unsupported message.'),
    every_minutes: given(fields.every_minutes, isWhole),
    hourly_at: given(fields.hourly_at, isWhole),
    daily_at: given(fields.daily_at, isShort(20)),
    days: given(fields.days, isDays)
  })
}

const everyText = (value: unknown, safe: (text: string) => boolean): boolean => {
  if (typeof value === 'string') return safe(value)
  if (Array.isArray(value)) return value.every((item) => everyText(item, safe))
  return (
    !isRecord(value) ||
    Object.entries(value).every(([key, item]) => safe(key) && everyText(item, safe))
  )
}

// KohakuTerrarium fills `${NAME}` in from its environment, which holds the tokens of MagicPot, after
// it has taken a command line apart and dropped its quotes. Neither step adds a `$` or a `{`, so
// what does not hold both cannot read anything, however it is spelled.
export const ktPanelNoVariable = (text: string): boolean =>
  !(text.includes('$') && text.includes('{'))
const noVariable = ktPanelNoVariable

/** Refuses what KohakuTerrarium would fill a variable into. */
function withoutVariables<T>(value: T, language: unknown): T {
  if (!everyText(value, noVariable))
    return refuse(
      typeof language === 'string' && /^zh/i.test(language)
        ? '这里不能引用环境变量（${…}），请直接填写内容。'
        : 'Environment variables (${…}) cannot be referenced here. Fill in the value itself.',
      404
    )
  return value
}

// Messages and the templates of output wiring are never filled in.
const LONG_TEXTS: ReadonlySet<string> = new Set(['content', 'prompt'])

/** The names, paths and settings of agents, teams and channels. */
export function ktPanelPlainNames(
  body: Record<string, unknown>,
  language: unknown
): Record<string, unknown> {
  withoutVariables(
    Object.fromEntries(Object.entries(body).filter(([key]) => !LONG_TEXTS.has(key))),
    language
  )
  return body
}

const isText = (value: unknown): value is string => typeof value === 'string'

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText)
const isTextRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every(isText)
const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** `null` is passed on: it clears a field, such as the time to wait for a server. */
const orNull = <T>(value: unknown, fits: (value: unknown) => value is T): T | null | undefined =>
  value === null ? null : given(value, fits)

/** The fields of a server that KohakuTerrarium keeps. */
const mcpFields = (fields: Record<string, unknown>): Record<string, unknown> =>
  known({
    transport: orNull(fields.transport, isShort(40)),
    command: orNull(fields.command, isShort(4000)),
    args: orNull(fields.args, isTexts),
    env: orNull(fields.env, isTextRecord),
    url: orNull(fields.url, isShort(4000)),
    headers: orNull(fields.headers, isTextRecord),
    connect_timeout: orNull(fields.connect_timeout, isNumber),
    cwd: orNull(fields.cwd, isShort(4000))
  })

/** A server that is added. */
export function ktPanelMcpServer(body: unknown, language: unknown): Record<string, unknown> {
  const fields = isRecord(body) ? body : {}
  const name = optionalText(fields.name, 200)
  if (name === undefined) return refuse('Unsupported message.')
  if (isOwnServer(name)) return refuse('This name is taken by MagicPot.', 404)
  return withoutVariables({ name, ...mcpFields(fields) }, language)
}

/** Changes of a server, also ones that are only tried. */
export function ktPanelMcpChanges(body: unknown, language: unknown): Record<string, unknown> {
  const fields = isRecord(body) ? body : {}
  // KohakuTerrarium only compares this with what it has, so what the user wrote by hand before
  // may stand in it.
  const basedOn = given(fields.based_on, isRecord)
  return known({ ...withoutVariables(mcpFields(fields), language), based_on: basedOn })
}

/** What was pasted from the description of a server, to be read and not yet kept. */
export function ktPanelMcpText(body: unknown): { text: string } {
  const text = isRecord(body) ? asText(body.text, 1_000_000) : undefined
  if (text === undefined) return refuse('Unsupported message.')
  return { text }
}

/** The servers of a list, without the one of MagicPot. */
export const ktPanelMcpList = (value: unknown): Record<string, unknown> => ({
  servers: (recordsOf(value, 'servers') ?? []).filter(
    (server) => typeof server.name === 'string' && !isOwnServer(server.name)
  )
})

/** Who uses a server. The gateway says what the page may see of where their files are. */
export const ktPanelMcpUsage = (value: unknown): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : []).filter(isRecord).map((ref) =>
    known({
      name: optionalText(ref.name),
      kind: optionalText(ref.kind, 40),
      path: typeof ref.path === 'string' ? ref.path : undefined
    })
  )

/** A configuration written into a request could pass for MagicPot's own agent, so none passes. */
export function ktPanelNoInlineConfig(body: unknown): Record<string, unknown> {
  const holds = (value: unknown): boolean =>
    Array.isArray(value)
      ? value.some(holds)
      : isRecord(value) &&
        Object.entries(value).some(([key, item]) => key === 'config_yaml' || holds(item))
  if (holds(body)) return refuse('A configuration written by hand is not available here.', 404)
  return isRecord(body) ? body : {}
}

/** Names of channels. One that cannot be passed on would leave the agent without it, unsaid. */
const textList = (value: unknown, field: string): string[] => {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return refuse(`This cannot be passed on as it is: ${field}.`)
  return value.map(
    (item) => saidName(item, field, 200) ?? refuse(`This cannot be passed on as it is: ${field}.`)
  )
}

/** An agent that joins a session, without the choice of a model or a computer. */
export const ktPanelAgentBody = (
  body: Record<string, unknown>,
  llm: string
): Record<string, unknown> =>
  known({
    name: saidName(body.name, 'name', 100) ?? refuse('Unsupported message.'),
    on_node: here(body.on_node),
    config_path: body.config_path,
    listen_channels: textList(body.listen_channels, 'listen_channels'),
    send_channels: textList(body.send_channels, 'send_channels'),
    llm,
    watched: body.watched === true ? true : undefined
  })

/** What the fields of a channel or of a wire may be. */
export const ktPanelChannelBody = (
  action: 'add' | 'change' | 'rename' | 'send' | 'remove',
  body: unknown
): Record<string, unknown> | undefined => {
  const fields = isRecord(body) ? body : {}
  const name = (): string => saidName(fields.name, 'name', 200) ?? refuse('Unsupported message.')
  switch (action) {
    case 'add':
      return known({
        name: name(),
        channel_type: saidName(fields.channel_type, 'channel_type', 40),
        description: saidText(fields.description, 'description', 2000)
      })
    case 'rename':
      return { name: name() }
    case 'change':
      return known({
        description: saidText(fields.description, 'description', 2000),
        closed: typeof fields.closed === 'boolean' ? fields.closed : undefined,
        attention:
          isRecord(fields.attention) || fields.attention === null ? fields.attention : undefined
      })
    case 'send':
      // The user writes as themselves, and cannot pass for one of the agents.
      if (fields.sender !== undefined && fields.sender !== 'human')
        return refuse('Only your own messages can be sent here.', 404)
      return known({
        content: ktPanelContent(fields.content),
        sender: 'human',
        reply_to: saidName(fields.reply_to, 'reply_to', 300),
        message_id: saidName(fields.message_id, 'message_id', 300)
      })
    case 'remove':
      return undefined
  }
}

/**
 * A Gem as the page sets it. The gateway looks that the folders it looks after are of this project,
 * and says which model KohakuTerrarium is told (the chosen one is set for its agent). Its purpose
 * is prose that KohakuTerrarium never fills variables into.
 */
export function ktPanelGemBody(
  body: unknown,
  set: {
    folders: string[] | undefined
    model: string
    creature: string | undefined
    fresh: boolean
  },
  language: unknown
): Record<string, unknown> {
  const fields = isRecord(body) ? body : {}
  const named = known({
    name: saidText(fields.name, 'name', 200),
    look: saidText(fields.look, 'look', 200),
    settings: isRecord(fields.settings) ? fields.settings : undefined,
    page_zone: set.fresh ? saidText(fields.page_zone, 'page_zone', 100) : undefined,
    creature: set.creature
  })
  return known({
    ...ktPanelPlainNames(named, language),
    purpose: saidText(fields.purpose, 'purpose', 100_000),
    model: set.model,
    looks_after: set.folders
  })
}

const inChinese = (language: unknown): boolean =>
  typeof language === 'string' && /^zh/i.test(language)

/** What a package may be installed from: a web address, or an entry of the market. */
const INSTALL_SOURCE = /^(?:https?:\/\/[^\s\\]+|@(?:[\w.-]+\/)?[\w.-]+(?:@[\w.+-]+)?)$/i
const PACKAGE_NAME = /^(?!\.+$)[\w.-]{1,200}$/

const packageName = (value: unknown): string =>
  typeof value === 'string' && PACKAGE_NAME.test(value) ? value : refuse('Unsupported message.')

export function ktPanelInstallBody(
  body: unknown,
  from: 'address' | 'market',
  language: unknown
): Record<string, unknown> {
  const fields = isRecord(body) ? body : {}
  const source = asText(from === 'market' ? fields.spec : fields.url, 2000)?.trim()
  const elsewhere = (fields.on_node ?? '_host') !== '_host'
  if (source === undefined || elsewhere || Boolean(fields.editable))
    return refuse('Unsupported message.')
  // A folder or a file of this computer, or of another one, is not fetched for the page.
  if (!INSTALL_SOURCE.test(source) || !noVariable(source))
    return refuse(
      inChinese(language)
        ? '只能从 http(s) 地址或市场条目安装。'
        : 'Extensions are installed from an http(s) address or from the market only.',
      404
    )
  const name = fields.name ? packageName(fields.name) : undefined
  return known(from === 'market' ? { spec: source, name, editable: false } : { url: source, name })
}

export function ktPanelUninstallBody(body: unknown): { name: string } {
  const fields = isRecord(body) ? body : {}
  if ((fields.on_node ?? '_host') !== '_host') return refuse('Unsupported message.')
  return { name: packageName(fields.name) }
}

/** A switch or the options of what a package brings. */
export function ktPanelSwitchBody(
  method: 'PUT' | 'POST',
  body: unknown,
  language: unknown
): Record<string, unknown> {
  const fields = isRecord(body) ? body : {}
  if (method === 'PUT') {
    const values = isRecord(fields.values) ? fields.values : {}
    return { values: withoutVariables(values, language) }
  }
  return typeof fields.enabled === 'boolean' ? { enabled: fields.enabled } : {}
}

/**
 * The installed packages, each with those of its plugins that have the name of one of
 * KohakuTerrarium's own (`/api/studio/packages`, which lists hidden ones and switched off packages
 * as well). Undefined when the list cannot be read.
 */
export function ktPanelShadowing(listed: unknown): Map<string, string[]> | undefined {
  if (!Array.isArray(listed)) return undefined
  const found = new Map<string, string[]>()
  for (const one of listed) {
    if (!isRecord(one) || typeof one.name !== 'string') return undefined
    // An older KohakuTerrarium says null where the manifest has `plugins:` and nothing after it.
    const declared = one.plugins ?? []
    if (!Array.isArray(declared)) return undefined
    const names = declared.flatMap((plugin) =>
      isRecord(plugin) && typeof plugin.name === 'string' ? [plugin.name] : []
    )
    found.set(
      one.name,
      names.filter((name) => BUILT_IN.has(name))
    )
  }
  return found
}

/** Whether an installed package brings this plugin or tool, going by `/registry/extensions`. */
export const ktPanelBroughtByPackage = (
  extensions: unknown,
  type: 'plugin' | 'tool',
  name: string
): boolean =>
  !BUILT_IN.has(name) &&
  Array.isArray(extensions) &&
  extensions.some((item) => isRecord(item) && item.kind === type && item.name === name)

/** The program whose account a model is on. */
export const ktPanelProgramOf = (llm: unknown): KtPanelProgram | undefined =>
  typeof llm === 'string'
    ? KT_PANEL_PROGRAMS.find((program) => llm.startsWith(`${program}/`))
    : undefined

/**
 * What a build or a program printed may hold a token. `redact` takes out the tokens that MagicPot
 * knows, wherever they stand; of printed prose no other long word reaches the page either.
 */
export const ktPanelWithoutSecrets = (
  value: unknown,
  redact: (text: string) => string
): unknown => {
  if (typeof value === 'string') {
    const text = redact(value)
    return /\s/.test(text) ? text.replace(/[A-Za-z0-9_-]{32,}/g, '…') : text
  }
  if (Array.isArray(value)) return value.map((item) => ktPanelWithoutSecrets(item, redact))
  return isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, ktPanelWithoutSecrets(item, redact)])
      )
    : value
}

/** The tables of a resume that are keyed by the session ids of its members. */
const MEMBER_TABLES = [
  'member_pwd_overrides',
  'member_workspace_overrides',
  'member_image_repair_confirmations'
]

/**
 * What the page chooses when a saved conversation is opened again. Folders are passed on when they
 * are of this project, and other conversations that are named when each is one of this project;
 * the gateway looks at both, `folders` and `conversations` name all of them. KohakuTerrarium would
 * bring a named conversation in beside this one and give it the folder that is asked for.
 */
export function ktPanelResumeBody(body: unknown): {
  body: Record<string, unknown>
  folders: string[]
  conversations: string[]
} {
  const folders: string[] = []
  const members = new Set<string>()
  const conversations = new Set<string>()
  const isFolder = (value: unknown): value is string => {
    if (typeof value !== 'string') return false
    folders.push(value)
    return true
  }
  const isFolders = (value: unknown): value is Record<string, string> =>
    isRecord(value) && Object.values(value).every(isFolder)
  const isWord = isShort(24)
  const isName = isShort(300)
  // KohakuTerrarium looks for the file of a member by `file`, or without one by `sid`.
  const isMember = (value: unknown): boolean => {
    if (!isRecord(value)) return false
    const { sid, file, on_node: node, ...more } = value
    if (Object.keys(more).length > 0 || (node ?? '_host') !== '_host') return false
    if (!isName(sid) || sid === '' || (file !== undefined && !isName(file))) return false
    members.add(sid)
    conversations.add(sid)
    if (typeof file === 'string' && file !== '') conversations.add(file)
    return true
  }
  const fits: Record<string, (value: unknown) => boolean> = {
    pwd: isFolder,
    workspace_overrides: isFolders,
    member_pwd_overrides: isFolders,
    member_workspace_overrides: (value) => isRecord(value) && Object.values(value).every(isFolders),
    // The word with which the user agrees to go on without a picture that is lost.
    image_repair_confirmation: isWord,
    member_image_repair_confirmations: (value) =>
      isRecord(value) && Object.values(value).every(isWord),
    // Only this computer.
    on_node: (value) => value === '_host',
    members: (value) => Array.isArray(value) && value.every(isMember)
  }
  if (body !== undefined && body !== null && !isRecord(body)) return refuse('Unsupported message.')
  const sent: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(isRecord(body) ? body : {})) {
    if (value === undefined || value === null) continue
    if (!Object.prototype.hasOwnProperty.call(fits, key) || !fits[key]!(value))
      return refuse('Unsupported message.', 404)
    sent[key] = value
  }
  for (const key of MEMBER_TABLES) {
    const table = sent[key]
    if (isRecord(table) && Object.keys(table).some((sid) => !members.has(sid)))
      return refuse('Unsupported message.', 404)
  }
  return { body: sent, folders, conversations: [...conversations] }
}
