/* eslint-disable react-refresh/only-export-components */
import type { TFunction } from 'i18next'
import React from 'react'
import { Alert, Box, Button, IconButton, Tooltip, Typography } from '@mui/material'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import { useTranslation } from 'react-i18next'
import { useMessage } from '@renderer/hooks/useMessage'
import SettingSection from './components/SettingSection'
import SettingAdvanced from './components/SettingAdvanced'
import { SettingSelectRow, SettingTextRow } from './components/SettingRow'
import {
  ConfirmDeleteButton,
  SettingAddButton,
  SettingListItem,
  type SettingStatus
} from './components/SettingListItem'
import type { PanelProps } from './PanelProps'
import { isImageOnlyChatProfile } from '@shared/llm/imageOnlyChatModel'
import {
  retiredProfileKind,
  isOllamaUrl,
  isLocalBaseUrl,
  isRunnableProfile,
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
  LLMProvider
} from '@shared/config/config'
import {
  applyRendererAgentApiProfileCallType,
  buildRendererAgentApiProfileCallTypeOptions,
  renderRendererAgentApiProfileCardExtra,
  resolveRendererAgentApiProfileUi
} from '@renderer/extensions/rendererHostExtensionHelpers'
import type { DeepPartial } from '@shared/utils/utilTypes'

export type SaveSettings = (value: DeepPartial<Config>) => void

const DEFAULT_PROVIDER_OPTION = 'default' as const
const DEFAULT_MODEL_USE_OPTION = 'default' as const
const OFFICIAL_OPENAI_BASE_URL = 'https://api.openai.com/v1'
type ProfileCallTypeSelectValue = LLMProfileCallType | (string & {})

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
    case 'openai':
    default:
      return OFFICIAL_OPENAI_BASE_URL
  }
}

/** Agent thread settings offer one call type: the Responses relay (sub2api / new-api) that the
 * stored `cliproxyapi` value already means. Only the label differs; the stored value is kept. */
const AGENT_CALL_TYPE = 'cliproxyapi'
const AGENT_CALL_TYPE_LABEL = 'sub2api/newapi'

const applyModelUseToProfile = (profile: LLMAPIProfile, modelUse: LLMModelUse): LLMAPIProfile => ({
  ...profile,
  model_use: modelUse,
  is_vision_model:
    modelUse === 'agent' ||
    modelUse === 'multimodal' ||
    modelUse === 'vision' ||
    modelUse === 'ocr',
  is_ocr_model: modelUse === 'ocr'
})

const stripExternalAuthProfile = (profile: LLMAPIProfile): LLMAPIProfile => {
  const {
    auth_mode: _authMode,
    auth_account_email: _authAccountEmail,
    auth_connected_at: _authConnectedAt,
    ...nextProfile
  } = profile

  return nextProfile
}

/** The plain API call type, the only built-in one; extensions apply their own types first. */
const applyBuiltInCallTypeToProfile = (profile: LLMAPIProfile): LLMAPIProfile => ({
  ...stripExternalAuthProfile(profile),
  call_type: undefined,
  provider: DEFAULT_PROVIDER_OPTION,
  deployment: undefined,
  is_ollama: false
})

const applyCallTypeToProfile = (
  profile: LLMAPIProfile,
  callType: ProfileCallTypeSelectValue
): LLMAPIProfile =>
  applyRendererAgentApiProfileCallType({ profile, callType }, () =>
    applyBuiltInCallTypeToProfile(profile)
  )

/** A new Agent settings profile: the sub2api/newapi call type, applied as choosing it does,
 * as a general agent model (the default capability would resolve to plain chat). */
const createAgentSettingsProfile = (): LLMAPIProfile => {
  const profile = applyCallTypeToProfile(createEmptyProfile(), AGENT_CALL_TYPE)
  return profile.model_use === 'agent' ? profile : applyModelUseToProfile(profile, 'agent')
}

