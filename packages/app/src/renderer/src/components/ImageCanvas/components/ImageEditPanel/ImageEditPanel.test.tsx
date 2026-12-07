import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import en from '@shared/locales/en-US/renderer.json'
import zh from '@shared/locales/zh-CN/renderer.json'
import { LightingPanel } from './LightingPanel'
import { MultiAnglePanel } from './MultiAnglePanel'
import { ViewplanePanel } from './ViewplanePanel'
import {
  canLaunchImageEditWorkflow,
  IMAGE_PERSPECTIVE_WORKFLOW,
  VIDEO_PERSPECTIVE_WORKFLOW
} from './imageEditWorkflowTargets'
import { useNavigate } from 'react-router-dom'

const navigateMock = vi.fn()
const getQAppCfgMock = vi.fn(async () => ({ cfg: {}, workflow: {} }))

vi.mock('react-i18next', async () =>
  (await import('@renderer/testUtils/localeTranslator')).reactI18nextMock('en-US')
)

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useNavigate: vi.fn()
  }
})

vi.mock('@renderer/utils/windowUtils', () => ({
  api: () => ({
    svcQApp: {
      getQAppCfg: getQAppCfgMock
    }
  })
}))

// Wording that reads as an implementation note, or that claims the viewed image is carried over.
const DEVELOPER_NOTE_WORDING =
  /stub|placeholder|shipped|dead toggle|entrypoint|(image|video)-side|with (this|the current) image/i
const CJK = /[㐀-鿿]/

const lookup = (locale: unknown, dottedKey: string): unknown =>
  dottedKey
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
      locale
    )

const workflowTextKeys = [IMAGE_PERSPECTIVE_WORKFLOW, VIDEO_PERSPECTIVE_WORKFLOW].flatMap(
  (workflow) => [
    workflow.titleKey,
    workflow.descriptionKey,
    workflow.entryLabelKey,
    workflow.launchLabelKey
  ]
)

