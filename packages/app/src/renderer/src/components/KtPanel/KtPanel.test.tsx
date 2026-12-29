import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AbortReceiver } from '@shared/api/apiUtils/abortHandler'
import type { KtPanelEvent, KtPanelOpenReq } from '@shared/api/svcKtPanel'

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  open: vi.fn(),
  post: vi.fn(),
  notifyError: vi.fn(),
  notifyInfo: vi.fn()
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }))
vi.mock('@renderer/hooks/useMessage', () => ({
  useMessage: () => ({ notifyError: mocks.notifyError, notifyInfo: mocks.notifyInfo })
}))
vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({ svcKtPanel: { open: mocks.open, post: mocks.post } })
}))
vi.mock('./theme', () => ({
  buildKtPanelTheme: (theme: { palette: { mode: string } }) => ({
    dark: theme.palette.mode === 'dark',
    variables: {}
  })
}))

import KtPanel from './KtPanel'
import { leaveCanvasSendsToOwnPanel } from './canvasSend'

type Stream = {
  req: KtPanelOpenReq
  emit(event: KtPanelEvent): void
  aborted(): boolean
  end(error?: Error): void
}
const streams: Stream[] = []

beforeEach(() => {
  streams.length = 0
  mocks.post.mockResolvedValue({})
  mocks.open.mockImplementation(
    (
      req: KtPanelOpenReq,
      resp: { onData(event: KtPanelEvent): void; abortReceiver: AbortReceiver }
    ) =>
      new Promise<void>((resolve, reject) => {
        streams.push({
          req,
          emit: (event) => act(() => resp.onData(event)),
          aborted: () => resp.abortReceiver.isAborted(),
          end: (error) => (error ? reject(error) : resolve())
        })
      })
  )
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const panel = (projectId = 'project-1', mode: 'dark' | 'light' = 'dark') => (
  <ThemeProvider theme={createTheme({ palette: { mode } })}>
    <KtPanel projectId={projectId} />
  </ThemeProvider>
)
const frame = () => screen.getByTitle('agent_workspace.kt_panel.title') as HTMLIFrameElement
const opened = (panelId = 'panel-1'): KtPanelEvent => ({
  type: 'opened',
  panelId,
  url: `kt-panel://${panelId}/`
})
const ORIGIN = 'kt-panel://panel-1'
const fromFrame = (
  data: unknown,
  source: unknown = frame().contentWindow,
  origin: string = ORIGIN
) =>
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data, source: source as Window, origin }))
  })

