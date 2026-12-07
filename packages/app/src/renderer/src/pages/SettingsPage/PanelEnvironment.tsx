/* eslint-disable react/prop-types */
// packages/app/src/renderer/src/pages/SettingsPage/PanelEnvironment.tsx
import { Alert, Box, Button, MenuItem, TextField, Typography } from '@mui/material'
import { PanelProps } from './PanelProps'
import AgentSkillContextSettings from './components/AgentSkillContextSettings'
import AgentSkillPackagesSettings from './components/AgentSkillPackagesSettings'
import AgentShellSettings from './components/AgentShellSettings'
import SettingSection from './components/SettingSection'
import SettingAdvanced from './components/SettingAdvanced'
import {
  SettingGroupLabel,
  SettingNumberRow,
  SettingPathRow,
  SettingRow,
  SettingSwitchRow,
  SettingTextRow
} from './components/SettingRow'
import {
  ConfirmDeleteButton,
  SettingAddButton,
  SettingListItem
} from './components/SettingListItem'
import { SETTING_DIVIDED_CLASS } from './components/settingsStyle'
import EnvironmentInfo from './components/EnvironmentInfo'
import DataStorageInfo from './components/DataStorageInfo'
import { ConfigUtils } from '@shared/config/configUtils'
import {
  Config,
  DEFAULT_CLIP_DIR,
  DEFAULT_CHECKPOINTS_DIR,
  DEFAULT_CONTROLNET_DIR,
  DEFAULT_DIFFUSION_MODELS_DIR,
  DEFAULT_LORA_DIR,
  DEFAULT_OUTPUT_DIR,
  DEFAULT_UNET_DIR,
  DEFAULT_UPSCALE_MODELS_DIR,
  DEFAULT_VAE_DIR,
  DEFAULT_WORKFLOW_DIR,
  type LLMProxyAccessTokenEntry
} from '@shared/config/config'
import { splitSpace } from '@shared/utils/utilFuncs'
import { FastSettingTemplate } from '@shared/api/svcHyper'
import type { LlmProxyAccessUsageSnapshot } from '@shared/api/svcState'
import { useCallback, useEffect, useId, useState, useSyncExternalStore } from 'react'
import { api } from '@renderer/utils/windowUtils'
import { useMessage } from '@renderer/hooks/useMessage'
import { DropdownButton } from '@renderer/components/DropdownButton'
import ConfirmActionPopover from '@renderer/components/ConfirmActionPopover'
import { FastSettingErrorModal } from './components/FastSettingErrorModal'
import { DeepPartial } from '@shared/utils/utilTypes'
import { useConfig } from '@renderer/hooks/useConfig'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import ComfyBatchProfileEditor, {
  ComfyBatchProfileTestButton
} from '../QuickAppPage/QAppExecutePanel/ComfyBatchProfileEditor'
import { useComfyBatchProfileProbe } from '../QuickAppPage/QAppExecutePanel/comfyBatchProfileProbe'
import {
  getComfyBatchProfileSnapshot,
  isComfyBatchProfileSnapshotLoaded,
  setComfyBatchProfileSnapshot,
  subscribeComfyBatchProfiles
} from '../QuickAppPage/QAppExecutePanel/comfyBatchProfileState'

type BilingualText = (fallbackChinese: string, fallbackEnglish: string) => string

type ProxyModeSectionProps = {
  saveSettings: PanelProps['saveSettings']
  settingsValue: PanelProps['settingsValue']
  t: TFunction<'translation'>
  text: BilingualText
}

/** Model folders under the ComfyUI folder; relative values resolve against it. */
const MODEL_DIRECTORY_FIELDS = [
  ['environment.checkpoints_label', 'checkpoints_dir'],
  ['environment.clip_label', 'clip_dir'],
  ['environment.vae_label', 'vae_dir'],
  ['environment.lora_label', 'lora_dir'],
  ['environment.controlnet_label', 'controlnet_dir'],
  ['environment.diffusion_models_label', 'diffusion_models_dir'],
  ['environment.unet_label', 'unet_dir'],
  ['environment.upscale_models_label', 'upscale_models_dir'],
  ['environment.output_label', 'output_dir'],
  ['environment.workflow_label', 'workflow_dir']
] as const

