/* eslint-disable react-refresh/only-export-components */
import type { TFunction } from 'i18next'
import React from 'react'
import { Alert, Box, Button, IconButton, Stack, TextField, Typography } from '@mui/material'
import { Add as AddIcon, Delete } from '@mui/icons-material'
import DeleteSweepOutlinedIcon from '@mui/icons-material/DeleteSweepOutlined'
import { useTheme } from '@mui/material/styles'
import { useTranslation } from 'react-i18next'
import InputSwitch from '@renderer/components/inputs/InputSwitch'
import InputPath from '@renderer/components/inputs/InputPath'
import InputText from '@renderer/components/inputs/InputText'
import InputTextArea from '@renderer/components/inputs/InputTextArea'
import InputSelect from '@renderer/components/inputs/InputSelect'
import { api } from '@renderer/utils/windowUtils'
import { useMessage } from '@renderer/hooks/useMessage'
import SettingSection from './components/SettingSection'
import type { PanelProps } from './PanelProps'
import {
  getProfileBaseHostname,
  hostnameMatchesDomain,
  isHunyuan3DCompatibleProfile,
  isTripo3DCompatibleProfile
} from '@shared/config/apiProfileSelectors'
import { isImageOnlyChatProfile } from '@shared/llm/imageOnlyChatModel'
import {
  retiredProfileKind,
  isOllamaUrl,
  isLocalBaseUrl,
  resolveProfileCallType,
  resolveProfileDeployment,
  resolveProfileModelUse,
  resolveProfileProvider
} from '@shared/llm'
import type {
  Config,
  CustomSkill,
  LLMAPIProfile,
  LLMProfileCallType,
  LLMDeployment,
  LLMModelUse,
  LLMModelUseOption,
  LLMProvider
} from '@shared/config/config'
import {
  createEmptyDuplicateCheckVisualModel,
  type DuplicateCheckVisualModelConfig
} from '@shared/duplicateCheck/types'
import {
  applyRendererAgentApiProfileCallType,
  buildRendererAgentApiProfileCallTypeOptions,
  renderRendererAgentApiProfileCardExtra,
  resolveRendererAgentApiProfileUi
} from '@renderer/extensions/rendererHostExtensionHelpers'
import type { DeepPartial } from '@shared/utils/utilTypes'

export type SaveSettings = (value: DeepPartial<Config>) => void

type QuickAppTranslationKey =
  | 'hunyuan_api_key_optional'
  | 'volcengine_api_key'
  | 'hunyuan_api_key_placeholder'
  | 'model_use_video'
  | 'video_provider_volcengine_seedance'
  | 'clear_cos_dialog_title'
  | 'clear_cos_dialog_message'
  | 'clear_cos_cancel'
  | 'clear_cos_confirm'
  | 'clear_cos_progress'
  | 'clear_cos_empty'
  | 'clear_cos_partial'
  | 'clear_cos_success'
  | 'clear_cos_failed'
  | 'video_provider'
  | 'kling_video_info'
  | 'seedance_video_info'
  | 'hunyuan_profile_credentials_info'
  | 'tencent_secret_id'
  | 'tencent_secret_key'
  | 'tencent_secret_key_placeholder'
  | 'api_region'
  | 'api_region_hint'
  | 'cos_bucket'
  | 'cos_region'
  | 'cos_key_prefix'
  | 'clear_cos_hint'
  | 'clear_cos_loading'
  | 'clear_cos_button'
  | 'clear_cos_requirements'

const DEFAULT_PROVIDER_OPTION = 'default' as const
const DEFAULT_MODEL_USE_OPTION = 'default' as const
const OFFICIAL_OPENAI_BASE_URL = 'https://api.openai.com/v1'
const TRIPO_INTERNATIONAL_BASE_URL = 'https://api.tripo3d.ai/v2/openapi'
const TRIPO_MAINLAND_BASE_URL = 'https://api.tripo3d.com/v2/openapi'
const HUNYUAN_AI3D_BASE_URL = 'https://api.ai3d.cloud.tencent.com'
const KLING_BASE_URL = 'https://api-beijing.klingai.com'
const VOLCENGINE_BASE_URL = 'https://ark.cn-beijing.volces.com/api/v3'
const DEFAULT_HY3D_COS_PREFIX = 'magicpot/hunyuan3d'
const DEFAULT_HY3D_API_REGION = 'ap-guangzhou'
const LOCAL_DUPLICATE_CHECK_MODEL_ID_PREFIX = 'agent-local:'
type TripoApiEndpointPreset = 'international' | 'mainland'
type ProfileCallTypeSelectValue = LLMProfileCallType | 'tripo' | 'hunyuan3d' | (string & {})

export const createEmptyProfile = (): LLMAPIProfile => ({
  id: crypto.randomUUID(),
  model_name: '',
  base_url: '',
  api_key: '',
  provider: DEFAULT_PROVIDER_OPTION,
  model_use: DEFAULT_MODEL_USE_OPTION,
  is_ollama: false,
  is_vision_model: false,
  is_ocr_model: false
})

export const createEmptyCustomSkill = (): CustomSkill => ({
  id: crypto.randomUUID(),
  category: '',
  skillName: '',
  prompt: '',
  type: 'normal',
  apiKey: '',
  apiAddress: ''
})

const normalizeSkillText = (value: string | null | undefined): string => value?.trim() || ''

export const getCustomSkillValidationIssues = (skill: CustomSkill): string[] => {
  const issues: string[] = []

  if (!normalizeSkillText(skill.category)) {
    issues.push('Category is required.')
  }
  if (!normalizeSkillText(skill.skillName)) {
    issues.push('Skill Name is required.')
  }
  if (!normalizeSkillText(skill.prompt)) {
    issues.push('Prompt is required.')
  }
  if (skill.type === 'agent' && !normalizeSkillText(skill.apiAddress)) {
    issues.push('Agent skills require an API Address.')
  }

  return issues
}

const upsertProfile = (
  profiles: LLMAPIProfile[],
  profileId: string,
  nextProfile: LLMAPIProfile
): LLMAPIProfile[] => profiles.map((profile) => (profile.id === profileId ? nextProfile : profile))

const normalizeSkillCategory = (value: string | null | undefined): string => value?.trim() || ''

const listManagedCategories = (skills: CustomSkill[]): string[] =>
  [...new Set(skills.map((skill) => normalizeSkillCategory(skill.category)).filter(Boolean))].sort(
    (left, right) => left.localeCompare(right)
  )

const replaceSkillCategory = (
  skills: CustomSkill[],
  currentCategory: string,
  nextCategory: string
): CustomSkill[] =>
  skills.map((skill) =>
    normalizeSkillCategory(skill.category) === currentCategory
      ? { ...skill, category: nextCategory }
      : skill
  )

const getDefaultProviderForDeployment = (_deployment: LLMDeployment): LLMProvider => 'openai'

const getSuggestedBaseUrl = (provider: LLMProvider, deployment: LLMDeployment): string => {
  if (provider === 'ollama') {
    return 'http://localhost:11434'
  }

  if (deployment === 'local') {
    return 'http://127.0.0.1:8000/v1'
  }

  switch (provider) {
    case 'gemini':
      return 'https://generativelanguage.googleapis.com/v1beta'
    case 'claude':
      return 'https://api.anthropic.com/v1'
    case 'kling':
      return KLING_BASE_URL
    case 'volcengine':
      return VOLCENGINE_BASE_URL
    case 'openai':
    default:
      return OFFICIAL_OPENAI_BASE_URL
  }
}

