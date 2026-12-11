// packages/app/src/renderer/packages/app/src/main.tsx
import './utils/loggingOverride' // override console.log before anything else
import { installPerformanceMeasureGuard } from './utils/performanceMeasureGuard'
import { shouldForceStartupHomeRoute } from './utils/agentManagementRouting'
import './assets/main.css'
import { i18nReady } from './i18n'
import { Fragment, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { CacheProvider } from '@emotion/react'
import createCache from '@emotion/cache'
import App from './App'
import { MessageProvider } from './hooks/useMessage'
import store, { teardownStore } from './store'
import { Provider as ReduxProvider } from 'react-redux'
import { ConfigProvider } from './hooks/useConfig'
import { ComfyEventProvider } from './hooks/useComfyEvent'
import { CssBaseline, ThemeProvider } from '@mui/material'
import { theme } from './theme'
import type { ErrorInfo, ReactNode } from 'react'
import React from 'react'
import { RootErrorFallback } from './RootErrorFallback'
import { scheduleDevReload } from './utils/devReload'
import StartupServices from './components/StartupServices'

const root = createRoot(document.getElementById('root') as HTMLElement)

installPerformanceMeasureGuard()

function forceStartupHomeRoute(): void {
  if (
    !shouldForceStartupHomeRoute(
      store.getState().layout.startupRestorePending,
      window.location.hash
    )
  ) {
    return
  }

  window.history.replaceState(
    null,
    document.title,
    `${window.location.pathname}${window.location.search}#/`
  )
}

forceStartupHomeRoute()

const RootMode = import.meta.env.DEV ? Fragment : StrictMode

// emotion cache
const cache = createCache({ key: 'css', prepend: true })

type RootErrorBoundaryState = {
  error: Error | null
}

class RootErrorBoundary extends React.Component<{ children: ReactNode }, RootErrorBoundaryState> {
  state: RootErrorBoundaryState = {
    error: null
  }

  static getDerivedStateFromError(error: Error): RootErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('[renderer] RootErrorBoundary caught an error', error, errorInfo)
    scheduleDevReload(error)
  }

  render(): ReactNode {
    if (!this.state.error) {
      return this.props.children
    }

    return <RootErrorFallback error={this.state.error} />
  }
}

window.addEventListener('error', (event) => {
  console.error('[renderer] window error', event.error || event.message)
  scheduleDevReload(event.error || event.message)
})

window.addEventListener('unhandledrejection', (event) => {
  console.error('[renderer] unhandled rejection', event.reason)
  scheduleDevReload(event.reason)
})

window.addEventListener('pagehide', teardownStore, { once: true })

// The first render must already have the active locale bundle (see ./i18n): no raw keys flash.
void i18nReady
  .then(() => {
    root.render(
      <RootMode>
        <RootErrorBoundary>
          <CacheProvider value={cache}>
            <ThemeProvider theme={theme} defaultMode="dark">
              <CssBaseline />
              <ReduxProvider store={store}>
                <ConfigProvider>
                  <MessageProvider>
                    <ComfyEventProvider>
                      <App />
                      <StartupServices />
                    </ComfyEventProvider>
                  </MessageProvider>
                </ConfigProvider>
              </ReduxProvider>
            </ThemeProvider>
          </CacheProvider>
        </RootErrorBoundary>
      </RootMode>
    )
  })
  .catch((error: unknown) => {
    console.error('[renderer] failed to initialize locale', error)
    root.render(
      <RootErrorFallback error={error instanceof Error ? error : new Error(String(error))} />
    )
  })
