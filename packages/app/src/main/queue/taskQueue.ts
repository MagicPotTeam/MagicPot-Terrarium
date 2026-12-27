import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ComfyHistory, Workflow, WorkflowInputValue } from '@shared/comfy/types'
import { QueueManager, QueueSource } from '../utils/queueManager'
import { COMFY_PROCESS_TRANSPORT_CLIENT_ID, ComfyHttpCli } from '../comfy/http'
import { getComfyInstancePool, type ComfyPoolInstance } from '../comfy/comfyInstancePool'
import { waitPromptId } from '../comfy/logic'
import { deepCopy, JsonDict, JsonValue } from '@shared/utils/utilTypes'
import { isComfyPostError } from '../comfy/error'
import { isRetryableComfyEndpointError } from '../comfy/comfyTransientErrors'
import { isTaskResultError, TaskResultError } from './taskError'
import { isPromptError } from '@shared/comfy/error'
import { parseDeferredComfyImageInputValue } from '@shared/comfy/deferredImages'
import { fileItemToValue } from '@shared/comfy/funcs'
import { readTestUiEnv, resolveTestArtifactPath, resolveTestUiPolicy } from '../testUiPolicy'
import { getUiLanguage, mainText, type MainTextKey } from '../i18n/mainText'
import { findTaskInBuckets } from './taskMemorySourceUtils'
import { describeFailure, maskForRecord } from '../comfy/recordKeyExit'
import {
  ModelKeyComfyUnreachableError,
  ModelKeyConsentError,
  ModelKeyNotSentError,
  modelKeyGuard
} from '../comfy/llmKeyGuard'
import type { KeySendAllowance } from '../comfy/llmKeyConsent'

const MAX_RETAINED_TASKS_PER_STATUS = 200

export type Task = {
  id: string
  type: 'comfy_prompt'
  client_id: string
  created_at: number
  prompt_id: string | null
  /** Unknown admission must not be treated as permission to submit a second task. */
  submissionOutcome?: 'unknown' | 'admitted'
  payload: Workflow
  extra_data?: JsonDict
  /** What the user allowed about model keys for this task. Made in main. */
  keySend?: KeySendAllowance
  cleanupAfterRun?: boolean
  /** Base URL selected by the instance pool while the task is running. */
  comfyInstanceBaseUrl?: string
  result: ComfyHistory | null
}

const deepCopyTask = (task: Task): Task => {
  return deepCopy(task as JsonValue) as Task
}

const summarizeTaskForLog = (task: Task) => ({
  id: task.id,
  type: task.type,
  client_id: task.client_id,
  created_at: task.created_at,
  prompt_id: task.prompt_id,
  payloadNodeCount: task.payload ? Object.keys(task.payload).length : 0,
  hasExtraData: !!task.extra_data,
  resultStatus: task.result?.status?.status_str ?? null,
  resultOutputCount: task.result ? Object.keys(task.result.outputs || {}).length : 0,
  cleanupAfterRun: task.cleanupAfterRun === true
})

const summarizePromptResultForLog = (result: { prompt_id?: string | null }) => ({
  prompt_id: result.prompt_id ?? null
})

const summarizeTaskResultForLog = (result: ComfyHistory) => ({
  status: result.status.status_str,
  completed: result.status.completed,
  outputCount: Object.keys(result.outputs || {}).length,
  messageCount: Array.isArray(result.status.messages) ? result.status.messages.length : 0
})

const testUiPolicy = resolveTestUiPolicy(readTestUiEnv())

const sanitizeComfyFailureId = (value: string): string =>
  value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .slice(0, 80) || 'unknown'

const resolveComfyFailureArchiveDir = (runId: string): string =>
  resolveTestArtifactPath({
    desktopPath: path.join(os.homedir(), 'Desktop'),
    tempPath: os.tmpdir(),
    policy: testUiPolicy,
    segments: ['comfyui', 'failures', sanitizeComfyFailureId(runId)]
  })

const dataUrlToUint8Array = (dataUrl: string): Uint8Array => {
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex < 0) {
    throw new Error('invalid deferred Comfy image data')
  }

  const metadata = dataUrl.slice(0, commaIndex)
  const payload = dataUrl.slice(commaIndex + 1)
  return metadata.includes(';base64')
    ? new Uint8Array(Buffer.from(payload, 'base64'))
    : new Uint8Array(Buffer.from(decodeURIComponent(payload), 'utf8'))
}

