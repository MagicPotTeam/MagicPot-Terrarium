import ImageIcon from '@mui/icons-material/Image'
import { Alert, Button, CircularProgress } from '@mui/material'
import { useMessage } from '@renderer/hooks/useMessage'
import { useComfyStatusActions, useComfyStatusSelector } from '@renderer/store/hooks/comfyStatus'
import { api } from '@renderer/utils/windowUtils'
import { ComfyHistory, Workflow } from '@shared/comfy/types'
import { ResultItem } from '@shared/qApp/resultTypes'
import React, { useState } from 'react'
import { transformResults } from '../ResultList/resultTransformers'
import { useTranslation } from 'react-i18next'
import { useQAppContext } from '../components/QAppContext'
import { dispatchQAppResultsToCanvas } from '../utils/qAppCanvasDispatch'
import { normalizeQAppErrorMessage } from '../utils/qAppErrorMessage'
import { classifyQAppPromptError, summarizeQAppGeneratedResults } from '../utils/qAppPromptResult'
import { buildQAppSubmitWorkflowRequest } from '../utils/qAppSubmitWorkflow'
import { readPendingQAppGenerationSessionId } from '../utils/qAppTaskPackBridge'
import { resolveQAppSessionKey } from '../utils/qAppSessionIdentity'
import type { ProjectTraceEventStatus } from '@shared/projectTrace'
import { emitProjectTraceRuntimeEvent } from '@renderer/features/projectTrace/projectTraceRuntime'
import { confirmModelKeys } from '@renderer/components/modelKeyConfirm'

type SubmitWorkflowButtonProps = {
  isConnected: boolean
  isDesignMode: boolean
  outputNodeIds?: string[]
  validate: () => Promise<boolean> | boolean
  buildWorkflow: () => Promise<Workflow> | Workflow
}

// Only failures are 'error' (red); every other status, including an empty output, stays 'info'.
type SubmitWorkflowStatus = {
  severity: 'error' | 'info'
  text: string
}

const summarizeResultKinds = (resultItems: ResultItem[]): string[] =>
  Array.from(new Set(resultItems.map((item) => item.type))).slice(0, 12)

