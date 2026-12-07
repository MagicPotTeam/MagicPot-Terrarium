import React from 'react'
import AddIcon from '@mui/icons-material/Add'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  FormControlLabel,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography
} from '@mui/material'
import {
  DEFAULT_CONFIG,
  type McpExternalServerConfig,
  type McpExternalServerTransport
} from '@shared/config/config'
import { api } from '@renderer/utils/windowUtils'
import type { McpClientConnectionSnapshot } from '@shared/api/svcState'
import InputSelect from '@renderer/components/inputs/InputSelect'
import ConfirmActionPopover from '@renderer/components/ConfirmActionPopover'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { PanelProps } from './PanelProps'

const DEFAULT_STARTUP_TIMEOUT_MS = 15000
const DEFAULT_REQUEST_TIMEOUT_MS = 60000

/** The server whose Remove confirmation is showing, and the button it is anchored to. */
type PendingRemoval = { anchor: HTMLElement | null; index: number; name: string }

const parseSpaceSeparatedArgs = (value: string): string[] =>
  value
    .trim()
    .split(/\s+/)
    .map((item) => item.trim())
    .filter(Boolean)

const formatSpaceSeparatedArgs = (value?: string[]): string => (value || []).join(' ')

const parseKeyValueLines = (value: string): Record<string, string> =>
  value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)
    .reduce<Record<string, string>>((result, item) => {
      const separatorIndex = item.indexOf('=')
      if (separatorIndex === -1) {
        result[item] = ''
        return result
      }

      const key = item.slice(0, separatorIndex).trim()
      if (!key) {
        return result
      }

      result[key] = item.slice(separatorIndex + 1).trim()
      return result
    }, {})

const formatKeyValueLines = (value?: Record<string, string>): string =>
  Object.entries(value || {})
    .map(([key, item]) => `${key}=${item}`)
    .join('\n')

const createDefaultServerId = (servers: McpExternalServerConfig[]): string => {
  let nextIndex = servers.length + 1
  let candidate = `server-${nextIndex}`

  while (servers.some((server) => server.id === candidate)) {
    nextIndex += 1
    candidate = `server-${nextIndex}`
  }

  return candidate
}

const createExternalServer = (servers: McpExternalServerConfig[]): McpExternalServerConfig => ({
  id: createDefaultServerId(servers),
  enabled: true,
  agentThreadAccess: 'off',
  agentThreadManage: false,
  autoConnect: true,
  transport: 'stdio',
  command: '',
  args: [],
  cwd: '',
  env: {},
  url: '',
  headers: {},
  toolPrefix: '',
  startupTimeoutMs: DEFAULT_STARTUP_TIMEOUT_MS,
  requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS
})

const normalizeExternalServer = (server: McpExternalServerConfig): McpExternalServerConfig => ({
  ...server,
  id: server.id.trim(),
  command: server.command?.trim() || '',
  cwd: server.cwd?.trim() || '',
  url: server.url?.trim() || '',
  toolPrefix: server.toolPrefix?.trim() || '',
  transport: server.transport || 'stdio',
  args: server.args || [],
  env: server.env || {},
  headers: server.headers || {},
  startupTimeoutMs: server.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
  requestTimeoutMs: server.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
})

const getServerPreview = (server: McpExternalServerConfig, t: TFunction<'translation'>): string => {
  if ((server.transport || 'stdio') === 'streamable-http') {
    return server.url?.trim() || t('mcp.url_missing')
  }

  const command = server.command?.trim()
  if (!command) {
    return t('mcp.command_missing')
  }

  return server.args?.length ? `${command} ${JSON.stringify(server.args)}` : command
}