const readDeferredComfyImageBytes = async (deferredImage: {
  dataUrl?: string
  filePath?: string
}): Promise<Uint8Array> => {
  if (deferredImage.filePath) {
    return new Uint8Array(await fs.readFile(deferredImage.filePath))
  }

  if (deferredImage.dataUrl) {
    return dataUrlToUint8Array(deferredImage.dataUrl)
  }

  throw new Error('invalid deferred Comfy image data')
}

type DeferredComfyImageUploadResult = {
  /** Workflow submitted to ComfyUI. Deferred image values are replaced by uploaded file names. */
  promptWorkflow: Workflow
  /** Workflow kept in MagicPot history. Deferred values preserve the original dropped/loaded images. */
  historyWorkflow: Workflow
}

const getWorkflowNodeInputs = (node: unknown): Record<string, WorkflowInputValue> | null => {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return null
  }

  const inputs = (node as { inputs?: unknown }).inputs
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) {
    return null
  }

  return inputs as Record<string, WorkflowInputValue>
}

const uploadDeferredComfyImagesInWorkflow = async (
  workflow: Workflow,
  cli: ComfyHttpCli
): Promise<DeferredComfyImageUploadResult> => {
  const uploadedValueByDeferredValue = new Map<string, string>()
  let hasDeferredImages = false

  for (const node of Object.values(workflow)) {
    const inputs = getWorkflowNodeInputs(node)
    if (!inputs) continue

    for (const value of Object.values(inputs)) {
      if (parseDeferredComfyImageInputValue(value)) {
        hasDeferredImages = true
        break
      }
    }
    if (hasDeferredImages) break
  }

  if (!hasDeferredImages) {
    return {
      promptWorkflow: workflow,
      historyWorkflow: workflow
    }
  }

  const nextWorkflow = deepCopy(workflow as JsonValue) as Workflow
  for (const node of Object.values(nextWorkflow)) {
    const inputs = getWorkflowNodeInputs(node)
    if (!inputs) continue

    for (const [inputName, inputValue] of Object.entries(inputs)) {
      if (typeof inputValue !== 'string') {
        continue
      }

      const deferredImage = parseDeferredComfyImageInputValue(inputValue)
      if (!deferredImage) {
        continue
      }

      let uploadedValue = uploadedValueByDeferredValue.get(inputValue)
      if (!uploadedValue) {
        const uploadedFile = await cli.uploadImage(
          { filename: deferredImage.fileName, type: 'input' },
          await readDeferredComfyImageBytes(deferredImage)
        )
        uploadedValue = fileItemToValue(uploadedFile)
        uploadedValueByDeferredValue.set(inputValue, uploadedValue)
      }
      inputs[inputName] = uploadedValue as WorkflowInputValue
    }
  }

  return {
    promptWorkflow: nextWorkflow,
    historyWorkflow: deepCopy(workflow as JsonValue) as Workflow
  }
}

const serializeErrorForArchive = (error: unknown) => {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack
    }
  }
  return error
}

const safeJsonStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2)
  } catch (error) {
    return JSON.stringify(
      {
        message: 'Failed to serialize value.',
        error: error instanceof Error ? error.message : String(error)
      },
      null,
      2
    )
  }
}

async function persistComfyTaskFailureArchive(task: Task, error: unknown): Promise<void> {
  const runId = task.prompt_id || task.id
  if (!runId) return
  const outputPath = resolveComfyFailureArchiveDir(runId)
  const payload = {
    runId,
    taskId: task.id,
    promptId: task.prompt_id ?? null,
    submissionOutcome: task.submissionOutcome ?? null,
    clientId: task.client_id,
    createdAt: new Date(task.created_at).toISOString(),
    error: serializeErrorForArchive(error),
    result: task.result,
    extraData: task.extra_data ?? null
  }

  await fs.mkdir(outputPath, { recursive: true })
  const write = (name: string, value: unknown): Promise<void> =>
    fs.writeFile(path.join(outputPath, name), safeJsonStringify(value), 'utf8')
  // As one record, so that a key learnt from the workflow is taken out of the error too.
  const shown = maskForRecord({ workflow: task.payload, details: payload })?.value
  if (!shown) {
    await write('error.json', {
      runId,
      taskId: task.id,
      note: 'The keys in this record could not be taken out, so it was not written.'
    })
    return
  }
  await Promise.all([write('workflow.json', shown.workflow), write('error.json', shown.details)])
}

