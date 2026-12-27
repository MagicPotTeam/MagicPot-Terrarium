import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useConfig } from '@renderer/hooks/useConfig'
import { useMessage } from '@renderer/hooks/useMessage'
import { useComfyStatusActions, useComfyStatusSelector } from '@renderer/store/hooks/comfyStatus'
import { api } from '@renderer/utils/windowUtils'
import { ComfyHistory } from '@shared/comfy/types'
import { ResultItem } from '@shared/qApp/resultTypes'
import { useQAppContext } from '../components/QAppContext'
import { transformResults } from '../ResultList/resultTransformers'
import { dispatchQAppResultsToCanvas } from '../utils/qAppCanvasDispatch'
import { normalizeQAppErrorMessage } from '../utils/qAppErrorMessage'
import {
  clearPendingQAppRun,
  readPendingQAppRun,
  writePendingQAppRun
} from '../utils/qAppPendingRun'
import { buildQAppSubmitWorkflowRequest } from '../utils/qAppSubmitWorkflow'
import {
  handleQAppPromptErrorResult,
  summarizeQAppGeneratedResults,
  waitForQAppPromptResult
} from '../utils/qAppPromptResult'
import { readPendingQAppGenerationSessionId } from '../utils/qAppTaskPackBridge'
import { resolveQAppSessionKey } from '../utils/qAppSessionIdentity'
import {
  checkQAppDependencies,
  hasBlockingQAppDependencyIssues
} from '../utils/qAppDependencyCheck'
import { confirmModelKeys } from '@renderer/components/modelKeyConfirm'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const readCandidateMessage = (value: unknown, depth = 0): string | null => {
  if (depth > 3) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || null
  }

  if (value instanceof Error) {
    const trimmed = value.message.trim()
    return trimmed || null
  }

  if (!isRecord(value)) {
    return null
  }

  for (const key of ['message', 'error', 'detail', 'exception_message'] as const) {
    const nested = readCandidateMessage(value[key], depth + 1)
    if (nested) return nested
  }

  if ('payload' in value) {
    const payloadMessage = readCandidateMessage(value.payload, depth + 1)
    if (payloadMessage) return payloadMessage
  }

  return null
}

export const formatQAppErrorMessage = (raw: unknown, t?: TFunction): string => {
  const candidate = readCandidateMessage(raw)
  if (candidate) {
    return normalizeQAppErrorMessage(candidate, t)
  }

  if (isRecord(raw) && typeof raw.status === 'number') {
    return normalizeQAppErrorMessage(`HTTP ${raw.status}`, t)
  }

  return normalizeQAppErrorMessage(String(raw), t)
}

const scopeResultItemsToProject = (resultItems: ResultItem[], projectId?: string): ResultItem[] =>
  projectId ? resultItems.map((item) => ({ ...item, projectId })) : resultItems

const MAX_PROMPT_RESULT_KEY_COUNT = 200
const activePromptResultKeys = new Set<string>()
const handledPromptResultKeys = new Set<string>()

const normalizePromptResultKeyPart = (value?: string): string => {
  const trimmed = value?.trim()
  return trimmed || 'default'
}

const buildPromptResultKey = (qAppKey: string, projectId: string | undefined, promptId: string) =>
  [
    normalizePromptResultKeyPart(projectId),
    normalizePromptResultKeyPart(qAppKey),
    normalizePromptResultKeyPart(promptId)
  ].join(':')

const rememberHandledPromptResultKey = (key: string): void => {
  handledPromptResultKeys.add(key)
  if (handledPromptResultKeys.size <= MAX_PROMPT_RESULT_KEY_COUNT) return

  const oldestKey = handledPromptResultKeys.values().next().value
  if (oldestKey) {
    handledPromptResultKeys.delete(oldestKey)
  }
}

// isRunning is global state shared by every runner instance, so it is only reset once no run()
// and no recovery of any runner is still waiting for its result.
let activeQAppRunCount = 0

/** Counts one run or recovery as active; the returned end() reports whether none is left. */
const beginActiveQAppRun = (): (() => boolean) => {
  activeQAppRunCount += 1
  let ended = false
  return () => {
    if (!ended) {
      ended = true
      activeQAppRunCount -= 1
    }
    return activeQAppRunCount === 0
  }
}

