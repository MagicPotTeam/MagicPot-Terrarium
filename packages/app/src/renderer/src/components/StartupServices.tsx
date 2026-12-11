import { useEffect } from 'react'
import { loadFallbackLanguage } from '../i18n'

// Share the in-flight import across StrictMode's effect replay; each effect still owns its stop.
let scannerModule: Promise<typeof import('../services/managedMediaReferenceBootstrap')> | undefined

/** Load background storage/scanner code only after React commits the shell. */
export default function StartupServices(): null {
  useEffect(() => {
    void loadFallbackLanguage().catch((error: unknown) => {
      console.error('[renderer] failed to load fallback locale', error)
    })
    let disposed = false
    let stop: (() => void) | undefined
    scannerModule ??= import('../services/managedMediaReferenceBootstrap')
    void scannerModule
      .then(({ startManagedMediaReferenceScanner }) => {
        if (!disposed) stop = startManagedMediaReferenceScanner()
      })
      .catch((error: unknown) => {
        console.error('[renderer] failed to start the managed media reference scanner', error)
      })
    return () => {
      disposed = true
      stop?.()
    }
  }, [])
  return null
}
