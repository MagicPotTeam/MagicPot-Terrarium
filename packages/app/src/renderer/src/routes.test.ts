import { describe, expect, it } from 'vitest'
import { getPathById, getRouteById, getRouteByPath, getSidebarRoutes } from './routes'
import {
  LEGACY_PROJECT_WEBGL_ROUTE_PATH,
  PROJECT_CANVAS_ROUTE_PATH
} from './pages/ProjectCanvasPage/projectCanvasRouting'

describe('routes', () => {
  it('registers a distinct lazy management route hidden from the sidebar without reviving removed Studio', () => {
    const management = getRouteByPath('/agent-management')
    expect(management).toMatchObject({
      id: 'agent_management',
      path: '/agent-management',
      showInSidebar: false
    })
    expect((management?.Page as unknown as { $$typeof?: symbol })?.$$typeof).toBe(
      Symbol.for('react.lazy')
    )
    expect(getSidebarRoutes().some((route) => route.path === '/agent-management')).toBe(false)
    expect(getRouteByPath('/agent-studio')).toBeUndefined()
  })
  it('does not expose the removed custom target, custom skill and plugin package pages', () => {
    expect(getRouteByPath('/target-manager')).toBeUndefined()
    expect(getRouteByPath('/custom-skill-manager')).toBeUndefined()
    expect(getRouteByPath('/workshop/plugins')).toBeUndefined()
  })

  it('does not expose the removed workspace route anymore', () => {
    expect(getRouteByPath('/workspace')).toBeUndefined()
  })

  it('does not expose the removed browser route anymore', () => {
    expect(getRouteByPath('/browser')).toBeUndefined()
  })

  it('does not expose the removed Agent Studio route anymore', () => {
    expect(getRouteByPath('/agent-studio')).toBeUndefined()
  })

  it('registers ProjectCanvas as the canonical project surface and preserves a legacy WebGL alias', () => {
    expect(getRouteByPath(PROJECT_CANVAS_ROUTE_PATH)?.id).toBe('project_canvas')
    expect(getRouteById('project_canvas')?.path).toBe(PROJECT_CANVAS_ROUTE_PATH)
    expect(getPathById('project_canvas')).toBe(PROJECT_CANVAS_ROUTE_PATH)
    expect(getRouteByPath(LEGACY_PROJECT_WEBGL_ROUTE_PATH)?.id).toBe('project_webgl_legacy')
  })
})
