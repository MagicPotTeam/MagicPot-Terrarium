import React from 'react'
import i18n from './i18n'

type RootErrorTextKey =
  | 'app_shell.root_error.title'
  | 'app_shell.root_error.body'
  | 'app_shell.root_error.details'
  | 'app_shell.root_error.unsaved_warning'
  | 'app_shell.root_error.reload'

/**
 * Reads from the i18n singleton without a React provider. Locale initialization itself can
 * fail before main.tsx renders the app; keep this failure path independent of readiness.
 */
function rootErrorText(key: RootErrorTextKey, defaultValue: string): string {
  try {
    if (!i18n.isInitialized) return defaultValue
    return i18n.t(key, { defaultValue }) || defaultValue
  } catch {
    return defaultValue
  }
}

/** Kept independent of providers so it can render when the application root fails. */
export function RootErrorFallback({
  error,
  onReload = () => window.location.reload()
}: {
  error: Error
  onReload?: () => void
}): React.JSX.Element {
  return (
    <div
      style={{
        minHeight: '100vh',
        background: '#111',
        color: '#f5f5f5',
        padding: '24px',
        fontFamily: 'Consolas, monospace'
      }}
    >
      {/* The startup smoke test and the canvas benchmarks detect this screen by the text
          'Renderer crashed', so the title keeps it in every language. */}
      <h2 style={{ marginTop: 0 }}>
        {rootErrorText('app_shell.root_error.title', 'Renderer crashed')}
      </h2>
      <p style={{ color: '#bbb' }}>
        {rootErrorText(
          'app_shell.root_error.body',
          'Something went wrong and this window cannot continue. Reload the app to recover.'
        )}
      </p>
      {error.message ? (
        <p style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{error.message}</p>
      ) : null}
      <p>
        {rootErrorText(
          'app_shell.root_error.unsaved_warning',
          'Reloading may cause unsaved changes to be lost.'
        )}
      </p>
      <button type="button" onClick={onReload}>
        {rootErrorText('app_shell.root_error.reload', 'Reload app')}
      </button>
      <details style={{ marginTop: '16px' }}>
        <summary style={{ cursor: 'pointer', color: '#bbb' }}>
          {rootErrorText('app_shell.root_error.details', 'Error details')}
        </summary>
        <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {error.stack || error.message}
        </pre>
      </details>
    </div>
  )
}
