import { randomBytes } from 'node:crypto'
import {
  KtProcess,
  type KtProcessOptions,
  type KtProcessState,
  type KtStartResult
} from './ktProcess'
import { startKtModelRelay, type KtModelRelay } from './ktModelRelay'
import { startKtCanvasServer, type KtCanvasServer, type KtCanvasTool } from './ktCanvasServer'
import { findKtCreatureChange, syncKtCreature } from './ktCreatureFiles'
import { ktHasOwnLibraries } from './ktOwnLibraries'
import { ktMergeTakesCreature, ktSourceVersion, ktSpawnJoins } from './ktSourceProbes'
import { ktHasTurnEvents } from './ktTurnSignals'
import { KtClient } from './ktClient'
import {
  KT_PANEL_CREATURE_CHANGED,
  KT_PANEL_CREATURE_NOT_RESTORED,
  ktPanelBoth
} from './ktPanelWords'

export type KtRuntimeProcess = {
  getState(): KtProcessState
  start(): Promise<KtStartResult>
  stop(): Promise<void>
}

export type KtRuntimeOptions = Readonly<{
  userDataDir: string
  pythonPath: string
  ktSourceRoot: string
  creatureSourceDir: string
  tools: readonly KtCanvasTool[]
  fetch: typeof fetch
  /** The user's own folder of skills, given to KT as a copy. */
  personalSkillsDir?: string
}>

export type KtRuntimeTesting = Readonly<{
  createProcess?: (options: KtProcessOptions) => KtRuntimeProcess
  createClient?: (options: { baseUrl: string; hostToken: string }) => KtClient
  afterSync?: () => Promise<void>
}>

export type KtRunning = Readonly<{
  generation: number
  creaturePath: string
  client: KtClient
  relay: KtModelRelay
  canvas: KtCanvasServer
  /** Extensions may install their libraries: they cannot reach the Python KT runs on. */
  ownLibraries: boolean
  /**
   * KT tells by the id of an agent when its turns begin and end. Where it does not, the panel
   * reads that from the conversation itself; it follows one of the two, never both.
   */
  turnEvents: boolean
  /** `/spawn` puts the new agent into the conversation it is typed in. */
  spawnJoins: boolean
  /** A merge of two sessions can wire one named agent to a channel. */
  mergeByCreature: boolean
  /** The version that KohakuTerrarium's source gives itself. */
  sourceVersion?: string
  /** `text` without the tokens of this run, for what is shown of what KT or a build printed. */
  redact?: (text: string) => string
  /**
   * To be called before a conversation is made or continued: the agent's folder is put back as it
   * ships. Throws only when that fails.
   */
  restoreCreature(): Promise<void>
  /**
   * To be called before every turn of the canvas: why it gets none, in words for the user, or null.
   * Once the agent's folder was found changed the reason stays for as long as this KohakuTerrarium
   * runs: a changed gate may be loaded in one of its conversations.
   */
  creatureTrouble(): Promise<string | null>
}>

type RuntimeSecrets = Readonly<{
  modelToken: string
  canvasToken: string
  ticketKey: string
}>

const CLOSED_ERROR = 'KT runtime is closed.'
const START_FAILED_ERROR = 'KT runtime failed to start.'
const CLEANUP_FAILED_ERROR = 'KT runtime cleanup failed.'
// For the user, in both languages: who reads it is not known here, and the panel, which knows it,
// keeps one of the two (`ktPanelSaid`). No path of the computer.
const CREATURE_CHANGED = ktPanelBoth(KT_PANEL_CREATURE_CHANGED)
const CREATURE_NOT_RESTORED = ktPanelBoth(KT_PANEL_CREATURE_NOT_RESTORED)

export class KtRuntime {
  private readonly options: KtRuntimeOptions
  private readonly testing: KtRuntimeTesting
  private readonly secrets = new Set<string>()
  private readonly createProcess: (options: KtProcessOptions) => KtRuntimeProcess
  private readonly createClient: (options: { baseUrl: string; hostToken: string }) => KtClient
  private process: KtRuntimeProcess | null = null
  private running: KtRunning | null = null
  private relay: KtModelRelay | null = null
  private canvas: KtCanvasServer | null = null
  private tokens: RuntimeSecrets | null = null
  private generation = 0
  private starting: Promise<KtRunning> | null = null
  private closing = false
  private closePromise: Promise<void> | null = null
  private creatureQueue: Promise<unknown> = Promise.resolve()