const SubmitWorkflowButton: React.FC<SubmitWorkflowButtonProps> = ({
  isConnected,
  isDesignMode,
  outputNodeIds,
  validate,
  buildWorkflow
}) => {
  const { t } = useTranslation()
  const { currentQAppKey, buildSubmitExtraData, submitClientId, submitSessionKey } =
    useQAppContext()
  const { notifySuccess, notifyError } = useMessage()
  const [status, setStatus] = useState<SubmitWorkflowStatus | null>(null)
  // Only the running flag is read, so result appends and object_info refreshes do not re-render
  // the button.
  const isRunning = useComfyStatusSelector((s) => s.isRunning)
  const { setIsRunning, appendResults, setErrorPromptStatus } = useComfyStatusActions()

  const emitQuickAppTraceEvent = (
    traceStatus: ProjectTraceEventStatus,
    safeSummary: string,
    options?: {
      entityCount?: number
      outputKinds?: string[]
      riskSignals?: string[]
    }
  ) => {
    emitProjectTraceRuntimeEvent({
      scope: 'quick_app',
      action: 'quick_app_submit_workflow',
      label: currentQAppKey || 'Quick App',
      status: traceStatus,
      safeSummary,
      entityType: 'quick_app_result',
      entityCount: options?.entityCount,
      inputKinds: ['workflow'],
      outputKinds: options?.outputKinds,
      affectedItemCount: options?.entityCount,
      createdItemCount: traceStatus === 'success' ? options?.entityCount : undefined,
      riskSignals: options?.riskSignals
    })
  }

  const generateImage = async () => {
    try {
      if (!(await validate())) {
        return
      }

      setIsRunning(true)
      setStatus({ severity: 'info', text: t('quickapp.generate.submitting') })
      emitQuickAppTraceEvent('info', 'Quick app workflow submission started.')

      const workflow = await buildWorkflow()
      const keys = await confirmModelKeys({ kind: 'task', workflow, qAppKey: currentQAppKey })
      if (!keys.proceed) {
        setStatus({ severity: 'info', text: t('model_keys.not_sent') })
        setIsRunning(false)
        return
      }
      const generationSessionId = readPendingQAppGenerationSessionId(currentQAppKey || '')
      const { prompt_id } = await api().svcComfy.submitWorkflow(
        buildQAppSubmitWorkflowRequest({
          keyConsentId: keys.keyConsentId,
          prompt: workflow,
          qAppKey: currentQAppKey,
          clientId: submitClientId,
          sessionKey: resolveQAppSessionKey({
            qAppKey: currentQAppKey,
            generationSessionId: generationSessionId ?? undefined,
            submitSessionKey
          }),
          extraData: buildSubmitExtraData?.()
        })
      )
      setStatus({ severity: 'info', text: t('quickapp.generate.waiting') })
      setIsRunning(false)

      const result = await new Promise<ComfyHistory>((resolve, reject) => {
        api()
          .svcComfy.waitPromptId(
            { prompt_id },
            {
              onData: (data) => {
                resolve(data[prompt_id])
              }
            }
          )
          .catch((error) => {
            reject(error)
          })
      })

      if (result.status.status_str === 'error') {
        // A run cancelled from the queue is not a failure: no error result, no error trace.
        if (classifyQAppPromptError(result.status) === 'cancelled') {
          setStatus({ severity: 'info', text: t('quickapp.generate.cancelled') })
          emitQuickAppTraceEvent('info', 'Quick app workflow was cancelled.')
          return
        }

        setErrorPromptStatus(prompt_id, result.status)
        emitQuickAppTraceEvent('error', 'Quick app workflow returned an execution error.', {
          riskSignals: ['execution_error']
        })
        const errorLabel = t('quickapp.generate.error')
        const messages = result.status.messages
        for (const message of messages) {
          if (message[0] === 'prompt_error') {
            const msg = normalizeQAppErrorMessage(message[1].error.message, t)
            setStatus({
              severity: 'error',
              text: t('qapp.run.status_failed', { error: errorLabel, message: msg })
            })
            notifyError(`${errorLabel}: ${msg}`)
          }
          if (message[0] === 'execution_error') {
            const msg = normalizeQAppErrorMessage(message[1].exception_message, t)
            setStatus({
              severity: 'error',
              text: t('qapp.run.status_failed', { error: errorLabel, message: msg })
            })
            notifyError(`${errorLabel}: ${msg}`)
          }
        }
        return
      }

      const resultItems = await transformResults(prompt_id, result, outputNodeIds)

      if (!resultItems || resultItems.length === 0) {
        const errorMsg = t('qapp.run.no_output')
        setStatus({ severity: 'info', text: `⚠️ ${errorMsg}` })
        notifyError(errorMsg)
        emitQuickAppTraceEvent(
          'warning',
          'Quick app workflow completed without generated output.',
          {
            riskSignals: ['empty_output']
          }
        )
        return
      }

      appendResults(resultItems)
      dispatchQAppResultsToCanvas(resultItems, undefined, generationSessionId ?? undefined)
      emitQuickAppTraceEvent('success', `Quick app generated ${resultItems.length} result(s).`, {
        entityCount: resultItems.length,
        outputKinds: summarizeResultKinds(resultItems)
      })
      const summary =
        summarizeQAppGeneratedResults(resultItems, t) ||
        t('qapp.run.result_count', { count: resultItems.length })
      setStatus({ severity: 'info', text: t('qapp.run.status_succeeded', { summary }) })
      console.log(`${t('quickapp.generate.complete')} - 生成了 ${resultItems.length} 个结果`)
    } catch (error) {
      console.error('Generate image error:', error)
      const rawMessage = error instanceof Error ? error.message : String(error)
      // normalizeQAppErrorMessage already maps a missing input image ('[Errno 2] ... input').
      const errorMessage = normalizeQAppErrorMessage(rawMessage, t)
      const errorLabel = t('quickapp.generate.error')

      setStatus({
        severity: 'error',
        text: t('qapp.run.status_failed', { error: errorLabel, message: errorMessage })
      })
      notifyError(`${errorLabel}: ${errorMessage}`)
      emitQuickAppTraceEvent('error', 'Quick app workflow failed before completion.', {
        riskSignals: ['runtime_error']
      })
    } finally {
      setIsRunning(false)
    }
  }

  return (
    <>
      <Button
        variant="contained"
        size="large"
        fullWidth
        onClick={generateImage}
        disabled={isRunning || !isConnected || isDesignMode}
        startIcon={isRunning ? <CircularProgress size={20} /> : <ImageIcon />}
        sx={{ height: 48 }}
      >
        {isRunning ? t('quickapp.generate.generating') : t('quickapp.generate.button')}
      </Button>

      {status && <Alert severity={status.severity}>{status.text}</Alert>}
    </>
  )
}

export default SubmitWorkflowButton
