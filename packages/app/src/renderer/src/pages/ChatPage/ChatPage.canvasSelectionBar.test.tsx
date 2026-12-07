import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import zh from '@shared/locales/zh-CN/renderer.json'
import { DEFAULT_CONFIG } from '@shared/config/config'
import { DEFAULT_BUILD_ENV } from '@shared/config/buildEnv'
import type { ChatAttachment } from '@shared/api/svcLLMProxy'
import { getAgentColumnTokens } from '@renderer/components/agentColumnTokens'
import ChatPage from './ChatPage'
import { scopedStorageKey, STORAGE_KEY_CURRENT_SESSION_ID } from './chatPageShared'
import {
  publishCanvasSelectionCount,
  readCanvasSelectionCount
} from '../ProjectCanvasPage/canvasSelectionAgentBridge'

// Wiring only, with the fast harness of ChatPage.commandCards.test.tsx: the real ChatPage, the
// real selection bridge, and doubles for the composer, the list and the canvas media dispatch.
const h = vi.hoisted(() => ({
  config: { value: null as any },
  sessions: { value: [] as any[] },
  api: { value: null as any },
  profiles: [{ id: 'fixture-profile', model_name: 'fixture-model', model_use: 'chat' }],
  notifySuccess: vi.fn(),
  notifyOther: vi.fn(),
  navigate: vi.fn(),
  update: vi.fn(),
  configUtils: {},
  // The media the list double hands to onPlaceAttachmentOnCanvas.
  placeable: { value: [] as unknown[] },
  dispatchToCanvas: vi.fn(
    async (_attachment: unknown, _projectId: string, _sessionId?: string) => ({
      dispatched: true,
      placedCanvasItems: [] as unknown[]
    })
  )
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
    t: (key: string, opts?: Record<string, unknown>) => {
      const text = key
        .split('.')
        .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], zh)
      const template = typeof text === 'string' ? text : (opts?.defaultValue as string) || key
      return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(opts?.[name] ?? '')
      )
    }
  })
}))
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => h.navigate
}))
vi.mock('@renderer/hooks/useConfig', () => ({
  useConfig: () => ({
    config: h.config.value,
    isReady: true,
    buildEnv: DEFAULT_BUILD_ENV,
    configUtils: h.configUtils,
    updateConfig: h.update
  })
}))
vi.mock('@renderer/hooks/useRuntimeMcpStatus', () => ({
  useRuntimeMcpStatus: () => ({ runtimeMcpStatus: null })
}))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({
    notifySuccess: h.notifySuccess,
    notifyError: h.notifyOther,
    notifyWarning: h.notifyOther,
    notifyInfo: h.notifyOther
  })
}))
vi.mock('@renderer/utils/windowUtils', () => ({ api: () => h.api.value }))
vi.mock('./hooks/useChatProfiles', () => ({
  useChatProfiles: () => ({ availableProfiles: h.profiles, remoteProfiles: [] })
}))
vi.mock('./chatStorage', async (original) => {
  const actual = await original<typeof import('./chatStorage')>()
  return {
    ...actual,
    compareAndUpdateSessionInDB: vi.fn(async () => null),
    loadAllSessions: vi.fn(async () => structuredClone(h.sessions.value)),
    loadSessionFromDB: vi.fn(async (id: string) =>
      structuredClone(h.sessions.value.find((s) => s.id === id) ?? null)
    ),
    saveSessionToDB: vi.fn(async () => undefined),
    saveAllSessions: vi.fn(async () => undefined),
    migrateFromLocalStorage: vi.fn(async () => null),
    debouncedSaveSessions: vi.fn(),
    cancelDebouncedSessionSave: vi.fn(),
    hasSessionDeleteTombstone: vi.fn(() => false),
    readSessionDeleteTombstones: vi.fn(() => []),
    readSessionDraftBackup: vi.fn(),
    writeSessionDraftBackup: vi.fn(),
    deleteSessionDraftBackup: vi.fn()
  }
})
vi.mock('../ProjectCanvasPage/canvasTargetMediaDispatch', () => ({
  dispatchCanvasTargetMediaAttachmentToCanvas: h.dispatchToCanvas
}))
vi.mock('./components/ChatComposer', () => ({
  default: ({ composerInputRef, inputValue, onInputChange }: any) => (
    <div data-testid="composer">
      <input
        ref={composerInputRef}
        data-testid="input"
        value={inputValue}
        onChange={(event) => onInputChange(event.target.value)}
      />
    </div>
  )
}))
vi.mock('./components/AgentThreadGoalRecordsHost', () => ({ default: () => null }))
// The list double exposes whether ChatPage wired the place-on-canvas callback, and calls it
// with the media a reply would hand over.
vi.mock('./components/ChatMessageList', () => ({
  default: ({ currentSession, onPlaceAttachmentOnCanvas }: any) => (
    <div data-testid="list" data-place={String(typeof onPlaceAttachmentOnCanvas === 'function')}>
      <pre data-testid="session">{currentSession?.id}</pre>
      {onPlaceAttachmentOnCanvas ? (
        <button onClick={() => onPlaceAttachmentOnCanvas(h.placeable.value)}>place fixture</button>
      ) : null}
    </div>
  )
}))
vi.mock('./components/SessionSidebar', () => ({ default: () => null }))
vi.mock('./components/SessionHistoryDialog', () => ({ default: () => null }))
vi.mock('./components/ChatPrimarySelection', () => ({ default: () => null }))
vi.mock('./components/ChatImageGenerationSettings', () => ({ default: () => null }))