const PanelMcp: React.FC<PanelProps> = ({ settingsValue, saveSettings }) => {
  const { t } = useTranslation()
  const clientServers = React.useMemo(
    () => settingsValue.mcp_config?.client?.servers ?? [],
    [settingsValue.mcp_config?.client?.servers]
  )

  const [connectionStatus, setConnectionStatus] = React.useState<McpClientConnectionSnapshot[]>([])
  const [statusLoading, setStatusLoading] = React.useState(false)
  const [statusFailed, setStatusFailed] = React.useState(false)
  const statusGeneration = React.useRef(0)
  React.useEffect(() => {
    statusGeneration.current++
    setConnectionStatus([])
    setStatusLoading(false)
    return () => {
      statusGeneration.current++
    }
  }, [clientServers])
  const refreshStatus = async () => {
    const generation = ++statusGeneration.current
    setStatusLoading(true)
    setStatusFailed(false)
    try {
      const response = await api().svcState.getMcpStatus({ passive: true })
      if (generation === statusGeneration.current) setConnectionStatus(response.client.connections)
    } catch {
      if (generation === statusGeneration.current) setStatusFailed(true)
    } finally {
      if (generation === statusGeneration.current) setStatusLoading(false)
    }
  }

  const [draftServer, setDraftServer] = React.useState<McpExternalServerConfig>(() =>
    createExternalServer(clientServers)
  )

  const saveClientServers = React.useCallback(
    (servers: McpExternalServerConfig[]) => {
      saveSettings({
        mcp_config: {
          client: {
            servers
          }
        }
      })
    },
    [saveSettings]
  )

  const removeClientServer = React.useCallback(
    (index: number) => {
      saveClientServers(clientServers.filter((_, serverIndex) => serverIndex !== index))
    },
    [clientServers, saveClientServers]
  )

  // Removing a server drops its whole configuration, so the Remove button asks first. Closing
  // clears only the anchor, so the server name stays in the message while the popover fades out.
  const [pendingRemoval, setPendingRemoval] = React.useState<PendingRemoval | null>(null)

  const addClientServer = React.useCallback(() => {
    const nextServers = [...clientServers, normalizeExternalServer(draftServer)]
    saveClientServers(nextServers)
    setDraftServer(createExternalServer(nextServers))
  }, [clientServers, draftServer, saveClientServers])

  const draftTransport = draftServer.transport || 'stdio'
  const canCreateServer =
    draftServer.id.trim().length > 0 &&
    (draftTransport === 'streamable-http'
      ? (draftServer.url || '').trim().length > 0
      : (draftServer.command || '').trim().length > 0)

  return (
    <Box sx={{ p: 3 }}>
      <Stack spacing={3}>
        <Alert severity="warning">{t('mcp.thread_access_notice')}</Alert>
        <Alert severity="warning">{t('mcp.connection_management_notice')}</Alert>
        <Button disabled={statusLoading} onClick={() => void refreshStatus()}>
          {t('mcp.refresh_passive_status')}
        </Button>
        {statusFailed && <Alert severity="error">{t('mcp.status_failed')}</Alert>}
        <Box>
          <Stack spacing={1.5}>
            {clientServers.map((server, index) => {
              const serverName = server.id?.trim() || `server-${index + 1}`
              const transport = server.transport || 'stdio'

              return (
                <Card
                  key={`${server.id || 'server'}-${index}`}
                  variant="outlined"
                  sx={{ borderRadius: 3 }}
                >
                  <CardContent sx={{ p: 2.5 }}>
                    <Stack spacing={1.5}>
                      <Box
                        sx={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'flex-start',
                          gap: 2,
                          flexWrap: 'wrap'
                        }}
                      >
                        <Stack
                          direction="row"
                          spacing={1}
                          useFlexGap
                          flexWrap="wrap"
                          alignItems="center"
                        >
                          <Typography sx={{ fontSize: 18, fontWeight: 700 }}>
                            {serverName}
                          </Typography>
                          <Chip label={transport} size="small" variant="outlined" />
                          {connectionStatus
                            .filter((item) => item.id === server.id)
                            .map((item) => (
                              <Chip
                                key={item.id}
                                size="small"
                                color={
                                  item.status === 'connected'
                                    ? 'success'
                                    : item.status === 'error' || item.status === 'close-unconfirmed'
                                      ? 'error'
                                      : 'default'
                                }
                                label={t(`mcp.connection_state_${item.status}`)}
                              />
                            ))}
                        </Stack>

                        <Button
                          color="error"
                          size="small"
                          variant="outlined"
                          onClick={(event) =>
                            setPendingRemoval({
                              anchor: event.currentTarget,
                              index,
                              name: serverName
                            })
                          }
                        >
                          {t('mcp.remove_server')}
                        </Button>
                      </Box>

                      <FormControlLabel
                        label={t('mcp.auto_connect')}
                        control={
                          <Switch
                            checked={server.autoConnect !== false}
                            onChange={(_, autoConnect) =>
                              saveClientServers(
                                clientServers.map((item, itemIndex) =>
                                  itemIndex === index ? { ...item, autoConnect } : item
                                )
                              )
                            }
                          />
                        }
                      />
                      <FormControlLabel
                        label={t('mcp.thread_manage')}
                        control={
                          <Switch
                            checked={server.agentThreadManage === true}
                            disabled={
                              !['discover', 'call'].includes(server.agentThreadAccess ?? '')
                            }
                            onChange={(_, agentThreadManage) =>
                              saveClientServers(
                                clientServers.map((item, itemIndex) =>
                                  itemIndex === index ? { ...item, agentThreadManage } : item
                                )
                              )
                            }
                          />
                        }
                      />
                      <TextField
                        select
                        fullWidth
                        size="small"
                        label={t('mcp.thread_access')}
                        value={
                          ['discover', 'call'].includes(server.agentThreadAccess ?? '')
                            ? server.agentThreadAccess
                            : 'off'
                        }
                        onChange={(event) => {
                          const access = event.target.value as NonNullable<
                            McpExternalServerConfig['agentThreadAccess']
                          >
                          if (['off', 'discover', 'call'].includes(access))
                            saveClientServers(
                              clientServers.map((item, itemIndex) =>
                                itemIndex === index
                                  ? {
                                      ...item,
                                      agentThreadAccess: access,
                                      ...(access === 'off' ? { agentThreadManage: false } : {})
                                    }
                                  : item
                              )
                            )
                        }}
                      >
                        <MenuItem value="off">{t('mcp.thread_access_off')}</MenuItem>
                        <MenuItem value="discover">{t('mcp.thread_access_discover')}</MenuItem>
                        <MenuItem value="call">{t('mcp.thread_access_call')}</MenuItem>
                      </TextField>
                      <Typography
                        color="text.secondary"
                        sx={{
                          fontFamily: 'monospace',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word'
                        }}
                        variant="body2"
                      >
                        {getServerPreview(server, t)}
                      </Typography>
                    </Stack>
                  </CardContent>
                </Card>
              )
            })}
          </Stack>
        </Box>

        <Card variant="outlined" sx={{ borderRadius: 3 }}>
          <CardContent sx={{ p: 2.5 }}>
            <Stack spacing={2}>
              <Typography variant="h6" sx={{ fontSize: 18, fontWeight: 700 }}>
                {t('mcp.new_server_title')}
              </Typography>

              <Box
                sx={{
                  display: 'grid',
                  gap: 2,
                  gridTemplateColumns: {
                    xs: '1fr',
                    md: 'repeat(2, minmax(0, 1fr))'
                  }
                }}
              >
                <TextField
                  fullWidth
                  label={t('mcp.server_name')}
                  value={draftServer.id || ''}
                  onChange={(event) =>
                    setDraftServer((previous) => ({
                      ...previous,
                      id: event.target.value
                    }))
                  }
                  placeholder="my-server"
                />
                <InputSelect
                  label={t('mcp.transport')}
                  value={draftTransport}
                  onChange={(value) =>
                    setDraftServer((previous) => ({
                      ...previous,
                      transport: value as McpExternalServerTransport
                    }))
                  }
                  items={[
                    {
                      label: t('mcp.transport_stdio_child'),
                      value: 'stdio'
                    },
                    { label: 'streamable-http', value: 'streamable-http' }
                  ]}
                />

                {draftTransport === 'streamable-http' ? (
                  <>
                    <TextField
                      fullWidth
                      label={t('mcp.url_required')}
                      value={draftServer.url || ''}
                      onChange={(event) =>
                        setDraftServer((previous) => ({
                          ...previous,
                          url: event.target.value
                        }))
                      }
                      placeholder="https://example.com/mcp"
                    />
                    <TextField
                      fullWidth
                      multiline
                      minRows={2}
                      label={t('mcp.headers')}
                      value={formatKeyValueLines(draftServer.headers)}
                      onChange={(event) =>
                        setDraftServer((previous) => ({
                          ...previous,
                          headers: parseKeyValueLines(event.target.value)
                        }))
                      }
                      placeholder={'Authorization=Bearer token'}
                    />
                  </>
                ) : (
                  <>
                    <TextField
                      fullWidth
                      label={t('mcp.command_required')}
                      value={draftServer.command || ''}
                      onChange={(event) =>
                        setDraftServer((previous) => ({
                          ...previous,
                          command: event.target.value
                        }))
                      }
                      placeholder="npx"
                    />
                    <TextField
                      fullWidth
                      label={t('mcp.args_spaced')}
                      value={formatSpaceSeparatedArgs(draftServer.args)}
                      onChange={(event) =>
                        setDraftServer((previous) => ({
                          ...previous,
                          args: parseSpaceSeparatedArgs(event.target.value)
                        }))
                      }
                      placeholder="-y @modelcontextprotocol/server-filesystem /workspace"
                    />
                  </>
                )}
              </Box>

              <FormControlLabel
                label={t('mcp.new_auto_connect')}
                control={
                  <Switch
                    checked={draftServer.autoConnect !== false}
                    onChange={(_, autoConnect) =>
                      setDraftServer((previous) => ({ ...previous, autoConnect }))
                    }
                  />
                }
              />
              <Box>
                <Button
                  disabled={!canCreateServer}
                  onClick={addClientServer}
                  startIcon={<AddIcon />}
                  variant="contained"
                >
                  {t('mcp.create_server')}
                </Button>
              </Box>
            </Stack>
          </CardContent>
        </Card>
      </Stack>
      <ConfirmActionPopover
        anchorEl={pendingRemoval?.anchor ?? null}
        message={t('mcp.remove_server_confirm', { name: pendingRemoval?.name ?? '' })}
        cancelLabel={t('settings.common.cancel')}
        confirmLabel={t('mcp.remove_server')}
        onClose={() => setPendingRemoval((previous) => previous && { ...previous, anchor: null })}
        onConfirm={() => {
          if (pendingRemoval) removeClientServer(pendingRemoval.index)
        }}
      />
    </Box>
  )
}

export default PanelMcp
