import { useEffect, useRef } from 'react'
import { useConfig } from '../hooks/useConfig'
import { api } from '../utils/windowUtils'

/**
 * Copies the custom-skill folder into config once per app run.
 *
 * Chat reads skills from `llm_config.customSkills`. The folder is seeded with the bundled skills
 * when it is first listed, and it is the only place skills are edited now that the in-app skill
 * manager is gone, so the folder wins when the two differ. An empty folder leaves config alone:
 * older installs may still keep their skills only in config.
 */
export default function CustomSkillFolderSyncBridge(): null {
  const { config, isReady, updateConfig } = useConfig()
  const started = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (!isReady || !config || started.current) return
    started.current = true
    const configSkills = config.llm_config?.customSkills ?? []
    const configCategories = config.llm_config?.customSkillCategories ?? []
    void (async () => {
      try {
        const { skills = [], categories = [] } = await api().svcCustomSkill.listCustomSkills({})
        if (!alive.current || (skills.length === 0 && categories.length === 0)) return
        if (
          JSON.stringify(skills) === JSON.stringify(configSkills) &&
          JSON.stringify(categories) === JSON.stringify(configCategories)
        ) {
          return
        }
        await updateConfig({
          llm_config: { customSkills: skills, customSkillCategories: categories }
        })
      } catch (error) {
        console.error('[CustomSkills] Failed to sync the skill folder into config.', error)
      }
    })()
  }, [config, isReady, updateConfig])

  return null
}
