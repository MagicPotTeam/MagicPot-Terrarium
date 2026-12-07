import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import CustomSkillFolderSyncBridge from './CustomSkillFolderSyncBridge'

const h = vi.hoisted(() => ({
  config: { llm_config: { customSkills: [] as unknown[], customSkillCategories: [] as string[] } },
  listCustomSkills: vi.fn(),
  updateConfig: vi.fn()
}))

vi.mock('../hooks/useConfig', () => ({
  useConfig: () => ({ config: h.config, isReady: true, updateConfig: h.updateConfig })
}))
vi.mock('../utils/windowUtils', () => ({
  api: () => ({ svcCustomSkill: { listCustomSkills: h.listCustomSkills } })
}))

const skill = {
  id: 'fixture-skill',
  category: 'fixture',
  skillName: 'Fixture',
  prompt: 'p',
  type: 'prompt'
}

beforeEach(() => {
  h.config = { llm_config: { customSkills: [], customSkillCategories: [] } }
  h.listCustomSkills.mockReset()
  h.updateConfig.mockReset().mockResolvedValue(undefined)
})

describe('CustomSkillFolderSyncBridge', () => {
  it('copies the seeded skill folder into config', async () => {
    h.listCustomSkills.mockResolvedValue({ skills: [skill], categories: ['fixture'] })
    render(<CustomSkillFolderSyncBridge />)

    await waitFor(() =>
      expect(h.updateConfig).toHaveBeenCalledWith({
        llm_config: { customSkills: [skill], customSkillCategories: ['fixture'] }
      })
    )
    expect(h.listCustomSkills).toHaveBeenCalledTimes(1)
  })

  it('leaves config alone when it already matches the folder', async () => {
    h.config = { llm_config: { customSkills: [skill], customSkillCategories: ['fixture'] } }
    h.listCustomSkills.mockResolvedValue({ skills: [skill], categories: ['fixture'] })
    render(<CustomSkillFolderSyncBridge />)

    await waitFor(() => expect(h.listCustomSkills).toHaveBeenCalled())
    await Promise.resolve()
    expect(h.updateConfig).not.toHaveBeenCalled()
  })

  it('keeps skills that live only in config when the folder is empty', async () => {
    h.config = { llm_config: { customSkills: [skill], customSkillCategories: ['fixture'] } }
    h.listCustomSkills.mockResolvedValue({ skills: [], categories: [] })
    render(<CustomSkillFolderSyncBridge />)

    await waitFor(() => expect(h.listCustomSkills).toHaveBeenCalled())
    await Promise.resolve()
    expect(h.updateConfig).not.toHaveBeenCalled()
  })
})
