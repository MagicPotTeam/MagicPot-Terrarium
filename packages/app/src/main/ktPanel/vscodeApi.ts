/**
 * What the KohakuTerrarium extension finds as the `vscode` module: the parts of the API it uses,
 * for a window that has one view and no editor.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export type KtPanelUi = {
  confirm(message: string, actions: string[], modal: boolean): Promise<string | undefined>
  notify(level: 'info' | 'error', message: string): void
  openExternal(url: string): Promise<boolean>
  /** Not used by extension 3.0.0: its page copies by itself. */
  writeClipboard(text: string): Promise<void>
  saveFile(name: string): Promise<string | undefined>
  /** Opens a document or picture in the system's program for it; false when it did not. */
  openFile?(filePath: string): Promise<boolean>
}

type Options = {
  language: string
  workDir: string
  /** The texts of the extension in `language`, by their English words. */
  texts: Record<string, string>
  /** `kohakuterrarium.*` settings. */
  settings: Record<string, unknown>
  ui: KtPanelUi
  isClosed(): boolean
}

export type KtPanelViewProvider = { resolveWebviewView(view: unknown): void }

const VIEW = 'kohakuterrarium.chat'
// Only these go to the system's program: code, web pages and programs would run or act when
// opened. The page shows every other file itself.
const DOCUMENTS = new Set(
  '.bmp .docx .gif .jpeg .jpg .log .md .odp .ods .odt .pdf .png .pptx .tif .tiff .txt .webp .xlsx'.split(
    ' '
  )
)

// A missing API must remain visible when the upstream extension starts using it.
export function surface<T extends object>(name: string, value: T): T {
  return new Proxy(value, {
    get(target, key, receiver) {
      if (typeof key === 'symbol' || Reflect.has(target, key)) {
        return Reflect.get(target, key, receiver)
      }
      throw new Error(`KT panel does not support ${name}.${key}`)
    }
  })
}

export class PanelUri {
  constructor(private readonly value: URL) {}
  get scheme(): string {
    return this.value.protocol.slice(0, -1)
  }
  get fsPath(): string {
    return fileURLToPath(this.value)
  }
  toString(): string {
    return this.value.href
  }
  static file(filePath: string): PanelUri {
    return new PanelUri(pathToFileURL(path.resolve(filePath)))
  }
  static parse(value: string): PanelUri {
    return new PanelUri(new URL(value))
  }
  static joinPath(base: PanelUri, ...parts: string[]): PanelUri {
    return PanelUri.file(path.join(base.fsPath, ...parts))
  }
}

class Range {
  constructor(
    readonly startLine: number,
    readonly startCharacter: number,
    readonly endLine: number,
    readonly endCharacter: number
  ) {}
}
class EventEmitter {
  private readonly listeners = new Set<(value: unknown) => void>()
  event = (listener: (value: unknown) => void): { dispose(): void } => {
    this.listeners.add(listener)
    return { dispose: () => void this.listeners.delete(listener) }
  }
  fire(value?: unknown): void {
    for (const listener of this.listeners) listener(value)
  }
  dispose(): void {
    this.listeners.clear()
  }
}
class ThemeColor {
  constructor(readonly id: string) {}
}
class MarkdownString {
  constructor(readonly value: string) {}
}

const nothing = { dispose: (): undefined => undefined }
// Events of an editor: there is none, so they never happen.
const never = (): typeof nothing => nothing

const isOnAnotherComputer = (filePath: string): boolean =>
  /^[\\/]{2}/.test(path.normalize(filePath))

// A link may point at a link: this many are followed before the path is given up.
const MAX_LINKS = 40

/**
 * Where `filePath` ends once every link on it is followed, read from the links alone: `lstat`
 * looks at a path without going through it, and `readlink` reads the link's own text, so the
 * computer a link points at is never asked. `realpath` would ask it, which for a share of
 * another computer sends it the user's credentials. The path is made absolute and plain first,
 * since `lstat` of a path with a link in its middle follows that link. `lookAt` sees every path
 * before anything is read below it, and what it throws is thrown as is. An error of `lstat`, a
 * missing file for one, is thrown as is too.
 */
export async function ktPanelLinkEnd(
  filePath: string,
  lookAt: (at: string) => void,
  io: Pick<typeof fs, 'lstat' | 'readlink'> = fs
): Promise<string> {
  let followed = 0
  walk: for (let current = path.resolve(filePath); ;) {
    lookAt(current)
    const { root } = path.parse(current)
    const segments = current.slice(root.length).split(path.sep).filter(Boolean)
    let at = root
    for (const [index, segment] of segments.entries()) {
      at = path.join(at, segment)
      if (!(await io.lstat(at)).isSymbolicLink()) continue
      if (++followed > MAX_LINKS) throw new Error('KT panel file is out of reach')
      const target = path.resolve(path.dirname(at), await io.readlink(at))
      current = path.join(target, ...segments.slice(index + 1))
      continue walk
    }
    return current
  }
}

