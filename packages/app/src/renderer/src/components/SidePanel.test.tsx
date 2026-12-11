import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { QueueItem, Workflow } from '@shared/comfy/types'
import SidePanel, { type QueueState } from './SidePanel'
import { formatQueueTimestamp } from './sidePanelQueueUtils'

const dispatchMock = vi.fn()
const notifyErrorMock = vi.fn()
const notifySuccessMock = vi.fn()
const getObjectInfoMock = vi.fn(async () => ({}))
const watchQueueMock = vi.fn(
  async (_request: unknown, _handlers: { onData: (state: QueueState) => void }) => undefined
)
const cancelQueueItemMock = vi.fn(async (_request: { prompt_id: string }) => undefined)
const setObjectInfosMock = vi.fn()
const listBatchJobsMock = vi.fn(async (): Promise<{ jobs: unknown[] }> => ({ jobs: [] }))
const getQueueMock = vi.fn(async () => ({ queue_running: [], queue_pending: [], queue_error: [] }))
const qAppMenuRenders = { count: 0 }
// Read by the mocks at render time, so a test can change them before it renders.
const i18nState = { language: 'zh-CN' }
const comfyStatusMock = vi.hoisted(() => ({ initialConnected: true }))
// A tiny store behind the mocked comfyStatus hooks: the selector subscribes to it, so a reconnect
// (setIsConnected) re-renders the panel like the real store subscription would. reset() runs per
// test; the first snapshot is created lazily at render time and reads comfyStatusMock, which a
// test may still change between beforeEach and render (vi.hoisted keeps it alive at mock time).
const comfyStatusStore = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let snapshot: { isConnected: boolean; objectInfos: Record<string, unknown> } | null = null
  const getSnapshot = () =>
    (snapshot ??= { isConnected: comfyStatusMock.initialConnected, objectInfos: {} })
  return {
    reset: () => {
      snapshot = null
      listeners.clear()
    },
    setIsConnected: (value: boolean) => {
      if (getSnapshot().isConnected !== value) {
        snapshot = { ...getSnapshot(), isConnected: value }
        listeners.forEach((listener) => listener())
      }
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot
  }
})
const comfyProcessMock = { isRunning: false }
const configUtilsState = { managedComfyAvailable: true }
let comfyEventCallback: ((event: { type: string; data: Record<string, unknown> }) => void) | null =
  null

vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifySuccess: notifySuccessMock,
    notifyError: notifyErrorMock
  })
}))

vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    configUtils: {
      isManagedComfyUICommandAvailable: () => configUtilsState.managedComfyAvailable
    }
  })
}))

vi.mock('@renderer/hooks/useComfyEvent', () => ({
  useComfyEventCallback: (
    callback: (event: { type: string; data: Record<string, unknown> }) => void
  ) => {
    comfyEventCallback = callback
  }
}))

// Keeps the connection state like the store does, so a failed refresh turns the button red.
vi.mock('@renderer/store/hooks/comfyStatus', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useComfyStatus: () => ({
      state: comfyStatusStore.getSnapshot(),
      setIsConnected: comfyStatusStore.setIsConnected,
      setObjectInfos: setObjectInfosMock
    }),
    useComfyStatusActions: () => ({
      setIsConnected: comfyStatusStore.setIsConnected,
      setObjectInfos: setObjectInfosMock
    }),
    useComfyStatusSelector: <T,>(
      selector: (state: { isConnected: boolean; objectInfos: Record<string, unknown> }) => T
    ): T => selector(useSyncExternalStore(comfyStatusStore.subscribe, comfyStatusStore.getSnapshot))
  }
})

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcComfy: {
      getObjectInfo: getObjectInfoMock,
      watchQueue: watchQueueMock,
      cancelQueueItem: cancelQueueItemMock,
      getQueue: getQueueMock
    },
    svcComfyBatch: {
      listJobs: listBatchJobsMock
    }
  })
}))

vi.mock('../store', () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      layout: {
        activeSidePanel: 'quickapp',
        openTabs: []
      },
      comfyProcess: { isRunning: comfyProcessMock.isRunning }
    })
}))

vi.mock('../store/slices/layoutSlice', () => ({
  closeSidePanel: () => ({ type: 'closeSidePanel' })
}))

