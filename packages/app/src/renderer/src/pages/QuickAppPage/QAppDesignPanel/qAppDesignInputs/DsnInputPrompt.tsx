import { QAppDesignComponent, QAppDesignProps } from './types'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import DsnComponentLayout from './components/DsnComponentLayout'
import { useInputLabel } from './components/InputLabel'
import InputNodeSelect from './components/InputNodeSelect'
import { conditionFieldTypeIs } from './conditions'
import { getQAppComponentName } from './componentNames'
import InputTextArea from '@renderer/components/inputs/InputTextArea'
import { QAppCfgInputPrompt } from '@shared/qApp/cfgTypes'

const allowFieldCondition = conditionFieldTypeIs('STRING')

const DsnInputPrompt: QAppDesignComponent<'InputPrompt'> = ({
  workflow,
  objectInfos,
  config,
  buildEnv,
  id,
  value,
  setValue,
  onDelete
}: QAppDesignProps<'InputPrompt'>) => {
  const { t } = useTranslation()
  const { label, InputLabel } = useInputLabel(value?.label, id, 'InputPrompt', onDelete)
  const [slot, setSlot] = useState<string | null>(value?.slot || null)
  const [presetPrompt, setPresetPrompt] = useState<string>(value?.suffixPrompt || '')

  useEffect(() => {
    if (!slot) {
      return
    }
    const value: QAppCfgInputPrompt = {
      label,
      slot,
      component: 'InputPrompt',
      suffixPrompt: presetPrompt
    }
    setValue(value satisfies QAppCfgInputPrompt)
  }, [label, slot, presetPrompt, setValue])

  return (
    <DsnComponentLayout>
      <InputLabel />
      <InputNodeSelect
        label={t('qapp.design.editor.component_field', {
          component: getQAppComponentName(t, 'InputPrompt')
        })}
        value={slot}
        onChange={setSlot}
        workflow={workflow}
        objectInfos={objectInfos}
        mode="field"
        allowFieldCondition={allowFieldCondition}
      />
      <InputTextArea
        value={presetPrompt}
        onChange={setPresetPrompt}
        label={t('qapp.design.editor.preset_prompt')}
        placeholder={t('qapp.design.editor.preset_prompt_placeholder')}
      />
    </DsnComponentLayout>
  )
}

DsnInputPrompt.displayName = 'QAppDsnPrompt'

export default DsnInputPrompt