const applyModelUseToProfile = (profile: LLMAPIProfile, modelUse: LLMModelUse): LLMAPIProfile => ({
  ...(modelUse === 'video' ? profile : stripVideoSecretProfile(profile)),
  model_use: modelUse,
  is_vision_model:
    modelUse === 'agent' ||
    modelUse === 'multimodal' ||
    modelUse === 'vision' ||
    modelUse === 'ocr',
  is_ocr_model: modelUse === 'ocr'
})

const normalizeLocalModelPath = (value: string | null | undefined): string => value?.trim() || ''

const hasOnnxLocalModelPath = (value: string | null | undefined): boolean =>
  /\.onnx$/i.test(normalizeLocalModelPath(value))

const stripLocalModelProfile = (profile: LLMAPIProfile): LLMAPIProfile => {
  const { local_model_path: _localModelPath, ...nextProfile } = profile
  return nextProfile
}

const stripExternalAuthProfile = (profile: LLMAPIProfile): LLMAPIProfile => {
  const {
    auth_mode: _authMode,
    auth_account_email: _authAccountEmail,
    auth_connected_at: _authConnectedAt,
    ...nextProfile
  } = profile

  return nextProfile
}

const stripVideoSecretProfile = (profile: LLMAPIProfile): LLMAPIProfile => {
  const { api_secret: _apiSecret, ...nextProfile } = profile
  return nextProfile
}

const isKlingVideoModelName = (modelName: string | null | undefined): boolean =>
  String(modelName || '')
    .trim()
    .toLowerCase()
    .startsWith('kling-')

const isVolcengineVideoModelName = (modelName: string | null | undefined): boolean => {
  const normalized = String(modelName || '')
    .trim()
    .toLowerCase()
  return normalized.startsWith('doubao-seedance-')
}

const getDefaultVideoModelName = (provider: 'kling' | 'volcengine'): string =>
  provider === 'kling' ? 'kling-v3' : 'doubao-seedance-1-0-pro-250528'

const getVideoProviderModelName = (
  profile: LLMAPIProfile,
  provider: 'kling' | 'volcengine'
): string => {
  const modelName = profile.model_name?.trim() || ''
  const isCompatibleModelName =
    provider === 'kling' ? isKlingVideoModelName(modelName) : isVolcengineVideoModelName(modelName)
  return isCompatibleModelName ? modelName : getDefaultVideoModelName(provider)
}

const applyVideoProviderToProfile = (
  profile: LLMAPIProfile,
  provider: 'kling' | 'volcengine'
): LLMAPIProfile => ({
  ...stripLocalModelProfile(stripExternalAuthProfile(profile)),
  call_type: undefined,
  provider,
  deployment: 'cloud',
  model_use: 'video',
  model_name: getVideoProviderModelName(profile, provider),
  base_url: provider === 'kling' ? KLING_BASE_URL : VOLCENGINE_BASE_URL,
  api_key: profile.api_key || '',
  api_secret: provider === 'kling' ? profile.api_secret || '' : undefined,
  backup_api_keys: undefined,
  is_ollama: false,
  is_vision_model: false,
  is_ocr_model: false
})

const stripHunyuan3DProfile = (profile: LLMAPIProfile): LLMAPIProfile => {
  const {
    tencent_secret_id: _tencentSecretId,
    tencent_secret_key: _tencentSecretKey,
    api_region: _apiRegion,
    cos_bucket: _cosBucket,
    cos_region: _cosRegion,
    cos_key_prefix: _cosKeyPrefix,
    ...nextProfile
  } = profile

  return nextProfile
}

const getTripoApiEndpointPreset = (baseUrl: string): TripoApiEndpointPreset => {
  const hostname = getProfileBaseHostname(baseUrl)
  return hostname && hostnameMatchesDomain(hostname, 'tripo3d.com') ? 'mainland' : 'international'
}

const getTripoApiBaseUrl = (preset: TripoApiEndpointPreset): string =>
  preset === 'mainland' ? TRIPO_MAINLAND_BASE_URL : TRIPO_INTERNATIONAL_BASE_URL

const applyTripoApiPresetToProfile = (
  profile: LLMAPIProfile,
  endpoint: TripoApiEndpointPreset = 'international'
): LLMAPIProfile => {
  const isExistingTripoProfile = isTripo3DCompatibleProfile(profile)
  return {
    ...stripVideoSecretProfile(
      stripHunyuan3DProfile(stripLocalModelProfile(stripExternalAuthProfile(profile)))
    ),
    call_type: 'api',
    model_name: isExistingTripoProfile ? profile.model_name : 'Tripo3D',
    base_url: getTripoApiBaseUrl(endpoint),
    api_key: isExistingTripoProfile ? profile.api_key : '',
    provider: DEFAULT_PROVIDER_OPTION,
    deployment: undefined,
    model_use: DEFAULT_MODEL_USE_OPTION,
    backup_api_keys: undefined,
    is_ollama: false,
    is_vision_model: false,
    is_ocr_model: false
  }
}

const applyHunyuan3DPresetToProfile = (profile: LLMAPIProfile): LLMAPIProfile => ({
  ...stripVideoSecretProfile(stripLocalModelProfile(stripExternalAuthProfile(profile))),
  call_type: undefined,
  model_name: isHunyuan3DCompatibleProfile(profile)
    ? profile.model_name?.trim() || 'Hunyuan3D Pro'
    : 'Hunyuan3D Pro',
  base_url: HUNYUAN_AI3D_BASE_URL,
  api_key: profile.api_key || '',
  backup_api_keys: undefined,
  provider: DEFAULT_PROVIDER_OPTION,
  deployment: undefined,
  model_use: DEFAULT_MODEL_USE_OPTION,
  is_ollama: false,
  is_vision_model: false,
  is_ocr_model: false,
  tencent_secret_id: profile.tencent_secret_id || '',
  tencent_secret_key: profile.tencent_secret_key || '',
  api_region: profile.api_region || DEFAULT_HY3D_API_REGION,
  cos_bucket: profile.cos_bucket || '',
  cos_region: profile.cos_region || DEFAULT_HY3D_API_REGION,
  cos_key_prefix: profile.cos_key_prefix || DEFAULT_HY3D_COS_PREFIX
})

const normalizeHy3dCosPrefix = (value?: string): string =>
  value?.trim().replace(/^\/+|\/+$/g, '') || DEFAULT_HY3D_COS_PREFIX

const applyBuiltInCallTypeToProfile = (
  profile: LLMAPIProfile,
  callType: ProfileCallTypeSelectValue
): LLMAPIProfile => {
  switch (callType) {
    case 'local': {
      const isCurrentLocalProfile = resolveProfileCallType(profile) === 'local'
      return {
        ...stripVideoSecretProfile(stripHunyuan3DProfile(stripExternalAuthProfile(profile))),
        call_type: 'local',
        model_name: isCurrentLocalProfile ? profile.model_name : '',
        base_url: '',
        api_key: '',
        backup_api_keys: undefined,
        is_ollama: false,
        provider: DEFAULT_PROVIDER_OPTION,
        deployment: undefined,
        model_use: isCurrentLocalProfile ? profile.model_use : DEFAULT_MODEL_USE_OPTION,
        is_vision_model: isCurrentLocalProfile ? profile.is_vision_model : false,
        is_ocr_model: isCurrentLocalProfile ? profile.is_ocr_model : false,
        local_model_path: normalizeLocalModelPath(profile.local_model_path)
      }
    }
    case 'tripo':
      return applyTripoApiPresetToProfile(profile)
    case 'hunyuan3d':
      return applyHunyuan3DPresetToProfile(profile)
    case 'api':
    default: {
      const apiProfile = stripVideoSecretProfile(
        stripHunyuan3DProfile(stripLocalModelProfile(stripExternalAuthProfile(profile)))
      )
      const shouldResetApiProfile =
        isTripo3DCompatibleProfile(profile) ||
        isHunyuan3DCompatibleProfile(profile) ||
        resolveProfileCallType(profile) === 'local'
      return {
        ...apiProfile,
        call_type: undefined,
        model_name: shouldResetApiProfile ? '' : apiProfile.model_name,
        base_url: shouldResetApiProfile ? OFFICIAL_OPENAI_BASE_URL : apiProfile.base_url,
        api_key: shouldResetApiProfile ? '' : apiProfile.api_key,
        backup_api_keys: shouldResetApiProfile ? undefined : apiProfile.backup_api_keys,
        provider: DEFAULT_PROVIDER_OPTION,
        deployment: undefined,
        model_use: shouldResetApiProfile ? DEFAULT_MODEL_USE_OPTION : apiProfile.model_use,
        is_ollama: false,
        is_vision_model: shouldResetApiProfile ? false : apiProfile.is_vision_model,
        is_ocr_model: shouldResetApiProfile ? false : apiProfile.is_ocr_model
      }
    }
  }
}

