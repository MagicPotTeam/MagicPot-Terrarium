import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { QAppDesignComponent, QAppDesignProps } from './types'
import DsnComponentLayout from './components/DsnComponentLayout'
import { useInputLabel } from './components/InputLabel'
import InputNodeSelect from './components/InputNodeSelect'
import { Alert, Typography } from '@mui/material'
import { conditionNodeLoRALoader } from './conditions'
import { getJsonPath, JsonPath, parseJsonPath } from '@shared/utils/jsonPath'
import {
  ObjectInfo,
  ObjectInfoMap,
  Workflow,
  WorkflowInputRef,
  WorkflowNode
} from '@shared/comfy/types'
import { nodeIdAndClsByJsonPath, parseAllNodeIdAndField } from '@shared/comfy/funcs'
import { QAppCfgInputLoRAChain } from '@shared/qApp/cfgTypes'

type LoRAChain = {
  outputModelSlots: JsonPath[]
  outputClipSlots: JsonPath[]
  inputModel: [string, number]
  inputClip: [string, number]
}

/**
 * 根据输入的 slot ，计算出整条 LoRA 链的信息，用于自动生成 LoRA 链的配置
 * @param slot the json path of the LoRA chain node
 * @param workflow the workflow
 * @param objInfos the object infos
 * @returns the output model slots, the output clip slots, the input model, the input clip
 */
const calculateLoRAChain = (
  slot: JsonPath,
  workflow: Workflow,
  objInfos: ObjectInfoMap
): LoRAChain => {
  const dummy: LoRAChain = {
    outputModelSlots: [],
    outputClipSlots: [],
    inputModel: ['', 0],
    inputClip: ['', 0]
  }
  const [nodeId] = nodeIdAndClsByJsonPath(slot, workflow)
  const node = workflow[nodeId]
  if (!node) {
    return dummy
  }

  type NodeIdAndNode = { nodeId: string; node: WorkflowNode }

  // return [model, clip]
  const getInputRef = ({
    nodeId,
    node
  }: NodeIdAndNode): [WorkflowInputRef, WorkflowInputRef] | null => {
    const inputModelRef = node.inputs.model
    if (!inputModelRef || !Array.isArray(inputModelRef)) {
      return null
    }
    const inputClipRef = node.inputs.clip
    if (!inputClipRef || !Array.isArray(inputClipRef)) {
      return null
    }
    return [inputModelRef, inputClipRef]
  }

  const prevNode = ({ nodeId, node }: NodeIdAndNode): NodeIdAndNode | null => {
    if (!node) {
      return null
    }
    const inputRefs = getInputRef({ nodeId, node })
    if (!inputRefs) {
      return null
    }
    const [inputModelRef, inputClipRef] = inputRefs
    if (inputModelRef[0] !== inputClipRef[0]) {
      // LoRA 链只允许处理单个节点提供 Model 和 Clip 的情况
      return null
    }
    const inputNodeId = inputModelRef[0]
    const inputNode = workflow[inputNodeId]
    if (!inputNode) {
      return null
    }
    const inputNodeObjInfo = objInfos[inputNode.class_type]
    if (!inputNodeObjInfo) {
      return null
    }
    const inputNodeIsLoRALoader = conditionNodeLoRALoader(inputNodeObjInfo)
    if (!inputNodeIsLoRALoader) {
      return null
    }
    return { nodeId: inputNodeId, node: inputNode }
  }

  type BackRef = {
    providerNodeId: string
    providerOutputIndex: number
    consumerNodeId: string
    consumerFieldName: string
  }

  const backRefs: BackRef[] = parseAllNodeIdAndField(workflow)
    .map(({ nodeId, field }): BackRef | null => {
      const node = workflow[nodeId]
      if (!node) {
        return null
      }
      const fieldValue = node.inputs?.[field]
      if (!fieldValue || !Array.isArray(fieldValue)) {
        return null
      }
      if (fieldValue.length !== 2) {
        return null
      }
      return {
        providerNodeId: fieldValue[0],
        providerOutputIndex: fieldValue[1],
        consumerNodeId: nodeId,
        consumerFieldName: field
      }
    })
    .filter((input) => input !== null)

  // return [model, clip]
  const getOutputBackRefs = ({ nodeId, node }: NodeIdAndNode): [BackRef[], BackRef[]] => {
    const outputModelRefs = backRefs.filter(
      (backRef) => backRef.providerNodeId === nodeId && backRef.providerOutputIndex === 0
    )
    const outputClipRefs = backRefs.filter(
      (backRef) => backRef.providerNodeId === nodeId && backRef.providerOutputIndex === 1
    )
    return [outputModelRefs, outputClipRefs]
  }

  const nextNode = ({ nodeId, node }: NodeIdAndNode): NodeIdAndNode | null => {
    const [outputModelRefs, outputClipRefs] = getOutputBackRefs({ nodeId, node })
    if (outputModelRefs.length !== 1 || outputClipRefs.length !== 1) {
      // LoRA 链只允许处理单个节点接受 Model 和 Clip 的情况
      return null
    }
    const outputModelRef = outputModelRefs[0]
    const outputClipRef = outputClipRefs[0]

    if (outputModelRef.consumerNodeId !== outputClipRef.consumerNodeId) {
      // LoRA 链只允许处理单个节点接受 Model 和 Clip 的情况
      return null
    }
    const consumerNodeId = outputModelRef.consumerNodeId
    const consumerNode = workflow[consumerNodeId]
    if (!consumerNode) {
      return null
    }
    const consumerNodeObjInfo = objInfos[consumerNode.class_type]
    if (!consumerNodeObjInfo) {
      return null
    }
    const consumerNodeIsLoRALoader = conditionNodeLoRALoader(consumerNodeObjInfo)
    if (!consumerNodeIsLoRALoader) {
      return null
    }
    return {
      nodeId: consumerNodeId,
      node: consumerNode
    }
  }

  // 找到 LoRA 链的头部, head 依然是一个 LoRALoader
  let head: NodeIdAndNode | null = { nodeId, node }
  while (head) {
    const current = prevNode(head)
    if (!current) {
      break
    }
    head = current
  }

  if (!head) {
    return dummy
  }

  const inputRefs = getInputRef(head)
  if (!inputRefs) {
    return dummy
  }
  const [inputModelRef, inputClipRef] = inputRefs

  // 找到 LoRA 链的尾部, tail 依然是一个 LoRALoader
  let tail: NodeIdAndNode | null = { nodeId, node }
  while (tail) {
    const current = nextNode(tail)
    if (!current) {
      break
    }
    tail = current
  }

  if (!tail) {
    return dummy
  }

  const [outputModelRefs, outputClipRefs] = getOutputBackRefs(tail)
  const outputModelSlots = outputModelRefs.map(
    (backRef) => `$.${backRef.consumerNodeId}.inputs.${backRef.consumerFieldName}`
  )
  const outputClipSlots = outputClipRefs.map(
    (backRef) => `$.${backRef.consumerNodeId}.inputs.${backRef.consumerFieldName}`
  )

  return {
    outputModelSlots,
    outputClipSlots,
    inputModel: inputModelRef,
    inputClip: inputClipRef
  }
}

