import { useTranslation } from 'react-i18next'
import type { PanelProps } from '../PanelProps'
import { SettingGroupLabel, SettingSwitchRow } from './SettingRow'

/** KohakuTerrarium trial opt-in. Pure config, no probing or process start. */
export default function AgentKohakuTerrariumSettings({ settingsValue, saveSettings }: PanelProps) {
  const { t } = useTranslation()
  const current = settingsValue.project_trace_config
  return (
    <>
      <SettingGroupLabel>{t('environment.agent_kt.title')}</SettingGroupLabel>
      <SettingSwitchRow
        label={t('environment.agent_kt.enable')}
        hint={t('environment.agent_kt.warning')}
        checked={current.enable_agent_kohakuterrarium === true}
        onChange={(enabled) =>
          saveSettings({
            project_trace_config: { ...current, enable_agent_kohakuterrarium: enabled }
          })
        }
      />
    </>
  )
}