// Shows the quick app the panel has open and the props it passes, without the real list.
vi.mock('../pages/QuickAppPage/components/QAppMenu', () => ({
  default: ({
    currentQAppKey,
    setCurrentQAppKey,
    ...props
  }: {
    currentQAppKey: string
    setCurrentQAppKey: (key: string) => void
  }) => {
    qAppMenuRenders.count += 1
    return (
      <div>
        <div>{`Current Quick App: ${currentQAppKey || '(none)'}`}</div>
        <div>{`Menu Props: ${Object.keys(props).sort().join(',')}`}</div>
        <button type="button" onClick={() => setCurrentQAppKey('Flux/text2img')}>
          Open Flux
        </button>
      </div>
    )
  }
}))

vi.mock('../pages/FileBrowserPage/ModelPage', () => ({
  default: ({ variant }: { variant?: string }) => <div>Model Browser: {variant ?? 'page'}</div>
}))

// The panel's own keys read the real locale files, so the header and queue show the text each
// language really shows. Other keys show their defaultValue or the key itself.
vi.mock('react-i18next', async () => {
  const { scopedLocaleTranslator } = await import('@renderer/testUtils/localeTranslator')
  const prefixes = ['quickapp.', 'menu.', 'qapp.batch.']
  const fallback = (key: string, options?: Record<string, unknown>) =>
    typeof options?.defaultValue === 'string' ? options.defaultValue : key
  const translators = {
    'zh-CN': scopedLocaleTranslator('zh-CN', prefixes, fallback),
    'en-US': scopedLocaleTranslator('en-US', prefixes, fallback)
  }
  return {
    useTranslation: () => ({
      i18n: { language: i18nState.language },
      t: i18nState.language === 'en-US' ? translators['en-US'] : translators['zh-CN']
    })
  }
})

const queueItem = (promptId: string): QueueItem => [
  0,
  promptId,
  {} as Workflow,
  { client_id: 'test-client' },
  []
]

// The header tabs are the buttons that say whether they are pressed.
const headerTabs = () =>
  screen
    .getAllByRole('button')
    .filter((button) => button.hasAttribute('aria-pressed'))
    .map((button) => ({
      label: button.textContent,
      pressed: button.getAttribute('aria-pressed') === 'true'
    }))

const switchQApp = (detail: Record<string, unknown>) =>
  act(() => {
    window.dispatchEvent(new CustomEvent('qapp:switch', { detail }))
  })

