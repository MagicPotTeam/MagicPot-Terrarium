import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { api } from '@renderer/utils/windowUtils'
import type { PanelProps } from '../PanelProps'
import { SettingGroupLabel, SettingSwitchRow } from './SettingRow'

/**
 * The KohakuTerrarium trial switch. Who follows the default (never chose, or still has what the
 * default last set, see agent_kohakuterrarium_default) gets it decided at every startup: on with
 * the panel installed and no remote model on. One turn of this switch is the user's own choice
 * from then on: the record beside it is written unequal to the switch, which merging cannot
 * undo, so the default never changes it again. The page asks which panel the app was packed
 * with, as the two have different limits: files are looked up, no process starts.
 */
export default function AgentKohakuTerrariumSettings({ settingsValue, saveSettings }: PanelProps) {
  const { t } = useTranslation()
  const current = settingsValue.project_trace_config
  // The text of the old panel until the answer says that the new one is there.
  const [newPanel, setNewPanel] = useState(false)
  useEffect(() => {
    let mounted = true
    Promise.resolve()
      .then(() => api().svcKtPanel.status({}))
      .then((status) => {
        if (mounted) setNewPanel(status.newPanel === true)
      })
      .catch(() => undefined)
    return () => {
      mounted = false
    }
  }, [])
  return (
    <>
      <SettingGroupLabel>{t('environment.agent_kt.title')}</SettingGroupLabel>
      <SettingSwitchRow
        label={t('environment.agent_kt.enable')}
        hint={t(
          newPanel ? 'environment.agent_kt.warning_new_panel' : 'environment.agent_kt.warning'
        )}
        checked={current.enable_agent_kohakuterrarium === true}
        onChange={(enabled) =>
          saveSettings({
            project_trace_config: {
              ...current,
              enable_agent_kohakuterrarium: enabled,
              // Unequal to the switch on purpose: that marks the switch as the user's choice.
              agent_kohakuterrarium_default: !enabled
            }
          })
        }
      />
    </>
  )
}
