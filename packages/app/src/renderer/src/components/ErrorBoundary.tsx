import React from 'react'
import { Box, Button, Typography } from '@mui/material'
import ErrorIcon from '@mui/icons-material/ErrorOutline'
import { useTranslation } from 'react-i18next'
import { scheduleDevReload } from '../utils/devReload'

interface ErrorBoundaryProps {
  children: React.ReactNode
  /**
   * When this value changes while the fallback is shown, the boundary clears the error and
   * renders its children again (MainArea passes the route's pathname + search).
   */
  resetKey?: string
}

interface ErrorBoundaryState {
  hasError: boolean
  error: Error | null
  errorInfo: React.ErrorInfo | null
}

interface ErrorBoundaryFallbackProps {
  error: Error | null
  componentStack: string | null | undefined
  onRetry: () => void
  onReload: () => void
}

const detailsTextSx = {
  m: 0,
  mt: 1,
  p: 1.5,
  maxHeight: 240,
  overflow: 'auto',
  borderRadius: 1,
  bgcolor: 'action.hover',
  color: 'text.secondary',
  fontFamily: 'monospace',
  fontSize: '0.75rem',
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word'
} as const

function ErrorBoundaryFallback({
  error,
  componentStack,
  onRetry,
  onReload
}: ErrorBoundaryFallbackProps): React.JSX.Element {
  const { t } = useTranslation()
  const details = [error?.stack || error?.message, componentStack?.trim()]
    .filter(Boolean)
    .join('\n\n')

  return (
    <Box
      role="alert"
      sx={{
        flex: 1,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: 0,
        overflow: 'auto',
        p: 3,
        bgcolor: 'background.default'
      }}
    >
      <Box
        sx={{
          width: '100%',
          maxWidth: 560,
          p: 3,
          textAlign: 'center',
          bgcolor: 'background.paper',
          border: 1,
          borderColor: 'divider',
          borderRadius: 2
        }}
      >
        <ErrorIcon sx={{ fontSize: 48, color: 'error.main', mb: 1 }} />
        <Typography variant="h6" component="h2" gutterBottom sx={{ fontWeight: 700 }}>
          {t('app_shell.route_error.title')}
        </Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          {t('app_shell.route_error.body')}
        </Typography>
        {error?.message ? (
          <Typography
            variant="body2"
            sx={{ mb: 2, fontFamily: 'monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
          >
            {error.message}
          </Typography>
        ) : null}
        <Box sx={{ display: 'flex', gap: 1.5, justifyContent: 'center', flexWrap: 'wrap' }}>
          <Button variant="contained" onClick={onRetry}>
            {t('app_shell.route_error.try_again')}
          </Button>
          <Button variant="outlined" onClick={onReload}>
            {t('app_shell.route_error.reload')}
          </Button>
        </Box>
        {details ? (
          <Box component="details" sx={{ mt: 2, textAlign: 'left' }}>
            <Box
              component="summary"
              sx={{ cursor: 'pointer', color: 'text.secondary', typography: 'body2' }}
            >
              {t('app_shell.route_error.details')}
            </Box>
            <Box component="pre" sx={detailsTextSx}>
              {details}
            </Box>
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}

/**
 * Catches render errors below it and shows a translated fallback in their place, so one failing
 * page does not take down the rest of the window. 'Try again' re-renders the children; 'Reload
 * app' reloads the renderer (the only way out of a failed lazy chunk, which React.lazy caches).
 */
class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null
    }
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    // Update state so the next render will show the fallback UI
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    // Before this boundary a page crash reached the root 'Renderer crashed' screen. The startup
    // smoke test and the canvas benchmarks also watch console errors for that text, so keep it
    // here so that they still fail on a contained page crash.
    console.error('[ErrorBoundary] Renderer crashed in a page (contained):', error)
    console.error('[ErrorBoundary] Component stack:', errorInfo.componentStack)
    scheduleDevReload(error)

    this.setState({ errorInfo })
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps, prevState: ErrorBoundaryState): void {
    // Only clear an error that was already on screen before the key changed: an error thrown by
    // the children rendered for the new key belongs to that key and must stay.
    if (prevState.hasError && this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.handleRetry()
    }
  }

  handleRetry = (): void => {
    this.setState({
      hasError: false,
      error: null,
      errorInfo: null
    })
  }

  handleReloadApp = (): void => {
    window.location.reload()
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <ErrorBoundaryFallback
          error={this.state.error}
          componentStack={this.state.errorInfo?.componentStack}
          onRetry={this.handleRetry}
          onReload={this.handleReloadApp}
        />
      )
    }

    return this.props.children
  }
}

export default ErrorBoundary