const useApiProfiles = (profiles: LLMAPIProfile[], saveSettings: SaveSettings) => {
  const saveProfiles = (nextProfiles: LLMAPIProfile[]) => {
    saveSettings({
      llm_config: {
        api_profiles: nextProfiles
      }
    })
  }

  const handleSetApiProfile = (profileId: string, nextProfile: LLMAPIProfile) => {
    saveProfiles(upsertProfile(profiles, profileId, nextProfile))
  }

  const handleDeleteApiProfile = (profileId: string) => {
    saveProfiles(profiles.filter((profile) => profile.id !== profileId))
  }

  const handleAddApiProfile = () => {
    saveProfiles([...profiles, createAgentSettingsProfile()])
  }

  const handleCloneApiProfile = (profile: LLMAPIProfile) => {
    saveProfiles([
      ...profiles,
      {
        ...stripExternalAuthProfile(profile),
        id: crypto.randomUUID(),
        api_key: '',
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

const getApiProfileStatus = (profile: LLMAPIProfile): SettingStatus => {
  if (retiredProfileKind(profile)) return 'error'
  return isRunnableProfile(profile) ? 'ok' : 'warning'
}

type ApiProfileRowProps = {
  expanded: boolean
  onToggle: () => void
  onClone: (profile: LLMAPIProfile) => void
  onDelete: (profileId: string) => void
  onReplaceProfiles: (nextProfiles: LLMAPIProfile[]) => void
  onUpdate: (profileId: string, nextProfile: LLMAPIProfile) => void
  profile: LLMAPIProfile
  profiles: LLMAPIProfile[]
  isChineseUi: boolean
  t: TFunction<'translation'>
}

/** One model profile: a compact row that expands into its editor. */
const ApiProfileRow: React.FC<ApiProfileRowProps> = ({
  expanded,
  onToggle,
  onClone,
  onDelete,
  onReplaceProfiles,
  onUpdate,
  profile,
  profiles,
  isChineseUi,
  t
}) => {
  const { notifyWarning } = useMessage()
  const copy = (chinese: string, english: string) => (isChineseUi ? chinese : english)
  const explicitCustomProfileCallType =
    profile.call_type && profile.call_type !== 'api' ? profile.call_type : undefined
  const profileCallType: ProfileCallTypeSelectValue =
    explicitCustomProfileCallType ?? resolveProfileCallType(profile)
  const effectiveDeployment = resolveProfileDeployment(profile)
  const effectiveProvider =
    resolveProfileProvider(profile) || getDefaultProviderForDeployment(effectiveDeployment)
  const hasImageOnlyRoute = isImageOnlyChatProfile({ ...profile, model_use: undefined })
  const isImageOnlyProfile = isImageOnlyChatProfile(profile)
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
  const baseUi = {
    showModelNameInput: true,
    showApiKeyInput: effectiveProvider !== 'ollama',
    showBackupKeys: effectiveDeployment === 'cloud' && effectiveProvider !== 'ollama',
    showBaseUrlInput: true,
    baseUrlPlaceholder: getSuggestedBaseUrl(effectiveProvider, effectiveDeployment),
    apiKeyLabel:
      effectiveDeployment === 'local'
        ? copy('API 密钥（可选）', 'API Key (Optional)')
        : copy('API 密钥', t('llm.api_key')),
    apiKeyPlaceholder:
      effectiveProvider === 'ollama'
        ? copy('Ollama 本地服务无需密钥', 'No API key needed for Ollama')
        : effectiveDeployment === 'local'
          ? copy('本地服务如无鉴权可留空', 'Optional for local servers without auth')
          : isChineseUi
            ? '请输入 API 密钥'
            : t('llm.api_key_placeholder'),
    modelNameLabel: copy('模型名称', t('llm.model_name')),
    modelNamePlaceholder:
      effectiveProvider === 'ollama'
        ? usesVisualCapabilities
          ? 'qwen2.5vl:7b'
          : 'llama3.2'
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
  const showBackupKeys = profileUi.showBackupKeys ?? baseUi.showBackupKeys
  const showBaseUrlInput = profileUi.showBaseUrlInput ?? baseUi.showBaseUrlInput
  const baseUrlPlaceholder = profileUi.baseUrlPlaceholder ?? baseUi.baseUrlPlaceholder
  // A sub2api/newapi profile is just a Base URL and an API key, with no call type row. A
  // profile on another type keeps the row so it can be switched over.
  const isAgentEndpointProfile = profileCallType === AGENT_CALL_TYPE
  const apiKeyLabel = isAgentEndpointProfile
    ? 'API Key'
    : (profileUi.apiKeyLabel ?? baseUi.apiKeyLabel)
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
    { label: copy('图像生成', 'Image Generation'), value: 'image' }
  ].filter((option) => !hasImageOnlyRoute || option.value === 'image')
  const builtInCallTypeOptions = [{ label: copy('API模型', 'API Model'), value: 'api' }]
  const allCallTypeOptions = buildRendererAgentApiProfileCallTypeOptions(
    { baseOptions: builtInCallTypeOptions, isChineseUi, profile },
    () => builtInCallTypeOptions
  )
  // Only sub2api/newapi is offered, plus a profile's other current type so the select is not
  // blank and can be switched over (a retired type is still never offered).
  const callTypeOptions = [
    { label: AGENT_CALL_TYPE_LABEL, value: AGENT_CALL_TYPE },
    ...allCallTypeOptions.filter(
      (option) => option.value !== AGENT_CALL_TYPE && option.value === profileCallType
    )
  ]
  const latestProfileRef = React.useRef(profile)

  React.useEffect(() => {
    latestProfileRef.current = profile
  }, [profile])

  const updateProfile = React.useCallback(
    (nextProfile: LLMAPIProfile) => {
      const explicitNextCustomCallType =
        nextProfile.call_type && nextProfile.call_type !== 'api' ? nextProfile.call_type : undefined
      const nextCallType = explicitNextCustomCallType ?? resolveProfileCallType(nextProfile)
      if (nextCallType !== 'api') {
        const extensionProfile = applyRendererAgentApiProfileCallType(
          { profile: nextProfile, callType: nextCallType },
          () => nextProfile
        )
        latestProfileRef.current = extensionProfile
        onUpdate(profile.id, extensionProfile)
        return
      }

      const preserveLegacyOllamaOverride =
        profile.provider === 'ollama' || nextProfile.provider === 'ollama'
      const nextBaseUrl = nextProfile.base_url || ''
      const inferredLocal = isOllamaUrl(nextBaseUrl) || isLocalBaseUrl(nextBaseUrl)
      const normalizedProfile = stripExternalAuthProfile(nextProfile)

      const updatedProfile: LLMAPIProfile = {
        ...normalizedProfile,
        call_type: undefined,
        provider: DEFAULT_PROVIDER_OPTION,
        deployment: undefined,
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
      if (isImageOnlyChatProfile(nextProfile)) {
        notifyWarning(t('llm.image_model_selected_automatically'))
        resetModelNameInput()
        return
      }
      updateProfile(nextProfile)
    },
    [notifyWarning, profile, t, updateProfile]
  )

  const cloneLabel = copy('复制', 'Clone')
  const retired = Boolean(retiredProfileKind(profile))
  const status = getApiProfileStatus(profile)
  const statusLabel =
    status === 'ok'
      ? t('settings.common.status_ok')
      : status === 'error'
        ? t('settings.common.status_unavailable')
        : t('settings.common.status_incomplete')
  const rowTitle = isImageOnlyProfile
    ? t('llm.image_service_profile_title')
    : profile.model_name?.trim() || t('llm.unnamed_profile')
  const callTypeLabel =
    callTypeOptions.find((option) => option.value === profileCallType)?.label ??
    String(profileCallType)
  const capabilityLabel =
    modelUseSelectValue === DEFAULT_MODEL_USE_OPTION
      ? undefined
      : modelUseOptions.find((option) => option.value === modelUseSelectValue)?.label
  const capabilityHint = isImageOnlyProfile
    ? t('llm.image_service_not_chat_model')
    : effectiveModelUse === 'ocr'
      ? t('llm.ocr_capability_hint')
      : undefined
  const cardExtra = renderRendererAgentApiProfileCardExtra({
    callTypeOptions,
    expanded,
    isChineseUi,
    onChangeCallType: handleCallTypeChange,
    onClone,
    onDelete,
    onReplaceProfiles,
    onUpdate,
    profile,
    profiles
  })

  return (
    <SettingListItem
      title={rowTitle}
      meta={[isAgentEndpointProfile ? undefined : callTypeLabel, capabilityLabel]
        .filter(Boolean)
        .join(' · ')}
      status={status}
      statusLabel={statusLabel}
      expanded={expanded}
      onToggle={onToggle}
      // Collapsing must not cut short work in the editor, such as a Codex sign-in.
      keepMounted
      actions={
        <>
          <Tooltip title={cloneLabel} arrow>
            <IconButton size="small" aria-label={cloneLabel} onClick={() => onClone(profile)}>
              <ContentCopyIcon sx={{ fontSize: 17 }} />
            </IconButton>
          </Tooltip>
          <ConfirmDeleteButton
            label={t('llm.delete_profile')}
            message={t('llm.delete_profile_confirm', { name: rowTitle })}
            onConfirm={() => onDelete(profile.id)}
          />
        </>
      }
    >
      {retired ? <Alert severity="warning">{t('llm.retired_provider_notice')}</Alert> : null}
      {isAgentEndpointProfile ? null : (
        <SettingSelectRow
          label={copy('调用类型', 'Call Type')}
          // There is no capability row; keep its explanation for image/OCR profiles.
          hint={capabilityHint}
          value={profileCallType}
          onChange={(value) => handleCallTypeChange(value as ProfileCallTypeSelectValue)}
          items={callTypeOptions}
        />
      )}
      {showModelNameInput && (
        <SettingTextRow
          key={modelNameRevision}
          label={modelNameLabel}
          value={profile.model_name}
          onChange={commitModelName}
          placeholder={modelNamePlaceholder}
        />
      )}
      {cardExtra ? <Box sx={{ '&:not(:empty)': { py: 1 } }}>{cardExtra}</Box> : null}
      {showBaseUrlInput && (
        <SettingTextRow
          label={isAgentEndpointProfile ? 'Base URL' : copy('API 地址', t('llm.base_url'))}
          // With no call type row, the image/OCR explanation moves here.
          hint={isAgentEndpointProfile ? capabilityHint : undefined}
          value={profile.base_url}
          onChange={(value) => updateProfile({ ...latestProfileRef.current, base_url: value })}
          placeholder={baseUrlPlaceholder}
          updateMode="change"
        />
      )}
      {showApiKeyInput && (
        <SettingTextRow
          label={apiKeyLabel}
          value={profile.api_key}
          onChange={(value) =>
            updateProfile({
              ...stripExternalAuthProfile(latestProfileRef.current),
              api_key: value
            })
          }
          placeholder={apiKeyPlaceholder}
          updateMode="change"
        />
      )}
      {showBackupKeys && (
        <SettingAdvanced>
          {(profile.backup_api_keys || []).map((backupKey, index) => (
            <SettingTextRow
              key={`${profile.id}-backup-${index}`}
              label={`${t('llm.backup_key')} ${index + 1}`}
              value={backupKey}
              onChange={(value) => {
                const nextBackupKeys = [...(profile.backup_api_keys || [])]
                nextBackupKeys[index] = value
                updateProfile({ ...profile, backup_api_keys: nextBackupKeys })
              }}
              placeholder={t('llm.api_key_placeholder')}
              action={
                <ConfirmDeleteButton
                  label={t('settings.common.delete')}
                  onConfirm={() => {
                    const nextBackupKeys = (profile.backup_api_keys || []).filter(
                      (_, i) => i !== index
                    )
                    updateProfile({
                      ...profile,
                      backup_api_keys: nextBackupKeys.length > 0 ? nextBackupKeys : undefined
                    })
                  }}
                />
              }
            />
          ))}
          <Box sx={{ py: 0.75 }}>
            <SettingAddButton
              onClick={() =>
                updateProfile({
                  ...profile,
                  backup_api_keys: [...(profile.backup_api_keys || []), '']
                })
              }
            >
              {copy('添加备用密钥', t('llm.add_backup_key'))}
            </SettingAddButton>
          </Box>
        </SettingAdvanced>
      )}
    </SettingListItem>
  )
}

type ApiProfilesSectionProps = {
  action?: React.ReactNode
  /** One short line under the section title. */
  hint?: React.ReactNode
  /** Shown instead of the list when there are no profiles. */
  emptyText?: React.ReactNode
  onAdd: () => void
  onClone: (profile: LLMAPIProfile) => void
  onDelete: (profileId: string) => void
  onReplaceProfiles: (nextProfiles: LLMAPIProfile[]) => void
  onUpdate: (profileId: string, nextProfile: LLMAPIProfile) => void
  profiles: LLMAPIProfile[]
  isChineseUi: boolean
  t: TFunction<'translation'>
  title?: string
}

/**
 * The model profile list: one compact row per profile and one expanded editor at a time.
 * A single profile starts expanded, and a profile just added or cloned opens.
 */
export const ApiProfilesSection: React.FC<ApiProfilesSectionProps> = ({
  action,
  hint,
  emptyText,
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
  const [expandedId, setExpandedId] = React.useState<string | null>(() =>
    profiles.length === 1 ? profiles[0].id : null
  )
  const knownIdsRef = React.useRef(new Set(profiles.map((profile) => profile.id)))
  const openNextAddedRef = React.useRef(false)

  React.useEffect(() => {
    const added = profiles.find((profile) => !knownIdsRef.current.has(profile.id))
    if (added && openNextAddedRef.current) {
      openNextAddedRef.current = false
      setExpandedId(added.id)
    }
    knownIdsRef.current = new Set(profiles.map((profile) => profile.id))
  }, [profiles])

  const handleAdd = () => {
    openNextAddedRef.current = true
    onAdd()
  }

  const handleClone = (profile: LLMAPIProfile) => {
    openNextAddedRef.current = true
    onClone(profile)
  }

  return (
    <SettingSection
      title={title || t('llm.models_section_title')}
      hint={hint}
      action={
        <>
          {action}
          <SettingAddButton onClick={handleAdd}>
            {isChineseUi ? '添加配置' : t('llm.add_api_profile')}
          </SettingAddButton>
        </>
      }
    >
      {profiles.length === 0 ? (
        <Typography sx={{ py: 1.5, fontSize: 13, color: 'text.secondary' }}>
          {emptyText ?? t('llm.no_profiles')}
        </Typography>
      ) : (
        profiles.map((profile) => (
          <ApiProfileRow
            key={profile.id}
            expanded={expandedId === profile.id}
            onToggle={() =>
              setExpandedId((current) => (current === profile.id ? null : profile.id))
            }
            onClone={handleClone}
            onDelete={onDelete}
            onReplaceProfiles={onReplaceProfiles}
            onUpdate={onUpdate}
            profile={profile}
            profiles={profiles}
            isChineseUi={isChineseUi}
            t={t}
          />
        ))
      )}
    </SettingSection>
  )
}

const PanelLLM: React.FC<PanelProps> = ({ settingsValue, saveSettings, onSelectTab }) => {
  const { t, i18n } = useTranslation()
  const isChineseUi = i18n.language?.toLowerCase().startsWith('zh')
  const apiProfiles = settingsValue.llm_config.api_profiles
  const {
    handleSetApiProfile,
    handleDeleteApiProfile,
    handleAddApiProfile,
    handleCloneApiProfile,
    handleReplaceApiProfiles
  } = useApiProfiles(apiProfiles, saveSettings)

  return (
    <Box sx={{ p: 3 }}>
      {settingsValue.use_remote_llm ? (
        <Alert
          severity="info"
          action={
            onSelectTab ? (
              <Button size="small" color="inherit" onClick={() => onSelectTab('environment')}>
                {t('llm.remote_mode_open_environment')}
              </Button>
            ) : undefined
          }
        >
          {t('llm.remote_mode_notice')}
        </Alert>
      ) : (
        <ApiProfilesSection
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
