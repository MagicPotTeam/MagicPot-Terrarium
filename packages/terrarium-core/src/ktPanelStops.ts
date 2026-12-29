/**
 * Which of the interruptions in the history of KohakuTerrarium were made by MagicPot, after a call
 * of an agent failed. KohakuTerrarium records every one as the user's, so the page would say
 * "stopped by you". Only where such an interruption stands and how the call failed is written
 * down: not why, which may hold anything.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** What can stop a turn while a call of the canvas runs. */
export type KtPanelOutsideStop = 'agent-changed' | 'lost-watch' | 'project-closed'

export type KtPanelStopCode =
  // How a call failed.
  | 'denied'
  | 'expired'
  | 'not-submitted'
  | 'maybe-submitted'
  // What else MagicPot stops a turn for.
  | 'not-started'
  | 'tool-limit'
  | KtPanelOutsideStop
  // The same, where a call that acts had begun and not returned.
  | `${KtPanelOutsideStop}-running`

export type KtPanelStop = {
  conversationId: string
  /** The two that KohakuTerrarium gives the record of an interruption; both have to fit. */
  eventId: number
  ts: number
  code: KtPanelStopCode
}

const LIMIT = 500
const CODES: readonly string[] = [
  'denied',
  'expired',
  'not-submitted',
  'maybe-submitted',
  'not-started',
  'tool-limit',
  'agent-changed',
  'lost-watch',
  'project-closed',
  'agent-changed-running',
  'lost-watch-running',
  'project-closed-running'
]

const isStop = (value: unknown): value is KtPanelStop => {
  const stop = value as Partial<KtPanelStop> | null
  return (
    typeof stop === 'object' &&
    stop !== null &&
    typeof stop.conversationId === 'string' &&
    typeof stop.eventId === 'number' &&
    typeof stop.ts === 'number' &&
    typeof stop.code === 'string' &&
    CODES.includes(stop.code)
  )
}

export type KtPanelStops = {
  /** All that is written down; empty where nothing is known. */
  all(): Promise<KtPanelStop[]>
  add(stop: KtPanelStop): Promise<void>
  forget(conversationId: string): Promise<void>
}

/** Without a folder the notes live as long as the process. */
export function createKtPanelStops(userDataDir?: string): KtPanelStops {
  const file = userDataDir === undefined ? undefined : path.join(userDataDir, 'kt', 'stops.json')
  let notes: KtPanelStop[] | undefined
  let queue: Promise<unknown> = Promise.resolve()

  const load = async (): Promise<KtPanelStop[]> => {
    if (notes !== undefined) return notes
    let found: unknown = []
    if (file !== undefined) {
      // A file that is missing or broken says nothing: the history is shown as it is.
      try {
        found = JSON.parse(await readFile(file, 'utf8'))
      } catch {
        found = []
      }
    }
    notes = Array.isArray(found) ? found.filter(isStop).slice(-LIMIT) : []
    return notes
  }

  const change = (to: (all: KtPanelStop[]) => KtPanelStop[]): Promise<void> => {
    const done = queue.then(async () => {
      notes = to(await load()).slice(-LIMIT)
      if (file === undefined) return
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(`${file}.tmp`, JSON.stringify(notes), 'utf8')
      await rename(`${file}.tmp`, file)
    })
    queue = done.catch(() => undefined)
    return done
  }

  return {
    all: async () => {
      await queue
      return [...(await load())]
    },
    add: (stop) => change((all) => [...all, stop]),
    forget: (conversationId) =>
      change((all) => all.filter((stop) => stop.conversationId !== conversationId))
  }
}