const CANVAS_ID = 'canvas-fixture'
const STORAGE_SCOPE = 'canvas-fixture.pane'
const SEND_EVENT = 'canvas:request-send-selection-to-agent'
const canvasRoute = {
  channel: 'canvas',
  scopeType: 'thread',
  scopeId: CANVAS_ID,
  threadId: 'pane'
}
type Route = { channel: string; scopeType: string; scopeId: string; threadId?: string }

const theme = createTheme()
const tokens = getAgentColumnTokens(theme)

const page = (
  props: { compact?: boolean; active?: boolean; storageScope?: string; route?: Route } = {}
) => (
  <MemoryRouter>
    <ThemeProvider theme={theme}>
      <ChatPage
        compact={props.compact ?? true}
        active={props.active}
        storageScope={props.storageScope ?? STORAGE_SCOPE}
        route={props.route ?? canvasRoute}
      />
    </ThemeProvider>
  </MemoryRouter>
)
const renderPage = async (props: Parameters<typeof page>[0] = {}) => {
  const view = render(page(props))
  await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('lead'))
  return view
}
const bar = () => screen.queryByTestId('chat-canvas-selection-bar')
const attach = () => screen.getByTestId('chat-canvas-selection-attach-btn')
const publish = (canvasId: string, count: number) =>
  act(() => {
    publishCanvasSelectionCount(canvasId, count)
  })

const image: ChatAttachment = { type: 'image', url: 'local-media://cat.png', fileName: 'cat.png' }
const video: ChatAttachment = { type: 'video', url: 'local-media://cat.mp4', fileName: 'cat.mp4' }

