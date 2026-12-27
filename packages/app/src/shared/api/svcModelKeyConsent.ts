import { ServiceDefSheet } from './apiUtils/serviceDefSheet'
import type { ServerStreaming } from './apiUtils/streaming'
import type { Workflow } from '../comfy/types'

/**
 * Why a model key would be given to ComfyUI as it is, and so be written into its pictures.
 * `untold`: ComfyUI will not say which computer it runs on. `short`: shorter than what the relay
 * takes, and not a stand-in. `proxy`: the proxy of the system keeps ComfyUI from the relay.
 */
export const KEY_SEND_REASONS = [
  'remote',
  'untold',
  'azure',
  'unclear',
  'no-address',
  'shared',
  'short',
  'address-refused',
  'proxy',
  'other-address'
] as const
export type KeySendReason = (typeof KEY_SEND_REASONS)[number]

/** One place a model key would go, for the question before it does. */
export type ModelKeySend = {
  /** Scheme, host and port only. Absent when it cannot be told. */
  address?: string
  /** The model configuration whose address this is not, and that address. */
  config?: string
  home?: string
  /** It is the access token of a MagicPot service that would go somewhere else. */
  token?: boolean
}

export type KeySendConsent = {
  id: string
  qAppKey: string
  comfyBaseUrl: string
  reasons: KeySendReason[]
  /** The model configurations whose keys were in use when the user said so. */
  modelConfigIds: string[]
  /**
   * Where the model addresses lead. A permission given before these were kept has none, and no
   * longer holds.
   */
  destinations?: string[]
  at: number
}

export type CheckModelKeysReq = {
  /** `live` sends to the one configured ComfyUI; the others to any configured instance. */
  kind: 'task' | 'batch' | 'live'
  workflow: Workflow
  qAppKey?: string
}

export type ModelKeyRefusal = 'not-web' | 'scheme' | 'credentials' | 'query' | 'short-key'

export type ModelKeyAsk = {
  askId: string
  /** Whether "always" can be offered. */
  canAlways: boolean
  /** It cannot only because a key is typed where it stands, not taken from a model configuration. */
  keyNotConfigured: boolean
  /** The quick app that is being run. */
  qApp?: string
  targets: Array<{
    comfyBaseUrl: string
    sends: ModelKeySend[]
    reasons: KeySendReason[]
    refusals: ModelKeyRefusal[]
    /** Nodes that get a key and have no model address. */
    unaddressed?: string[]
  }>
}

/** Without `ask` there is nothing to ask. */
export type CheckModelKeysResp = { ask?: ModelKeyAsk }

export type AnswerModelKeysReq = { askId: string; choice: 'once' | 'always' }
/**
 * To be named in the submission that follows. None for "always": that is kept in the file alone,
 * so that taking it back holds for everything that is sent afterwards.
 */
export type AnswerModelKeysResp = { consentId?: string }

export type ListModelKeyConsentsReq = Record<string, never>
export type ListModelKeyConsentsResp = {
  /** `modelConfigNames` in the order of `modelConfigIds`; `null` for one that has been deleted. */
  consents: Array<KeySendConsent & { modelConfigNames: Array<string | null> }>
}
export type RevokeModelKeyConsentReq = { id: string }
export type RevokeModelKeyConsentResp = Record<string, never>
export type WatchKeyWarningsReq = Record<string, never>
/** A file that came back from ComfyUI and may still hold a model key. */
export type WatchKeyWarningsResp = { fileName: string }

/** Only the window of the app may call any of these. */
export type ModelKeyConsentSvc = {
  check(req: CheckModelKeysReq): Promise<CheckModelKeysResp>
  answer(req: AnswerModelKeysReq): Promise<AnswerModelKeysResp>
  list(req: ListModelKeyConsentsReq): Promise<ListModelKeyConsentsResp>
  revoke(req: RevokeModelKeyConsentReq): Promise<RevokeModelKeyConsentResp>
  watch(req: WatchKeyWarningsReq, resp: ServerStreaming<WatchKeyWarningsResp>): Promise<void>
}

export const modelKeyConsentSvcDef: ServiceDefSheet<ModelKeyConsentSvc> = {
  check: { type: 'unary' },
  answer: { type: 'unary' },
  list: { type: 'unary' },
  revoke: { type: 'unary' },
  watch: { type: 'serverStreaming' }
}
