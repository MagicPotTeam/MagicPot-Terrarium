/**
 * Gives ComfyUI, in place of each model key in a workflow, a passphrase of the relay, and takes it
 * back when the task is over. The two `prompt` functions of the ComfyUI clients send through this.
 */
import { hasMaskedKey } from '@shared/comfy/maskedKey'
import type { Config } from '@shared/config/config'
import type { Workflow } from '@shared/comfy/types'
import type { KeySendReason } from '@shared/api/svcModelKeyConsent'
import { sameMachine, type SameMachineCheck } from './comfySameMachine'
import {
  startLlmKeyRelay,
  type LlmKeyRelay,
  type LlmKeyRelayGrant,
  type LlmKeyRelayRefusalReason
} from './llmKeyRelay'
import {
  comfyAddress,
  isKeySendAllowed,
  modelKeyConsentStore,
  type KeySendAllowance,
  type ModelKeyConsentStore
} from './llmKeyConsent'
import { hasRelayAddress } from '@shared/comfy/llmInputs'
import type { ModelKeySend } from '@shared/api/svcModelKeyConsent'
import {
  canAlwaysAllow,
  inspectModelKeys,
  keyAsk,
  createProxyCheck,
  type KeyInspection
} from './llmKeyInspect'
import { forgetSubmittedKeys, rememberKeys } from './llmKeyOutput'
import { readSystemHttpProxy } from './systemProxy'
import { configuredModelKeys, withValues, type Slot } from './llmKeySwap'

/** How long a passphrase stays for a task of which it is not known whether ComfyUI runs it. */
export const UNKNOWN_OUTCOME_MS = 24 * 3_600_000

/** Nothing was sent, because of a model key. The message is for the user. */
export class ModelKeyNotSentError extends Error {}

/** The key could not be kept out of the workflow. */
export class ModelKeyNotProtectedError extends ModelKeyNotSentError {
  constructor(message: string) {
    super(message)
    this.name = 'ModelKeyNotProtectedError'
  }
}

/** ComfyUI does not answer, so it cannot be told where it runs. Worth trying again. */
export class ModelKeyComfyUnreachableError extends ModelKeyNotSentError {
  constructor(message: string) {
    super(message)
    this.name = 'ModelKeyComfyUnreachableError'
  }
}

/** The key would be given to ComfyUI as it is, and the user has not allowed that. */
export class ModelKeyConsentError extends ModelKeyNotSentError {
  constructor(message: string) {
    super(message)
    this.name = 'ModelKeyConsentError'
  }
}

export type ModelKeyGuardDependencies = {
  config(): Promise<Config | undefined>
  fetch(): Promise<typeof fetch>
  /** Whether the ComfyUI behind an address of this computer also runs on it. */
  sameMachine?: SameMachineCheck
  /** Where the "always" of the user is kept. */
  consents?: Pick<ModelKeyConsentStore, 'covers'>
  relay?: typeof startLlmKeyRelay
  /** The HTTP proxy of the system, which the Python of ComfyUI sends through; without, none. */
  readProxy?(): Promise<string | undefined>
}

export type ModelKeySubmission<T> = {
  workflow: Workflow
  comfyBaseUrl: string
  /** The id that `end` will be told; without one, the id of what `send` returns is used. */
  promptId?: string
  send(workflow: Workflow): Promise<T>
  /** What the user allowed for this submission. Without it, no key is given as it is. */
  keySend?: KeySendAllowance
  idOf(sent: T): string | undefined
}

const REASON_TEXTS = {
  remote: 'comfyKeys.reason.remote',
  untold: 'comfyKeys.reason.untold',
  azure: 'comfyKeys.reason.azure',
  unclear: 'comfyKeys.reason.unclear',
  'no-address': 'comfyKeys.reason.noAddress',
  shared: 'comfyKeys.reason.shared',
  short: 'comfyKeys.reason.short',
  'address-refused': 'comfyKeys.reason.addressRefused',
  proxy: 'comfyKeys.reason.proxy',
  'other-address': 'comfyKeys.reason.otherAddress'
} as const

const REFUSAL_TEXTS = {
  'not-web': 'comfyKeys.why.notWeb',
  scheme: 'comfyKeys.why.scheme',
  credentials: 'comfyKeys.why.credentials',
  query: 'comfyKeys.why.query',
  'short-key': 'comfyKeys.why.shortKey'
} as const