describe('ImageEditPanel launchers', () => {
  beforeEach(() => {
    navigateMock.mockClear()
    getQAppCfgMock.mockClear()
    getQAppCfgMock.mockResolvedValue({ cfg: {}, workflow: {} })
    vi.mocked(useNavigate).mockReturnValue(navigateMock)
  })

  it('shows the image and video template captions above the workflow keys', async () => {
    render(<LightingPanel />)

    expect(screen.getByText('Image Quick App template')).toBeInTheDocument()
    expect(screen.getByText('Video Quick App template')).toBeInTheDocument()
    expect(screen.getByText(IMAGE_PERSPECTIVE_WORKFLOW.key)).toBeInTheDocument()
    expect(screen.getByText(VIDEO_PERSPECTIVE_WORKFLOW.key)).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByText('The template is available.')).toHaveLength(2))
  })

  it('describes the second lighting card as Wan 2.2 image-to-video', () => {
    render(<LightingPanel />)

    expect(screen.getByText('Wan 2.2 image-to-video')).toBeInTheDocument()
    expect(
      screen.getByText('Turns a still image into a short video with the Wan 2.2 model.')
    ).toBeInTheDocument()
    expect(screen.getByText('The current image is not passed to the template.')).toBeInTheDocument()
  })

  it('opens the multi-angle qApp from the lighting panel', async () => {
    render(<LightingPanel />)

    const button = screen.getByRole('button', { name: 'Open multi-angle template in designer' })
    await waitFor(() => expect(button).not.toBeDisabled())
    fireEvent.click(button)

    expect(navigateMock).toHaveBeenCalledWith('/qappdesign', {
      state: { loadQAppKey: IMAGE_PERSPECTIVE_WORKFLOW.key }
    })
  })

  it('opens the image-to-video qApp from the lighting panel', async () => {
    render(<LightingPanel />)

    const button = screen.getByRole('button', { name: 'Open image-to-video template in designer' })
    await waitFor(() => expect(button).not.toBeDisabled())
    fireEvent.click(button)

    expect(navigateMock).toHaveBeenCalledWith('/qappdesign', {
      state: { loadQAppKey: VIDEO_PERSPECTIVE_WORKFLOW.key }
    })
  })

  it('opens the same qApp from both multi-angle panel buttons', async () => {
    render(<MultiAnglePanel />)

    expect(screen.getByText('Multi-angle camera')).toBeInTheDocument()
    for (const name of ['Open in designer', 'Open multi-angle template in designer']) {
      navigateMock.mockClear()
      const button = screen.getByRole('button', { name })
      await waitFor(() => expect(button).not.toBeDisabled())
      fireEvent.click(button)

      expect(navigateMock).toHaveBeenCalledWith('/qappdesign', {
        state: { loadQAppKey: IMAGE_PERSPECTIVE_WORKFLOW.key }
      })
    }
  })

  it('opens the same qApp from the viewplane panel', async () => {
    render(<ViewplanePanel />)

    expect(screen.getByText('Change the viewpoint')).toBeInTheDocument()
    const button = screen.getByRole('button', { name: 'Open multi-angle template in designer' })
    await waitFor(() => expect(button).not.toBeDisabled())
    fireEvent.click(button)

    expect(navigateMock).toHaveBeenCalledWith('/qappdesign', {
      state: { loadQAppKey: IMAGE_PERSPECTIVE_WORKFLOW.key }
    })
  })

  it('treats empty workflow keys as not launchable', () => {
    expect(
      canLaunchImageEditWorkflow({
        key: '   ',
        titleKey: 'image_edit.panel.multi_angle_title',
        descriptionKey: 'image_edit.panel.multi_angle_desc',
        entryLabelKey: 'image_edit.panel.image_template_caption',
        launchLabelKey: 'image_edit.panel.multi_angle_launch'
      })
    ).toBe(false)
  })

  it('keeps launch buttons disabled when the qApp lookup fails', async () => {
    getQAppCfgMock.mockRejectedValueOnce(new Error('missing qApp'))
    render(<ViewplanePanel />)

    await waitFor(() =>
      expect(
        screen.getByText(
          'Multi-angle camera is unavailable: its Quick App template could not be loaded.'
        )
      ).toBeInTheDocument()
    )
    expect(
      screen.getByRole('button', { name: 'Open multi-angle template in designer' })
    ).toBeDisabled()
  })

  it('keeps both multi-angle buttons disabled when the qApp lookup fails', async () => {
    getQAppCfgMock.mockRejectedValueOnce(new Error('missing qApp'))
    render(<MultiAnglePanel />)

    await waitFor(() =>
      expect(
        screen.getByText(
          'Multi-angle camera is unavailable: its Quick App template could not be loaded.'
        )
      ).toBeInTheDocument()
    )
    expect(screen.getByRole('button', { name: 'Open in designer' })).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Open multi-angle template in designer' })
    ).toBeDisabled()
  })

  it.each([
    { name: 'lighting', Panel: LightingPanel, cards: 2 },
    { name: 'multi-angle', Panel: MultiAnglePanel, cards: 1 },
    { name: 'viewplane', Panel: ViewplanePanel, cards: 1 }
  ])('shows translated $name panel copy without developer notes', async ({ Panel, cards }) => {
    const { container } = render(<Panel />)

    await waitFor(() =>
      expect(screen.getAllByText('The template is available.')).toHaveLength(cards)
    )
    const text = container.textContent ?? ''
    expect(text).not.toMatch(DEVELOPER_NOTE_WORDING)
    expect(text).not.toContain('image_edit.')
  })
})

describe('ImageEditPanel locale copy', () => {
  const enPanel: Record<string, string> = en.image_edit.panel
  const zhPanel: Record<string, string> = zh.image_edit.panel

  it('has the same image_edit.panel keys in en-US and zh-CN', () => {
    expect(Object.keys(enPanel).length).toBeGreaterThan(0)
    expect(Object.keys(zhPanel).sort()).toEqual(Object.keys(enPanel).sort())
  })

  it('resolves every workflow text key in both locales', () => {
    for (const key of [...workflowTextKeys, 'image_edit.panel.unavailable']) {
      expect(typeof lookup(en, key), `en-US ${key}`).toBe('string')
      expect(typeof lookup(zh, key), `zh-CN ${key}`).toBe('string')
    }
    expect(enPanel.unavailable).toContain('{{title}}')
    expect(zhPanel.unavailable).toContain('{{title}}')
  })

  it('keeps the copy user-facing in both locales', () => {
    for (const [key, value] of Object.entries(enPanel)) {
      expect(value, `en-US image_edit.panel.${key}`).not.toMatch(CJK)
      expect(value, `en-US image_edit.panel.${key}`).not.toMatch(DEVELOPER_NOTE_WORDING)
    }
    for (const [key, value] of Object.entries(zhPanel)) {
      expect(value.trim(), `zh-CN image_edit.panel.${key}`).not.toBe('')
      expect(value, `zh-CN image_edit.panel.${key}`).not.toMatch(/内置|占位/)
    }
    for (const key of ['lighting_tooltip', 'multi_angle_tooltip'] as const) {
      expect(en.image_edit[key]).not.toMatch(/shipped/i)
      expect(zh.image_edit[key]).not.toContain('内置')
    }
  })
})
