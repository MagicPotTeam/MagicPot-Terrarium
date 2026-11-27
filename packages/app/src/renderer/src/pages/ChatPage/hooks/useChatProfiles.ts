import { useEffect, useMemo, useRef, useState } from 'react'
import { Config, LLMAPIProfile } from '@shared/config/config'
import { rendererHostExtensionApiV1 } from '@renderer/extensions/generatedRegistry'
import { resolveRemoteChatServer } from '@shared/llm/remoteChatDestination'
import {
  buildChatProfileCatalog,
  buildRemoteLlmServerErrorMessage,
  buildRemoteLlmServerHeaders,
  getRemoteLlmServerAccessToken,
  getRemoteLlmServerOrigin,
  isChatProfileDiscoveryCandidate,
  normalizeRemoteLlmProfiles
} from '@renderer/utils/llmProfileUtils'

const EMPTY_REMOTE_PROFILES: LLMAPIProfile[] = []

/** LLM profiles belong to the current request destination, not to the pane. */
export function useChatProfiles(config: Config, isReady: boolean, enabled: boolean = true) {
  const [remoteSnapshot, setRemoteSnapshot] = useState<{
    origin: string
    token: string
    profiles: LLMAPIProfile[]
  } | null>(null)
  const [discoveredModelsByProfileId, setDiscoveredModelsByProfileId] = useState<
    Record<string, string[]>
  >({})
  const discoveryGenerationRef = useRef(0)
  const remoteLlmServerOrigin = useMemo(() => {
    try {
      return resolveRemoteChatServer(getRemoteLlmServerOrigin(config)).endpointBase
    } catch {
      // An address being edited can be temporarily invalid. Do not discover profiles for it.
      return ''
    }
  }, [config])
  const remoteLlmServerAccessToken = useMemo(() => getRemoteLlmServerAccessToken(config), [config])
  const remoteLlmServerHeaders = useMemo(() => buildRemoteLlmServerHeaders(config), [config])
  const useRemoteLlm = Boolean(config?.use_remote_llm)
  const remoteProfiles =
    useRemoteLlm &&
    remoteSnapshot?.origin === remoteLlmServerOrigin &&
    remoteSnapshot.token === remoteLlmServerAccessToken
      ? remoteSnapshot.profiles
      : EMPTY_REMOTE_PROFILES

  useEffect(() => {
    if (!enabled || !useRemoteLlm || !remoteLlmServerOrigin) return

    let cancelled = false
    const ac = new AbortController()
    const tid = setTimeout(() => ac.abort(), 30000)
    fetch(`${remoteLlmServerOrigin}/api/profiles`, {
      headers: remoteLlmServerHeaders,
      signal: ac.signal
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(buildRemoteLlmServerErrorMessage('profiles', res, await res.text()))
        }
        return res.json()
      })
      .then((data) => {
        if (cancelled) return
        setRemoteSnapshot({
          origin: remoteLlmServerOrigin,
          token: remoteLlmServerAccessToken,
          profiles: normalizeRemoteLlmProfiles(data)
        })
      })
      .catch((err) => {
        if (cancelled) return
        console.warn('[ChatPage] Failed to load remote LLM profiles:', err)
        setRemoteSnapshot(null)
      })
      .finally(() => clearTimeout(tid))

    return () => {
      cancelled = true
      ac.abort()
      clearTimeout(tid)
    }
  }, [
    enabled,
    remoteLlmServerAccessToken,
    remoteLlmServerHeaders,
    remoteLlmServerOrigin,
    isReady,
    useRemoteLlm
  ])

  useEffect(() => {
    const generation = ++discoveryGenerationRef.current
    const configuredProfiles = config?.llm_config?.api_profiles || []
    const discoveryProfiles = configuredProfiles.filter(isChatProfileDiscoveryCandidate)
    const configuredProfileIds = new Set(configuredProfiles.map((profile) => profile.id))
    const discoverModelNames = rendererHostExtensionApiV1.chat?.discoverModelNames
    const compatibilityProbeProfiles = discoverModelNames
      ? configuredProfiles.filter(
          (profile) =>
            profile.auth_mode !== 'codex_oauth' &&
            profile.call_type !== 'codex' &&
            profile.call_type !== 'cliproxyapi' &&
            !isChatProfileDiscoveryCandidate(profile)
        )
      : []
    const profiles = [...discoveryProfiles, ...compatibilityProbeProfiles]
    const discoveryProfileIds = new Set(discoveryProfiles.map((profile) => profile.id))

    // Configuration can change while this pane is inactive. Drop discoveries whose
    // base profile no longer exists, but retain valid discoveries across deactivation.
    setDiscoveredModelsByProfileId((current) => {
      const retained = Object.fromEntries(
        Object.entries(current).filter(
          ([profileId]) => !useRemoteLlm && configuredProfileIds.has(profileId)
        )
      )
      return Object.keys(retained).length === Object.keys(current).length ? current : retained
    })

    if (!enabled || !isReady || useRemoteLlm || profiles.length === 0) return

    const controller = new AbortController()
    void Promise.all(
      profiles.map(async (profile) => {
        try {
          if (controller.signal.aborted) return null
          const modelNames = await discoverModelNames?.(profile)
          return discoveryProfileIds.has(profile.id)
            ? ([profile.id, modelNames || []] as const)
            : null
        } catch (error) {
          console.warn('[ChatPage] Failed to discover CLIProxyAPI/Codex models:', error)
          return null
        }
      })
    ).then((entries) => {
      if (controller.signal.aborted || discoveryGenerationRef.current !== generation) return

      // Successful results replace active discoveries (including an explicit empty
      // result). Failed results retain the last known-good models.
      setDiscoveredModelsByProfileId((current) => {
        const next = { ...current }
        for (const entry of entries) {
          if (entry) next[entry[0]] = entry[1]
        }
        return next
      })
    })

    return () => {
      controller.abort()
    }
  }, [config?.llm_config?.api_profiles, enabled, isReady, useRemoteLlm])

  const catalog = useMemo(
    () => buildChatProfileCatalog(config, remoteProfiles, discoveredModelsByProfileId),
    [config, discoveredModelsByProfileId, remoteProfiles]
  )

  return { ...catalog, remoteProfiles }
}