const applyCallTypeToProfile = (
  profile: LLMAPIProfile,
  callType: ProfileCallTypeSelectValue
): LLMAPIProfile =>
  applyRendererAgentApiProfileCallType({ profile, callType }, () =>
    applyBuiltInCallTypeToProfile(profile, callType)
  )

const isSyncedLocalDuplicateCheckModel = (
  model: Pick<DuplicateCheckVisualModelConfig, 'id'>
): boolean => model.id.startsWith(LOCAL_DUPLICATE_CHECK_MODEL_ID_PREFIX)

const buildSyncedLocalDuplicateCheckModel = (
  profile: LLMAPIProfile,
  existingModel?: DuplicateCheckVisualModelConfig
): DuplicateCheckVisualModelConfig => {
  const baseModel = existingModel || createEmptyDuplicateCheckVisualModel()
  const localModelPath = normalizeLocalModelPath(profile.local_model_path)

  return {
    ...baseModel,
    id: `${LOCAL_DUPLICATE_CHECK_MODEL_ID_PREFIX}${profile.id}`,
    name: profile.model_name.trim() || existingModel?.name || 'Local Vision Model',
    modelPath: localModelPath,
    enabled: hasOnnxLocalModelPath(localModelPath) ? (existingModel?.enabled ?? true) : false
  }
}

const syncDuplicateCheckVisualModelsFromProfiles = (
  existingModels: DuplicateCheckVisualModelConfig[],
  profiles: LLMAPIProfile[]
): DuplicateCheckVisualModelConfig[] => {
  const existingSyncedModels = new Map(
    existingModels
      .filter(isSyncedLocalDuplicateCheckModel)
      .map((model) => [model.id, model] as const)
  )
  const preservedManualModels = existingModels.filter(
    (model) => !isSyncedLocalDuplicateCheckModel(model)
  )
  const syncedLocalModels = profiles
    .filter((profile) => resolveProfileCallType(profile) === 'local')
    .filter((profile) => hasOnnxLocalModelPath(profile.local_model_path))
    .map((profile) =>
      buildSyncedLocalDuplicateCheckModel(
        profile,
        existingSyncedModels.get(`${LOCAL_DUPLICATE_CHECK_MODEL_ID_PREFIX}${profile.id}`)
      )
    )

  return [...preservedManualModels, ...syncedLocalModels]
}

const useApiProfiles = (
  profiles: LLMAPIProfile[],
  duplicateCheckVisualModels: DuplicateCheckVisualModelConfig[],
  saveSettings: SaveSettings
) => {
  const saveProfiles = (nextProfiles: LLMAPIProfile[]) => {
    const nextVisualModels = syncDuplicateCheckVisualModelsFromProfiles(
      duplicateCheckVisualModels,
      nextProfiles
    )
    const shouldSyncDuplicateCheckVisualModels =
      nextVisualModels.length !== duplicateCheckVisualModels.length ||
      nextVisualModels.some(
        (model, index) =>
          JSON.stringify(model) !== JSON.stringify(duplicateCheckVisualModels[index])
      ) ||
      nextProfiles.some((profile) => resolveProfileCallType(profile) === 'local') ||
      duplicateCheckVisualModels.some(isSyncedLocalDuplicateCheckModel)

    saveSettings({
      llm_config: {
        api_profiles: nextProfiles
      },
      ...(shouldSyncDuplicateCheckVisualModels
        ? {
            plugin_config: {
              duplicateCheck: {
                visualModels: nextVisualModels
              }
            }
          }
        : {})
    })
  }

  const handleSetApiProfile = (profileId: string, nextProfile: LLMAPIProfile) => {
    saveProfiles(upsertProfile(profiles, profileId, nextProfile))
  }

  const handleDeleteApiProfile = (profileId: string) => {
    saveProfiles(profiles.filter((profile) => profile.id !== profileId))
  }

  const handleAddApiProfile = () => {
    saveProfiles([...profiles, createEmptyProfile()])
  }

  const handleCloneApiProfile = (profile: LLMAPIProfile) => {
    saveProfiles([
      ...profiles,
      {
        ...stripExternalAuthProfile(profile),
        id: crypto.randomUUID(),
        api_key: '',
        api_secret: undefined,
        backup_api_keys: undefined
      }
    ])
  }

  return {
    handleSetApiProfile,
    handleDeleteApiProfile,
    handleAddApiProfile,
    handleCloneApiProfile,
    handleReplaceApiProfiles: saveProfiles
  }
}

type BackupKeysEditorProps = {
  profile: LLMAPIProfile
  onChange: (nextProfile: LLMAPIProfile) => void
  t: TFunction<'translation'>
}

const BackupKeysEditor: React.FC<BackupKeysEditorProps> = ({ profile, onChange, t }) => (
  <>
    {(profile.backup_api_keys || []).map((backupKey, index) => (
      <Box
        key={`${profile.id}-backup-${index}`}
        sx={{ display: 'flex', gap: 1, alignItems: 'flex-end' }}
      >
        <InputText
          label={`${t('llm.backup_key')} ${index + 1}`}
          value={backupKey}
          onChange={(value) => {
            const nextBackupKeys = [...(profile.backup_api_keys || [])]
            nextBackupKeys[index] = value
            onChange({ ...profile, backup_api_keys: nextBackupKeys })
          }}
          placeholder={t('llm.api_key_placeholder')}
        />
        <IconButton
          size="small"
          color="error"
          onClick={() => {
            const nextBackupKeys = (profile.backup_api_keys || []).filter((_, i) => i !== index)
            onChange({
              ...profile,
              backup_api_keys: nextBackupKeys.length > 0 ? nextBackupKeys : undefined
            })
          }}
          sx={{ mb: 0.5 }}
        >
          <Delete fontSize="small" />
        </IconButton>
      </Box>
    ))}
  </>
)

type ApiProfileCardProps = {
  agentSettings?: boolean
  onClone: (profile: LLMAPIProfile) => void
  onDelete: (profileId: string) => void
  onReplaceProfiles: (nextProfiles: LLMAPIProfile[]) => void
  onUpdate: (profileId: string, nextProfile: LLMAPIProfile) => void
  profile: LLMAPIProfile
  profiles: LLMAPIProfile[]
  isChineseUi: boolean
  t: TFunction<'translation'>
}

