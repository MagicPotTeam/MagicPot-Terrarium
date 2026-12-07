/* eslint-disable no-control-regex -- Refuse control bytes before a path can be registered. */
import React, { useEffect, useRef, useState } from 'react'
import { Box, Button } from '@mui/material'
import { useTranslation } from 'react-i18next'
import type { ProceduralSkillPackage } from '@shared/api/agentThreadSkill'
import type { PanelProps } from '../PanelProps'
import {
  SettingActionBar,
  SettingGroupLabel,
  SettingPathRow,
  SettingSwitchRow,
  SettingTextRow
} from './SettingRow'
import { SettingAddButton, SettingListItem } from './SettingListItem'
import { dividedSx, SETTING_DIVIDED_CLASS, useSettingsPalette } from './settingsStyle'

const validDirectory = (value: string) =>
  value.length <= 1024 &&
  !/[\u0000-\u001f\u007f]/.test(value) &&
  !/^[\\/]{2}/.test(value) &&
  (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/'))

const validProjectId = (value?: string) => !value || /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)

/** Registry edits only. No scan, download, copy or script execution on Save. */
export default function AgentSkillPackagesSettings({ settingsValue, saveSettings }: PanelProps) {
  const { t } = useTranslation()
  const palette = useSettingsPalette()
  const configured = settingsValue.llm_config.proceduralSkillPackages
  const [draft, setDraft] = useState<ProceduralSkillPackage[]>(() =>
    structuredClone(configured ?? [])
  )
  const [saved, setSaved] = useState(false)
  const live = useRef(true)
  const lock = useRef(false)
  const generation = useRef(0)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      generation.current++
    }
  }, [])

  useEffect(() => {
    setDraft(structuredClone(configured ?? []))
    setSaved(false)
  }, [configured])

  const valid =
    draft.length <= 16 &&
    draft.every(
      (item) =>
        item.directory.length <= 1024 &&
        (!item.enabled || validDirectory(item.directory)) &&
        validProjectId(item.projectId) &&
        (item.source === undefined || ['directory', 'manifest'].includes(item.source))
    )

  const save = async () => {
    if (!valid || lock.current) return
    const owned = ++generation.current
    lock.current = true
    setBusy(true)
    setFailed(false)
    setSaved(false)
    try {
      await saveSettings({ llm_config: { proceduralSkillPackages: structuredClone(draft) } })
      if (live.current && owned === generation.current) setSaved(true)
    } catch {
      if (live.current && owned === generation.current) setFailed(true)
    } finally {
      lock.current = false
      if (live.current && owned === generation.current) setBusy(false)
    }
  }

  const update = (id: string, patch: Partial<ProceduralSkillPackage>) => {
    setSaved(false)
    setDraft((old) => old.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }

  const footerMessage = failed
    ? t('environment.agent_skill_packages.failed')
    : !valid
      ? t('environment.agent_skill_packages.invalid')
      : saved
        ? t('environment.agent_skill_packages.submitted')
        : undefined

  return (
    <>
      <SettingGroupLabel hint={t('environment.agent_skill_packages.notice')}>
        {t('environment.agent_skill_packages.title')}
      </SettingGroupLabel>
      <Box
        component="fieldset"
        disabled={busy}
        className={SETTING_DIVIDED_CLASS}
        sx={{ ...dividedSx(palette.line), border: 0, p: 0, m: 0, minWidth: 0 }}
      >
        {draft.map((item) => {
          const directoryInvalid = item.enabled && !validDirectory(item.directory)
          const isManifest = item.source === 'manifest'
          return (
            <SettingListItem
              key={item.id}
              title={item.id}
              meta={item.directory || undefined}
              status={
                directoryInvalid || !validProjectId(item.projectId)
                  ? 'error'
                  : item.enabled
                    ? 'ok'
                    : 'idle'
              }
              actions={
                <Button
                  size="small"
                  color="inherit"
                  onClick={() => {
                    setSaved(false)
                    setDraft((old) => old.filter((other) => other.id !== item.id))
                  }}
                >
                  {t('environment.agent_skill_packages.remove')}
                </Button>
              }
            >
              <SettingSwitchRow
                label={t('environment.agent_skill_packages.enable')}
                checked={item.enabled}
                onChange={(enabled) => update(item.id, { enabled })}
              />
              <SettingSwitchRow
                label={t('environment.agent_skill_packages.manifest')}
                hint={isManifest ? t('environment.agent_skill_packages.manifest_help') : undefined}
                checked={isManifest}
                onChange={(manifest) =>
                  update(item.id, { source: manifest ? 'manifest' : 'directory', enabled: false })
                }
              />
              <SettingPathRow
                label={t('environment.agent_skill_packages.directory')}
                hint={t('environment.agent_skill_packages.directory_help')}
                pathType="directory"
                updateMode="change"
                value={item.directory}
                onChange={(directory) => update(item.id, { directory })}
                errorText={
                  directoryInvalid ? t('environment.agent_skill_packages.invalid') : undefined
                }
              />
              <SettingTextRow
                label={t('environment.agent_skill_packages.project')}
                hint={t('environment.agent_skill_packages.project_help')}
                updateMode="change"
                maxLength={128}
                value={item.projectId ?? ''}
                onChange={(projectId) => update(item.id, { projectId })}
              />
            </SettingListItem>
          )
        })}
        <SettingActionBar tone={failed || !valid ? 'error' : 'info'} message={footerMessage}>
          <SettingAddButton
            disabled={draft.length >= 16}
            onClick={() => {
              setSaved(false)
              setDraft((old) => [
                ...old,
                { id: crypto.randomUUID(), directory: '', enabled: false }
              ])
            }}
          >
            {t('environment.agent_skill_packages.add')}
          </SettingAddButton>
          <Button size="small" disabled={!valid || busy} onClick={() => void save()}>
            {t('environment.agent_skill_packages.save')}
          </Button>
        </SettingActionBar>
      </Box>
    </>
  )
}
