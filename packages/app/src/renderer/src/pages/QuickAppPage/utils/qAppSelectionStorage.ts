import {
  renameProjectsDefaultQAppKey,
  setProjectDefaultQAppKey
} from '@renderer/pages/MainPage/projectStore'

const LEGACY_QAPP_STORAGE_KEY = 'qapp.currentQAppKey'
const PROJECT_QAPP_LIST_PREFIX = 'qapp.selected.'

export const getProjectQAppStorageKey = (projectId?: string): string =>
  projectId ? `qapp.currentQAppKey.${projectId}` : LEGACY_QAPP_STORAGE_KEY

// The built-in 3D (Hunyuan3D, Tripo3D), video generation and duplicate check quick apps were
// removed; every built-in key lived under this prefix.
const RETIRED_BUILTIN_QAPP_KEY_PREFIX = '~builtin/'

/** A key saved for a built-in quick app that no longer exists. */
export const isRetiredBuiltinQAppKey = (qAppKey: string): boolean =>
  qAppKey.trim().startsWith(RETIRED_BUILTIN_QAPP_KEY_PREFIX)

const readStoredQAppKey = (storageKey: string): string => {
  const qAppKey = localStorage.getItem(storageKey) || ''
  return isRetiredBuiltinQAppKey(qAppKey) ? '' : qAppKey
}

/** The quick app open for a project; a removed built-in one reads as none. */
export const readCurrentQAppKey = (projectId?: string): string => {
  const storageKey = getProjectQAppStorageKey(projectId)

  try {
    return readStoredQAppKey(storageKey) || readStoredQAppKey(LEGACY_QAPP_STORAGE_KEY)
  } catch {
    return ''
  }
}

export const persistCurrentQAppKey = (projectId: string | undefined, qAppKey: string): void => {
  const storageKey = getProjectQAppStorageKey(projectId)
  const normalizedQAppKey = qAppKey.trim()

  try {
    if (normalizedQAppKey) {
      localStorage.setItem(storageKey, normalizedQAppKey)
      localStorage.setItem(LEGACY_QAPP_STORAGE_KEY, normalizedQAppKey)
      setProjectDefaultQAppKey(projectId, normalizedQAppKey)
      return
    }

    localStorage.removeItem(storageKey)
    localStorage.removeItem(LEGACY_QAPP_STORAGE_KEY)
    setProjectDefaultQAppKey(projectId, '')
  } catch {
    /* ignore storage failures */
  }
}

/**
 * Carries a renamed quick app's key over in what is kept per project: the app each project has
 * open and its list of quick apps. An entry that cannot be read or written keeps the old key; the
 * others still change.
 */
export const renameStoredQAppKey = (fromKey: string, toKey: string): void => {
  if (!fromKey || !toKey || fromKey === toKey) return
  let storageKeys: string[]
  try {
    storageKeys = Array.from({ length: localStorage.length }, (_, index) =>
      localStorage.key(index)
    ).filter((storageKey): storageKey is string => storageKey !== null)
  } catch {
    storageKeys = []
  }
  for (const storageKey of storageKeys) {
    try {
      if (
        storageKey === LEGACY_QAPP_STORAGE_KEY ||
        storageKey.startsWith(`${LEGACY_QAPP_STORAGE_KEY}.`)
      ) {
        if (localStorage.getItem(storageKey) === fromKey) localStorage.setItem(storageKey, toKey)
      } else if (storageKey.startsWith(PROJECT_QAPP_LIST_PREFIX)) {
        const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
        if (Array.isArray(saved) && saved.includes(fromKey)) {
          localStorage.setItem(
            storageKey,
            JSON.stringify(saved.map((entry: unknown) => (entry === fromKey ? toKey : entry)))
          )
        }
      }
    } catch {
      // This entry keeps the old key.
    }
  }
  try {
    renameProjectsDefaultQAppKey(fromKey, toKey)
  } catch {
    /* ignore storage failures */
  }
}
