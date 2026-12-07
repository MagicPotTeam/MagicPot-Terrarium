import { describe, expect, it } from 'vitest'

import type { TabItem } from '../store/slices/layoutSlice'
import { PROJECT_CANVAS_ROUTE_PATH } from '../pages/ProjectCanvasPage/projectCanvasRouting'
import { resolveRouteAfterTabClose } from './tabCloseNavigation'

function projectTab(n: number): TabItem {
  return {
    id: `tab-project-${n}`,
    label: `Project ${n}`,
    routePath: `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-${n}`,
    closable: true
  }
}

const homeTab: TabItem = { id: 'tab-home', label: 'Home', routePath: '/', closable: false }

describe('resolveRouteAfterTabClose', () => {
  it('goes home when the only tab is closed', () => {
    expect(resolveRouteAfterTabClose([projectTab(1)], 'tab-project-1', 'tab-project-1')).toBe('/')
  })

  it('goes home when only the hidden home tab is left', () => {
    expect(
      resolveRouteAfterTabClose([homeTab, projectTab(1)], 'tab-project-1', 'tab-project-1')
    ).toBe('/')
    expect(
      resolveRouteAfterTabClose([projectTab(1), homeTab], 'tab-project-1', 'tab-project-1')
    ).toBe('/')
  })

  it('opens the tab that takes the closed active tab place', () => {
    const tabs = [projectTab(1), projectTab(2), projectTab(3)]

    expect(resolveRouteAfterTabClose(tabs, 'tab-project-1', 'tab-project-1')).toBe(
      `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-2`
    )
    expect(resolveRouteAfterTabClose(tabs, 'tab-project-2', 'tab-project-2')).toBe(
      `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-3`
    )
    expect(resolveRouteAfterTabClose(tabs, 'tab-project-3', 'tab-project-3')).toBe(
      `${PROJECT_CANVAS_ROUTE_PATH}?id=tab-project-2`
    )
  })

  it('resolves a system tab without a saved route from its id', () => {
    const settingsTab: TabItem = {
      id: 'tab-settings',
      label: 'Settings',
      routePath: '',
      closable: true
    }

    expect(
      resolveRouteAfterTabClose([projectTab(1), settingsTab], 'tab-project-1', 'tab-project-1')
    ).toBe('/settings')
  })

  it('does not navigate when an inactive tab is closed', () => {
    expect(
      resolveRouteAfterTabClose([projectTab(1), projectTab(2)], 'tab-project-1', 'tab-project-2')
    ).toBeNull()
  })

  it('does not navigate when the closed tab is not open', () => {
    expect(resolveRouteAfterTabClose([projectTab(1)], 'tab-project-9', 'tab-project-9')).toBeNull()
  })

  it('does not navigate when the next tab has no route', () => {
    const unknownTab: TabItem = {
      id: 'tab-unknown',
      label: 'Unknown',
      routePath: '',
      closable: true
    }

    expect(
      resolveRouteAfterTabClose([projectTab(1), unknownTab], 'tab-project-1', 'tab-project-1')
    ).toBeNull()
  })
})
