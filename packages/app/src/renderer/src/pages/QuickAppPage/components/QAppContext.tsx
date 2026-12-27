/* eslint-disable react-refresh/only-export-components, @typescript-eslint/no-explicit-any */
import i18next from 'i18next'
import { useMessage } from '@renderer/hooks/useMessage'
import { api } from '@renderer/utils/windowUtils'
import { Workflow } from '@shared/comfy/types'
import { QAppCfg, QAppCfgInput } from '@shared/qApp/cfgTypes'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { getJsonPath } from '@shared/utils/jsonPath'
import { valueToFileItem, fileItemToValue } from '@shared/comfy/funcs'
import { hasMaskedKey } from '@shared/comfy/maskedKey'
import { isRelayAddress, modelSlots, type ModelSlot } from '@shared/comfy/llmInputs'
import { parseDeferredComfyImageInputValue } from '@shared/comfy/deferredImages'
import { JsonDict } from '@shared/utils/utilTypes'
import {
  clearPendingQAppTaskPack,
  QAPP_APPLY_TASK_PACK_EVENT,
  readPendingQAppTaskPack,
  type QAppApplyTaskPackDetail
} from '../utils/qAppTaskPackBridge'

export type QAppValidationOptions = {
  skipImageInputSlots?: string[]
}

type QAppContextType = {
  qAppCfg: QAppCfg | null
  workflow: Workflow | null
  setQAppCfg: React.Dispatch<React.SetStateAction<QAppCfg | null>>
  setWorkflow: React.Dispatch<React.SetStateAction<Workflow | null>>
  submitClientId?: string
  submitSessionKey?: string
  validate?: (options?: QAppValidationOptions) => boolean
  buildWorkflow?: () => Workflow
  buildSubmitExtraData?: () => JsonDict | undefined
  setSubmitClientId: (clientId: string | undefined) => void
  setSubmitSessionKey: (sessionKey: string | undefined) => void
  setValidate: (validate: (() => boolean) | undefined) => void
  setBuildWorkflow: (buildWorkflow: (() => Workflow) | undefined) => void
  setBuildSubmitExtraData: (buildSubmitExtraData: (() => JsonDict | undefined) | undefined) => void
  formState: Map<string, unknown>
  setFormStateValue: (key: string, value: unknown) => void
  currentQAppKey?: string
  isLoading: boolean
}

const QAppContext = createContext<QAppContextType>({
  qAppCfg: null,
  workflow: null,
  setQAppCfg: () => {},
  setWorkflow: () => {},
  submitClientId: undefined,
  submitSessionKey: undefined,
  validate: undefined,
  buildWorkflow: undefined,
  buildSubmitExtraData: undefined,
  setSubmitClientId: () => {},
  setSubmitSessionKey: () => {},
  setValidate: () => {},
  setBuildWorkflow: () => {},
  setBuildSubmitExtraData: () => {},
  formState: new Map(),
  setFormStateValue: () => {},
  currentQAppKey: undefined,
  isLoading: false
})

type QAppContextProviderProps = {
  qAppKey?: string
  // 设计模式等场景下，只使用前端状态和缓存，不从服务端拉取配置
  skipServerFetch?: boolean
  children: React.ReactNode
}

type QAppFillParamsWorkflow = Workflow | Record<string, unknown>

export type QAppFillParamsDetail = {
  qAppKey?: string
  workflow: QAppFillParamsWorkflow
}

// 将缓存提升到模块级别，这样即使组件卸载和重新挂载，缓存也不会丢失
type QAppCacheEntry = {
  cfg: QAppCfg | null
  workflow: Workflow | null
  formState: Map<string, unknown>
}

const qAppCache = new Map<string, QAppCacheEntry>()
const pendingQAppFillParams = new Map<string, QAppFillParamsWorkflow>()
const QAPP_FORM_STATE_STORAGE_PREFIX = 'qapp.formState.v1.'
const MAX_PERSISTED_QAPP_FORM_VALUE_CHARS = 250_000

const normalizeQAppKey = (qAppKey?: string): string => String(qAppKey || '').trim()

const readPendingQAppFillParams = (qAppKey?: string): QAppFillParamsWorkflow | null => {
  const normalizedQAppKey = normalizeQAppKey(qAppKey)
  if (!normalizedQAppKey) return null
  return pendingQAppFillParams.get(normalizedQAppKey) ?? null
}

const clearPendingQAppFillParams = (qAppKey?: string, workflow?: QAppFillParamsWorkflow): void => {
  const normalizedQAppKey = normalizeQAppKey(qAppKey)
  if (!normalizedQAppKey) return

  const pendingWorkflow = pendingQAppFillParams.get(normalizedQAppKey)
  if (workflow && pendingWorkflow && pendingWorkflow !== workflow) {
    return
  }

  pendingQAppFillParams.delete(normalizedQAppKey)
}

export const dispatchQAppFillParams = (detail: QAppFillParamsDetail): void => {
  if (!detail.workflow || typeof window === 'undefined') return

  const hasExplicitQAppKey = Object.prototype.hasOwnProperty.call(detail, 'qAppKey')
  const normalizedQAppKey = normalizeQAppKey(detail.qAppKey)
  if (hasExplicitQAppKey && !normalizedQAppKey) {
    return
  }

  const nextDetail: QAppFillParamsDetail = hasExplicitQAppKey
    ? { qAppKey: normalizedQAppKey, workflow: detail.workflow }
    : { workflow: detail.workflow }

  if (hasExplicitQAppKey) {
    pendingQAppFillParams.set(normalizedQAppKey, detail.workflow)
  }

  window.dispatchEvent(new CustomEvent('qapp:fillParams', { detail: nextDetail }))
}

