/**
 * Whether a copy of KohakuTerrarium tells, by the id of an agent, when its turns begin and end
 * (`creature_turn` on the socket of all agents). The version does not say: the development line
 * that has it still calls itself 2.2.7.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

const EVENTS = ['src', 'kohakuterrarium', 'terrarium', 'events.py']

/**
 * Anything missing, unreadable or written otherwise is a no, which is the safe answer: every copy
 * says `processing_start` and `processing_end` on the socket of a conversation, and those serve.
 */
export async function ktHasTurnEvents(ktSourceRoot: string): Promise<boolean> {
  try {
    const source = await readFile(path.join(ktSourceRoot, ...EVENTS), 'utf8')
    return /^\s*CREATURE_TURN\s*=\s*["']creature_turn["']/m.test(source)
  } catch {
    return false
  }
}
