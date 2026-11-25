import { createHash } from 'node:crypto'
import type { Config, LLMAPIProfile } from '@shared/config/config'
import type { LLMChatReq } from '@shared/api/svcLLMProxy'
import type { FetchImpl } from '@shared/llm'
import {
  resolveExplicitCodexImageCapability,
  resolveCodexThreadImageCapability
} from '@shared/extensions/codexImageProfile'
import { parseCodexModelProfileId } from '@shared/extensions/codexModelCatalog'
import type { ImageModelCooldown } from './codexImageModelCooldownStore'
import { CodexImageClient, type CodexImageAuth, type CodexImageOptions } from './codexImageClient'

/** Pure MAIN factory: selected profile only, never an arbitrary credential scan.
 * Does no login, discovery, network or disk work during tool discovery.
 */
export function createCodexThreadImageGenerator(
  request: LLMChatReq,
  options: {
    config: Config
    currentConfig(): Config
    cooldown?: ImageModelCooldown
    fetchImpl?: FetchImpl
    explicit?: boolean
  }
) {
  const sourceId = parseCodexModelProfileId(request.profileId)?.profileId ?? request.profileId
  if (!sourceId) return undefined
  if (
    options.config.use_remote_llm ||
    request.profileScope === 'qapp' ||
    request.comparisonRouting ||
    request.skillRuntime ||
    request.imageRequest ||
    request.videoGenerationOptions ||
    (request.imageGenerationOptions &&
      (request.imageGenerationOptions.enabled !== false ||
        Object.keys(request.imageGenerationOptions).some((key) => key !== 'enabled')))
  )
    return undefined
  const capability = options.explicit
    ? resolveExplicitCodexImageCapability(options.config, sourceId)
    : resolveCodexThreadImageCapability(options.config, sourceId)
  if (!capability) return undefined
  const { sourceProfileId, imageProfileId: id, backend, endpoint } = capability
  const sourceMatches = options.config.llm_config.api_profiles.filter(
    (profile) => profile.id === sourceProfileId
  )
  const matches = options.config.llm_config.api_profiles.filter((profile) => profile.id === id)
  if (sourceMatches.length !== 1 || matches.length !== 1) return undefined
  const sourceSnapshot = structuredClone(sourceMatches[0])
  const profile = structuredClone(matches[0])
  const auth: CodexImageAuth =
    backend !== 'codex-json-oauth'
      ? { mode: 'api-key', baseUrl: endpoint, apiKey: profile.api_key }
      : { mode: 'oauth' }
  const digest = (value: LLMAPIProfile) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const expected = digest(profile)
  const expectedSource = digest(sourceSnapshot)
  const assertCurrent = () => {
    const config = options.currentConfig()
    const sources = config.llm_config.api_profiles.filter(
      (candidate) => candidate.id === sourceProfileId
    )
    const targets = config.llm_config.api_profiles.filter((candidate) => candidate.id === id)
    if (
      config.use_remote_llm ||
      sources.length !== 1 ||
      targets.length !== 1 ||
      digest(sources[0]) !== expectedSource ||
      digest(targets[0]) !== expected
    )
      throw new Error('Selected image backend changed; start a new Agent thread request.')
  }
  // GIF output follows the backend: the Codex JSON image routes take output_format gif, the
  // OpenAI images API has no GIF output. Every GIF request still waits for formal approval.
  const gifEnabled = backend !== 'openai-images-api-key'
  const client = new CodexImageClient({
    cooldown: options.cooldown,
    auth,
    enableGif: gifEnabled,
    multipartEdits: backend === 'openai-images-api-key',
    fetchImpl: options.fetchImpl ?? globalThis.fetch.bind(globalThis)
  })
  function guarded(params: CodexImageOptions & { signal: AbortSignal }) {
    const { signal, assertLive } = params
    const check = () => {
      signal.throwIfAborted()
      assertLive?.()
      assertCurrent()
    }
    check()
    return { ...params, signal, assertLive: check }
  }
  return {
    directStillGeneration: true,
    gifEnabled,
    approval: { backend, endpoint, profileId: id },
    assertCurrent,
    acceptManagedResult: client.acceptManagedResult.bind(client),
    async generate(
      prompt: string,
      params: CodexImageOptions & { transparentBackground: boolean; signal: AbortSignal }
    ) {
      const options = guarded(params)
      const result = await client.generate(prompt, options)
      options.assertLive()
      return result
    },
    async edit(
      prompt: string,
      images: readonly string[],
      params: CodexImageOptions & { transparentBackground: boolean; signal: AbortSignal }
    ) {
      const options = guarded(params)
      const result = await client.edit(prompt, images, options)
      options.assertLive()
      return result
    }
  }
}