describe('SidePanel', () => {
  beforeEach(() => {
    dispatchMock.mockClear()
    comfyStatusStore.reset()
    notifyErrorMock.mockClear()
    notifySuccessMock.mockClear()
    getObjectInfoMock.mockReset()
    getObjectInfoMock.mockImplementation(async () => ({}))
    watchQueueMock.mockReset()
    watchQueueMock.mockImplementation(async () => undefined)
    cancelQueueItemMock.mockClear()
    setObjectInfosMock.mockClear()
    comfyEventCallback = null
    i18nState.language = 'zh-CN'
    comfyStatusMock.initialConnected = true
    comfyProcessMock.isRunning = false
    configUtilsState.managedComfyAvailable = true

    localStorage.clear()
    sessionStorage.clear()
  })

  it('shows exactly the quick app and model tabs in the header, quick apps first', async () => {
    render(<SidePanel />)

    expect(await screen.findByText('Current Quick App: (none)')).toBeTruthy()
    expect(headerTabs()).toEqual([
      { label: '快应用', pressed: true },
      { label: '模型', pressed: false }
    ])
    // The first tab carries the panel's name; there is no separate title or category.
    expect(screen.getAllByText('快应用')).toHaveLength(1)
    for (const removed of ['图像', '3D', '视频', '检查', '更多分类']) {
      expect(screen.queryByRole('button', { name: removed })).toBeNull()
    }
    expect(screen.getByRole('button', { name: '刷新状态' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '关闭面板' })).toBeTruthy()
    expect(screen.getByText('Menu Props: isRunning,onRunClick,renderExpandedContent')).toBeTruthy()
  })

  it('keeps both en-US tabs in the header at the narrowest panel width', async () => {
    i18nState.language = 'en-US'
    render(<SidePanel width={360} />)

    expect(await screen.findByRole('button', { name: 'Quick Apps' })).toBeTruthy()
    expect(headerTabs()).toEqual([
      { label: 'Quick Apps', pressed: true },
      { label: 'Models', pressed: false }
    ])
    expect(screen.queryByRole('button', { name: 'More categories' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Refresh status' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close panel' })).toBeTruthy()
  })

  it.each([
    '~builtin/hunyuan3d/concept',
    '~builtin/tripo3d/concept',
    '~builtin/video-generation',
    '~builtin/inspection/duplicate-check'
  ])('opens with nothing selected when the saved quick app is the removed %s', async (key) => {
    localStorage.setItem('qapp.currentQAppKey', key)
    localStorage.setItem('qapp.currentQAppKey.tab-project-old', key)

    render(<SidePanel projectId="tab-project-old" />)

    expect(await screen.findByText('Current Quick App: (none)')).toBeTruthy()
    expect(headerTabs()[0]).toEqual({ label: '快应用', pressed: true })
    // The stale key is not written back.
    await waitFor(() =>
      expect(localStorage.getItem('qapp.currentQAppKey.tab-project-old')).toBeNull()
    )
    expect(localStorage.getItem('qapp.currentQAppKey')).toBeNull()
  })

  it('keeps a saved quick app that still exists', async () => {
    localStorage.setItem('qapp.currentQAppKey.tab-project-flux', 'Flux/text2img')

    render(<SidePanel projectId="tab-project-flux" />)

    expect(await screen.findByText('Current Quick App: Flux/text2img')).toBeTruthy()
  })

  it('shows the model browser as a tab of the quick-app panel and keeps the list mounted', async () => {
    render(<SidePanel width={720} />)

    fireEvent.click(await screen.findByRole('button', { name: '模型' }))

    const modelsView = await screen.findByTestId('quickapp-models-view')
    expect(await within(modelsView).findByText('Model Browser: panel')).toBeTruthy()
    expect(headerTabs()).toEqual([
      { label: '快应用', pressed: false },
      { label: '模型', pressed: true }
    ])
    // The quick-app list stays mounted (a running app keeps its form) but is hidden.
    expect(screen.getByText('Current Quick App: (none)')).not.toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '快应用' }))

    expect(screen.queryByTestId('quickapp-models-view')).toBeNull()
    expect(screen.getByText('Current Quick App: (none)')).toBeVisible()
    expect(headerTabs()).toEqual([
      { label: '快应用', pressed: true },
      { label: '模型', pressed: false }
    ])
  })

  it('opens a quick app from elsewhere on the quick-app tab, whatever category the event names', async () => {
    render(<SidePanel width={720} projectId="tab-project-models" />)

    fireEvent.click(await screen.findByRole('button', { name: '模型' }))
    expect(await screen.findByTestId('quickapp-models-view')).toBeTruthy()

    switchQApp({ qAppKey: 'my-flow', category: 'video' })

    expect(await screen.findByText('Current Quick App: my-flow')).toBeVisible()
    expect(screen.queryByTestId('quickapp-models-view')).toBeNull()
    expect(headerTabs()[0]).toEqual({ label: '快应用', pressed: true })
  })

  it('ignores a switch to a removed built-in quick app without errors', async () => {
    render(<SidePanel projectId="tab-project-switch" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Open Flux' }))
    expect(await screen.findByText('Current Quick App: Flux/text2img')).toBeTruthy()

    for (const qAppKey of [
      '~builtin/video-generation',
      '~builtin/hunyuan3d/uv',
      '~builtin/inspection/duplicate-check'
    ]) {
      switchQApp({ qAppKey, category: 'inspection' })
      expect(await screen.findByText('Current Quick App: (none)')).toBeTruthy()
      expect(localStorage.getItem('qapp.currentQAppKey.tab-project-switch')).toBeNull()
    }
    // An event without a detail is ignored as well.
    act(() => {
      window.dispatchEvent(new CustomEvent('qapp:switch'))
    })
    expect(screen.getByText('Current Quick App: (none)')).toBeTruthy()
    expect(notifyErrorMock).not.toHaveBeenCalled()
  })

  it('retries a manual reconnect at once after a failure and reports each failure', async () => {
    getObjectInfoMock.mockRejectedValue(new Error('ComfyUI is offline'))
    render(<SidePanel />)

    const callsBeforeFirstClick = getObjectInfoMock.mock.calls.length
    fireEvent.click(await screen.findByRole('button', { name: '刷新状态' }))
    await waitFor(() => expect(notifyErrorMock).toHaveBeenCalledTimes(1))
    expect(notifyErrorMock).toHaveBeenLastCalledWith(
      '无法连接到 ComfyUI 服务器。请在底部面板的 ComfyUI 标签页启动 ComfyUI。'
    )
    expect(getObjectInfoMock.mock.calls.length).toBeGreaterThan(callsBeforeFirstClick)

    // The failure armed the 5 s reconnect back-off; a click must not wait for it.
    const reconnectButton = await screen.findByRole('button', {
      name: 'ComfyUI 已离线，点击重新连接'
    })
    await waitFor(() => expect(reconnectButton).toBeEnabled())
    const callsBeforeSecondClick = getObjectInfoMock.mock.calls.length
    fireEvent.click(reconnectButton)
    await waitFor(() => expect(notifyErrorMock).toHaveBeenCalledTimes(2))
    expect(getObjectInfoMock.mock.calls.length).toBeGreaterThan(callsBeforeSecondClick)

    // A reconnect that works turns the button back to a plain refresh, without a toast.
    getObjectInfoMock.mockImplementation(async () => ({}))
    await waitFor(() => expect(reconnectButton).toBeEnabled())
    fireEvent.click(reconnectButton)
    expect(await screen.findByRole('button', { name: '刷新状态' })).toBeTruthy()
    expect(notifyErrorMock).toHaveBeenCalledTimes(2)
    expect(notifySuccessMock).not.toHaveBeenCalled()
  })

  it('points to Settings > Environment when the app cannot start ComfyUI itself', async () => {
    i18nState.language = 'en-US'
    configUtilsState.managedComfyAvailable = false
    getObjectInfoMock.mockRejectedValue(new Error('ComfyUI is offline'))
    render(<SidePanel />)

    fireEvent.click(await screen.findByRole('button', { name: 'Refresh status' }))

    await waitFor(() =>
      expect(notifyErrorMock).toHaveBeenCalledWith(
        'Cannot connect to ComfyUI server. Check the ComfyUI setup in Settings > Environment.'
      )
    )
    expect(notifySuccessMock).not.toHaveBeenCalled()
  })

  it('disables the refresh button and shows a spinner while a manual refresh runs', async () => {
    let resolveObjectInfo!: (value: Record<string, never>) => void
    getObjectInfoMock.mockImplementationOnce(
      () =>
        new Promise<Record<string, never>>((resolve) => {
          resolveObjectInfo = resolve
        })
    )
    render(<SidePanel />)

    const refreshButton = await screen.findByRole('button', { name: '刷新状态' })
    fireEvent.click(refreshButton)

    await waitFor(() => expect(refreshButton).toBeDisabled())
    expect(within(refreshButton).getByRole('progressbar')).toBeTruthy()

    await act(async () => {
      resolveObjectInfo({})
    })

    await waitFor(() => expect(refreshButton).toBeEnabled())
    expect(within(refreshButton).queryByRole('progressbar')).toBeNull()
    expect(notifyErrorMock).not.toHaveBeenCalled()
    expect(notifySuccessMock).not.toHaveBeenCalled()
  })

  it('labels every queue control and makes Clear all a real button', async () => {
    watchQueueMock.mockImplementation(async (_request, handlers) => {
      handlers.onData({
        queue_running: [queueItem('running-prompt-1')],
        queue_pending: [queueItem('pending-prompt-1')],
        queue_error: [queueItem('failed-prompt-1'), queueItem('failed-prompt-2')]
      })
    })
    render(<SidePanel />)

    fireEvent.click(await screen.findByRole('button', { name: '展开队列详情' }))

    expect(await screen.findByText('运行中 (1)')).toBeTruthy()
    expect(screen.getByText('排队中 (1)')).toBeTruthy()
    expect(screen.getByText('失败 (2)')).toBeTruthy()
    expect(screen.getByRole('button', { name: '收起队列' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消全部运行中任务' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消任务' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '清除失败任务' })).toHaveLength(2)
    expect(screen.getByRole('button', { name: '关闭面板' })).toBeTruthy()
    for (const button of screen.getAllByRole('button')) {
      expect(button.getAttribute('aria-label') || button.textContent?.trim()).toBeTruthy()
    }

    const clearAll = screen.getByRole('button', { name: '清除全部' })
    expect(clearAll.tagName).toBe('BUTTON')
    clearAll.focus()
    expect(document.activeElement).toBe(clearAll)

    fireEvent.click(clearAll)

    await waitFor(() => expect(cancelQueueItemMock).toHaveBeenCalledTimes(2))
    expect(cancelQueueItemMock).toHaveBeenCalledWith({ prompt_id: 'failed-prompt-1' })
    expect(cancelQueueItemMock).toHaveBeenCalledWith({ prompt_id: 'failed-prompt-2' })
  })

  describe('object_info polling', () => {
    // Only the poll interval and the clock are fake, so promises and lazy imports run normally.
    const useFakePollTimers = () =>
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    const advance = async (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 5000) {
        await act(async () => {
          vi.advanceTimersByTime(Math.min(5000, ms - elapsed))
        })
      }
    }
    const setVisibility = (state: DocumentVisibilityState | undefined) => {
      if (state === undefined) {
        delete (document as { visibilityState?: unknown }).visibilityState
        return
      }
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
    }

    afterEach(() => {
      setVisibility(undefined)
      vi.useRealTimers()
    })

    it('fetches at most every 30 s while connected instead of every 5 s', async () => {
      useFakePollTimers()
      render(<SidePanel />)
      await act(async () => {})
      expect(getObjectInfoMock).not.toHaveBeenCalled()

      await advance(60_000)

      // 5 s after mount, then 30 s later (12 calls before the throttle).
      expect(getObjectInfoMock).toHaveBeenCalledTimes(2)
    })

    it('refreshes on focus only when the last fetch is at least 10 s old', async () => {
      useFakePollTimers()
      render(<SidePanel />)
      await advance(5000)
      expect(getObjectInfoMock).toHaveBeenCalledTimes(1)

      // 9 s after the fetch: too soon.
      await advance(5000)
      await act(async () => {
        vi.advanceTimersByTime(4000)
        window.dispatchEvent(new Event('focus'))
      })
      expect(getObjectInfoMock).toHaveBeenCalledTimes(1)

      // 10 s after the fetch (the tick in between does not fetch: under 30 s).
      await act(async () => {
        vi.advanceTimersByTime(1000)
        window.dispatchEvent(new Event('focus'))
      })
      expect(getObjectInfoMock).toHaveBeenCalledTimes(2)
    })

    it('skips ticks while hidden and refreshes when the window becomes visible', async () => {
      useFakePollTimers()
      setVisibility('hidden')
      render(<SidePanel />)
      await advance(60_000)
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      expect(getObjectInfoMock).not.toHaveBeenCalled()

      setVisibility('visible')
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(getObjectInfoMock).toHaveBeenCalledTimes(1)
    })

    it('refreshes at once when ComfyUI starts or a model download settles', async () => {
      useFakePollTimers()
      render(<SidePanel />)
      await advance(5000)
      expect(getObjectInfoMock).toHaveBeenCalledTimes(1)

      await act(async () => {
        window.dispatchEvent(new CustomEvent('comfyui:ready'))
      })
      expect(getObjectInfoMock).toHaveBeenCalledTimes(2)

      await act(async () => {
        window.dispatchEvent(new CustomEvent('comfy:models-changed'))
      })
      expect(getObjectInfoMock).toHaveBeenCalledTimes(3)
      // Main may still have served its cached map, so the next tick fetches once more.
      await advance(5000)
      expect(getObjectInfoMock).toHaveBeenCalledTimes(4)
      await advance(5000)
      expect(getObjectInfoMock).toHaveBeenCalledTimes(4)
    })

    it('refreshes when the models tab closes', async () => {
      render(<SidePanel width={720} />)
      fireEvent.click(await screen.findByRole('button', { name: '模型' }))
      await screen.findByTestId('quickapp-models-view')
      const callsWhileOpen = getObjectInfoMock.mock.calls.length

      fireEvent.click(screen.getByRole('button', { name: '快应用' }))

      await waitFor(() => expect(getObjectInfoMock).toHaveBeenCalledTimes(callsWhileOpen + 1))
    })

    it('checks at once, and on the next tick, when the managed ComfyUI process stops', async () => {
      useFakePollTimers()
      comfyProcessMock.isRunning = true
      const view = render(<SidePanel />)
      await advance(5000)
      expect(getObjectInfoMock).toHaveBeenCalledTimes(1)

      // The process stops: the next fetch must not wait for the 30 s connected gate.
      getObjectInfoMock.mockRejectedValue(new Error('ComfyUI is offline'))
      comfyProcessMock.isRunning = false
      view.rerender(<SidePanel />)
      await act(async () => {})
      expect(getObjectInfoMock).toHaveBeenCalledTimes(2)
      expect(
        await screen.findByRole('button', { name: 'ComfyUI 已离线，点击重新连接' })
      ).toBeTruthy()
    })

    it('rechecks on the next tick after the process stops while main still answers', async () => {
      useFakePollTimers()
      comfyProcessMock.isRunning = true
      const view = render(<SidePanel />)
      await advance(5000)
      comfyProcessMock.isRunning = false
      view.rerender(<SidePanel />)
      await act(async () => {})
      expect(getObjectInfoMock).toHaveBeenCalledTimes(2)
      await advance(5000)
      expect(getObjectInfoMock).toHaveBeenCalledTimes(3)
      await advance(5000)
      expect(getObjectInfoMock).toHaveBeenCalledTimes(3)
    })

    it('keeps the disconnected reconnect sequence and back-off unchanged', async () => {
      useFakePollTimers()
      comfyStatusMock.initialConnected = false
      const callTimes: number[] = []
      getObjectInfoMock.mockImplementation(async () => {
        callTimes.push(Date.now())
        throw new Error('ComfyUI is offline')
      })
      const start = Date.now()
      render(<SidePanel />)
      await act(async () => {})
      await advance(60_000)
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })

      expect(callTimes.map((time) => time - start)).toEqual([
        0, 5000, 15_000, 25_000, 35_000, 45_000, 55_000
      ])
    })
  })

  describe('render boundaries', () => {
    it('does not re-render the quick-app list on progress events or a width change', async () => {
      const view = render(<SidePanel width={720} />)
      expect(await screen.findByText('Current Quick App: (none)')).toBeTruthy()
      await act(async () => {})
      const rendersBefore = qAppMenuRenders.count

      act(() => {
        for (let value = 1; value <= 10; value += 1) {
          comfyEventCallback?.({ type: 'progress', data: { prompt_id: 'p', value, max: 10 } })
        }
      })
      view.rerender(<SidePanel width={760} />)
      await act(async () => {})

      expect(qAppMenuRenders.count).toBe(rendersBefore)

      // Switching tabs only hides the list, so it does not re-render it either.
      fireEvent.click(screen.getByRole('button', { name: '模型' }))
      fireEvent.click(screen.getByRole('button', { name: '快应用' }))
      expect(qAppMenuRenders.count).toBe(rendersBefore)

      // A real prop change still reaches it.
      view.rerender(<SidePanel width={760} projectId="tab-project-other" />)
      await act(async () => {})
      expect(qAppMenuRenders.count).toBeGreaterThan(rendersBefore)
    })

    it('re-renders for the batch store only when the active job count changes', async () => {
      const { refreshComfyBatchJobs } =
        await import('../pages/QuickAppPage/QAppExecutePanel/comfyBatchJobState')
      listBatchJobsMock.mockResolvedValue({ jobs: [] })
      await refreshComfyBatchJobs()
      let commits = 0
      render(
        <React.Profiler id="side-panel" onRender={() => (commits += 1)}>
          <SidePanel width={720} />
        </React.Profiler>
      )
      expect(await screen.findByText('Current Quick App: (none)')).toBeTruthy()
      await act(async () => {})
      const commitsBefore = commits

      // Finished jobs only: the store changes, the count does not.
      listBatchJobsMock.mockResolvedValue({
        jobs: [
          {
            jobId: 'done',
            state: 'completed',
            total: 1,
            success: 1,
            failed: 0,
            skipped: 0,
            running: 0,
            pending: 0,
            failedFiles: []
          }
        ]
      })
      await act(async () => {
        await refreshComfyBatchJobs()
        await refreshComfyBatchJobs()
      })
      expect(commits).toBe(commitsBefore)

      listBatchJobsMock.mockResolvedValue({
        jobs: [
          {
            jobId: 'run',
            state: 'running',
            total: 2,
            success: 0,
            failed: 0,
            skipped: 0,
            running: 1,
            pending: 1,
            failedFiles: []
          }
        ]
      })
      await act(async () => {
        await refreshComfyBatchJobs()
      })
      expect(commits).toBeGreaterThan(commitsBefore)
      expect(screen.getByRole('button', { name: '展开批处理任务' }).textContent).toContain('1')

      listBatchJobsMock.mockResolvedValue({ jobs: [] })
      await act(async () => {
        await refreshComfyBatchJobs()
      })
    })
  })

  it('formats queue timestamps as local datetime strings with second precision', () => {
    const createdAt = new Date(2026, 3, 2, 22, 48, 29).getTime()

    expect(formatQueueTimestamp(createdAt)).toBe('2026-04-02 22:48:29')
  })
})