describe('KtPanel', () => {
  it('shows the page once it is open, and carries messages both ways unchanged', async () => {
    render(panel())
    expect(screen.getByLabelText('agent_workspace.kt_panel.loading')).toBeTruthy()
    streams[0]!.emit(opened())
    expect(frame().getAttribute('src')).toBe('kt-panel://panel-1/')
    const toPage = vi.spyOn(frame().contentWindow!, 'postMessage')
    streams[0]!.emit({ type: 'message', message: { type: 'ready.result', n: 1 } })
    expect(toPage).toHaveBeenCalledWith({ type: 'ready.result', n: 1 }, ORIGIN)
    fromFrame({ type: 'kt-panel', message: { type: 'ready' } })
    expect(mocks.post).toHaveBeenCalledWith({ panelId: 'panel-1', message: { type: 'ready' } })
  })

  it('takes messages only from its own page', () => {
    render(panel())
    streams[0]!.emit(opened())
    fromFrame({ type: 'kt-panel', message: 1 }, window)
    fromFrame({ type: 'kt-panel', message: 1 }, null)
    // A web page that a link has brought into the frame.
    fromFrame({ type: 'kt-panel', message: 1 }, undefined, 'https://example.com')
    fromFrame({ type: 'kt-panel', message: 1 }, undefined, 'null')
    fromFrame({ type: 'kt-panel', message: 1 }, undefined, 'kt-panel://panel-2')
    fromFrame({ type: 'other', message: 1 })
    fromFrame(null)
    expect(mocks.post).not.toHaveBeenCalled()
  })

  it('keeps the page from the application around it', () => {
    render(panel())
    streams[0]!.emit(opened())
    // The page may focus its own input; nothing else is delegated to the frame.
    expect(frame().getAttribute('allow')).toBe('focus-without-user-activation')
    expect(frame().getAttribute('sandbox')?.split(' ').sort()).toEqual([
      'allow-forms',
      'allow-same-origin',
      'allow-scripts'
    ])
  })

  it('shows notices to the user, and why a message was refused', async () => {
    render(panel())
    streams[0]!.emit(opened())
    streams[0]!.emit({ type: 'notice', level: 'error', text: 'denied' })
    streams[0]!.emit({ type: 'notice', level: 'info', text: 'saved' })
    expect(mocks.notifyError).toHaveBeenCalledWith('denied')
    expect(mocks.notifyInfo).toHaveBeenCalledWith('saved')
    mocks.post.mockRejectedValueOnce(new Error('panel closed'))
    fromFrame({ type: 'kt-panel', message: 1 })
    await waitFor(() => expect(mocks.notifyError).toHaveBeenCalledWith('panel closed'))
  })

  it('says why it did not open, and tries again', async () => {
    render(panel())
    streams[0]!.end(new Error('no KohakuTerrarium'))
    expect(await screen.findByText('no KohakuTerrarium')).toBeTruthy()
    fireEvent.click(screen.getByText('agent_workspace.kt_panel.retry'))
    expect(streams).toHaveLength(2)
    streams[1]!.emit(opened('panel-2'))
    expect(frame().getAttribute('src')).toBe('kt-panel://panel-2/')
    streams[1]!.end()
    expect(await screen.findByText('agent_workspace.kt_panel.failed')).toBeTruthy()
  })

  it('closes with the project and drops what comes later', () => {
    const view = render(panel())
    streams[0]!.emit(opened())
    view.rerender(panel('project-2'))
    expect(streams[0]!.aborted()).toBe(true)
    expect(streams[1]!.req.projectId).toBe('project-2')
    streams[0]!.emit({ type: 'notice', level: 'error', text: 'late' })
    expect(mocks.notifyError).not.toHaveBeenCalled()
    view.unmount()
    expect(streams[1]!.aborted()).toBe(true)
  })

  it('follows the theme without starting again', () => {
    const view = render(panel())
    expect(streams[0]!.req.theme.dark).toBe(true)
    streams[0]!.emit(opened())
    act(() => void frame().dispatchEvent(new Event('load')))
    const toPage = vi.spyOn(frame().contentWindow!, 'postMessage')
    view.rerender(panel('project-1', 'light'))
    expect(toPage).toHaveBeenCalledWith(
      { type: 'kt-panel-theme', theme: { dark: false, variables: {} } },
      ORIGIN
    )
    expect(streams).toHaveLength(1)
  })

  it('does not stop a drag that began outside', () => {
    render(panel())
    streams[0]!.emit(opened())
    fireEvent.mouseDown(document.body)
    expect(frame().style.pointerEvents).toBe('none')
    fireEvent.mouseUp(document.body)
    expect(frame().style.pointerEvents).toBe('')
  })

  it('takes the mouse again when a drag ends without a mouseup', () => {
    render(panel())
    streams[0]!.emit(opened())
    // A drag of the browser ends with dragend, or with drop and then dragend; no mouseup comes.
    fireEvent.mouseDown(document.body)
    expect(frame().style.pointerEvents).toBe('none')
    fireEvent.dragEnd(document.body)
    expect(frame().style.pointerEvents).toBe('')
    fireEvent.mouseDown(document.body)
    expect(frame().style.pointerEvents).toBe('none')
    fireEvent.drop(document.body)
    expect(frame().style.pointerEvents).toBe('')
  })

  it('is where the canvas may drop a picture, while loading and when open', () => {
    const view = render(panel())
    const root = (): Element | null =>
      view.container.querySelector('[data-agent-workspace-root="project-1"]')
    expect(root()).toBeTruthy()
    streams[0]!.emit(opened())
    expect(root()?.contains(frame())).toBe(true)
  })
})

