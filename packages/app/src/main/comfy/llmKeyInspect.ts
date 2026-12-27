/**
 * What would happen to the model keys of a workflow at one ComfyUI: which the relay stands for, and
 * which would be given to ComfyUI as they are, and why. It grants nothing and sends no workflow.
 */
import http from 'node:http'
import https from 'node:https'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'
import type { ModelKeySend, KeySendReason } from '@shared/api/svcModelKeyConsent'
import type { SameMachineCheck } from './comfySameMachine'
import { LlmKeyRelayRefusal, relayTarget, type LlmKeyRelayRefusalReason } from './llmKeyRelay'
import {
  bareKey,
  configuredModelKeys,
  isThisComputer,
  planKeySwap,
  type ExposedKey,
  type KeyPlan,
  type Slot
} from './llmKeySwap'
import {
  destinationsOf,
  goesHome,
  keyHomes,
  originOf,
  shownAddress,
  type KeyHome
} from './llmKeyHomes'

export type KeyInspection = {
  plan: KeyPlan
  /** Why the relay does not take an address. */
  refusals: LlmKeyRelayRefusalReason[]
  /** The model configurations that hold the keys that would be given as they are. */
  modelConfigIds: string[]
  /** One of those keys is in no configuration, or cannot be seen. */
  unrecognized: boolean
  /** One of them is written where it stands and is in no configuration. */
  typedKey: boolean
  /** The keys the relay stands for that would go to an address they were not configured for. */
  elsewhere: Slot[]
  /** For the question: where the keys asked about would go. */
  sends: ModelKeySend[]
  /** The same as origins, which a permission holds for; `none` and `unknown` where need be. */
  destinations: string[]
}

/** What the user has to allow before this workflow is sent, or `null` when nothing. */
export function keyAsk(found: KeyInspection): {
  reasons: KeySendReason[]
  modelConfigIds: string[]
  destinations: string[]
  unrecognized: boolean
} | null {
  if (found.plan.exposed.length === 0 && found.elsewhere.length === 0) return null
  const reasons: KeySendReason[] = found.plan.exposed.map((one) => one.why)
  if (found.sends.some((one) => one.config !== undefined || one.token))
    reasons.push('other-address')
  const { modelConfigIds, destinations, unrecognized } = found
  return { reasons: [...new Set(reasons)], modelConfigIds, destinations, unrecognized }
}

/** "Always" needs a configured key and an address that can be seen. */
export const canAlwaysAllow = (found: KeyInspection): boolean =>
  !found.unrecognized && !found.destinations.includes('unknown')

/** The ids of the model configurations that hold this key. Never the key, nor a hash of it. */
export function modelConfigIdsOf(config: Config | undefined, key: string): string[] {
  const profiles: LLMAPIProfile[] = [
    ...(config?.llm_config?.api_profiles ?? []),
    ...(config?.plugin_config?.api_profiles ?? [])
  ]
  const same = (value: string | undefined): boolean =>
    value?.trim().replace(/^Bearer\s+/i, '') === key
  return profiles
    .filter((one) => same(one.api_key) || (one.backup_api_keys ?? []).some(same))
    .flatMap((one) => (one.id ? [one.id] : []))
}

const identify = (
  workflow: Workflow,
  config: Config | undefined,
  homes: Map<string, KeyHome>,
  asked: Slot[]
): Pick<KeyInspection, 'modelConfigIds' | 'unrecognized' | 'typedKey'> => {
  const ids = new Set<string>()
  let unrecognized = false
  let typedKey = false
  for (const { nodeId, input } of asked) {
    const value: unknown = workflow[nodeId]?.inputs[input]
    const key = typeof value === 'string' ? bareKey(value) : ''
    const found = key === '' ? [] : modelConfigIdsOf(config, key)
    if (found.length === 0) unrecognized = true
    // The token of a service is known here: putting it into a model configuration would not help.
    if (found.length === 0 && typeof value === 'string' && !homes.get(key)?.token) typedKey = true
    for (const id of found) ids.add(id)
  }
  return { modelConfigIds: [...ids].sort(), unrecognized, typedKey }
}

/** Where the keys that are asked about would go, and which of the relayed ones go astray. */
const follow = (
  workflow: Workflow,
  homes: Map<string, KeyHome>,
  configured: readonly string[],
  relayed: KeyPlan['swaps'],
  exposed: ExposedKey[]
): Pick<KeyInspection, 'elsewhere' | 'sends' | 'destinations'> => {
  const sends = new Map<string, ModelKeySend>()
  const destinations = new Set<string>()
  const say = (send: ModelKeySend): void => void sends.set(JSON.stringify(send), send)
  const goes = (key: string, address: string): void => {
    const home = homes.get(key)
    const shown = shownAddress(address)
    destinations.add(originOf(address) ?? 'unknown')
    say({
      ...(shown === null ? {} : { address: shown }),
      ...(home === undefined || goesHome(home, address)
        ? {}
        : home.token
          ? { token: true }
          : {
              config: home.config?.name ?? '',
              ...(home.config?.address === undefined ? {} : { home: home.config.address })
            })
    })
  }

  const elsewhere: Slot[] = []
  for (const swap of relayed) {
    const home = homes.get(swap.apiKey)
    if (home === undefined || goesHome(home, swap.address)) continue
    elsewhere.push(swap.key)
    goes(swap.apiKey, swap.address)
  }
  for (const slot of exposed) {
    const value: unknown = workflow[slot.nodeId]?.inputs[slot.input]
    const { addresses, blind } = destinationsOf(workflow, slot, configured)
    for (const address of addresses) goes(typeof value === 'string' ? bareKey(value) : '', address)
    // A node that gets the key and has no address sends it who knows where.
    if (!blind && addresses.length > 0 && !slot.unaddressed) continue
    // With addresses to name and more that cannot be told, nothing is allowed for good.
    destinations.add(blind || addresses.length > 0 ? 'unknown' : 'none')
    say({})
  }
  return { elsewhere, sends: [...sends.values()], destinations: [...destinations].sort() }
}