export const useQAppRunner = (projectId?: string) => {
  const { t } = useTranslation()
  const {
    validate,
    buildWorkflow,
    buildSubmitExtraData,
    workflow,
    qAppCfg,
    currentQAppKey,
    formState,
    submitClientId,
    submitSessionKey
  } = useQAppContext()
  const { config, configUtils } = useConfig()
  // Only the three fields the runner reads: result appends and error-status updates change other
  // fields of the slice and must not re-render every runner instance.
  const isConnected = useComfyStatusSelector((s) => s.isConnected)
  const isRunning = useComfyStatusSelector((s) => s.isRunning)
  const objectInfos = useComfyStatusSelector((s) => s.objectInfos)
  const { setIsConnected, setIsRunning, setObjectInfos, appendResults, setErrorPromptStatus } =
    useComfyStatusActions()
  const { notifySuccess, notifyError, notifyInfo } = useMessage()
  const recoveringPromptIdsRef = useRef<Set<string>>(new Set())

  const processPromptResult = useCallback(
    async (promptId: string, result: ComfyHistory) => {
      const qAppKey = currentQAppKey || ''
      const promptResultKey = buildPromptResultKey(qAppKey, projectId, promptId)

      if (handledPromptResultKeys.has(promptResultKey)) {
        return
      }
      rememberHandledPromptResultKey(promptResultKey)

      try {
        if (result.status.status_str === 'error') {
          handleQAppPromptErrorResult(promptId, result.status, {
            clearPendingRun: () => clearPendingQAppRun(qAppKey, projectId),
            setErrorPromptStatus,
            notifyError,
            notifyInfo,
            formatError: (raw) => formatQAppErrorMessage(raw, t),
            t
          })
          return
        }

        const resultItems = await transformResults(promptId, result, qAppCfg?.outputNodeIds)

        if (!resultItems || resultItems.length === 0) {
          clearPendingQAppRun(qAppKey, projectId)
          notifyError(t('qapp.run.no_output'))
          return
        }

        const scopedResultItems = scopeResultItemsToProject(resultItems, projectId)
        appendResults(scopedResultItems)

        const generationSessionId = readPendingQAppGenerationSessionId(qAppKey)
        const canvasDispatchCounts = dispatchQAppResultsToCanvas(
          scopedResultItems,
          projectId,
          generationSessionId ?? undefined
        )

        clearPendingQAppRun(qAppKey, projectId)

        const summary = summarizeQAppGeneratedResults(resultItems, t)
        const count = resultItems.length
        if (canvasDispatchCounts.totalCount > 0) {
          notifySuccess(
            summary
              ? t('qapp.run.success_canvas', { summary })
              : t('qapp.run.success_canvas_count', { count })
          )
        } else {
          notifySuccess(
            summary ? t('qapp.run.success', { summary }) : t('qapp.run.success_count', { count })
          )
        }

        console.log(`${t('quickapp.generate.complete')} - 生成了 ${resultItems.length} 个结果`)
      } catch (error) {
        handledPromptResultKeys.delete(promptResultKey)
        throw error
      }
    },
    [
      appendResults,
      currentQAppKey,
      notifyError,
      notifyInfo,
      notifySuccess,
      projectId,
      qAppCfg?.outputNodeIds,
      setErrorPromptStatus,
      t
    ]
  )

  const runDependencyPreflight = useCallback(async (): Promise<boolean> => {
    let latestObjectInfos = objectInfos
    if (isConnected && (workflow || Object.keys(latestObjectInfos || {}).length === 0)) {
      try {
        latestObjectInfos = await api().svcComfy.getObjectInfo({ workflow: workflow ?? undefined })
        setObjectInfos(latestObjectInfos)
      } catch (error) {
        console.warn('[qAppDependencyPreflight] failed to refresh object info:', error)
        // Like a failed side-panel poll: ComfyUI is gone, so block this run up front and let the
        // disconnected state (header, status bar, Submit) and its reconnect polling take over.
        setIsConnected(false)
        notifyError(t('qapp.run.comfy_disconnected'))
        return false
      }
    }

    const report = await checkQAppDependencies({
      cfg: qAppCfg,
      workflow,
      objectInfos: latestObjectInfos,
      configUtils,
      config
    })

    if (!hasBlockingQAppDependencyIssues(report)) {
      return true
    }

    const parts: string[] = []
    if (report.missingModels.length > 0) {
      parts.push(
        t('qapp.callout.preflight_missing_models', {
          count: report.missingModels.length,
          names: report.missingModels.map((item) => item.model.name).join(', ')
        })
      )
    }
    if (report.missingNodeClasses.length > 0) {
      parts.push(
        t('qapp.callout.preflight_missing_nodes', {
          count: report.missingNodeClasses.length,
          names: report.missingNodeClasses.join(', ')
        })
      )
    }

    notifyError(t('qapp.callout.preflight_failed', { items: parts.join(', ') }))
    return false
  }, [
    config,
    configUtils,
    isConnected,
    notifyError,
    objectInfos,
    qAppCfg,
    setIsConnected,
    setObjectInfos,
    t,
    workflow
  ])

  // The recovery below reads these through refs, so a new identity (for example once
  // qAppCfg.outputNodeIds loads) does not restart a wait that is already in flight.
  const processPromptResultRef = useRef(processPromptResult)
  const notifyErrorRef = useRef(notifyError)
  const tRef = useRef(t)
  useEffect(() => {
    processPromptResultRef.current = processPromptResult
    notifyErrorRef.current = notifyError
    tRef.current = t
  }, [notifyError, processPromptResult, t])

  useEffect(() => {
    const qAppKey = currentQAppKey?.trim()
    if (!qAppKey || !isConnected) return

    const pendingRun = readPendingQAppRun(qAppKey, projectId)
    if (!pendingRun) return

    const { promptId } = pendingRun
    const promptResultKey = buildPromptResultKey(qAppKey, projectId, promptId)
    const recoveringPromptIds = recoveringPromptIdsRef.current
    if (recoveringPromptIds.has(promptId)) return
    if (activePromptResultKeys.has(promptResultKey)) return
    if (handledPromptResultKeys.has(promptResultKey)) return

    let superseded = false
    let finished = false
    // Aborted when the recovery is superseded, so its wait also ends main's poll for the prompt.
    const waitAbort = new AbortController()
    recoveringPromptIds.add(promptId)
    activePromptResultKeys.add(promptResultKey)
    const endRun = beginActiveQAppRun()
    setIsRunning(true)

    // Runs once, when the wait ends or the effect is superseded: frees the prompt so a later
    // effect run can recover it again, and resets isRunning only if nothing else is waiting.
    const finish = () => {
      if (finished) return
      finished = true
      recoveringPromptIds.delete(promptId)
      activePromptResultKeys.delete(promptResultKey)
      if (endRun()) setIsRunning(false)
    }

    void (async () => {
      try {
        const result = await waitForQAppPromptResult(api().svcComfy, promptId, waitAbort.signal)
        if (superseded) return
        await processPromptResultRef.current(promptId, result)
      } catch (error) {
        if (!superseded) {
          const translate = tRef.current
          notifyErrorRef.current(
            `${translate('quickapp.generate.error')}: ${formatQAppErrorMessage(error, translate)}`
          )
        }
      } finally {
        if (!superseded) finish()
      }
    })()

    return () => {
      superseded = true
      waitAbort.abort()
      finish()
    }
  }, [currentQAppKey, isConnected, projectId, setIsRunning])

  const run = useCallback(async () => {
    if (!validate || !buildWorkflow) {
      notifyError(t('qapp.run.not_loaded'))
      return
    }

    if (!isConnected) {
      notifyError(t('qapp.run.comfy_disconnected'))
      return
    }

    const endRun = beginActiveQAppRun()
    try {
      if (!(await runDependencyPreflight())) return
      if (!(await validate())) return

      setIsRunning(true)

      const workflow = await buildWorkflow()
      const keys = await confirmModelKeys({ kind: 'task', workflow, qAppKey: currentQAppKey })
      if (!keys.proceed) return
      const generationSessionId = readPendingQAppGenerationSessionId(currentQAppKey || '')
      const { prompt_id } = await api().svcComfy.submitWorkflow(
        buildQAppSubmitWorkflowRequest({
          keyConsentId: keys.keyConsentId,
          prompt: workflow,
          qAppKey: currentQAppKey,
          clientId: submitClientId,
          sessionKey: resolveQAppSessionKey({
            qAppKey: currentQAppKey,
            projectId,
            generationSessionId: generationSessionId ?? undefined,
            submitSessionKey
          }),
          extraData: buildSubmitExtraData?.()
        })
      )

      const promptResultKey = buildPromptResultKey(currentQAppKey || '', projectId, prompt_id)
      activePromptResultKeys.add(promptResultKey)

      try {
        writePendingQAppRun({
          promptId: prompt_id,
          qAppKey: currentQAppKey || '',
          projectId
        })

        const result = await waitForQAppPromptResult(api().svcComfy, prompt_id)
        await processPromptResult(prompt_id, result)
      } finally {
        activePromptResultKeys.delete(promptResultKey)
      }
    } catch (error) {
      notifyError(`${t('quickapp.generate.error')}: ${formatQAppErrorMessage(error, t)}`)
    } finally {
      if (endRun()) setIsRunning(false)
    }
  }, [
    buildWorkflow,
    buildSubmitExtraData,
    currentQAppKey,
    isConnected,
    notifyError,
    processPromptResult,
    projectId,
    runDependencyPreflight,
    setIsRunning,
    submitClientId,
    submitSessionKey,
    t,
    validate
  ])

  return { run, isRunning }
}