export function createVsCode(options: Options) {
  const { ui, isClosed, workDir } = options
  const commands = new Map<string, (...args: unknown[]) => unknown>()
  let provider: KtPanelViewProvider | undefined
  const fixedConnection = (): never => {
    throw new Error('The KT panel connection is managed by MagicPot')
  }
  const messageBox = async (level: 'info' | 'error', message: string, ...args: unknown[]) => {
    if (isClosed()) return undefined
    const actions = args.filter((arg): arg is string => typeof arg === 'string')
    const modal = args.some(
      (arg) => typeof arg === 'object' && arg !== null && 'modal' in arg && arg.modal === true
    )
    if (!actions.length) {
      ui.notify(level, message)
      return undefined
    }
    const chosen = await ui.confirm(message, actions, modal)
    return !isClosed() && actions.includes(chosen ?? '') ? chosen : undefined
  }
  // Asking for a file of another computer already sends it the user's Windows credentials, so
  // only the project's own share is reached.
  const reachable = (filePath: string): string => {
    const below = path.relative(workDir, filePath)
    const inProject =
      !path.isAbsolute(below) && below !== '..' && !below.startsWith(`..${path.sep}`)
    if (isOnAnotherComputer(filePath) && !inProject)
      throw new Error('KT panel file is out of reach')
    return filePath
  }
  const openDocument = async (uri: PanelUri): Promise<void> => {
    const filePath = reachable(uri.fsPath)
    // A colon after the drive names another stream of a file, on the path and on a link's end.
    const end = filePath.slice(2).includes(':')
      ? undefined
      : await ktPanelLinkEnd(filePath, reachable)
    // Only the name on disk is wanted here, not the links: `end` has none left and was reached
    // through `reachable`, so this asks no other computer. A short name like MACRO~1.DOC must not
    // pass the list below for a `.docm`.
    const real =
      end === undefined || end.slice(2).includes(':') ? undefined : await fs.realpath(end)
    const opens = real !== undefined && DOCUMENTS.has(path.extname(real).toLowerCase())
    // The extension takes a failure as "not opened", and the page then shows the file itself.
    if (!opens || isClosed() || !(await ui.openFile?.(real)))
      throw new Error('MagicPot has no editor for this file')
  }

  const vscode = surface('vscode', {
    Uri: PanelUri,
    Range,
    EventEmitter,
    ThemeColor,
    MarkdownString,
    ViewColumn: surface('ViewColumn', { Active: -1, Beside: -2, One: 1, Two: 2 }),
    FileType: surface('FileType', { File: 1, Directory: 2 }),
    StatusBarAlignment: surface('StatusBarAlignment', { Right: 2 }),
    CodeActionKind: surface('CodeActionKind', { QuickFix: 'quickfix' }),
    l10n: surface('l10n', {
      t: (message: string, ...values: unknown[]) =>
        (options.texts[message] ?? message).replace(/\{(\d+)\}/g, (all, index) =>
          Number(index) < values.length ? String(values[Number(index)]) : all
        )
    }),
    env: surface('env', {
      language: options.language,
      remoteName: undefined,
      openExternal: async (uri: PanelUri) => !isClosed() && ui.openExternal(uri.toString())
    }),
    workspace: surface('workspace', {
      workspaceFolders: [{ uri: PanelUri.file(workDir), name: path.basename(workDir), index: 0 }],
      getConfiguration: (section: string) => {
        if (section !== 'kohakuterrarium')
          throw new Error(`KT panel does not support configuration ${section}`)
        return surface('configuration', {
          get: (key: string) => {
            if (!(key in options.settings))
              throw new Error(`KT panel does not support configuration ${key}`)
            return options.settings[key]
          }
        })
      },
      fs: surface('workspace.fs', {
        stat: async (uri: PanelUri) => ({
          type: (await fs.stat(await ktPanelLinkEnd(uri.fsPath, reachable))).isDirectory() ? 2 : 1
        }),
        writeFile: async (uri: PanelUri, data: Uint8Array) => {
          if (!isClosed()) await fs.writeFile(uri.fsPath, data)
        }
      }),
      onDidChangeTextDocument: never,
      onDidSaveTextDocument: never,
      registerTextDocumentContentProvider: never
    }),
    languages: surface('languages', {
      registerCodeActionsProvider: never,
      registerCodeLensProvider: never
    }),
    commands: surface('commands', {
      registerCommand: (id: string, callback: (...args: unknown[]) => unknown) => {
        commands.set(id, callback)
        return { dispose: () => void commands.delete(id) }
      },
      executeCommand: async (id: string, ...args: unknown[]) => {
        if (isClosed() || id === `${VIEW}.focus`) return undefined
        if (id === 'vscode.open') return openDocument(args[0] as PanelUri)
        const command = commands.get(id)
        if (!command) throw new Error(`KT panel does not support command ${id}`)
        return command(...args)
      }
    }),
    window: surface('window', {
      registerWebviewViewProvider(id: string, value: KtPanelViewProvider) {
        if (id !== VIEW || provider) throw new Error(`KT panel does not support view ${id}`)
        provider = value
        return nothing
      },
      showInformationMessage: (message: string, ...args: unknown[]) =>
        messageBox('info', message, ...args),
      showWarningMessage: (message: string, ...args: unknown[]) =>
        messageBox('info', message, ...args),
      showErrorMessage: (message: string, ...args: unknown[]) =>
        messageBox('error', message, ...args),
      showInputBox: fixedConnection,
      showQuickPick: fixedConnection,
      showSaveDialog: async ({ defaultUri }: { defaultUri: PanelUri }) => {
        if (isClosed()) return undefined
        const target = await ui.saveFile(path.basename(defaultUri.fsPath))
        return target && !isClosed() ? PanelUri.file(target) : undefined
      },
      // A tab of its own, for an app of a creature. The app stays in the page.
      createWebviewPanel: () => {
        if (!isClosed()) ui.notify('info', 'MagicPot cannot open this in a tab of its own.')
        return { webview: {} }
      },
      // The panel is on screen as long as it lives, so the extension never calls for attention.
      state: { focused: true },
      createStatusBarItem: () => ({ show: () => undefined, dispose: nothing.dispose }),
      createTextEditorDecorationType: never,
      activeTextEditor: undefined,
      visibleTextEditors: [],
      onDidChangeActiveTextEditor: never,
      onDidChangeTextEditorSelection: never,
      onDidChangeVisibleTextEditors: never
    })
  })
  return { vscode, view: () => provider }
}