const createProxyAccessTokenId = (): string =>
  globalThis.crypto?.randomUUID?.() ||
  `proxy-token-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const buildProxyAccessTokenScope = (label: string, index: number): string => {
  const normalized = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return normalized || `user-${index + 1}`
}

const getLocalProxyAccessTokens = (config: Config): LLMProxyAccessTokenEntry[] => {
  const configuredEntries = Array.isArray(config.local_llm_server_config?.access_tokens)
    ? config.local_llm_server_config.access_tokens
    : []

  if (configuredEntries.length > 0) {
    return configuredEntries
  }

  const legacyToken = config.local_llm_server_config?.access_token?.trim() || ''
  return legacyToken
    ? [
        {
          id: 'default',
          label: 'Default',
          token: legacyToken,
          resource_scope: 'default'
        }
      ]
    : []
}

const getLocalProxyCorsOrigins = (config: Config): string[] =>
  Array.isArray(config.local_llm_server_config?.cors_allowed_origins)
    ? config.local_llm_server_config.cors_allowed_origins
    : []

const parseLocalProxyCorsOrigins = (value: string): string[] => [
  ...new Set(
    value
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean)
  )
]

const getDefaultProxyAccessTokenIndex = (
  entry: Pick<LLMProxyAccessTokenEntry, 'resource_scope'>,
  index: number
): number => {
  const match = entry.resource_scope?.match(/^user-(\d+)$/)
  const parsed = match ? Number.parseInt(match[1] || '', 10) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : index + 1
}

const getDisplayProxyAccessTokenLabel = (
  entry: Pick<LLMProxyAccessTokenEntry, 'label' | 'resource_scope'>,
  index: number,
  text: (fallbackChinese: string, fallbackEnglish: string) => string
): string => {
  const label = entry.label?.trim() || ''
  const tokenIndex = getDefaultProxyAccessTokenIndex(entry, index)
  const defaultLabel = text(`用户 ${tokenIndex}`, `User ${tokenIndex}`)
  if (!label) {
    return defaultLabel
  }

  const canonicalLabelPattern = new RegExp(`^(?:用户|User)\\s*${tokenIndex}$`, 'u')
  if (canonicalLabelPattern.test(label)) {
    return defaultLabel
  }

  const looksLikeLegacyGeneratedGarble =
    entry.resource_scope === `user-${tokenIndex}` &&
    label.length <= 8 &&
    label.endsWith(String(tokenIndex))
  return looksLikeLegacyGeneratedGarble ? defaultLabel : label
}

const formatProxyUsageTime = (timestamp?: number): string => {
  if (!timestamp) {
    return 'Never'
  }
  return new Intl.DateTimeFormat(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(timestamp))
}

const formatProxyUsageBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }

  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }

  return `${value >= 10 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`
}

type ProxyUsagePanelProps = {
  accessTokens: LLMProxyAccessTokenEntry[]
  serverConfig: Config['local_llm_server_config']
  text: BilingualText
}

/** Per-token proxy usage. Mounted only while its disclosure is open, so it fetches on demand. */
const ProxyUsagePanel: React.FC<ProxyUsagePanelProps> = ({ accessTokens, serverConfig, text }) => {
  const { notifyWarning } = useMessage()
  const [usageState, setUsageState] = useState<{
    running: boolean
    port?: number
    usage: LlmProxyAccessUsageSnapshot[]
  }>({ running: false, usage: [] })
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(
    async (silent = false) => {
      setLoading(true)
      try {
        const response = await api().svcState.getLlmProxyAccessUsage({})
        setUsageState(response)
      } catch (error) {
        console.warn('[PanelEnvironment] Failed to load proxy access usage:', error)
        if (!silent) {
          notifyWarning(text('无法获取代理使用统计', 'Failed to load proxy usage statistics'))
        }
      } finally {
        setLoading(false)
      }
    },
    [notifyWarning, text]
  )

  useEffect(() => {
    void refresh(true)
  }, [refresh, serverConfig])

  const usageByTokenId = new Map(usageState.usage.map((entry) => [entry.tokenId, entry]))
  const port = usageState.port || 3721

  return (
    <>
      <SettingRow
        label={
          usageState.running
            ? text(
                `当前已启用本次运行统计，端口 ${port}`,
                `Live session stats are available on port ${port}`
              )
            : text(
                '代理服务当前未运行，因此这里只显示已持久化的资源统计。',
                'The proxy server is not running, so only persisted resource stats are shown.'
              )
        }
        controlWidth="auto"
      >
        <Button size="small" onClick={() => void refresh()} disabled={loading}>
          {text('刷新统计', 'Refresh Stats')}
        </Button>
      </SettingRow>
      {accessTokens.length > 0 ? (
        accessTokens.map((entry, index) => {
          const usage = usageByTokenId.get(entry.id)
          const displayLabel = getDisplayProxyAccessTokenLabel(entry, index, text)
          const counts = [
            `${text('请求数', 'Requests')} ${usage?.requestCount || 0}`,
            `${text('聊天', 'Chat')} ${usage?.chatRequestCount || 0}`,
            `OpenAI ${usage?.openAiRequestCount || 0}`,
            `QApp ${(usage?.quickAppListRequestCount || 0) + (usage?.quickAppGetRequestCount || 0)}`,
            `${text('下载数', 'Downloads')} ${usage?.mediaDownloadCount || 0}`,
            `${text('生成资源', 'Generated Media')} ${usage?.generatedMediaCount || 0}`,
            `${text('已存资源', 'Stored Media')} ${usage?.storedMediaCount || 0}`,
            `${text('已存大小', 'Stored Size')} ${formatProxyUsageBytes(usage?.storedMediaBytes || 0)}`
          ]
          return (
            <SettingRow
              key={`usage-${entry.id}`}
              label={displayLabel || entry.id}
              hint={counts.join(' · ')}
              controlWidth="auto"
            >
              <Typography sx={{ fontSize: 12, color: 'text.secondary', textAlign: 'right' }}>
                {text('最后活跃', 'Last Active')} {formatProxyUsageTime(usage?.lastSeenAt)}
                {usage?.lastRequesterAddress ? ` · IP ${usage.lastRequesterAddress}` : ''}
                {usage?.lastProfileId ? ` · ${usage.lastProfileId}` : ''}
              </Typography>
            </SettingRow>
          )
        })
      ) : (
        <Typography
          className={SETTING_DIVIDED_CLASS}
          sx={{ py: 1.25, fontSize: 12.5, color: 'text.secondary' }}
        >
          {text(
            '请先添加代理访问令牌，才能查看按令牌拆分的使用情况。',
            'Add proxy access tokens first to view per-token usage.'
          )}
        </Typography>
      )}
    </>
  )
}

const ProxyModeSection: React.FC<ProxyModeSectionProps> = ({
  saveSettings,
  settingsValue,
  t,
  text
}) => {
  const accessTokens = getLocalProxyAccessTokens(settingsValue)
  const corsOrigins = getLocalProxyCorsOrigins(settingsValue)
  const [expandedTokenId, setExpandedTokenId] = useState<string | null>(null)

  const persistAccessTokens = (nextTokens: LLMProxyAccessTokenEntry[]) => {
    saveSettings({
      local_llm_server_config: {
        access_token: nextTokens.length === 1 ? nextTokens[0]?.token || '' : '',
        access_tokens: nextTokens
      }
    })
  }

  const updateAccessToken = (index: number, patch: Partial<LLMProxyAccessTokenEntry>) => {
    const nextTokens = [...accessTokens]
    nextTokens[index] = { ...accessTokens[index], ...patch }
    persistAccessTokens(nextTokens)
  }

  const addAccessToken = () => {
    const nextIndex = accessTokens.length
    const id = createProxyAccessTokenId()
    persistAccessTokens([
      ...accessTokens,
      {
        id,
        label: text(`用户 ${nextIndex + 1}`, `User ${nextIndex + 1}`),
        token: '',
        resource_scope: buildProxyAccessTokenScope('', nextIndex)
      }
    ])
    setExpandedTokenId(id)
  }

  return (
    <SettingSection title={t('llm.proxy_mode_title')} hint={t('llm.proxy_mode_desc')}>
      <SettingGroupLabel>{t('llm.client_config')}</SettingGroupLabel>
      <SettingSwitchRow
        label={t('llm.use_remote_llm_label')}
        hint={t('llm.use_remote_llm_tooltip')}
        checked={settingsValue.use_remote_llm || false}
        onChange={(enabled) => {
          if (enabled) {
            saveSettings({
              use_remote_llm: true,
              local_llm_server_config: { enable_server: false }
            })
            return
          }

          saveSettings({ use_remote_llm: false })
        }}
      />
      <SettingTextRow
        label={t('llm.remote_server_address')}
        value={settingsValue.remote_llm_server_config?.server_origin || 'http://localhost:3721'}
        onChange={(value) => saveSettings({ remote_llm_server_config: { server_origin: value } })}
        placeholder={t('llm.remote_server_placeholder')}
      />
      <SettingTextRow
        label={t('llm.remote_server_access_token')}
        value={settingsValue.remote_llm_server_config?.access_token || ''}
        onChange={(value) => saveSettings({ remote_llm_server_config: { access_token: value } })}
        placeholder={t('llm.remote_server_access_token_placeholder')}
      />

      <SettingGroupLabel>{t('llm.server_config')}</SettingGroupLabel>
      <SettingSwitchRow
        label={t('llm.enable_llm_server_label')}
        hint={t('llm.enable_llm_server_tooltip')}
        checked={settingsValue.local_llm_server_config?.enable_server || false}
        onChange={(enabled) => {
          if (enabled) {
            saveSettings({
              use_remote_llm: false,
              local_llm_server_config: { enable_server: true }
            })
            return
          }

          saveSettings({ local_llm_server_config: { enable_server: false } })
        }}
      />
      <SettingTextRow
        label={t('llm.llm_server_port')}
        value={String(settingsValue.local_llm_server_config?.port || 3721)}
        onChange={(value) =>
          saveSettings({ local_llm_server_config: { port: parseInt(value, 10) || 3721 } })
        }
        placeholder="3721"
      />
      <SettingTextRow
        label={t('llm.llm_server_cors_origins_label')}
        hint={t('llm.llm_server_cors_origins_help')}
        value={corsOrigins.join(', ')}
        onChange={(value) =>
          saveSettings({
            local_llm_server_config: {
              cors_allowed_origins: parseLocalProxyCorsOrigins(value)
            }
          })
        }
        placeholder="http://localhost:3000, http://192.168.1.20:3000"
      />

      <SettingRow
        label={text('代理访问令牌', 'Proxy Access Tokens')}
        hint={text(
          '每个令牌对应一位用户，服务端会按令牌把生成资源分开存放。',
          'Each token identifies one user, and generated resources are stored separately per token.'
        )}
        controlWidth="auto"
      >
        <SettingAddButton onClick={addAccessToken}>
          {text('添加令牌', 'Add Token')}
        </SettingAddButton>
      </SettingRow>
      {accessTokens.map((entry, index) => {
        const displayLabel = getDisplayProxyAccessTokenLabel(entry, index, text)
        const hasToken = Boolean(entry.token?.trim())
        const expanded = expandedTokenId === entry.id
        return (
          <SettingListItem
            key={entry.id}
            title={displayLabel}
            meta={hasToken ? undefined : t('environment.proxy_token_empty')}
            status={hasToken ? 'ok' : 'warning'}
            actions={
              <ConfirmDeleteButton
                label={text('删除', 'Remove')}
                onConfirm={() =>
                  persistAccessTokens(accessTokens.filter((token) => token.id !== entry.id))
                }
              />
            }
            expanded={expanded}
            onToggle={() => setExpandedTokenId(expanded ? null : entry.id)}
          >
            <SettingTextRow
              label={text('用户名称', 'User Name')}
              updateMode="change"
              value={displayLabel}
              onChange={(value) => updateAccessToken(index, { label: value })}
            />
            <SettingTextRow
              label={text('访问令牌', 'Access Token')}
              updateMode="change"
              value={entry.token || ''}
              onChange={(value) => updateAccessToken(index, { token: value })}
              placeholder={t('llm.llm_server_access_token_placeholder')}
            />
          </SettingListItem>
        )
      })}
      {accessTokens.length === 0 ? (
        <Alert severity="warning">
          {text(
            '当前未设置代理令牌。配置后，客户端需要携带匹配令牌才能访问代理。',
            'No proxy access tokens are configured. Clients must send a matching token after you set one.'
          )}
        </Alert>
      ) : null}

      <SettingAdvanced label={text('代理使用情况', 'Proxy Usage')}>
        <ProxyUsagePanel
          accessTokens={accessTokens}
          serverConfig={settingsValue.local_llm_server_config}
          text={text}
        />
      </SettingAdvanced>
    </SettingSection>
  )
}

const PanelEnvironment: React.FC<PanelProps> = ({ settingsValue, saveSettings }: PanelProps) => {
  const { notifyError } = useMessage()
  const { buildEnv } = useConfig()
  const buildMode = buildEnv.env.buildMode
  const { t, i18n } = useTranslation()
  const isChineseUi = i18n.language?.toLowerCase().startsWith('zh') ?? true
  const text = useCallback(
    (fallbackChinese: string, fallbackEnglish: string) =>
      isChineseUi ? fallbackChinese : fallbackEnglish,
    [isChineseUi]
  )
  const figmaTokenId = useId()

  const configUtils = new ConfigUtils(settingsValue, buildEnv, window.path)

  const appRootDir = buildEnv.pathMap.file

  const toEmbeddedRelativePath = (value: string): string => {
    const trimmed = value.trim()
    if (buildMode !== 'embedded' || !trimmed || !window.path.isAbsolute(trimmed)) {
      return trimmed
    }
    const normalizedRoot = window.path.normalize(appRootDir)
    const normalizedValue = window.path.normalize(trimmed)
    const rootWithSlash = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
    if (normalizedValue === normalizedRoot || normalizedValue.startsWith(rootWithSlash)) {
      return window.path.relative(normalizedRoot, normalizedValue)
    }
    return trimmed
  }

  const [fastSettingTemplates, setFastSettingTemplates] = useState<FastSettingTemplate[]>([])
  const [fastSettingErrorMessage, setFastSettingErrorMessage] = useState<string>('')
  const [fastSettingErrorDescription, setFastSettingErrorDescription] = useState<string>('')
  // Reset Paths overwrites every model folder (and, embedded, the Python and ComfyUI paths).
  const [resetPathsAnchor, setResetPathsAnchor] = useState<HTMLElement | null>(null)
  const comfyBatchProfiles = useSyncExternalStore(
    subscribeComfyBatchProfiles,
    getComfyBatchProfileSnapshot,
    getComfyBatchProfileSnapshot
  )
  const comfyBatchProbe = useComfyBatchProfileProbe(comfyBatchProfiles)
  useEffect(() => {
    if (isComfyBatchProfileSnapshotLoaded()) return
    let cancelled = false
    void api()
      .svcComfyBatch.listProfiles({})
      .then(({ profiles }) => {
        if (!cancelled) setComfyBatchProfileSnapshot(profiles)
      })
      .catch((error) => {
        if (!cancelled) notifyError(error instanceof Error ? error.message : String(error))
      })
    return () => {
      cancelled = true
    }
  }, [notifyError])

  // Load the quick environment templates when the panel mounts.
  useEffect(() => {
    api()
      .svcHyper.listFastSettingTemplates({})
      .then((res) => setFastSettingTemplates(res.templates))
  }, [])

  // Reset both environment and model paths back to the embedded defaults.
  const handleResetAllPaths = () => {
    const resetDefaults: DeepPartial<Config> = {
      checkpoints_dir: DEFAULT_CHECKPOINTS_DIR,
      clip_dir: DEFAULT_CLIP_DIR,
      vae_dir: DEFAULT_VAE_DIR,
      lora_dir: DEFAULT_LORA_DIR,
      controlnet_dir: DEFAULT_CONTROLNET_DIR,
      diffusion_models_dir: DEFAULT_DIFFUSION_MODELS_DIR,
      unet_dir: DEFAULT_UNET_DIR,
      upscale_models_dir: DEFAULT_UPSCALE_MODELS_DIR,
      output_dir: DEFAULT_OUTPUT_DIR,
      workflow_dir: DEFAULT_WORKFLOW_DIR
    }
    if (buildMode === 'embedded') {
      resetDefaults.local_comfyui_config = {
        python_cmd: '',
        comfyui_dir: ''
      }
    }
    saveSettings(resetDefaults)
  }

  // Apply a named quick environment template.
  const handleFastSetting = async (key: string) => {
    const currentTemplate = fastSettingTemplates.find((template) => template.key === key)
    if (!currentTemplate) {
      notifyError(t('environment.err_quick_missing'))
      return
    }
    const dialogResp = await api().svcDialog.showOpenDialog({
      title: currentTemplate.description,
      defaultPath: configUtils.getComfyUIDir()[0],
      properties: ['openDirectory']
    })
    if (dialogResp.canceled) {
      return
    }
    const inputPath = dialogResp.filePaths[0]
    if (!inputPath) {
      notifyError(t('environment.err_no_path_selected'))
      return
    }
    const res = await api().svcHyper.getFastSettingValue({ key, inputPath })
    if (res.errorMessage) {
      setFastSettingErrorMessage(res.errorMessage)
      setFastSettingErrorDescription(currentTemplate.errorDescription)
    } else {
      saveSettings({
        local_comfyui_config: {
          python_cmd: toEmbeddedRelativePath(res.pythonCmd),
          comfyui_dir: toEmbeddedRelativePath(res.comfyuiDir)
        }
      })
    }
  }

  const handleLoadExtraModelPaths = async () => {
    try {
      const res = await api().svcHyper.getExtraModelPaths({})
      saveSettings(res)
    } catch (error) {
      console.error(error)
      setFastSettingErrorMessage(t('environment.err_load_extra_yaml'))
      setFastSettingErrorDescription(t('environment.err_load_extra_yaml_desc'))
      return
    }
  }

  const comfyUIDir = configUtils.getComfyUIDir()[0]
  const managedPythonCmd = configUtils.getManagedPythonCmd()
  const managedComfyUIDir = configUtils.getManagedComfyUIDir()

  return (
    <Box sx={{ p: 3 }}>
      <SettingSection
        title={t('environment.comfyui_title')}
        action={
          <ComfyBatchProfileTestButton
            isProbingAll={comfyBatchProbe.isProbingAll}
            onTest={comfyBatchProbe.probeAllProfiles}
          />
        }
      >
        <SettingPathRow
          label={t('environment.comfy_dir_label')}
          value={settingsValue.local_comfyui_config.comfyui_dir.trim()}
          pathType="directory"
          defaultTo={managedComfyUIDir[0]}
          onChange={(value) =>
            saveSettings({
              local_comfyui_config: { comfyui_dir: toEmbeddedRelativePath(value) }
            })
          }
          placeholder={managedComfyUIDir[0] || t('environment.placeholder_comfy')}
          errorText={!managedComfyUIDir[1] ? t('environment.err_pure_need_comfy') : undefined}
          action={
            <DropdownButton size="small" buttonChildren={t('environment.setup_quick')}>
              {({ handleClose }) =>
                fastSettingTemplates.map((template) => (
                  <MenuItem
                    key={template.key}
                    onClick={() => {
                      void handleFastSetting(template.key)
                      handleClose()
                    }}
                  >
                    {template.name}
                  </MenuItem>
                ))
              }
            </DropdownButton>
          }
        />
        <SettingPathRow
          label={t('environment.python_cmd_label')}
          value={settingsValue.local_comfyui_config.python_cmd.trim()}
          pathType="file"
          defaultTo={managedPythonCmd[0]}
          onChange={(value) =>
            saveSettings({
              local_comfyui_config: { python_cmd: toEmbeddedRelativePath(value) }
            })
          }
          placeholder={managedPythonCmd[0] || t('environment.placeholder_python')}
          errorText={!managedPythonCmd[1] ? t('environment.err_pure_need_python') : undefined}
        />

        <SettingGroupLabel>{t('environment.comfy_batch_profiles_title')}</SettingGroupLabel>
        <ComfyBatchProfileEditor
          profiles={comfyBatchProfiles}
          onProfilesChange={setComfyBatchProfileSnapshot}
          probeResults={comfyBatchProbe.probeResults}
          isProbingAll={comfyBatchProbe.isProbingAll}
          showTestButton={false}
        />

        <SettingAdvanced>
          <SettingTextRow
            label={t('environment.comfy_port_label')}
            value={settingsValue.local_comfyui_config.comfyui_port}
            onChange={(value) => {
              const nextPort = value.trim()
              saveSettings({
                local_comfyui_config: { comfyui_port: value },
                ...(nextPort
                  ? {
                      remote_comfyui_config: {
                        comfyui_origin: `http://127.0.0.1:${nextPort}`
                      }
                    }
                  : {})
              })
            }}
            placeholder={configUtils.getManagedComfyUIPort()}
          />
          <SettingTextRow
            label={t('environment.comfy_args_label')}
            value={settingsValue.local_comfyui_config.comfyui_args?.join(' ') || ''}
            onChange={(value) =>
              saveSettings({ local_comfyui_config: { comfyui_args: splitSpace(value) } })
            }
            placeholder={configUtils.getManagedComfyUIArgs().join(' ')}
          />

          {configUtils.isComfyUIDirAvailable() ? (
            <>
              <SettingRow
                label={t('environment.models_title')}
                hint={t('environment.models_relative_tip')}
                controlWidth="auto"
              >
                <Button size="small" onClick={() => void handleLoadExtraModelPaths()}>
                  {t('environment.models_load_extra_yaml')}
                </Button>
              </SettingRow>
              {MODEL_DIRECTORY_FIELDS.map(([labelKey, configKey]) => (
                <SettingPathRow
                  key={configKey}
                  label={t(labelKey)}
                  value={settingsValue[configKey].trim()}
                  pathType="directory"
                  relativeTo={comfyUIDir}
                  onChange={(value) => saveSettings({ [configKey]: value } as DeepPartial<Config>)}
                  placeholder={t('environment.placeholder_rel_or_abs')}
                />
              ))}
            </>
          ) : null}

          <SettingRow
            label={t('environment.setup_reset_paths')}
            hint={t('environment.reset_paths_hint')}
            controlWidth="auto"
          >
            <Button
              size="small"
              color="inherit"
              onClick={(event) => setResetPathsAnchor(event.currentTarget)}
            >
              {t('settings.common.reset')}
            </Button>
            <ConfirmActionPopover
              anchorEl={resetPathsAnchor}
              message={t('environment.reset_paths_hint')}
              cancelLabel={t('settings.common.cancel')}
              confirmLabel={t('settings.common.reset')}
              onClose={() => setResetPathsAnchor(null)}
              onConfirm={handleResetAllPaths}
            />
          </SettingRow>
        </SettingAdvanced>
      </SettingSection>

      <SettingSection title={t('environment.storage_section_title')}>
        <DataStorageInfo />
      </SettingSection>

      <SettingAdvanced variant="page" label={t('settings.common.advanced_settings')}>
        <SettingSection title={t('environment.monitor_title')}>
          <EnvironmentInfo />
        </SettingSection>

        <ProxyModeSection
          saveSettings={saveSettings}
          settingsValue={settingsValue}
          t={t}
          text={text}
        />

        <SettingSection
          title={text('DCC 桥接', 'DCC Bridge')}
          hint={
            <Box component="span" sx={{ whiteSpace: 'pre-line' }}>
              {text(
                'Unity：指向项目的 Assets 文件夹，或 Assets 下的某个子文件夹。\nUnreal：指向 Auto Reimport 使用的监视源文件夹。',
                'Unity: point this at the project Assets folder or a subfolder inside Assets.\nUnreal: point this at a watched source folder used by Auto Reimport.'
              )}
            </Box>
          }
        >
          <SettingPathRow
            label={text('Unity 桥接文件夹', 'Unity bridge folder')}
            value={settingsValue.dcc_bridge_config.unity_export_dir.trim()}
            pathType="directory"
            onChange={(value) => saveSettings({ dcc_bridge_config: { unity_export_dir: value } })}
            placeholder={text(
              '例如：C:/MyUnityProject/Assets/MagicPot',
              'C:/MyUnityProject/Assets/MagicPot'
            )}
          />
          <SettingPathRow
            label={text('Unreal 桥接文件夹', 'Unreal bridge folder')}
            value={settingsValue.dcc_bridge_config.unreal_export_dir.trim()}
            pathType="directory"
            onChange={(value) => saveSettings({ dcc_bridge_config: { unreal_export_dir: value } })}
            placeholder={text(
              '例如：D:/MyUnrealProject/BridgeInbox',
              'D:/MyUnrealProject/BridgeInbox'
            )}
          />
        </SettingSection>

        <SettingSection
          title={text('Adobe 桥接', 'Adobe Bridge')}
          hint={text(
            'After Effects / Premiere Pro：指向工作流可导入的文件夹。MagicPot 会把资源复制到 MagicPotImports，并在旁边写入清单。',
            'After Effects / Premiere Pro: point this at a folder your workflow can import from. MagicPot will copy assets into MagicPotImports and write a manifest beside them.'
          )}
        >
          <SettingPathRow
            label={text('After Effects 导出文件夹', 'After Effects bridge folder')}
            value={(settingsValue.adobe_bridge_config?.after_effects_export_dir || '').trim()}
            pathType="directory"
            onChange={(value) =>
              saveSettings({ adobe_bridge_config: { after_effects_export_dir: value } })
            }
            placeholder={text(
              '例如：D:/Creative/AfterEffects/BridgeInbox',
              'D:/Creative/AfterEffects/BridgeInbox'
            )}
          />
          <SettingPathRow
            label={text('Premiere Pro 导出文件夹', 'Premiere Pro bridge folder')}
            value={(settingsValue.adobe_bridge_config?.premiere_export_dir || '').trim()}
            pathType="directory"
            onChange={(value) =>
              saveSettings({ adobe_bridge_config: { premiere_export_dir: value } })
            }
            placeholder={text(
              '例如：D:/Creative/Premiere/BridgeInbox',
              'D:/Creative/Premiere/BridgeInbox'
            )}
          />
        </SettingSection>

        <SettingSection
          title={text('\u0046\u0069\u0067\u006d\u0061 \u63a5\u5165', 'Figma Integration')}
          hint={t('environment.figma_canvas_hint')}
        >
          <SettingRow
            label="Figma Personal Access Token"
            hint={text(
              '用于画布绑定 Figma 文件、手动同步和自动检查更新。',
              'Used for canvas-side Figma binding, manual sync, and automatic update checks.'
            )}
            htmlFor={figmaTokenId}
          >
            <TextField
              id={figmaTokenId}
              size="small"
              fullWidth
              type="password"
              autoComplete="off"
              value={settingsValue.figma_config?.personal_access_token || ''}
              onChange={(event) =>
                saveSettings({ figma_config: { personal_access_token: event.target.value } })
              }
              placeholder="figd_********************************"
            />
          </SettingRow>
          <SettingSwitchRow
            label={text('自动检查已绑定 Figma 文件更新', 'Automatically check bound Figma files')}
            hint={text(
              '开启后，画布侧已绑定的 Figma 文件会由 MagicPot 按间隔自动检查是否有新版本。',
              'When enabled, MagicPot automatically checks bound Figma files for updates on the canvas side.'
            )}
            checked={settingsValue.figma_config?.auto_check_updates ?? true}
            onChange={(value) => saveSettings({ figma_config: { auto_check_updates: value } })}
          />
          <SettingNumberRow
            label={text('检查间隔（分钟）', 'Check interval (minutes)')}
            hint={text(
              '建议 5 到 60 分钟；绑定文件的自动检查会使用这个全局间隔。',
              'Recommended range: 5 to 60 minutes. Bound-file auto checks use this global interval.'
            )}
            value={settingsValue.figma_config?.auto_check_interval_minutes ?? 15}
            min={5}
            max={1440}
            step={1}
            onChange={(value) =>
              saveSettings({ figma_config: { auto_check_interval_minutes: value } })
            }
          />
        </SettingSection>

        <SettingSection title={t('environment.security_title')}>
          <SettingGroupLabel>{t('environment.agent_scripts.title')}</SettingGroupLabel>
          <SettingSwitchRow
            label={t('environment.agent_scripts.enable')}
            hint={t('environment.agent_scripts.warning')}
            checked={settingsValue.project_trace_config?.enable_agent_python_notebook === true}
            onChange={(value) =>
              saveSettings({
                project_trace_config: {
                  ...settingsValue.project_trace_config,
                  enable_agent_python_notebook: value
                }
              })
            }
          />
          <AgentShellSettings settingsValue={settingsValue} saveSettings={saveSettings} />
        </SettingSection>

        <SettingSection title={t('environment.skills_title')}>
          <AgentSkillContextSettings settingsValue={settingsValue} saveSettings={saveSettings} />
          <AgentSkillPackagesSettings settingsValue={settingsValue} saveSettings={saveSettings} />
        </SettingSection>
      </SettingAdvanced>

      <FastSettingErrorModal
        errorMessage={fastSettingErrorMessage}
        errorDescription={fastSettingErrorDescription}
      />
    </Box>
  )
}

export default PanelEnvironment
