import React, { useId } from 'react'
import { TextField } from '@mui/material'
import { useTranslation } from 'react-i18next'
import type { PanelProps } from '../PanelProps'
import { SettingGroupLabel, SettingRow, SettingSwitchRow } from './SettingRow'

/** HTML app and general shell opt-ins. Each switch carries its own warning as a hint. */
export default function AgentShellSettings({ settingsValue, saveSettings }: PanelProps) {
  const { t } = useTranslation()
  const kindId = useId()
  const executableId = useId()
  const current = settingsValue.project_trace_config
  const update = (patch: Partial<typeof current>) =>
    saveSettings({ project_trace_config: { ...current, ...patch } })

  return (
    <>
      <SettingGroupLabel>{t('environment.agent_html.title')}</SettingGroupLabel>
      <SettingSwitchRow
        label={t('environment.agent_html.enable')}
        hint={t('environment.agent_html.warning')}
        checked={current.enable_agent_html_apps === true}
        onChange={(enabled) => update({ enable_agent_html_apps: enabled })}
      />
      <SettingSwitchRow
        label={t('environment.agent_html.save_enable')}
        hint={t('environment.agent_html.save_warning')}
        checked={current.enable_agent_html_save === true}
        onChange={(enabled) => update({ enable_agent_html_save: enabled })}
      />

      <SettingGroupLabel>{t('environment.agent_shell.title')}</SettingGroupLabel>
      <SettingSwitchRow
        label={t('environment.agent_shell.enable')}
        hint={t('environment.agent_shell.warning')}
        checked={current.enable_agent_shell === true}
        onChange={(enabled) => update({ enable_agent_shell: enabled })}
      />
      <SettingRow label={t('environment.agent_shell.kind')} htmlFor={kindId}>
        <TextField
          id={kindId}
          select
          size="small"
          fullWidth
          value={current.agent_shell_kind ?? 'powershell'}
          slotProps={{ select: { native: true } }}
          onChange={(event) => {
            const kind = event.target.value
            if (kind === 'bash' || kind === 'powershell') update({ agent_shell_kind: kind })
          }}
        >
          <option value="powershell">PowerShell</option>
          <option value="bash">Bash</option>
        </TextField>
      </SettingRow>
      <SettingRow
        label={t('environment.agent_shell.executable')}
        hint={t('environment.agent_shell.path_help')}
        htmlFor={executableId}
      >
        <TextField
          id={executableId}
          size="small"
          fullWidth
          value={current.agent_shell_executable ?? ''}
          slotProps={{ htmlInput: { maxLength: 1024 } }}
          onChange={(event) => update({ agent_shell_executable: event.target.value })}
        />
      </SettingRow>
    </>
  )
}
