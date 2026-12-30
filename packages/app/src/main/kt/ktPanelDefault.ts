import type { Config } from '@shared/config/config'
import type { DeepPartial } from '@shared/utils/utilTypes'
import { findKtPanelExtension } from './ktPanelExtension'

export type KtPanelDefaultDeps = Readonly<{
  /** The folder of the KohakuTerrarium panel, or null without it (see findKtPanelExtension). */
  findExtension(): Promise<string | null>
}>

/**
 * The patch that keeps the KohakuTerrarium Agent switch in step with the default, or null when
 * nothing is to change. Decided at every start, from the config as it was loaded.
 *
 * The switch follows the default while it is not a boolean (nobody chose; null and the like
 * count as that) or while it equals agent_kohakuterrarium_default, what the default last set it
 * to. For who follows, the default is on when no remote model service is used (then the panel
 * is not even looked for) and the panel is installed, and the switch is set to it, with the
 * record beside it; a switch that already equals it is left alone, and who never chose and has
 * no panel gets no field at all. Any other switch is the user's own choice, from settings or
 * from a version without the record: it is left alone for good, and the panel is not looked for.
 * Never throws: what cannot be told counts as not installed, so startup never depends on it.
 */
export async function ktPanelDefaultPatch(
  config: Config,
  deps: KtPanelDefaultDeps
): Promise<DeepPartial<Config> | null> {
  try {
    const trace = config.project_trace_config
    const stored = trace?.enable_agent_kohakuterrarium
    if (typeof stored === 'boolean' && stored !== trace?.agent_kohakuterrarium_default) return null
    const on = config.use_remote_llm !== true && (await deps.findExtension()) !== null
    if (typeof stored !== 'boolean' && !on) return null
    if (stored === on) return null
    return {
      project_trace_config: { enable_agent_kohakuterrarium: on, agent_kohakuterrarium_default: on }
    }
  } catch {
    return null
  }
}

/** The same, with the panel looked up where this installation keeps it: the hook initConfig takes. */
export const ktPanelDefaults = (config: Config): Promise<DeepPartial<Config> | null> =>
  ktPanelDefaultPatch(config, { findExtension: findKtPanelExtension })