const ApiProfileCard: React.FC<ApiProfileCardProps> = ({
  agentSettings,
  onClone,
  onDelete,
  onReplaceProfiles,
  onUpdate,
  profile,
  profiles,
  isChineseUi,
  t
}) => {
  const theme = useTheme()
  const { notifyInfo, notifySuccess, notifyWarning, closeMessage } = useMessage()
  const isLight = theme.palette.mode === 'light'
  const copy = (chinese: string, english: string) => (isChineseUi ? chinese : english)
  const quickAppText = React.useCallback(
    <K extends QuickAppTranslationKey>(
      key: K,
      defaultValue: string,
      values: Record<string, string | number> = {}
    ): string => t(`quickapp_api.${key}`, { defaultValue, ...values }),
    [t]
  )
  const resolvedProfileCallType = resolveProfileCallType(profile)
  const explicitCustomProfileCallType =
    profile.call_type && profile.call_type !== 'api' && profile.call_type !== 'local'
      ? profile.call_type
      : undefined
  const isTripo3DCallType =
    resolvedProfileCallType !== 'local' && isTripo3DCompatibleProfile(profile)
  const isHunyuan3DCallType =
    !isTripo3DCallType &&
    resolvedProfileCallType !== 'local' &&
    isHunyuan3DCompatibleProfile(profile)
  const profileCallType: ProfileCallTypeSelectValue = isTripo3DCallType
    ? 'tripo'
    : isHunyuan3DCallType
      ? 'hunyuan3d'
      : (explicitCustomProfileCallType ?? resolvedProfileCallType)
  const effectiveDeployment = resolveProfileDeployment(profile)
  const effectiveProvider =
    resolveProfileProvider(profile) || getDefaultProviderForDeployment(effectiveDeployment)
  const hasImageOnlyRoute =
    agentSettings && isImageOnlyChatProfile({ ...profile, model_use: undefined })
  const isImageOnlyProfile = agentSettings && isImageOnlyChatProfile(profile)
  const effectiveModelUse = isImageOnlyProfile ? 'image' : resolveProfileModelUse(profile)
  const usesVisualCapabilities =
    effectiveModelUse === 'agent' ||
    effectiveModelUse === 'multimodal' ||
    effectiveModelUse === 'vision' ||
    effectiveModelUse === 'ocr'
  const modelUseSelectValue =
    !isImageOnlyProfile && profile.model_use === DEFAULT_MODEL_USE_OPTION
      ? DEFAULT_MODEL_USE_OPTION
      : effectiveModelUse
  const isLocalCallType = profileCallType === 'local'
  const isVideoProvider = effectiveProvider === 'kling' || effectiveProvider === 'volcengine'
  const baseUi = {
    showModelNameInput: true,
    showApiKeyInput: !isLocalCallType && effectiveProvider !== 'ollama',
    showKlingSecretInput: !isLocalCallType && effectiveProvider === 'kling',
    showBackupKeys:
      !isLocalCallType &&
      !isTripo3DCallType &&
      !isHunyuan3DCallType &&
      !isVideoProvider &&
      effectiveDeployment === 'cloud' &&
      effectiveProvider !== 'ollama',
    showBaseUrlInput: !isLocalCallType,
    baseUrlPlaceholder: isTripo3DCallType
      ? TRIPO_INTERNATIONAL_BASE_URL
      : isHunyuan3DCallType
        ? HUNYUAN_AI3D_BASE_URL
        : getSuggestedBaseUrl(effectiveProvider, effectiveDeployment),
    apiKeyLabel: isTripo3DCallType
      ? 'Tripo API Key'
      : isHunyuan3DCallType
        ? quickAppText('hunyuan_api_key_optional', 'Hunyuan3D API Key (Optional)')
        : effectiveProvider === 'kling'
          ? 'Kling AccessKey'
          : effectiveProvider === 'volcengine'
            ? quickAppText('volcengine_api_key', 'Volcengine API Key')
            : effectiveDeployment === 'local'
              ? copy('API 密钥（可选）', 'API Key (Optional)')
              : copy('API 密钥', t('llm.api_key')),
    apiKeyPlaceholder: isTripo3DCallType
      ? copy('请输入 Tripo API Key', 'Enter Tripo API key')
      : isHunyuan3DCallType
        ? quickAppText('hunyuan_api_key_placeholder', 'Optional Hunyuan3D API Key')
        : effectiveProvider === 'kling'
          ? 'AccessKey ID'
          : effectiveProvider === 'volcengine'
            ? 'Bearer API Key'
            : effectiveProvider === 'ollama'
              ? copy('Ollama 本地服务无需密钥', 'No API key needed for Ollama')
              : effectiveDeployment === 'local'
                ? copy('本地服务如无鉴权可留空', 'Optional for local servers without auth')
                : isChineseUi
                  ? '请输入 API 密钥'
                  : t('llm.api_key_placeholder'),
    modelNameLabel: copy('模型名称', t('llm.model_name')),
    modelNamePlaceholder: isTripo3DCallType
      ? 'Tripo3D'
      : isLocalCallType
        ? copy('例如：本地 CLIP 模型', 'e.g. Local CLIP Model')
        : effectiveProvider === 'ollama'
          ? usesVisualCapabilities
            ? 'qwen2.5vl:7b'
            : 'llama3.2'
          : effectiveModelUse === 'video' && effectiveProvider === 'kling'
            ? 'kling-v3'
            : effectiveModelUse === 'video' && effectiveProvider === 'volcengine'
              ? 'doubao-seedance-1-0-pro-250528'
              : usesVisualCapabilities
                ? copy('例如：qwen2.5-vl-7b-instruct', 'e.g. qwen2.5-vl-7b-instruct')
                : effectiveModelUse === 'image'
                  ? t('llm.image_model_name_placeholder')
                  : t('llm.model_name_placeholder')
  }
  const profileUi = resolveRendererAgentApiProfileUi({ baseUi, isChineseUi, profile }, () => baseUi)
  const showModelNameInput =
    !isImageOnlyProfile && (profileUi.showModelNameInput ?? baseUi.showModelNameInput)
  const showApiKeyInput = profileUi.showApiKeyInput ?? baseUi.showApiKeyInput
  const showKlingSecretInput = profileUi.showKlingSecretInput ?? baseUi.showKlingSecretInput
  const showBackupKeys = profileUi.showBackupKeys ?? baseUi.showBackupKeys
  const showBaseUrlInput = profileUi.showBaseUrlInput ?? baseUi.showBaseUrlInput
  const baseUrlPlaceholder = profileUi.baseUrlPlaceholder ?? baseUi.baseUrlPlaceholder
  const apiKeyLabel = profileUi.apiKeyLabel ?? baseUi.apiKeyLabel
  const apiKeyPlaceholder = profileUi.apiKeyPlaceholder ?? baseUi.apiKeyPlaceholder
  const modelNameLabel = profileUi.modelNameLabel ?? baseUi.modelNameLabel
  const modelNamePlaceholder = profileUi.modelNamePlaceholder ?? baseUi.modelNamePlaceholder

  const modelUseOptions = [
    { label: copy('默认', 'Default'), value: DEFAULT_MODEL_USE_OPTION },
    { label: copy('对话', 'Chat'), value: 'chat' },
    { label: copy('通用智能体', 'General Agent'), value: 'agent' },
    { label: copy('多模态', 'Multimodal'), value: 'multimodal' },
    { label: copy('视觉', 'Vision'), value: 'vision' },
    { label: 'OCR', value: 'ocr' },
    { label: copy('图像生成', 'Image Generation'), value: 'image' },
    { label: quickAppText('model_use_video', 'Video Generation'), value: 'video' }
  ].filter((option) => !hasImageOnlyRoute || option.value === 'image')
  const builtInCallTypeOptions = [
    { label: copy('API模型', 'API Model'), value: 'api' },
    { label: 'Tripo API', value: 'tripo' },
    { label: 'Hunyuan3D', value: 'hunyuan3d' },
    { label: copy('本地模型', 'Local Model'), value: 'local' }
  ]
  const callTypeOptions = buildRendererAgentApiProfileCallTypeOptions(
    { baseOptions: builtInCallTypeOptions, isChineseUi, profile },
    () => builtInCallTypeOptions
  )
  const videoProviderOptions = [
    { label: 'Kling', value: 'kling' },
    {
      label: quickAppText('video_provider_volcengine_seedance', 'Volcengine / BytePlus Seedance'),
      value: 'volcengine'
    }
  ]
  const tripoEndpointPreset = getTripoApiEndpointPreset(profile.base_url)
  const tripoEndpointOptions = [
    {
      label: copy('国际站 api.tripo3d.ai', 'International api.tripo3d.ai'),
      value: 'international'
    },
    {
      label: copy('中国大陆站 api.tripo3d.com', 'Mainland China api.tripo3d.com'),
      value: 'mainland'
    }
  ]
  const localModelPath = normalizeLocalModelPath(profile.local_model_path)
  const localModelPathErrorText =
    localModelPath.length > 0 && !hasOnnxLocalModelPath(localModelPath)
      ? copy(
          '当前仅支持 .onnx 格式的本地模型。',
          'Only .onnx local models are supported right now.'
        )
      : undefined
  const configuredHy3dSecretId = profile.tencent_secret_id?.trim() || ''
  const configuredHy3dSecretKey = profile.tencent_secret_key?.trim() || ''
  const configuredHy3dBucket = profile.cos_bucket?.trim() || ''
  const configuredHy3dRegion = profile.cos_region?.trim() || ''
  const effectiveHy3dKeyPrefix = normalizeHy3dCosPrefix(profile.cos_key_prefix)
  const canClearHy3dCosPrefix = Boolean(
    configuredHy3dSecretId &&
    configuredHy3dSecretKey &&
    configuredHy3dBucket &&
    configuredHy3dRegion
  )
  const [isClearingHy3dCosPrefix, setIsClearingHy3dCosPrefix] = React.useState(false)
  const latestProfileRef = React.useRef(profile)

  React.useEffect(() => {
    latestProfileRef.current = profile
  }, [profile])

  const updateProfile = React.useCallback(
    (nextProfile: LLMAPIProfile) => {
      const explicitNextCustomCallType =
        nextProfile.call_type &&
        nextProfile.call_type !== 'api' &&
        nextProfile.call_type !== 'local'
          ? nextProfile.call_type
          : undefined
      const nextCallType = explicitNextCustomCallType ?? resolveProfileCallType(nextProfile)
      if (nextCallType !== 'api' && nextCallType !== 'local') {
        const extensionProfile = applyRendererAgentApiProfileCallType(
          { profile: nextProfile, callType: nextCallType },
          () => nextProfile
        )
        latestProfileRef.current = extensionProfile
        onUpdate(profile.id, extensionProfile)
        return
      }

      if (nextCallType === 'local') {
        const localProfile = {
          ...stripVideoSecretProfile(stripHunyuan3DProfile(stripExternalAuthProfile(nextProfile))),
          call_type: 'local' as const,
          base_url: '',
          api_key: '',
          backup_api_keys: undefined,
          provider: DEFAULT_PROVIDER_OPTION,
          deployment: undefined,
          is_ollama: false,
          local_model_path: normalizeLocalModelPath(nextProfile.local_model_path)
        }
        latestProfileRef.current = localProfile
        onUpdate(profile.id, localProfile)
        return
      }

      const preserveLegacyOllamaOverride =
        profile.provider === 'ollama' || nextProfile.provider === 'ollama'
      const nextBaseUrl = nextProfile.base_url || ''
      const inferredLocal = isOllamaUrl(nextBaseUrl) || isLocalBaseUrl(nextBaseUrl)
      const normalizedNextProfile: LLMAPIProfile = {
        ...stripLocalModelProfile(nextProfile),
        call_type:
          nextProfile.call_type === 'api' && isTripo3DCompatibleProfile(nextProfile)
            ? 'api'
            : undefined
      }
      const normalizedProfile = stripExternalAuthProfile(normalizedNextProfile)
      const shouldKeepVideoProvider =
        normalizedNextProfile.model_use === 'video' &&
        (normalizedNextProfile.provider === 'kling' ||
          normalizedNextProfile.provider === 'volcengine')
      const outputProfile = shouldKeepVideoProvider
        ? normalizedProfile
        : stripVideoSecretProfile(normalizedProfile)

      const updatedProfile: LLMAPIProfile = {
        ...outputProfile,
        call_type: normalizedNextProfile.call_type,
        provider: shouldKeepVideoProvider
          ? normalizedNextProfile.provider
          : DEFAULT_PROVIDER_OPTION,
        deployment: shouldKeepVideoProvider ? 'cloud' : undefined,
        is_ollama:
          inferredLocal &&
          (isOllamaUrl(nextBaseUrl) ||
            Boolean(normalizedProfile.is_ollama) ||
            preserveLegacyOllamaOverride)
      }
      latestProfileRef.current = updatedProfile
      onUpdate(profile.id, updatedProfile)
    },
    [onUpdate, profile.id, profile.provider]
  )

  const handleCallTypeChange = (callType: ProfileCallTypeSelectValue) => {
    onUpdate(profile.id, applyCallTypeToProfile(profile, callType))
  }

  const applyModelUseOptionToProfile = (
    nextProfile: LLMAPIProfile,
    modelUse: LLMModelUseOption
  ): LLMAPIProfile => {
    if (modelUse === DEFAULT_MODEL_USE_OPTION) {
      return {
        ...stripVideoSecretProfile(nextProfile),
        model_use: DEFAULT_MODEL_USE_OPTION,
        is_vision_model: false,
        is_ocr_model: false
      }
    }

    const nextModelProfile = applyModelUseToProfile(nextProfile, modelUse)
    if (modelUse !== 'video') {
      return nextModelProfile
    }

    return applyVideoProviderToProfile(
      nextModelProfile,
      effectiveProvider === 'volcengine' ? 'volcengine' : 'kling'
    )
  }

  const [modelNameRevision, resetModelNameInput] = React.useReducer(
    (revision: number) => revision + 1,
    0
  )
  const commitModelName = React.useCallback(
    (nextModelName: string) => {
      if (nextModelName === profile.model_name) {
        return
      }

      const nextProfile = { ...profile, model_name: nextModelName }
      if (agentSettings && isImageOnlyChatProfile(nextProfile)) {
        notifyWarning(t('llm.image_model_selected_automatically'))
        resetModelNameInput()
        return
      }
      updateProfile(nextProfile)
    },
    [agentSettings, notifyWarning, profile, t, updateProfile]
  )

  const handleClearHy3dCosPrefix = React.useCallback(async () => {
    const dialogResult = await api().svcDialog.showMessageBox({
      type: 'warning',
      title: quickAppText('clear_cos_dialog_title', 'Clear Hunyuan3D COS Cache'),
      message: quickAppText(
        'clear_cos_dialog_message',
        'This will delete all objects under the current Hunyuan3D prefix and cannot be undone.'
      ),
      detail: [
        `Bucket: ${configuredHy3dBucket}`,
        `Region: ${configuredHy3dRegion}`,
        `Prefix: ${effectiveHy3dKeyPrefix}`
      ].join('\n'),
      buttons: [
        quickAppText('clear_cos_cancel', 'Cancel'),
        quickAppText('clear_cos_confirm', 'Clear')
      ],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })

    if (dialogResult.response !== 1) {
      return
    }

    const messageKey = notifyInfo(
      quickAppText('clear_cos_progress', 'Clearing Hunyuan3D COS cache...'),
      null
    )
    setIsClearingHy3dCosPrefix(true)

    try {
      const result = await api().svcLLMProxy.clearHy3DCosPrefix({ profileId: profile.id })

      if (result.matchedCount === 0) {
        notifySuccess(
          quickAppText('clear_cos_empty', 'No objects were found under the current prefix.')
        )
      } else if (result.errorCount > 0) {
        notifyWarning(
          quickAppText(
            'clear_cos_partial',
            'Deleted {{deletedCount}} objects, but {{errorCount}} objects failed to delete.',
            { deletedCount: result.deletedCount, errorCount: result.errorCount }
          )
        )
      } else {
        notifySuccess(
          quickAppText('clear_cos_success', 'Cleared {{deletedCount}} objects.', {
            deletedCount: result.deletedCount
          })
        )
      }
    } catch (error) {
      notifyWarning(
        error instanceof Error
          ? error.message
          : quickAppText('clear_cos_failed', 'Failed to clear the Hunyuan3D COS cache.')
      )
    } finally {
      setIsClearingHy3dCosPrefix(false)
      closeMessage(messageKey)
    }
  }, [
    closeMessage,
    configuredHy3dBucket,
    configuredHy3dRegion,
    effectiveHy3dKeyPrefix,
    notifyInfo,
    notifySuccess,
    notifyWarning,
    profile.id,
    quickAppText
  ])

  return (
    <Box
      sx={{
        p: 2,
        borderRadius: 2,
        bgcolor: isLight ? '#eef0f7' : '#1d1d1d'
      }}
    >
      <Stack spacing={2}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant="subtitle1" fontWeight={600}>
            {isImageOnlyProfile
              ? t('llm.image_service_profile_title')
              : profile.model_name || copy('Agent线程配置', t('llm.profile_title'))}
          </Typography>
          <Box sx={{ display: 'flex', alignItems: 'center' }}>
            <Button size="small" variant="text" onClick={() => onClone(profile)}>
              {copy('复制', 'Clone')}
            </Button>
            <IconButton size="small" onClick={() => onDelete(profile.id)}>
              <Delete fontSize="small" />
            </IconButton>
          </Box>
        </Box>

        {retiredProfileKind(profile) ? (
          <Alert severity="warning">{t('llm.retired_provider_notice')}</Alert>
        ) : null}
        <InputSelect
          label={copy('调用类型', 'Call Type')}
          value={profileCallType}
          onChange={(value) => handleCallTypeChange(value as ProfileCallTypeSelectValue)}
          items={callTypeOptions}
        />

        {isTripo3DCallType && (
          <InputSelect
            label={copy('Tripo 站点', 'Tripo Endpoint')}
            value={tripoEndpointPreset}
            onChange={(value) =>
              updateProfile(applyTripoApiPresetToProfile(profile, value as TripoApiEndpointPreset))
            }
            items={tripoEndpointOptions}
          />
        )}

        <InputSelect
          label={copy('应用场景', 'Capability')}
          value={modelUseSelectValue}
          onChange={(value) =>
            updateProfile(applyModelUseOptionToProfile(profile, value as LLMModelUseOption))
          }
          items={modelUseOptions}
        />

        {effectiveModelUse === 'video' &&
          !isLocalCallType &&
          !isTripo3DCallType &&
          !isHunyuan3DCallType && (
            <InputSelect
              label={quickAppText('video_provider', 'Video Provider')}
              value={effectiveProvider === 'volcengine' ? 'volcengine' : 'kling'}
              onChange={(value) =>
                updateProfile(applyVideoProviderToProfile(profile, value as 'kling' | 'volcengine'))
              }
              items={videoProviderOptions}
            />
          )}

        {isImageOnlyProfile && (
          <Typography variant="body2" color="text.secondary">
            {t('llm.image_service_not_chat_model')}
          </Typography>
        )}

        {showModelNameInput && (
          <InputText
            key={modelNameRevision}
            label={modelNameLabel}
            value={profile.model_name}
            onChange={commitModelName}
            placeholder={modelNamePlaceholder}
            shrinkLabel
          />
        )}

        {isLocalCallType && (
          <InputPath
            label={copy('模型地址', 'Model Path')}
            value={localModelPath}
            onChange={(value) => updateProfile({ ...profile, local_model_path: value })}
            pathType="file"
            placeholder="D:\\models\\vision\\model.onnx"
            errorText={localModelPathErrorText}
          />
        )}

        {isLocalCallType && (
          <Alert severity={hasOnnxLocalModelPath(localModelPath) ? 'success' : 'info'}>
            <Typography variant="body2">
              {hasOnnxLocalModelPath(localModelPath)
                ? copy(
                    '该本地模型会自动同步到当前检查功能的视觉模型列表，可用于 CLIP / CNN 视觉检查。',
                    'This local model will be synced into the current check feature visual-model list for CLIP / CNN style visual checks.'
                  )
                : copy(
                    '当前本地模型仅接入检查功能，支持调用 CLIP 模型和 CNN 视觉模型，且必须使用 ONNX 格式。',
                    'Local models currently plug into the check feature only. CLIP models and CNN vision models are supported, and they must use ONNX format.'
                  )}
            </Typography>
          </Alert>
        )}

        {renderRendererAgentApiProfileCardExtra({
          callTypeOptions,
          isChineseUi,
          onChangeCallType: handleCallTypeChange,
          onClone,
          onDelete,
          onReplaceProfiles,
          onUpdate,
          profile,
          profiles
        })}

        {showBaseUrlInput && (
          <InputText
            label={copy('API 地址', t('llm.base_url'))}
            value={profile.base_url}
            onChange={(value) => updateProfile({ ...latestProfileRef.current, base_url: value })}
            placeholder={baseUrlPlaceholder}
            shrinkLabel
            updateMode="change"
          />
        )}

        {showApiKeyInput && (
          <InputText
            label={apiKeyLabel}
            value={profile.api_key}
            onChange={(value) =>
              updateProfile({
                ...stripExternalAuthProfile(latestProfileRef.current),
                api_key: value
              })
            }
            placeholder={apiKeyPlaceholder}
            shrinkLabel
            updateMode="change"
          />
        )}

        {showKlingSecretInput && (
          <InputText
            label="Kling SecretKey"
            value={profile.api_secret || ''}
            onChange={(value) =>
              updateProfile({
                ...profile,
                api_secret: value,
                backup_api_keys: undefined
              })
            }
            placeholder="AccessKey Secret"
            shrinkLabel
            updateMode="change"
          />
        )}

        {isVideoProvider && (
          <Alert severity="info">
            <Typography variant="body2">
              {effectiveProvider === 'kling'
                ? quickAppText(
                    'kling_video_info',
                    'Kling uses AccessKey + SecretKey to sign a JWT and submit text-to-video or image-to-video tasks.'
                  )
                : quickAppText(
                    'seedance_video_info',
                    'Volcengine / BytePlus Seedance uses a Bearer API key to submit async video generation tasks.'
                  )}
            </Typography>
          </Alert>
        )}

        {isHunyuan3DCallType && (
          <>
            <Alert severity="info">
              <Typography variant="body2">
                {quickAppText(
                  'hunyuan_profile_credentials_info',
                  'Tencent SecretId/SecretKey are used for Hunyuan3D jobs and COS uploads. The Hunyuan3D API Key is optional and only used by supported API flows.'
                )}
              </Typography>
            </Alert>
            <InputText
              label={quickAppText('tencent_secret_id', 'Tencent SecretId')}
              value={profile.tencent_secret_id || ''}
              onChange={(value) => updateProfile({ ...profile, tencent_secret_id: value })}
              placeholder="AKID..."
              shrinkLabel
              updateMode="change"
            />
            <InputText
              label={quickAppText('tencent_secret_key', 'Tencent SecretKey')}
              value={profile.tencent_secret_key || ''}
              onChange={(value) => updateProfile({ ...profile, tencent_secret_key: value })}
              placeholder={quickAppText(
                'tencent_secret_key_placeholder',
                'Please enter the SecretKey'
              )}
              shrinkLabel
              updateMode="change"
            />
            <InputText
              label={quickAppText('api_region', 'Tencent API Region')}
              value={profile.api_region || ''}
              onChange={(value) => updateProfile({ ...profile, api_region: value })}
              placeholder={DEFAULT_HY3D_API_REGION}
              shrinkLabel
              updateMode="change"
            />
            <Typography color="text.secondary" variant="caption">
              {quickAppText(
                'api_region_hint',
                `When left empty, MagicPot uses ${DEFAULT_HY3D_API_REGION}.`
              )}
            </Typography>
            <InputText
              label={quickAppText('cos_bucket', 'COS Bucket')}
              value={profile.cos_bucket || ''}
              onChange={(value) => updateProfile({ ...profile, cos_bucket: value })}
              placeholder="examplebucket-1250000000"
              shrinkLabel
              updateMode="change"
            />
            <InputText
              label={quickAppText('cos_region', 'COS Region')}
              value={profile.cos_region || ''}
              onChange={(value) => updateProfile({ ...profile, cos_region: value })}
              placeholder={DEFAULT_HY3D_API_REGION}
              shrinkLabel
              updateMode="change"
            />
            <InputText
              label={quickAppText('cos_key_prefix', 'COS Key Prefix')}
              value={profile.cos_key_prefix || DEFAULT_HY3D_COS_PREFIX}
              onChange={(value) => updateProfile({ ...profile, cos_key_prefix: value })}
              placeholder={DEFAULT_HY3D_COS_PREFIX}
              shrinkLabel
              updateMode="change"
            />
            <Alert severity="warning">
              <Typography variant="body2">
                {quickAppText(
                  'clear_cos_hint',
                  'The clear button removes objects only under the current prefix, not the entire bucket.'
                )}
              </Typography>
            </Alert>
            <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', flexWrap: 'wrap' }}>
              <Button
                color="warning"
                disabled={!canClearHy3dCosPrefix || isClearingHy3dCosPrefix}
                onClick={() => void handleClearHy3dCosPrefix()}
                startIcon={<DeleteSweepOutlinedIcon />}
                variant="outlined"
              >
                {isClearingHy3dCosPrefix
                  ? quickAppText('clear_cos_loading', 'Clearing...')
                  : quickAppText('clear_cos_button', 'Clear Current Prefix')}
              </Button>
              <Typography color="text.secondary" variant="body2">
                {`Prefix: ${effectiveHy3dKeyPrefix}`}
              </Typography>
            </Box>
            {!canClearHy3dCosPrefix && (
              <Typography color="text.secondary" variant="caption">
                {quickAppText(
                  'clear_cos_requirements',
                  'SecretId, SecretKey, COS bucket, and COS region are required before clearing.'
                )}
              </Typography>
            )}
          </>
        )}

        {showBackupKeys && (
          <>
            <BackupKeysEditor profile={profile} onChange={updateProfile} t={t} />
            <Box sx={{ display: 'flex', justifyContent: 'flex-start' }}>
              <Button
                size="small"
                variant="text"
                startIcon={<AddIcon />}
                onClick={() =>
                  updateProfile({
                    ...profile,
                    backup_api_keys: [...(profile.backup_api_keys || []), '']
                  })
                }
              >
                {copy('添加备用密钥', t('llm.add_backup_key'))}
              </Button>
            </Box>
          </>
        )}
        {effectiveModelUse === 'ocr' && (
          <Alert severity="info">
            <Typography variant="body2">
              {copy(
                'OCR 模型建议返回文本、表格文件或结构化 JSON，后续可以直接接到聊天附件和画布。',
                'OCR profiles work best when they return text, table files, or structured JSON that can later flow into chat attachments and canvas.'
              )}
            </Typography>
          </Alert>
        )}
      </Stack>
    </Box>
  )
}

