import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstat, realpath, stat } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WebSocketServer, type WebSocket } from 'ws'
import type { KtCanvasCall } from './ktCanvasServer'
import {
  createKtTransport,
  type KtTransport,
  type KtTransportResponse,
  type KtTransportSocket
} from './ktClient'
import type { KtModelProfiles } from './ktModelProfiles'
import type { KtModelRoute } from './ktModelRelay'
import {
  ktPanelShadowing,
  KT_PANEL_SETUP_DONE,
  KtPanelRefusal,
  ktPanelAddressee,
  ktPanelAgentBody,
  ktPanelBroughtByPackage,
  ktPanelInstallBody,
  ktPanelProgramOf,
  ktPanelSwitchBody,
  ktPanelUninstallBody,
  ktPanelWithoutSecrets,
  ktPanelChangeFrame,
  ktPanelChannelBody,
  ktPanelContent,
  ktPanelNoInlineConfig,
  ktPanelPlainNames,
  ktPanelCommandBody,
  ktPanelCreateBody,
  ktPanelDiagnostics,
  ktPanelEditBody,
  ktPanelFrame,
  ktPanelGemBody,
  ktPanelExtensions,
  ktPanelInputBody,
  ktPanelListsNotes,
  ktPanelNamesNoOtherProject,
  ktPanelNoVariable,
  ktPanelNamedFiles,
  ktPanelSaveName,
  ktStrip,
  ktPanelInterruptBody,
  ktPanelInventory,
  ktPanelMcpChanges,
  ktPanelMcpList,
  ktPanelMcpServer,
  ktPanelMcpText,
  ktPanelMcpUsage,
  ktPanelModelName,
  ktPanelModelOf,
  ktPanelModels,
  ktPanelNames,
  ktPanelNewName,
  ktPanelNotRun,
  ktPanelPearlBody,
  ktPanelPrefs,
  ktPanelRegenerateBody,
  ktPanelGoOnBody,
  ktPanelGoOnAllBody,
  ktPanelResumeBody,
  ktPanelRoute,
  ktPanelSocketRoute,
  ktPanelTerminalInput,
  ktPanelTerminalOutput,
  ktPanelTransitionBody,
  ktPanelTriggerBody,
  ktPanelTyped,
  ktPanelAddsTimer,
  ktPanelSetsToWork,
  ktPanelUse,
  ktPanelWatchFrame,
  withKtPanelModelNames,
  type KtPanelRoute,
  type KtPanelTeamRoute
} from './ktPanelPolicy'
import { ktPluginRefusalSaid } from './ktPluginGuard'
import {
  KT_PANEL_ENV_SECRET,
  KT_PANEL_NO_JOIN_ONE,
  KT_PANEL_NO_SPAWN,
  KT_PANEL_FORMER_NOTES,
  KT_PANEL_ONE_AGENT,
  ktPanelSaid
} from './ktPanelWords'
import { readKtPanelAgents, writeKtPanelAgents } from './ktPanelPrograms'
import { createKtPanelTurns, type KtPanelLock } from './ktPanelTurns'
import { createKtPanelStops, type KtPanelStopCode, type KtPanelStops } from './ktPanelStops'
import {
  ktPanelStopFrame,
  ktPanelStopHistory,
  ktPanelStoppedCall,
  ktPanelLastEvent,
  ktPanelNewStop
} from './ktPanelStopView'
import {
  createKtPanelUnaskedGate,
  KT_PANEL_PROGRAM_NAMES,
  ktPanelAgentFrom,
  ktPanelToolList,
  ktPanelUnasked,
  ktPanelUnaskedReach,
  ktPanelUnaskedSaid,
  ktPanelSwitchedSaid,
  ktPanelUnaskedTools,
  ktPanelNotClosedSaid,
  ktPanelNotRemovedSaid,
  ktPanelNotOpenedSaid,
  ktPanelGemTemplateSaid,
  ktPanelNotLookedIntoSaid,
  ktPanelTasksLaterSaid,
  ktPanelTasksUnreadSaid,
  ktPanelUnstoppedSaid,
  type KtPanelUnaskedAgent,
  type KtPanelUnaskedWhy
} from './ktPanelUnasked'
import { pickKtLoopbackPort } from './ktProcess'
import type { KtRunning } from './ktRuntime'
import { ktCopySentFile, ktSentFolder } from './ktSentFiles'

export type KtPanelModel = {
  id: string
  label: string
  route: KtModelRoute
  contextTokens: number
}

export type KtPanelTurn = {
  callTool: KtCanvasCall
  toolStarted(jobId: string): void
  finish(): void
  /** True while a canvas call that acts has begun and not returned. */
  acting?(): boolean
  /** What a canvas call is told that the end of the turn cuts off. */
  cutOffSaid?(callSignal: AbortSignal): string | undefined
}

export type KtPanelOptions = {
  workDir(): Promise<string>
  /** Read afresh whenever models are needed. The first model is the default. */
  models(): KtPanelModel[]
  /** Throws to refuse a turn. The callback stops an admitted turn. */
  beginTurn(
    creatureId: string,
    stop: (reason: Error) => void,
    lock: KtPanelLock
  ): Promise<KtPanelTurn>
  /** What went wrong, for the log. The page is only told what the user can act on. */
  onProblem?(error: unknown): void
  /** The language of MagicPot, for what the page is told before it has said its own. */
  language?: string
  /** Asks the user in MagicPot itself. The page cannot answer it. */
  confirm?(
    question:
      | { kind: 'delete-pearl'; name: string }
      | {
          kind: 'unasked-agent'
          /** The conversation and the agent, or the program: one question stands for each. */
          key: string
          name: string
          from: string
          why: KtPanelUnaskedWhy
          program?: string
          /** As the sentence says them. */
          tools?: string
          /** A no closes the conversation, which was about to be opened. */
          closes?: true
          /** Asked as a Gem is made: after a no it is kept and does not run. */
          gem?: true
        }
  ): Promise<boolean>
}

export type KtPanelGateway = {
  endpoint: string
  token: string
  creaturePath: string
  close(): Promise<void>
}

type GatewayDeps = {
  /** Starts KohakuTerrarium when it is not running. */
  ensure(): Promise<KtRunning>
  profiles: Pick<KtModelProfiles, 'set'>
  options: KtPanelOptions
  /** The id of the model chosen for a conversation. */
  chosen: Map<string, string>
  stopGraceMs?: number
  /** Where the interruptions of MagicPot are written down; kept in memory without. */
  stops?: KtPanelStops
}

/** How long an interruption of MagicPot is taken to be the one that is told of. */
const OWN_STOP_MS = 5000
/** How long the history is waited for before an interruption goes out. */
const HISTORY_WAIT_MS = 500
/** How long a page waits for an interruption to be noted before it gets the history. */
const WRITTEN_WAIT_MS = 1000
/** Events of the newest page of a history: to see where it ends, and to find what was just added. */
const LAST_EVENTS = 5
const NEW_EVENTS = 50
/** How many messages of the page are remembered as having arrived. */
const ARRIVED_LIMIT = 500

type Conversation = {
  sessionId: string
  creatureId: string
  /** The page sorts what it is told by this name. */
  name?: string
  /** MagicPot's own agent: the only one that gets turns of MagicPot, and with them the canvas. */
  own: boolean
  /** KohakuTerrarium did not say yet, so it is asked again at the next use. */
  unsure?: boolean
  /** Runs on the user's account of a program: its model and its way to it are left alone. */
  program?: boolean
  contextTokens: number
  watcher?: KtTransportSocket
}

type Entry = { value?: Conversation; ready: Promise<Conversation> }

/** What belongs to one run of KohakuTerrarium. */
/** The commands that a run of KohakuTerrarium must not be let run. */
const leftOut = (from: Run): ReadonlySet<string> =>
  new Set(from.running.spawnJoins ? [] : ['spawn'])

/** Run from its source KohakuTerrarium knows no version of its own: the source says it. */
const versionSaid = (from: Run, said: string): string =>
  said === 'unknown' ? (from.running.sourceVersion ?? said) : said

type Run = {
  running: KtRunning
  transport: KtTransport
  conversations: Map<string, Entry>
  /** Sessions known to be of this project. */
  own: Set<string>
  /** Rows of the list of open conversations that the page was shown. */
  rows: Set<string>
  /** Sessions known to be of another project, whose news are not looked into again. */
  foreign: Set<string>
  /** Creatures found to be MagicPot's own agent. */
  magicPots: Set<string>
  /** Creatures of this project that run on the user's account of a program. */
  programs: Set<string>
  /** Creatures that a stop took scheduled tasks from, until they are loaded running again. */
  tasksAway: Set<string>
  /** Settles when what was written down about this project has been read. */
  loaded: Promise<void>
  /** It could not be read, and is tried again when it is next needed. */
  unread?: boolean
  /** Tells of all agents: who joins, and whose turn begins and ends. */
  graph?: KtTransportSocket
}

const MAX_BODY_BYTES = 64 * 1024 * 1024
/** A file that the page puts aside is held in memory on its way, like a message. */
const MAX_UPLOAD_BYTES = MAX_BODY_BYTES
/** The most saved conversations that KohakuTerrarium gives at once (`MAX_LIST_LIMIT`). */
const SAVED_PAGE = 500
/** Parts of a file, as a player asks for them. */
const RANGE = /^bytes=(\d+-\d*|-\d+)(, ?(\d+-\d*|-\d+))*$/
/** Saved conversations of all projects that are looked through for those of this one. */
const MOST_SAVED = 20_000
/** Projects with an install of a picked file under way, in any of their panels. */
const installingFiles = new Set<string>()
/** Before the id of a Gem, under which its model is kept. */
const GEM = 'gem:'
/** The model that an agent starts with until it is given its own. */
const FIRST_MODEL = 'magicpot/agent'
/** MagicPot's own agent in the list to start one from. The gateway puts in where it is. */
const OWN_AGENT = {
  name: 'MagicPot Agent',
  path: 'magicpot',
  description: 'The agent built into MagicPot.'
}
const MAX_LISTEN_ATTEMPTS = 5
const WATCH_AGAIN_MS = 1000
/** How long, and how often, a session that is being put together is asked what it was made of. */
const META_WAIT_MS = 5000
const META_ASK_MS = 250
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*_[0-9a-f]{8}$/
const NO_MODEL = 'No model is set up in MagicPot that KohakuTerrarium can use.'
const NO_GATE = 'KohakuTerrarium is not asking before it uses tools, so nothing was sent.'
const FAILED = 'KohakuTerrarium could not do this.'
const NOT_OPEN = 'This conversation is not open in this project.'
/** Said instead where not every saved conversation could be looked at. */
const NOT_OPEN_OLDER =
  'This conversation is not open in this project. Only the newest 20000 saved conversations of all projects are looked through.'
const OLDER_NOT_LISTED =
  'Only the newest 20000 saved conversations of all projects are looked through, so older ones are not listed.'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The same folder, also when one names a mapped drive and the other the share behind it. */
async function samePlace(one: unknown, other: string): Promise<boolean> {
  if (typeof one !== 'string' || one === '') return false
  const plain = (place: string): string =>
    process.platform === 'win32' ? path.resolve(place).toLowerCase() : path.resolve(place)
  if (plain(one) === plain(other)) return true
  try {
    const [a, b] = await Promise.all([one, other].map((place) => stat(place, { bigint: true })))
    return a!.ino !== 0n && a!.ino === b!.ino && a!.dev === b!.dev
  } catch {
    return false
  }
}

/** `\\host\share` of a path of the network or of a device, and nothing for any other. */
const shareOf = (place: string): string =>
  place.startsWith('\\\\') ? place.split('\\').slice(0, 4).join('\\').toLowerCase() : ''

/**
 * Whether `target` may be looked at. Merely looking at a path of the network makes Windows log in
 * to that computer, so only the share that the folder of the project is on passes, under the
 * name that was given for the folder or the one behind it (a mapped drive).
 */
async function mayLookAt(target: string, root: string): Promise<boolean> {
  const share = shareOf(path.resolve(target))
  if (share === '' || share === shareOf(path.resolve(root))) return true
  return share === shareOf(await realpath(root).catch(() => ''))
}

/** Whether `target` really is in `root`, wherever links lead. */
async function insidePlace(target: string, root: string): Promise<boolean> {
  if (!(await mayLookAt(target, root))) return false
  let at: string
  try {
    at = await realpath(target)
  } catch {
    return false
  }
  for (;;) {
    if (await samePlace(at, root)) return true
    if (path.dirname(at) === at) return false
    at = path.dirname(at)
  }
}

/**
 * Whether something that works in `place` is of the project in `workDir`: the folder itself or one
 * in it. A link in the project that leads elsewhere does not make another folder its own.
 */
async function ofProject(place: unknown, workDir: string): Promise<boolean> {
  if (await samePlace(place, workDir)) return true
  if (typeof place !== 'string' || !path.isAbsolute(place)) return false
  const under = (root: string): boolean => {
    const rest = path.relative(root, place)
    // Out of `root` only by a step up: a folder may well be called `..drafts`.
    const up = rest === '..' || rest.startsWith(`..${path.sep}`)
    return rest !== '' && !up && !path.isAbsolute(rest)
  }
  // By its spelling first, so that the many places of other projects are not looked at.
  if (!under(workDir) && !under(await realpath(workDir).catch(() => workDir))) return false
  return insidePlace(place, workDir)
}

/**
 * Whether something may be made or changed at `target`: it, or the closest folder above it that
 * exists, is really in `root`.
 */
async function writableIn(target: string, root: string): Promise<boolean> {
  if (!(await mayLookAt(target, root))) return false
  for (let at = target; ; at = path.dirname(at)) {
    const there = await lstat(at).then(
      () => true,
      () => false
    )
    if (there) return insidePlace(at, root)
    if (path.dirname(at) === at) return false
  }
}

/** Without what a listing of files names that leads out of `root`. */
async function onlyInside(value: unknown, root: string): Promise<unknown> {
  if (Array.isArray(value)) {
    const kept: unknown[] = []
    for (const item of value) {
      const named = isRecord(item) ? item.path : item
      if (typeof named === 'string' && path.isAbsolute(named)) {
        // Only a link can lead elsewhere, so only those need a second look.
        const link = await lstat(named).then(
          (found) => found.isSymbolicLink(),
          () => true
        )
        if (link && !(await insidePlace(named, root))) continue
      }
      kept.push(await onlyInside(item, root))
    }
    return kept
  }
  if (!isRecord(value)) return value
  const entries: [string, unknown][] = []
  for (const [key, item] of Object.entries(value)) entries.push([key, await onlyInside(item, root)])
  return Object.fromEntries(entries)
}

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.headersSent) return
  const text = JSON.stringify(body)
  response.writeHead(status, {
    ...HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text)
  })
  response.end(text)
}

async function readBytes(request: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += (chunk as Buffer).length
    if (bytes > limit) throw new KtPanelRefusal(400, 'The message is too large.')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const bytes = await readBytes(request, MAX_BODY_BYTES)
  if (bytes.length === 0) return undefined
  const body = parseJson(bytes.toString('utf8'))
  if (body === undefined) throw new KtPanelRefusal(400, 'Unsupported message.')
  return body
}

/** The members that a preflight names, also those of a part that is kept on another machine. */
const preflightMembers = (listed: unknown): string[] =>
  (Array.isArray(listed) ? listed.filter(isRecord) : []).flatMap((item) =>
    typeof item.creature_id === 'string' ? [item.creature_id] : preflightMembers(item.members)
  )

/** The session and the first creature that an answer of KohakuTerrarium is about. */
function sessionIn(value: unknown): { sessionId: string; creatureId: string } | null {
  const session = isRecord(value) && isRecord(value.session) ? value.session : value
  if (!isRecord(session)) return null
  // The newer way to start an agent names it instead of listing the creatures.
  if (typeof session.session_id === 'string' && typeof session.agent_id === 'string')
    return { sessionId: session.session_id, creatureId: session.agent_id }
  if (!Array.isArray(session.creatures)) return null
  const [creature] = session.creatures as unknown[]
  return typeof session.session_id === 'string' &&
    isRecord(creature) &&
    typeof creature.creature_id === 'string'
    ? { sessionId: session.session_id, creatureId: creature.creature_id }
    : null
}

/**
 * Stands between the page of KohakuTerrarium's extension and the KohakuTerrarium inside MagicPot.
 * To the page it looks like a KohakuTerrarium of its own. It passes on what `ktPanelPolicy` knows,
 * lends each conversation a model, and leaves to `ktPanelTurns` when the canvas may be used.
 */