describe('ChatPage canvas selection bar and place-on-canvas wiring', () => {
  const oldApi = Object.getOwnPropertyDescriptor(window, 'api')
  const sendRequests: unknown[] = []
  const onSend = (event: Event) => sendRequests.push((event as CustomEvent).detail)

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
    h.notifySuccess.mockReset()
    h.notifyOther.mockReset()
    h.navigate.mockReset()
    h.dispatchToCanvas.mockReset().mockResolvedValue({ dispatched: true, placedCanvasItems: [] })
    h.placeable.value = [image, video]
    sendRequests.length = 0
    window.addEventListener(SEND_EVENT, onSend)
    h.config.value = structuredClone(DEFAULT_CONFIG)
    h.config.value.use_remote_llm = false
    h.config.value.llm_config.api_profiles = [
      {
        id: 'fixture-profile',
        model_name: 'fixture-model',
        model_use: 'chat',
        api_mode: 'chat-completions',
        base_url: 'http://127.0.0.1:9/v1/chat/completions',
        api_key: 'fixture-only'
      }
    ]
    const fallback = vi.fn(async () => ({ jobs: [], messages: [], entries: [], skills: [] }))
    h.api.value = new Proxy(
      {},
      {
        get: (_target, service) =>
          service === 'then'
            ? undefined
            : new Proxy({}, { get: (_s, method) => (method === 'then' ? undefined : fallback) })
      }
    )
    Object.defineProperty(window, 'api', { configurable: true, value: h.api.value })
    h.sessions.value = [
      {
        id: 'lead',
        title: 'Lead',
        profileId: 'fixture-profile',
        createdAt: 1,
        messages: [
          { role: 'user', content: 'Draw a cat' },
          // No stored media: the list double hands over h.placeable, and a stored image
          // would start the page's background auto-save.
          { role: 'assistant', content: 'Here it is' }
        ]
      }
    ]
    localStorage.setItem(scopedStorageKey(STORAGE_KEY_CURRENT_SESSION_ID, STORAGE_SCOPE), 'lead')
  })
  afterEach(() => {
    cleanup()
    window.removeEventListener(SEND_EVENT, onSend)
    // The bridge is module state shared by every test in this file.
    publishCanvasSelectionCount(CANVAS_ID, 0)
    publishCanvasSelectionCount('other-canvas', 0)
    if (oldApi) Object.defineProperty(window, 'api', oldApi)
    else Reflect.deleteProperty(window, 'api')
    localStorage.clear()
    sessionStorage.clear()
  })

  describe('selection bar', () => {
    it('is hidden while nothing is selected', async () => {
      await renderPage()
      expect(readCanvasSelectionCount(CANVAS_ID)).toBe(0)
      expect(bar()).toBeNull()
    })

    it('appears above the composer when the canvas publishes a selection, and follows the count', async () => {
      await renderPage()
      publish(CANVAS_ID, 3)

      const shown = await screen.findByTestId('chat-canvas-selection-bar')
      expect(shown).toHaveTextContent('已选画布 3 项')
      expect(within(shown).getByTestId('chat-canvas-selection-attach-btn')).toHaveTextContent(
        '引用到对话'
      )
      const composer = screen.getByTestId('composer')
      expect(
        shown.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      expect(shown).not.toContainElement(composer)
      expect(screen.getByTestId('list')).not.toContainElement(shown)

      publish(CANVAS_ID, 5)
      await waitFor(() => expect(bar()).toHaveTextContent('已选画布 5 项'))
      expect(bar()).not.toHaveTextContent('已选画布 3 项')
    })

    it('starts from a selection made before the pane mounted', async () => {
      publishCanvasSelectionCount(CANVAS_ID, 2)
      await renderPage()
      expect(await screen.findByTestId('chat-canvas-selection-bar')).toHaveTextContent(
        '已选画布 2 项'
      )
    })

    it('hides again when the selection drops to 0', async () => {
      await renderPage()
      publish(CANVAS_ID, 4)
      await screen.findByTestId('chat-canvas-selection-bar')
      publish(CANVAS_ID, 0)
      await waitFor(() => expect(bar()).toBeNull())
    })

    it('ignores the selection of another canvas', async () => {
      await renderPage()
      publish('other-canvas', 6)
      expect(bar()).toBeNull()
    })

    it('asks the canvas to send its selection to this pane, with { canvasId, targetScope }', async () => {
      await renderPage()
      publish(CANVAS_ID, 3)
      await screen.findByTestId('chat-canvas-selection-bar')

      fireEvent.click(attach())
      expect(sendRequests).toEqual([{ canvasId: CANVAS_ID, targetScope: STORAGE_SCOPE }])
      fireEvent.click(attach())
      expect(sendRequests).toHaveLength(2)
    })

    it('uses the column tokens: pill radius, tool tint and the 8px/4px insets', async () => {
      await renderPage()
      publish(CANVAS_ID, 1)
      const shown = await screen.findByTestId('chat-canvas-selection-bar')
      expect(shown).toHaveStyle({
        marginLeft: '8px',
        marginRight: '8px',
        marginBottom: '4px',
        paddingLeft: '10px',
        paddingRight: '10px',
        paddingTop: '4px',
        paddingBottom: '4px',
        borderRadius: `${tokens.radius.pill}px`
      })
    })

    it('is hidden while the pane is not active', async () => {
      publishCanvasSelectionCount(CANVAS_ID, 3)
      await renderPage({ active: false })
      expect(bar()).toBeNull()
    })

    it('appears once an inactive pane becomes active', async () => {
      publishCanvasSelectionCount(CANVAS_ID, 3)
      const view = await renderPage({ active: false })
      expect(bar()).toBeNull()
      view.rerender(page({ active: true }))
      expect(await screen.findByTestId('chat-canvas-selection-bar')).toHaveTextContent(
        '已选画布 3 项'
      )
    })

    it('is not rendered in the full-page chat', async () => {
      publishCanvasSelectionCount(CANVAS_ID, 3)
      await renderPage({ compact: false })
      expect(bar()).toBeNull()
    })

    it.each([
      ['a non-canvas channel', { channel: 'desktop', scopeType: 'thread', scopeId: CANVAS_ID }],
      [
        'a canvas route that is not a thread',
        { channel: 'canvas', scopeType: 'project', scopeId: CANVAS_ID }
      ]
    ])('is not rendered for %s', async (_name, route) => {
      publishCanvasSelectionCount(CANVAS_ID, 3)
      await renderPage({ route })
      publish(CANVAS_ID, 4)
      expect(bar()).toBeNull()
    })
  })

  describe('place on canvas', () => {
    it('wires onPlaceAttachmentOnCanvas for a compact canvas thread', async () => {
      await renderPage()
      expect(screen.getByTestId('list')).toHaveAttribute('data-place', 'true')
    })

    it.each([
      ['the full-page chat', { compact: false }],
      [
        'a non-canvas channel',
        { route: { channel: 'desktop', scopeType: 'thread', scopeId: CANVAS_ID } }
      ],
      [
        'a canvas route that is not a thread',
        { route: { channel: 'canvas', scopeType: 'project', scopeId: CANVAS_ID } }
      ]
    ] as Array<[string, Parameters<typeof page>[0]]>)(
      'does not wire it for %s',
      async (_name, props) => {
        await renderPage(props)
        expect(screen.getByTestId('list')).toHaveAttribute('data-place', 'false')
      }
    )

    it('dispatches each attachment to the route canvas with the session id, then confirms once', async () => {
      await renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'place fixture' }))

      await waitFor(() => expect(h.dispatchToCanvas).toHaveBeenCalledTimes(2))
      expect(h.dispatchToCanvas.mock.calls[0].slice(0, 3)).toEqual([image, CANVAS_ID, 'lead'])
      expect(h.dispatchToCanvas.mock.calls[1].slice(0, 3)).toEqual([video, CANVAS_ID, 'lead'])
      await waitFor(() => expect(h.notifySuccess).toHaveBeenCalledWith('已贴入画布'))
      expect(h.notifySuccess).toHaveBeenCalledTimes(1)
    })

    it('dispatches one attachment at a time', async () => {
      let releaseFirst!: () => void
      h.dispatchToCanvas.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = () => resolve({ dispatched: true, placedCanvasItems: [] })
          })
      )
      await renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'place fixture' }))

      await waitFor(() => expect(h.dispatchToCanvas).toHaveBeenCalledTimes(1))
      await act(async () => {
        await Promise.resolve()
      })
      expect(h.dispatchToCanvas).toHaveBeenCalledTimes(1)
      await act(async () => releaseFirst())
      await waitFor(() => expect(h.dispatchToCanvas).toHaveBeenCalledTimes(2))
    })

    it('confirms when at least one attachment was placed', async () => {
      h.dispatchToCanvas
        .mockResolvedValueOnce({ dispatched: false, placedCanvasItems: [] })
        .mockResolvedValueOnce({ dispatched: true, placedCanvasItems: [] })
      await renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'place fixture' }))
      await waitFor(() => expect(h.notifySuccess).toHaveBeenCalledWith('已贴入画布'))
    })

    it('does not confirm when nothing was placed', async () => {
      h.dispatchToCanvas.mockResolvedValue({ dispatched: false, placedCanvasItems: [] })
      await renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'place fixture' }))
      await waitFor(() => expect(h.dispatchToCanvas).toHaveBeenCalledTimes(2))
      await act(async () => {
        await Promise.resolve()
      })
      expect(h.notifySuccess).not.toHaveBeenCalled()
    })
  })
})
