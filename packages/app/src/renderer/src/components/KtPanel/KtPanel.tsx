import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Box, Button, CircularProgress, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'
import { useTranslation } from 'react-i18next'
import { useMessage } from '@renderer/hooks/useMessage'
import { api } from '@renderer/utils/windowUtils'
import { newAbortHandler } from '@shared/api/apiUtils/abortHandler'
import { useCanvasDelivery, type CanvasSendNotice } from './canvasSend'
import { buildKtPanelTheme } from './theme'

type PanelState =
  | { status: 'loading' }
  | { status: 'open'; panelId: string; url: string }
  | { status: 'failed'; reason: string }

/** The origin of a page, `kt-panel://<id>`. `URL` has none for schemes the web does not know. */
const originOf = (url: string): string => url.replace(/\/$/, '')

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error ?? '')

/**
 * The page of KohakuTerrarium's VS Code extension as the Agent column. This component only carries
 * messages; the main process checks them and does the work.
 */
const KtPanel: React.FC<{ projectId: string }> = ({ projectId }) => {
  const { t } = useTranslation()
  const { notifyError, notifyInfo } = useMessage()
  const muiTheme = useTheme()
  const theme = useMemo(() => buildKtPanelTheme(muiTheme), [muiTheme])
  const [state, setState] = useState<PanelState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const frameRef = useRef<HTMLIFrameElement | null>(null)
  // What the stream below needs without starting again for it.
  const latest = useRef({ theme, notifyError, notifyInfo })
  useEffect(() => {
    latest.current = { theme, notifyError, notifyInfo }
  })

  useEffect(() => {
    const [abortSender, abortReceiver] = newAbortHandler()
    let mounted = true
    setState({ status: 'loading' })
    const run = async (): Promise<void> => {
      let reason = ''
      let origin: string | undefined
      try {
        await api().svcKtPanel.open(
          { projectId, theme: latest.current.theme },
          {
            onData: (event) => {
              if (!mounted) return
              if (event.type === 'opened') {
                origin = originOf(event.url)
                setState({ status: 'open', panelId: event.panelId, url: event.url })
              } else if (event.type === 'message') {
                // Addressed to the page of the panel: another page in this frame gets nothing.
                if (origin !== undefined)
                  frameRef.current?.contentWindow?.postMessage(event.message, origin)
              } else if (event.level === 'error') latest.current.notifyError(event.text)
              else latest.current.notifyInfo(event.text)
            },
            abortReceiver
          }
        )
      } catch (error) {
        reason = reasonOf(error)
      }
      // The panel lives as long as the stream, so its end is the end of the page too.
      if (mounted) setState({ status: 'failed', reason })
    }
    void run()
    return () => {
      mounted = false
      abortSender.abort()
    }
  }, [projectId, attempt])

  const panelId = state.status === 'open' ? state.panelId : undefined
  const origin = state.status === 'open' ? originOf(state.url) : undefined
  // Before that the frame still holds an empty page of this window, which is not the addressee.
  const [loadedUrl, setLoadedUrl] = useState<string>()
  const [loads, setLoads] = useState(0)
  const loaded = state.status === 'open' && loadedUrl === state.url

  const tellCanvasSend = (notice: CanvasSendNotice, names?: string): void => {
    const texts: Record<CanvasSendNotice, string> = {
      placed: t('agent_workspace.kt_panel.canvas_placed'),
      waiting: t('agent_workspace.kt_panel.canvas_waiting'),
      failed: t('agent_workspace.kt_panel.canvas_failed'),
      unreadable: t('agent_workspace.kt_panel.canvas_unreadable', { names }),
      oversized: t('agent_workspace.kt_panel.canvas_oversized', { names }),
      nothing: t('agent_workspace.kt_panel.canvas_nothing')
    }
    const problem = notice === 'failed' || notice === 'unreadable' || notice === 'nothing'
    ;(problem ? notifyError : notifyInfo)(texts[notice])
  }
  const readCanvasAnswer = useCanvasDelivery({
    projectId,
    frameRef,
    origin,
    page: loaded ? loads : 0,
    failed: state.status === 'failed',
    tell: tellCanvasSend
  })

  useEffect(() => {
    if (panelId === undefined || origin === undefined) return
    const onMessage = (event: MessageEvent): void => {
      const source = frameRef.current?.contentWindow
      if (!source || event.source !== source || event.origin !== origin) return
      if (event.data?.type !== 'kt-panel') return readCanvasAnswer(event.data)
      api()
        .svcKtPanel.post({ panelId, message: event.data.message })
        .catch((error: unknown) => latest.current.notifyError(reasonOf(error)))
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [panelId, origin, readCanvasAnswer])

  useEffect(() => {
    if (origin === undefined || !loaded) return
    frameRef.current?.contentWindow?.postMessage({ type: 'kt-panel-theme', theme }, origin)
  }, [origin, loaded, theme])

  // A frame keeps the mouse for itself, so a drag that began outside would stop at its edge.
  // A drag of the browser ends with drop and dragend and no mouseup, so those give the mouse back.
  useEffect(() => {
    const letThrough = (through: boolean) => (): void => {
      if (frameRef.current) frameRef.current.style.pointerEvents = through ? 'none' : ''
    }
    const onDown = letThrough(true)
    const onUp = letThrough(false)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('mouseup', onUp, true)
    window.addEventListener('dragend', onUp, true)
    window.addEventListener('drop', onUp, true)
    window.addEventListener('blur', onUp)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('mouseup', onUp, true)
      window.removeEventListener('dragend', onUp, true)
      window.removeEventListener('drop', onUp, true)
      window.removeEventListener('blur', onUp)
    }
  }, [])

  const content =
    state.status === 'open' ? (
      <Box
        component="iframe"
        key={state.panelId}
        ref={frameRef}
        src={state.url}
        onLoad={() => {
          setLoadedUrl(state.url)
          setLoads((count) => count + 1)
        }}
        title={t('agent_workspace.kt_panel.title')}
        sandbox="allow-scripts allow-same-origin allow-forms"
        // The page puts the focus into its own input; frames of apps in it have no such word.
        allow="focus-without-user-activation"
        sx={{ flex: 1, width: '100%', minHeight: 0, border: 0 }}
      />
    ) : (
      <Box
        role={state.status === 'failed' ? 'alert' : undefined}
        sx={{
          flex: 1,
          display: 'grid',
          placeContent: 'center',
          gap: 1.5,
          px: 3,
          textAlign: 'center'
        }}
      >
        {state.status === 'loading' ? (
          <CircularProgress size={24} aria-label={t('agent_workspace.kt_panel.loading')} />
        ) : (
          <>
            <Typography variant="body1" sx={{ fontWeight: 600 }}>
              {t('agent_workspace.kt_panel.failed')}
            </Typography>
            {state.reason !== '' && (
              <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                {state.reason}
              </Typography>
            )}
            <Button size="small" onClick={() => setAttempt((count) => count + 1)}>
              {t('agent_workspace.kt_panel.retry')}
            </Button>
          </>
        )}
      </Box>
    )

  // The canvas knows the Agent column by this mark when a picture is dragged onto it.
  return (
    <Box
      data-agent-workspace-root={projectId}
      sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}
    >
      {content}
    </Box>
  )
}

export default KtPanel