const notAllowed = async (
  reasons: KeySendReason[],
  refusals: LlmKeyRelayRefusalReason[],
  text: 'comfyKeys.notAllowed' | 'comfyKeys.notAllowedOnce' | 'comfyKeys.notAskedYet',
  unaddressed: string[],
  sends: ModelKeySend[]
): Promise<ModelKeyConsentError> => {
  const { mainText } = await import('../i18n/mainText')
  const addresses = [...new Set(sends.flatMap((one) => (one.address ? [one.address] : [])))]
  const where =
    addresses.length > 0
      ? mainText(sends.some((one) => !one.address) ? 'comfyKeys.goesMaybe' : 'comfyKeys.goesTo', {
          address: addresses.join(', ')
        })
      : mainText('comfyKeys.goesUnknown')
  // Only the address is in question: nothing would be written into the pictures.
  if (reasons.every((reason) => reason === 'other-address'))
    return new ModelKeyConsentError(mainText('comfyKeys.notAllowedAddress', { where }))
  const why = [
    ...reasons.map((reason) => mainText(REASON_TEXTS[reason])),
    ...refusals.map((refusal) => mainText(REFUSAL_TEXTS[refusal])),
    ...(unaddressed.length > 0
      ? [mainText('comfyKeys.unaddressed', { nodes: unaddressed.join(', ') })]
      : []),
    where
  ].reduce((first, next) => mainText('comfyKeys.reason.join', { first, next }))
  return new ModelKeyConsentError(mainText(text, { why }))
}

/** Whether ComfyUI, or what stands in front of it, turned the prompt down: nothing runs. */
const wasTurnedDown = (error: unknown): boolean => {
  const status = (error as { status?: unknown } | null)?.status
  return (
    typeof status === 'number' && status >= 400 && status < 500 && ![408, 425, 429].includes(status)
  )
}

