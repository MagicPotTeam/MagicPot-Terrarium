import React from 'react'
import { Alert, Box } from '@mui/material'
import SettingSection from './components/SettingSection'
import SettingAdvanced from './components/SettingAdvanced'
import {
  SettingGroupLabel,
  SettingSelectRow,
  SettingSwitchRow,
  SettingTextRow
} from './components/SettingRow'
import { PanelProps } from './PanelProps'
import { useTranslation } from 'react-i18next'
import {
  getApiProfileLabels,
  getQAppApiProfiles,
  isVisionCapableApiProfile
} from '@shared/config/apiProfileSelectors'
import { getQAppPromptSettings } from '../QuickAppPage/QAppExecutePanel/qAppExecuteInputs/qAppPromptSettings'

const PanelPlugin: React.FC<PanelProps> = ({ settingsValue, saveSettings }: PanelProps) => {
  const { t } = useTranslation()
  const isRemote = Boolean(settingsValue.use_remote_llm)
  // Quick Apps use the Agent thread profiles (Settings -> Agent); older plugin profiles join them on load.
  const qAppProfiles = React.useMemo(() => {
    const profiles = getQAppApiProfiles(settingsValue)
    const labels = getApiProfileLabels(profiles)
    return profiles.map((profile, index) => ({ profile, label: labels[index] }))
  }, [settingsValue])

  const defaultProfileLabel = t('quickapp_api.default_profile')

  const apiProfileOptions = React.useMemo(() => {
    const options = qAppProfiles.map(({ profile, label }) => ({ label, value: profile.id }))
    return [{ label: defaultProfileLabel, value: '' }, ...options]
  }, [defaultProfileLabel, qAppProfiles])

  const visionProfileOptions = React.useMemo(() => {
    const options = qAppProfiles
      .filter(({ profile }) => isVisionCapableApiProfile(profile))
      .map(({ profile, label }) => ({ label, value: profile.id }))
    return [{ label: defaultProfileLabel, value: '' }, ...options]
  }, [defaultProfileLabel, qAppProfiles])

  // A saved id that no longer names an Agent profile runs with the default model, so show that.
  const selectedOptionValue = (options: Array<{ value: string }>, id?: string): string =>
    id && options.some((option) => option.value === id) ? id : ''

  const qAppPromptSettings = React.useMemo(
    () => getQAppPromptSettings(settingsValue),
    [settingsValue]
  )

  return (
    <Box sx={{ p: 3 }}>
      {isRemote ? (
        <Alert severity="info" sx={{ mb: 3 }}>
          {t('quickapp_api.remote_mode_notice')}
        </Alert>
      ) : null}

      <SettingSection title={t('quickapp_api.prompt_title')}>
        <SettingSwitchRow
          label={t('quickapp_api.use_prompt_translation')}
          checked={qAppPromptSettings.usePromptTranslation}
          onChange={(v) => saveSettings({ plugin_config: { usePromptTranslation: v } })}
        />
        {!isRemote ? (
          <SettingSelectRow
            label={t('quickapp_api.translation_model')}
            value={selectedOptionValue(
              apiProfileOptions,
              qAppPromptSettings.promptTranslationProfileId
            )}
            disabled={!qAppPromptSettings.usePromptTranslation}
            onChange={(v) => saveSettings({ plugin_config: { promptTranslationProfileId: v } })}
            items={apiProfileOptions}
          />
        ) : null}
        <SettingSwitchRow
          label={t('quickapp_api.use_image_interrogation')}
          checked={qAppPromptSettings.useImageInterrogation}
          onChange={(v) => saveSettings({ plugin_config: { useImageInterrogation: v } })}
        />
        {!isRemote ? (
          <SettingSelectRow
            label={t('quickapp_api.interrogation_model')}
            hint={t('quickapp_api.interrogation_info_line3')}
            value={selectedOptionValue(
              visionProfileOptions,
              qAppPromptSettings.imageInterrogationProfileId
            )}
            disabled={!qAppPromptSettings.useImageInterrogation}
            onChange={(v) => saveSettings({ plugin_config: { imageInterrogationProfileId: v } })}
            items={visionProfileOptions}
          />
        ) : null}
        {!isRemote ? (
          <SettingAdvanced>
            <SettingGroupLabel>{t('quickapp_api.translation_group')}</SettingGroupLabel>
            <SettingTextRow
              multiline
              rows={4}
              label={t('quickapp_api.prompt_translation_system_prompt')}
              value={qAppPromptSettings.promptTranslationSystemPrompt}
              onChange={(v) =>
                saveSettings({ plugin_config: { promptTranslationSystemPrompt: v } })
              }
            />
            <SettingTextRow
              multiline
              rows={3}
              label={t('quickapp_api.prompt_translation_user_prompt')}
              hint={t('quickapp_api.translation_info_line3')}
              value={qAppPromptSettings.promptTranslationUserPrompt}
              onChange={(v) => saveSettings({ plugin_config: { promptTranslationUserPrompt: v } })}
            />
            <SettingGroupLabel>{t('quickapp_api.interrogation_group')}</SettingGroupLabel>
            <SettingTextRow
              multiline
              rows={4}
              label={t('quickapp_api.image_interrogation_system_prompt')}
              value={qAppPromptSettings.imageInterrogationSystemPrompt}
              onChange={(v) =>
                saveSettings({ plugin_config: { imageInterrogationSystemPrompt: v } })
              }
              placeholder={t('quickapp_api.image_interrogation_system_prompt_placeholder')}
            />
            <SettingTextRow
              multiline
              rows={3}
              label={t('quickapp_api.image_interrogation_user_prompt')}
              value={qAppPromptSettings.imageInterrogationUserPrompt}
              onChange={(v) => saveSettings({ plugin_config: { imageInterrogationUserPrompt: v } })}
              placeholder={t('quickapp_api.image_interrogation_user_prompt_placeholder')}
            />
          </SettingAdvanced>
        ) : null}
      </SettingSection>
    </Box>
  )
}

export default PanelPlugin
