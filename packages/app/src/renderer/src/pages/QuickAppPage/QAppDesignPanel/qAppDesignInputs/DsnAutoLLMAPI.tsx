import { conditionFieldTypeIs, conditionNodeLLMAPI } from './conditions'
import { QAppDesignComponent, QAppDesignProps } from './types'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useInputLabel from './components/InputLabel'
import DsnComponentLayout from './components/DsnComponentLayout'
import { QAppCfgAutoLLMAPI } from '@shared/qApp/cfgTypes'
import InputSwitch from '@renderer/components/inputs/InputSwitch'
import InputNodeSelect from './components/InputNodeSelect'
import { Alert, Box } from '@mui/material'

const conditionFieldIsString = conditionFieldTypeIs('STRING')
const conditionFieldIsBoolean = conditionFieldTypeIs('BOOLEAN')

const DsnAutoLLMAPI: QAppDesignComponent<'AutoLLMAPI'> = ({
  workflow,
  objectInfos,
  id,
  value,
  setValue,
  onDelete
}: QAppDesignProps<'AutoLLMAPI'>) => {
  const { t } = useTranslation()
  const { label, InputLabel } = useInputLabel(value?.label, id, 'AutoLLMAPI', onDelete)
  const [seperateSlots, setSeperateSlots] = useState<boolean>(value?.seperateSlots || false)
  const [modelNameSlot, setModelNameSlot] = useState<string | null>(
    value?.seperateSlots ? value?.modelNameSlot || null : null
  )
  const [baseUrlSlot, setBaseUrlSlot] = useState<string | null>(
    value?.seperateSlots ? value?.baseUrlSlot || null : null
  )
  const [apiKeySlot, setApiKeySlot] = useState<string | null>(
    value?.seperateSlots ? value?.apiKeySlot || null : null
  )
  const [isOllamaSlot, setIsOllamaSlot] = useState<string | null>(
    value?.seperateSlots ? value?.isOllamaSlot || null : null
  )

  const [nodeSlot, setNodeSlot] = useState<string | null>(
    value?.seperateSlots ? null : value?.nodeSlot || null
  )

  const [needVisionModel, setNeedVisionModel] = useState<boolean>(value?.needVisionModel || false)

  useEffect(() => {
    if (seperateSlots) {
      if (!modelNameSlot || !baseUrlSlot || !apiKeySlot || !isOllamaSlot) {
        return
      }
      const cfg: QAppCfgAutoLLMAPI = {
        label,
        component: 'AutoLLMAPI',
        seperateSlots,
        modelNameSlot,
        baseUrlSlot,
        apiKeySlot,
        isOllamaSlot
      }
      if (needVisionModel) {
        cfg.needVisionModel = true
      }
      setValue(cfg)
    } else {
      if (!nodeSlot) {
        return
      }
      const cfg: QAppCfgAutoLLMAPI = {
        label,
        component: 'AutoLLMAPI',
        nodeSlot
      }
      if (needVisionModel) {
        cfg.needVisionModel = true
      }
      setValue(cfg)
    }
  }, [
    label,
    seperateSlots,
    modelNameSlot,
    baseUrlSlot,
    apiKeySlot,
    isOllamaSlot,
    nodeSlot,
    needVisionModel,
    setValue
  ])

  return (
    <DsnComponentLayout>
      <InputLabel />
      <Alert severity="info">{t('qapp.design.editor.llm_profile_info')}</Alert>
      <InputSwitch
        value={seperateSlots}
        label={t('qapp.design.editor.llm_separate_slots')}
        onChange={setSeperateSlots}
      />
      {seperateSlots && (
        <>
          <InputNodeSelect
            label={t('qapp.design.editor.llm_model_name_field')}
            value={modelNameSlot}
            onChange={setModelNameSlot}
            workflow={workflow}
            objectInfos={objectInfos}
            mode="field"
            allowFieldCondition={conditionFieldIsString}
          />
          <InputNodeSelect
            label={t('qapp.design.editor.llm_base_url_field')}
            value={baseUrlSlot}
            onChange={setBaseUrlSlot}
            workflow={workflow}
            objectInfos={objectInfos}
            mode="field"
            allowFieldCondition={conditionFieldIsString}
          />
          <InputNodeSelect
            label={t('qapp.design.editor.llm_api_key_field')}
            value={apiKeySlot}
            onChange={setApiKeySlot}
            workflow={workflow}
            objectInfos={objectInfos}
            mode="field"
            allowFieldCondition={conditionFieldIsString}
          />
          <InputNodeSelect
            label={t('qapp.design.editor.llm_is_ollama_field')}
            value={isOllamaSlot}
            onChange={setIsOllamaSlot}
            workflow={workflow}
            objectInfos={objectInfos}
            mode="field"
            allowFieldCondition={conditionFieldIsBoolean}
          />
        </>
      )}
      {!seperateSlots && (
        <>
          <InputNodeSelect
            label={t('qapp.design.editor.llm_model_node')}
            value={nodeSlot}
            onChange={setNodeSlot}
            workflow={workflow}
            objectInfos={objectInfos}
            mode="node"
            allowNodeCondition={conditionNodeLLMAPI}
          />
        </>
      )}
      <Box>
        <InputSwitch
          value={needVisionModel}
          label={t('qapp.design.editor.llm_need_vision')}
          onChange={setNeedVisionModel}
          tooltip={t('qapp.design.editor.llm_need_vision_tooltip')}
        />
      </Box>
    </DsnComponentLayout>
  )
}

DsnAutoLLMAPI.displayName = 'QAppDsnAutoLLMAPI'

export default DsnAutoLLMAPI