  constructor(options: KtRuntimeOptions, testing: KtRuntimeTesting = {}) {
    this.options = options
    this.testing = testing
    this.createProcess =
      testing.createProcess ??
      ((processOptions: KtProcessOptions): KtRuntimeProcess => new KtProcess(processOptions))
    this.createClient =
      testing.createClient ??
      ((clientOptions: { baseUrl: string; hostToken: string }): KtClient =>
        new KtClient(clientOptions))
  }

  private redact(text: string): string {
    let output = text
    for (const secret of this.secrets) {
      if (secret.length > 0) output = output.split(secret).join('[REDACTED]')
    }
    return output
  }

  private sanitizeError(error: unknown, fallback: string): Error {
    if (error instanceof Error) {
      return new Error(this.redact(error.message || fallback))
    }
    if (typeof error === 'string' && error.length > 0) {
      return new Error(this.redact(error))
    }
    return new Error(fallback)
  }

  private newSecret(): string {
    let value = randomBytes(32).toString('hex')
    while (this.secrets.has(value)) value = randomBytes(32).toString('hex')
    this.secrets.add(value)
    return value
  }

  private newTokens(): RuntimeSecrets {
    const modelToken = this.newSecret()
    const canvasToken = this.newSecret()
    const ticketKey = this.newSecret()
    return { modelToken, canvasToken, ticketKey }
  }

  private isProcessRunning(): boolean {
    return this.process !== null && this.process.getState().status === 'running'
  }

  private async disposeAllResources(): Promise<Error | null> {
    let firstError: Error | null = null
    const record = (error: unknown): void => {
      if (firstError === null) {
        firstError = this.sanitizeError(error, CLEANUP_FAILED_ERROR)
      }
    }

    const process = this.process
    this.process = null
    this.running = null
    if (process !== null) {
      try {
        await process.stop()
      } catch (error) {
        record(error)
      }
    }

    const canvas = this.canvas
    this.canvas = null
    if (canvas !== null) {
      try {
        await canvas.close()
      } catch (error) {
        record(error)
      }
    }

    const relay = this.relay
    this.relay = null
    if (relay !== null) {
      try {
        await relay.close()
      } catch (error) {
        record(error)
      }
    }

    this.tokens = null
    return firstError
  }

  private async startServices(): Promise<void> {
    if (this.relay !== null || this.canvas !== null || this.tokens !== null) {
      await this.disposeAllResources()
    }
    const tokens = this.newTokens()
    this.tokens = tokens

    const relay = await startKtModelRelay({
      token: tokens.modelToken,
      fetch: this.options.fetch
    })
    this.relay = relay
    if (this.closing) throw new Error(CLOSED_ERROR)

    const canvas = await startKtCanvasServer({
      token: tokens.canvasToken,
      ticketKey: tokens.ticketKey,
      tools: this.options.tools
    })
    this.canvas = canvas
    if (this.closing) throw new Error(CLOSED_ERROR)
  }

