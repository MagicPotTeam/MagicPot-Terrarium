import '@renderer/testUtils/globalLocale'
import i18next from 'i18next'
import { afterEach, describe, expect, it } from 'vitest'
import {
  getUnsupportedQuickAppDropMessage,
  isQuickAppBundleFile,
  isQuickAppImportImageFile
} from './qAppDropValidation'

const CJK = /[㐀-鿿]/

describe('qAppDropValidation', () => {
  afterEach(async () => {
    await i18next.changeLanguage('zh-CN')
  })

  it('accepts workflow images and qapp bundles', () => {
    expect(
      isQuickAppImportImageFile(new File(['img'], 'workflow.png', { type: 'image/png' }))
    ).toBe(true)
    expect(
      isQuickAppBundleFile(new File(['{}'], 'demo.mpqapp', { type: 'application/json' }))
    ).toBe(true)
    expect(
      getUnsupportedQuickAppDropMessage([
        new File(['img'], 'workflow.png', { type: 'image/png' }),
        new File(['{}'], 'demo.mpqapp', { type: 'application/json' })
      ])
    ).toBeNull()
  })

  it('rejects unsupported office and text files with a clear message', () => {
    const message = getUnsupportedQuickAppDropMessage([
      new File(['doc'], 'brief.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      }),
      new File(['deck'], 'slides.pptx', {
        type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
      }),
      new File(['notes'], 'readme.md', { type: 'text/markdown' })
    ])

    expect(message).toContain('.mpqapp')
    expect(message).toContain('.docx')
    expect(message).toContain('.pptx')
    expect(message).toContain('.md')
  })

  it('flags mixed drops when any unsupported file is present', () => {
    const message = getUnsupportedQuickAppDropMessage([
      new File(['img'], 'workflow.png', { type: 'image/png' }),
      new File(['vector'], 'diagram.svg', { type: 'image/svg+xml' })
    ])

    expect(message).toContain('.svg')
  })

  it('guides external video drops back to internal result cards', () => {
    const message = getUnsupportedQuickAppDropMessage([
      new File(['video'], 'preview.mp4', { type: 'video/mp4' })
    ])

    expect(message).toContain('结果卡')
    expect(message).toContain('.mpqapp')
  })

  it('keeps the zh-CN root-drop rejection text unchanged', () => {
    expect(
      getUnsupportedQuickAppDropMessage([
        new File(['doc'], 'brief.docx', { type: 'application/msword' }),
        new File(['notes'], 'readme.md', { type: 'text/markdown' })
      ])
    ).toBe(
      '当前快应用根区域只支持拖入带工作流的图片、从结果卡拖入的内部视频，或 .mpqapp 文件，不支持直接导入 .docx, .md。'
    )
    expect(
      getUnsupportedQuickAppDropMessage([
        new File(['video'], 'preview.mp4', { type: 'video/mp4' }),
        new File(['doc'], 'brief.docx', { type: 'application/msword' })
      ])
    ).toBe(
      '当前快应用根区域只支持拖入带工作流的图片、从结果卡拖入的内部视频，或 .mpqapp 文件，不支持直接导入 .docx。外部视频文件请从快应用结果卡拖入。'
    )
  })

  it('shows the root-drop rejection in English when the UI is en-US', async () => {
    await i18next.changeLanguage('en-US')

    const unsupported = getUnsupportedQuickAppDropMessage([
      new File(['doc'], 'brief.docx', { type: 'application/msword' }),
      new File(['vector'], 'diagram.svg', { type: 'image/svg+xml' })
    ])
    expect(unsupported).toBe(
      'The quick app area only accepts images with a workflow, videos dragged from result cards, or .mpqapp files. It cannot import .docx, .svg.'
    )

    const withVideo = getUnsupportedQuickAppDropMessage([
      new File(['video'], 'preview.mp4', { type: 'video/mp4' }),
      new File(['notes'], 'readme.md', { type: 'text/markdown' })
    ])
    expect(withVideo).toContain('.md')
    expect(withVideo).toContain('result card')
    expect(withVideo).not.toMatch(CJK)

    const externalVideo = getUnsupportedQuickAppDropMessage([
      new File(['video'], 'preview.mp4', { type: 'video/mp4' })
    ])
    expect(externalVideo).toContain('result card')
    expect(externalVideo).toContain('.mpqapp')
    expect(externalVideo).not.toMatch(CJK)
  })
})