export type TaskQueueState = {
  running: readonly Task[]
  pending: readonly Task[]
  completed: readonly Task[]
  cancelled: readonly Task[]
  error: readonly Task[]
}

export type TaskStatus = 'pending' | 'running' | 'completed' | 'cancelled' | 'error'

class TaskCancelledError extends Error {
  constructor(message = 'Task was cancelled.') {
    super(message)
    this.name = 'AbortError'
  }
}

const isTaskCancelledError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  // A request time limit (AbortSignal.timeout) is a failure, never a user cancellation.
  if (error.name === 'TimeoutError') return false
  return error.name === 'AbortError' || /cancelled/i.test(error.message)
}

/**
 * One controller per running task. Cancelling the task aborts it, which stops an
 * in-flight history poll at once so the queue can move on to the next task.
 */
const runningTaskAbortControllers = new Map<string, AbortController>()

const abortRunningTask = (taskId: string | undefined): void => {
  if (!taskId) return
  runningTaskAbortControllers
    .get(taskId)
    ?.abort(new TaskCancelledError(`Task ${taskId} was cancelled`))
}

/**
 * waitPromptId failures (ComfyLostContactError, ComfyPromptVanishedError in comfy/logic.ts)
 * that the user is told about, with the text that says why the task failed. Matched by name,
 * like AbortError.
 */
const COMFY_PROMPT_LOST_TEXT_KEYS: ReadonlyMap<string, MainTextKey> = new Map<string, MainTextKey>([
  ['ComfyLostContactError', 'comfy.lostContact'],
  ['ComfyPromptVanishedError', 'comfy.promptVanished']
])

const isComfyPromptLostError = (error: unknown): error is Error =>
  error instanceof Error && COMFY_PROMPT_LOST_TEXT_KEYS.has(error.name)

/** The reason for a lost prompt, in the UI language at the time the failure is recorded. */
const describeComfyPromptLostError = (error: Error): string => {
  const key = COMFY_PROMPT_LOST_TEXT_KEYS.get(error.name)
  return key ? mainText(key, undefined, getUiLanguage()) : error.message
}

/** A task result that carries `message`, shown like a ComfyUI execution error. */
const createExecutionErrorResult = (
  task: Task,
  error: Error,
  message: string
): TaskResultError => ({
  prompt: [
    0,
    task.prompt_id ?? '',
    task.payload,
    { client_id: task.client_id, created_at: task.created_at },
    []
  ],
  outputs: {},
  status: {
    status_str: 'error',
    completed: false,
    messages: [
      [
        'execution_error',
        {
          prompt_id: task.prompt_id ?? '',
          timestamp: Date.now(),
          node_id: '',
          node_type: '',
          executed: [],
          exception_message: message,
          exception_type: error.name,
          traceback: [],
          current_inputs: {},
          current_outputs: []
        }
      ]
    ]
  }
})

function rewriteTaskResultPromptMeta(
  task: Task,
  result: ComfyHistory,
  historyWorkflow: Workflow = result.prompt[2]
): ComfyHistory {
  return {
    ...result,
    prompt: [
      result.prompt[0],
      result.prompt[1],
      historyWorkflow,
      {
        ...(result.prompt[3] || {}),
        client_id: task.client_id,
        created_at: task.created_at
      },
      result.prompt[4] || []
    ]
  }
}

class TaskMemorySource implements QueueSource<Task> {
  private pendingTasks: Task[] = []
  private runningTask: Task | null = null
  private completedTasks: Task[] = []
  private cancelledTasks: Task[] = []
  private errorTasks: Task[] = []

  private retainRecent(tasks: Task[]): void {
    if (tasks.length > MAX_RETAINED_TASKS_PER_STATUS) {
      tasks.splice(0, tasks.length - MAX_RETAINED_TASKS_PER_STATUS)
    }
  }

  private retainTerminalTask(tasks: Task[], item: Task): void {
    tasks.push(item)
    this.retainRecent(tasks)
  }

