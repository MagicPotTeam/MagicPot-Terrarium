import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

import { renderKtLlmProfilesYaml } from './ktEnvironment'
import { KtModelProfiles } from './ktModelProfiles'

const tempRoots: string[] = []

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function parseProfiles(text: string): Record<string, unknown> {
  const parsed: unknown = parse(text)
  if (!isRecord(parsed)) throw new Error('profiles yaml did not parse to an object')
  return parsed
}

function magicpotPresets(text: string): Record<string, unknown> {
  const parsed = parseProfiles(text)
  const presets = parsed.presets
  if (!isRecord(presets)) throw new Error('missing presets')
  const magicpot = presets.magicpot
  if (!isRecord(magicpot)) throw new Error('missing presets.magicpot')
  return magicpot
}

async function makeWorkspace(): Promise<{
  root: string
  userDataDir: string
  configDir: string
  filePath: string
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-model-profiles-'))
  tempRoots.push(root)
  const userDataDir = path.join(root, 'user-data')
  const configDir = path.join(userDataDir, 'kt', 'config')
  const filePath = path.join(configDir, 'llm_profiles.yaml')
  return { root, userDataDir, configDir, filePath }
}

async function failureMessage(action: Promise<unknown>): Promise<string> {
  try {
    await action
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected operation to fail')
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    try {
      await fs.rm(root, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of test temp directories.
    }
  }
})

