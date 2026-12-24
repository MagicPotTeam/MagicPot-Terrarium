import React, { useCallback, useEffect, useImperativeHandle, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { getJsonPath, setJsonPath } from '@shared/utils/jsonPath'
import { ExeInputBuilder, ExeInputProps } from './types'
import { valueIsJsonDict } from '@shared/utils/utilTypes'
import { Config, LLMAPIProfile } from '@shared/config/config'
import {
  getApiProfileLabels,
  isVisionCapableApiProfile,
  MOVED_QAPP_PROFILE_ID_SUFFIX
} from '@shared/config/apiProfileSelectors'
import { retiredProfileKind } from '@shared/llm'
import InputSelect from '@renderer/components/inputs/InputSelect'
import { useQAppInputState } from '../../components/QAppContext'
import { getQAppApiProfiles } from './qAppApiProfiles'
import {
  isQAppLlmProfileUsableInWorkflow,
  resolveQAppLlmProfileSlotValues
} from './qAppLlmProfileSlots'

const llmProfiles = (config: Config, needVisionModel?: boolean) => {
  const profiles = getQAppApiProfiles(config)
  if (profiles.length === 0) {
    return []
  }
  return profiles
    .filter((profile) => !!profile.model_name && !retiredProfileKind(profile))
    .filter((profile) => {
      if (needVisionModel) {
        return isVisionCapableApiProfile(profile)
      }
      return true
    })
}

// Model names are not unique: the same model can be set up with two addresses or keys.
const profileKey = (profile: LLMAPIProfile): string => profile.id || profile.model_name

const findProfileByValue = (
  profiles: LLMAPIProfile[],
  value: string
): LLMAPIProfile | undefined => {
  const selected = profiles.find((profile) => profileKey(profile) === value)
  if (selected) return selected
  // Up to 1.0.118 the choice was saved as a model name of the Quick App profiles, and a loaded
  // workflow holds a model name too. Prefer the profile that came from the Quick App list.
  const sameName = profiles.filter((profile) => profile.model_name === value)
  return (
    sameName.find((profile) => profile.id?.endsWith(MOVED_QAPP_PROFILE_ID_SUFFIX)) ?? sameName[0]
  )
}

const llmConfigValid = (config: Config, apiProfile: LLMAPIProfile, needVisionModel?: boolean) => {
  if (!apiProfile) {
    return false
  }
  if (needVisionModel && !isVisionCapableApiProfile(apiProfile)) {
    return false
  }
  if (!isQAppLlmProfileUsableInWorkflow(config, apiProfile)) {
    return false
  }
  return !!apiProfile.model_name
}

const buildExeInputLLMAPI: ExeInputBuilder<'InputLLMAPI'> = (cfg, workflow) => {
  const { label, seperateSlots, needVisionModel } = cfg
  const [modelNameSlot, baseUrlSlot, apiKeySlot, isOllamaSlot] = (() => {
    if (seperateSlots) {
      return [cfg.modelNameSlot, cfg.baseUrlSlot, cfg.apiKeySlot, cfg.isOllamaSlot]
    }
    const { nodeSlot } = cfg
    if (!nodeSlot) {
      throw new Error(`nodeSlot is required`)
    }

    const llmLoaderNode = getJsonPath(nodeSlot, workflow)
    if (
      !valueIsJsonDict(llmLoaderNode) ||
      !('inputs' in llmLoaderNode) ||
      !valueIsJsonDict(llmLoaderNode.inputs)
    ) {
      throw new Error(`nodeSlot ${nodeSlot} is not a valid node`)
    }
    return [
      nodeSlot + '.inputs.model_name',
      nodeSlot + '.inputs.base_url',
      nodeSlot + '.inputs.api_key',
      nodeSlot + '.inputs.is_ollama'
    ]
  })()

  const id = `QAppInputLLMAPI-${label}`
  const QAppInputLLMAPI: React.FC<ExeInputProps> = ({ objectInfos, config, ref }) => {
    const { t } = useTranslation()
    const validProfiles = useMemo(() => llmProfiles(config, needVisionModel), [config])
    const defaultProfile = validProfiles[0] || null
    const defaultValue = defaultProfile ? profileKey(defaultProfile) : ''
    const [value, setValue] = useQAppInputState<string>(modelNameSlot, defaultValue)

    const findProfile = useCallback(
      (value: string) => findProfileByValue(validProfiles, value),
      [validProfiles]
    )

    useEffect(() => {
      if (!value) {
        if (defaultValue) {
          setValue(defaultValue)
        }
        return
      }
      const matched = findProfile(value)
      const nextValue = matched ? profileKey(matched) : defaultValue
      if (nextValue && nextValue !== value) {
        setValue(nextValue)
      }
    }, [value, defaultValue, findProfile, setValue])

    useImperativeHandle(
      ref,
      () => ({
        id,
        modifyWorkflow: (workflow) => {
          const profile = findProfile(value)
          if (!profile) {
            return
          }
          const slotValues = resolveQAppLlmProfileSlotValues(config, profile)
          setJsonPath(modelNameSlot, workflow, slotValues.modelName)
          setJsonPath(baseUrlSlot, workflow, slotValues.baseUrl)
          setJsonPath(apiKeySlot, workflow, slotValues.apiKey)
          setJsonPath(isOllamaSlot, workflow, slotValues.isOllama)
        },
        validate: (workflow) => {
          const profile = findProfile(value)
          if (!profile) {
            return t('qapp.execute.api_not_selected')
          }
          if (!llmConfigValid(config, profile, needVisionModel)) {
            return t('qapp.execute.api_not_configured')
          }
          return ''
        }
      }),
      [config, value, findProfile, t]
    )

    const selectedProfile = findProfile(value)
    const profileLabels = getApiProfileLabels(validProfiles)

    return (
      <InputSelect
        label={label}
        value={selectedProfile ? profileKey(selectedProfile) : ''}
        onChange={(v) => setValue(v)}
        items={validProfiles.map((profile, index) => ({
          label: profileLabels[index],
          value: profileKey(profile)
        }))}
        tooltip={needVisionModel ? t('qapp.execute.vision_model_required') : undefined}
      />
    )
  }

  QAppInputLLMAPI.displayName = id
  return QAppInputLLMAPI
}

export default buildExeInputLLMAPI
