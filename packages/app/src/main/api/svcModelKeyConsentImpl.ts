/**
 * The question before a model key is given to ComfyUI as it is, and what the user answered. Every
 * method answers the main frame of the window of the app and nobody else: an agent, a tool of the
 * canvas, a panel or a page in a frame cannot allow anything, nor take an allowance back.
 */
import { hasMaskedKey } from '@shared/comfy/maskedKey'
import type { ServiceInvocationContext } from '@shared/api/apiUtils/serviceInvocation'
import type {
  AnswerModelKeysReq,
  AnswerModelKeysResp,
  CheckModelKeysReq,
  CheckModelKeysResp,
  ListModelKeyConsentsReq,
  ListModelKeyConsentsResp,
  ModelKeyConsentSvc,
  RevokeModelKeyConsentReq,
  RevokeModelKeyConsentResp,
  WatchKeyWarningsReq,
  WatchKeyWarningsResp
} from '@shared/api/svcModelKeyConsent'
import type { ServerStreaming } from '@shared/api/apiUtils/streaming'
import { sameMachine, type SameMachineCheck } from '../comfy/comfySameMachine'
import { getConfiguredComfyProfiles } from '../comfy/comfyInstancePool'
import { ComfyHttpCli } from '../comfy/http'
import {
  comfyAddress,
  grantKeySendOnce,
  holdKeyAsk,
  isFromAppWindow,
  modelKeyConsentStore,
  takeKeyAsk,
  type ModelKeyConsentStore
} from '../comfy/llmKeyConsent'
import { hasRelayAddress } from '@shared/comfy/llmInputs'
import {
  canAlwaysAllow,
  inspectModelKeys,
  keyAsk,
  PROXY_PROBE_MS,
  type ProxyCheck
} from '../comfy/llmKeyInspect'
import { modelKeyGuard } from '../comfy/llmKeyGuard'
import { onKeyWarning } from '../comfy/llmKeyOutput'
import { getConfig } from '../config/config'
import type { LLMAPIProfile } from '@shared/config/config'

/**
 * An instance that has not answered by now is left out of the question. It has to leave room for
 * the relay to be waited for through the proxy.
 */
const ASK_WAITS_MS = 4_000 + PROXY_PROBE_MS

export type ModelKeyConsentDependencies = {
  store: ModelKeyConsentStore
  config(): ReturnType<typeof getConfig>
  machine: SameMachineCheck
  /** That of the guard, so that the question and the submission find the same. */
  proxy?: ProxyCheck
  /** The ComfyUI that the live generation sends to. */
  primary(): string
  /** Every enabled instance. */
  instances(): string[]
  waitsMs: number
}

const inAppWindow = (invocation: ServiceInvocationContext | undefined): void => {
  if (!isFromAppWindow(invocation))
    throw new Error('Only the window of MagicPot can answer about model keys.')
}

/** A model configuration has no name of its own: its model, and the computer it is asked on. */
const modelConfigName = (profile: LLMAPIProfile): string => {
  let host = ''
  try {
    host = new URL(profile.base_url).host
  } catch {
    // Without an address the model name has to do.
  }
  return [profile.model_name || profile.id, host].filter(Boolean).join(' · ')
}

export class ModelKeyConsentSvcImpl implements ModelKeyConsentSvc {
  private readonly dependencies: ModelKeyConsentDependencies

  constructor(dependencies: Partial<ModelKeyConsentDependencies> = {}) {
    this.dependencies = {
      store: modelKeyConsentStore,
      config: getConfig,
      machine: sameMachine,
      proxy: modelKeyGuard.proxyCheck,
      primary: () => new ComfyHttpCli().address,
      instances: () =>
        getConfiguredComfyProfiles()
          .filter((one) => one.enabled)
          .map((one) => one.baseUrl),
      waitsMs: ASK_WAITS_MS,
      ...dependencies
    }
  }