  /** One look at or copy of the agent's folder at a time: a look during a copy sees half a file. */
  private oneAtATime<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.creatureQueue.then(operation)
    this.creatureQueue = result.catch(() => undefined)
    return result
  }

  private creatureFolders(): { sourceDir: string; userDataDir: string } {
    return { sourceDir: this.options.creatureSourceDir, userDataDir: this.options.userDataDir }
  }

  /** The two methods of one run of KohakuTerrarium, which share what was seen during it. */
  private watchCreature(): Pick<KtRunning, 'restoreCreature' | 'creatureTrouble'> {
    const folders = this.creatureFolders()
    let changed = false
    // Marked before the copy, which takes the trace away; the mark stays when the copy fails.
    const differs = async (): Promise<boolean> => {
      const difference = await findKtCreatureChange(folders)
      if (difference !== null) changed = true
      return difference !== null
    }
    return {
      restoreCreature: () =>
        this.oneAtATime(async () => {
          await differs()
          try {
            await syncKtCreature(folders)
          } catch (error) {
            throw new Error(CREATURE_NOT_RESTORED, { cause: error })
          }
        }),
      creatureTrouble: () =>
        this.oneAtATime(async () => {
          // Put back here as well, for the reason says so; a copy that fails is seen below.
          if (await differs()) await syncKtCreature(folders).catch(() => undefined)
          if (!changed) return null
          return (await differs()) ? CREATURE_NOT_RESTORED : CREATURE_CHANGED
        })
    }
  }

  private async startRuntime(): Promise<KtRunning> {
    try {
      // Before KohakuTerrarium runs, so a change put right here was loaded by nobody.
      const creaturePath = await this.oneAtATime(() => syncKtCreature(this.creatureFolders()))
      if (this.closing) throw new Error(CLOSED_ERROR)
      if (this.testing.afterSync !== undefined) await this.testing.afterSync()
      if (this.closing) throw new Error(CLOSED_ERROR)

      if (this.relay === null || this.canvas === null || this.tokens === null) {
        await this.startServices()
      }
      if (this.closing) throw new Error(CLOSED_ERROR)

      const relay = this.relay
      const canvas = this.canvas
      const tokens = this.tokens
      if (relay === null || canvas === null || tokens === null) {
        throw new Error(START_FAILED_ERROR)
      }

      const ownLibraries = await ktHasOwnLibraries(
        this.options.pythonPath,
        this.options.ktSourceRoot
      )
      const turnEvents = await ktHasTurnEvents(this.options.ktSourceRoot)
      const spawnJoins = await ktSpawnJoins(this.options.ktSourceRoot)
      const mergeByCreature = await ktMergeTakesCreature(this.options.ktSourceRoot)
      const sourceVersion = await ktSourceVersion(this.options.ktSourceRoot)
      if (this.closing) throw new Error(CLOSED_ERROR)

      const processOptions: KtProcessOptions = {
        userDataDir: this.options.userDataDir,
        pythonPath: this.options.pythonPath,
        ktSourceRoot: this.options.ktSourceRoot,
        modelUrl: relay.url,
        modelToken: tokens.modelToken,
        canvasUrl: canvas.url,
        canvasToken: tokens.canvasToken,
        ticketKey: tokens.ticketKey,
        personalSkillsDir: this.options.personalSkillsDir
      }
      const process = this.createProcess(processOptions)
      this.process = process
      const started = await process.start()
      if (this.closing) throw new Error(CLOSED_ERROR)
      this.secrets.add(started.hostToken)

      const client = this.createClient({
        baseUrl: started.baseUrl,
        hostToken: started.hostToken
      })
      if (this.closing) throw new Error(CLOSED_ERROR)

      this.generation += 1
      const running: KtRunning = Object.freeze({
        generation: this.generation,
        creaturePath,
        client,
        relay,
        canvas,
        ownLibraries,
        turnEvents,
        spawnJoins,
        mergeByCreature,
        sourceVersion,
        redact: (text: string) => this.redact(text),
        ...this.watchCreature()
      })
      this.running = running
      return running
    } catch (error) {
      const safeError = this.closing
        ? new Error(CLOSED_ERROR)
        : this.sanitizeError(error, START_FAILED_ERROR)
      await this.disposeAllResources()
      throw safeError
    }
  }

  ensure(): Promise<KtRunning> {
    if (this.closing) return Promise.reject(new Error(CLOSED_ERROR))
    if (this.starting !== null) return this.starting
    if (this.running !== null && this.isProcessRunning()) {
      return Promise.resolve(this.running)
    }

    const task = this.startRuntime()
    this.starting = task
    const clear = (): void => {
      if (this.starting === task) this.starting = null
    }
    void task.then(clear, clear)
    return task
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closing = true
    this.closePromise = this.performClose()
    return this.closePromise
  }

  private async performClose(): Promise<void> {
    let firstError: Error | null = null
    const startTask = this.starting

    if (startTask !== null && this.process !== null) {
      const process = this.process
      this.process = null
      try {
        await process.stop()
      } catch (error) {
        firstError = this.sanitizeError(error, CLEANUP_FAILED_ERROR)
      }
    }

    if (startTask !== null) {
      await startTask.then(
        () => undefined,
        () => undefined
      )
    }

    const cleanupError = await this.disposeAllResources()
    const finalError = firstError ?? cleanupError
    if (finalError !== null) throw finalError
  }
}
