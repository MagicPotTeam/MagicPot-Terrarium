import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useMessage } from '@renderer/hooks/useMessage'
import { toProjectCanvasRoutePath } from '../pages/ProjectCanvasPage/projectCanvasRouting'
import {
  createProjectRecord,
  listProjects,
  saveProjects,
  trySaveProjects
} from '../pages/MainPage/projectStore'
import { useAppDispatch } from '../store'
import { openTab } from '../store/slices/layoutSlice'
import { getCanvasProjectName, isCanvasSceneFile } from './canvasProjectDropUtils'

const CANVAS_DROP_SURFACE_SELECTOR = '[data-project-canvas-drop-surface="true"]'

function isCanvasSurfaceDrop(event: DragEvent): boolean {
  if (event.target instanceof Element && event.target.closest(CANVAS_DROP_SURFACE_SELECTOR)) {
    return true
  }
  return document
    .elementsFromPoint(event.clientX, event.clientY)
    .some((element) => element.closest(CANVAS_DROP_SURFACE_SELECTOR))
}

const CanvasProjectDropBridge = () => {
  const dispatch = useAppDispatch()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const { notifyError } = useMessage()

  useEffect(() => {
    const handleDragOver = (event: DragEvent) => {
      const files = Array.from(event.dataTransfer?.files || [])
      if (files.some(isCanvasSceneFile) && !isCanvasSurfaceDrop(event)) {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      }
    }

    const handleDrop = async (event: DragEvent) => {
      if (isCanvasSurfaceDrop(event)) return
      const file = Array.from(event.dataTransfer?.files || []).find(isCanvasSceneFile)
      if (!file) return

      event.preventDefault()
      event.stopImmediatePropagation()

      const projectName = getCanvasProjectName(file.name, t('project.canvas_drop_default_name'))
      const projectId = `tab-project-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      let importStarted = false
      let projectListed = false
      let storage: typeof import('../pages/ProjectCanvasPage/canvasStorage') | undefined

      try {
        // Load only for an actual drop, inside the error boundary so a missing chunk uses
        // the same notification as an import failure and never leaves partial project data.
        storage = await import('../pages/ProjectCanvasPage/canvasStorage')
        // Pure, so it runs first: a name it refuses never leaves imported data behind.
        const project = createProjectRecord({
          id: projectId,
          name: projectName,
          createdAt: Date.now()
        })
        importStarted = true
        const imported = await storage.importCanvasFile(file, projectId)
        // New projects go first, as on the main page.
        if (!trySaveProjects([project, ...listProjects()])) {
          throw new Error('The project list could not be saved.')
        }
        projectListed = true
        await storage.saveCanvasItems(
          imported.items,
          projectId,
          imported.groups,
          imported.groupBranches,
          imported.figmaBinding
        )
        // Opening the tab is the feedback: openTab also makes it the active tab.
        const routePath = toProjectCanvasRoutePath(projectId)
        dispatch(openTab({ id: projectId, label: projectName, routePath, closable: true }))
        navigate(routePath)
      } catch (error) {
        console.error('[Canvas Import] Failed to open dropped project:', error)
        if (projectListed) saveProjects(listProjects().filter((entry) => entry.id !== projectId))
        notifyError(t('project.canvas_drop_failed', { name: file.name }))
        // Nothing stays behind for a project that was never opened. Best effort, and not
        // awaited: storage that never answers must not hold back the notice above.
        if (importStarted && storage) {
          void storage.purgeCanvasStorage(projectId).catch((purgeError: unknown) => {
            console.warn('[Canvas Import] Could not remove the dropped project data:', purgeError)
          })
        }
      }
    }

    document.addEventListener('dragover', handleDragOver, true)
    document.addEventListener('drop', handleDrop, true)
    return () => {
      document.removeEventListener('dragover', handleDragOver, true)
      document.removeEventListener('drop', handleDrop, true)
    }
  }, [dispatch, navigate, notifyError, t])

  return null
}

export default CanvasProjectDropBridge
