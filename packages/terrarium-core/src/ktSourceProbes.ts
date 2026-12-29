/**
 * What is read from the source of a copy of KohakuTerrarium: what it does with a team, which its
 * version does not say (see `ktTurnSignals.ts`), and that version itself. Anything missing,
 * unreadable or written otherwise is a no, which has the panel refuse the thing and say so.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

const says = async (ktSourceRoot: string, file: string, what: RegExp): Promise<boolean> => {
  try {
    const at = path.join(ktSourceRoot, 'src', 'kohakuterrarium', ...file.split('/'))
    return what.test(await readFile(at, 'utf8'))
  } catch {
    return false
  }
}

/**
 * The version that the source gives itself. Run from its source, not installed, KohakuTerrarium
 * finds none and says `unknown`.
 */
export async function ktSourceVersion(ktSourceRoot: string): Promise<string | undefined> {
  try {
    const at = path.join(ktSourceRoot, 'src', 'kohakuterrarium', '__init__.py')
    return /^__version__ = ["']([\w.+-]{1,40})["']/m.exec(await readFile(at, 'utf8'))?.[1]
  } catch {
    return undefined
  }
}

/**
 * Whether `/spawn` puts the new agent into the conversation it was typed in. Where it does not,
 * the agent gets a session of its own, without a folder and without KT's gate, which the panel
 * neither shows nor stops.
 */
export const ktSpawnJoins = (ktSourceRoot: string): Promise<boolean> =>
  says(ktSourceRoot, 'terrarium/commands/spawn.py', /\bgraph=focus\.graph_id\b/)

/**
 * Whether the merge of two sessions can wire one named agent to a channel. Where it cannot, it
 * passes over who was named and connects the two its own way.
 */
export const ktMergeTakesCreature = (ktSourceRoot: string): Promise<boolean> =>
  says(ktSourceRoot, 'api/routes/sessions_v2/topology.py', /^\s*creature: str \| None\b/m)
