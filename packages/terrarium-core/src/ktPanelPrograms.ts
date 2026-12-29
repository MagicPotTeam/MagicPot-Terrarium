/**
 * What the user has chosen for the agents of each project and must still hold after MagicPot is
 * started again: which run on the account of a program such as Codex, which of those were stopped
 * with scheduled tasks, and which model of MagicPot each other one asks. KohakuTerrarium keeps the id of an agent over that, so it is the key.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type KtPanelAgents = {
  programs: string[]
  /** By the id of an agent, or `gem:<id>` for a Gem, which may get a new agent. */
  models: Record<string, string>
  /** Agents that a stop took scheduled tasks from, until they are loaded running again. */
  tasksAway?: string[]
}

/** Of each, so that the file does not grow for ever; the oldest go first. */
const MOST_KEPT = 2000
/** Another program may hold the file for a moment, as a scanner of viruses does. */
const READ_AGAIN_MS = [50, 200, 800]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const agentsOf = (value: unknown): KtPanelAgents => {
  const kept = isRecord(value) ? value : {}
  const programs = Array.isArray(kept.programs) ? kept.programs : []
  const models = isRecord(kept.models) ? Object.entries(kept.models) : []
  const away = Array.isArray(kept.tasksAway) ? kept.tasksAway : []
  const tasksAway = away.filter((id): id is string => typeof id === 'string')
  return {
    ...(tasksAway.length === 0 ? {} : { tasksAway }),
    programs: programs.filter((id): id is string => typeof id === 'string'),
    models: Object.fromEntries(
      models.filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    )
  }
}

/**
 * Only a file that is not there holds nothing. One that cannot be read is an error, so that nothing
 * is written over what it holds; one with broken content is put aside and kept.
 */
async function readAll(file: string): Promise<Record<string, unknown>> {
  let text: string | undefined
  for (let attempt = 0; text === undefined; attempt += 1) {
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return {}
      const wait = READ_AGAIN_MS[attempt]
      if (wait === undefined) throw error
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  try {
    const found: unknown = JSON.parse(text)
    if (isRecord(found)) return found
  } catch {
    // Broken, as below.
  }
  await rename(file, `${file}.broken-${Date.now()}`)
  return {}
}

// One after the other, also the reads: the panels of one MagicPot share the file.
let working: Promise<unknown> = Promise.resolve()

const inTurn = <T>(task: () => Promise<T>): Promise<T> => {
  const done = working.then(task)
  working = done.catch(() => undefined)
  return done
}

export const readKtPanelAgents = (file: string, project: string): Promise<KtPanelAgents> =>
  inTurn(async () => agentsOf((await readAll(file))[project]))

export const writeKtPanelAgents = (
  file: string,
  project: string,
  change: (agents: KtPanelAgents) => void
): Promise<void> =>
  inTurn(async () => {
    const all = await readAll(file)
    const agents = agentsOf(all[project])
    change(agents)
    const tasksAway = [...new Set(agents.tasksAway)].slice(-MOST_KEPT)
    all[project] = {
      ...(tasksAway.length === 0 ? {} : { tasksAway }),
      programs: [...new Set(agents.programs)].slice(-MOST_KEPT),
      models: Object.fromEntries(Object.entries(agents.models).slice(-MOST_KEPT))
    }
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(`${file}.new`, JSON.stringify(all), 'utf8')
    await rename(`${file}.new`, file)
  })