type ApiProfilesSectionProps = {
  action?: React.ReactNode
  onAdd: () => void
  agentSettings?: boolean
  onClone: (profile: LLMAPIProfile) => void
  onDelete: (profileId: string) => void
  onReplaceProfiles: (nextProfiles: LLMAPIProfile[]) => void
  onUpdate: (profileId: string, nextProfile: LLMAPIProfile) => void
  profiles: LLMAPIProfile[]
  isChineseUi: boolean
  t: TFunction<'translation'>
  title?: string
}

export const ApiProfilesSection: React.FC<ApiProfilesSectionProps> = ({
  agentSettings,
  action,
  onAdd,
  onClone,
  onDelete,
  onReplaceProfiles,
  onUpdate,
  profiles,
  isChineseUi,
  t,
  title
}) => {
  return (
    <SettingSection
      action={action}
      title={title || (isChineseUi ? 'Agent线程配置' : t('llm.profile_title'))}
    >
      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, 1fr)',
          gap: 3
        }}
      >
        {profiles.map((profile) => (
          <ApiProfileCard
            agentSettings={agentSettings}
            key={profile.id}
            onClone={onClone}
            onDelete={onDelete}
            onReplaceProfiles={onReplaceProfiles}
            onUpdate={onUpdate}
            profile={profile}
            profiles={profiles}
            isChineseUi={isChineseUi}
            t={t}
          />
        ))}
      </Box>

      <Button
        variant="text"
        size="large"
        color="inherit"
        disableElevation
        onClick={onAdd}
        fullWidth
        sx={{ mt: 2 }}
      >
        {isChineseUi ? '添加配置' : t('llm.add_api_profile')}
      </Button>
    </SettingSection>
  )
}

