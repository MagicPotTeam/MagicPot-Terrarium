/** The ways out of the main process for what is recorded of a task: each takes the keys out first. */
import type { ComfyHistory, QueueItem, Workflow } from '@shared/comfy/types'
import type { Config } from '@shared/config/config'
import { mainText } from '../i18n/mainText'
import { configuredModelKeys } from './llmKeySwap'
import { maskRecordKeys } from './recordKeyMask'

// Loaded on its own: config/config needs Electron, which the queue's own code does without.
let readConfig: (() => Config) | undefined
export const configLoaded: Promise<void> = import('../config/config').then(
  (module) => {
    readConfig = module.getConfig
  },
  () => undefined
)

const configured = (): string[] => {
  try {
    return readConfig ? configuredModelKeys(readConfig()) : []
  } catch {
    // Not read yet: what stands in key inputs is still taken out.
    return []
  }
}

export const maskForRecord = <T>(record: T, alsoFrom?: readonly unknown[]): { value: T } | null =>
  maskRecordKeys(record, { configured: configured(), alsoFrom })

const fields = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}

const name = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

/** `ECONNREFUSED` and the like; anything else under `code` could be words. */
const code = (value: unknown): string | undefined => {
  const told = fields(value).code
  return typeof told === 'string' && /^[A-Z0-9_]{1,40}$/.test(told) ? told : undefined
}

/**
 * What a log line may say of a failure (an error, a history entry or its status): kinds, codes and
 * node numbers, never its words, which can quote a key.
 */
export function describeFailure(failure: unknown): Record<string, unknown> {
  const one = fields(failure)
  const status = one.status !== null && typeof one.status === 'object' ? fields(one.status) : one
  const messages = Array.isArray(status.messages) ? status.messages : []
  const payload = fields(one.payload)
  const refused = (errors: unknown) =>
    Object.entries(fields(errors)).map(([nodeId, node]) => ({
      nodeId,
      nodeType: name(fields(node).class_type),
      errorTypes: (Array.isArray(fields(node).errors)
        ? (fields(node).errors as unknown[])
        : []
      ).map((error) => name(fields(error).type))
    }))
  return {
    errorType: failure instanceof Error ? failure.name : (name(one.name) ?? typeof failure),
    httpStatus: typeof one.status === 'number' ? one.status : undefined,
    promptId: name(one.promptId),
    code: code(failure),
    causeCode: code(one.cause),
    refusedNodes: refused(payload.node_errors),
    messages: messages.map((message) => {
      const [type, data] = Array.isArray(message) ? message : []
      const told = fields(data)
      return {
        type: name(type),
        nodeId: name(told.node_id),
        nodeType: name(told.node_type),
        exceptionType: name(told.exception_type),
        refusedNodes: refused(told.node_errors)
      }
    })
  }
}

/** The queue is asked for once a second, and a workflow in it does not get new keys. */
const queued = new WeakMap<Workflow, { keys: string; shown: Workflow }>()

export function queueWorkflow(workflow: Workflow): Workflow {
  if (workflow === null || typeof workflow !== 'object') return {} as Workflow
  const keys = configured().join('\n')
  const known = queued.get(workflow)
  if (known?.keys === keys) return known.shown
  const shown = maskForRecord(workflow)?.value ?? ({} as Workflow)
  queued.set(workflow, { keys, shown })
  return shown
}

/** An item of ComfyUI's own queue; what comes with its workflow can hold secrets too. */
export const foreignQueueItem = (item: QueueItem): QueueItem =>
  maskForRecord(item)?.value ?? ([item[0], item[1], {}, {}, []] as unknown as QueueItem)

/** A history entry as the page may see it; `alsoFrom` is where its keys may be learnt besides. */
export function historyForPage(history: ComfyHistory, alsoFrom: readonly unknown[]): ComfyHistory {
  const masked = maskForRecord(history, alsoFrom)
  if (masked) return masked.value
  const [number, promptId] = history.prompt
  return {
    prompt: [number, promptId, {}, { client_id: history.prompt[3]?.client_id }, []],
    outputs: {},
    status: {
      status_str: 'error',
      completed: false,
      messages: [
        [
          'execution_error',
          {
            prompt_id: promptId,
            timestamp: Date.now(),
            node_id: '',
            node_type: '',
            executed: [],
            exception_message: mainText('comfy.recordNotShown'),
            exception_type: 'Error',
            traceback: [],
            current_inputs: {},
            current_outputs: []
          }
        ]
      ]
    }
  } as unknown as ComfyHistory
}
