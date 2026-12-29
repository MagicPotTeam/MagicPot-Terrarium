import { useCallback, useEffect, useRef, useState } from 'react'
import { Box, Button, CircularProgress, Stack, Typography } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import ComfyUIIcon from '@renderer/components/ComfyUIIcon'
import { useConfig } from '@renderer/hooks/useConfig'
import { COMFYUI_READY_EVENT, useStartComfyUI } from '@renderer/hooks/useStartComfyUI'
import { useAppDispatch } from '@renderer/store'
import { setBottomPanelTab } from '@renderer/store/slices/layoutSlice'
import { api } from '@renderer/utils/windowUtils'
import { useCanvasLayoutResizeInteractionActive } from './canvasLayoutResizeInteraction'
import {
  CANVAS_COMFYUI_OPEN_EXTERNAL_EVENT,
  CANVAS_COMFYUI_RELOAD_EVENT
} from './canvasComfyViewState'

const PROBE_INTERVAL_MS = 3000
const PROBE_TIMEOUT_MS = 2500

type Reachability = 'checking' | 'up' | 'down'

/** Whether anything answers at the ComfyUI address. An opaque reply is enough to show the page. */
async function probeComfyUI(origin: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!origin) return false
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), timeoutMs)
  try {
    await fetch(origin, { mode: 'no-cors', cache: 'no-store', signal: controller.signal })
    return true
  } catch {
    return false
  } finally {
    window.clearTimeout(timer)
  }
}

type ProjectCanvasComfyUIViewProps = {
  active: boolean
}

/**
 * The ComfyUI web page, laid over the canvas work area when the toolbar switches to it. The page
 * is loaded the first time it is shown and then kept, hidden, while the canvas is in front, so a
 * workflow open in ComfyUI is still there on the way back. When nothing answers at the configured
 * address it offers to start the local ComfyUI, or points to the settings where it is set up.
 */
export default function ProjectCanvasComfyUIView({ active }: ProjectCanvasComfyUIViewProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const dispatch = useAppDispatch()
  const { configUtils } = useConfig()
  const { startComfyUI, isRunning } = useStartComfyUI()
  const layoutResizing = useCanvasLayoutResizeInteractionActive()
  const origin = configUtils.getComfyUIOrigin().trim()
  const canStart = configUtils.isManagedComfyUICommandAvailable()

  const [opened, setOpened] = useState(active)
  const [reachability, setReachability] = useState<Reachability>('checking')
  const [frameKey, setFrameKey] = useState(0)
  const probeSeqRef = useRef(0)

  useEffect(() => {
    if (active) setOpened(true)
  }, [active])

  const probe = useCallback(async () => {
    const seq = ++probeSeqRef.current
    const up = await probeComfyUI(origin)
    if (seq === probeSeqRef.current) setReachability(up ? 'up' : 'down')
  }, [origin])

  // Check on first show, on a new address, when the process starts or stops, and when ComfyUI
  // says its page is up.
  useEffect(() => {
    if (!opened) return
    void probe()
    const handleReady = () => void probe()
    window.addEventListener(COMFYUI_READY_EVENT, handleReady)
    return () => window.removeEventListener(COMFYUI_READY_EVENT, handleReady)
  }, [opened, probe, isRunning])

  // Keep checking while the view is in front and ComfyUI is not there yet.
  useEffect(() => {
    if (!active || reachability !== 'down') return
    const timer = window.setInterval(() => void probe(), PROBE_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [active, probe, reachability])

  useEffect(() => {
    const handleReload = () => {
      setFrameKey((key) => key + 1)
      void probe()
    }
    const handleOpenExternal = () => {
      if (origin) void Promise.resolve(api().svcShell.openExternal(origin)).catch(() => undefined)
    }
    window.addEventListener(CANVAS_COMFYUI_RELOAD_EVENT, handleReload)
    window.addEventListener(CANVAS_COMFYUI_OPEN_EXTERNAL_EVENT, handleOpenExternal)
    return () => {
      window.removeEventListener(CANVAS_COMFYUI_RELOAD_EVENT, handleReload)
      window.removeEventListener(CANVAS_COMFYUI_OPEN_EXTERNAL_EVENT, handleOpenExternal)
    }
  }, [origin, probe])

  if (!opened) return null

  const starting = isRunning && reachability !== 'up'
  const showLog = () => dispatch(setBottomPanelTab('comfyui'))
  const openSettings = () => navigate('/settings', { state: { tab: 'environment' } })

  return (
    <Box
      data-testid="canvas-comfyui-view"
      data-canvas-document-drop-bypass="comfyui"
      aria-hidden={!active}
      sx={{
        position: 'absolute',
        inset: 0,
        zIndex: 90,
        display: 'flex',
        visibility: active ? 'visible' : 'hidden',
        pointerEvents: active ? 'auto' : 'none',
        bgcolor: 'background.default'
      }}
    >
      {reachability === 'up' ? (
        <Box
          component="iframe"
          key={`${origin}#${frameKey}`}
          title="ComfyUI"
          src={origin}
          // The last one so that ComfyUI, which is the user's own, can focus as it did.
          allow="clipboard-read; clipboard-write; fullscreen; focus-without-user-activation"
          sx={{
            display: 'block',
            flex: 1,
            width: '100%',
            height: '100%',
            border: 0,
            // A panel resize drag passes over the page; the frame would swallow its pointer moves.
            pointerEvents: active && !layoutResizing ? 'auto' : 'none'
          }}
        />
      ) : (
        <Stack
          data-testid="canvas-comfyui-placeholder"
          spacing={1.5}
          sx={{ m: 'auto', px: 3, maxWidth: 420, alignItems: 'center', textAlign: 'center' }}
        >
          {reachability === 'checking' ? (
            <CircularProgress size={28} aria-label={t('canvas_comfyui.checking')} />
          ) : (
            <>
              <ComfyUIIcon sx={{ fontSize: 44, color: 'text.secondary' }} />
              <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
                {starting ? t('canvas_comfyui.starting') : t('canvas_comfyui.offline')}
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {canStart ? t('canvas_comfyui.offline_hint') : t('canvas_comfyui.setup_hint')}
              </Typography>
              {origin ? (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}
                >
                  {origin}
                </Typography>
              ) : null}
              <Stack direction="row" spacing={1} sx={{ pt: 0.5 }}>
                {canStart ? (
                  <Button
                    variant="contained"
                    disableElevation
                    disabled={starting}
                    startIcon={
                      starting ? <CircularProgress size={14} color="inherit" /> : undefined
                    }
                    onClick={() => void startComfyUI()}
                  >
                    {t('canvas_comfyui.start')}
                  </Button>
                ) : (
                  <Button variant="contained" disableElevation onClick={openSettings}>
                    {t('canvas_comfyui.open_settings')}
                  </Button>
                )}
                {canStart ? (
                  <Button onClick={showLog}>{t('canvas_comfyui.show_log')}</Button>
                ) : (
                  <Button onClick={() => void probe()}>{t('canvas_comfyui.retry')}</Button>
                )}
              </Stack>
            </>
          )}
        </Stack>
      )}
    </Box>
  )
}