  add(item: Task): string {
    const id = 'task-' + crypto.randomUUID().replace(/-/g, '')
    this.pendingTasks.push({ ...item, id })
    return id
  }
  next() {
    if (this.runningTask) {
      return this.runningTask
    }
    const task = this.pendingTasks.shift()
    if (task) {
      this.runningTask = task
    }
    return task
  }
  done(item: Task) {
    if (this.runningTask && this.runningTask.id === item.id) {
      this.runningTask = null
    }
    this.retainTerminalTask(this.completedTasks, item)
  }
  error(item: Task, error: unknown) {
    if (this.runningTask && this.runningTask.id === item.id) {
      this.runningTask = null
    }

    if (isTaskCancelledError(error)) {
      // cancelTaskWhere already filed a cancelled running task; do not list it twice.
      if (!this.cancelledTasks.some((task) => task.id === item.id)) {
        this.retainTerminalTask(this.cancelledTasks, item)
      }
      return
    }

    if (isTaskResultError(error)) {
      item.result = error
    } else if (isComfyPromptLostError(error)) {
      // executeTask logged error.message; the user reads the localized reason.
      item.result = createExecutionErrorResult(item, error, describeComfyPromptLostError(error))
    } else if (error instanceof ModelKeyNotSentError) {
      // Why nothing was sent: the message names neither a key nor an address.
      item.result = createExecutionErrorResult(item, error, error.message)
    } else {
      console.error(`[TaskQueue] ${item.id} unknown error:`, describeFailure(error))
      // The message is kept as it is: history takes the keys out when it is read.
      const known = error instanceof Error ? error : new Error()
      item.result = createExecutionErrorResult(
        item,
        known,
        error instanceof ComfySubmissionOutcomeUnknownError
          ? mainText('comfy.submissionUnknown', { promptId: error.promptId }, getUiLanguage())
          : known.message || mainText('comfy.taskFailed', undefined, getUiLanguage())
      )
    }
    void persistComfyTaskFailureArchive(item, error).catch((archiveError) => {
      console.warn(`[TaskQueue] Failed to archive ComfyUI failure for ${item.id}:`, archiveError)
    })
    this.retainTerminalTask(this.errorTasks, item)
  }
  queueLength() {
    return this.pendingTasks.length
  }

  private findTask(predicate: (task: Task) => boolean): [TaskStatus, Task] | [null, null] {
    const [status, task] = findTaskInBuckets<Task, TaskStatus>(
      [
        ['completed', this.completedTasks],
        ['cancelled', this.cancelledTasks],
        ['running', this.runningTask ? [this.runningTask] : []],
        ['pending', this.pendingTasks],
        ['error', this.errorTasks]
      ],
      predicate
    )
    return status === null || task === null ? [null, null] : [status, deepCopyTask(task)]
  }

  getTask(id: string): [TaskStatus, Task] | [null, null] {
    return this.findTask((task) => task.id === id)
  }

  getTaskByPromptId(promptId: string): [TaskStatus, Task] | [null, null] {
    return this.findTask((task) => task.prompt_id === promptId)
  }

  getQueue(): TaskQueueState {
    return {
      running: this.runningTask ? [this.runningTask] : [],
      pending: this.pendingTasks,
      completed: this.completedTasks,
      cancelled: this.cancelledTasks,
      error: this.errorTasks
    }
  }

  updateTaskPromptId(task: Task, promptId: string): Task {
    const [, target] = findTaskInBuckets<Task, TaskStatus>(
      [
        ['running', this.runningTask ? [this.runningTask] : []],
        ['pending', this.pendingTasks],
        ['completed', this.completedTasks],
        ['error', this.errorTasks]
      ],
      (candidate) => candidate.id === task.id
    )
    if (!target) return task
    target.prompt_id = promptId
    return target
  }

  private cancelTaskWhere(predicate: (task: Task) => boolean): boolean {
    for (const tasks of [this.pendingTasks, this.errorTasks]) {
      const index = tasks.findIndex(predicate)
      if (index === -1) continue
      const [task] = tasks.splice(index, 1)
      if (task) this.retainTerminalTask(this.cancelledTasks, task)
      return true
    }

    if (this.runningTask && predicate(this.runningTask)) {
      this.retainTerminalTask(this.cancelledTasks, this.runningTask)
      this.runningTask = null
      return true
    }
    return false
  }

  cancelTask(id: string): boolean {
    return this.cancelTaskWhere((task) => task.id === id)
  }

  cancelTaskByPromptId(promptId: string): boolean {
    return this.cancelTaskWhere((task) => task.prompt_id === promptId)
  }
}