type Translate = TFunction<'translation'>

const describeNode = (nodeId: string, node: WorkflowNode): string =>
  node._meta?.title ? `${node._meta?.title} (#${nodeId})` : `${node.class_type} (#${nodeId})`

/** Display text of a calculated chain slot: a field that receives the model or the CLIP. */
const describeLoRASlot = (t: Translate, workflow: Workflow, slot: JsonPath): string => {
  const pathFields = parseJsonPath(slot)
  const nodeId = pathFields[0]
  if (!nodeId || pathFields.length < 3) {
    return t('qapp.design.editor.lora_invalid_path', { slot })
  }

  const node = workflow[nodeId]
  if (!node) {
    return t('qapp.design.editor.lora_node_missing', { slot, nodeId })
  }

  const field = pathFields[pathFields.length - 1]
  return t('qapp.design.editor.lora_slot_field', { node: describeNode(nodeId, node), field })
}

/** Display text of a calculated chain input: the node output that provides the model or the CLIP. */
const describeLoRARef = (t: Translate, workflow: Workflow, ref: WorkflowInputRef): string => {
  const [nodeId, outIndex] = ref
  const node = workflow[nodeId]
  if (!node) {
    return ''
  }
  return t('qapp.design.editor.lora_node_output', {
    node: describeNode(nodeId, node),
    index: outIndex
  })
}

