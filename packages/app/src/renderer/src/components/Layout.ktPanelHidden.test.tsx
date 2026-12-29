import React from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { configureStore } from '@reduxjs/toolkit'
import { Provider, useDispatch, useSelector } from 'react-redux'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Layout from './Layout'
import layoutSlice, {
  setActiveTab,
  toggleRightPanel,
  type LayoutState
} from '../store/slices/layoutSlice'

// The Agent column stands in here: `kt` says whether it holds KohakuTerrarium's page, and
// `mounts` how often a column was made anew, which would end that page.
const column = vi.hoisted(() => ({ kt: true, mounts: 0, unmounts: 0 }))

vi.mock('../store', () => ({
  useAppDispatch: () => useDispatch(),
  useAppSelector: (selector: (state: { layout: LayoutState }) => unknown) => useSelector(selector)
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key })
}))
vi.mock('./TitleBar', () => ({ default: () => null }))
vi.mock('./ActivityBar', () => ({ default: () => null }))
vi.mock('./MainArea', () => ({ default: () => <main>Canvas</main> }))
vi.mock('./SidePanel', () => ({ default: () => null }))
vi.mock('./BottomPanel', () => ({ default: () => null }))
vi.mock('./KtPanel/AgentColumn', async () => {
  const { useEffect } = await import('react')
  function Column({
    projectId,
    onPageHeld
  }: {
    projectId: string
    onPageHeld?(projectId: string, held: boolean): void
  }) {
    useEffect(() => {
      column.mounts += 1
      return () => void (column.unmounts += 1)
    }, [])
    useEffect(() => {
      if (!column.kt) return
      onPageHeld?.(projectId, true)
      return () => onPageHeld?.(projectId, false)
    }, [projectId, onPageHeld])
    return <input aria-label="page" data-project={projectId} />
  }
  return { default: Column }
})

const project = (id: string) => ({ id, label: id, routePath: `/canvas?id=${id}`, closable: true })
const FIRST = 'tab-project-first'
const SECOND = 'tab-project-second'

async function mount() {
  window.history.replaceState(null, '', `/#/canvas?id=${FIRST}`)
  const store = configureStore({
    reducer: { layout: layoutSlice.reducer },
    preloadedState: {
      layout: {
        ...layoutSlice.getInitialState(),
        activeSidePanel: null,
        rightPanelVisible: true,
        bottomPanelVisible: false,
        openTabs: [project(FIRST), project(SECOND)],
        activeTabId: FIRST,
        lastActiveProjectId: FIRST,
        lastRoutePath: `/canvas?id=${FIRST}`,
        startupRestorePending: false,
        startupRestoreSnapshot: null
      }
    }
  })
  render(
    <MemoryRouter initialEntries={[`/canvas?id=${FIRST}`]}>
      <Provider store={store}>
        <Layout />
      </Provider>
    </MemoryRouter>
  )
  await screen.findByLabelText('page')
  return store
}
const run = (store: Awaited<ReturnType<typeof mount>>, action: { type: string }) =>
  act(async () => void store.dispatch(action))
const page = () => screen.queryByLabelText<HTMLInputElement>('page')
const panel = () => document.querySelector<HTMLElement>('[data-workbench-module="agent"]')

beforeEach(() => {
  column.kt = true
  column.mounts = 0
  column.unmounts = 0
})
afterEach(cleanup)

describe("closing the Agent column with KohakuTerrarium's page", () => {
  it('only hides it, takes the keyboard away and shows the same page again', async () => {
    const store = await mount()
    const input = page()!
    input.value = 'attached'
    input.focus()
    expect(document.activeElement).toBe(input)
    await run(store, toggleRightPanel())
    expect(page()).toBe(input)
    expect(panel()).not.toBeVisible()
    expect(document.activeElement).not.toBe(input)
    await run(store, toggleRightPanel())
    expect(page()).toBe(input)
    expect(input.value).toBe('attached')
    expect(panel()).toBeVisible()
    expect([column.mounts, column.unmounts]).toEqual([1, 0])
  })

  it('unmounts the other panel as before', async () => {
    column.kt = false
    const store = await mount()
    await run(store, toggleRightPanel())
    expect(page()).toBeNull()
    expect(panel()).toBeNull()
    expect(column.unmounts).toBe(1)
  })

  it('still ends the page when the project changes, open or closed', async () => {
    const store = await mount()
    await run(store, setActiveTab(SECOND))
    expect(page()!.dataset.project).toBe(SECOND)
    expect([column.mounts, column.unmounts]).toEqual([2, 1])
    await run(store, toggleRightPanel())
    await run(store, setActiveTab(FIRST))
    // A column closed for one project is not made for the next behind the user's back.
    expect(page()).toBeNull()
    expect([column.mounts, column.unmounts]).toEqual([2, 2])
  })
})