async function cleanupComfyMemoryAfterRun(task: Task, cli: ComfyHttpCli): Promise<void> {
  if (!task.cleanupAfterRun) {
    return
  }
  try {
    await cli.freeMemory()
    console.log(`[TaskQueue] ${task.id} requested ComfyUI memory cleanup`)
  } catch (error) {
    console.warn(`[TaskQueue] ${task.id} failed to request ComfyUI memory cleanup:`, error)
  }
}

/**
 * Runs the memory clean-up after a task. A run that was not cancelled waits for it, so the next
 * task starts on freed memory. Once the user has cancelled the task (before or during the
 * clean-up) the queue stops waiting: a server that does not answer would otherwise hold the next
 * task for the clean-up request's whole timeout. The request still runs and logs its outcome.
 */
async function runCleanupAfterRun(
  task: Task,
  cli: ComfyHttpCli,
  cancelSignal: AbortSignal
): Promise<void> {
  const cleanup = cleanupComfyMemoryAfterRun(task, cli).catch((error) => {
    console.warn(`[TaskQueue] ${task.id} ComfyUI memory cleanup failed:`, error)
  })
  // Cancelled: fire and forget. `cleanup` never rejects, so nothing is left unhandled.
  if (cancelSignal.aborted) return
  await new Promise<void>((resolve) => {
    const onAbort = () => resolve()
    cancelSignal.addEventListener('abort', onAbort, { once: true })
    void cleanup.then(() => {
      cancelSignal.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

class RetryableComfyInstanceError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'RetryableComfyInstanceError'
  }
}

const isDefinitivelyUnreachableComfyInstance = (error: unknown): boolean => {
  let current: unknown = error
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current instanceof Error || typeof current === 'object') {
      const record = current as { code?: unknown; message?: unknown; cause?: unknown }
      const code = String(record.code || '')
      // Only a transport-owned pre-connect failure proves that no POST was sent.
      // A server response mentioning these words is not evidence of non-admission.
      if ('status' in record || 'statusCode' in record || 'payload' in record) return false
      if (
        [
          'ECONNREFUSED',
          'ENOTFOUND',
          'EHOSTUNREACH',
          'EAI_AGAIN',
          'ERR_CONNECTION_REFUSED'
        ].includes(code)
      ) {
        return true
      }
      current = record.cause
      continue
    }
    break
  }
  return false
}

class ComfySubmissionOutcomeUnknownError extends Error {
  readonly code = 'COMFY_SUBMISSION_OUTCOME_UNKNOWN'
  constructor(readonly promptId: string) {
    super(
      `ComfyUI submission outcome is unknown for prompt ${promptId}. Check the original instance queue/history before submitting again; no second task was submitted.`
    )
    this.name = 'ComfySubmissionOutcomeUnknownError'
  }
}

const waitForAdmissionAfterSubmitFailure = async (
  cli: ComfyHttpCli,
  promptId: string
): Promise<{ admitted: boolean; promptId: string }> => {
  if (typeof cli.waitForPromptAdmission !== 'function') {
    return { admitted: false, promptId }
  }
  // This client ID is shared by many tasks, so it cannot identify this submission.
  return cli.waitForPromptAdmission(promptId, undefined, 5_000)
}

/** Runs the task on one instance, and takes back the passphrases for its model keys. */
async function executeTaskOnInstance(
  task: Task,
  instance: ComfyPoolInstance,
  requestedPromptId: string,
  cancelSignal?: AbortSignal
): Promise<{ task: Task; cli: ComfyHttpCli }> {
  // Whether ComfyUI is known to be done with the task, or never to have had it.
  let over = false
  try {
    const done = await runTaskOnInstance(task, instance, requestedPromptId, cancelSignal)
    over = true
    return done
  } catch (error) {
    over =
      isTaskResultError(error) ||
      isTaskCancelledError(error) ||
      error instanceof RetryableComfyInstanceError ||
      cancelSignal?.aborted === true ||
      taskSource.getTask(task.id)[0] !== 'running' ||
      (error instanceof Error && error.name === 'ComfyPromptVanishedError')
    throw error
  } finally {
    modelKeyGuard.end(requestedPromptId, over)
  }
}

async function runTaskOnInstance(
  task: Task,
  instance: ComfyPoolInstance,
  requestedPromptId: string,
  cancelSignal?: AbortSignal
): Promise<{ task: Task; cli: ComfyHttpCli }> {
  const cli = instance.client
  task.comfyInstanceBaseUrl = instance.profile.baseUrl
  let promptWorkflow: Workflow
  let historyWorkflow: Workflow
  try {
    const uploaded = await uploadDeferredComfyImagesInWorkflow(task.payload, cli)
    promptWorkflow = uploaded.promptWorkflow
    historyWorkflow = uploaded.historyWorkflow
  } catch (error) {
    if (isRetryableComfyEndpointError(error)) {
      throw new RetryableComfyInstanceError(error)
    }
    throw error
  }

  // Retain the requested identity even if the POST response is lost.
  task = taskSource.updateTaskPromptId(task, requestedPromptId)
  let promptId: string
  try {
    const res = await cli.prompt({
      prompt: promptWorkflow,
      // Keep a single ComfyUI transport client so the shared main-process
      // WebSocket listener continues to receive task progress events.
      client_id: COMFY_PROCESS_TRANSPORT_CLIENT_ID,
      prompt_id: requestedPromptId,
      extra_data: task.extra_data,
      keySend: task.keySend
    })
    promptId = res.prompt_id
  } catch (error) {
    // Nothing was sent, for a reason that may not hold at another instance: another may take it.
    if (error instanceof ModelKeyComfyUnreachableError || error instanceof ModelKeyConsentError)
      throw new RetryableComfyInstanceError(error)
    // Nothing was sent, and another instance would not change that.
    if (error instanceof ModelKeyNotSentError) throw error
    if (!isRetryableComfyEndpointError(error)) throw error
    if (isDefinitivelyUnreachableComfyInstance(error)) {
      throw new RetryableComfyInstanceError(error)
    }
    // A failed/empty lookup does not prove the server did not accept the POST.
    // Follow the exact original prompt only; never adopt another shared-client task.
    let admission: { admitted: boolean; promptId: string } | undefined
    try {
      admission = await waitForAdmissionAfterSubmitFailure(cli, requestedPromptId)
    } catch {
      // Preserve uncertainty and stop here instead of switching instances.
    }
    if (admission?.admitted && admission.promptId === requestedPromptId) {
      promptId = requestedPromptId
    } else {
      task.submissionOutcome = 'unknown'
      throw new ComfySubmissionOutcomeUnknownError(requestedPromptId)
    }
  }

  console.log(
    `[TaskQueue] ${task.id} prompt result:`,
    summarizePromptResultForLog({ prompt_id: promptId })
  )
  task.submissionOutcome = 'admitted'
  task.payload = promptWorkflow
  task = taskSource.updateTaskPromptId(task, promptId)

  const [currentStatus] = taskSource.getTask(task.id)
  if (currentStatus !== 'running') {
    throw new TaskCancelledError(`Task ${task.id} was cancelled`)
  }

  const result = await waitPromptId(
    cli,
    promptId,
    undefined,
    undefined,
    () => {
      const [status] = taskSource.getTask(task.id)
      return status !== 'running'
    },
    cancelSignal
  )

  const [finalStatus] = taskSource.getTask(task.id)
  if (finalStatus !== 'running') {
    throw new TaskCancelledError(`Task ${task.id} was cancelled during execution`)
  }

  const normalizedResult = rewriteTaskResultPromptMeta(task, result, historyWorkflow)
  console.log(`[TaskQueue] ${task.id} result:`, summarizeTaskResultForLog(normalizedResult))
  if (isTaskResultError(normalizedResult)) {
    throw normalizedResult
  }
  task.result = normalizedResult
  return { task, cli }
}

async function executeTask(task: Task): Promise<Task> {
  const pool = getComfyInstancePool()
  let selectedCli: ComfyHttpCli | null = null
  const taskId = task.id
  const cancelController = new AbortController()
  runningTaskAbortControllers.set(taskId, cancelController)
  try {
    console.log(`[TaskQueue] ${task.id} processing task:`, summarizeTaskForLog(task))
    const instances = await pool.orderedAvailableInstances(false, task.payload)
    if (instances.length === 0) {
      throw new Error('No compatible ComfyUI instance is available')
    }
    const requestedPromptId = task.prompt_id || crypto.randomUUID()
    let lastRetryableError: unknown = null
    for (const instance of instances) {
      selectedCli = instance.client
      try {
        const result = await executeTaskOnInstance(
          task,
          instance,
          requestedPromptId,
          cancelController.signal
        )
        pool.preferBaseUrl?.(instance.profile.baseUrl)
        return result.task
      } catch (error) {
        if (!(error instanceof RetryableComfyInstanceError)) throw error
        lastRetryableError = error.cause
        task.comfyInstanceBaseUrl = undefined
        pool.invalidate()
      }
    }
    throw lastRetryableError || new Error('No compatible ComfyUI instance is available')
  } catch (error) {
    if (isComfyPostError(error) && isPromptError(error.payload)) {
      const err: TaskResultError = {
        prompt: [
          0,
          task.prompt_id ?? '',
          task.payload,
          { client_id: task.client_id, created_at: task.created_at },
          []
        ],
        outputs: {},
        status: {
          status_str: 'error',
          completed: false,
          messages: [
            [
              'prompt_error',
              {
                prompt_id: task.prompt_id ?? '',
                timestamp: Date.now(),
                ...error.payload
              }
            ]
          ]
        }
      }
      throw err
    }
    if (isTaskResultError(error) || isTaskCancelledError(error)) {
      throw error
    }
    if (isComfyPromptLostError(error)) {
      // The stored result carries a localized reason; the console keeps ComfyUI's details.
      console.error(`[TaskQueue] ${task.id} ${error.name}: ${error.message}`)
      throw error
    }

    console.error(`[TaskQueue] ${task.id} unknown error:`, describeFailure(error))
    throw error
  } finally {
    if (selectedCli && task.submissionOutcome !== 'unknown') {
      await runCleanupAfterRun(task, selectedCli, cancelController.signal)
    }
    // Kept until the clean-up ends, so a cancel during it still releases the queue.
    if (runningTaskAbortControllers.get(taskId) === cancelController) {
      runningTaskAbortControllers.delete(taskId)
    }
  }
}

const taskSource: TaskMemorySource = new TaskMemorySource()
const taskQueue: QueueManager<Task> = new QueueManager<Task>(taskSource, executeTask)

const createTaskCli = (task?: Task): ComfyHttpCli =>
  new ComfyHttpCli(
    undefined,
    undefined,
    task?.comfyInstanceBaseUrl ? { baseUrl: task.comfyInstanceBaseUrl } : undefined
  )

export async function initTaskQueue() {
  taskQueue.start()
}

export async function stopTaskQueue() {
  taskQueue.stop()
}

export function addTask(task: Task): string {
  const id = taskSource.add(task)
  taskQueue.wake()
  return id
}

export function getTask(id: string) {
  return taskSource.getTask(id)
}

export function getTaskByPromptId(promptId: string) {
  return taskSource.getTaskByPromptId(promptId)
}

export function getQueue() {
  return taskSource.getQueue()
}

export async function cancelTask(id: string): Promise<boolean> {
  const [status, task] = taskSource.getTask(id)
  const promptId = task?.prompt_id || null

  const found = taskSource.cancelTask(id)

  if (found && status === 'running') {
    // Release the queue now; interrupting ComfyUI below is best-effort clean-up.
    abortRunningTask(task?.id)
    void (async () => {
      try {
        const cli = createTaskCli(task)
        const cancelTasks = [cli.interrupt()]

        if (promptId) {
          cancelTasks.push(
            cli.cancel(promptId).catch((error) => {
              console.error(`[TaskQueue] 取消 ComfyUI 任务失败: ${promptId}`, error)
            })
          )
        }

        await Promise.allSettled(cancelTasks)
      } catch (error) {
        console.error(`[TaskQueue] 中断任务失败: ${id}`, error)
      }
    })()
  }

  return found
}

export async function cancelTaskByPromptId(promptId: string): Promise<boolean> {
  const [status, task] = taskSource.getTaskByPromptId(promptId)

  const found = taskSource.cancelTaskByPromptId(promptId)

  if (found && status === 'running') {
    abortRunningTask(task?.id)
    void (async () => {
      try {
        const cli = createTaskCli(task)
        const cancelTasks = [
          cli.interrupt().catch((error) => {
            console.error(`[TaskQueue] 中断任务失败: ${promptId}`, error)
          }),
          cli.cancel(promptId).catch((error) => {
            console.error(`[TaskQueue] 取消 ComfyUI 任务失败: ${promptId}`, error)
          })
        ]

        await Promise.allSettled(cancelTasks)
      } catch (error) {
        console.error(`[TaskQueue] 取消任务失败: ${promptId}`, error)
      }
    })()
  }

  return found
}
