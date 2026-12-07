import React, { useEffect, useRef, useState } from 'react'
import { Box, Button } from '@mui/material'
import { useTranslation } from 'react-i18next'
import type { PanelProps } from '../PanelProps'
import { SettingActionBar, SettingGroupLabel, SettingSwitchRow } from './SettingRow'
import { dividedSx, SETTING_DIVIDED_CLASS, useSettingsPalette } from './settingsStyle'

/** Independent disclosure opt-ins. A registry enable alone never turns these on. */
export default function AgentSkillContextSettings({ settingsValue, saveSettings }: PanelProps) {
  const { t } = useTranslation()
  const palette = useSettingsPalette()
  const configured = settingsValue.llm_config.proceduralSkillContext
  const [index, setIndex] = useState(configured?.index === true)
  const [paths, setPaths] = useState(configured?.paths === true)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [saved, setSaved] = useState(false)
  const lock = useRef(false)
  const live = useRef(true)

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  useEffect(() => {
    setIndex(configured?.index === true)
    setPaths(configured?.paths === true)
    setSaved(false)
  }, [configured?.index, configured?.paths])

  const save = async () => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setFailed(false)
    setSaved(false)
    try {
      await saveSettings({ llm_config: { proceduralSkillContext: { index, paths } } })
      if (live.current) setSaved(true)
    } catch {
      if (live.current) setFailed(true)
    } finally {
      lock.current = false
      if (live.current) setBusy(false)
    }
  }

  return (
    <>
      <SettingGroupLabel hint={t('environment.agent_skill_context.notice')}>
        {t('environment.agent_skill_context.title')}
      </SettingGroupLabel>
      <Box
        component="fieldset"
        disabled={busy}
        className={SETTING_DIVIDED_CLASS}
        sx={{ ...dividedSx(palette.line), border: 0, p: 0, m: 0, minWidth: 0 }}
      >
        <SettingSwitchRow
          label={t('environment.agent_skill_context.index')}
          checked={index}
          onChange={(value) => {
            setIndex(value)
            setSaved(false)
          }}
        />
        <SettingSwitchRow
          label={t('environment.agent_skill_context.paths')}
          checked={paths}
          onChange={(value) => {
            setPaths(value)
            setSaved(false)
          }}
        />
        <SettingActionBar
          tone={failed ? 'error' : 'info'}
          message={
            failed
              ? t('environment.agent_skill_context.failed')
              : saved
                ? t('environment.agent_skill_context.saved')
                : undefined
          }
        >
          <Button size="small" disabled={busy} onClick={() => void save()}>
            {t('environment.agent_skill_context.save')}
          </Button>
        </SettingActionBar>
      </Box>
    </>
  )
}
