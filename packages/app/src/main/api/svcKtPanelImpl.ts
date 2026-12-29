import { createHash, randomUUID } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { app, BrowserWindow, clipboard, dialog, shell, webContents } from 'electron'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import type { ServerStreaming } from '@shared/api/apiUtils/streaming'
import type {
  KtPanelEvent,
  KtPanelOpenReq,
  KtPanelPostReq,
  KtPanelSvc
} from '@shared/api/svcKtPanel'
import { getApiProfileLabels } from '@shared/config/apiProfileSelectors'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import { assertProfileNotRetired } from '@shared/llm'
import type {
  KtPanelGateway,
  KtPanelModel,
  KtPanelOptions,
  KtPanelTurn
} from '@magicpot/terrarium-core'
import type { AssistantRoute } from '../assistantRuntime/types'
import { getConfig } from '../config/config'
import { getUiLanguage, mainText } from '../i18n/mainText'
import { resolveKtModel } from '../kt/ktChatRequest'
import { ktPanelRoute, startKtPanelTurn } from '../kt/ktPanelTurn'
import type { KtPanelHost, KtPanelHostOptions } from '../ktPanel/extensionHost'
import type { KtPanelSite } from '../ktPanel/panelProtocol'
import type { KtPanelUi } from '../ktPanel/vscodeApi'
import { authorizeMagicAgentApprovalRenderer } from '../magicAgentRuntime/trustedRouteBinding'
import { normalizeAllowedExternalUrl } from '../utils/externalUrl'

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const NOT_AVAILABLE_ERROR = 'KohakuTerrarium is not available.'
const NO_PANEL_ERROR = 'This KohakuTerrarium panel is closed.'

type Turn = KtPanelTurn
type TurnInput = Omit<Parameters<typeof startKtPanelTurn>[0], 'prepareCanvas' | 'getRuntime'>

export type KtPanelDeps = {
  getConfig(): Config
  /** The folder of the panel's page and host, or null without KohakuTerrarium. */
  findExtension(): Promise<string | null>
  /** Reads the settings each time, so a changed model or key counts from the next message on. */
  loadProfiles(): Promise<(config: Config) => LLMAPIProfile[]>
  openGateway(options: KtPanelOptions): Promise<KtPanelGateway>
  openSite(options: { roots: string[]; key: string }): Promise<KtPanelSite>
  startHost(options: KtPanelHostOptions): Promise<KtPanelHost>
  startTurn(input: TurnInput): Promise<Turn>
  workDir(route: AssistantRoute): Promise<string>
  storageRoot(): string
  language(): string
  authorize(invocation: ServiceInvocationContext): void
  ui(
    invocation: ServiceInvocationContext,
    notify: KtPanelHostOptions['ui']['notify']
  ): KtPanelHostOptions['ui']
}

type Project = {
  gateway: Promise<KtPanelGateway>
  /** The window of the latest message. Every turn is checked against it. */
  invocation?: ServiceInvocationContext
  notify?: KtPanelHostOptions['ui']['notify']
}
type Panel = { project: Project; senderId: number; host: KtPanelHost }
/** What KohakuTerrarium would lose for good, asked about before it does. */
type Question = Parameters<NonNullable<KtPanelOptions['confirm']>>[0]

const isOn = (config: Config): boolean =>
  config.project_trace_config?.enable_agent_kohakuterrarium === true && !config.use_remote_llm

/** A name comes from KohakuTerrarium, maybe chosen by an agent: it stays one short line. */
const UNASKED_TEXT = {
  'does-not': 'ktPanel.unasked.doesNot',
  partly: 'ktPanel.unasked.partly',
  unknown: 'ktPanel.unasked.unknown',
  program: 'ktPanel.unasked.program'
} as const