const getPersistedQAppFormStateStorageKey = (qAppKey: string): string =>
  `${QAPP_FORM_STATE_STORAGE_PREFIX}${encodeURIComponent(qAppKey)}`

const buildPersistableQAppFormStateRecord = (
  formState: Map<string, unknown>
): Record<string, unknown> => {
  const record: Record<string, unknown> = {}

  for (const [key, value] of formState.entries()) {
    try {
      const serializedValue = JSON.stringify(value)
      if (!serializedValue || serializedValue.length > MAX_PERSISTED_QAPP_FORM_VALUE_CHARS) {
        continue
      }
      record[key] = JSON.parse(serializedValue)
    } catch {
      /* skip values that cannot safely round-trip through localStorage */
    }
  }

  return record
}

const readPersistedQAppFormState = (qAppKey?: string): Map<string, unknown> => {
  if (!qAppKey || typeof window === 'undefined') return new Map()

  try {
    const raw = window.localStorage.getItem(getPersistedQAppFormStateStorageKey(qAppKey))
    if (!raw) return new Map()
    const parsed = JSON.parse(raw)
    if (!isPlainQAppValueRecord(parsed)) return new Map()
    return new Map(Object.entries(parsed))
  } catch {
    return new Map()
  }
}

const writePersistedQAppFormState = (
  qAppKey: string | undefined,
  formState: Map<string, unknown>
) => {
  if (!qAppKey || typeof window === 'undefined') return

  try {
    const storageKey = getPersistedQAppFormStateStorageKey(qAppKey)
    const persistedRecord = buildPersistableQAppFormStateRecord(formState)
    if (Object.keys(persistedRecord).length === 0) {
      window.localStorage.removeItem(storageKey)
      return
    }
    window.localStorage.setItem(storageKey, JSON.stringify(persistedRecord))
  } catch (error) {
    console.warn('[QAppContext] failed to persist QApp form state:', error)
  }
}

const clearPersistedQAppFormState = (qAppKey?: string) => {
  if (typeof window === 'undefined') return

  try {
    if (qAppKey !== undefined) {
      window.localStorage.removeItem(getPersistedQAppFormStateStorageKey(qAppKey))
      return
    }

    const keysToRemove: string[] = []
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)
      if (key?.startsWith(QAPP_FORM_STATE_STORAGE_PREFIX)) {
        keysToRemove.push(key)
      }
    }
    keysToRemove.forEach((key) => window.localStorage.removeItem(key))
  } catch {
    /* ignore storage cleanup failures */
  }
}

const getCachedOrPersistedQAppFormState = (qAppKey?: string): Map<string, unknown> => {
  if (!qAppKey) return new Map()
  const cached = qAppCache.get(qAppKey)?.formState
  if (cached && cached.size > 0) return new Map(cached)
  return readPersistedQAppFormState(qAppKey)
}

const cloneQAppCacheEntry = (entry: QAppCacheEntry): QAppCacheEntry => ({
  cfg: entry.cfg,
  workflow: entry.workflow,
  formState: new Map(entry.formState)
})

const isPlainQAppValueRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

const qAppInputValueEquals = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) {
    return true
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false
    }

    return left.every((item, index) => qAppInputValueEquals(item, right[index]))
  }

  if (isPlainQAppValueRecord(left) || isPlainQAppValueRecord(right)) {
    if (!isPlainQAppValueRecord(left) || !isPlainQAppValueRecord(right)) {
      return false
    }

    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) {
      return false
    }

    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        qAppInputValueEquals(left[key], right[key])
    )
  }

  return false
}

const qAppFormStateEquals = (left: Map<string, unknown>, right: Map<string, unknown>): boolean => {
  if (left === right) {
    return true
  }
  if (left.size !== right.size) {
    return false
  }

  for (const [key, value] of left.entries()) {
    if (!right.has(key) || !qAppInputValueEquals(value, right.get(key))) {
      return false
    }
  }

  return true
}