  check = async (
    req: CheckModelKeysReq,
    invocation?: ServiceInvocationContext
  ): Promise<CheckModelKeysResp> => {
    inAppWindow(invocation)
    // Nothing to ask of a workflow that will be refused for what was taken out of it.
    if (hasMaskedKey(req.workflow) || hasRelayAddress(req.workflow)) return {}
    const { store, config, machine, proxy, primary, instances, waitsMs } = this.dependencies
    const settings = config()
    const addresses = [
      ...new Set((req.kind === 'live' ? [primary()] : instances()).map(comfyAddress))
    ]
    const inspect = async (comfyBaseUrl: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<'unreachable'>((resolve) => {
        timer = setTimeout(() => resolve('unreachable'), waitsMs)
      })
      try {
        const found = await Promise.race([
          inspectModelKeys(req.workflow, comfyBaseUrl, settings, machine, proxy),
          late
        ])
        return found === 'unreachable' ? null : { comfyBaseUrl, found }
      } finally {
        clearTimeout(timer)
      }
    }
    const asked: Array<NonNullable<Awaited<ReturnType<typeof inspect>>>> = []
    for (const one of await Promise.all(addresses.map(inspect))) {
      const wanted = one && keyAsk(one.found)
      if (one === null || !wanted) continue
      const allowed =
        req.qAppKey !== undefined &&
        (await store.covers(req.qAppKey, { comfyBaseUrl: one.comfyBaseUrl, ...wanted }))
      if (!allowed) asked.push(one)
    }
    if (asked.length === 0) return {}

    const targets = asked.map(({ comfyBaseUrl, found }) => ({
      comfyBaseUrl,
      reasons: keyAsk(found)!.reasons,
      refusals: found.refusals,
      unaddressed: [...new Set(found.plan.exposed.flatMap((x) => x.unaddressed ?? []))],
      modelConfigIds: found.modelConfigIds,
      destinations: found.destinations,
      sends: found.sends
    }))
    // "Always" is bound to model configurations: without knowing them it cannot be offered.
    const canAlways = Boolean(req.qAppKey) && asked.every((one) => canAlwaysAllow(one.found))
    const askId = holdKeyAsk({
      qAppKey: req.qAppKey,
      canAlways,
      targets: targets.map(({ comfyBaseUrl, reasons, modelConfigIds, destinations }) => ({
        comfyBaseUrl,
        reasons,
        modelConfigIds,
        destinations
      }))
    })
    const keyNotConfigured =
      !canAlways && Boolean(req.qAppKey) && asked.some((one) => one.found.typedKey)
    return {
      ask: {
        askId,
        canAlways,
        keyNotConfigured,
        ...(req.qAppKey ? { qApp: req.qAppKey } : {}),
        targets: targets.map(({ comfyBaseUrl, reasons, refusals, unaddressed, sends }) => ({
          comfyBaseUrl,
          reasons,
          refusals,
          sends,
          ...(unaddressed.length > 0 ? { unaddressed } : {})
        }))
      }
    }
  }

  answer = async (
    req: AnswerModelKeysReq,
    invocation?: ServiceInvocationContext
  ): Promise<AnswerModelKeysResp> => {
    inAppWindow(invocation)
    const ask = takeKeyAsk(req.askId)
    if (ask === undefined)
      throw new Error('This question about model keys has already been closed.')
    if (req.choice === 'always') {
      const { qAppKey } = ask
      if (!ask.canAlways || qAppKey === undefined)
        throw new Error('"Always" cannot be chosen here.')
      // No leave for this run beside it: what is taken back must hold at once.
      await this.dependencies.store.add(ask.targets.map((one) => ({ ...one, qAppKey })))
      return {}
    }
    if (req.choice !== 'once') throw new Error('Unknown answer.')
    return { consentId: grantKeySendOnce(ask.qAppKey, ask.targets) }
  }

  list = async (
    _req: ListModelKeyConsentsReq,
    invocation?: ServiceInvocationContext
  ): Promise<ListModelKeyConsentsResp> => {
    inAppWindow(invocation)
    const settings = this.dependencies.config()
    const profiles = [
      ...(settings?.llm_config?.api_profiles ?? []),
      ...(settings?.plugin_config?.api_profiles ?? [])
    ]
    const nameOf = (id: string): string | null => {
      const profile = profiles.find((one) => one.id === id)
      return profile ? modelConfigName(profile) : null
    }
    const consents = await this.dependencies.store.list()
    return {
      consents: consents.map((one) => ({
        ...one,
        modelConfigNames: one.modelConfigIds.map(nameOf)
      }))
    }
  }

  revoke = async (
    req: RevokeModelKeyConsentReq,
    invocation?: ServiceInvocationContext
  ): Promise<RevokeModelKeyConsentResp> => {
    inAppWindow(invocation)
    await this.dependencies.store.revoke(req.id)
    return {}
  }

  watch = async (
    _req: WatchKeyWarningsReq,
    resp: ServerStreaming<WatchKeyWarningsResp>,
    invocation?: ServiceInvocationContext
  ): Promise<void> => {
    inAppWindow(invocation)
    await new Promise<void>((resolve) => {
      const stop = onKeyWarning((warning) => resp.onData(warning))
      resp.abortReceiver?.onAbort(() => {
        stop()
        resolve()
      })
    })
  }
}