type CustomSkillCardProps = {
  onDelete: (skillId: string) => void
  onUpdate: (skillId: string, nextSkill: CustomSkill) => void
  validationIssues: string[]
  skill: CustomSkill
  isChineseUi: boolean
}

const CustomSkillCard: React.FC<CustomSkillCardProps> = ({
  onDelete,
  onUpdate,
  skill,
  isChineseUi,
  validationIssues
}) => {
  const updateSkill = (nextSkill: CustomSkill) => onUpdate(skill.id, nextSkill)
  const copy = (chinese: string, english: string) => (isChineseUi ? chinese : english)

  return (
    <Box
      data-testid={`custom-skill-card-${skill.id}`}
      sx={{
        p: 2,
        borderRadius: 2,
        border: '1px solid',
        borderColor: 'divider',
        bgcolor: 'background.paper'
      }}
    >
      <Stack spacing={2}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Typography variant="subtitle1" fontWeight={600}>
            {skill.skillName || copy('未命名技能', 'Custom Skill')}
          </Typography>
          <IconButton size="small" onClick={() => onDelete(skill.id)}>
            <Delete fontSize="small" />
          </IconButton>
        </Box>

        <InputText
          label={copy('分类', 'Category')}
          value={skill.category}
          onChange={(value) => updateSkill({ ...skill, category: value })}
          placeholder={copy('美术 / 运营 / 设计', 'Art / Ops / Design')}
        />
        <InputText
          label={copy('技能名称', 'Skill Name')}
          value={skill.skillName}
          onChange={(value) => updateSkill({ ...skill, skillName: value })}
          placeholder={copy('故事板智能体', 'Storyboard Agent')}
        />
        <InputSelect
          label={copy('技能类型', 'Skill Type')}
          value={skill.type}
          onChange={(value) => updateSkill({ ...skill, type: value as CustomSkill['type'] })}
          items={[
            { label: copy('普通技能', 'Normal Skill'), value: 'normal' },
            { label: copy('智能体技能', 'Agent Skill'), value: 'agent' }
          ]}
        />
        <InputTextArea
          label={copy('提示词', 'Prompt')}
          value={skill.prompt}
          onChange={(value) => updateSkill({ ...skill, prompt: value })}
          placeholder={copy(
            '选中该技能时会作为系统提示词附加到当前对话。',
            'Bound as the system prompt when this skill is selected.'
          )}
          rows={5}
        />

        {skill.type === 'agent' && (
          <>
            <InputText
              label={copy('API 地址', 'API Address')}
              value={skill.apiAddress || ''}
              onChange={(value) => updateSkill({ ...skill, apiAddress: value })}
              placeholder={copy('https://example.com/api/chat', 'https://example.com/api/chat')}
            />
            <InputText
              label={copy('API 密钥', 'API Key')}
              value={skill.apiKey || ''}
              onChange={(value) => updateSkill({ ...skill, apiKey: value })}
              placeholder={copy('可选的 Bearer Token', 'Optional bearer token')}
            />
          </>
        )}

        {validationIssues.length > 0 && (
          <Alert severity="warning">
            <Typography variant="body2">
              {copy('技能未填写完整：', 'Incomplete skill: ')}
              {validationIssues.join(' ')}
            </Typography>
          </Alert>
        )}
      </Stack>
    </Box>
  )
}