export async function startKtPanelGateway(deps: GatewayDeps): Promise<KtPanelGateway> {
  const { options, profiles, chosen } = deps
  const token = randomBytes(32).toString('hex')
  const digest = (value: string): Buffer => createHash('sha256').update(value).digest()
  const tokenDigest = digest(token)
  const pages = new Map<WebSocket, string | null>()
  let run: Run | undefined
  let closed = false
  /** The language of the page, which it sends with what is typed; MagicPot's until then. */
  let language: unknown = options.language

  // --- models

  const modelFor = (creatureId: string): KtPanelModel => {
    const models = options.models()
    const model = models.find(({ id }) => id === chosen.get(creatureId)) ?? models[0]
    if (model === undefined) throw new KtPanelRefusal(400, NO_MODEL)
    return model
  }
  const named = (value: unknown): unknown => {
    const models = options.models()
    return withKtPanelModelNames(value, (id) => {
      if (run?.programs.has(id) === true) return undefined
      // Members of a team have their names as ids.
      const conversation = CONVERSATION_ID.test(id) || run?.conversations.has(id) === true
      if (models.length === 0 || !conversation) return undefined
      return ktPanelModelName(models, models.find((m) => m.id === chosen.get(id)) ?? models[0]!)
    })
  }

  // --- turns

  const need = (creatureId: string): { run: Run; conversation: Conversation } => {
    const conversation = run?.conversations.get(creatureId)?.value
    if (run === undefined || conversation === undefined) throw new Error(FAILED)
    return { run, conversation }
  }
  const problem = (error: unknown): void => {
    if (!closed) options.onProblem?.(error)
  }
  /**
   * What the page is told of a failure: our own refusals, or what KohakuTerrarium says, with no
   * token in it; of anything else only that it failed.
   */
  const whyOf = (error: unknown): unknown => {
    if (error instanceof KtPanelRefusal) return ktPanelSaid(error.message, language)
    if (!(error instanceof KtFailure) || error.detail === undefined)
      return ktPanelSaid(FAILED, language)
    const redact = run?.running.redact ?? ((text: string): string => text)
    const detail = ktPanelWithoutSecrets(error.detail, redact)
    return typeof detail === 'string' ? ktPluginRefusalSaid(detail, language) : detail
  }
  const errorFrame = (source: string | undefined, error: unknown): string => {
    const why = whyOf(error)
    // A detail with more to it than a text says it in `message`.
    const said = isRecord(why) ? why.message : why
    return JSON.stringify({
      type: 'error',
      source,
      content: typeof said === 'string' ? said : ktPanelSaid(FAILED, language),
      ts: Date.now() / 1000
    })
  }
  const tellPages = (creatureId: string, error: unknown): void => {
    // The page has one connection for the whole session, and finds the tab by the name.
    const conversation = run?.conversations.get(creatureId)?.value
    const text = errorFrame(conversation?.name, error)
    for (const [page, sessionId] of pages)
      if (sessionId !== null && sessionId === conversation?.sessionId)
        page.send(text, () => undefined)
  }
  /**
   * MagicPot's own agent gets no turn and no model in a run of KohakuTerrarium in which its files
   * were found changed: the changed gate may be loaded, and would go on deciding about its tools.
   */
  const assertUnchanged = async (from: Run): Promise<void> => {
    const trouble = await from.running.creatureTrouble()
    if (trouble !== null) throw new KtPanelRefusal(403, trouble)
  }
  /**
   * Before KohakuTerrarium loads MagicPot's agent: its folder is put back as it ships. What was
   * changed is remembered there, so this comes before and not after.
   */
  const restoreAgent = (from: Run): Promise<void> =>
    from.running.restoreCreature().catch((error: unknown) => {
      // It says why in words for the user, without a path of the computer.
      throw new KtPanelRefusal(403, error instanceof Error ? error.message : FAILED)
    })
  const setRoute = (creatureId: string): void => {
    const { run, conversation } = need(creatureId)
    // An agent of a program asks on the user's own account, not through MagicPot.
    if (conversation.program === true) return
    const { running } = run
    const { own } = conversation
    /** Every request of the MagicPot agent is looked at, and the page told each time. */
    const unchanged = async (): Promise<void> => {
      try {
        await assertUnchanged(run)
      } catch (error) {
        // At once: a turn that runs has its canvas no longer.
        void turns.stop(creatureId, 'agent-changed')
        problem(error)
        tellPages(creatureId, error)
        throw error
      }
    }
    /** Before every request, wherever it was woken from. */
    const checked = async (): Promise<void> => {
      if (own) await unchanged()
      try {
        await requireAsked(creatureId, false)
      } catch (error) {
        problem(error)
        // Said once, or an agent on a timer would fill the page.
        if (error instanceof KtPanelRefusal) tellOnce(creatureId, error.message)
        throw error
      }
    }
    running.relay.setRoute(creatureId, modelFor(creatureId).route, {
      beforeRequest: async (info) => {
        await checked()
        try {
          await turns.admit(creatureId, info)
        } catch (error) {
          problem(error)
          if (error instanceof KtPanelRefusal) tellPages(creatureId, error)
          throw error
        }
      },
      // Also for one that is only told by its cache key: it may not have its own model name yet.
      beforeBorrowed: checked
    })
  }
  const stops = deps.stops ?? createKtPanelStops()
  /**
   * An interruption that MagicPot has sent, by conversation and agent. Each page is told of it
   * once: whatever interrupts after that is not this one.
   */
  type OwnStop = {
    code: KtPanelStopCode
    until: number
    told: WeakSet<object>
    /** By which the page knows the live line and that of the history for one. */
    answerId: string
  }
  const ownStops = new Map<string, OwnStop>()
  const stopKey = (sessionId: string, creatureId: string): string => `${sessionId}\n${creatureId}`
  /** The `answerId` of the live line, by where the interruption stands in the history. */
  const answers = new Map<string, string>()
  const recordKey = (stop: { eventId: number; ts: number }): string => `${stop.eventId}:${stop.ts}`
  const answerOf = (stop: { eventId: number; ts: number }): string | undefined =>
    answers.get(recordKey(stop))
  /** Interruptions of MagicPot that have gone out and are not written down yet. */
  const unwritten = new Map<string, Promise<void>>()
  /** When the user last asked an agent to stop, until the user writes again. */
  const userStops = new Map<string, number>()
  const userStopping = (creatureId: string): boolean =>
    Date.now() - (userStops.get(creatureId) ?? -Infinity) < OWN_STOP_MS
  /** The user stops: that wins over whatever MagicPot was about to do at the same moment. */
  const userStopped = (creatureId: string): void => {
    userStops.set(creatureId, Date.now())
    for (const key of [...ownStops.keys()])
      if (key.endsWith(`\n${creatureId}`)) ownStops.delete(key)
  }
  const userWrote = (creatureId: string, mark: number): void => {
    userStops.delete(creatureId)
    turns.userSpoke(creatureId, mark)
  }
  /** When each message of the page arrived first: it may send one again. */
  const arrived = new Map<string, number>()
  const arrivedAt = (eventId: unknown, now: number): number => {
    if (typeof eventId !== 'string' || eventId === '') return now
    const first = arrived.get(eventId)
    if (first !== undefined) return first
    arrived.set(eventId, now)
    if (arrived.size > ARRIVED_LIMIT) arrived.delete(arrived.keys().next().value!)
    return now
  }
  /**
   * A page reads the history as soon as the turn is over, which can be before MagicPot has noted
   * its interruption: it would then show "stopped by you" below its own line. That is waited for,
   * a moment. Not where the user has stopped: nothing is noted then.
   */
  const written = async (sessionId: string): Promise<void> => {
    const waited = [...unwritten]
      .filter(([key]) => {
        const [session, creatureId] = key.split('\n')
        return session === sessionId && !userStopping(creatureId)
      })
      .map(([, done]) => done)
    if (waited.length === 0) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(waited),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, WRITTEN_WAIT_MS)))
    ])
    clearTimeout(timer)
  }
  /** The last record of the history before an interruption; not waited for long. */
  const lastEvent = (
    from: Run,
    conversation: { sessionId: string; creatureId: string }
  ): Promise<number | undefined> =>
    Promise.race([
      askJson(from, 'GET', `${pathTo(conversation, 'history')}?limit=${LAST_EVENTS}`).then(
        ktPanelLastEvent,
        () => undefined
      ),
      new Promise<undefined>((resolve) => setTimeout(resolve, HISTORY_WAIT_MS))
    ])
  /** Notes where the interruption stands in the history, so that it is told so after a restart. */
  const writeDown = async (
    from: Run,
    conversation: { sessionId: string; creatureId: string },
    mine: OwnStop,
    after: number
  ): Promise<void> => {
    // KohakuTerrarium writes the record a moment after it has answered.
    for (let attempt = 0; attempt < 5 && !closed; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      try {
        const path = `${pathTo(conversation, 'history')}?limit=${NEW_EVENTS}`
        const found = ktPanelNewStop(await askJson(from, 'GET', path), after)
        if (found === undefined) continue
        if (found === 'several' || userStopping(conversation.creatureId)) return
        const open = await ownRows(await askJson(from, 'GET', '/api/sessions/open'))
        const row = open.find((item) => item.runtime_id === conversation.sessionId)
        answers.set(recordKey(found), mine.answerId)
        if (answers.size > ARRIVED_LIMIT) answers.delete(answers.keys().next().value!)
        // Under the name that deleting the conversation knows.
        return await stops.add({
          conversationId: String(row?.saved_name ?? conversation.creatureId),
          ...found,
          code: mine.code
        })
      } catch (error) {
        // One answer that fails is not the last word.
        problem(error)
      }
    }
  }
  /** The live frames by which KohakuTerrarium tells that a call failed. */
  const FAILED_CALLS: readonly unknown[] = ['tool_error', 'subagent_error']
  /** A frame of a conversation as `page` gets it, where MagicPot stopped its turn. */
  const asStopped = (
    from: Run,
    page: object,
    pageSession: string | null | undefined,
    creatureId: string | null | undefined,
    frame: Record<string, unknown>
  ): Record<string, unknown> => {
    // A call is told twice: as an `activity`, and under the name of what happened.
    if (frame.type !== 'activity' && frame.type !== frame.activity_type) return frame
    // Agents of two conversations can have one name: only the page's own is looked at.
    const of =
      typeof frame.source === 'string'
        ? [...from.conversations].find(
            ([, { value }]) => value?.name === frame.source && value?.sessionId === pageSession
          )?.[0]
        : creatureId
    const sessionId = of ? from.conversations.get(of)?.value?.sessionId : undefined
    const mine = of && sessionId ? ownStops.get(stopKey(sessionId, of)) : undefined
    if (mine === undefined || Date.now() >= mine.until) return frame
    if (frame.activity_type === 'interrupt' && frame.stopped_by !== undefined) {
      if (mine.told.has(page)) return frame
      mine.told.add(page)
      return ktPanelStopFrame(frame, mine.code, language, mine.answerId)
    }
    // What an interruption takes along is told before it: what comes after was stopped otherwise.
    if (mine.told.has(page) || !FAILED_CALLS.includes(frame.activity_type)) return frame
    return ktPanelStoppedCall(frame, mine.code, language)
  }
  /** What KohakuTerrarium says of whether an agent of someone else asks before it acts. */
  const unaskedLook = (creatureId: string): Promise<KtPanelUnaskedAgent> => {
    const { run: from, conversation } = need(creatureId)
    return lookAt(from, conversation)
  }
  const lookAt = async (
    from: Run,
    conversation: Pick<Conversation, 'sessionId' | 'creatureId' | 'name' | 'program'>
  ): Promise<KtPanelUnaskedAgent> => {
    const { creatureId } = conversation
    const get = (route: string): Promise<unknown> =>
      twice(() => askJson(from, 'GET', route)).catch(() => undefined)
    const gateOptions = (answer: unknown): unknown =>
      isRecord(answer) && Array.isArray(answer.modules)
        ? answer.modules
            .filter(isRecord)
            .find((item) => item.type === 'plugin' && item.name === 'permgate')?.options
        : undefined
    const [asking, modules, usual, session] = await Promise.all([
      get(pathTo(conversation, 'asking')),
      get(pathTo(conversation, 'modules')),
      get('/api/settings/module-defaults'),
      activeSession(from, conversation.sessionId).catch(() => null)
    ])
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const creature = creatures.find((item) => item.creature_id === creatureId)
    const name = String(creature?.name ?? conversation.name ?? creatureId)
    const origin = ktPanelAgentFrom(creature?.config_ref, language)
    // What was read this time says which account an agent of a program uses. Where it was not
    // read, or does not say, the account that was noted of it stands.
    const model = typeof creature?.llm_name === 'string' ? creature.llm_name : ''
    let account = ktPanelProgramOf(model)
    if (conversation.program === true && model === '') account = accounts.get(creatureId)
    // A yes given before it was open, while nothing told its program: it holds for the one it
    // then turns out to run on, not for a later one.
    const place = stopKey(conversation.sessionId, creatureId)
    const seen = conversation.program === true ? agreedUnnamed.get(place) : undefined
    if (seen !== undefined && (account === undefined || seen === '' || seen === account)) {
      if (account !== undefined) agreedUnnamed.set(place, account)
      return { key: place, name, from: origin, why: null }
    }
    // One the user made here on a program's account, with no configuration of their own or of a
    // package: the program decides whether it asks, so it is said once per program.
    if (conversation.program === true && account !== undefined)
      return {
        key: `program:${account}`,
        name,
        from: origin,
        why: 'program',
        program: KT_PANEL_PROGRAM_NAMES[account] ?? account
      }
    const found = ktPanelUnasked(asking, gateOptions(modules), gateOptions(usual))
    // Of a program that a configuration names, KohakuTerrarium knows no gate to speak of.
    // One whose account nothing tells is never judged as an agent of MagicPot's models.
    const why =
      (conversation.program === true && model === '') ||
      (found === 'does-not' && (conversation.program === true || account !== undefined))
        ? 'unknown'
        : found
    // A Gem that the user said yes to when making it.
    if (why !== null && account === undefined && conversation.program !== true)
      if (await agreedGem(from, creatureId)) return { key: place, name, from: origin, why: null }
    const tools =
      why === 'partly' ? ktPanelUnaskedTools(gateOptions(modules), gateOptions(usual)) : undefined
    const key = place
    return {
      // A yes to an agent for another doubt is none to one whose account nothing tells.
      key: conversation.program === true && model === '' ? `untold:${key}` : key,
      name,
      from: origin,
      why,
      ...(tools === undefined ? {} : { tools }),
      ...(why === 'partly'
        ? { reach: ktPanelUnaskedReach(gateOptions(modules), gateOptions(usual)) }
        : {})
    }
  }
  /**
   * Agents of a program, by where they are, that the user said yes to before their conversation
   * was open and while nothing told which program they are of.
   */
  const agreedUnnamed = new Map<string, string>()
  const unaskedGate = createKtPanelUnaskedGate({
    look: unaskedLook,
    confirm: async (agent, closes) =>
      (await options.confirm?.({
        ...(closes ? { closes } : {}),
        kind: 'unasked-agent',
        // Not dropped for the question without `closes` that may be open for the same.
        key: closes ? `${agent.key}\nclose` : agent.key,
        name: agent.name,
        from: agent.from,
        why: agent.why!,
        ...(agent.program === undefined ? {} : { program: agent.program }),
        ...(agent.tools === undefined ? {} : { tools: ktPanelToolList(agent.tools, language) })
      })) === true
  })
  /** Agents that MagicPot has stopped, since the user has not agreed to them. */
  const held = new Set<string>()
  /** Agents about which what made or resumed them is asking: they are not stopped meanwhile. */
  const pending = new Set<string>()
  /** The program whose account an agent of one was last read to use. */
  const accounts = new Map<string, NonNullable<ReturnType<typeof ktPanelProgramOf>>>()
  /** Asks once more where the first try did not get through, so that a hiccup holds nobody back. */
  const twice = <T>(ask: () => Promise<T>): Promise<T> =>
    ask().catch((error: unknown) => {
      if (error instanceof KtFailure && error.answered < 500) throw error
      return ask()
    })
  /** What was last said of an agent that was refused while it worked by itself. */
  const toldUnasked = new Map<string, string>()
  /** What waits to be said until a page shows the conversation, by session. */
  const unheard = new Map<string, { creatureId: string; why: string }[]>()
  /** Once for each reason, until the user writes to the agent again. */
  const tellOnce = (creatureId: string, why: string): void => {
    if (toldUnasked.get(creatureId) === why) return
    toldUnasked.set(creatureId, why)
    const sessionId = run?.conversations.get(creatureId)?.value?.sessionId
    if (sessionId === undefined) return
    if ([...pages.values()].includes(sessionId)) tellPages(creatureId, new KtPanelRefusal(403, why))
    else unheard.set(sessionId, [...(unheard.get(sessionId) ?? []), { creatureId, why }])
  }
  /** Stops that are on their way: a start must not overtake one. */
  const stopping = new Map<string, Promise<void>>()
  /** Stops an agent and keeps its conversation; throws where it may still be working. */
  const hold = (creatureId: string): Promise<void> => {
    const done = stopNow(creatureId).finally(() => {
      if (stopping.get(creatureId) === done) stopping.delete(creatureId)
    })
    stopping.set(creatureId, done)
    return done
  }
  /**
   * Whether the agent has tasks that a stop would take from it: all but those of channels, which a
   * start brings back. One that does not say what wakes it may have them.
   */
  const hasTasks = (
    from: Run,
    agent: { sessionId: string; creatureId: string }
  ): Promise<boolean> =>
    askJson(from, 'GET', pathTo(agent, 'triggers')).then(
      (rows) =>
        !Array.isArray(rows) ||
        rows.some((row) => !isRecord(row) || row.trigger_type !== 'ChannelTrigger'),
      (error: unknown) => {
        problem(error)
        return true
      }
    )
  /** Notes, also for after a restart of MagicPot, whether an agent is without its tasks. */
  const noteTasks = async (from: Run, creatureId: string, away: boolean): Promise<void> => {
    // Written again at each stop, since an earlier write may have failed.
    if (!away && !from.tasksAway.has(creatureId)) return
    if (away) from.tasksAway.add(creatureId)
    else from.tasksAway.delete(creatureId)
    await writeKtPanelAgents(programsFile(from), await projectKey(), (agents) => {
      const kept = new Set([...(agents.tasksAway ?? []), ...from.tasksAway])
      if (!away) kept.delete(creatureId)
      agents.tasksAway = [...kept]
    }).catch(problem)
  }
  /** Whether KohakuTerrarium keeps the agent stopped, by whoever and whenever. */
  const isStopped = async (
    from: Run,
    { sessionId, creatureId }: { sessionId: string; creatureId: string }
  ): Promise<boolean> => {
    const session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    return creatures.some((item) => item.creature_id === creatureId && item.running === false)
  }
  /**
   * Closes a conversation, which stops nobody: each agent keeps its tasks as they were saved.
   */
  const closeConversation = async (from: Run, sessionId: string, at: string): Promise<unknown> => {
    for (const [creatureId, { value }] of [...from.conversations])
      if (value?.sessionId === sessionId) {
        await turns.stop(creatureId)
        forget(from, creatureId)
      }
    return askJson(from, 'DELETE', at)
  }
  /** Whether KohakuTerrarium has stopped the agent. */
  const askStop = (from: Run, agent: { sessionId: string; creatureId: string }): Promise<boolean> =>
    askJson(from, 'POST', pathTo(agent, 'stop')).then(
      // A machine that is away stops it later, and it goes on until then.
      (answer) => isRecord(answer) && Array.isArray(answer.waiting) && answer.waiting.length === 0,
      (error: unknown) => {
        problem(error)
        return false
      }
    )
  const stopNow = async (creatureId: string): Promise<void> => {
    const { run: from, conversation } = need(creatureId)
    // A stop takes the scheduled tasks out of the running agent. They stay saved, but a start
    // does not load them again, so this is looked at before.
    if (await hasTasks(from, conversation)) await noteTasks(from, creatureId, true)
    if (!(await askStop(from, conversation)))
      throw new KtPanelRefusal(403, ktPanelUnstoppedSaid(conversation.name ?? creatureId, language))
    held.add(creatureId)
    turns.ended(creatureId)
  }
  /**
   * Refuses work for an agent that acts without asking, unless the user has said to use it. With
   * `starting` what follows starts it; with `removed` a refused one is deleted by the caller.
   */
  const requireAsked = async (
    creatureId: string,
    userActs: boolean,
    { starting = false, removed = false, closes = false } = {}
  ): Promise<void> => {
    const { run: from, conversation } = need(creatureId)
    // MagicPot's own agent has MagicPot's own gate.
    if (conversation.own) return
    if (userActs) toldUnasked.delete(creatureId)
    const passed = await unaskedGate.pass(creatureId, userActs, closes)
    if (!passed.ok) {
      if (closes) {
        const name = conversation.name ?? creatureId
        throw new NotOpened(403, ktPanelNotOpenedSaid(name, passed.program ?? '', language))
      }
      // An agent of a program asks its model past MagicPot: only stopping it holds it.
      if (conversation.program === true && !removed) await hold(creatureId)
      throw new KtPanelRefusal(403, ktPanelUnaskedSaid(passed, language, removed))
    }
    toldUnasked.delete(creatureId)
    // What MagicPot had stopped runs again before anything is sent to it.
    if (!userActs) return
    await stopping.get(creatureId)?.catch(() => undefined)
    // Also one that was stopped before this run of MagicPot, or by the user.
    const stopped =
      held.has(creatureId) ||
      (conversation.program === true && (await isStopped(from, conversation)))
    if (!stopped) return
    if (!starting) await askJson(from, 'POST', pathTo(conversation, 'start'))
    held.delete(creatureId)
    if (from.tasksAway.has(creatureId)) tellOnce(creatureId, ktPanelTasksLaterSaid(language))
  }
  /**
   * Asks about the agents of a program before KohakuTerrarium is asked to open a saved
   * conversation: from then on they work by themselves, on their scheduled tasks and on what
   * reaches their channels. Nothing is opened at a no. Returns the ids of those that were agreed
   * to while nothing told which program they are of.
   */
  const askBeforeOpening = async (
    from: Run,
    savedName: string,
    body: Record<string, unknown>,
    conversations: readonly string[]
  ): Promise<string[]> => {
    // What runs already is asked about, and stopped, as an open one. Only the rest is looked at:
    // a resume also loads what is not loaded of a conversation that runs in part.
    const wanted = new Set([savedName, ...conversations])
    const loaded = new Set<string>()
    for (const row of await ownRows(await askJson(from, 'GET', '/api/sessions/open'))) {
      if (!row.runtime_id || !wanted.has(String(row.saved_name))) continue
      const session = await activeSession(from, String(row.runtime_id)).catch((error) => {
        problem(error)
        return null
      })
      const running = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
      for (const item of running) loaded.add(String(item.creature_id))
    }
    if (from.unread === true) await readChoices(from).catch(problem)
    // Without the file that notes them, no agent of a program can be told.
    if (from.unread === true) throw new KtPanelRefusal(403, ktPanelNotLookedIntoSaid(language))
    const look = (
      method: 'GET' | 'POST',
      name: string,
      what: string,
      sent?: unknown
    ): Promise<unknown> =>
      askJson(from, method, `/api/sessions/${encodeURIComponent(name)}/${what}`, sent).catch(
        (error: unknown) => {
          problem(error)
          return undefined
        }
      )
    // Who is opened with it, as the resume will name them.
    const chosenMembers = {
      ...(body.members === undefined ? {} : { members: body.members }),
      ...(body.on_node === undefined ? {} : { on_node: body.on_node })
    }
    const looked = await look('POST', savedName, 'resume/preflight', chosenMembers)
    const found = isRecord(looked) && Array.isArray(looked.members) ? looked.members : []
    const listed = preflightMembers(found)
    // Where the project has no agent of a program, a failure here keeps nothing shut.
    if (listed.length === 0 && loaded.size === 0 && from.programs.size > 0)
      throw new KtPanelRefusal(403, ktPanelNotLookedIntoSaid(language))
    // The saved history says which model each member was made with.
    const noted = new Map<string, Record<string, unknown>>()
    for (const name of wanted) {
      const index = await look('GET', name, 'history')
      const meta = isRecord(index) ? index.meta : undefined
      const manifest = isRecord(meta) ? meta.live_graph_manifest : undefined
      const creatures = isRecord(manifest) ? manifest.creatures : undefined
      for (const item of Array.isArray(creatures) ? creatures.filter(isRecord) : [])
        noted.set(String(item.creature_id), item)
    }
    // One whose saved model was not read cannot be judged: MagicPot did not make it on a
    // program's account, but another agent or a recipe may have.
    const unjudged = (id: string): boolean =>
      !loaded.has(id) && !noted.has(id) && !from.programs.has(id)
    if (from.programs.size > 0 && listed.some(unjudged))
      throw new KtPanelRefusal(403, ktPanelNotLookedIntoSaid(language))
    const unnamed: string[] = []
    for (const id of new Set([...listed, ...noted.keys()])) {
      if (loaded.has(id)) continue
      const item = noted.get(id)
      const config = item?.config_snapshot
      const model =
        isRecord(config) && typeof config.llm_profile === 'string' ? config.llm_profile : ''
      let account = ktPanelProgramOf(model)
      if (account === undefined) {
        // One that is noted as of a program. Only a model of MagicPot says that it is not.
        if (!from.programs.has(id) || model.startsWith('magicpot/')) continue
        account = accounts.get(id)
      }
      const name = String(item?.display_name || item?.name || id)
      const program = account === undefined ? undefined : KT_PANEL_PROGRAM_NAMES[account]
      const passed = await unaskedGate.ask({
        // The same as of an open one, so that each program is asked about once.
        key: account === undefined ? `untold:${stopKey(savedName, id)}` : `program:${account}`,
        name,
        from: ktPanelAgentFrom(item?.config_ref, language),
        why: program === undefined ? 'unknown' : 'program',
        ...(program === undefined ? {} : { program })
      })
      if (!passed.ok)
        throw new KtPanelRefusal(403, ktPanelNotOpenedSaid(name, passed.program ?? '', language))
      if (account === undefined) unnamed.push(id)
    }
    return unnamed
  }
  /** KohakuTerrarium saves what an agent has over what was saved, so its tasks would be lost. */
  const assertKeepsTasks = async (from: Run, creatureId: string): Promise<void> => {
    if (from.unread === true) await readChoices(from).catch(problem)
    // Where the file that says so cannot be read, any agent may be one without its tasks.
    if (from.unread === true) throw new KtPanelRefusal(403, ktPanelTasksUnreadSaid(language))
    if (from.tasksAway.has(creatureId))
      throw new KtPanelRefusal(403, ktPanelTasksLaterSaid(language))
  }
  /**
   * Stops the agents of a program that the user has not agreed to. They ask their model past
   * MagicPot, so this is looked at when KohakuTerrarium tells that one was added, has started or
   * begins a turn.
   */
  const holdBack = async (from: Run, sessionId: unknown, only?: string): Promise<void> => {
    await making
    for (const [creatureId, entry] of [...from.conversations]) {
      if (only !== undefined && only !== creatureId) continue
      // One that is being readied is looked at once it is, or what it has begun would go on.
      const value = entry.value ?? (await entry.ready.catch(() => undefined))
      if (closed || run !== from) return
      if (value?.program !== true || pending.has(creatureId)) continue
      if (only === undefined && value.sessionId !== sessionId) continue
      const passed = await unaskedGate.pass(creatureId, false)
      if (passed.ok) continue
      await hold(creatureId).then(
        () => tellOnce(creatureId, ktPanelUnaskedSaid(passed, language)),
        (error: Error) => tellOnce(creatureId, error.message)
      )
    }
  }
  const checkGate = async (creatureId: string): Promise<void> => {
    const { run, conversation } = need(creatureId)
    await assertUnchanged(run)
    if (!(await run.transport.gateEnabled(conversation))) throw new KtPanelRefusal(403, NO_GATE)
  }
  const turns = createKtPanelTurns({
    mayUseCanvas: (creatureId) => run?.conversations.get(creatureId)?.value?.own === true,
    isSomeoneElses: async (creatureId) => {
      const { run, conversation } = need(creatureId)
      const session = await activeSession(run, conversation.sessionId)
      const all = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
      return (
        all.length > 1 &&
        all.find((item) => item.creature_id === creatureId)?.is_processing !== true
      )
    },
    checkGate,
    setModelRoute: async (creatureId) => setRoute(creatureId),
    beginTurn: async (creatureId, stop, lock) => {
      try {
        return await options.beginTurn(creatureId, stop, lock)
      } catch (error) {
        throw new KtPanelRefusal(403, error instanceof Error ? error.message : FAILED)
      }
    },
    openCanvas: (creatureId, callTool, cutOffSaid) =>
      need(creatureId).run.running.canvas.openTurn(creatureId, callTool, cutOffSaid),
    // Of an agent that is not followed here, no canvas call can be under way.
    cancelCanvasCall: (creatureId, job) => run?.running.canvas.cancelCall(creatureId, job),
    interrupt: async (creatureId, code) => {
      const { run, conversation } = need(creatureId)
      const send = async (): Promise<number> => {
        const answer = await run.transport.request('POST', pathTo(conversation, 'interrupt'))
        answer.body.resume()
        return answer.status
      }
      if (code === undefined || userStopping(creatureId)) return void (await send())
      const after = await lastEvent(run, conversation)
      if (userStopping(creatureId)) return void (await send())
      // The mark stands before the interruption goes out: the frame may come before the answer.
      const key = stopKey(conversation.sessionId, creatureId)
      const mine: OwnStop = {
        code,
        until: Date.now() + OWN_STOP_MS,
        told: new WeakSet(),
        answerId: `magicpot-stop-${randomUUID()}`
      }
      ownStops.set(key, mine)
      let done = (): void => undefined
      const writing = new Promise<void>((resolve) => (done = resolve))
      unwritten.set(key, writing)
      const over = (): void => {
        if (unwritten.get(key) === writing) unwritten.delete(key)
        done()
      }
      let status = 0
      try {
        status = await send()
      } finally {
        if (status < 200 || status >= 300) ownStops.delete(key)
        if (ownStops.get(key) !== mine || after === undefined) over()
      }
      if (ownStops.get(key) === mine && after !== undefined)
        void writeDown(run, conversation, mine, after).catch(problem).finally(over)
    },
    cutModel: (creatureId) => {
      const { run, conversation } = need(creatureId)
      if (conversation.program === true) return
      const { running } = run
      running.relay.setRoute(creatureId, null)
      if (!closed) setRoute(creatureId)
    },
    isBusy: async (creatureId) => {
      const { run, conversation } = need(creatureId)
      return run.transport.isProcessing(conversation)
    },
    ...(deps.stopGraceMs === undefined ? {} : { stopGraceMs: deps.stopGraceMs })
  })

  // --- conversations

  const pathTo = (
    { sessionId, creatureId }: { sessionId: string; creatureId: string },
    rest: string
  ): string =>
    `/api/sessions/${encodeURIComponent(sessionId)}/creatures/${encodeURIComponent(creatureId)}/${rest}`

  /**
   * KohakuTerrarium keeps the conversations of all projects together. This page belongs to one
   * project, and so do the canvas tools of its turns.
   */
  const assertOwn = async (from: Run, sessionId: string): Promise<void> => {
    if (from.own.has(sessionId)) return
    const session = await activeSession(from, sessionId)
    // Pictures are kept under the name that a conversation is saved by, also while it is open. A
    // part that has split off a team says nothing of where it works: the list of open ones does.
    const own =
      typeof session?.pwd === 'string' && session.pwd !== ''
        ? await ofProject(session.pwd, await options.workDir())
        : (await ownRows(await askJson(from, 'GET', '/api/sessions/open'))).some(
            (row) => (session === null ? row.saved_name : row.runtime_id) === sessionId
          )
    if (!own) throw new KtPanelRefusal(404, NOT_OPEN)
    from.own.add(sessionId)
  }
  /**
   * The names that each creature has been seen with. The page may still use one that was given up,
   * and what KohakuTerrarium tells of a session does not list those.
   */
  const seenNames = new Map<string, Set<string>>()
  const remember = (creatures: unknown): void => {
    for (const item of Array.isArray(creatures) ? creatures.filter(isRecord) : []) {
      const { creature_id: id, name, llm_name: model } = item
      // Every listing that names a model says which account the agent is on now.
      if (typeof id === 'string' && typeof model === 'string' && model !== '') {
        const account = ktPanelProgramOf(model)
        if (account === undefined) accounts.delete(id)
        else accounts.set(id, account)
      }
      if (typeof id !== 'string' || typeof name !== 'string') continue
      seenNames.set(id, (seenNames.get(id) ?? new Set()).add(name))
    }
  }
  const activeSession = async (
    from: Run,
    sessionId: string
  ): Promise<Record<string, unknown> | null> => {
    try {
      const path = `/api/sessions/active/${encodeURIComponent(sessionId)}`
      const session = await twice(() => askJson(from, 'GET', path))
      if (!isRecord(session)) return null
      remember(session.creatures)
      return session
    } catch (error) {
      if (error instanceof KtFailure && error.status === 404) return null
      throw error
    }
  }
  /** KohakuTerrarium reads a picture that is named by its address, whichever conversation has it. */
  const assertOwnPictures = async (content: unknown): Promise<void> => {
    for (const part of Array.isArray(content) ? content.filter(isRecord) : []) {
      const url = isRecord(part.image_url) ? part.image_url.url : undefined
      const picture = typeof url === 'string' ? ktPanelRoute('GET', url) : null
      if (picture?.kind === 'media') await assertOwn(await current(), picture.sessionId)
    }
  }
  /**
   * The files that a message may name by a path: regular files that really are in an attachments
   * folder of this project, its own or that of a folder of it that an agent of the conversation
   * works in. The page puts there what is too large to carry in a message.
   *
   * KohakuTerrarium reads such a file itself, without asking anybody: what it holds goes into the
   * request to the model, and the tools of the agent may read it afterwards. So no other path goes
   * on, also not one that leads out of the folder by a link. It reads when the turn of the message
   * comes, so the newer one is told of a copy that is made now (`ktSentFiles`).
   */
  const ownAttachments = async (
    sessionId: string,
    content: unknown
  ): Promise<ReadonlyMap<string, string>> => {
    const own = new Map<string, string>()
    const named = ktPanelNamedFiles(content)
    if (named.length === 0) return own
    const from = await current()
    await assertOwn(from, sessionId)
    const workDir = await options.workDir()
    const session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const folders: string[] = []
    for (const at of [workDir, ...creatures.map((item) => item.pwd)])
      if (typeof at === 'string') folders.push(path.join(at, 'attachments'))
    const isIn = async (target: string): Promise<boolean> => {
      for (const folder of folders)
        // The folder itself may be a link that leads out.
        if ((await insidePlace(folder, workDir)) && (await insidePlace(target, folder))) return true
      return false
    }
    const sent = ktSentFolder(path.dirname(from.running.creaturePath), workDir)
    for (const file of named) {
      // Another server is not even looked at.
      if (!path.isAbsolute(file) || !(await mayLookAt(file, workDir))) continue
      // A colon after the drive names another stream of a file.
      if (process.platform === 'win32' && file.slice(2).includes(':')) continue
      const real = await realpath(file).catch(() => undefined)
      if (real !== undefined) {
        if (!(await stat(real)).isFile()) continue
        // A copy made before, which an edited message names again.
        if (await insidePlace(real, sent)) own.set(file, file)
        else if (await isIn(real)) {
          // The older KohakuTerrarium (`turnEvents` tells it apart) reads a file of a message with
          // its tool for reading, which refuses one outside the agent's folder the first time and
          // puts that refusal into the message. So it is told of the file where it lies.
          if (!from.running.turnEvents) {
            own.set(file, file)
            continue
          }
          const copy = await ktCopySentFile(
            real,
            path.basename(file),
            sent,
            async () => (await realpath(file).catch(() => '')) === real && (await isIn(real))
          )
          if (copy !== undefined) own.set(file, copy)
        }
        continue
      }
      const meant = folders.some((folder) => path.dirname(path.resolve(file)) === folder)
      const copied = path.resolve(file).startsWith(sent + path.sep)
      if (!meant && !copied && !(await isIn(path.dirname(file)))) continue
      throw new KtPanelRefusal(
        404,
        typeof language === 'string' && /^zh/i.test(language)
          ? `附件里找不到这个文件：${path.basename(file)}。请重新添加。`
          : `This attachment is not there any more: ${path.basename(file)}. Attach it again.`
      )
    }
    return own
  }
  /**
   * The file that the user has open beside the chat is said to the model only when it is of this
   * project, or a copy that the panel made of what it has sent. Of another one the model hears
   * nothing, not its name and no line of it, and the user is told so once.
   */
  const assertViewing = async (
    sessionId: string,
    creatureId: string,
    message: Record<string, unknown>
  ): Promise<void> => {
    const { viewing } = message
    // Also one that says that no file is open any more names none.
    if (!isRecord(viewing) || typeof viewing.path !== 'string') return
    const from = await current()
    const workDir = await options.workDir()
    const session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const pwd = creatures.find((item) => item.creature_id === creatureId)?.pwd
    const file = path.resolve(typeof pwd === 'string' ? pwd : workDir, viewing.path)
    // A file that is gone by now is judged by the folder it was in.
    const there = await lstat(file).then(
      () => true,
      () => false
    )
    const place = there ? file : path.dirname(file)
    const here = viewing.machine === undefined || ['', '_host'].includes(String(viewing.machine))
    if (
      here &&
      ((await insidePlace(place, workDir)) ||
        (await insidePlace(place, ktSentFolder(path.dirname(from.running.creaturePath), workDir))))
    )
      return
    delete message.viewing
    const key = `viewing:${creatureId}:${file}`
    if (told.has(key)) return
    told.add(key)
    tellPages(
      creatureId,
      new KtPanelRefusal(
        404,
        'The file you have open is not of this project, so the agent was not told of it.'
      )
    )
  }
  const ownRows = async (rows: unknown): Promise<Record<string, unknown>[]> => {
    const workDir = await options.workDir()
    const listed = (Array.isArray(rows) ? rows : []).filter(isRecord)
    const own = await Promise.all(listed.map((row) => ofProject(row.pwd, workDir)))
    return listed.filter((_row, index) => own[index])
  }

  /**
   * The page names a conversation by its id or by its name, as KohakuTerrarium allows. Everything
   * here, and what is asked of KohakuTerrarium, goes by the id, so that both mean the same one.
   */
  const findCreature = async (
    from: Run,
    sessionId: string,
    ref: string
  ): Promise<{
    creatureId: string
    name?: string
    own: boolean
    unsure?: boolean
    llm?: unknown
    former?: unknown
  }> => {
    // Without a question, so that a stop does not wait for a KohakuTerrarium that hangs.
    for (const { value } of from.conversations.values())
      if (value?.sessionId === sessionId && (value.creatureId === ref || value.name === ref))
        return value
    await assertOwn(from, sessionId)
    let session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const meant = ktPanelAddressee(creatures, ref, '', (id) => seenNames.get(id))
    const found = creatures.find((item) => item.creature_id === meant)
    if (typeof found?.creature_id !== 'string') throw new KtPanelRefusal(404, NOT_OPEN)
    let own = await isMagicPot(from, session, found.creature_id)
    for (let waited = 0; own === undefined && waited < META_WAIT_MS; waited += META_ASK_MS) {
      await new Promise((resolve) => setTimeout(resolve, META_ASK_MS))
      session = await activeSession(from, sessionId)
      own = await isMagicPot(from, session, found.creature_id)
    }
    return {
      creatureId: found.creature_id,
      ...(typeof found.name === 'string' ? { name: found.name } : {}),
      own: own === true,
      ...(own === undefined ? { unsure: true } : {}),
      llm: found.llm_name,
      former: found.former_ids
    }
  }
  const withCreatureId = async <T extends { path: string; sessionId: string; creatureId: string }>(
    from: Run,
    route: T
  ): Promise<T> => {
    const { creatureId } = await findCreature(from, route.sessionId, route.creatureId)
    const parts = route.path.split('/')
    parts[5] = parts[5]!.replace(/^[^?]*/, encodeURIComponent(creatureId))
    return { ...route, creatureId, path: parts.join('/') }
  }

  const forget = (from: Run, creatureId: string): void => {
    const conversation = from.conversations.get(creatureId)?.value
    from.conversations.delete(creatureId)
    turns.ended(creatureId)
    conversation?.watcher?.close()
    from.running.relay.setRoute(creatureId, null)
  }

  // --- agents of the programs

  const programsFile = (from: Run): string =>
    path.join(path.dirname(from.running.creaturePath), 'panel-programs.json')
  const projectKey = async (): Promise<string> => {
    const place = path.resolve(await options.workDir())
    return process.platform === 'win32' ? place.toLowerCase() : place
  }
  /** Agents of Gems that were given their way because they asked before being readied. */
  const laid = new Set<string>()
  /**
   * A Gem wakes by itself and may ask its model before anything has readied its agent: just after
   * it was made, or while its session is being loaded after a start of KohakuTerrarium. The relay
   * then asks here, and the request goes on with the model that was chosen for the Gem.
   */
  const layForGem = async (from: Run, ids: readonly string[]): Promise<void> => {
    let creatureId = ids.find((id) => id.startsWith('gem_'))
    if (creatureId === undefined && agreedGems.size === 0) return
    // A Gem that is just being made has not had its model written down yet.
    await making
    // A Gem made from a configuration of the user's is named after that one.
    for (const id of ids)
      if (creatureId === undefined && (await agreedGem(from, id))) creatureId = id
    if (creatureId === undefined) return
    for (let waited = 0; waited <= META_WAIT_MS && !closed && run === from; waited += META_ASK_MS) {
      const gem = await gemOf(from, creatureId)
      if (gem === undefined) {
        await new Promise((resolve) => setTimeout(resolve, META_ASK_MS))
        continue
      }
      if (!(await ownGem(gem)) || options.models().length === 0) return
      const wanted = gemModels.get(String(gem.id))
      if (wanted !== undefined) chosen.set(creatureId, wanted)
      const { contextTokens, route } = modelFor(creatureId)
      await profiles.set(creatureId, contextTokens)
      // Readied meanwhile, with what a turn of its own needs.
      if (from.conversations.get(creatureId)?.value !== undefined) return
      // Nobody has written to it, so there is no yes for one that does not ask before it acts.
      const checked = async (): Promise<void> => {
        const agent = await lookAt(from, { sessionId: String(gem.session_id), creatureId })
        if (agent.why !== null) throw new KtPanelRefusal(403, ktPanelUnaskedSaid(agent, language))
      }
      from.running.relay.setRoute(creatureId, route, {
        beforeRequest: checked,
        beforeBorrowed: checked
      })
      laid.add(creatureId)
      return
    }
  }
  /** The models chosen for Gems, by the id of the Gem. */
  const gemModels = new Map<string, string>()
  /** Choices under `<saved name>/<id>`: members of a team have their names as ids. */
  const byName = new Map<string, string>()
  /** Agents whose choice could not be written down. */
  const unsaved = new Set<string>()
  /** What was written down before; what is chosen since then stands. */
  const readChoices = async (from: Run): Promise<void> => {
    from.unread = true
    const kept = await readKtPanelAgents(programsFile(from), await projectKey())
    from.unread = false
    for (const id of kept.programs) from.programs.add(id)
    for (const id of kept.tasksAway ?? []) from.tasksAway.add(id)
    for (const [key, model] of Object.entries(kept.models)) {
      const gem = key.startsWith(GEM)
      const into = gem ? gemModels : key.includes('/') ? byName : chosen
      const name = gem ? key.slice(GEM.length) : key
      if (!into.has(name)) into.set(name, model)
    }
  }
  const savedNameOf = async (from: Run, sessionId: string): Promise<string | undefined> => {
    const rows = await askJson(from, 'GET', '/api/sessions/open')
    const row = (Array.isArray(rows) ? rows.filter(isRecord) : []).find(
      (item) => item.runtime_id === sessionId
    )
    return typeof row?.saved_name === 'string' ? row.saved_name : undefined
  }
  /**
   * Keeps which model was chosen for an agent or a Gem, or with `undefined` that none was. An id
   * that is a name is written down with the conversation, or a later team with a member of that
   * name would take its place. What cannot be written down still holds until MagicPot is closed.
   */
  const choose = async (
    from: Run,
    key: string,
    model: string | undefined,
    sessionId?: string
  ): Promise<void> => {
    const gem = key.startsWith(GEM)
    const into = gem ? gemModels : chosen
    const name = gem ? key.slice(GEM.length) : key
    let written = key
    if (!gem && sessionId !== undefined && !CONVERSATION_ID.test(key)) {
      const saved = await savedNameOf(from, sessionId).catch(() => undefined)
      if (saved !== undefined) written = `${saved}/${key}`
    }
    const had = written === key ? into.has(name) : byName.has(written) || into.has(name)
    if (model === undefined) {
      if (!had) return
      into.delete(name)
      byName.delete(written)
    } else {
      into.set(name, model)
      if (written !== key) byName.set(written, model)
    }
    await writeKtPanelAgents(programsFile(from), await projectKey(), (agents) => {
      delete agents.models[written]
      if (model !== undefined) agents.models[written] = model
    }).then(
      () => {
        unsaved.delete(name)
      },
      (error: unknown) => {
        unsaved.add(name)
        problem(error)
      }
    )
  }
  /** What was chosen for a member of this conversation, whose id is only its name. */
  const recall = async (from: Run, sessionId: string, creatureId: string): Promise<void> => {
    const saved = await savedNameOf(from, sessionId)
    if (saved === undefined) return
    // A fork is saved under the name of what it came from, and more.
    const wanted =
      byName.get(`${saved}/${creatureId}`) ??
      byName.get(`${saved.replace(/-fork-[0-9a-f]+$/, '')}/${creatureId}`)
    if (wanted === undefined) chosen.delete(creatureId)
    else chosen.set(creatureId, wanted)
  }
  /** The model that the page asks a new agent to have: undefined for the first of MagicPot. */
  const picked = (llm: unknown): KtPanelModel | undefined => {
    if (llm === undefined || llm === null || llm === '' || llm === FIRST_MODEL) return undefined
    const model = ktPanelModelOf(options.models(), llm)
    if (model !== undefined) return model
    throw new KtPanelRefusal(
      400,
      typeof language === 'string' && /^zh/i.test(language)
        ? '这个模型没有在 MagicPot 里设置。'
        : 'This model is not set up in MagicPot.'
    )
  }
  /** What was said about the model of an agent, so that it is said once. */
  const told = new Set<string>()
  /** Extensions that were left out of the list, which no conversation has been told of yet. */
  const leftAway = new Set<string>()
  /** Says in one conversation that a page shows, now or as soon as there is one. */
  const sayLeftOut = (): void => {
    const shown = new Set(pages.values())
    const open = [...(run?.conversations ?? [])].find(
      ([, { value }]) => value !== undefined && shown.has(value.sessionId)
    )
    if (open === undefined) return
    const say = (why: string): void => tellPages(open[0], new KtPanelRefusal(404, why))
    for (const name of leftAway) {
      told.add(`away:${name}`)
      say(
        `The extension ${name} points to a development address outside this computer, so it is not shown.`
      )
    }
    leftAway.clear()
  }
  /** The list of extension screens as the page gets it. */
  const shownExtensions = (from: Run, listed: unknown): Record<string, unknown> => {
    const { packages, away } = ktPanelExtensions(listed)
    for (const name of away) if (!told.has(`away:${name}`)) leftAway.add(name)
    sayLeftOut()
    const redact = from.running.redact ?? ((text: string): string => text)
    return { packages: ktPanelWithoutSecrets(packages, redact) }
  }
  /** Says where the model that an agent asks may not be the one the user chose. */
  const warnModel = (creatureId: string): void => {
    const models = options.models()
    const sessionId = run?.conversations.get(creatureId)?.value?.sessionId
    // Said when somebody can read it.
    if (models.length === 0 || sessionId === undefined) return
    if (![...pages.values()].includes(sessionId)) return
    const zh = typeof language === 'string' && /^zh/i.test(language)
    const say = (what: string, chinese: string, english: string): void => {
      if (told.has(`${what}:${creatureId}`)) return
      told.add(`${what}:${creatureId}`)
      tellPages(creatureId, new KtPanelRefusal(400, zh ? chinese : english))
    }
    const name = models[0]!.label
    const wanted = chosen.get(creatureId)
    if (run?.unread === true)
      say(
        'unread',
        '记着你选模型的文件读不了，这次用的可能是第一个模型。',
        'The file with your choice of models cannot be read; the first model may be used.'
      )
    if (unsaved.has(creatureId))
      say(
        'unsaved',
        '这次选的模型没能记下，重启 MagicPot 后会用第一个模型。',
        'The chosen model could not be written down; after a restart the first is used.'
      )
    if (wanted !== undefined && !models.some(({ id }) => id === wanted))
      say(
        'gone',
        `原来选的模型已经从 MagicPot 删掉了，现在用“${name}”。`,
        `The model chosen here is no longer set up in MagicPot; “${name}” is used.`
      )
  }
  const gemOf = async (
    from: Run,
    creatureId: string
  ): Promise<Record<string, unknown> | undefined> => {
    const rows = await askJson(from, 'GET', '/api/gems')
    return (Array.isArray(rows) ? rows.filter(isRecord) : []).find(
      (row) => row.creature_id === creatureId
    )
  }
  /**
   * A fork or a Gem may bring a creature under whose id nothing is written down yet: it takes what
   * was chosen for the one it came from, or for its Gem.
   */
  const adoptChoice = async (
    from: Run,
    sessionId: string,
    creatureId: string,
    former: unknown
  ): Promise<void> => {
    if (!CONVERSATION_ID.test(creatureId)) await recall(from, sessionId, creatureId)
    if (chosen.has(creatureId)) return
    const before = Array.isArray(former)
      ? former.find((id): id is string => typeof id === 'string' && chosen.has(id))
      : undefined
    if (before !== undefined) return choose(from, creatureId, chosen.get(before), sessionId)
    if (!creatureId.startsWith('gem_') || gemModels.size === 0) return
    for (let waited = 0; waited <= META_WAIT_MS; waited += META_ASK_MS) {
      const gem = await gemOf(from, creatureId)
      if (gem !== undefined) {
        const model = gemModels.get(String(gem.id))
        return model === undefined ? undefined : choose(from, creatureId, model)
      }
      // KohakuTerrarium has made the agent of the Gem but not yet said that it is its own.
      await new Promise((resolve) => setTimeout(resolve, META_ASK_MS))
    }
  }
  /** What KohakuTerrarium prepared for each program, so that an agent of one is told apart. */
  const prepared = new Map<string, { creature: string; models: Set<unknown> }>()
  /** Whether the page asks for an agent with a model and a creature that were prepared together. */
  const ofProgram = (llm: unknown, creature: unknown): boolean => {
    const program = ktPanelProgramOf(llm)
    const known = program === undefined ? undefined : prepared.get(program)
    return known !== undefined && known.creature === creature && known.models.has(llm)
  }
  /** While an agent is being made, none is readied: it would be given another model. */
  let making: Promise<unknown> = Promise.resolve()
  const inTheMaking = <T>(work: () => Promise<T>): Promise<T> => {
    const made = work()
    making = Promise.allSettled([making, made])
    return made
  }
  /** Makes agents and writes down what they ask: their program's account, or a model. */
  const makeAgents = (
    from: Run,
    make: () => Promise<unknown>,
    idsOf: (made: unknown) => Promise<[unknown, unknown[]]> | [unknown, unknown[]],
    program: boolean,
    model: KtPanelModel | undefined
  ): Promise<unknown> =>
    inTheMaking(async () => {
      const made = await make()
      const [session, ids] = await idsOf(made)
      for (const id of ids) {
        if (typeof id !== 'string') continue
        // Asked about by what made it.
        pending.add(id)
        const sessionId = typeof session === 'string' ? session : undefined
        if (!program) await choose(from, id, model?.id, sessionId)
        else {
          from.programs.add(id)
          await writeKtPanelAgents(programsFile(from), await projectKey(), (agents) => {
            agents.programs.push(id)
          }).catch(problem)
        }
      }
      return made
    })

  /** Stops the relay from asking about requests that it has no route for. */
  let forsake: (() => void) | undefined
  const current = async (): Promise<Run> => {
    const running = await deps.ensure()
    if (closed) throw new Error(FAILED)
    if (run?.running.generation !== running.generation) {
      // KohakuTerrarium was started again: nothing of the last run is left.
      if (run !== undefined) {
        deafen(run)
        for (const id of [...run.conversations.keys()]) forget(run, id)
        held.clear()
        toldUnasked.clear()
        unheard.clear()
      }
      run = {
        running,
        transport: createKtTransport(running.client),
        conversations: new Map(),
        own: new Set(),
        rows: new Set(),
        foreign: new Set(),
        magicPots: new Set(),
        programs: new Set(),
        tasksAway: new Set(),
        loaded: Promise.resolve()
      }
      // What cannot be read is left as it is; what is known already is used.
      run.loaded = readChoices(run).catch(problem)
      const fresh = run
      forsake?.()
      forsake = running.relay.onUnknown?.(async (ids) => {
        await fresh.loaded
        await layForGem(fresh, ids).catch(problem)
      })
      hearAll(run)
    }
    const found = run!
    await found.loaded
    return found
  }

  /**
   * Follows a conversation for itself, not through the page: a turn goes on when the page is
   * closed, and its tools must still be counted and its end noticed.
   */
  const watch = (from: Run, conversation: Conversation): Promise<void> =>
    new Promise((resolve, reject) => {
      const { sessionId, creatureId } = conversation
      const socket = from.transport.openSocket(
        `/ws/sessions/${encodeURIComponent(sessionId)}/creatures/${encodeURIComponent(creatureId)}/chat`
      )
      let opened = false
      conversation.watcher = socket
      socket.onOpen(() => {
        opened = true
        resolve()
      })
      socket.onMessage((text) => {
        const frame = parseJson(text)
        if (!isRecord(frame)) return
        // A change of a model, a name or the members of the session is told this way.
        if (frame.activity_type === 'session_info')
          void readyMembers(from, sessionId).catch(problem)
        // Others of the same session are heard here too. Their tools are not of this conversation.
        const { name } = conversation
        if (name !== undefined && typeof frame.source === 'string' && frame.source !== name) return
        const kind = frame.type === 'activity' ? frame.activity_type : frame.type
        if (kind === 'processing_start' || kind === 'processing_end') {
          // Turns are told by id on the socket of all agents. Where KohakuTerrarium does not do
          // that, they are read here, where only names are told: of one of two agents of a name
          // nothing is certain, and it is only asked about.
          if (from.running.turnEvents || name === undefined || frame.source !== name) return
          if (namesakes.has(creatureId)) return
          if (kind === 'processing_start') turns.started(creatureId)
          else turns.ended(creatureId)
          return
        }
        // A message of the user moves what runs to the background.
        if (kind === 'task_promoted') return turns.promoted(creatureId)
        if (kind === 'tool_done' || kind === 'tool_error') {
          turns.toolHeard(creatureId, frame.detail)
          // Cancelled by another way than the one above: MagicPot's side of it stops too.
          if (frame.final_state === 'cancelled' && typeof frame.job_id === 'string')
            void turns.cancelCall(creatureId, frame.job_id)
          return
        }
        if (kind !== 'tool_start' || typeof frame.job_id !== 'string') return
        // Two of one name cannot be told apart here; what is not certain is not counted.
        if (!namesakes.has(creatureId)) turns.toolStarted(creatureId, frame.job_id)
      })
      socket.onClose(() => {
        reject(new Error(FAILED))
        // Replaced by a new one, after the creature got another name.
        if (conversation.watcher !== socket) return
        if (!opened || closed || from.conversations.get(creatureId)?.value !== conversation) return
        // What happens now is not seen, so neither the tools nor the end of a turn.
        void turns.stop(creatureId, 'lost-watch')
        setTimeout(() => {
          if (closed || from.conversations.get(creatureId)?.value !== conversation) return
          // The next use begins from the start, with all the checks.
          watch(from, conversation).catch(() => forget(from, creatureId))
        }, WATCH_AGAIN_MS).unref()
      })
    })

  /**
   * Follows all agents: which join a session, and by their ids whose turn begins and ends. Events
   * can be lost, so an open turn is also asked about again and again (`ktPanelTurns`).
   */
  const hearAll = (from: Run): void => {
    if (closed || from.graph !== undefined) return
    const socket = from.transport.openSocket('/ws/runtime/graph')
    from.graph = socket
    socket.onMessage((text) => {
      const frame = parseJson(text)
      if (isRecord(frame) && from.graph === socket) heard(from, frame)
    })
    socket.onClose(() => {
      if (from.graph !== socket) return
      from.graph = undefined
      setTimeout(() => {
        if (!closed && run === from) hearAll(from)
      }, WATCH_AGAIN_MS).unref()
    })
  }
  const deafen = (from: Run): void => {
    const socket = from.graph
    from.graph = undefined
    socket?.close()
  }
  const heard = (from: Run, frame: Record<string, unknown>): void => {
    if (frame.type === 'creature_turn') {
      const { creature_id: id, payload } = frame
      if (typeof id !== 'string') return
      const busy = isRecord(payload) && payload.is_processing === true
      // At once, so that the news are applied in the order in which they came.
      if (from.conversations.has(id)) {
        if (busy) void holdBack(from, frame.graph_id, id).catch(problem)
        // One signal only, or one turn would end twice and take the canvas of the next with it.
        if (!from.running.turnEvents) return
        if (busy) turns.started(id)
        else turns.ended(id)
      } else if (busy) void lookAtNewcomers(from, frame.graph_id).catch(problem)
      return
    }
    if (frame.type === 'creature_added' || frame.type === 'creature_started')
      void lookAtNewcomers(from, frame.graph_id).catch(problem)
    // What was told before, for a socket that is opened again.
    const snapshot = frame.type === 'snapshot' && isRecord(frame.snapshot) ? frame.snapshot : {}
    const graphs = Array.isArray(snapshot.graphs) ? snapshot.graphs.filter(isRecord) : []
    for (const graph of graphs) {
      const creatures = Array.isArray(graph.creatures) ? graph.creatures.filter(isRecord) : []
      for (const { creature_id: id, is_processing: busy } of creatures) {
        if (typeof id !== 'string' || !from.conversations.has(id)) continue
        if (busy === true) turns.started(id)
        else void turns.recheck(id)
      }
      if (creatures.length > 0) void lookAtNewcomers(from, graph.graph_id).catch(problem)
    }
  }
  /** What KohakuTerrarium says has joined or started, past what the page did. */
  const lookAtNewcomers = async (from: Run, sessionId: unknown): Promise<void> => {
    // Those already readied are looked at also where what has joined cannot be read.
    await join(from, sessionId).catch(problem)
    await holdBack(from, sessionId)
  }
  /** Readies what has joined a session of this project. */
  const join = async (from: Run, sessionId: unknown): Promise<void> => {
    if (typeof sessionId !== 'string' || from.foreign.has(sessionId)) return
    if (!(await isOwn(from, sessionId))) {
      // Only one that says where it works, and that is elsewhere, is not looked at again. A team
      // that is still being built says nothing yet.
      const session = await activeSession(from, sessionId)
      if (typeof session?.pwd === 'string' && session.pwd !== '') from.foreign.add(sessionId)
      return
    }
    await readyMembers(from, sessionId)
  }

  /**
   * Whether a creature is MagicPot's own agent: the one a conversation of MagicPot began with, the
   * first of its session made of MagicPot's folder, never told by its name, which can be changed.
   * Its gate is checked before every turn. Others of that folder, which a recipe or a command can
   * bring in, get no turn and so no canvas. Undefined while KohakuTerrarium is still putting the
   * session together and does not say yet what it was made from.
   */
  const isMagicPot = async (
    from: Run,
    session: Record<string, unknown> | null,
    creatureId: string
  ): Promise<boolean | undefined> => {
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const made: string[] = []
    for (const creature of creatures)
      if (await samePlace(creature.config_ref, from.running.creaturePath))
        made.push(String(creature.creature_id))
    if (!made.includes(creatureId)) return false
    // Also after its session was joined with another, which says something else then.
    if (from.magicPots.has(creatureId)) return true
    const config = session?.config_path
    if (typeof config !== 'string' || config === '') return undefined
    if (made[0] !== creatureId || !(await samePlace(config, from.running.creaturePath)))
      return false
    from.magicPots.add(creatureId)
    return true
  }

  /**
   * What the watcher hears is told apart by the name of the creature, so after a rename it has to
   * listen under the new one.
   */
  const renamed = async (from: Run, sessionId: string): Promise<void> => {
    const session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    for (const { value } of [...from.conversations.values()]) {
      if (value?.sessionId !== sessionId) continue
      const now = creatures.find((item) => item.creature_id === value.creatureId)
      if (typeof now?.name !== 'string' || now.name === value.name) continue
      const old = value.watcher
      value.name = now.name
      value.watcher = undefined
      old?.close()
      await watch(from, value).catch(() => forget(from, value.creatureId))
    }
  }

  /** Readies every creature of a session that is not yet. */
  const readyMembers = async (from: Run, sessionId: string): Promise<void> => {
    // One can have been renamed past the page.
    await renamed(from, sessionId)
    const session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const names = creatures.map((item) => item.name)
    for (const creature of creatures) {
      const { creature_id: creatureId, name } = creature
      if (closed || run !== from) return
      if (typeof creatureId !== 'string') continue
      if (names.indexOf(name) !== names.lastIndexOf(name)) namesakes.add(creatureId)
      else namesakes.delete(creatureId)
      if (!from.conversations.has(creatureId)) await prepare(sessionId, creatureId).catch(problem)
      else await ownModel(from, sessionId, creature).catch(problem)
    }
  }

  /**
   * Every agent asks under its own name, or the relay could take its requests for another's. A
   * configuration, a recipe or a parent can give it something else, past the gateway.
   */
  const ownModel = async (
    from: Run,
    sessionId: string,
    creature: Record<string, unknown>
  ): Promise<void> => {
    const creatureId = String(creature.creature_id)
    const conversation = from.conversations.get(creatureId)?.value
    const now = typeof creature.llm_name === 'string' ? creature.llm_name : ''
    // When KohakuTerrarium does not tell, nothing is changed.
    if (conversation === undefined || conversation.program === true || now === '') return
    if (now.split(/[@#]/)[0] === `magicpot/${creatureId}`) {
      corrected.delete(creatureId)
      return
    }
    // Once for each wrong name, so that one that does not take cannot go round for ever.
    if (corrected.get(creatureId) === now) return
    corrected.set(creatureId, now)
    problem(new Error(`An agent was given its own model again (it had ${now}).`))
    await register(from, sessionId, creatureId, conversation.contextTokens)
  }

  const register = async (
    from: Run,
    sessionId: string,
    creatureId: string,
    contextTokens: number
  ): Promise<void> => {
    await profiles.set(creatureId, contextTokens)
    await from.running.client.setModel({ sessionId, creatureId }, `magicpot/${creatureId}`)
  }

  /** Readies a conversation once: its model, the way to it, and the watcher. */
  const prepare = async (sessionId: string, creatureId: string): Promise<Conversation> => {
    const from = await current()
    const known = from.conversations.get(creatureId)
    if (known !== undefined) {
      const conversation = await known.ready
      if (conversation.sessionId === sessionId && conversation.unsure !== true) return conversation
      forget(from, creatureId)
    }
    const begin = async (entry: Entry): Promise<Conversation> => {
      await making
      const { llm, former, ...found } = await findCreature(from, sessionId, creatureId)
      if (found.creatureId !== creatureId) throw new KtPanelRefusal(404, NOT_OPEN)
      if (from.unread === true) await readChoices(from).catch(problem)
      const program = !found.own && from.programs.has(creatureId)
      if (!program) await adoptChoice(from, sessionId, creatureId, former).catch(problem)
      if (!program && ktPanelProgramOf(llm) !== undefined)
        problem(
          new Error('An agent that named the account of a program was given a MagicPot model.')
        )
      const contextTokens = program ? 0 : modelFor(creatureId).contextTokens
      if (!program) await register(from, sessionId, creatureId, contextTokens)
      const conversation: Conversation = {
        ...found,
        sessionId,
        contextTokens,
        ...(program ? { program } : {})
      }
      entry.value = conversation
      setRoute(creatureId)
      await watch(from, conversation)
      // Another agent made it on the account of a program, on which it may be working already.
      // It has its model of MagicPot now; what it has begun is ended.
      const account = ktPanelProgramOf(llm)
      if (
        account !== undefined &&
        !program &&
        !found.own &&
        !pending.has(creatureId) &&
        !unaskedGate.agreed(`program:${account}`)
      ) {
        const name = found.name ?? creatureId
        const called = KT_PANEL_PROGRAM_NAMES[account] ?? account
        await hold(creatureId).then(
          () => tellOnce(creatureId, ktPanelSwitchedSaid(name, called, language)),
          (error: Error) => tellOnce(creatureId, error.message)
        )
      }
      return conversation
    }
    const entry = {} as Entry
    entry.ready = begin(entry)
    from.conversations.set(creatureId, entry)
    try {
      return await entry.ready
    } catch (error) {
      if (from.conversations.get(creatureId) === entry) forget(from, creatureId)
      throw error
    }
  }

  /** The model that a creature had when it was given its own again. */
  const corrected = new Map<string, string>()
  /** Creatures that share their name with another of their session. */
  const namesakes = new Set<string>()

  /**
   * The creature that a frame of the page is for. One that cannot be told for certain is refused:
   * what is meant for another must never reach the creature of the connection.
   */
  const addresseeOf = async (sessionId: string, bound: string, tab: unknown): Promise<string> => {
    if (typeof tab !== 'string') return bound
    const session = await activeSession(await current(), sessionId)
    // Stripped as KohakuTerrarium strips it, so that both mean the same one.
    const called = ktStrip(tab)
    const found = ktPanelAddressee(session?.creatures, called, bound, (id) => seenNames.get(id))
    if (found !== undefined) return found
    throw new KtPanelRefusal(
      404,
      typeof language === 'string' && /^zh/i.test(language)
        ? '这个对话里找不到它要发给的智能体，或者有重名的，没有发出。'
        : 'The agent this was meant for cannot be told apart in this conversation, so nothing was sent.'
    )
  }
  /** Each answer that goes with a message is for a creature of the same session. */
  const assertAnswered = async (
    sessionId: string,
    bound: string,
    answers: unknown
  ): Promise<void> => {
    for (const answer of Array.isArray(answers) ? answers.filter(isRecord) : [])
      await addresseeOf(sessionId, bound, answer.target)
  }

  /** Counts the stops of the user, and keeps which was the last one of each conversation. */
  let stopCount = 0
  const lastStop = new Map<string, number>()
  /** Before something that starts a turn, so that the user learns at once why it cannot. */
  const readyForTurn = async (
    sessionId: string,
    creatureId: string,
    stopsBefore: number
  ): Promise<void> => {
    const conversation = await prepare(sessionId, creatureId)
    setRoute(creatureId)
    warnModel(creatureId)
    if (conversation.own) await checkGate(creatureId)
    await requireAsked(creatureId, true)
    // KohakuTerrarium had nothing to stop yet, and would now begin what the user has stopped.
    if ((lastStop.get(creatureId) ?? 0) > stopsBefore)
      throw new KtPanelRefusal(400, 'Stopped before it was sent.')
    turns.expected(creatureId)
  }

  /**
   * Refuses a command that may not run here, and readies the conversation for what asks the model.
   * `alwaysSends` is for an edit, which KohakuTerrarium takes as a message whatever it says.
   */
  const admitLine = async (
    sessionId: string,
    creatureId: string,
    content: unknown,
    stopsBefore: number,
    alwaysSends = false
  ): Promise<void> => {
    const typed = ktPanelTyped(content)
    if (typed !== null) {
      const { use, works, adds } = await commandUse(sessionId, creatureId, typed)
      if (use === 'refused') throw commandRefused(content, typed.name)
      // A command can have KohakuTerrarium load an agent, as `/spawn`, `/fork` and `/start` do.
      await restoreAgent(await current())
      if (use === 'runs' && !alwaysSends) {
        if (!works) {
          // One of these shortens the conversation, which needs the way to the model.
          await prepare(sessionId, creatureId).then(() => setRoute(creatureId), problem)
          return
        }
        // It sets the agent to work, so it is asked about like a message.
        await prepare(sessionId, creatureId)
        setRoute(creatureId)
        await requireAsked(creatureId, true, { starting: typed.name === 'start' })
        if (adds) await assertKeepsTasks(await current(), creatureId)
        return
      }
    }
    await readyForTurn(sessionId, creatureId, stopsBefore)
  }
  /**
   * The list of an agent's notes names the projects that are gone, as the page of the notes does,
   * so it is looked at first and refused the same way.
   */
  const assertNamesNoOtherProject = async (
    sessionId: string,
    creatureId: string
  ): Promise<void> => {
    const notes = await askJson(await current(), 'GET', pathTo({ sessionId, creatureId }, 'memory'))
    if (!ktPanelNamesNoOtherProject(notes)) throw new KtPanelRefusal(403, KT_PANEL_FORMER_NOTES)
  }
  const commandUse = async (
    sessionId: string,
    creatureId: string,
    typed: NonNullable<ReturnType<typeof ktPanelTyped>>
  ): Promise<{ use: ReturnType<typeof ktPanelUse>; works: boolean; adds: boolean }> => {
    const from = await current()
    const inventory = await askJson(
      from,
      'GET',
      pathTo({ sessionId, creatureId }, 'command-inventory')
    )
    const use = ktPanelUse(typed, inventory, leftOut(from))
    if (use !== 'refused' && ktPanelListsNotes(typed, inventory))
      await assertNamesNoOtherProject(sessionId, creatureId)
    const works = ktPanelSetsToWork(typed, inventory)
    return { use, works, adds: ktPanelAddsTimer(typed, inventory) }
  }
  const commandRefused = (content: unknown, name: string): KtCommandRefused => {
    const [part] = Array.isArray(content) ? content.filter(isRecord) : []
    const why =
      name === 'spawn' && run?.running.spawnJoins === false
        ? ktPanelSaid(KT_PANEL_NO_SPAWN, language)
        : undefined
    return new KtCommandRefused(String(part?.text ?? ''), name, language, why)
  }

  const isOwn = (from: Run, sessionId: unknown): Promise<boolean> =>
    typeof sessionId !== 'string'
      ? Promise.resolve(false)
      : assertOwn(from, sessionId).then(
          () => true,
          (error: unknown) => {
            if (error instanceof KtPanelRefusal) return false
            throw error
          }
        )
  /** The rows of this project in an answer about open conversations. */
  const ownList = async (from: Run, value: unknown): Promise<unknown> => {
    const rows = await ownRows(isRecord(value) ? value.rows : value)
    for (const row of rows) from.rows.add(String(row.id))
    if (!isRecord(value)) return rows
    const gone = Array.isArray(value.gone) ? value.gone : []
    return { ...value, rows, gone: gone.filter((id) => from.rows.has(String(id))) }
  }
  const ownProjects = async (value: unknown): Promise<unknown> => {
    if (!isRecord(value) || !Array.isArray(value.projects)) return null
    const workDir = await options.workDir()
    const projects: unknown[] = []
    for (const project of value.projects.filter(isRecord))
      if (await ofProject(project.path, workDir)) projects.push(project)
    // How many conversations are in no project says something about other folders.
    const unassigned = { session_count: 0, running_count: 0, last_active: null }
    return { projects, unassigned }
  }
  /**
   * The saved conversations of this project. KohakuTerrarium lists those of all projects, page by
   * page, so all pages are read.
   */
  /** There are more saved conversations than are looked through. */
  let savedCut = false
  const notOpen = (): KtPanelRefusal =>
    new KtPanelRefusal(404, savedCut ? NOT_OPEN_OLDER : NOT_OPEN)
  /** Said once, in the conversations that are open. */
  const noteCut = (): void => {
    savedCut = true
    if (told.has('saved-cut')) return
    for (const creatureId of run?.conversations.keys() ?? []) {
      told.add('saved-cut')
      tellPages(creatureId, new KtPanelRefusal(404, OLDER_NOT_LISTED))
    }
  }
  const savedRows = async (
    from: Run,
    query: URLSearchParams,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>[]> => {
    const rows: unknown[] = []
    for (let offset = 0; offset < MOST_SAVED; offset += SAVED_PAGE) {
      query.set('offset', String(offset))
      query.set('limit', String(SAVED_PAGE))
      const listed = await askJson(from, 'GET', `/api/sessions?${query}`, undefined, signal)
      const page = isRecord(listed) && Array.isArray(listed.sessions) ? listed.sessions : []
      rows.push(...page)
      if (page.length < SAVED_PAGE) break
      if (offset + SAVED_PAGE >= MOST_SAVED) noteCut()
    }
    return ownRows(rows)
  }
  /** One page of them, counted by themselves. */
  const savedPage = (
    rows: Record<string, unknown>[],
    offset: number,
    limit: number
  ): Record<string, unknown> => ({
    sessions: rows.slice(offset, offset + limit),
    total: rows.length,
    offset,
    limit,
    hidden: 0
  })
  /** Every name of this project: of running and open conversations, and of saved ones. */
  const ownNames = async (from: Run): Promise<Set<string>> => {
    const open = await ownRows(await askJson(from, 'GET', '/api/sessions/open'))
    const saved = await savedRows(from, new URLSearchParams())
    const names = [
      ...open.flatMap((row) => [row.saved_name, row.runtime_id]),
      ...saved.map((row) => row.name)
    ]
    return new Set(names.filter((name): name is string => typeof name === 'string'))
  }
  /** Saved names of this project: of what is open, and of what was closed. */
  const assertOwnSaved = async (from: Run, savedName: string): Promise<void> => {
    if (!(await ownNames(from)).has(savedName)) throw notOpen()
  }
  /**
   * Each name exactly as this project has it: KohakuTerrarium also takes a part of a name for a
   * saved conversation.
   */
  const assertOwnAll = async (from: Run, names: readonly string[]): Promise<void> => {
    if (names.length === 0) return
    const own = await ownNames(from)
    if (!names.every((name) => own.has(name))) throw notOpen()
  }
  /** `name` is the id of a running conversation or the name that one is saved by. */
  const assertOwnName = async (from: Run, name: string): Promise<void> => {
    if (await isOwn(from, name)) return
    await assertOwnSaved(from, name)
  }
  /** Before conversations are deleted: whatever of them runs here is let go of first. */
  const letGo = async (from: Run, names: readonly string[]): Promise<void> => {
    const open = await ownRows(await askJson(from, 'GET', '/api/sessions/open'))
    const sessions = new Set(
      open.filter((row) => names.includes(String(row.saved_name))).map((row) => row.runtime_id)
    )
    for (const [creatureId, { value }] of [...from.conversations]) {
      if (value === undefined || !sessions.has(value.sessionId)) continue
      await turns.stop(creatureId)
      forget(from, creatureId)
    }
  }
  /** The session of this project that has the creature of this id or name. */
  const sessionWith = async (from: Run, creature: string): Promise<string> => {
    const rows = await askJson(from, 'GET', '/api/sessions/active')
    for (const row of Array.isArray(rows) ? rows.filter(isRecord) : []) {
      if (!(await isOwn(from, row.session_id))) continue
      const session = await activeSession(from, String(row.session_id))
      const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
      if (creatures.some((item) => item.creature_id === creature || item.name === creature))
        return String(row.session_id)
    }
    throw new KtPanelRefusal(404, NOT_OPEN)
  }

  /** The canvases of all conversations, of which those of this project are kept. */
  const ownPearls = async (
    from: Run,
    query: URLSearchParams,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> => {
    const offset = Math.max(0, Math.trunc(Number(query.get('offset'))) || 0)
    const limit = Math.max(1, Math.trunc(Number(query.get('limit'))) || 60)
    const names = await ownNames(from)
    const pearls: Record<string, unknown>[] = []
    const sessions: Record<string, unknown> = {}
    let unread = 0
    for (let at = 0; at < MOST_SAVED; at += SAVED_PAGE) {
      query.set('offset', String(at))
      query.set('limit', String(SAVED_PAGE))
      const found = await askJson(from, 'GET', `/api/pearls?${query}`, undefined, signal)
      const all = isRecord(found) ? found : {}
      const page = Array.isArray(all.pearls) ? all.pearls.filter(isRecord) : []
      for (const pearl of page) {
        if (!names.has(String(pearl.session))) continue
        const copies = Array.isArray(pearl.in_sessions) ? pearl.in_sessions : []
        pearls.push({ ...pearl, in_sessions: copies.filter((name) => names.has(String(name))) })
      }
      for (const [name, row] of Object.entries(isRecord(all.sessions) ? all.sessions : {}))
        if (names.has(name)) sessions[name] = row
      unread = typeof all.unread === 'number' ? all.unread : 0
      if (page.length < SAVED_PAGE) break
    }
    const total = pearls.length
    const shown = pearls.slice(offset, offset + limit)
    return { pearls: shown, sessions, projects: [], total, cut: 0, unread }
  }

  /** What the user is asked about before a canvas goes. */
  const pearlTitle = async (
    from: Run,
    route: Extract<KtPanelRoute, { kind: 'delete-pearl' }>
  ): Promise<string> => {
    const saved = route.path.startsWith('/api/pearls/')
    const list = route.path.slice(0, route.path.lastIndexOf('/'))
    const found = await askJson(from, 'GET', saved ? route.path : list)
    const all = isRecord(found) && Array.isArray(found.pearls) ? found.pearls.filter(isRecord) : []
    // A saved one is read with what else KohakuTerrarium knows of it, the list holds each alone.
    const one = isRecord(found) ? found.pearl : undefined
    const pearl = saved ? one : all.find((item) => item.pearl_id === route.pearlId)
    if (!isRecord(pearl)) throw new KtPanelRefusal(404, FAILED)
    return typeof pearl.title === 'string' && pearl.title !== '' ? pearl.title : route.pearlId
  }

  /** The page asks to change a file. Every place it names has to be in the project. */
  const writeFile = async (
    op: 'write' | 'mkdir' | 'rename' | 'delete',
    sent: unknown
  ): Promise<Record<string, unknown>> => {
    const body = isRecord(sent) ? sent : {}
    const workDir = await options.workDir()
    const place = async (value: unknown): Promise<string> => {
      if (typeof value !== 'string' || value === '')
        throw new KtPanelRefusal(400, 'Unsupported message.')
      const at = path.resolve(workDir, value)
      // The folder of the project itself stays where it is.
      if (!(await writableIn(at, workDir)) || (op !== 'write' && (await samePlace(at, workDir))))
        throw new KtPanelRefusal(404, 'Only the folder of this project can be changed here.')
      return at
    }
    if (op === 'rename')
      return { old_path: await place(body.old_path), new_path: await place(body.new_path) }
    const at = await place(body.path)
    if (op !== 'write') return { path: at }
    if (typeof body.content !== 'string') throw new KtPanelRefusal(400, 'Unsupported message.')
    return { path: at, content: body.content }
  }

  /**
   * A terminal opens in the folder the creature works in, which for one that joined later can be
   * another than that of its session. That folder is returned.
   */
  const assertWorksHere = async (
    from: Run,
    sessionId: string,
    creatureId: string,
    refusal = 'A terminal can only be opened in the folder of this project.'
  ): Promise<string> => {
    await assertOwn(from, sessionId)
    const session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const pwd = creatures.find((item) => item.creature_id === creatureId)?.pwd
    if (typeof pwd !== 'string' || !(await insidePlace(pwd, await options.workDir())))
      throw new KtPanelRefusal(404, refusal)
    return pwd
  }

  /**
   * The configuration that the page names for a new agent: undefined for MagicPot's own. A path of
   * another computer is not even looked at, and a relative one could mean MagicPot's folder.
   */
  const agentConfig = async (from: Run, value: unknown): Promise<string | undefined> => {
    if (value === OWN_AGENT.path) return undefined
    const workDir = await options.workDir()
    if (
      typeof value !== 'string' ||
      !(path.isAbsolute(value) || value.startsWith('@')) ||
      !(await mayLookAt(value, workDir))
    )
      throw new KtPanelRefusal(404, 'This configuration cannot be used here.')
    const own = from.running.creaturePath
    const within = path.relative(own, value)
    const below = !within.startsWith('..') && !path.isAbsolute(within)
    return below || (await samePlace(value, own)) || (await insidePlace(value, own))
      ? undefined
      : value
  }
  /** For where only other agents may be added. */
  const otherConfig = async (from: Run, value: unknown): Promise<string> => {
    const config = await agentConfig(from, value)
    if (config === undefined) throw new KtPanelRefusal(404, KT_PANEL_ONE_AGENT)
    return config
  }
  /** A creature of the session, by its id or by the name that only it has. */
  const memberOf = async (from: Run, sessionId: string, ref: unknown): Promise<string> => {
    if (typeof ref !== 'string') throw new KtPanelRefusal(404, NOT_OPEN)
    return (await findCreature(from, sessionId, ref)).creatureId
  }
  /** The session of this project that has the creature of this id now. */
  const homeOf = async (
    from: Run,
    ref: unknown
  ): Promise<{ sessionId: string; alone: boolean } | undefined> => {
    const rows = await askJson(from, 'GET', '/api/sessions/active')
    let failed: unknown
    for (const row of Array.isArray(rows) ? rows.filter(isRecord) : []) {
      try {
        if (!(await isOwn(from, row.session_id))) continue
        const session = await activeSession(from, String(row.session_id))
        const creatures = Array.isArray(session?.creatures)
          ? session.creatures.filter(isRecord)
          : []
        if (creatures.some((item) => item.creature_id === ref))
          return { sessionId: String(row.session_id), alone: creatures.length === 1 }
      } catch (error) {
        // One that cannot be read hides only what is in it.
        failed = error
      }
    }
    if (failed !== undefined) throw failed
    return undefined
  }
  /** The creature of this id in any session of this project. */
  const memberAnywhere = async (from: Run, ref: unknown): Promise<string | undefined> =>
    (await homeOf(from, ref)) === undefined ? undefined : String(ref)
  const stopMember = async (creatureId: string): Promise<void> => {
    lastStop.set(creatureId, (stopCount += 1))
    userStopped(creatureId)
    await turns.stop(creatureId)
  }
  /** Refuses a name that another agent of the session has, under which the page finds it. */
  const assertFreeName = async (
    from: Run,
    sessionId: string,
    name: unknown,
    creature?: string
  ): Promise<void> => {
    const session = await activeSession(from, sessionId)
    const creatures = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const taken = creatures.some(
      (item) => item.name === name && item.creature_id !== creature && item.name !== creature
    )
    if (taken) throw new KtPanelRefusal(404, 'An agent of this conversation already has this name.')
  }
  /** The names in a session are the only handle of the page, so two agents cannot share one. */
  const joined = async <T>(asked: Promise<T>): Promise<T> => {
    try {
      return await asked
    } catch (error) {
      if (error instanceof KtFailure && error.status === 409)
        throw new KtPanelRefusal(404, 'An agent of this conversation already has this name.')
      throw error
    }
  }

  /** The requests about the agents of a session and how they are wired. */
  /** A merge with its questions, each looked at. */
  const mergeAsked = async (
    from: Run,
    route: Extract<KtPanelTeamRoute, { kind: 'merge' }>
  ): Promise<string> => {
    const { channel, creature, direction } = route
    const asked = new URLSearchParams()
    const unfit = (what: string): KtPanelRefusal =>
      new KtPanelRefusal(400, `This cannot be passed on as it is: ${what}.`)
    if (channel !== undefined) {
      if (channel === '' || channel.length > 200 || !ktPanelNoVariable(channel))
        throw unfit('channel')
      asked.set('channel', channel)
    }
    if (creature !== undefined || direction !== undefined) {
      // The older one would pass over both and join the two sessions its own way.
      if (!from.running.mergeByCreature) throw new KtPanelRefusal(404, KT_PANEL_NO_JOIN_ONE)
      if (channel === undefined) throw unfit('channel')
      if (direction !== 'send' && direction !== 'listen') throw unfit('direction')
      const members: unknown[] = []
      for (const id of [route.sessionId, route.other]) {
        const session = await activeSession(from, id)
        if (Array.isArray(session?.creatures))
          members.push(...session.creatures.filter(isRecord).map((item) => item.creature_id))
      }
      if (creature === undefined || !members.includes(creature))
        throw new KtPanelRefusal(404, NOT_OPEN)
      asked.set('creature', creature)
      asked.set('direction', direction)
    }
    const query = asked.toString()
    return query === '' ? route.path : `${route.path}?${query}`
  }

  /**
   * Takes away an agent that was just made and is not to be used: its work is stopped, it is
   * removed, and it is let go of once it is gone. Where it is still there it is stopped, and what
   * the user has to be told of that is returned.
   */
  const takeAway = async (
    from: Run,
    agent: { sessionId: string; creatureId: string },
    remove: () => Promise<unknown>
  ): Promise<KtPanelRefusal | undefined> => {
    const { creatureId } = agent
    await stopMember(creatureId)
    const removed = await remove().then(
      // A machine that is away removes it later, and it goes on until then.
      (answer) => !(isRecord(answer) && Array.isArray(answer.waiting) && answer.waiting.length > 0),
      (error: unknown) => {
        // What KohakuTerrarium does not have is removed.
        if (error instanceof KtFailure && error.status === 404) return true
        problem(error)
        return false
      }
    )
    if (removed) {
      forget(from, creatureId)
      return undefined
    }
    const conversation = from.conversations.get(creatureId)?.value
    // One that could not be readied has no conversation to be held by.
    const stopped =
      conversation === undefined
        ? await askStop(from, agent)
        : await hold(creatureId).then(
            () => true,
            () => false
          )
    const said = stopped ? ktPanelNotRemovedSaid : ktPanelUnstoppedSaid
    return new KtPanelRefusal(403, said(conversation?.name ?? creatureId, language))
  }

  /**
   * Asks about each agent that was just made, and takes away those that the user does not take.
   * `existing` is the session that they were added to; without it they are a new team.
   */
  /**
   * Ends a session that this request began and that nobody said yes to. KohakuTerrarium keeps an
   * ended one in the history, so its saved one, in which nothing was done, is deleted as well.
   */
  const endUnused = async (
    from: Run,
    sessionId: string,
    made: readonly unknown[]
  ): Promise<unknown> => {
    // Read while it runs. Without a name that is surely its own nothing is deleted.
    const rows = await askJson(from, 'GET', '/api/sessions/open').catch((error: unknown) => {
      problem(error)
      return []
    })
    const open = Array.isArray(rows) ? rows.filter(isRecord) : []
    const name = open.find((row) => row.runtime_id === sessionId)?.saved_name
    const session = await activeSession(from, sessionId).catch((error: unknown) => {
      problem(error)
      return null
    })
    const inIt = Array.isArray(session?.creatures) ? session.creatures.filter(isRecord) : []
    const sure =
      // One that another has joined meanwhile holds what was said there.
      inIt.length > 0 &&
      inIt.every((item) => made.includes(item.creature_id)) &&
      typeof name === 'string' &&
      /^[A-Za-z0-9_-]+$/.test(name) &&
      open.filter((row) => row.saved_name === name).length === 1
    const at = `/api/sessions/active/${encodeURIComponent(sessionId)}/end`
    const answer = await askJson(from, 'POST', at)
    // A machine that is away ends it later, and until then it is in use.
    const waits = isRecord(answer) && Array.isArray(answer.waiting) && answer.waiting.length > 0
    if (sure && !waits) await askJson(from, 'DELETE', `/api/sessions/${name}`).catch(problem)
    return answer
  }
  const requireAskedOfNew = async (
    from: Run,
    ids: readonly unknown[],
    existing?: string
  ): Promise<void> => {
    let refused: unknown
    /** What is said of those that are still there, which matters more than why they were refused. */
    const left: string[] = []
    /** Those that stay, each with the session that it was asked about in. */
    const kept = new Map<string, string>()
    /** A removal can cut them off: they are followed to where they are now, with their yes. */
    const follow = async (): Promise<void> => {
      for (const [id, was] of kept)
        await homeOf(from, id)
          .then(async (home) => {
            if (home === undefined || home.sessionId === was) return
            unaskedGate.moved(stopKey(was, id), stopKey(home.sessionId, id))
            kept.set(id, home.sessionId)
            await prepare(home.sessionId, id)
          })
          .catch(problem)
    }
    for (const id of ids) {
      if (typeof id !== 'string') continue
      // Looked up each time: a team that falls apart goes on in sessions of other ids.
      let sessionId: string
      try {
        const home = await homeOf(from, id)
        // Not listed, so there is nothing to ask about yet: it is asked before it is given work.
        if (home === undefined) continue
        sessionId = home.sessionId
        await prepare(sessionId, id)
      } catch (error) {
        // Another failure is passed on once the others have been asked about.
        if (!(error instanceof KtPanelRefusal && error.status === 404)) refused = error
        continue
      }
      try {
        await requireAsked(id, true, { removed: true })
        kept.set(id, sessionId)
      } catch (error) {
        refused = error
        const agent = { sessionId, creatureId: id }
        const still = await takeAway(from, agent, async () => {
          // Looked up again: the user may have taken long to answer.
          const home = await homeOf(from, id)
          if (home === undefined) return undefined
          agent.sessionId = home.sessionId
          await prepare(home.sessionId, id).catch(problem)
          const at = `/api/sessions/active/${encodeURIComponent(home.sessionId)}`
          // The last one of a conversation that these began would leave it behind, empty.
          if (!home.alone || home.sessionId === existing)
            return askJson(from, 'DELETE', `${at}/creatures/${encodeURIComponent(id)}`)
          // Beside an existing conversation, one that was cut off may hold what was said there.
          return existing === undefined
            ? endUnused(from, home.sessionId, ids)
            : askJson(from, 'POST', `${at}/end`)
        })
        if (still !== undefined) left.push(still.message)
        else await follow()
      }
    }
    if (left.length > 0) throw new KtPanelRefusal(403, left.join(' '))
    if (refused !== undefined) throw refused
  }

  const answerTeam = async (
    route: KtPanelTeamRoute,
    request: IncomingMessage,
    stopsBefore: number
  ): Promise<unknown> => {
    const sent = ktPanelPlainNames(ktPanelNoInlineConfig(await readJson(request)), language)
    const from = await current()
    const session = 'sessionId' in route ? route.sessionId : ''
    const at = `/api/sessions/active/${encodeURIComponent(session)}`
    const topology = `/api/sessions/topology/${encodeURIComponent(session)}`
    if (route.kind === 'create-team') {
      const model = picked(sent.llm)
      modelFor('')
      const chosenOne = {
        configPath: await otherConfig(from, sent.config_path),
        workDir: await workFolder(sent.pwd),
        llm: FIRST_MODEL
      }
      const teamOf = (made: unknown): unknown =>
        (isRecord(made) ? (made.terrarium_id ?? made.session_id) : undefined) ??
        sessionIn(made)?.sessionId
      // A recipe can name any folder of a creature, so also MagicPot's.
      await restoreAgent(from)
      const make = (): Promise<unknown> =>
        joined(askJson(from, 'POST', route.path, ktPanelCreateBody(sent, chosenOne)))
      let newIds: unknown[] = []
      const members = async (made: unknown): Promise<[unknown, unknown[]]> => {
        const id = teamOf(made)
        const team = typeof id === 'string' ? await activeSession(from, id) : null
        const creatures = Array.isArray(team?.creatures) ? team.creatures.filter(isRecord) : []
        newIds = creatures.map((item) => item.creature_id)
        return [id, newIds]
      }
      const made = await makeAgents(from, make, members, false, model)
      try {
        await join(from, teamOf(made))
        await requireAskedOfNew(from, newIds)
      } finally {
        for (const id of newIds) pending.delete(String(id))
      }
      return made
    }
    if (route.kind === 'close-agent') {
      const home = await sessionWith(from, route.creature)
      const creatureId = await memberOf(from, home, route.creature)
      // By one of its agents KohakuTerrarium stops the whole conversation.
      const agent = `/api/sessions/active/agents/${encodeURIComponent(creatureId)}`
      return closeConversation(from, home, agent)
    }
    await assertOwn(from, session)
    if (route.kind === 'merge') {
      await assertOwn(from, route.other)
      const merged = await askJson(from, 'POST', await mergeAsked(from, route), {})
      await join(from, session)
      return merged
    }
    if (route.kind === 'add-agent' || route.kind === 'apply-recipe') {
      const program = route.kind === 'add-agent' && ofProgram(sent.llm, sent.config_path)
      const model = route.kind === 'add-agent' && !program ? picked(sent.llm) : undefined
      const config = await otherConfig(from, sent.config_path)
      if (route.kind === 'add-agent') await assertFreeName(from, session, sent.name)
      const body =
        route.kind === 'add-agent'
          ? ktPanelAgentBody(
              { ...sent, config_path: config },
              program ? String(sent.llm) : FIRST_MODEL
            )
          : { config_path: config, ...(sent.watched === true ? { watched: true } : {}) }
      if (route.kind === 'apply-recipe') await restoreAgent(from)
      const make = (): Promise<unknown> => joined(askJson(from, 'POST', route.path, body))
      let newIds: unknown[] = []
      const added = (made: unknown): [unknown, unknown[]] => {
        // Whom KohakuTerrarium says that it made: one that somebody else adds meanwhile is not
        // among them. Where it does not say, none is taken for new, and what it is heard of
        // later is looked at then.
        const answer = isRecord(made) ? made : {}
        if (route.kind === 'add-agent') newIds = [answer.creature_id]
        else newIds = Array.isArray(answer.creature_ids) ? answer.creature_ids : []
        return [session, newIds]
      }
      const made = await makeAgents(from, make, added, program, model)
      try {
        await join(from, session)
        await requireAskedOfNew(from, newIds, session)
      } finally {
        for (const id of newIds) pending.delete(String(id))
      }
      return made
    }
    if (route.kind === 'member') {
      const creatureId = await memberOf(from, session, route.creature)
      const member = `${at}/creatures/${encodeURIComponent(creatureId)}`
      if (route.action === 'look')
        return askJson(from, 'POST', `${member}/look`, { look: String(sent.look ?? '') })
      if (route.action === 'remove') {
        await stopMember(creatureId)
        forget(from, creatureId)
        return askJson(from, 'DELETE', `${member}${route.query}`)
      }
      if (route.action === 'stop') await stopMember(creatureId)
      if (route.action === 'start') {
        await restoreAgent(from)
        await prepare(session, creatureId)
        await requireAsked(creatureId, true, { starting: true })
      }
      const live = `/api/sessions/${encodeURIComponent(session)}/creatures/`
      const done = await askJson(
        from,
        'POST',
        `${live}${encodeURIComponent(creatureId)}/${route.action}`
      )
      await join(from, session)
      return done
    }
    if (route.kind === 'connect' || route.kind === 'disconnect') {
      const sender = await memberOf(from, session, sent.sender)
      const receiver =
        (route.kind === 'connect' ? await memberAnywhere(from, sent.receiver) : undefined) ??
        (await memberOf(from, session, sent.receiver))
      const body = {
        sender,
        receiver,
        ...(typeof sent.channel === 'string' ? { channel: sent.channel } : {}),
        ...(route.kind === 'connect' && typeof sent.channel_type === 'string'
          ? { channel_type: sent.channel_type }
          : {})
      }
      const done = await askJson(from, 'POST', `${topology}/${route.kind}`, body)
      await join(from, session)
      return done
    }
    if (route.kind === 'wire') {
      const creatureId = await memberOf(from, session, route.creature)
      const body = {
        channel: String(sent.channel ?? ''),
        direction: sent.direction === 'send' ? 'send' : 'listen',
        ...(typeof sent.enabled === 'boolean' ? { enabled: sent.enabled } : {})
      }
      const wire = `${topology}/creatures/${encodeURIComponent(creatureId)}/wire`
      return askJson(from, route.method, wire, body)
    }
    if (route.kind === 'outputs') {
      const creatureId = await memberOf(from, session, route.creature)
      const wiring = `/api/sessions/wiring/${encodeURIComponent(session)}`
      const outputs = `${wiring}/creatures/${encodeURIComponent(creatureId)}/outputs`
      if (route.method === 'GET') return askJson(from, 'GET', outputs)
      if (route.method === 'DELETE')
        return askJson(from, 'DELETE', `${outputs}/${encodeURIComponent(route.edge!)}`)
      // `root` is the privileged agent of the same session.
      const to = sent.to === 'root' ? 'root' : await memberOf(from, session, sent.to)
      const fields = Object.entries(sent).filter(([key]) =>
        ['with_content', 'prompt', 'prompt_format', 'allow_self_trigger'].includes(key)
      )
      return askJson(from, 'POST', outputs, { ...Object.fromEntries(fields), to })
    }
    if (route.kind === 'channel') {
      const body = ktPanelChannelBody(route.action, sent)
      if (route.action === 'send') {
        // It begins a turn of whoever listens, so the way to a model is laid for all.
        await assertOwnPictures(body?.content)
        await readyMembers(from, session)
      }
      if (route.action === 'rename') {
        // KohakuTerrarium then saves what every agent has now over what was saved.
        const now = await activeSession(from, session)
        if (!Array.isArray(now?.creatures)) throw new KtPanelRefusal(404, NOT_OPEN)
        const all = now.creatures.filter(isRecord)
        for (const item of all) await assertKeepsTasks(from, String(item.creature_id))
      }
      return askJson(from, route.method, route.path, body)
    }
    // What is left are the rooms of a team.
    const room = route as Extract<KtPanelTeamRoute, { kind: 'room' }>
    let body: Record<string, unknown> = {}
    if (room.action === 'read') body = { message_id: String(sent.message_id ?? '') }
    if (room.action === 'read-now') {
      const names = Array.isArray(sent.creatures) ? sent.creatures : undefined
      if (names !== undefined) {
        const creatures: string[] = []
        for (const name of names) creatures.push(await memberOf(from, session, name))
        body = { creatures }
      }
      await readyMembers(from, session)
    }
    if (room.action === 'stop')
      for (const [creatureId, { value }] of [...from.conversations])
        if (value?.sessionId === session) await stopMember(creatureId)
    if (room.action === 'decision') body = sent
    return askJson(from, room.method, room.path, body)
  }

  /** What the page of the graph may hear: what is of this project. */
  const graphForPage = async (from: Run, frame: Record<string, unknown>): Promise<unknown> => {
    if (frame.type === 'subscribed') return frame
    if (frame.type === 'snapshot' && isRecord(frame.snapshot)) {
      const all = Array.isArray(frame.snapshot.graphs) ? frame.snapshot.graphs : []
      const graphs: unknown[] = []
      for (const graph of all.filter(isRecord))
        if (await isOwn(from, graph.graph_id)) graphs.push(graph)
      return named({ ...frame, snapshot: { ...frame.snapshot, graphs } })
    }
    return (await isOwn(from, frame.graph_id)) ? named(frame) : null
  }

  /** The folder of a new conversation: the project's, or one in it that the page names. */
  const workFolder = async (value: unknown): Promise<string> =>
    value === undefined || value === null || value === ''
      ? options.workDir()
      : folderOfProject(value)

  /** A Gem belongs to this project when all that it looks after is in its folder. */
  const ownGem = async (gem: unknown): Promise<boolean> => {
    const places = isRecord(gem) && Array.isArray(gem.looks_after) ? gem.looks_after : []
    if (places.length === 0) return false
    const workDir = await options.workDir()
    for (const place of places)
      if (typeof place !== 'string' || !(await insidePlace(place, workDir))) return false
    return true
  }
  const assertOwnGem = async (from: Run, gem: string): Promise<Record<string, unknown>> => {
    const found = await askJson(from, 'GET', `/api/gems/${encodeURIComponent(gem)}`)
    if (!isRecord(found) || !(await ownGem(found))) throw new KtPanelRefusal(404, NOT_OPEN)
    return found
  }
  /** What a Gem is made of: a path, or a name of the list of agents, never MagicPot's own. */
  const gemCreature = async (from: Run, value: unknown): Promise<string | undefined> => {
    if (value === undefined || value === '') return value
    const refused = new KtPanelRefusal(404, 'This agent cannot be made a Gem.')
    if (typeof value !== 'string') throw refused
    if (path.isAbsolute(value)) return otherConfig(from, value)
    // Anything else would be taken for a folder next to KohakuTerrarium, where MagicPot's is.
    const listed = await askJson(from, 'GET', '/api/configs/creatures')
    for (const item of Array.isArray(listed) ? listed.filter(isRecord) : []) {
      if (await samePlace(item.path, from.running.creaturePath)) continue
      const ref = String(item.path)
      if (value === item.name || value === ref || value === ref.replace(/^@/, '')) return value
    }
    throw refused
  }
  const gemBody = async (
    from: Run,
    sent: unknown,
    fresh: boolean
  ): Promise<Record<string, unknown>> => {
    const fields = ktPanelNoInlineConfig(sent)
    const set = {
      folders: await gemFolders(fields.looks_after, fresh),
      model: FIRST_MODEL,
      creature: await gemCreature(from, fields.creature),
      fresh
    }
    return ktPanelGemBody(fields, set, language)
  }
  /** A folder that the page names: one of this project passes as it is, any other is refused. */
  const folderOfProject = async (value: unknown): Promise<string> => {
    const workDir = await options.workDir()
    if (typeof value === 'string' && path.isAbsolute(value) && (await insidePlace(value, workDir)))
      return value
    throw new KtPanelRefusal(
      404,
      typeof language === 'string' && /^zh/i.test(language)
        ? '这里只能选本项目里的文件夹。'
        : 'Only folders of this project can be chosen here.'
    )
  }
  /**
   * The folders that a Gem looks after. It belongs to the project by them, so there must be one,
   * and each in the project. Undefined leaves those of a Gem that is there as they are.
   * A new one for which none was picked looks after the folder of the project: the page sends an
   * empty list then, which does not say "look nowhere", and a Gem has to belong to a project.
   */
  const gemFolders = async (value: unknown, fresh: boolean): Promise<string[] | undefined> => {
    const none = value === undefined || value === null
    if (fresh && (none || (Array.isArray(value) && value.length === 0)))
      return [await options.workDir()]
    if (none) return undefined
    if (!Array.isArray(value) || value.length === 0)
      throw new KtPanelRefusal(
        400,
        typeof language === 'string' && /^zh/i.test(language)
          ? '至少选一个文件夹。'
          : 'Choose at least one folder.'
      )
    const folders: string[] = []
    for (const folder of value) folders.push(await folderOfProject(folder))
    return folders
  }
  /** What the page chooses when a saved conversation is opened again. */
  const resumeBody = async (
    request: IncomingMessage
  ): Promise<{ body: Record<string, unknown>; conversations: string[] }> => {
    const { body, folders, conversations } = ktPanelResumeBody(await readJson(request))
    ktPanelPlainNames(body, language)
    for (const folder of folders) await folderOfProject(folder)
    return { body, conversations }
  }
  /** A Gem shows the model that it really asks, so that the page sends back what is meant. */
  /** Gems that the user said yes to when making them, each with the configuration it had then. */
  const agreedGems = new Map<string, string>()
  let gemQuestions = 0
  const agreedGem = async (from: Run, creatureId: string): Promise<boolean> => {
    if (agreedGems.size === 0) return false
    const gem = await gemOf(from, creatureId).catch((error: unknown) => {
      problem(error)
      return undefined
    })
    return gem !== undefined && agreedGems.has(String(gem.id))
  }
  /**
   * Asked when a Gem is made. Its agent does not exist yet: KohakuTerrarium's own template asks
   * about nothing, and of another configuration it cannot be told.
   */
  const askForGem = async (body: Record<string, unknown>): Promise<boolean> => {
    const config = typeof body.creature === 'string' ? body.creature : ''
    const yes = await options
      .confirm?.({
        kind: 'unasked-agent',
        gem: true,
        key: `gem:${(gemQuestions += 1)}`,
        name: typeof body.name === 'string' && body.name !== '' ? body.name : 'Gem',
        from: config === '' ? ktPanelGemTemplateSaid(language) : ktPanelAgentFrom(config, language),
        why: config === '' ? 'does-not' : 'unknown'
      })
      .catch((error: unknown) => {
        problem(error)
        return false
      })
    return yes === true
  }
  const gemShown = (gem: unknown): unknown => {
    const models = options.models()
    if (!isRecord(gem) || typeof gem.id !== 'string' || !('model' in gem) || models.length === 0)
      return gem
    const id = gem.id
    const model = models.find((item) => item.id === gemModels.get(id)) ?? models[0]!
    return { ...gem, model: ktPanelModelName(models, model) }
  }
  /** The model of a Gem, for its agent that runs and for the ones it gets later. */
  const modelOfGem = async (
    from: Run,
    gem: string,
    creatureId: unknown,
    model: KtPanelModel | undefined
  ): Promise<void> => {
    await choose(from, `${GEM}${gem}`, model?.id)
    if (typeof creatureId !== 'string' || creatureId === '') return
    await choose(from, creatureId, model?.id)
    const conversation = from.conversations.get(creatureId)?.value
    if (conversation === undefined) return
    const { contextTokens } = modelFor(creatureId)
    if (conversation.contextTokens !== contextTokens) {
      await register(from, conversation.sessionId, creatureId, contextTokens)
      conversation.contextTokens = contextTokens
    }
    setRoute(creatureId)
  }
  const answerGem = async (
    route: Extract<KtPanelRoute, { kind: 'gem' }>,
    request: IncomingMessage,
    response: ServerResponse,
    signal: AbortSignal
  ): Promise<void> => {
    const from = await current()
    const found = await assertOwnGem(from, route.gem)
    if (route.what === 'bytes')
      return pass(
        response,
        await accepted(await from.transport.request('GET', route.path, { signal }))
      )
    if (route.what === 'change') {
      const sent = await readJson(request)
      const wanted = isRecord(sent) ? sent.model : undefined
      const model = picked(wanted)
      const change = await gemBody(from, sent, false)
      // The yes was to the configuration that the Gem had when it was made.
      if ('creature' in change && change.creature !== agreedGems.get(String(found.id)))
        agreedGems.delete(String(found.id))
      const changed = await inTheMaking(async () => {
        const answer = await askJson(from, route.method, route.path, change)
        if (wanted !== undefined) await modelOfGem(from, route.gem, found.creature_id, model)
        return answer
      })
      return sendJson(response, 200, named(gemShown(changed)))
    }
    let body: unknown
    if (route.method !== 'GET' && route.method !== 'DELETE') body = await readJson(request)
    const answer = await askJson(from, route.method, route.path, body)
    // The codes with which a chat program outside is joined to it are not for the page.
    const shown =
      route.what === 'chat' && isRecord(answer) ? { ...answer, links: [] } : gemShown(answer)
    return sendJson(response, 200, named(shown))
  }

  /** Extensions install their libraries only where they cannot reach the Python KT runs on. */
  const assertOwnLibraries = (from: Run): void => {
    if (from.running.ownLibraries) return
    throw new KtPanelRefusal(
      403,
      typeof language === 'string' && /^zh/i.test(language)
        ? '当前这份 KT 不能安装扩展包。'
        : 'This copy of KohakuTerrarium cannot install extensions.'
    )
  }
  /** What a failed install says is passed on, or the user could not tell why. */
  const installing = async (from: Run, route: string, body?: unknown): Promise<unknown> => {
    assertOwnLibraries(from)
    const answer = await from.transport.request('POST', route, { body })
    const told = parseJson(await answer.text())
    const redact = from.running.redact ?? ((text: string): string => text)
    if (answer.status >= 200 && answer.status < 300) return ktPanelWithoutSecrets(told, redact)
    const detail = isRecord(told) ? told.detail : undefined
    if (typeof detail !== 'string') throw failureOf(answer.status, told)
    // The end of what an install printed says what went wrong; the whole of a build can be far
    // longer than the box that the page shows it in.
    const why = String(ktPanelWithoutSecrets(detail, redact)).slice(-2000)
    throw new KtPanelRefusal(answer.status === 404 ? 404 : 400, why)
  }

  const shadowing = async (from: Run): Promise<Map<string, string[]> | undefined> => {
    const answer = await from.transport.request('GET', '/api/studio/packages', {})
    const told = parseJson(await answer.text())
    return answer.status === 200 ? ktPanelShadowing(told) : undefined
  }

  /** The packages and their plugins, as they are told to the user: names only, no folders. */
  const shadowingSaid = (taken: [string, string[]][], zh: boolean): string =>
    taken
      .map(([name, own]) =>
        zh ? `${name}（插件 ${own.join('、')}）` : `${name} (${own.join(', ')})`
      )
      .join(zh ? '、' : ', ')

  /**
   * What the budget plugin of one agent of this project says of its limits and of what is used.
   * Only KohakuTerrarium's own plugin is asked: the other owners of this address run code of
   * installed packages. So the request is made anew from its three fields, and no package may have
   * a plugin of that name, even where one could not take its place.
   */
  const budgetState = async (from: Run, sent: unknown, signal: AbortSignal): Promise<unknown> => {
    const fields = isRecord(sent) ? sent : {}
    const { owner, session_id: session, creature_id: creature, ...more } = fields
    if (owner !== 'plugin:budget' || typeof session !== 'string' || Object.keys(more).length > 0)
      throw new KtPanelRefusal(404, FAILED)
    // Refuses a conversation of another project, and an agent that is not of the conversation.
    const creatureId = await memberOf(from, session, creature)
    const listed = await shadowing(from)
    if (!listed || [...listed.values()].some((names) => names.includes('budget')))
      throw new KtPanelRefusal(404, FAILED)
    const body = { owner, session_id: session, creature_id: creatureId }
    return askJson(from, 'POST', '/api/extensions/owner/state', body, signal)
  }

  /**
   * Reading the module defaults loads every plugin, which the check of plugin names stops
   * (`ktPluginGuard`): KohakuTerrarium then only says that it failed. Why, where a package is why.
   */
  const askDefaults = async (from: Run, signal: AbortSignal): Promise<unknown> => {
    try {
      return await askJson(from, 'GET', '/api/settings/module-defaults', undefined, signal)
    } catch (error) {
      const listed = await shadowing(from).catch(() => undefined)
      const taken = [...(listed ?? [])].filter(([, own]) => own.length > 0)
      if (taken.length === 0) throw error
      const zh = typeof language === 'string' && /^zh/i.test(language)
      const which = shadowingSaid(taken, zh)
      throw new KtPanelRefusal(
        400,
        zh
          ? `这里现在读不出来：扩展包 ${which} 带有和 KohakuTerrarium 自带插件同名的插件。请在资源库里卸载，再试一次。`
          : `This cannot be read now: the package ${which} brings a plugin with the name of one of KohakuTerrarium's own. Uninstall it in the library, then try again.`
      )
    }
  }

  /**
   * An install that brings a plugin with the name of one of KohakuTerrarium's own is taken back
   * at once: KohakuTerrarium would not start an agent while it is there (`ktPluginGuard`). Where
   * the list of packages cannot be read, that check alone holds.
   */
  const installingNew = async (from: Run, route: string, body?: unknown): Promise<unknown> => {
    const before = await shadowing(from)
    const done = await installing(from, route, body)
    const after = before && (await shadowing(from))
    const taken = [...(after ?? [])].filter(([name, own]) => own.length > 0 && !before?.has(name))
    if (taken.length === 0) return done
    const left: string[] = []
    for (const [name] of taken) {
      const answer = await from.transport.request('POST', '/api/registry/uninstall', {
        body: { name }
      })
      await answer.text()
      if (answer.status < 200 || answer.status >= 300) left.push(name)
    }
    const zh = typeof language === 'string' && /^zh/i.test(language)
    const which = shadowingSaid(taken, zh)
    const outcome =
      left.length === 0
        ? zh
          ? '已经卸掉，没有装上。'
          : 'It was uninstalled again.'
        : zh
          ? `没能自动卸掉：请在资源库里卸载 ${left.join('、')}。装着它时智能体启动不了。`
          : `It could not be uninstalled: uninstall ${left.join(', ')} in the library. No agent starts while it is there.`
    throw new KtPanelRefusal(
      400,
      zh
        ? `扩展包 ${which} 带有和 KohakuTerrarium 自带插件同名的插件，会顶替自带的那个。${outcome}`
        : `The package ${which} brings a plugin with the name of one of KohakuTerrarium's own, which it would take the place of. ${outcome}`
    )
  }

  /** A file of the working folder of this project, for the file panel of the page. */
  const answerFiles = async (
    route: Extract<KtPanelRoute, { kind: 'files' }>,
    response: ServerResponse,
    signal: AbortSignal,
    range?: string
  ): Promise<void> => {
    const { op, params } = route
    const workDir = await options.workDir()
    const from = await current()
    if (params.session !== undefined) await assertOwn(from, params.session)
    const field = op === 'tree' || op === 'find' ? 'root' : 'path'
    const place = path.resolve(workDir, params[field]!)
    // Besides the project's folder, the panel's copies of what this project has sent are read,
    // which the messages of its conversations name.
    const copy =
      (op === 'read' || op === 'raw') &&
      (await insidePlace(place, ktSentFolder(path.dirname(from.running.creaturePath), workDir)))
    if (!copy && !(await insidePlace(place, workDir)))
      throw new KtPanelRefusal(404, 'Only the folder of this project can be opened here.')
    const query = new URLSearchParams({ ...params, [field]: place })
    const route_ = `/api/files/${op}?${query}`
    if (op !== 'raw') {
      const value = await askJson(from, 'GET', route_, undefined, signal)
      return sendJson(response, 200, await onlyInside(value, workDir))
    }
    return passFile(from, route_, range, response, signal)
  }
  const pass = (response: ServerResponse, answer: KtTransportResponse): Promise<void> => {
    const sent = {
      'content-length': answer.contentLength,
      'content-range': answer.contentRange,
      'accept-ranges': answer.acceptRanges,
      'content-disposition': answer.contentDisposition
    }
    response.writeHead(answer.status, {
      ...HEADERS,
      'content-type': answer.contentType ?? 'application/octet-stream',
      ...Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== undefined))
    })
    return pipeline(answer.body, response)
  }
  /**
   * A file, or the part of it that the page asks for, so that a sound or a video can be moved in.
   * That there is no such part is an answer of its own, which the page's player understands.
   */
  const passFile = async (
    from: Run,
    route_: string,
    range: string | undefined,
    response: ServerResponse,
    signal: AbortSignal
  ): Promise<void> => {
    if (range !== undefined && !(range.length <= 200 && RANGE.test(range)))
      throw new KtPanelRefusal(400, 'This cannot be passed on as it is: range.')
    const answer = await from.transport.request('GET', route_, { signal, range })
    return pass(response, answer.status === 416 ? answer : await accepted(answer))
  }

  // --- requests

  /** A failure carries what KohakuTerrarium says of it, which the user needs to act on. */
  const failureOf = (status: number, told: unknown): KtFailure =>
    new KtFailure(status, isRecord(told) ? told.detail : undefined)
  const accepted = async (answer: KtTransportResponse): Promise<KtTransportResponse> => {
    if (answer.status >= 200 && answer.status < 300) return answer
    throw failureOf(answer.status, parseJson(await answer.text().catch(() => '')))
  }
  const askJson = async (
    from: Run,
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<unknown> => {
    const answer = await from.transport.request(method, path, { body, signal })
    const told = parseJson(await answer.text())
    if (answer.status >= 200 && answer.status < 300) return told
    throw failureOf(answer.status, told)
  }

  /** With the model that the conversation has got since KohakuTerrarium answered. */
  const sessionNow = (from: Run, sessionId: string, answer: unknown): Promise<unknown> =>
    askJson(from, 'GET', `/api/sessions/active/${encodeURIComponent(sessionId)}`).then(
      (session) =>
        isRecord(answer) && isRecord(answer.session) ? { ...answer, session } : session,
      () => answer
    )

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const stopsBefore = stopCount
    const asked = ktPanelRoute(request.method ?? '', request.url ?? '')
    if (asked === null) throw new KtPanelRefusal(404, 'This is not available in MagicPot.')
    const route =
      'creatureId' in asked && 'path' in asked
        ? await withCreatureId(await current(), asked)
        : asked
    const reply = (value: unknown): void => sendJson(response, 200, named(value))
    // For what only reads: nobody waits any more when the page is gone.
    const gone = new AbortController()
    response.once('close', () => gone.abort())

    switch (route.kind) {
      case 'capabilities':
        return sendJson(response, 200, {
          schema: 1,
          auth: {
            host_token: { enabled: true },
            admin_token: { enabled: false },
            multi_user: { enabled: false }
          }
        })
      case 'models':
        return sendJson(response, 200, ktPanelModels(options.models()))
      case 'refused':
        throw new KtPanelRefusal(route.status, route.message)
      case 'default-model': {
        // As KohakuTerrarium answers it: an empty name says that there is none.
        const models = options.models()
        const [first] = models
        return sendJson(response, 200, {
          default_model: first === undefined ? '' : ktPanelModelName(models, first),
          unknown_option: false
        })
      }
      case 'setup':
        return sendJson(response, 200, KT_PANEL_SETUP_DONE)
      case 'answer':
        return sendJson(response, 200, route.value)
      case 'creatures': {
        const from = await current()
        const listed = await askJson(from, 'GET', '/api/configs/creatures')
        const others: unknown[] = []
        for (const item of Array.isArray(listed) ? listed.filter(isRecord) : [])
          if (!(await samePlace(item.path, from.running.creaturePath))) others.push(item)
        return sendJson(response, 200, [OWN_AGENT, ...others])
      }
      case 'terrariums': {
        const listed = await askJson(await current(), 'GET', route.path)
        return sendJson(response, 200, listed)
      }
      case 'folders': {
        const workDir = await options.workDir()
        const folders = { cwd: workDir, workdir: workDir, last_workdir: workDir }
        return sendJson(response, 200, { ...folders, platform: process.platform })
      }
      case 'host': {
        const from = await current()
        const host = await askJson(from, 'GET', route.path, undefined, gone.signal)
        const said = isRecord(host) && typeof host.version === 'string' ? host.version : ''
        const version = versionSaid(from, said)
        return sendJson(response, 200, { name: '', version, admin_token: 'off', user: null })
      }
      case 'diagnostics': {
        const from = await current()
        const all = await askJson(from, 'GET', route.path, undefined, gone.signal)
        const shown = ktPanelDiagnostics(all)
        if (typeof shown.version === 'string') shown.version = versionSaid(from, shown.version)
        return sendJson(response, 200, shown)
      }
      case 'prefs': {
        const found = await askJson(await current(), 'GET', route.path, undefined, gone.signal)
        const values = ktPanelPrefs(isRecord(found) ? found.values : undefined)
        return sendJson(response, 200, { values })
      }
      case 'save-prefs': {
        const sent = await readJson(request)
        const asked = isRecord(sent) ? sent.values : undefined
        // What names a folder is not saved; the page keeps its own copy, and nothing is said of it.
        const body = { values: ktPanelPrefs(asked) }
        const saved = await askJson(await current(), 'POST', route.path, body)
        const values = ktPanelPrefs(isRecord(saved) ? saved.values : undefined)
        return sendJson(response, 200, { values })
      }
      case 'list': {
        const from = await current()
        const rows = await askJson(from, 'GET', route.path, undefined, gone.signal)
        return reply(await ownList(from, rows))
      }
      case 'active-list': {
        const from = await current()
        const rows = await askJson(from, 'GET', route.path, undefined, gone.signal)
        const own: unknown[] = []
        for (const row of Array.isArray(rows) ? rows.filter(isRecord) : [])
          if (await isOwn(from, row.session_id)) own.push(row)
        return reply(own)
      }
      case 'graph-snapshot': {
        const from = await current()
        const snapshot = await askJson(from, 'GET', route.path, undefined, gone.signal)
        const all = isRecord(snapshot) && Array.isArray(snapshot.graphs) ? snapshot.graphs : []
        const graphs: unknown[] = []
        for (const graph of all.filter(isRecord))
          if (await isOwn(from, graph.graph_id)) graphs.push(graph)
        return reply({ version: isRecord(snapshot) ? snapshot.version : 0, graphs })
      }
      case 'rooms': {
        const from = await current()
        const rooms = await askJson(from, 'GET', route.path, undefined, gone.signal)
        const own: [string, unknown][] = []
        for (const [sessionId, room] of Object.entries(isRecord(rooms) ? rooms : {}))
          if (await isOwn(from, sessionId)) own.push([sessionId, room])
        return reply(Object.fromEntries(own))
      }
      case 'projects': {
        const listed = await askJson(await current(), 'GET', route.path, undefined, gone.signal)
        return reply(await ownProjects(listed))
      }
      case 'saved-list': {
        const asked = new URLSearchParams(route.path.split('?')[1] ?? '')
        const offset = Math.max(0, Math.trunc(Number(asked.get('offset'))) || 0)
        const limit = Math.max(1, Math.trunc(Number(asked.get('limit'))) || 20)
        const rows = await savedRows(await current(), asked, gone.signal)
        return reply(savedPage(rows, offset, limit))
      }
      case 'sidebar': {
        const asked = new URLSearchParams(route.path.split('?')[1] ?? '')
        const recent = Math.max(0, Math.trunc(Number(asked.get('recent') ?? 12)) || 0)
        const from = await current()
        // The latest ones are picked from the saved ones: those of the side bar are of all
        // projects, and may hold none of this one.
        const [found, saved] = await Promise.all([
          askJson(from, 'GET', '/api/sidebar?recent=0', undefined, gone.signal),
          savedRows(from, new URLSearchParams(), gone.signal)
        ])
        const all = isRecord(found) ? found : {}
        return reply({
          open: await ownList(from, all.open),
          projects: await ownProjects(all.projects),
          recent: savedPage(saved, 0, recent)
        })
      }
      case 'files':
        return answerFiles(route, response, gone.signal, request.headers.range)
      case 'file-write': {
        const body = await writeFile(route.op, await readJson(request))
        return reply(await askJson(await current(), 'POST', `/api/files/${route.op}`, body))
      }
      case 'file-upload': {
        const workDir = await options.workDir()
        const target = path.resolve(workDir, route.target)
        if (!(await writableIn(target, workDir)) || (await samePlace(target, workDir)))
          throw new KtPanelRefusal(404, 'Only the folder of this project can be changed here.')
        const bytes = await readBytes(request, MAX_UPLOAD_BYTES)
        const query = new URLSearchParams({ path: target, replace: String(route.replace) })
        return reply(await askJson(await current(), 'POST', `/api/files/upload?${query}`, bytes))
      }
      case 'bytes': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        const answer = await from.transport.request('GET', route.path, { signal: gone.signal })
        return pass(response, await accepted(answer))
      }
      // Sent as they are: a server may have a field that reads like the model of a conversation.
      case 'mcp-list': {
        const found = await askJson(await current(), 'GET', '/api/settings/mcp')
        return sendJson(response, 200, ktPanelMcpList(found))
      }
      case 'mcp-usage': {
        const at = `/api/settings/mcp/${encodeURIComponent(route.name)}/usage`
        const from = await current()
        const found = await askJson(from, 'GET', at)
        const workDir = await options.workDir()
        const ktDir = path.dirname(from.running.creaturePath)
        // A path of this project, or of MagicPot's own run of KohakuTerrarium, is passed on. Of
        // any other one, which may be of another project, the page is given only the file's name,
        // with a number that keeps the entries of its list apart.
        let hidden = 0
        const shown: Record<string, unknown>[] = []
        for (const ref of ktPanelMcpUsage(found)) {
          const at = ref.path
          const open =
            typeof at !== 'string' ||
            (await insidePlace(at, workDir)) ||
            (await insidePlace(at, ktDir))
          shown.push(open ? ref : { ...ref, path: `${path.basename(at)} #${++hidden}` })
        }
        return sendJson(response, 200, shown)
      }
      case 'mcp-read': {
        const body = ktPanelMcpText(await readJson(request))
        const read = await askJson(await current(), 'POST', '/api/settings/mcp/read', body)
        // Only read, not kept and nothing filled in: what may not be saved is refused then.
        return sendJson(response, 200, read)
      }
      case 'mcp-add': {
        const body = ktPanelMcpServer(await readJson(request), language)
        const saved = await askJson(await current(), 'POST', '/api/settings/mcp', body)
        return sendJson(response, 200, saved)
      }
      case 'mcp-change': {
        const at = `/api/settings/mcp/${encodeURIComponent(route.name)}`
        const body =
          route.method === 'PATCH'
            ? ktPanelMcpChanges(await readJson(request), language)
            : undefined
        const saved = await askJson(await current(), route.method, at, body)
        return sendJson(response, 200, saved)
      }
      case 'mcp-test': {
        const at = `/api/settings/mcp/${encodeURIComponent(route.name)}/test`
        const body = ktPanelMcpChanges(await readJson(request), language)
        // A program may have to fetch itself first, which takes minutes.
        const tried = await askJson(await current(), 'POST', at, body, gone.signal)
        return sendJson(response, 200, tried)
      }
      case 'trigger-write': {
        const body = ktPanelTriggerBody(await readJson(request))
        const from = await current()
        await assertOwn(from, route.sessionId)
        // It will ask for a model by itself, so the way to one is laid now.
        const { creatureId } = await prepare(route.sessionId, route.creatureId)
        await assertKeepsTasks(from, creatureId)
        return reply(await askJson(from, route.method, route.path, body))
      }
      case 'trigger-delete': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        return reply(await askJson(from, 'DELETE', route.path))
      }
      case 'job': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        // Not the request that only moves a task to the background.
        const job = /\/tasks\/([^/?]+)\/stop(?:\?|$)/.exec(route.path)?.[1]
        // A canvas call is stopped here first: KohakuTerrarium's stop does not reach MagicPot.
        const heard = job === undefined ? undefined : turns.cancelCall(route.creatureId, job)
        if (heard === undefined) return reply(await askJson(from, 'POST', route.path))
        await heard
        const answer = await from.transport.request('POST', route.path)
        const told = parseJson(await answer.text())
        // Having heard what became of the call, KohakuTerrarium may hold it for ended already.
        if (answer.status === 404) return reply({ status: 'cancelled', job_id: job })
        if (answer.status >= 200 && answer.status < 300) return reply(told)
        throw failureOf(answer.status, told)
      }
      case 'saved-read': {
        const from = await current()
        await assertOwnName(from, route.savedName)
        const found = await askJson(from, 'GET', route.path, undefined, gone.signal)
        return reply(ktPanelStopHistory(found, await stops.all(), language, answerOf))
      }
      case 'saved-bytes': {
        const from = await current()
        await assertOwnName(from, route.savedName)
        const answer = await from.transport.request('GET', route.path, { signal: gone.signal })
        return pass(response, await accepted(answer))
      }
      case 'saved-post': {
        const from = await current()
        await assertOwnName(from, route.savedName)
        return reply(await askJson(from, 'POST', route.path))
      }
      case 'saved-write': {
        const sent = await readJson(request)
        const value = isRecord(sent) ? sent[route.field] : undefined
        if (typeof value !== 'string') throw new KtPanelRefusal(400, 'Unsupported message.')
        const from = await current()
        await assertOwnName(from, route.savedName)
        return reply(await askJson(from, 'PUT', route.path, { [route.field]: value }))
      }
      case 'delete-saved': {
        const from = await current()
        await assertOwnName(from, route.savedName)
        // Those that are one with it on other computers go along, so they are looked at too.
        if (route.team) {
          const name = encodeURIComponent(route.savedName)
          const found = await askJson(from, 'GET', `/api/sessions/${name}/deletion?team=true`)
          const ids = isRecord(found) && Array.isArray(found.session_ids) ? found.session_ids : []
          const names = await ownNames(from)
          if (!ids.every((id) => names.has(String(id)))) throw notOpen()
        }
        await letGo(from, [route.savedName])
        const answer = await askJson(from, 'DELETE', route.path)
        from.own.delete(route.savedName)
        await stops.forget(route.savedName).catch(problem)
        return reply(answer)
      }
      case 'delete-several': {
        const sent = await readJson(request)
        const wanted = ktPanelNames(sent)
        const from = await current()
        // One of another project refuses them all.
        const own = await ownNames(from)
        if (!wanted.every((name) => own.has(name))) throw notOpen()
        const deletes = route.path === '/api/sessions/delete'
        if (deletes) await letGo(from, wanted)
        const artifacts = isRecord(sent) && sent.artifacts === true
        const body = deletes ? { names: wanted, artifacts } : { names: wanted }
        const answer = await askJson(from, 'POST', route.path, body)
        if (deletes)
          for (const name of wanted) {
            from.own.delete(name)
            await stops.forget(name).catch(problem)
          }
        return reply(answer)
      }
      case 'marks': {
        const from = await current()
        const marks = await askJson(from, 'GET', route.path, undefined, gone.signal)
        const own = await ownNames(from)
        const mine = (value: unknown): unknown[] =>
          (Array.isArray(value) ? value : []).filter((name) => own.has(String(name)))
        const all = isRecord(marks) ? marks : {}
        return reply({ pinned: mine(all.pinned), hidden: mine(all.hidden) })
      }
      case 'set-marks': {
        const sent = await readJson(request)
        const wanted = ktPanelNames(sent)
        const from = await current()
        const own = await ownNames(from)
        if (!wanted.every((name) => own.has(name))) throw notOpen()
        const fields = isRecord(sent) ? sent : {}
        const body: Record<string, unknown> = { names: wanted }
        for (const mark of ['pinned', 'hidden'])
          if (typeof fields[mark] === 'boolean') body[mark] = fields[mark]
        const marks = await askJson(from, 'PUT', route.path, body)
        const mine = (value: unknown): unknown[] =>
          (Array.isArray(value) ? value : []).filter((name) => own.has(String(name)))
        const all = isRecord(marks) ? marks : {}
        return reply({ pinned: mine(all.pinned), hidden: mine(all.hidden) })
      }
      case 'pearl-list': {
        const query = new URLSearchParams(route.path.split('?')[1] ?? '')
        return reply(await ownPearls(await current(), query, gone.signal))
      }
      case 'rename': {
        const name = ktPanelNewName(await readJson(request))
        ktPanelPlainNames({ name }, language)
        const from = await current()
        const sessionId = route.sessionId ?? (await sessionWith(from, route.creature!))
        await assertOwn(from, sessionId)
        let target = route.path
        if (route.creature !== undefined) {
          // KohakuTerrarium renames whichever creature has this id, whatever the session says.
          const creatureId = await memberOf(from, sessionId, route.creature)
          await assertFreeName(from, sessionId, name, creatureId)
          const parts = target.split('/')
          parts[parts.length - 2] = encodeURIComponent(creatureId)
          target = parts.join('/')
        }
        const answer = await askJson(from, 'POST', target, { name })
        await renamed(from, sessionId)
        return reply(answer)
      }
      case 'pearl-write': {
        const body = ktPanelPearlBody(route.what, await readJson(request))
        // What a page of a canvas says reaches the agent, like a message.
        if (route.what === 'message' || route.what === 'errors')
          await readyForTurn(route.sessionId, route.creatureId, stopsBefore)
        const from = await current()
        await assertOwn(from, route.sessionId)
        return reply(await askJson(from, 'POST', route.path, body))
      }
      case 'saved-pearl-write': {
        const body = ktPanelPearlBody(route.what, await readJson(request))
        const from = await current()
        await assertOwnName(from, route.savedName)
        if (route.what === 'message') {
          const session = await sessionWith(from, route.creature)
          const { creatureId } = await findCreature(from, session, route.creature)
          await readyForTurn(session, creatureId, stopsBefore)
        }
        return reply(await askJson(from, 'POST', route.path, body))
      }
      case 'delete-pearl': {
        const from = await current()
        await assertOwnName(from, route.sessionId)
        const name = await pearlTitle(from, route)
        const yes = await options.confirm?.({ kind: 'delete-pearl', name }).catch((error) => {
          problem(error)
          return false
        })
        // Also when the page went away while the user was asked.
        if (yes !== true || gone.signal.aborted)
          throw new KtPanelRefusal(404, 'The canvas was not deleted.')
        return reply(await askJson(from, 'DELETE', route.path))
      }
      case 'upload': {
        if (route.folder === '.') ktPanelSaveName(route.name, language)
        const from = await current()
        const { creatureId } = await findCreature(from, route.sessionId, route.creatureId)
        // KohakuTerrarium writes into the folder that the agent works in, which a team may have
        // set to another than that of the conversation. It never writes over a file that is there.
        const pwd = await assertWorksHere(
          from,
          route.sessionId,
          creatureId,
          typeof language === 'string' && /^zh/i.test(language)
            ? '这个智能体的工作目录不在本项目里，不能往那里存文件。'
            : 'This agent does not work in the folder of this project, so no file is saved there.'
        )
        const workDir = await options.workDir()
        // The file goes to the attachments of the folder that the agent works in.
        const folder = path.join(pwd, 'attachments')
        const there = await lstat(folder).then(
          () => true,
          () => false
        )
        // A link with this name would take the file to where it leads.
        if (route.folder === 'attachments' && there && !(await insidePlace(folder, workDir)))
          throw new KtPanelRefusal(404, 'The attachments folder leads out of this project.')
        const bytes = await readBytes(request, MAX_UPLOAD_BYTES)
        const query = new URLSearchParams({
          path: route.name,
          session: route.sessionId,
          creature: creatureId,
          folder: route.folder
        })
        return reply(await askJson(from, 'POST', `/api/files/upload?${query}`, bytes))
      }
      case 'read': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        if (/\/history(\/|\?|$)/.test(route.path)) await written(route.sessionId)
        const found = await askJson(from, 'GET', route.path, undefined, gone.signal)
        return reply(ktPanelStopHistory(found, await stops.all(), language, answerOf))
      }
      case 'memory': {
        const from = await current()
        // The notes are of the folder that the agent works in.
        await assertWorksHere(
          from,
          route.sessionId,
          route.creatureId,
          'This agent does not work in the folder of this project, so its notes are not shown here.'
        )
        const notes = await askJson(from, 'GET', route.path, undefined, gone.signal)
        if (!ktPanelNamesNoOtherProject(notes)) throw new KtPanelRefusal(403, KT_PANEL_FORMER_NOTES)
        return reply(notes)
      }
      case 'variables': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        const found = await askJson(from, 'GET', route.path, undefined, gone.signal)
        // They are those of MagicPot's run of KohakuTerrarium, which leaves out a variable by
        // its name. So the values are looked for as well: were one of them there, under
        // whatever name, nothing is shown.
        const text = JSON.stringify(found)
        const { redact } = from.running
        if (redact === undefined || redact(text) !== text)
          throw new KtPanelRefusal(403, KT_PANEL_ENV_SECRET)
        return reply(found)
      }
      case 'channel-history': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        const session = await activeSession(from, route.sessionId)
        const channels = Array.isArray(session?.channels) ? session.channels.filter(isRecord) : []
        if (!channels.some(({ name }) => name === route.channel))
          throw new KtPanelRefusal(404, 'This conversation has no channel of this name.')
        return reply(await askJson(from, 'GET', route.path, undefined, gone.signal))
      }
      case 'extensions': {
        const from = await current()
        const listed = await askJson(from, 'GET', route.path, undefined, gone.signal)
        return reply(shownExtensions(from, listed))
      }
      case 'extension-switch': {
        const sent = await readJson(request)
        const enabled = isRecord(sent) ? sent.enabled : undefined
        const only = isRecord(sent) && Object.keys(sent).every((key) => key === 'enabled')
        if (!only || !(enabled === null || typeof enabled === 'boolean'))
          throw new KtPanelRefusal(400, 'This cannot be passed on as it is: enabled.')
        const from = await current()
        // Only one that the page is shown.
        const listed = ktPanelExtensions(await askJson(from, 'GET', '/api/extensions/ui'))
        if (!listed.packages.some((item) => item.package === route.name))
          throw new KtPanelRefusal(404, 'No extension of this name has a screen of its own.')
        const after = await askJson(from, 'PUT', route.path, { enabled })
        return reply(shownExtensions(from, after))
      }
      case 'inventory': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        const inventory = await askJson(from, 'GET', route.path, undefined, gone.signal)
        return reply(ktPanelInventory(inventory, leftOut(from)))
      }
      case 'media': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        return passFile(from, route.path, request.headers.range, response, gone.signal)
      }
      case 'create': {
        const body = ktPanelPlainNames(ktPanelNoInlineConfig(await readJson(request)), language)
        const program = ofProgram(body.llm, body.config_path)
        const model = program ? undefined : picked(body.llm)
        if (!program) modelFor('')
        const from = await current()
        const workDir = await workFolder(body.pwd)
        // Without a configuration the page means MagicPot's own agent.
        const config = await agentConfig(from, body.config_path ?? OWN_AGENT.path)
        const llm = program ? String(body.llm) : FIRST_MODEL
        const chosenOne =
          config === undefined
            ? { configPath: from.running.creaturePath, workDir }
            : { configPath: config, workDir, llm }
        if (config === undefined) await restoreAgent(from)
        const make = (): Promise<unknown> =>
          askJson(from, 'POST', route.path, ktPanelCreateBody(body, chosenOne))
        const made = (result: unknown): [unknown, unknown[]] => [
          sessionIn(result)?.sessionId,
          [sessionIn(result)?.creatureId]
        ]
        const created = await makeAgents(from, make, made, program && config !== undefined, model)
        const session = sessionIn(created)
        if (session === null) throw new Error(FAILED)
        let ready = false
        try {
          await prepare(session.sessionId, session.creatureId)
          ready = true
          await requireAsked(session.creatureId, true, { removed: true })
        } catch (error) {
          const path = `/api/sessions/active/${encodeURIComponent(session.sessionId)}`
          // A new one that is refused leaves nothing behind; deleting keeps its conversation.
          const still = await takeAway(from, session, () =>
            ready
              ? endUnused(from, session.sessionId, [session.creatureId])
              : askJson(from, 'DELETE', path)
          )
          throw still ?? error
        } finally {
          pending.delete(session.creatureId)
        }
        // The page reads the id of the agent from the answer itself.
        if (isRecord(created) && typeof created.agent_id === 'string') return reply(created)
        return reply(await sessionNow(from, session.sessionId, created))
      }
      case 'preflight': {
        const { body, conversations } = await resumeBody(request)
        const from = await current()
        await assertOwnSaved(from, route.savedName)
        await assertOwnAll(from, conversations)
        return reply(await askJson(from, 'POST', route.path, body))
      }
      case 'resume': {
        const { savedName } = route
        if (!/^[A-Za-z0-9_-]+$/.test(savedName)) throw new KtPanelRefusal(404, FAILED)
        const { body, conversations } = await resumeBody(request)
        const from = await current()
        const { contextTokens } = modelFor(savedName)
        await assertOwnSaved(from, savedName)
        await assertOwnAll(from, conversations)
        const unnamed = await askBeforeOpening(from, savedName, body, conversations)
        // KohakuTerrarium looks for the model of the conversation while it opens it, and forgets
        // the models of others when it starts.
        await profiles.set(savedName, contextTokens)
        await restoreAgent(from)
        // All of it is named before anything is readied: none is stopped while it is asked about.
        const { resumed, session, members } = await inTheMaking(async () => {
          const resumed = await askJson(from, 'POST', route.path, body)
          const session = sessionIn(resumed)
          if (session === null) throw new Error(FAILED)
          // Where the conversation cannot be read, the members are those that the resume names.
          const found = await activeSession(from, session.sessionId).catch((error: unknown) => {
            problem(error)
            return null
          })
          const answered = isRecord(resumed) ? resumed.session : undefined
          const listed = found?.creatures ?? (isRecord(answered) ? answered.creatures : undefined)
          const creatures = Array.isArray(listed) ? listed.filter(isRecord) : []
          const ids = creatures.map((item) => String(item.creature_id))
          const members = [...new Set([session.creatureId, ...ids])]
          for (const id of members) pending.add(id)
          // Loaded anew, one that runs has its tasks back. One that KohakuTerrarium keeps
          // stopped has none loaded, and one that ran already is as it was.
          if (!(isRecord(resumed) && resumed.already_running === true))
            for (const item of creatures) {
              const id = String(item.creature_id)
              held.delete(id)
              if (item.running === true) await noteTasks(from, id, false)
            }
          return { resumed, session, members }
        })
        for (const id of unnamed) agreedUnnamed.set(stopKey(session.sessionId, id), '')
        const askMembers = async (): Promise<void> => {
          // Read before anyone is asked: a no to one with scheduled tasks closes the
          // conversation, since a stop would take them. Those go first, then the other agents of
          // a program, which only stopping holds.
          const { sessionId } = session
          // Also where the file that names the agents of a program could not be read before.
          if (from.unread === true) await readChoices(from).catch(problem)
          const timed = new Set<string>()
          for (const id of members)
            if (from.programs.has(id) && (await hasTasks(from, { sessionId, creatureId: id })))
              timed.add(id)
          const rank = (id: string): number => (timed.has(id) ? 0 : from.programs.has(id) ? 1 : 2)
          for (const id of [...members].sort((a, b) => rank(a) - rank(b))) {
            try {
              await prepare(sessionId, id)
              await requireAsked(id, true, { closes: timed.has(id) })
            } catch (error) {
              problem(error)
              if (error instanceof NotOpened) {
                const at = `/api/sessions/active/${encodeURIComponent(sessionId)}`
                await closeConversation(from, sessionId, at).catch(async (failed: unknown) => {
                  problem(failed)
                  // Still open: each agent of a program without a yes is held instead.
                  for (const other of members.filter((one) => from.programs.has(one)))
                    await prepare(sessionId, other)
                      .then(() => requireAsked(other, false))
                      .catch((left: Error) => tellOnce(other, left.message))
                  throw new KtPanelRefusal(403, ktPanelNotClosedSaid(language))
                })
                throw error
              }
              if (error instanceof KtPanelRefusal) tellOnce(id, error.message)
            }
          }
        }
        try {
          try {
            await prepare(session.sessionId, session.creatureId)
          } finally {
            // Each member is asked about, also where the first cannot be readied.
            await askMembers()
          }
        } finally {
          for (const id of members) pending.delete(id)
        }
        return reply(await sessionNow(from, session.sessionId, resumed))
      }
      case 'close-session': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        return reply(await closeConversation(from, route.sessionId, route.path))
      }
      case 'gems': {
        const listed = await askJson(await current(), 'GET', route.path, undefined, gone.signal)
        const own: unknown[] = []
        for (const gem of Array.isArray(listed) ? listed : [])
          if (await ownGem(gem)) own.push(gemShown(gem))
        return reply(own)
      }
      case 'gem-options': {
        const from = await current()
        if (route.gem !== undefined) await assertOwnGem(from, route.gem)
        return reply(await askJson(from, 'GET', route.path, undefined, gone.signal))
      }
      case 'gem-create': {
        const sent = await readJson(request)
        const model = picked(isRecord(sent) ? sent.model : undefined)
        modelFor('')
        const from = await current()
        const body = await gemBody(from, sent, true)
        // A Gem wakes on its own as soon as it is made, so the question is asked before that.
        const agreed = await askForGem(body)
        const created = await inTheMaking(async () => {
          const made = await askJson(from, 'POST', route.path, body)
          if (isRecord(made) && typeof made.id === 'string') {
            // A removed Gem's id may be given out again.
            if (agreed) agreedGems.set(made.id, String(body.creature ?? ''))
            else agreedGems.delete(made.id)
            await choose(from, `${GEM}${made.id}`, model?.id)
          }
          return made
        })
        return reply(gemShown(created))
      }
      case 'gem':
        return answerGem(route, request, response, gone.signal)
      case 'looks': {
        const from = await current()
        const answer = await from.transport.request('GET', route.path, { signal: gone.signal })
        return pass(response, await accepted(answer))
      }
      case 'budget': {
        const sent = await readJson(request)
        const from = await current()
        return sendJson(response, 200, await budgetState(from, sent, gone.signal))
      }
      case 'ask': {
        const from = await current()
        const found =
          route.path === '/api/settings/module-defaults'
            ? await askDefaults(from, gone.signal)
            : await askJson(from, route.method, route.path, undefined, gone.signal)
        return sendJson(response, 200, found)
      }
      case 'install': {
        const body = ktPanelInstallBody(await readJson(request), route.from, language)
        return sendJson(response, 200, await installingNew(await current(), route.path, body))
      }
      case 'install-file': {
        const from = await current()
        assertOwnLibraries(from)
        // KohakuTerrarium takes each upload as a new package, so a second click would run a second
        // install beside the first. It is refused, not kept waiting.
        const project = await projectKey()
        if (installingFiles.has(project))
          throw new KtPanelRefusal(
            400,
            typeof language === 'string' && /^zh/i.test(language)
              ? '正在安装，请等它完成。'
              : 'An install is running. Wait until it has finished.'
          )
        installingFiles.add(project)
        try {
          const bytes = await readBytes(request, MAX_UPLOAD_BYTES)
          return sendJson(response, 200, await installingNew(from, route.path, bytes))
        } finally {
          installingFiles.delete(project)
        }
      }
      case 'update':
        return sendJson(response, 200, await installing(await current(), route.path))
      case 'uninstall': {
        const body = ktPanelUninstallBody(await readJson(request))
        const done = await askJson(await current(), 'POST', route.path, body)
        return sendJson(response, 200, done)
      }
      case 'switch': {
        const from = await current()
        await assertOwn(from, route.sessionId)
        const extensions = await askJson(from, 'GET', '/api/registry/extensions')
        if (!ktPanelBroughtByPackage(extensions, route.type, route.name))
          throw new KtPanelRefusal(
            404,
            'Only what an installed extension brings can be switched here.'
          )
        const body =
          route.method === 'GET'
            ? undefined
            : ktPanelSwitchBody(route.method, await readJson(request), language)
        return sendJson(response, 200, await askJson(from, route.method, route.path, body))
      }
      case 'prepare': {
        const from = await current()
        // Waits as long as it takes: a package may have to be installed first.
        const answer = await installingNew(from, route.path)
        if (
          isRecord(answer) &&
          typeof answer.creature === 'string' &&
          Array.isArray(answer.models)
        ) {
          const models = new Set(answer.models.filter(isRecord).map(({ id }) => id))
          prepared.set(route.program, { creature: answer.creature, models })
        }
        return sendJson(response, 200, answer)
      }
      case 'codex-login': {
        const from = await current()
        // A line for each step, passed on as it comes. A page that goes away ends the sign-in.
        const answer = await accepted(
          await from.transport.request('POST', route.path, { signal: gone.signal })
        )
        response.writeHead(200, { ...HEADERS, 'content-type': 'application/x-ndjson' })
        return pipeline(answer.body, response)
      }
      case 'create-team':
      case 'add-agent':
      case 'apply-recipe':
      case 'member':
      case 'close-agent':
      case 'connect':
      case 'disconnect':
      case 'wire':
      case 'outputs':
      case 'merge':
      case 'channel':
      case 'room':
        return reply(await answerTeam(route, request, stopsBefore))
      case 'drive-transition': {
        const body = ktPanelTransitionBody(await readJson(request))
        const from = await current()
        await assertOwn(from, route.sessionId)
        return reply(await askJson(from, 'POST', route.path, body))
      }
      case 'interrupt': {
        const sendNow = ktPanelInterruptBody(await readJson(request))
        // Not a stop: the turn makes way for a message that waits.
        if (sendNow !== undefined) {
          await readyForTurn(route.sessionId, route.creatureId, stopsBefore)
          return reply(await askJson(await current(), 'POST', route.path, sendNow))
        }
        lastStop.set(route.creatureId, (stopCount += 1))
        userStopped(route.creatureId)
        await prepare(route.sessionId, route.creatureId)
        await turns.stop(route.creatureId)
        return reply({ status: 'interrupted' })
      }
      case 'switch-model': {
        const body = await readJson(request)
        const models = options.models()
        const model = ktPanelModelOf(models, isRecord(body) ? body.model : undefined)
        if (model === undefined)
          throw new KtPanelRefusal(400, 'This model is not set up in MagicPot.')
        const conversation = await prepare(route.sessionId, route.creatureId)
        if (conversation.program === true)
          throw new KtPanelRefusal(400, 'This agent runs on the account of its program.')
        if (conversation.contextTokens !== model.contextTokens) {
          await register(await current(), route.sessionId, route.creatureId, model.contextTokens)
          conversation.contextTokens = model.contextTokens
        }
        const run = await current()
        await choose(run, route.creatureId, model.id, route.sessionId)
        // A Gem may get another agent later, which is to ask the same.
        const gem = route.creatureId.startsWith('gem_')
          ? await gemOf(run, route.creatureId)
          : undefined
        if (gem !== undefined) await choose(run, `${GEM}${String(gem.id)}`, model.id)
        setRoute(route.creatureId)
        return reply({ status: 'switched', model: ktPanelModelName(models, model) })
      }
      case 'command': {
        const sent = await readJson(request)
        if (isRecord(sent) && typeof sent.language === 'string') language = sent.language
        const conversation = await prepare(route.sessionId, route.creatureId)
        const from = await current()
        const inventory = await askJson(from, 'GET', pathTo(conversation, 'command-inventory'))
        const spawns = isRecord(sent) && sent.command === 'spawn'
        if (spawns && !from.running.spawnJoins) throw new KtPanelRefusal(404, KT_PANEL_NO_SPAWN)
        const { use, body } = ktPanelCommandBody(sent, inventory, leftOut(from))
        if (ktPanelListsNotes({ name: String(body.command), args: String(body.args) }, inventory))
          await assertNamesNoOtherProject(conversation.sessionId, conversation.creatureId)
        const line = { name: String(body.command), args: String(body.args) }
        if (use === 'turn') await readyForTurn(route.sessionId, route.creatureId, stopsBefore)
        else if (ktPanelSetsToWork(line, inventory)) {
          setRoute(route.creatureId)
          await requireAsked(route.creatureId, true, { starting: line.name === 'start' })
          if (ktPanelAddsTimer(line, inventory)) await assertKeepsTasks(from, route.creatureId)
        }
        await restoreAgent(from)
        return reply(await askJson(from, 'POST', route.path, body))
      }
      case 'input': {
        const now = turns.mark()
        const sent = await readJson(request)
        const mark = arrivedAt(isRecord(sent) ? sent.event_id : undefined, now)
        const content = isRecord(sent) ? (sent.content ?? sent.message) : undefined
        const body = ktPanelInputBody(sent, await ownAttachments(route.sessionId, content))
        if (typeof body.language === 'string') language = body.language
        await assertAnswered(route.sessionId, route.creatureId, body.answers)
        await assertOwnPictures(body.content)
        await assertViewing(route.sessionId, route.creatureId, body)
        await admitLine(route.sessionId, route.creatureId, body.content, stopsBefore)
        if (ktPanelTyped(body.content) === null) userWrote(route.creatureId, mark)
        return reply(await askJson(await current(), 'POST', route.path, body))
      }
      case 'regenerate':
      case 'edit': {
        const mark = turns.mark()
        const sent = await readJson(request)
        const content = isRecord(sent) ? sent.content : undefined
        const body =
          route.kind === 'edit'
            ? ktPanelEditBody(sent, await ownAttachments(route.sessionId, content))
            : ktPanelRegenerateBody(sent)
        await assertOwnPictures(body.content)
        await admitLine(route.sessionId, route.creatureId, body.content, stopsBefore, true)
        // An edited message is one the user has written; asked for again is none.
        if (route.kind === 'edit' && ktPanelTyped(body.content) === null)
          userWrote(route.creatureId, mark)
        // Answered after the whole turn, which goes on when the page is closed.
        return reply(await askJson(await current(), 'POST', route.path, body))
      }
      case 'go-on': {
        const body = ktPanelGoOnBody(await readJson(request))
        // Asked for again, not written: as a regenerate, it is no message of the user, so the stop of
        // the user is not taken back; readyForTurn sees that what they stopped is not begun.
        await admitLine(route.sessionId, route.creatureId, undefined, stopsBefore, true)
        return reply(await askJson(await current(), 'POST', route.path, body))
      }
      case 'go-on-session': {
        const { id } = ktPanelGoOnAllBody(await readJson(request))
        const from = await current()
        await assertOwn(from, route.sessionId)
        // As KohakuTerrarium's own go_on_with tells them: the members whose last turn one restart
        // cut off, by the id of that restart in their turn, not by their names.
        const session = await activeSession(from, route.sessionId)
        const cut: string[] = []
        for (const one of Array.isArray(session?.creatures) ? session.creatures : []) {
          if (!isRecord(one) || !isRecord(one.turn) || !isRecord(one.turn.restart)) continue
          if (`cut_off:${one.turn.restart.id}` === id && typeof one.creature_id === 'string')
            cut.push(one.creature_id)
        }
        if (cut.length === 0) throw new KtPanelRefusal(404, NOT_OPEN)
        // Asked for again, not written: no userWrote, as for the go-on of one. All of them are
        // readied before anything is sent, so that a no to one keeps the whole of it back.
        for (const creatureId of cut) await readyForTurn(route.sessionId, creatureId, stopsBefore)
        return reply(await askJson(from, 'POST', route.path, { id }))
      }
    }
  }

  const allowed = (request: IncomingMessage): boolean => {
    const header = request.headers['x-kt-host-token']
    const offered = (request.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.startsWith('kt-token.'))
      .map((part) => part.slice('kt-token.'.length))
    return [header, ...offered].some(
      (value) => typeof value === 'string' && timingSafeEqual(digest(value), tokenDigest)
    )
  }

  const server = http.createServer((request, response) => {
    void (async () => {
      if (!allowed(request)) return sendJson(response, 401, { detail: 'Not allowed.' })
      try {
        await handle(request, response)
      } catch (error) {
        const known = error instanceof KtPanelRefusal || error instanceof KtFailure
        // A page that goes away in the middle is no problem.
        if (!known && !response.destroyed) problem(error)
        sendJson(response, known ? error.status : 502, { detail: whyOf(error) })
        if (response.headersSent && !response.writableEnded) response.destroy()
      }
    })().finally(() => request.resume())
  })
  server.on('clientError', (_error, socket) => socket.destroy())

  // --- sockets

  const upgrades = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_BODY_BYTES,
    handleProtocols: (protocols) => [...protocols].find((p) => p.startsWith('kt-token.')) ?? false
  })

  const connect = async (page: WebSocket, url: string): Promise<void> => {
    const asked = ktPanelSocketRoute(url)!
    pages.set(page, null)
    // Listening starts at once, or what the page sends first would be lost.
    const link: { upstream?: KtTransportSocket; sessionId?: string; creatureId?: string } = {}
    let ready!: () => void
    let sending = new Promise<void>((resolve) => (ready = resolve))
    page.on('error', () => undefined)
    page.on('close', () => {
      pages.delete(page)
      link.upstream?.close()
    })
    page.on('message', (data) => {
      const received = parseJson(String(data))
      if (!isRecord(received)) return
      // The heartbeat of the page. It must not wait behind a message that is being checked. Only
      // the socket of a conversation answers it in KohakuTerrarium: the one of the changes would
      // take it for a new list of what to watch.
      if (received.type === 'ping') {
        if (asked.kind === 'chat' && link.upstream !== undefined)
          link.upstream.send('{"type":"ping"}')
        else page.send('{"type":"pong"}', () => undefined)
        return
      }
      if (asked.kind === 'changes') {
        sending = sending.then(() => {
          const frame = ktPanelWatchFrame(received)
          if (frame !== null) link.upstream?.send(JSON.stringify(frame))
        })
        return
      }
      if (asked.kind === 'terminal') {
        sending = sending.then(() => {
          const frame = ktPanelTerminalInput(received)
          if (frame !== null) link.upstream?.send(JSON.stringify(frame))
        })
        return
      }
      if (asked.kind !== 'chat') return
      const stopsBefore = stopCount
      const mark =
        received.type === 'input' ? arrivedAt(received.event_id, turns.mark()) : turns.mark()
      if (typeof received.language === 'string') language = received.language
      const tab = typeof received.target === 'string' ? received.target : undefined
      sending = sending
        .then(async () => {
          const sessionId = link.sessionId!
          const named = received.content ?? received.message
          const frame = ktPanelFrame(received, await ownAttachments(sessionId, named))
          // Whom the frame is for: the page has one connection for the whole session.
          const creatureId = await addresseeOf(sessionId, link.creatureId!, frame.target)
          await assertAnswered(sessionId, link.creatureId!, frame.answers)
          await assertOwnPictures(frame.content)
          await assertViewing(sessionId, creatureId, frame)
          if (frame.type === 'input') {
            await admitLine(sessionId, creatureId, frame.content, stopsBefore)
            if (ktPanelTyped(frame.content) === null) userWrote(creatureId, mark)
          } else if (frame.type === 'input_send')
            await readyForTurn(sessionId, creatureId, stopsBefore)
          else if (frame.type === 'input_edit') {
            // A message that waits is checked like one that is sent.
            const typed = ktPanelTyped(frame.content)
            if (
              typed !== null &&
              (await commandUse(sessionId, creatureId, typed)).use === 'refused'
            )
              throw commandRefused(frame.content, typed.name)
          }
          link.upstream?.send(JSON.stringify(frame))
        })
        .catch((error: unknown) => {
          const name = tab ?? run?.conversations.get(link.creatureId ?? '')?.value?.name
          if (!(error instanceof KtCommandRefused)) {
            problem(error)
            page.send(errorFrame(name, error), () => undefined)
            return
          }
          // As KohakuTerrarium answers a command that failed: the page takes the line back.
          const refused = {
            type: 'activity',
            activity_type: 'command_error',
            command: error.command,
            detail: error.message,
            source: name,
            pending_id: received.event_id,
            ts: Date.now() / 1000
          }
          page.send(JSON.stringify(refused), () => undefined)
        })
    })
    // The guide of KohakuTerrarium: nothing of it is passed on.
    if (asked.kind === 'silent') return
    const from = await current()
    const route =
      asked.kind === 'chat' || asked.kind === 'terminal' ? await withCreatureId(from, asked) : asked
    if (route.kind === 'terminal') {
      try {
        await assertWorksHere(from, route.sessionId, route.creatureId)
      } catch (error) {
        // In the form of KohakuTerrarium, so that the page shows why.
        const why = error instanceof KtPanelRefusal ? error.message : FAILED
        const data = ktPanelSaid(why, language)
        page.send(JSON.stringify({ type: 'error', data }), () => page.close())
        return
      }
    }
    if (route.kind === 'chat') {
      link.sessionId = route.sessionId
      link.creatureId = route.creatureId
      if (pages.has(page)) pages.set(page, route.sessionId)
      // Without a model a conversation can still be read. Sending something then says why not.
      await prepare(route.sessionId, route.creatureId).then(
        () => warnModel(route.creatureId),
        problem
      )
      for (const { creatureId, why } of unheard.get(route.sessionId) ?? [])
        tellPages(creatureId, new KtPanelRefusal(403, why))
      unheard.delete(route.sessionId)
      sayLeftOut()
    }
    if (page.readyState !== page.OPEN) return
    const upstream = from.transport.openSocket(route.path)
    link.upstream = upstream
    upstream.onOpen(ready)
    // Whether something of the graph belongs to the project takes asking, so it is kept in order.
    let shown = Promise.resolve()
    upstream.onMessage((text) => {
      const frame = parseJson(text)
      if (!isRecord(frame)) return
      const tell = (told: unknown): void => {
        if (told !== null) page.send(JSON.stringify(told), () => undefined)
      }
      if (route.kind === 'graph') {
        shown = shown.then(async () => tell(await graphForPage(from, frame))).catch(problem)
        return
      }
      tell(
        route.kind === 'chat'
          ? named(asStopped(from, page, route.sessionId, route.creatureId, frame))
          : route.kind === 'changes'
            ? ktPanelChangeFrame(frame)
            : ktPanelTerminalOutput(frame)
      )
    })
    upstream.onClose(() => page.close())
  }

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => undefined)
    const url = request.url ?? ''
    const refused = !allowed(request)
      ? '401 Unauthorized'
      : closed || ktPanelSocketRoute(url) === null
        ? '404 Not Found'
        : null
    if (refused !== null) {
      socket.end(`HTTP/1.1 ${refused}\r\nConnection: close\r\n\r\n`)
      return
    }
    upgrades.handleUpgrade(request, socket, head, (page) => {
      connect(page, url).catch((error: unknown) => {
        problem(error)
        page.close()
      })
    })
  })

  // --- life

  const port = await listen(server)
  let closing: Promise<void> | undefined
  return {
    endpoint: `http://127.0.0.1:${port}`,
    token,
    creaturePath: (await deps.ensure()).creaturePath,
    close: () => {
      closing ??= (async () => {
        closed = true
        await turns.close()
        forsake?.()
        if (run !== undefined) {
          deafen(run)
          for (const id of [...run.conversations.keys()]) forget(run, id)
          for (const id of laid) run.running.relay.setRoute(id, null)
        }
        for (const page of pages.keys()) page.terminate()
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
      })()
      return closing
    }
  }
}

/** A saved conversation that is not opened, after a no to one of its agents. */
class NotOpened extends KtPanelRefusal {}

/** A command line that does not run here. */
class KtCommandRefused extends KtPanelRefusal {
  constructor(
    readonly command: string,
    name: string,
    language: unknown,
    why?: string
  ) {
    super(404, why ?? ktPanelNotRun(name, language))
  }
}

class KtFailure extends Error {
  readonly status: number
  /** As KohakuTerrarium answered, before it is changed for the page. */
  readonly answered: number
  constructor(
    status: number,
    /** What KohakuTerrarium says of it, which the page shows and acts on. */
    readonly detail?: unknown
  ) {
    super(FAILED)
    // The page would take a 401 as a question for a password.
    this.answered = status
    this.status = status === 401 ? 502 : status
  }
}

/** On a port that `fetch` does not refuse. */
async function listen(server: http.Server): Promise<number> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await pickKtLoopbackPort()
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject)
          resolve()
        })
      })
      return port
    } catch (error) {
      if (attempt === MAX_LISTEN_ATTEMPTS) throw error
    }
  }
}
