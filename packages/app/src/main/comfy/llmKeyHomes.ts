/**
 * Where each model key of this computer belongs, which is the address it was configured for, and
 * where a workflow would send it. A key that would go anywhere else goes only when the user says.
 */
import type { Config, LLMAPIProfile, LLMProvider } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'
import {
  followInput,
  KEY_INPUT,
  linkedNode,
  nodeInputs,
  nodesAbove,
  type Slot
} from '@shared/comfy/llmInputs'
import { sharedHostExtensionApiV1 } from '@shared/extensions/generatedRegistry'
import { resolveProfileProvider } from '@shared/llm/utils'
import { bareKey, isThisComputer } from './llmKeySwap'

export type KeyHome = {
  /** As `originOf` writes them. */
  origins: Set<string>
  /** Any port of this computer: a local model configuration without an address. */
  local: boolean
  /** The model configuration the question names. */
  /** `address` is empty where the configuration names none, absent where it cannot be read. */
  config?: { name: string; address?: string }
  /** The access token of a MagicPot service rather than a model key. */
  token: boolean
}

/** Where an address leads: scheme, host and port, with every name of this computer made one. */
export function originOf(address: string): string | null {
  let url: URL
  try {
    url = new URL(address.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const host = url.hostname.replace(/\.+$/, '')
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return `${url.protocol}//${isThisComputer(`http://${host}`) ? 'this-computer' : host}:${port}`
}

/** What may be shown of an address: no user name, password, path or query. */
export const shownAddress = (address: string): string | null =>
  originOf(address) === null ? null : new URL(address.trim()).origin

export const goesHome = (home: KeyHome, address: string): boolean => {
  const origin = originOf(address)
  return (
    origin !== null &&
    (home.origins.has(origin) || (home.local && origin.includes('//this-computer:')))
  )
}

/** The address a vendor's key belongs to when the configuration names none. */
const VENDOR_ADDRESS: Partial<Record<LLMProvider, string>> = {
  openai: 'https://api.openai.com',
  claude: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com'
}

export function keyHomes(config: Config | undefined): Map<string, KeyHome> {
  const homes = new Map<string, KeyHome>()
  const homeOf = (value: unknown): KeyHome | null => {
    const key = typeof value === 'string' ? bareKey(value) : ''
    if (key === '') return null
    const home = homes.get(key) ?? { origins: new Set<string>(), local: false, token: false }
    homes.set(key, home)
    return home
  }
  const add = (home: KeyHome | null, address: string | undefined): void => {
    const origin = originOf(address ?? '')
    if (home && origin !== null) home.origins.add(origin)
  }

  const profiles: LLMAPIProfile[] = [
    ...(config?.llm_config?.api_profiles ?? []),
    ...(config?.plugin_config?.api_profiles ?? [])
  ]
  for (const profile of profiles) {
    const provider = resolveProfileProvider(profile)
    const address = profile.base_url?.trim() || (provider && VENDOR_ADDRESS[provider]) || ''
    for (const value of [profile.api_key, ...(profile.backup_api_keys ?? [])]) {
      const home = homeOf(value)
      if (!home) continue
      if (address === '') home.local = true
      add(home, address)
      const shown = address === '' ? '' : shownAddress(address)
      home.config ??= {
        name: profile.model_name || profile.id,
        ...(shown === null ? {} : { address: shown })
      }
    }
    // What a form is given for this configuration may be another address and key than these.
    for (const extension of sharedHostExtensionApiV1.llmProfiles) {
      try {
        const given = extension.resolveQAppLlmProfileSlotValues?.(profile, config!)
        if (given) add(homeOf(given.apiKey), given.baseUrl)
      } catch {
        // A configuration that can no longer be used gives no address.
      }
    }
  }

  const port = config?.local_llm_server_config?.port
  const service = port ? `http://127.0.0.1:${port}` : undefined
  const token = (value: unknown, addresses: Array<string | undefined>): void => {
    const home = homeOf(value)
    if (!home) return
    home.token = true
    for (const address of addresses) add(home, address)
  }
  token(config?.remote_llm_server_config?.access_token, [
    config?.remote_llm_server_config?.server_origin,
    service
  ])
  token(config?.local_llm_server_config?.access_token, [service])
  for (const entry of config?.local_llm_server_config?.access_tokens ?? [])
    token(entry.token, [service])
  return homes
}

/** Wider than `URL_INPUT`: any input whose name may say where to send. Only for the question. */
const ADDRESS_LIKE = /url|host|endpoint|server|domain|address|base/i
/** Two programs may not read the same host out of an address with one of these in it. */
const READ_IN_TWO_WAYS = /[\\@\s\p{Cc}]/u
/** To tell a link that was given up as too long from one that leads elsewhere. */
const FARTHER = 100

export type Destinations = {
  addresses: string[]
  /** There may be an address that cannot be read off the workflow. */
  blind: boolean
}

/**
 * Every address that stands on a node which gets the key written at this input, or on the nodes
 * above it: whatever such a node calls its address input, the address is among these.
 */
export function destinationsOf(
  workflow: Workflow,
  slot: Slot,
  configured: readonly string[]
): Destinations {
  const nodes = nodeInputs(workflow)
  const written = nodes.get(slot.nodeId)?.[slot.input]
  // A key that is only a part of a text goes wherever that text goes.
  let blind = typeof written !== 'string' || !configured.includes(bareKey(written))

  const users = new Set<string>()
  for (const [id, inputs] of nodes)
    for (const [name, value] of Object.entries(inputs)) {
      const from = linkedNode(nodes, value)
      if (from === null) continue
      const leads = (depth?: number): boolean => {
        const found = followInput(nodes, id, name, KEY_INPUT, [], depth)
        return found?.nodeId === slot.nodeId && found.input === slot.input
      }
      if (leads()) users.add(id)
      // It may take the key, and that it does could not be followed: each link for itself.
      else if (
        from === slot.nodeId ||
        leads(FARTHER) ||
        (KEY_INPUT.test(name) && nodesAbove(nodes, value).includes(slot.nodeId))
      )
        blind = true
    }

  const addresses = new Set<string>()
  let named = false
  const add = (text: string): void => {
    if (READ_IN_TWO_WAYS.test(text)) blind = true
    addresses.add(text.trim())
  }
  const literal = (value: unknown): void => {
    if (typeof value === 'string' && /^\s*https?:\/\//i.test(value)) add(value)
  }
  for (const id of [slot.nodeId, ...users])
    for (const [name, value] of Object.entries(nodes.get(id) ?? {})) {
      literal(value)
      for (const above of nodesAbove(nodes, value))
        Object.values(nodes.get(above) ?? {}).forEach(literal)
      if (!ADDRESS_LIKE.test(name)) continue
      const text =
        linkedNode(nodes, value) === null
          ? value
          : followInput(nodes, id, name, ADDRESS_LIKE)?.value
      if (text === null || (typeof text === 'string' && text.trim() === '')) continue
      if (typeof text !== 'string' || originOf(text) === null) blind = true
      else {
        named = true
        add(text)
      }
    }
  // Addresses that stand only where none is expected may not be where the key goes.
  if (addresses.size > 0 && !named) blind = true
  return { addresses: [...addresses], blind }
}