type CustomSkillsSectionProps = {
  onAdd: () => void
  onDelete: (skillId: string) => void
  onReplaceSkills: (nextSkills: CustomSkill[]) => void
  onUpdate: (skillId: string, nextSkill: CustomSkill) => void
  skills: CustomSkill[]
  isChineseUi: boolean
}

const CustomSkillCategoriesSection: React.FC<{
  onReplaceSkills: (nextSkills: CustomSkill[]) => void
  skills: CustomSkill[]
  isChineseUi: boolean
}> = ({ onReplaceSkills, skills, isChineseUi }) => {
  const categories = listManagedCategories(skills)
  const copy = (chinese: string, english: string) => (isChineseUi ? chinese : english)

  if (categories.length === 0) {
    return null
  }

  return (
    <Box
      data-testid="custom-skill-categories-section"
      sx={{
        p: 2,
        mb: 3,
        borderRadius: 2,
        border: '1px solid',
        borderColor: 'divider',
        bgcolor: 'background.paper'
      }}
    >
      <Stack spacing={2}>
        <Typography variant="subtitle2" fontWeight={600}>
          {copy('分类', 'Categories')}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {copy(
            '修改一次分类名或清空分类后，这个分类下的所有技能都会同步更新。也可以继续在任意技能卡片里直接创建新分类。',
            'Rename or clear a category once and the change applies to every skill in that group. New categories can still be created directly from any skill card.'
          )}
        </Typography>

        {categories.map((category) => {
          const skillCount = skills.filter(
            (skill) => normalizeSkillCategory(skill.category) === category
          ).length

          return (
            <Box key={category} sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
              <Box sx={{ flex: 1 }}>
                <InputText
                  label={copy('分类', 'Category')}
                  value={category}
                  onChange={(value) =>
                    onReplaceSkills(replaceSkillCategory(skills, category, value))
                  }
                  placeholder={copy('美术 / 运营 / 设计', 'Art / Ops / Design')}
                />
              </Box>
              <Typography variant="caption" color="text.secondary" sx={{ minWidth: 56 }}>
                {copy(`${skillCount} 个技能`, `${skillCount} skills`)}
              </Typography>
              <IconButton
                size="small"
                onClick={() => onReplaceSkills(replaceSkillCategory(skills, category, ''))}
              >
                <Delete fontSize="small" />
              </IconButton>
            </Box>
          )
        })}
      </Stack>
    </Box>
  )
}