const DsnInputLoRAChain: QAppDesignComponent<'InputLoRAChain'> = ({
  workflow,
  objectInfos,
  config,
  buildEnv,
  id,
  value,
  setValue,
  onDelete
}: QAppDesignProps<'InputLoRAChain'>) => {
  const { t } = useTranslation()
  const { label, InputLabel } = useInputLabel(value?.label, id, 'InputLoRAChain', onDelete)
  // 这个是 Workflow 中的一个 LoRA 节点, 从这个节点推算出 LoRA 链
  const [nodeSlot, setNodeSlot] = useState<string | null>(() => {
    // 取默认值：从 outputModelSlot 拿到 LoRA 链最后的节点
    const outputModelSlot = value?.outputModelSlots?.length && value?.outputModelSlots[0]
    if (!outputModelSlot) {
      return null
    }
    let modelSlotValue: unknown
    try {
      modelSlotValue = getJsonPath(outputModelSlot, workflow)
    } catch (error) {
      console.warn(`InputLoRAChain ignored invalid outputModelSlot: ${outputModelSlot}`, error)
      return null
    }
    if (
      !modelSlotValue ||
      !Array.isArray(modelSlotValue) ||
      modelSlotValue.length !== 2 ||
      typeof modelSlotValue[0] !== 'string'
    ) {
      return null
    }
    const modelSlotValueNodeId = modelSlotValue[0]
    if (!modelSlotValueNodeId) {
      return null
    }
    return `$.${modelSlotValueNodeId}`
  })
  const [outputModelSlots, setOutputModelSlots] = useState<string[]>(value?.outputModelSlots || [])
  const [outputClipSlots, setOutputClipSlots] = useState<string[]>(value?.outputClipSlots || [])
  const [inputModel, setInputModel] = useState<[string, number]>(value?.inputModel || ['', 0])
  const [inputClip, setInputClip] = useState<[string, number]>(value?.inputClip || ['', 0])

  useEffect(() => {
    if (!inputModel[0] || !inputClip[0]) {
      return
    }
    setValue({
      label,
      component: 'InputLoRAChain',
      outputModelSlots,
      outputClipSlots,
      inputModel,
      inputClip
    } satisfies QAppCfgInputLoRAChain)
  }, [label, outputModelSlots, outputClipSlots, inputModel, inputClip, setValue])

  useEffect(() => {
    if (!nodeSlot) {
      setOutputModelSlots([])
      setOutputClipSlots([])
      setInputModel(['', 0])
      setInputClip(['', 0])
      return
    }

    try {
      const loRAChain = calculateLoRAChain(nodeSlot, workflow, objectInfos)
      setOutputModelSlots(loRAChain.outputModelSlots)
      setOutputClipSlots(loRAChain.outputClipSlots)
      setInputModel(loRAChain.inputModel)
      setInputClip(loRAChain.inputClip)
    } catch (error) {
      console.warn(
        `InputLoRAChain failed to calculate LoRA chain from nodeSlot: ${nodeSlot}`,
        error
      )
      setOutputModelSlots([])
      setOutputClipSlots([])
      setInputModel(['', 0])
      setInputClip(['', 0])
    }
  }, [nodeSlot, workflow, objectInfos])

  const [outputModelSlotsDisplay, setOutputModelSlotsDisplay] = useState<string[]>([])
  const [outputClipSlotsDisplay, setOutputClipSlotsDisplay] = useState<string[]>([])
  const [inputModelDisplay, setInputModelDisplay] = useState<string>('')
  const [inputClipDisplay, setInputClipDisplay] = useState<string>('')

  const slotToDisplay = useCallback(
    (slot: JsonPath) => describeLoRASlot(t, workflow, slot),
    [t, workflow]
  )
  const refToDisplay = useCallback(
    (ref: WorkflowInputRef) => describeLoRARef(t, workflow, ref),
    [t, workflow]
  )

  useEffect(() => {
    setOutputModelSlotsDisplay(outputModelSlots.map(slotToDisplay))
  }, [outputModelSlots, slotToDisplay])
  useEffect(() => {
    setOutputClipSlotsDisplay(outputClipSlots.map(slotToDisplay))
  }, [outputClipSlots, slotToDisplay])
  useEffect(() => {
    setInputModelDisplay(refToDisplay(inputModel))
  }, [inputModel, refToDisplay])
  useEffect(() => {
    setInputClipDisplay(refToDisplay(inputClip))
  }, [inputClip, refToDisplay])

  return (
    <DsnComponentLayout>
      <InputLabel />
      <InputNodeSelect
        label={t('qapp.design.editor.lora_select_node')}
        value={nodeSlot}
        onChange={setNodeSlot}
        workflow={workflow}
        objectInfos={objectInfos}
        mode="node"
        allowNodeCondition={conditionNodeLoRALoader}
      />
      <Alert severity="info" variant="outlined">
        {t('qapp.design.editor.lora_info')}
      </Alert>
      {!nodeSlot && (
        <Typography variant="body1">{t('qapp.design.editor.lora_select_first')}</Typography>
      )}
      {nodeSlot && (
        <>
          <Typography variant="h6">{t('qapp.design.editor.lora_model_fields')}</Typography>
          {outputModelSlotsDisplay.map((slot) => (
            <Typography variant="body1" key={slot}>
              {slot}
            </Typography>
          ))}
          <Typography variant="h6">{t('qapp.design.editor.lora_clip_fields')}</Typography>
          {outputClipSlotsDisplay.map((slot) => (
            <Typography variant="body1" key={slot}>
              {slot}
            </Typography>
          ))}
          <Typography variant="h6">{t('qapp.design.editor.lora_model_provider')}</Typography>
          <Typography variant="body1">{inputModelDisplay}</Typography>
          <Typography variant="h6">{t('qapp.design.editor.lora_clip_provider')}</Typography>
          <Typography variant="body1">{inputClipDisplay}</Typography>
        </>
      )}
    </DsnComponentLayout>
  )
}

DsnInputLoRAChain.displayName = 'QAppDsnLoRAChain'

export default DsnInputLoRAChain