describe('KtModelProfiles', () => {
  it('registers two conversations, updates a length, and preserves the base yaml', async () => {
    const { userDataDir, filePath } = await makeWorkspace()
    const profiles = new KtModelProfiles(userDataDir)

    await profiles.set('magicpot_aaa', 128000)
    await profiles.set('magicpot_bbb', 64000)
    let raw = await fs.readFile(filePath, 'utf8')
    expect(raw.startsWith(renderKtLlmProfilesYaml())).toBe(true)
    let presets = magicpotPresets(raw)
    expect(presets.agent).toEqual({ model: 'magicpot-agent' })
    expect(presets.magicpot_aaa).toEqual({ model: 'magicpot_aaa', max_context: 128000 })
    expect(presets.magicpot_bbb).toEqual({ model: 'magicpot_bbb', max_context: 64000 })
    const parsed = parseProfiles(raw)
    expect(parsed.version).toBe(3)
    expect(parsed.backends).toEqual({
      magicpot: {
        backend_type: 'openai',
        base_url: '${MAGICPOT_KT_MODEL_URL}',
        api_key_env: 'MAGICPOT_KT_MODEL_TOKEN',
        api_dialect: 'generic'
      }
    })

    await profiles.set('magicpot_aaa', 256000)
    raw = await fs.readFile(filePath, 'utf8')
    presets = magicpotPresets(raw)
    expect(presets.magicpot_aaa).toEqual({ model: 'magicpot_aaa', max_context: 256000 })
    expect(presets.magicpot_bbb).toEqual({ model: 'magicpot_bbb', max_context: 64000 })
    expect(presets.agent).toEqual({ model: 'magicpot-agent' })
  })

  it('writes again for the same registration after the file was externally rewritten to base', async () => {
    const { userDataDir, filePath } = await makeWorkspace()
    const profiles = new KtModelProfiles(userDataDir)

    await profiles.set('conv_same', 128000)
    const first = await fs.readFile(filePath, 'utf8')
    await fs.writeFile(filePath, renderKtLlmProfilesYaml(), 'utf8')
    expect(await fs.readFile(filePath, 'utf8')).toBe(renderKtLlmProfilesYaml())

    await profiles.set('conv_same', 128000)
    const second = await fs.readFile(filePath, 'utf8')
    expect(second).toBe(first)
    expect(magicpotPresets(second).conv_same).toEqual({
      model: 'conv_same',
      max_context: 128000
    })
  })

  it('serializes 20 simultaneous registrations without losing any entry', async () => {
    const { userDataDir, filePath } = await makeWorkspace()
    const profiles = new KtModelProfiles(userDataDir)
    const ids = Array.from({ length: 20 }, (_, index) => `conv_${String(index)}_x`)

    await Promise.all(ids.map((id, index) => profiles.set(id, 100000 + index)))

    const raw = await fs.readFile(filePath, 'utf8')
    const presets = magicpotPresets(raw)
    expect(Object.keys(presets).sort()).toEqual(['agent', ...ids].sort())
    for (const [index, id] of ids.entries()) {
      expect(presets[id]).toEqual({ model: id, max_context: 100000 + index })
    }
  })

  it('does not keep a failed registration in memory or poison later calls, and cleans temp files', async () => {
    const { userDataDir, configDir, filePath } = await makeWorkspace()
    const profiles = new KtModelProfiles(userDataDir)
    await fs.mkdir(filePath, { recursive: true })
    await fs.writeFile(path.join(filePath, 'blocker.txt'), 'block rename', 'utf8')

    const message = await failureMessage(profiles.set('conv_failed', 128000))
    expect(message).toContain(filePath)
    expect(await pathExists(filePath)).toBe(true)
    const afterFailure = (await fs.readdir(configDir)).sort()
    expect(afterFailure).toEqual(['llm_profiles.yaml'])
    expect(afterFailure.some((name) => name.endsWith('.tmp'))).toBe(false)

    await fs.rm(filePath, { recursive: true, force: true })
    await profiles.set('conv_after', 64000)
    let raw = await fs.readFile(filePath, 'utf8')
    let presets = magicpotPresets(raw)
    expect(presets.conv_after).toEqual({ model: 'conv_after', max_context: 64000 })
    expect(Object.hasOwn(presets, 'conv_failed')).toBe(false)

    await profiles.set('conv_failed', 128000)
    raw = await fs.readFile(filePath, 'utf8')
    presets = magicpotPresets(raw)
    expect(presets.conv_after).toEqual({ model: 'conv_after', max_context: 64000 })
    expect(presets.conv_failed).toEqual({ model: 'conv_failed', max_context: 128000 })
  })

  it('rejects invalid creature ids and context lengths without writing', async () => {
    const { userDataDir, filePath } = await makeWorkspace()
    const profiles = new KtModelProfiles(userDataDir)

    for (const id of ['', 'has space', 'a/b', 'a.b', '中文', 'a:b', 'a@b']) {
      await expect(profiles.set(id, 128000)).rejects.toThrow(/creatureId/)
    }
    await expect(profiles.set('agent', 128000)).rejects.toThrow(/creatureId/)
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(profiles.set('valid_id', value)).rejects.toThrow(/contextTokens/)
    }
    expect(await pathExists(filePath)).toBe(false)

    await profiles.set('valid_id', 32000)
    const raw = await fs.readFile(filePath, 'utf8')
    expect(magicpotPresets(raw).valid_id).toEqual({ model: 'valid_id', max_context: 32000 })
  })

  it('quotes numeric-looking ids in both keys and model values', async () => {
    const { userDataDir, filePath } = await makeWorkspace()
    const profiles = new KtModelProfiles(userDataDir)

    await profiles.set('123', 128000)
    await profiles.set('1e5', 64000)
    const raw = await fs.readFile(filePath, 'utf8')
    expect(raw).toContain("    '123':\n      model: '123'\n      max_context: 128000\n")
    expect(raw).toContain("    '1e5':\n      model: '1e5'\n      max_context: 64000\n")

    const presets = magicpotPresets(raw)
    expect(Object.hasOwn(presets, '123')).toBe(true)
    expect(Object.hasOwn(presets, '1e5')).toBe(true)
    expect(presets['123']).toEqual({ model: '123', max_context: 128000 })
    expect(presets['1e5']).toEqual({ model: '1e5', max_context: 64000 })
  })
})