export const CustomSkillsSection: React.FC<CustomSkillsSectionProps> = ({
  onAdd,
  onDelete,
  onReplaceSkills,
  onUpdate,
  skills,
  isChineseUi
}) => {
  const invalidSkills = skills
    .map((skill) => ({
      skill,
      issues: getCustomSkillValidationIssues(skill)
    }))
    .filter(({ issues }) => issues.length > 0)

  return (
    <SettingSection title={isChineseUi ? '自定义技能' : 'Custom Skills'}>
      <Alert severity="info" sx={{ mb: 2 }}>
        <Typography variant="body2">
          {isChineseUi
            ? '普通技能会把提示词附加到当前 Agent 对话；智能体技能会开启新的对话，并且只把请求发送到它配置的 API 地址。'
            : 'Normal skills bind a prompt to the current Agent conversation. Agent skills create a fresh conversation and route requests only to their configured API endpoint.'}
        </Typography>
      </Alert>

      {invalidSkills.length > 0 && (
        <Alert severity="error" sx={{ mb: 2 }}>
          <Typography variant="body2">
            {isChineseUi
              ? `有 ${invalidSkills.length} 个技能未填写完整，请先补全再使用。`
              : `${invalidSkills.length} skill${invalidSkills.length > 1 ? 's are' : ' is'} incomplete and should be filled in before use.`}
          </Typography>
        </Alert>
      )}

      <CustomSkillCategoriesSection
        isChineseUi={isChineseUi}
        onReplaceSkills={onReplaceSkills}
        skills={skills}
      />

      <Box
        sx={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, 1fr)',
          gap: 3
        }}
      >
        {skills.map((skill) => (
          <CustomSkillCard
            key={skill.id}
            isChineseUi={isChineseUi}
            onDelete={onDelete}
            onUpdate={onUpdate}
            skill={skill}
            validationIssues={getCustomSkillValidationIssues(skill)}
          />
        ))}
      </Box>

      <Button
        variant="text"
        size="large"
        color="inherit"
        disableElevation
        onClick={onAdd}
        fullWidth
        sx={{ mt: 2 }}
      >
        {isChineseUi ? '添加自定义技能' : 'Add Custom Skill'}
      </Button>
    </SettingSection>
  )
}

const PanelLLM: React.FC<PanelProps> = ({ settingsValue, saveSettings }) => {
  const { t, i18n } = useTranslation()
  const isChineseUi = i18n.language?.toLowerCase().startsWith('zh')
  const apiProfiles = settingsValue.llm_config.api_profiles
  const {
    handleSetApiProfile,
    handleDeleteApiProfile,
    handleAddApiProfile,
    handleCloneApiProfile,
    handleReplaceApiProfiles
  } = useApiProfiles(
    apiProfiles,
    settingsValue.plugin_config?.duplicateCheck?.visualModels ?? [],
    saveSettings
  )

  return (
    <Box sx={{ p: 3 }}>
      {!settingsValue.use_remote_llm && (
        <ApiProfilesSection
          agentSettings
          onAdd={handleAddApiProfile}
          onClone={handleCloneApiProfile}
          onDelete={handleDeleteApiProfile}
          onReplaceProfiles={handleReplaceApiProfiles}
          onUpdate={handleSetApiProfile}
          isChineseUi={isChineseUi}
          profiles={apiProfiles}
          t={t}
        />
      )}
    </Box>
  )
}

export default PanelLLM