describe('KtPanel and what the canvas sends', () => {
  const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms))
  const send = (detail: Record<string, unknown>) =>
    act(() => {
      window.dispatchEvent(new CustomEvent('send-to-agent', { detail }))
    })
  const picture = (fileName: string) => ({
    attachment: { type: 'image', url: `local-media:///${fileName}`, fileName },
    text: '',
    targetScope: 'project-1.agent-1'
  })
  /** An open panel whose page is loaded, and what is posted to that page. */
  const open = async () => {
    const view = render(panel())
    streams[0]!.emit(opened())
    const toPage = vi.spyOn(frame().contentWindow!, 'postMessage')
    act(() => void frame().dispatchEvent(new Event('load')))
    await pass()
    return { view, toPage }
  }
  const puts = (toPage: { mock: { calls: unknown[][] } }) =>
    toPage.mock.calls
      .map(([message]) => message as { type: string; id: string; text: string; files: File[] })
      .filter((message) => message.type === 'magicpot:composer-put')
  const answer = (id: string, status: string) =>
    fromFrame({ type: 'magicpot:composer-result', id, status })
  let size = 1

  beforeEach(() => {
    vi.useFakeTimers()
    size = 1
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('missing')) return { ok: false }
        const type = url.endsWith('.gif') ? 'image/gif' : 'image/png'
        const blob = new Blob([new Uint8Array(size)], { type })
        return { ok: true, blob: async () => blob }
      })
    )
  })
  afterEach(async () => {
    cleanup()
    // What one test leaves undelivered must not reach the next.
    await vi.advanceTimersByTimeAsync(60_000)
    leaveCanvasSendsToOwnPanel()()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('posts one send as one message, without the notes meant for the model', async () => {
    const { toPage } = await open()
    send(picture('a.png'))
    send(picture('b.png'))
    send({ text: 'prompt', hiddenText: 'manifest', targetScope: 'project-1.agent-1' })
    await pass()
    expect(puts(toPage)).toHaveLength(1)
    const [put] = puts(toPage)
    expect(put!.text).toBe('prompt')
    expect(put!.files.map((file) => [file.name, file.type])).toEqual([
      ['a.png', 'image/png'],
      ['b.png', 'image/png']
    ])
    expect(toPage.mock.calls.find(([message]) => message === put)?.[1]).toBe(ORIGIN)
  })

  it('says when it is in the box, and only then', async () => {
    const { toPage } = await open()
    send(picture('a.png'))
    await pass()
    expect(mocks.notifyInfo).not.toHaveBeenCalled()
    answer(puts(toPage)[0]!.id, 'placed')
    expect(mocks.notifyInfo).toHaveBeenCalledWith('agent_workspace.kt_panel.canvas_placed')
    await pass(60_000)
    expect(mocks.notifyError).not.toHaveBeenCalled()
  })

  it('tells the user to open a conversation while the page holds it', async () => {
    const { toPage } = await open()
    send(picture('a.png'))
    await pass()
    const { id } = puts(toPage)[0]!
    answer(id, 'waiting')
    expect(mocks.notifyInfo).toHaveBeenCalledWith('agent_workspace.kt_panel.canvas_waiting')
    await pass(120_000)
    expect(mocks.notifyError).not.toHaveBeenCalled()
    answer(id, 'placed')
    expect(mocks.notifyInfo).toHaveBeenCalledWith('agent_workspace.kt_panel.canvas_placed')
  })

  it.each([
    ['the page says it failed', true],
    ['the page does not answer', false]
  ])('reports a failure when %s', async (_name, says) => {
    const { toPage } = await open()
    send(picture('a.png'))
    await pass()
    if (says) answer(puts(toPage)[0]!.id, 'failed')
    await pass(25_000)
    expect(mocks.notifyError.mock.calls).toEqual([['agent_workspace.kt_panel.canvas_failed']])
  })

  it('gives the page the time it may need before it calls that a failure', async () => {
    const { toPage } = await open()
    send(picture('a.png'))
    await pass()
    // Its wait for a box, for the send before this one and for this one to show.
    await pass(2_000 + 10_000 + 10_000)
    expect(mocks.notifyError).not.toHaveBeenCalled()
    answer(puts(toPage)[0]!.id, 'placed')
    expect(mocks.notifyInfo).toHaveBeenCalledWith('agent_workspace.kt_panel.canvas_placed')
  })

  it('takes no answer from anything but its own page', async () => {
    const { toPage } = await open()
    send(picture('a.png'))
    await pass()
    const { id } = puts(toPage)[0]!
    fromFrame({ type: 'magicpot:composer-result', id, status: 'placed' }, window)
    expect(mocks.notifyInfo).not.toHaveBeenCalled()
  })

  it('keeps what comes before the page is there, also before the column is', async () => {
    send(picture('early.png'))
    const view = render(panel())
    await pass()
    streams[0]!.emit(opened())
    const toPage = vi.spyOn(frame().contentWindow!, 'postMessage')
    await pass()
    expect(puts(toPage)).toHaveLength(0)
    act(() => void frame().dispatchEvent(new Event('load')))
    expect(puts(toPage).map((put) => put.files[0]!.name)).toEqual(['early.png'])
    view.unmount()
  })

  it('gives it to a page that was loaded anew, but never twice to the same one', async () => {
    const { toPage } = await open()
    send(picture('a.png'))
    await pass()
    send(picture('b.png'))
    await pass()
    expect(puts(toPage).map((put) => put.files[0]!.name)).toEqual(['a.png', 'b.png'])
    answer(puts(toPage)[0]!.id, 'placed')
    act(() => void frame().dispatchEvent(new Event('load')))
    expect(puts(toPage).map((put) => put.files[0]!.name)).toEqual(['a.png', 'b.png', 'b.png'])
  })

  /** Closes the column while the page still holds a send, and opens it for `projectId`. */
  const reopen = async (projectId: string, between: () => void = () => undefined) => {
    const first = await open()
    send(picture('a.png'))
    await pass()
    answer(puts(first.toPage)[0]!.id, 'waiting')
    first.view.unmount()
    between()
    await pass(60_000)
    render(panel(projectId))
    streams[1]!.emit(opened('panel-2'))
    const toPage = vi.spyOn(frame().contentWindow!, 'postMessage')
    act(() => void frame().dispatchEvent(new Event('load')))
    await pass()
    return puts(toPage).map((put) => put.files[0]!.name)
  }

  it('keeps what the page holds when the column is closed', async () => {
    expect(await reopen('project-1')).toEqual(['a.png'])
    expect(mocks.notifyError).not.toHaveBeenCalled()
  })

  it.each([
    ['another project is opened', 'project-2', () => undefined],
    ['the present panel took over meanwhile', 'project-1', () => leaveCanvasSendsToOwnPanel()()]
  ])('throws it away when %s', async (_name, projectId, between) => {
    expect(await reopen(projectId, between)).toEqual([])
  })

  it('reports what was not delivered when the panel does not open', async () => {
    render(panel())
    send(picture('a.png'))
    await pass()
    await act(async () => streams[0]!.end(new Error('no KohakuTerrarium')))
    expect(mocks.notifyError).toHaveBeenCalledWith('agent_workspace.kt_panel.canvas_failed')
  })

  it("drops another project's sends, and its own when the project is left", async () => {
    const { view, toPage } = await open()
    send({ text: 'other', targetScope: 'project-10.agent-1' })
    await pass()
    expect(puts(toPage)).toHaveLength(0)
    send(picture('a.png'))
    await pass()
    view.rerender(panel('project-2'))
    await pass(60_000)
    streams[1]!.emit(opened('panel-2'))
    const next = vi.spyOn(frame().contentWindow!, 'postMessage')
    act(() => void frame().dispatchEvent(new Event('load')))
    await pass()
    expect(puts(next)).toHaveLength(0)
    expect(mocks.notifyError).not.toHaveBeenCalled()
  })

  it('names what could not be read and still delivers the rest', async () => {
    const { toPage } = await open()
    send(picture('missing.png'))
    send(picture('a.png'))
    await pass()
    expect(mocks.notifyError).toHaveBeenCalledWith('agent_workspace.kt_panel.canvas_unreadable')
    expect(puts(toPage)[0]!.files.map((file) => file.name)).toEqual(['a.png'])
  })

  it.each([
    ['a.gif', true],
    ['a.png', false]
  ])('warns about a large %s only when the page cannot shrink it', async (name, warns) => {
    size = 11 * 1024 * 1024
    const { toPage } = await open()
    send(picture(name))
    await pass()
    const warned = mocks.notifyInfo.mock.calls.some(
      ([text]) => text === 'agent_workspace.kt_panel.canvas_oversized'
    )
    expect(warned).toBe(warns)
    expect(puts(toPage)).toHaveLength(1)
  })

  it('says when a send has nothing for the box', async () => {
    const { toPage } = await open()
    send({ hiddenText: 'manifest', targetScope: 'project-1.agent-1' })
    await pass()
    expect(mocks.notifyError).toHaveBeenCalledWith('agent_workspace.kt_panel.canvas_nothing')
    expect(puts(toPage)).toHaveLength(0)
  })
})