export const QAppContextProvider = ({
  qAppKey,
  skipServerFetch,
  children
}: QAppContextProviderProps) => {
  // 初始化时就从缓存恢复 formState，确保在组件挂载时就有正确的值
  const [qAppCfg, setQAppCfg] = useState<QAppCfg | null>(() => {
    if (!qAppKey) return null
    const cached = qAppCache.get(qAppKey)
    return cached?.cfg ?? null
  })
  const [workflow, setWorkflow] = useState<Workflow | null>(() => {
    if (!qAppKey) return null
    const cached = qAppCache.get(qAppKey)
    return cached?.workflow ?? null
  })
  const [validate, setValidateInternal] = useState<(() => boolean) | undefined>(undefined)
  const [buildWorkflow, setBuildWorkflowInternal] = useState<(() => Workflow) | undefined>(
    undefined
  )
  const [buildSubmitExtraData, setBuildSubmitExtraDataInternal] = useState<
    (() => JsonDict | undefined) | undefined
  >(undefined)
  const [submitClientId, setSubmitClientIdInternal] = useState<string | undefined>(undefined)
  const [submitSessionKey, setSubmitSessionKeyInternal] = useState<string | undefined>(undefined)
  const { notifyError, notifyInfo } = useMessage()
  const notifyErrorRef = useRef(notifyError)
  const notifyInfoRef = useRef(notifyInfo)
  const [formState, setFormState] = useState<Map<string, unknown>>(() =>
    getCachedOrPersistedQAppFormState(qAppKey)
  )
  const replaceFormStateIfChanged = useCallback((nextFormState: Map<string, unknown>) => {
    setFormState((prev) => (qAppFormStateEquals(prev, nextFormState) ? prev : nextFormState))
  }, [])
  const [loadedQAppKey, setLoadedQAppKey] = useState(qAppKey)
  const qAppKeyChangedDuringRender = loadedQAppKey !== qAppKey
  const pendingWorkflowRef = useRef<QAppFillParamsWorkflow | null>(null)
  const pendingWorkflowApplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduledPendingWorkflowRef = useRef<QAppFillParamsWorkflow | null>(null)
  const scheduledPendingCfgRef = useRef<QAppCfg | null>(null)
  const pendingTaskPackRef = useRef<QAppApplyTaskPackDetail | null>(null)
  const fillParamsFromWorkflowRef = useRef<
    ((sourceWorkflow: Workflow, cfg: QAppCfg | null) => void) | null
  >(null)
  const [isLoading, setIsLoading] = useState(false)
  const formStateRef = useRef(formState)
  /** Which filling of the form is the latest, so that a late answer changes nothing. */
  const fillTurnRef = useRef(0)

  useEffect(() => {
    formStateRef.current = formState
  }, [formState])

  useEffect(() => {
    notifyErrorRef.current = notifyError
    notifyInfoRef.current = notifyInfo
  }, [notifyError, notifyInfo])

  useEffect(() => {
    return () => {
      if (pendingWorkflowApplyTimerRef.current !== null) {
        clearTimeout(pendingWorkflowApplyTimerRef.current)
        pendingWorkflowApplyTimerRef.current = null
      }
      scheduledPendingWorkflowRef.current = null
      scheduledPendingCfgRef.current = null
      pendingWorkflowRef.current = null
      fillTurnRef.current += 1
    }
  }, [qAppKey])

  // Block cache writeback while an invalidation→refetch cycle is in progress
  // to prevent stale state from being written back into the cache.
  const cacheWriteBlockedRef = useRef(false)

  // Listen for cache invalidation events (e.g. after save/delete of a QApp with the same name)
  // This forces the provider to clear stale state and re-fetch from server
  const [cacheInvalidationTick, setCacheInvalidationTick] = useState(0)
  useEffect(() => {
    const handler = (e: Event) => {
      const key = (e as CustomEvent).detail?.key
      if (key && key === qAppKey) {
        // Block cache writeback immediately so the stale state cannot be
        // re-persisted into the module-level cache before React flushes
        // the null/empty state updates below.
        cacheWriteBlockedRef.current = true
        // The cache for our current key was cleared externally
        // Reset local state so the fetch effect re-runs with fresh data
        setQAppCfg(null)
        setWorkflow(null)
        replaceFormStateIfChanged(new Map())
        setCacheInvalidationTick((prev) => prev + 1)
      }
    }
    window.addEventListener('qapp:cache-invalidated', handler)
    return () => window.removeEventListener('qapp:cache-invalidated', handler)
  }, [qAppKey, replaceFormStateIfChanged])

  // 先定义 setFormStateValue，因为 fillParamsFromWorkflow 需要使用它
  const setFormStateValue = useCallback((key: string, value: unknown) => {
    setFormState((prev) => {
      const current = prev.get(key)
      if (prev.has(key) && qAppInputValueEquals(current, value)) {
        return prev
      }
      const next = new Map(prev)
      next.set(key, value)
      return next
    })
  }, [])

  // 从工作流中提取参数并填充到表单
  const applyTaskPackToInputs = useCallback(
    async (detail: QAppApplyTaskPackDetail, cfg: QAppCfg | null) => {
      if (!cfg || !qAppKey || detail.qAppKey !== qAppKey) {
        return
      }

      const promptInput = cfg.inputs.find(
        (input): input is Extract<QAppCfgInput, { component: 'InputPrompt' }> =>
          input.component === 'InputPrompt'
      )
      const imageInputs = cfg.inputs.filter(
        (input): input is Extract<QAppCfgInput, { component: 'InputComfyImage' }> =>
          input.component === 'InputComfyImage'
      )

      if (promptInput) {
        setFormStateValue(promptInput.slot, detail.promptText)
      }

      for (const [index, imageInput] of imageInputs.entries()) {
        const source = detail.referenceImages[index]
        if (!source) {
          break
        }

        try {
          const response = await fetch(source.src)
          const blob = await response.blob()
          const file = new File([blob], source.fileName || `reference-${index + 1}.png`, {
            type: blob.type || 'image/png'
          })
          const uploadRes = await api().svcComfy.uploadImage({
            fileItem: { filename: file.name, type: 'input' },
            image: new Uint8Array(await file.arrayBuffer())
          })

          if (uploadRes.filename) {
            setFormStateValue(imageInput.slot, fileItemToValue(uploadRes))
          }
        } catch (error) {
          console.warn('[QAppContext] failed to apply task-pack image:', error)
        }
      }

      pendingTaskPackRef.current = null
      clearPendingQAppTaskPack(detail.qAppKey)
    },
    [qAppKey, setFormStateValue]
  )

  const fillParamsFromWorkflow = useCallback(
    (sourceWorkflow: Workflow, cfg: QAppCfg | null) => {
      if (!cfg) {
        return
      }
      // The address, key and name of a model are held back until it is known whose key the
      // workflow has; the address of a stranger would otherwise get the key that is kept here.
      const modelSlot = modelSlots(workflow)
      const held: Array<ModelSlot & { key: string; value: unknown }> = []
      const turn = (fillTurnRef.current += 1)
      // A record has its keys taken out; what the form holds is kept where the record had one.
      const fill = (key: string, value: unknown): void => {
        const slot = modelSlot(key)
        if (slot) held.push({ ...slot, key, value })
        else if (!hasMaskedKey(value)) setFormStateValue(key, value)
      }

      /** A model's parts are taken together, and only from a workflow with a key of one's own. */
      const fillModelParts = async (): Promise<void> => {
        const own = new Set(
          await api()
            .svcQApp.ownLlmKeyNodes({
              workflow: sourceWorkflow,
              nodeIds: [...new Set(held.flatMap((part) => part.of))]
            })
            .then((answer) => answer.nodeIds)
            .catch((error: unknown) => {
              console.warn('[QAppContext] Cannot tell whose model key the workflow has:', error)
              return []
            })
        )
        if (turn !== fillTurnRef.current) return

        let kept = false
        for (const { key, value, of, address } of held) {
          if (of.every((id) => own.has(id))) {
            if (!hasMaskedKey(value)) setFormStateValue(key, value)
          } else if (
            address &&
            typeof value === 'string' &&
            value.trim() !== '' &&
            !isRelayAddress(value)
          ) {
            let present = formStateRef.current.get(key)
            try {
              if (present === undefined && workflow) present = getJsonPath(key, workflow)
            } catch {
              // The quick app's own workflow has nothing there.
            }
            kept ||= value !== present
          }
        }
        if (kept) notifyInfoRef.current(i18next.t('qapp.execute.model_not_filled'))
      }

      // 遍历所有输入项，从工作流中提取参数值
      for (const input of cfg.inputs) {
        if (input.component === 'Section' || input.component === 'Description') {
          continue
        }

        const inputCfg = input as QAppCfgInput

        // 处理有slot的输入项
        if ('slot' in inputCfg) {
          try {
            const value = getJsonPath(inputCfg.slot, sourceWorkflow)
            if (value !== undefined) {
              // 如果是图片输入，需要从ComfyUI获取图片并重新上传
              if (
                inputCfg.component === 'InputComfyImage' ||
                inputCfg.component === 'InputComfyImageMask'
              ) {
                console.log(
                  `[fillParamsFromWorkflow] 图片输入 ${inputCfg.slot}:`,
                  value,
                  typeof value
                )

                // 如果值是字符串（文件名或延迟图片），设置到表单中。
                // 延迟图片值包含原始图像数据，可直接恢复拖拽/加载时的图像；普通文件名再尝试从 ComfyUI 取回并重新上传。
                if (typeof value === 'string' && value.trim()) {
                  const deferredImage = parseDeferredComfyImageInputValue(value)
                  console.log(`[fillParamsFromWorkflow] 设置图片原值 ${inputCfg.slot}:`, value)
                  fill(inputCfg.slot, value)

                  if (!deferredImage) {
                    // 然后异步尝试重新上传图片
                    ;(async () => {
                      try {
                        const fileItem = valueToFileItem(value)
                        console.log(`[fillParamsFromWorkflow] 尝试从ComfyUI获取图片:`, fileItem)

                        // 从ComfyUI获取图片数据
                        const viewRes = await api().svcComfy.getView(fileItem)
                        const imageBytes = viewRes.result

                        // 将图片数据转换为File对象
                        const blob = new Blob([imageBytes as BlobPart], { type: 'image/png' })
                        const file = new File([blob], fileItem.filename || 'image.png', {
                          type: 'image/png'
                        })

                        // 上传图片到ComfyUI
                        const arrayBuffer = await file.arrayBuffer()
                        const uint8 = new Uint8Array(arrayBuffer)
                        const uploadRes = await api().svcComfy.uploadImage({
                          fileItem: { filename: file.name, type: 'input' },
                          image: uint8
                        })

                        if (uploadRes.filename) {
                          // 使用新上传的图片值
                          const newValue = fileItemToValue(uploadRes)
                          console.log(
                            `[fillParamsFromWorkflow] 图片上传成功，更新值 ${inputCfg.slot}:`,
                            newValue
                          )
                          fill(inputCfg.slot, newValue)
                        }
                      } catch (error) {
                        // 如果获取或上传失败，保持原值不变（已经在上面设置了）
                        console.warn(
                          `[fillParamsFromWorkflow] 无法重新上传图片 ${inputCfg.slot}:`,
                          error
                        )
                      }
                    })()
                  }
                } else if (Array.isArray(value) && value.length === 2) {
                  // 如果值是数组（节点输出），直接使用原值
                  console.log(
                    `[fillParamsFromWorkflow] 图片值为数组（节点输出）${inputCfg.slot}:`,
                    value
                  )
                  fill(inputCfg.slot, value)
                } else {
                  // 其他情况，直接设置值
                  console.log(`[fillParamsFromWorkflow] 图片值其他格式 ${inputCfg.slot}:`, value)
                  fill(inputCfg.slot, value)
                }
              } else {
                // 非图片输入，直接设置值
                fill(inputCfg.slot, value)
              }
            }
          } catch (error) {
            // 忽略提取失败的情况
            console.warn(`无法从工作流中提取参数 ${inputCfg.slot}:`, error)
          }
        }

        // 处理InputImageSize的特殊情况（可能有seperateSlots）
        if (inputCfg.component === 'InputImageSize' && 'seperateSlots' in inputCfg) {
          if (inputCfg.seperateSlots && 'widthSlot' in inputCfg && 'heightSlot' in inputCfg) {
            try {
              const width = getJsonPath(inputCfg.widthSlot, sourceWorkflow)
              const height = getJsonPath(inputCfg.heightSlot, sourceWorkflow)
              if (width !== undefined) {
                fill(inputCfg.widthSlot, width)
              }
              if (height !== undefined) {
                fill(inputCfg.heightSlot, height)
              }
            } catch (error) {
              console.warn(`无法从工作流中提取图片尺寸参数:`, error)
            }
          } else if (!inputCfg.seperateSlots && 'nodeSlot' in inputCfg) {
            try {
              const nodeValue = getJsonPath(inputCfg.nodeSlot, sourceWorkflow)
              if (nodeValue !== undefined && typeof nodeValue === 'object' && nodeValue !== null) {
                const nodeValueObj = nodeValue as { width?: number; height?: number }
                const width = nodeValueObj.width
                const height = nodeValueObj.height
                if (width !== undefined) {
                  fill(`${inputCfg.nodeSlot}.width`, width)
                }
                if (height !== undefined) {
                  fill(`${inputCfg.nodeSlot}.height`, height)
                }
              }
            } catch (error) {
              console.warn(`无法从工作流中提取图片尺寸参数:`, error)
            }
          }
        }

        // 处理InputLLMAPI的特殊情况
        if (inputCfg.component === 'InputLLMAPI' && 'seperateSlots' in inputCfg) {
          if (inputCfg.seperateSlots) {
            if ('modelNameSlot' in inputCfg) {
              try {
                const value = getJsonPath(inputCfg.modelNameSlot, sourceWorkflow)
                if (value !== undefined) {
                  fill(inputCfg.modelNameSlot, value)
                }
              } catch (error) {
                console.warn(`无法从工作流中提取模型名称:`, error)
              }
            }
            if ('baseUrlSlot' in inputCfg) {
              try {
                const value = getJsonPath(inputCfg.baseUrlSlot, sourceWorkflow)
                if (value !== undefined) {
                  fill(inputCfg.baseUrlSlot, value)
                }
              } catch (error) {
                console.warn(`无法从工作流中提取基础URL:`, error)
              }
            }
            if ('apiKeySlot' in inputCfg) {
              try {
                const value = getJsonPath(inputCfg.apiKeySlot, sourceWorkflow)
                if (value !== undefined) {
                  fill(inputCfg.apiKeySlot, value)
                }
              } catch (error) {
                console.warn(`无法从工作流中提取API密钥:`, error)
              }
            }
          } else if ('nodeSlot' in inputCfg) {
            try {
              const nodeValue = getJsonPath(inputCfg.nodeSlot, sourceWorkflow)
              if (nodeValue !== undefined && typeof nodeValue === 'object' && nodeValue !== null) {
                const nodeValueObj = nodeValue as {
                  model_name?: string
                  base_url?: string
                  api_key?: string
                }
                const modelName = nodeValueObj.model_name
                const baseUrl = nodeValueObj.base_url
                const apiKey = nodeValueObj.api_key
                if (modelName !== undefined) {
                  fill(`${inputCfg.nodeSlot}.model_name`, modelName)
                }
                if (baseUrl !== undefined) {
                  fill(`${inputCfg.nodeSlot}.base_url`, baseUrl)
                }
                if (apiKey !== undefined) {
                  fill(`${inputCfg.nodeSlot}.api_key`, apiKey)
                }
              }
            } catch (error) {
              console.warn(`无法从工作流中提取LLM API参数:`, error)
            }
          }
        }

        // 处理 InputLoRAChain 的特殊情况：从工作流中提取 LoRA 节点信息
        if (inputCfg.component === 'InputLoRAChain') {
          try {
            const loraLabel = inputCfg.label || ''
            const outputModelSlots =
              'outputModelSlots' in inputCfg ? (inputCfg as any).outputModelSlots : []
            const outputClipSlots =
              'outputClipSlots' in inputCfg ? (inputCfg as any).outputClipSlots : []
            const formKey = `${loraLabel}-${(outputModelSlots || []).join('|')}-${(outputClipSlots || []).join('|')}`

            // 从 workflow 中查找以 "QAppInputLoRAChain-{label}_" 开头的 LoRA 节点
            const prefix = `QAppInputLoRAChain-${loraLabel}_`
            const loraConfigs: Array<{
              lora_name: string
              strength_model: number
              strength_clip: number
            }> = []

            // 收集所有匹配的 LoRA 节点
            const matchingKeys = Object.keys(sourceWorkflow)
              .filter((k) => k.startsWith(prefix))
              .sort() // 按名称排序确保顺序正确

            for (const nodeKey of matchingKeys) {
              const node = sourceWorkflow[nodeKey] as any
              if (node && node.class_type === 'LoraLoader' && node.inputs) {
                loraConfigs.push({
                  lora_name: node.inputs.lora_name || '',
                  strength_model:
                    typeof node.inputs.strength_model === 'number'
                      ? node.inputs.strength_model
                      : 1.0,
                  strength_clip:
                    typeof node.inputs.strength_clip === 'number' ? node.inputs.strength_clip : 1.0
                })
              }
            }

            if (loraConfigs.length > 0) {
              console.log(
                `[fillParamsFromWorkflow] 提取到 ${loraConfigs.length} 个 LoRA:`,
                loraConfigs.map((l) => l.lora_name)
              )
              fill(formKey, loraConfigs)
            }
          } catch (error) {
            console.warn(`无法从工作流中提取LoRA参数:`, error)
          }
        }
      }

      if (held.length > 0) void fillModelParts()
    },
    [setFormStateValue, workflow]
  )

  // 使用useEffect更新ref，避免在渲染期间直接赋值
  useEffect(() => {
    fillParamsFromWorkflowRef.current = fillParamsFromWorkflow
  }, [fillParamsFromWorkflow])

  const schedulePendingWorkflowApply = useCallback(
    (cfg: QAppCfg | null) => {
      const pendingWorkflow = pendingWorkflowRef.current ?? readPendingQAppFillParams(qAppKey)
      if (!pendingWorkflow || !fillParamsFromWorkflowRef.current || !cfg) {
        return
      }

      pendingWorkflowRef.current = pendingWorkflow

      if (pendingWorkflowApplyTimerRef.current !== null) {
        clearTimeout(pendingWorkflowApplyTimerRef.current)
      }

      scheduledPendingWorkflowRef.current = pendingWorkflow
      scheduledPendingCfgRef.current = cfg
      pendingWorkflowApplyTimerRef.current = setTimeout(() => {
        pendingWorkflowApplyTimerRef.current = null
        const workflowToApply = scheduledPendingWorkflowRef.current
        const cfgToApply = scheduledPendingCfgRef.current
        scheduledPendingWorkflowRef.current = null
        scheduledPendingCfgRef.current = null

        if (!workflowToApply || !cfgToApply) {
          return
        }

        fillParamsFromWorkflowRef.current?.(workflowToApply as Workflow, cfgToApply)
        if (pendingWorkflowRef.current === workflowToApply) {
          pendingWorkflowRef.current = null
        }
        clearPendingQAppFillParams(qAppKey, workflowToApply)
      }, 100)
    },
    [qAppKey]
  )

  useEffect(() => {
    let cancelled = false

    if (!qAppKey) {
      pendingWorkflowRef.current = null
      setQAppCfg(null)
      setWorkflow(null)
      replaceFormStateIfChanged(new Map())
      setLoadedQAppKey(qAppKey)
      cacheWriteBlockedRef.current = false
      return
    }

    const cached = qAppCache.get(qAppKey)
    const hasCachedSnapshot = Boolean(cached?.cfg && cached?.workflow)

    setIsLoading(!hasCachedSnapshot)
    const restoredFormState = getCachedOrPersistedQAppFormState(qAppKey)
    replaceFormStateIfChanged(restoredFormState)
    setQAppCfg(cached?.cfg ?? null)
    setWorkflow(cached?.workflow ?? null)
    setLoadedQAppKey(qAppKey)
    schedulePendingWorkflowApply(cached?.cfg ?? null)

    if (skipServerFetch) {
      setIsLoading(false)
      cacheWriteBlockedRef.current = false
      return
    }

    const fetchQAppCfg = async () => {
      try {
        let resCfg: QAppCfg
        let resWorkflow: Workflow

        if (qAppKey.startsWith('~remote/')) {
          const { fetchRemoteQAppCfg } = await import('@renderer/utils/remoteQApp')
          const stateResp = await api().svcState.getConfig({})
          const serverOrigin = stateResp.config.remote_llm_server_config?.server_origin
          if (!serverOrigin) {
            throw new Error(i18next.t('qapp.execute.remote_llm_server_missing'))
          }
          const remoteRes = await fetchRemoteQAppCfg(serverOrigin, qAppKey, stateResp.config)
          resCfg = remoteRes.cfg
          resWorkflow = remoteRes.workflow
          // The remote computer keeps its keys to itself.
          if (!cancelled && (remoteRes.keysRemoved ?? 0) > 0)
            notifyInfoRef.current(i18next.t('qapp.execute.remote_keys_not_sent'))
        } else {
          const res = await api().svcQApp.getQAppCfg({ key: qAppKey })
          resCfg = res.cfg
          resWorkflow = res.workflow
        }

        if (cancelled) {
          return
        }

        setQAppCfg(resCfg)
        setWorkflow(resWorkflow)
        const restoredFormStateAfterFetch = getCachedOrPersistedQAppFormState(qAppKey)
        if (restoredFormStateAfterFetch.size > 0) {
          replaceFormStateIfChanged(restoredFormStateAfterFetch)
        }
        schedulePendingWorkflowApply(resCfg)
      } catch (error) {
        if (cancelled) {
          return
        }
        console.error('fetchQAppCfg', error)
        notifyErrorRef.current(i18next.t('qapp.execute.load_config_failed'))
        if (!cached?.cfg) {
          setQAppCfg(null)
        }
        if (!cached?.workflow) {
          setWorkflow(null)
        }
        const restoredFormStateAfterError = getCachedOrPersistedQAppFormState(qAppKey)
        if (restoredFormStateAfterError.size > 0) {
          replaceFormStateIfChanged(restoredFormStateAfterError)
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false)
          // Fresh data has been loaded (or load failed), allow cache
          // writeback again so subsequent user edits are persisted.
          cacheWriteBlockedRef.current = false
        }
      }
    }

    fetchQAppCfg()

    return () => {
      cancelled = true
    }
  }, [
    qAppKey,
    skipServerFetch,
    cacheInvalidationTick,
    replaceFormStateIfChanged,
    schedulePendingWorkflowApply
  ])

  useEffect(() => {
    if (qAppKeyChangedDuringRender) {
      return
    }
    schedulePendingWorkflowApply(qAppCfg)
  }, [qAppCfg, qAppKeyChangedDuringRender, schedulePendingWorkflowApply])

  useEffect(() => {
    if (!qAppKey || qAppKeyChangedDuringRender) {
      return
    }
    // Skip cache writeback while an invalidation→refetch cycle is in progress.
    // Without this guard, the stale state (which hasn't been flushed yet by
    // React) would be written right back into the cache, defeating the
    // invalidation.
    if (cacheWriteBlockedRef.current) {
      return
    }
    const prev = qAppCache.get(qAppKey)
    qAppCache.set(qAppKey, {
      cfg: qAppCfg ?? prev?.cfg ?? null,
      workflow: workflow ?? prev?.workflow ?? null,
      formState: new Map(formState)
    })
    writePersistedQAppFormState(qAppKey, formState)
  }, [qAppKey, qAppKeyChangedDuringRender, qAppCfg, workflow, formState])

  const setValidateFn = useCallback((next: (() => boolean) | undefined) => {
    setValidateInternal((prev) => (prev === next ? prev : next))
  }, [])

  const setBuildWorkflowFn = useCallback((next: (() => Workflow) | undefined) => {
    setBuildWorkflowInternal((prev) => (prev === next ? prev : next))
  }, [])

  const setBuildSubmitExtraDataFn = useCallback(
    (next: (() => JsonDict | undefined) | undefined) => {
      setBuildSubmitExtraDataInternal((prev) => (prev === next ? prev : next))
    },
    []
  )

  const setSubmitClientIdFn = useCallback((next: string | undefined) => {
    const normalizedNext = String(next || '').trim() || undefined
    setSubmitClientIdInternal((prev) => (prev === normalizedNext ? prev : normalizedNext))
  }, [])

  const setSubmitSessionKeyFn = useCallback((next: string | undefined) => {
    const normalizedNext = String(next || '').trim() || undefined
    setSubmitSessionKeyInternal((prev) => (prev === normalizedNext ? prev : normalizedNext))
  }, [])

  // 监听填充参数事件
  useEffect(() => {
    const handleFillParams = (event: Event) => {
      const detail = (event as CustomEvent<QAppFillParamsDetail>).detail
      if (!detail?.workflow) {
        return
      }

      const hasExplicitQAppKey = Object.prototype.hasOwnProperty.call(detail, 'qAppKey')
      const targetQAppKey = normalizeQAppKey(detail.qAppKey)
      const currentQAppKey = normalizeQAppKey(qAppKey)
      if (hasExplicitQAppKey && (!targetQAppKey || targetQAppKey !== currentQAppKey)) {
        return
      }

      pendingWorkflowRef.current = detail.workflow
      schedulePendingWorkflowApply(qAppCfg)
    }

    window.addEventListener('qapp:fillParams', handleFillParams as EventListener)
    return () => {
      window.removeEventListener('qapp:fillParams', handleFillParams as EventListener)
    }
  }, [qAppCfg, qAppKey, schedulePendingWorkflowApply])

  const exposedFormState = useMemo(
    () => (qAppKeyChangedDuringRender ? new Map<string, unknown>() : formState),
    [qAppKeyChangedDuringRender, formState]
  )
  const exposedQAppCfg = qAppKeyChangedDuringRender ? null : qAppCfg
  const exposedWorkflow = qAppKeyChangedDuringRender ? null : workflow
  const exposedValidate = qAppKeyChangedDuringRender ? undefined : validate
  const exposedBuildWorkflow = qAppKeyChangedDuringRender ? undefined : buildWorkflow
  const exposedBuildSubmitExtraData = qAppKeyChangedDuringRender ? undefined : buildSubmitExtraData
  const exposedSubmitClientId = qAppKeyChangedDuringRender ? undefined : submitClientId
  const exposedSubmitSessionKey = qAppKeyChangedDuringRender ? undefined : submitSessionKey
  const exposedIsLoading = qAppKeyChangedDuringRender ? true : isLoading

  useEffect(() => {
    const handleApplyTaskPack = (event: Event) => {
      const detail = (event as CustomEvent<QAppApplyTaskPackDetail>).detail
      if (!detail?.qAppKey || detail.qAppKey !== qAppKey) {
        return
      }

      pendingTaskPackRef.current = detail

      if (qAppCfg) {
        void applyTaskPackToInputs(detail, qAppCfg)
      }
    }

    window.addEventListener(QAPP_APPLY_TASK_PACK_EVENT, handleApplyTaskPack as EventListener)
    return () => {
      window.removeEventListener(QAPP_APPLY_TASK_PACK_EVENT, handleApplyTaskPack as EventListener)
    }
  }, [applyTaskPackToInputs, qAppCfg, qAppKey])

  useEffect(() => {
    if (!qAppKey || !qAppCfg) {
      return
    }

    const pending = pendingTaskPackRef.current ?? readPendingQAppTaskPack(qAppKey)
    if (!pending || pending.qAppKey !== qAppKey) {
      return
    }

    pendingTaskPackRef.current = pending
    void applyTaskPackToInputs(pending, qAppCfg)
  }, [applyTaskPackToInputs, qAppCfg, qAppKey])

  return (
    <QAppContext.Provider
      value={{
        qAppCfg: exposedQAppCfg,
        workflow: exposedWorkflow,
        setQAppCfg,
        setWorkflow,
        submitClientId: exposedSubmitClientId,
        submitSessionKey: exposedSubmitSessionKey,
        validate: exposedValidate,
        buildWorkflow: exposedBuildWorkflow,
        buildSubmitExtraData: exposedBuildSubmitExtraData,
        setSubmitClientId: setSubmitClientIdFn,
        setSubmitSessionKey: setSubmitSessionKeyFn,
        setValidate: setValidateFn,
        setBuildWorkflow: setBuildWorkflowFn,
        setBuildSubmitExtraData: setBuildSubmitExtraDataFn,
        formState: exposedFormState,
        setFormStateValue,
        currentQAppKey: qAppKey,
        isLoading: exposedIsLoading
      }}
    >
      {children}
    </QAppContext.Provider>
  )
}

