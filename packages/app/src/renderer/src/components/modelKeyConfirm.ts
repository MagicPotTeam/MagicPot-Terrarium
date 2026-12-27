/**
 * Asks the user before a model key is given to ComfyUI as it is. Every way of submitting a workflow
 * from the window calls `confirmModelKeys` first; `ModelKeyDialog`, mounted once, shows the
 * question. Main holds back what was not allowed, so a way that forgets to ask sends nothing.
 */
import type {
  CheckModelKeysReq,
  CheckModelKeysResp,
  ModelKeyAsk
} from '@shared/api/svcModelKeyConsent'
import { api } from '@renderer/utils/windowUtils'

export type ModelKeyLeave = { proceed: boolean; keyConsentId?: string }

export type ModelKeyChoice = 'once' | 'always' | 'no'

type Show = (ask: ModelKeyAsk) => Promise<ModelKeyChoice>

let show: Show | null = null
let notSaved: (() => void) | null = null
/** One question at a time. */
let queue: Promise<unknown> = Promise.resolve()

export const registerModelKeyDialog = (next: Show, failed: () => void): (() => void) => {
  show = next
  notSaved = failed
  return () => {
    if (show !== next) return
    show = null
    notSaved = null
  }
}

/**
 * `proceed: false`: the user said not to send. `keyConsentId` goes into the submission.
 * Where nothing can be asked (not the main window, or the check fails), the submission goes on
 * without leave: main decides, and a workflow without keys is not held up.
 */
export async function confirmModelKeys(request: CheckModelKeysReq): Promise<ModelKeyLeave> {
  return askFor(() => api().svcModelKeyConsent?.check(request))
}

/** The same before the unfinished pictures of a batch are sent again. */
export async function confirmBatchRetryKeys(jobId: string): Promise<ModelKeyLeave> {
  return askFor(() => api().svcComfyBatch?.checkRetryKeys({ jobId }))
}

async function askFor(
  check: () => Promise<CheckModelKeysResp> | undefined
): Promise<ModelKeyLeave> {
  let service: ReturnType<typeof api>['svcModelKeyConsent'] | undefined
  let ask: ModelKeyAsk | undefined
  try {
    service = api().svcModelKeyConsent
    ask = (await check())?.ask
  } catch (error) {
    console.warn('[ModelKeys] The keys of this workflow could not be checked:', error)
  }
  if (!service || !ask) return { proceed: true }
  const turn = queue.then(() => (show ? show(ask) : Promise.resolve<ModelKeyChoice>('no')))
  queue = turn.catch(() => undefined)
  const choice = await turn
  if (choice === 'no') return { proceed: false }
  try {
    const { consentId } = await service.answer({ askId: ask.askId, choice })
    return { proceed: true, keyConsentId: consentId }
  } catch (error) {
    if (choice !== 'always') throw error
    // What could not be kept is not taken for a yes.
    console.warn('[ModelKeys] "Always" could not be saved:', error)
    notSaved?.()
    return { proceed: false }
  }
}
