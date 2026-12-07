// packages/app/src/renderer/src/pages/SettingsPage/components/EnvironmentInfo.tsx

import { Button } from '@mui/material'
import { api } from '@renderer/utils/windowUtils'
import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TFunction } from 'i18next'
import { SettingRow, SettingValueList } from './SettingRow'

// 用“状态枚举 + 原始值”的方式避免把英文直接塞进 state
type DetectStatus = 'idle' | 'ok' | 'failed' | 'notfound'

type DetectState = {
  status: DetectStatus
  raw?: string
}

function useDetectItem() {
  const [state, setState] = useState<DetectState>({ status: 'idle', raw: undefined })

  const update = (v?: string) => {
    if (v && v.trim()) {
      setState({ status: 'ok', raw: v.trim() })
    }
  }

  const setFailed = () => {
    setState((prev) => (prev.status === 'ok' ? prev : { status: 'failed' }))
  }

  const finish = () => {
    setState((prev) => (prev.status === 'ok' ? prev : { status: 'notfound' }))
  }

  const reset = () => setState({ status: 'idle', raw: undefined })

  return [state, update, { setFailed, finish, reset }] as const
}

function useDetectInfo(
  ...items: {
    setFailed: () => void
    finish: () => void
    reset: () => void
  }[]
) {
  const setFailedDetect = () => items.forEach((i) => i.setFailed())
  const finishDetect = () => items.forEach((i) => i.finish())
  const resetDetect = () => items.forEach((i) => i.reset())
  return { setFailedDetect, finishDetect, resetDetect }
}

// 根据状态 + 语言，得到展示字符串（切语言时会自动重算）
function displayValue(state: DetectState, t: TFunction) {
  switch (state.status) {
    case 'ok':
      return state.raw ?? ''
    case 'failed':
      return t('environment.status_failed')
    case 'notfound':
      return t('environment.status_not_found')
    case 'idle':
    default:
      return t('environment.status_untested')
  }
}

const EnvironmentInfo: React.FC = () => {
  const { t } = useTranslation()

  const [pythonState, updatePython, pythonOps] = useDetectItem()
  const [pytorchState, updatePytorch, pytorchOps] = useDetectItem()
  const [gpuState, updateGpu, gpuOps] = useDetectItem()

  const { setFailedDetect, finishDetect, resetDetect } = useDetectInfo(
    pythonOps,
    pytorchOps,
    gpuOps
  )
  const [isDetecting, setIsDetecting] = useState(false)

  const detectEnvironment = async () => {
    setIsDetecting(true)
    resetDetect()

    try {
      await api().svcHyper.environmentDetect(
        {},
        {
          onData: (data) => {
            updatePython(data.pythonVersion)
            updatePytorch(data.pytorchVersion)
            updateGpu(data.gpuInfo)
          }
        }
      )
    } catch (error) {
      console.error(t('environment.err_detect_env') + ':', error)
      setFailedDetect()
      setIsDetecting(false)
    } finally {
      finishDetect()
      setIsDetecting(false)
    }
  }

  return (
    <>
      <SettingRow label={t('environment.detect_title')} controlWidth="auto">
        <Button size="small" onClick={detectEnvironment} disabled={isDetecting}>
          {isDetecting ? t('environment.action_detecting') : t('environment.action_detect')}
        </Button>
      </SettingRow>
      <SettingValueList
        items={[
          {
            key: 'python',
            label: t('environment.python_title'),
            value: displayValue(pythonState, t)
          },
          {
            key: 'pytorch',
            label: t('environment.pytorch_title'),
            value: displayValue(pytorchState, t)
          },
          { key: 'gpu', label: t('environment.gpu_title'), value: displayValue(gpuState, t) }
        ]}
      />
    </>
  )
}

export default EnvironmentInfo