export const useQAppContext = (): QAppContextType => useContext(QAppContext)

export const useQAppInputState = <T,>(
  formKey: string,
  defaultValue: T
): [T, (value: T) => void] => {
  const { formState, setFormStateValue } = useQAppContext()

  const storedValue = useMemo(() => {
    return formState.get(formKey) as T | undefined
  }, [formState, formKey])

  // 初始化时优先使用 storedValue，如果不存在则使用 defaultValue
  const [value, setValue] = useState<T>(() =>
    storedValue !== undefined ? storedValue : defaultValue
  )

  // 使用 ref 来读取当前 value，避免将 value 放入依赖数组导致循环
  const valueRef = useRef<T>(value)
  valueRef.current = value

  // 使用 ref 来跟踪上一次的 storedValue，避免不必要的更新
  const prevStoredValueRef = useRef<T | undefined>(storedValue)
  const prevDefaultValueRef = useRef<T>(defaultValue)
  const prevFormKeyRef = useRef(formKey)

  // 仅在 storedValue 变化时同步到本地 value（外部 → 本地）
  useEffect(() => {
    // 如果 storedValue 与上一次不同，需要更新
    if (!qAppInputValueEquals(storedValue, prevStoredValueRef.current)) {
      prevStoredValueRef.current = storedValue
      if (storedValue !== undefined) {
        // storedValue 有值，更新本地 value
        if (!qAppInputValueEquals(storedValue, valueRef.current)) {
          setValue(storedValue)
        }
      } else {
        // storedValue 变为 undefined，重置为 defaultValue
        if (!qAppInputValueEquals(valueRef.current, defaultValue)) {
          setValue(defaultValue)
          setFormStateValue(formKey, defaultValue)
        }
      }
    }
  }, [storedValue, defaultValue, formKey, setFormStateValue])

  useEffect(() => {
    const defaultValueChanged = !qAppInputValueEquals(defaultValue, prevDefaultValueRef.current)
    const formKeyChanged = formKey !== prevFormKeyRef.current

    if (!defaultValueChanged && !formKeyChanged) {
      return
    }

    prevDefaultValueRef.current = defaultValue
    prevFormKeyRef.current = formKey

    if (storedValue !== undefined) {
      if (!qAppInputValueEquals(storedValue, valueRef.current) || formKeyChanged) {
        setValue(storedValue)
      }
      return
    }

    if (!qAppInputValueEquals(valueRef.current, defaultValue) || formKeyChanged) {
      setValue(defaultValue)
    }
    setFormStateValue(formKey, defaultValue)
  }, [storedValue, defaultValue, formKey, setFormStateValue])

  const updateValue = useCallback(
    (next: T) => {
      setValue((prev) => (qAppInputValueEquals(prev, next) ? prev : next))
      setFormStateValue(formKey, next)
    },
    [formKey, setFormStateValue]
  )

  return [value, updateValue]
}