function shownName(name: string): string {
  const line = [
    ...name
      // Line breaks and the marks that turn the reading direction could remake the question.
      .replace(/[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  ]
  if (line.length === 0) return mainText('ktPanel.deletePearl.untitled')
  return line.length > 80 ? `${line.slice(0, 80).join('')}…` : line.join('')
}

/** After a no, the same address is not asked about again for this long. */
const LINK_DECLINED_MS = 60_000
/** And no address at all for this long, so that the next question does not come at once. */
const LINK_PAUSE_MS = 3_000
/** This many noes within a minute, and no address is asked about for a minute. */
const LINK_DECLINES = 3
const LINK_SHOWN = 500
const LINK_LINE = 80
/** No name of a site is longer. */
const SITE_LONGEST = 253

/** In lines of its own: a message box does not wrap one long word everywhere. */
const inLines = (text: string): string =>
  (text.match(new RegExp(`.{1,${LINK_LINE}}`, 'g')) ?? []).join('\n')

/**
 * The red note of the page when a turn of the panel is stopped under a failure. The reason
 * itself is for the model and for the panel. What the user did themselves (refused, stopped,
 * closed) is said there and gets no note; the rest is said in the words of the user, without
 * what is said to the model and without names of the inside.
 */
const failureNotice = (reason: Error): string | undefined => {
  const { ktFailure } = reason as Error & { ktFailure?: string }
  if (ktFailure === 'denied' || ktFailure === 'not-submitted' || ktFailure === 'project-closed')
    return undefined
  if (ktFailure === 'maybe-submitted') return mainText('ktPanel.toast.maybeSubmitted')
  if (ktFailure === 'expired') return mainText('ktPanel.toast.expired')
  if (ktFailure === 'tool-limit') return mainText('ktPanel.toast.toolLimit')
  return mainText('ktPanel.toast.stopped')
}

/**
 * An address as the user is asked about it, and as it would be opened; null when it never is.
 * The parser leaves only printable ASCII of an address: the name of the site in punycode, so
 * that no look-alike passes for it, and whatever would turn or break the text encoded.
 */
export function ktPanelLink(
  value: string
): { url: string; site: string; shown: string; more: number } | null {
  let url: string
  try {
    url = normalizeAllowedExternalUrl(value)
  } catch {
    return null
  }
  const { host, username, password } = new URL(url)
  // What stands before an @ passes for the site.
  if (username || password || host.length > SITE_LONGEST) return null
  const shown = url.slice(0, LINK_SHOWN)
  // The site is shown whole: its end is what says whose it is.
  return { url, site: inLines(host), shown: inLines(shown), more: url.length - shown.length }
}

/**
 * Whether an address is one of the gateway that serves the panel. A browser cannot be let into it:
 * KohakuTerrarium's "open in the browser" for the screens of an extension names it.
 */
export function ktPanelOwnAddress(url: string, endpoint: string): boolean {
  try {
    const at = new URL(url)
    const own = new URL(endpoint)
    const here = [own.hostname, '127.0.0.1', 'localhost', '[::1]']
    return at.port === own.port && here.includes(at.hostname)
  } catch {
    return false
  }
}

/** Models KohakuTerrarium cannot use are left out, so that the page never offers them. */
export function ktPanelModels(profiles: readonly LLMAPIProfile[]): KtPanelModel[] {
  const labels = getApiProfileLabels([...profiles])
  const models: KtPanelModel[] = []
  for (const [index, profile] of profiles.entries()) {
    try {
      assertProfileNotRetired(profile)
      const { model, contextTokens } = resolveKtModel(profile)
      models.push({
        id: profile.id,
        label: labels[index] ?? model.model,
        route: model,
        contextTokens
      })
    } catch {
      // Not usable here. The settings page is where the user learns why.
    }
  }
  return models
}

async function findExtension(): Promise<string | null> {
  try {
    const { findKtInstallation } = await import('../kt/ktService')
    const { ktSourceRoot } = await findKtInstallation()
    const extensionDir = path.join(ktSourceRoot, 'extensions', 'vscode')
    for (const file of ['extension.cjs', 'bridge.js', path.join('page', 'index.html')])
      if (!(await stat(path.join(extensionDir, 'dist', file))).isFile()) return null
    return extensionDir
  } catch {
    return null
  }
}

const windowOf = (invocation: ServiceInvocationContext): BrowserWindow => {
  const sender =
    invocation.senderId === undefined ? undefined : webContents.fromId(invocation.senderId)
  const window = sender ? BrowserWindow.fromWebContents(sender) : null
  if (window === null || window.isDestroyed()) throw new Error(NO_PANEL_ERROR)
  return window
}

export const productionDeps = (): KtPanelDeps => ({
  getConfig,
  findExtension,
  loadProfiles: async () => (await import('./svcLLMProxyImpl')).agentConversationProfiles,
  openGateway: async (options) =>
    (await (await import('../kt/ktService')).getKtAgent()).openPanel(options),
  openSite: async (options) => (await import('../ktPanel/panelProtocol')).openKtPanelSite(options),
  startHost: async (options) =>
    (await import('../ktPanel/extensionHost')).startKtPanelHost(options),
  startTurn: async (input) => {
    const [{ prepareKtPanelCanvas }, { getAssistantRuntime }] = await Promise.all([
      import('./canvasAgentTools'),
      import('../assistantRuntime/runtime')
    ])
    return startKtPanelTurn({
      ...input,
      prepareCanvas: prepareKtPanelCanvas,
      getRuntime: getAssistantRuntime
    })
  },
  workDir: async (route) => (await import('../kt/ktDispatch')).resolveKtWorkDir(route),
  storageRoot: () => path.join(app.getPath('userData'), 'kt', 'panel'),
  language: getUiLanguage,
  authorize: authorizeMagicAgentApprovalRenderer,
  ui: (invocation, notify) => ({
    notify,
    confirm: async (message, actions) => {
      const buttons = [...actions, mainText('unsaved.cancel')]
      const { response } = await dialog.showMessageBox(windowOf(invocation), {
        type: 'question',
        message,
        buttons,
        cancelId: actions.length,
        defaultId: actions.length,
        noLink: true
      })
      return actions[response]
    },
    openExternal: async (url) => {
      await shell.openExternal(normalizeAllowedExternalUrl(url))
      return true
    },
    writeClipboard: async (text) => clipboard.writeText(text),
    saveFile: async (name) => {
      const { canceled, filePath } = await dialog.showSaveDialog(windowOf(invocation), {
        defaultPath: path.basename(name)
      })
      return canceled || !filePath ? undefined : filePath
    },
    openFile: async (filePath) => (await shell.openPath(filePath)) === ''
  })
})

/** The Agent panel as KohakuTerrarium's own page, for one project at a time. */
export class KtPanelSvcImpl implements KtPanelSvc {
  private readonly deps: KtPanelDeps
  private readonly projects = new Map<string, Project>()
  private readonly panels = new Map<string, Panel>()
  /** The questions that stand on the screen now. */
  private readonly asking = new Set<string>()
  /** Settles when the last question about an agent of a project has been answered. */
  private readonly agentQuestions = new Map<string, Promise<void>>()
  /** Whether a link is asked about now, and until when those the user declined stay refused. */
  private askingLink = false
  /** When each project was last told that an extension's screens cannot be shown. */
  private readonly ownScreensSaid = new Map<string, number>()
  private readonly declinedLinks = new Map<string, number>()
  /** When the user last said no in a project, within a minute of each other. */
  private readonly linkNoes = new Map<string, number[]>()

  constructor(deps: KtPanelDeps = productionDeps()) {
    this.deps = deps
  }

  status = async (): Promise<{ available: boolean; newPanel: boolean }> => {
    const newPanel = (await this.deps.findExtension()) !== null
    return { available: newPanel && isOn(this.deps.getConfig()), newPanel }
  }

  open = async (
    req: KtPanelOpenReq,
    resp: ServerStreaming<KtPanelEvent>,
    invocation?: ServiceInvocationContext
  ): Promise<void> => {
    const { deps } = this
    if (invocation?.senderId === undefined) throw new Error(NOT_AVAILABLE_ERROR)
    deps.authorize(invocation)
    if (typeof req?.projectId !== 'string' || !PROJECT_ID.test(req.projectId))
      throw new Error('A project is required for KohakuTerrarium.')
    const extensionDir = isOn(deps.getConfig()) ? await deps.findExtension() : null
    if (extensionDir === null) throw new Error(NOT_AVAILABLE_ERROR)

    let closed = resp.abortReceiver?.isAborted() ?? false
    const untilClosed = new Promise<void>((resolve) => {
      resp.abortReceiver?.onAbort(() => {
        closed = true
        resolve()
      })
    })
    const emit = (event: KtPanelEvent): void => {
      if (!closed) resp.onData(event)
    }
    const notify: KtPanelHostOptions['ui']['notify'] = (level, text) =>
      emit({ type: 'notice', level, text })

    const project = this.openProject(req.projectId)
    const gateway = await project.gateway
    const workDir = await deps.workDir(ktPanelRoute(req.projectId))
    const storageDir = path.join(
      deps.storageRoot(),
      createHash('sha256').update(req.projectId).digest('hex').slice(0, 32)
    )
    await mkdir(storageDir, { recursive: true })
    if (closed) return

    const panelId = randomUUID()
    // Not the folders themselves: they also hold sources and which conversations were open.
    const site = await deps.openSite({
      // The same address each time, so that the page finds its own settings again.
      key: req.projectId,
      roots: [
        path.join(extensionDir, 'dist'),
        path.join(extensionDir, 'media'),
        path.join(storageDir, 'media')
      ]
    })
    let host: KtPanelHost | undefined
    try {
      const ui = deps.ui(invocation, notify)
      host = await deps.startHost({
        extensionDir,
        storageDir,
        gateway,
        workDir,
        language: deps.language(),
        theme: req.theme,
        asset: site.asset,
        assetSource: site.assetSource,
        post: (message) => emit({ type: 'message', message }),
        setHtml: site.setHtml,
        ui: {
          ...ui,
          openExternal: (url) => {
            if (!ktPanelOwnAddress(url, gateway.endpoint))
              return this.openLink(req.projectId, ui, url, () => !closed && isOn(deps.getConfig()))
            this.sayOwnScreens(req.projectId, ui)
            return Promise.resolve(false)
          }
        }
      })
      if (closed) return
      site.setHtml(host.html)
      this.panels.set(panelId, { project, senderId: invocation.senderId, host })
      project.invocation = invocation
      project.notify = notify
      emit({ type: 'opened', panelId, url: site.url })
      await untilClosed
    } finally {
      this.panels.delete(panelId)
      if (project.notify === notify) project.notify = undefined
      try {
        await host?.dispose()
      } finally {
        site.close()
      }
    }
  }

  post = async (
    req: KtPanelPostReq,
    invocation?: ServiceInvocationContext
  ): Promise<Record<string, never>> => {
    const panel = this.panels.get(req?.panelId)
    if (!invocation || panel === undefined || panel.senderId !== invocation.senderId)
      throw new Error(NO_PANEL_ERROR)
    this.deps.authorize(invocation)
    panel.project.invocation = invocation
    panel.host.receive(req.message)
    return {}
  }

  /**
   * MagicPot's own question, in a window of the main process: neither the page nor an app in it
   * can answer. Anything but a clear yes of the user, with the panel still open, is a no.
   */
  private async confirmDelete(
    projectId: string,
    project: Project,
    question: Question
  ): Promise<boolean> {
    const { invocation } = project
    if (invocation === undefined) return false
    const stillThere = (): boolean =>
      isOn(this.deps.getConfig()) &&
      [...this.panels.values()].some(
        (panel) => panel.project === project && panel.senderId === invocation.senderId
      )
    // Two pearls may share a name: while one question stands, a second is refused, never
    // answered with the first one's answer. An agent is told apart by its conversation and itself,
    // not by its name, and its question waits for the one before: a no would remove a new agent.
    const about = question.kind === 'delete-pearl' ? question.name : question.key
    const key = `${projectId}\n${question.kind}\n${about}`
    if (!stillThere() || this.asking.has(key)) return false
    this.asking.add(key)
    let done: () => void = () => undefined
    try {
      if (question.kind === 'unasked-agent') {
        const before = this.agentQuestions.get(projectId)
        this.agentQuestions.set(projectId, new Promise<void>((resolve) => (done = resolve)))
        await before
        // The panel may have been closed while the question waited.
        if (!stillThere()) return false
      }
      const [yes, message] =
        question.kind === 'delete-pearl'
          ? [
              mainText('ktPanel.deletePearl.confirm'),
              mainText('ktPanel.deletePearl.message', { name: shownName(question.name) })
            ]
          : [
              mainText('ktPanel.unasked.use'),
              mainText(
                question.tools === undefined ? UNASKED_TEXT[question.why] : 'ktPanel.unasked.tools',
                {
                  name: shownName(question.name),
                  from: shownName(question.from),
                  program: question.program ?? '',
                  tools: question.tools ?? ''
                }
              ) +
                (question.closes ? `\n${mainText('ktPanel.unasked.closes')}` : '') +
                (question.gem ? `\n${mainText('ktPanel.unasked.gem')}` : '')
            ]
      const ui = this.deps.ui(invocation, () => undefined)
      // The dialog has Cancel beside it, which is what Enter and Escape press.
      const answer = await ui.confirm(message, [yes], true)
      return answer === yes && stillThere()
    } catch (error) {
      console.error('[KtPanel]', error)
      return false
    } finally {
      done()
      this.asking.delete(key)
    }
  }

  /**
   * The page, and any app in it, can ask for an address without a click, with what it read in
   * it. So the user is asked first, one address at a time: another that comes meanwhile is
   * dropped, not queued. A page that keeps asking after a no is not heard for a while, so that
   * the user can close it.
   */
  private async openLink(
    projectId: string,
    ui: KtPanelUi,
    value: string,
    stillThere: () => boolean
  ): Promise<boolean> {
    const link = ktPanelLink(value)
    const now = Date.now()
    for (const [url, until] of this.declinedLinks) if (until <= now) this.declinedLinks.delete(url)
    const noes = this.linkNoes.get(projectId) ?? []
    const quiet = noes.length >= LINK_DECLINES ? LINK_DECLINED_MS : LINK_PAUSE_MS
    if (noes.length > 0 && now - noes.at(-1)! < quiet) return false
    if (!link || !stillThere() || this.askingLink || this.declinedLinks.has(link.url)) return false
    this.askingLink = true
    try {
      const open = mainText('ktPanel.openLink.confirm')
      const rest = link.more
        ? `\n${mainText('ktPanel.openLink.more', { count: String(link.more) })}`
        : ''
      const message = mainText('ktPanel.openLink.message', {
        site: link.site,
        address: `${link.shown}${rest}`
      })
      const answer = await ui.confirm(message, [open], true)
      if (answer !== open) {
        const said = Date.now()
        this.declinedLinks.set(link.url, said + LINK_DECLINED_MS)
        const recent = noes.filter((time) => said - time < LINK_DECLINED_MS)
        this.linkNoes.set(projectId, [...recent, said])
        // Said once, as the pause starts: what is refused during it says nothing more.
        if (recent.length + 1 >= LINK_DECLINES)
          ui.notify('info', mainText('ktPanel.openLink.paused'))
        return false
      }
      return stillThere() && (await ui.openExternal(link.url))
    } catch (error) {
      console.error('[KtPanel]', error)
      return false
    } finally {
      this.askingLink = false
    }
  }

  /** Once in a while: the page can ask for this as often as it likes. */
  private sayOwnScreens(projectId: string, ui: KtPanelUi): void {
    const now = Date.now()
    if (now - (this.ownScreensSaid.get(projectId) ?? -LINK_PAUSE_MS) < LINK_PAUSE_MS) return
    this.ownScreensSaid.set(projectId, now)
    ui.notify('info', mainText('ktPanel.openLink.ownScreens'))
  }

  /** Outlives the panel, so that a turn is not cut off when the panel is hidden. */
  private openProject(projectId: string): Project {
    const existing = this.projects.get(projectId)
    if (existing !== undefined) return existing
    const { deps } = this
    const project: Project = {
      gateway: deps.loadProfiles().then((profiles) =>
        deps.openGateway({
          confirm: (question) => this.confirmDelete(projectId, project, question),
          workDir: () => deps.workDir(ktPanelRoute(projectId)),
          onProblem: (error) => console.error('[KtPanel]', error),
          language: deps.language(),
          models: () => ktPanelModels(profiles(deps.getConfig())),
          beginTurn: async (conversationId, stop, lock) => {
            const { invocation } = project
            if (!isOn(deps.getConfig())) throw new Error(NOT_AVAILABLE_ERROR)
            if (invocation === undefined) throw new Error(NO_PANEL_ERROR)
            return deps.startTurn({
              projectId,
              conversationId,
              invocation,
              stop: (reason) => {
                const notice = failureNotice(reason)
                if (notice !== undefined) project.notify?.('error', notice)
                stop(reason)
              },
              lock: {
                held: lock.held,
                failed: (reason) => {
                  const notice = failureNotice(reason)
                  if (notice !== undefined) project.notify?.('error', notice)
                  lock.failed(reason)
                }
              },
              language: deps.language()
            })
          }
        })
      )
    }
    this.projects.set(projectId, project)
    project.gateway.catch(() => {
      if (this.projects.get(projectId) === project) this.projects.delete(projectId)
    })
    return project
  }
}