export function createModelKeyGuard(dependencies: ModelKeyGuardDependencies) {
  const held = new Map<string, LlmKeyRelayGrant[]>()
  const machine = dependencies.sameMachine ?? sameMachine
  let relay: Promise<LlmKeyRelay> | null = null

  const started = (): Promise<LlmKeyRelay> => {
    relay ??= (async () =>
      (dependencies.relay ?? startLlmKeyRelay)({ fetch: await dependencies.fetch() }))()
    // The next submission tries again.
    relay.catch(() => (relay = null))
    return relay
  }

  const { readProxy } = dependencies
  // One for the question before a submission and for the submission itself, so both find the same.
  const proxyCheck =
    readProxy && createProxyCheck({ read: readProxy, probe: async () => (await started()).probe() })

  const release = (grants: LlmKeyRelayGrant[], over: boolean): void => {
    for (const grant of grants) grant.release(over ? undefined : UNKNOWN_OUTCOME_MS)
  }

  /** The task is over or never ran (`over`), or it may still be running. */
  const end = (promptId: string, over: boolean): void => {
    // Contact was lost: what answers at that address next need not be what did.
    if (!over) machine.forget()
    const grants = held.get(promptId)
    if (grants === undefined) return
    held.delete(promptId)
    release(grants, over)
  }

  const hold = (promptId: string | undefined, grants: LlmKeyRelayGrant[]): void => {
    if (grants.length === 0) return
    if (promptId === undefined) {
      release(grants, false)
      return
    }
    // Sent again, to another instance: the first one never got it.
    end(promptId, true)
    held.set(promptId, grants)
  }

  /** Throws unless what would be given as it is has been allowed. */
  const askLeave = async (
    found: KeyInspection,
    comfyBaseUrl: string,
    allowance: KeySendAllowance | undefined
  ): Promise<void> => {
    const { exposed } = found.plan
    const wanted = keyAsk(found)
    if (wanted === null) return
    const { reasons } = wanted
    const allowed = await isKeySendAllowed(
      dependencies.consents ?? modelKeyConsentStore,
      allowance,
      { comfyBaseUrl, ...wanted }
    )
    if (!allowed) {
      // The user did answer just now, but about other instances: this one did not answer then.
      const notAsked =
        allowance?.once !== undefined &&
        !allowance.once.some((one) => comfyAddress(one.comfyBaseUrl) === comfyAddress(comfyBaseUrl))
      const canAlways = Boolean(allowance?.qAppKey) && canAlwaysAllow(found)
      throw await notAllowed(
        reasons,
        found.refusals,
        notAsked
          ? 'comfyKeys.notAskedYet'
          : canAlways
            ? 'comfyKeys.notAllowed'
            : 'comfyKeys.notAllowedOnce',
        [...new Set(exposed.flatMap((one) => one.unaddressed ?? []))],
        found.sends
      )
    }
    if (exposed.length > 0)
      console.warn(
        `[ComfyKeys] A model key is given to ComfyUI as it is, as the user allowed: ${exposed
          .map((one) => `node ${one.nodeId} input ${one.input} (${one.why})`)
          .join(', ')}`
      )
    if (found.elsewhere.length > 0)
      console.warn(
        `[ComfyKeys] A model key goes to an address it was not configured for, as the user allowed: ${found.elsewhere
          .map((one) => `node ${one.nodeId} input ${one.input}`)
          .join(', ')}`
      )
  }

  const swapped = async (
    workflow: Workflow,
    comfyBaseUrl: string,
    allowance: KeySendAllowance | undefined
  ): Promise<{ workflow: Workflow; grants: LlmKeyRelayGrant[]; asIs: string[] }> => {
    // Without it, keys are still found by the name of the input they stand in.
    const config = await dependencies.config().catch(() => undefined)
    const found = await inspectModelKeys(workflow, comfyBaseUrl, config, machine, proxyCheck)
    if (found === 'unreachable') {
      const { mainText } = await import('../i18n/mainText')
      throw new ModelKeyComfyUnreachableError(mainText('comfyKeys.comfyUnreachable'))
    }
    await askLeave(found, comfyBaseUrl, allowance)
    // Given as they are and not in the configuration: only the submission knows these.
    const configured = new Set(configuredModelKeys(config))
    const asIs = found.plan.exposed.flatMap(({ nodeId, input }) => {
      const value: unknown = workflow[nodeId]?.inputs[input]
      const key = typeof value === 'string' ? value.trim().replace(/^Bearer\s+/i, '') : ''
      // A text with a configured key in it is not a key: remembered, all of it would be taken out.
      return configured.has(key) || /\s/.test(key) ? [] : [key]
    })
    const { plan } = found
    const values: Array<Slot & { value: string }> = plan.blanks.map((slot) => ({
      ...slot,
      value: ''
    }))
    const grants = new Map<string, LlmKeyRelayGrant>()
    if (plan.swaps.length > 0) {
      const running = await started().catch(() => null)
      // A key that the relay should have kept out, and cannot, is never given as it is.
      if (running === null) {
        const { mainText } = await import('../i18n/mainText')
        throw new ModelKeyNotProtectedError(mainText('comfyKeys.relayUnavailable'))
      }
      // A passphrase of its own per task changes the inputs of the loader node. The model node of
      // LLM_party asks the model again on every run by default anyway (`is_locked` is `disable`,
      // llm.py:1479, 1607). With `is_locked` on `enable` it asks again only when its inputs change,
      // which would cost the user and change the result, so the same passphrase is given then; it
      // is still refused while no task holds it. The relay's address is new after MagicPot is
      // restarted, so a locked node asks the model once more then.
      // The loaders of local models have an `is_locked` too: a boolean, about keeping the model.
      const locked = Object.values(workflow).some((node) => node?.inputs?.is_locked === 'enable')
      const lifetime = locked ? 'run' : 'task'
      for (const swap of plan.swaps) {
        const of = JSON.stringify([swap.address, swap.apiKey])
        let grant = grants.get(of)
        if (grant === undefined) {
          grant = running.grant({ baseUrl: swap.address, apiKey: swap.apiKey, lifetime })
          grants.set(of, grant)
        }
        values.push({ ...swap.url, value: grant.baseUrl })
        values.push({ ...swap.key, value: swap.prefix + grant.token })
      }
    }
    const copy = withValues(
      workflow,
      values.map(({ nodeId, input, value }) => ({ nodeId, input, value }))
    )
    return { workflow: copy, grants: [...grants.values()], asIs }
  }

  return {
    async submit<T>(submission: ModelKeySubmission<T>): Promise<T> {
      // Taken from a record: nothing stands where the key was, and nothing is filled in for it.
      if (hasMaskedKey(submission.workflow)) {
        const { mainText } = await import('../i18n/mainText')
        throw new ModelKeyNotSentError(mainText('comfy.maskedKeySubmitted'))
      }
      if (hasRelayAddress(submission.workflow)) {
        const { mainText } = await import('../i18n/mainText')
        throw new ModelKeyNotSentError(mainText('comfyKeys.oldRelayAddress'))
      }
      const { workflow, grants, asIs } = await swapped(
        submission.workflow,
        submission.comfyBaseUrl,
        submission.keySend
      )
      const { promptId } = submission
      if (promptId !== undefined) hold(promptId, grants)
      const delivered = rememberKeys(asIs)
      try {
        const sent = await submission.send(workflow)
        delivered(true)
        if (promptId === undefined) hold(submission.idOf(sent), grants)
        return sent
      } catch (error) {
        machine.forget(submission.comfyBaseUrl)
        // Where nobody knows, it may have got there.
        delivered(!wasTurnedDown(error))
        if (wasTurnedDown(error)) {
          if (promptId === undefined) release(grants, true)
          else end(promptId, true)
        } else if (promptId === undefined) release(grants, false)
        // With an id, the caller finds out whether it runs, and says.
        throw error
      }
    },
    end,
    proxyCheck,
    async close(): Promise<void> {
      held.clear()
      forgetSubmittedKeys()
      const open = relay
      relay = null
      await (await open?.catch(() => null))?.close()
    }
  }
}

export type ModelKeyGuard = ReturnType<typeof createModelKeyGuard>

export const modelKeyGuard: ModelKeyGuard = createModelKeyGuard({
  config: async () => (await import('../config/config')).getConfig(),
  readProxy: () => readSystemHttpProxy(),
  // Electron's network stack, which knows the proxy of the system.
  fetch: async () => {
    const mocked = typeof globalThis.fetch === 'function' && 'mock' in globalThis.fetch
    if (!mocked) {
      const { createMainProcessElectronFetch } = await import('../llmProxy/electronRequestFetch')
      const electronFetch = createMainProcessElectronFetch()
      if (electronFetch) return electronFetch as typeof fetch
      if (process.env.NODE_ENV !== 'test')
        throw new Error('Electron network APIs are unavailable in the main process runtime.')
    }
    return globalThis.fetch.bind(globalThis)
  }
})