// ─── 获取和恢复全局缓存（用于保存/打开工程画布） ───
export const getGlobalQAppCache = () => {
  const cacheObj: Record<string, unknown> = {}
  qAppCache.forEach((value, key) => {
    cacheObj[key] = {
      cfg: value.cfg,
      workflow: value.workflow,
      formState: Object.fromEntries(value.formState.entries())
    }
  })
  return cacheObj
}

export const restoreGlobalQAppCache = (cacheObj: Record<string, unknown>) => {
  if (!cacheObj) return
  Object.keys(cacheObj).forEach((key) => {
    const val = cacheObj[key] as any
    const formState = new Map<string, unknown>(Object.entries(val.formState || {}))
    qAppCache.set(key, {
      cfg: val.cfg,
      workflow: val.workflow,
      formState
    })
    writePersistedQAppFormState(key, formState)
  })
}

export const clearCachedQAppState = (qAppKey?: string) => {
  if (qAppKey === undefined) {
    qAppCache.clear()
    pendingQAppFillParams.clear()
    clearPersistedQAppFormState()
    return
  }

  qAppCache.delete(qAppKey)
  pendingQAppFillParams.delete(normalizeQAppKey(qAppKey))
  clearPersistedQAppFormState(qAppKey)
  // Notify any mounted QAppContextProvider that watches this key to force re-fetch
  window.dispatchEvent(new CustomEvent('qapp:cache-invalidated', { detail: { key: qAppKey } }))
}

export const renameCachedQAppState = (fromKey: string, toKey: string) => {
  if (!fromKey || !toKey || fromKey === toKey) {
    return
  }

  const cached = qAppCache.get(fromKey)
  const persistedFormState = readPersistedQAppFormState(fromKey)
  if (cached) {
    qAppCache.set(toKey, cloneQAppCacheEntry(cached))
    writePersistedQAppFormState(toKey, cached.formState)
  } else if (persistedFormState.size > 0) {
    qAppCache.delete(toKey)
    writePersistedQAppFormState(toKey, persistedFormState)
  } else {
    qAppCache.delete(toKey)
    clearPersistedQAppFormState(toKey)
  }

  qAppCache.delete(fromKey)
  clearPersistedQAppFormState(fromKey)
}