/** How long the relay is waited for through the proxy. */
export const PROXY_PROBE_MS = 3_000
/** How long what was found out about one proxy setting holds. */
const PROXY_HOLDS_MS = 60_000

export type RelayProbe = { url: string; arrived(): boolean; close(): void }
export type ProxyCheck = { blocks(): Promise<boolean> }

/** Asks for `url` as a client of the proxy does; done when the proxy has had its say. */
const getThrough = (proxy: string, url: string, waitsMs: number): Promise<void> =>
  new Promise((resolve) => {
    try {
      const via = new URL(proxy)
      const login = `${decodeURIComponent(via.username)}:${decodeURIComponent(via.password)}`
      const request = (via.protocol === 'https:' ? https : http).request(
        {
          host: via.hostname.replace(/^\[|\]$/g, ''),
          port: via.port || (via.protocol === 'https:' ? 443 : 80),
          path: url,
          headers: {
            host: new URL(url).host,
            ...(via.username
              ? { 'proxy-authorization': `Basic ${Buffer.from(login).toString('base64')}` }
              : {})
          },
          agent: false,
          signal: AbortSignal.timeout(waitsMs)
        },
        (response) => response.resume()
      )
      request.on('error', () => resolve())
      request.on('close', () => resolve())
      request.end()
    } catch {
      resolve()
    }
  })

/**
 * Whether the proxy of the system keeps the Python of ComfyUI from the relay. It sends what is for
 * 127.0.0.1 to that proxy too; `ProxyOverride` is not looked at, since httpx, which the openai
 * client of the nodes uses, does not read it. So the relay is asked for through the proxy, at an
 * address of one use that carries no passphrase and no key. A ComfyUI that MagicPot itself starts
 * with a proxy in its environment already goes direct to this computer (`keepLoopbackDirect`);
 * only an address is known here, so at worst the user is asked where it was not needed.
 */
export function createProxyCheck(options: {
  read(): Promise<string | undefined>
  probe(): Promise<RelayProbe>
  now?(): number
  waitsMs?: number
}): ProxyCheck {
  const now = options.now ?? Date.now
  let held: { proxy: string; until: number; blocked: Promise<boolean> } | undefined

  const ask = async (proxy: string): Promise<boolean> => {
    let probe: RelayProbe
    try {
      probe = await options.probe()
    } catch {
      // Without a relay nothing is sent anyway, and the submission says why.
      held = undefined
      return false
    }
    try {
      await getThrough(proxy, probe.url, options.waitsMs ?? PROXY_PROBE_MS)
      return !probe.arrived()
    } finally {
      probe.close()
    }
  }

  return {
    async blocks() {
      const proxy = await options.read()
      if (proxy === undefined) return false
      if (held === undefined || held.proxy !== proxy || now() >= held.until)
        held = { proxy, until: now() + PROXY_HOLDS_MS, blocked: ask(proxy) }
      return held.blocked
    }
  }
}

/** `unreachable`: a key would be relayed, and ComfyUI does not answer where it runs. */
export async function inspectModelKeys(
  workflow: Workflow,
  comfyBaseUrl: string,
  config: Config | undefined,
  machine: SameMachineCheck,
  proxy?: ProxyCheck
): Promise<KeyInspection | 'unreachable'> {
  const configured = configuredModelKeys(config)
  let plan = planKeySwap(workflow, { configured, local: isThisComputer(comfyBaseUrl) })
  // A tunnel or a container answers on this computer too. Asked only where a key is to be kept.
  if (plan.swaps.length > 0) {
    const where = await machine.check(comfyBaseUrl)
    if (where === 'unknown') return 'unreachable'
    if (where !== 'here') {
      plan = planKeySwap(workflow, { configured, local: false })
      if (where === 'untold')
        plan.exposed = plan.exposed.map((one) =>
          one.why === 'remote' ? { ...one, why: 'untold' } : one
        )
    }
  }
  const refusals = new Set<LlmKeyRelayRefusalReason>()
  const refused: ExposedKey[] = []
  const swaps = plan.swaps.filter((swap) => {
    try {
      relayTarget(swap.address, swap.apiKey)
      return true
    } catch (error) {
      if (!(error instanceof LlmKeyRelayRefusal)) throw error
      refusals.add(error.reason)
      refused.push({ nodeId: swap.key.nodeId, input: swap.key.input, why: 'address-refused' })
      return false
    }
  })
  let relayed = swaps
  if (swaps.length > 0 && (await proxy?.blocks())) {
    for (const { key } of swaps)
      refused.push({ nodeId: key.nodeId, input: key.input, why: 'proxy' })
    relayed = []
  }
  const exposed = [...plan.exposed, ...refused]
  const homes = keyHomes(config)
  const where = follow(workflow, homes, configured, relayed, exposed)
  return {
    plan: { swaps: relayed, blanks: plan.blanks, exposed },
    refusals: [...refusals],
    ...identify(workflow, config, homes, [...exposed, ...where.elsewhere]),
    ...where
  }
}
