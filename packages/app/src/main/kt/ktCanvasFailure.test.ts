import { describe, expect, it } from 'vitest'
import {
  TERMINAL_APPROVAL_DENIED,
  TERMINAL_APPROVAL_EXPIRED
} from '../magicAgentPlatform2/terminalApprovalCoordinator'
import {
  ktCanvasCancelledText,
  ktCanvasCutOffText,
  ktCanvasFailure,
  ktCanvasLockedText,
  ktCanvasReason
} from './ktCanvasFailure'

describe('the reason of a failed call', () => {
  it.each([
    ['C:\\Users\\me\\My Pictures\\a.png', '<path>'],
    ["open 'D:/work/a.png' failed", "open '<path>' failed"],
    ['\\\\server\\share\\a.png: busy', '<path>: busy'],
    ['/Users/me/a.png: busy', '<path>: busy'],
    ['see file:///C:/Users/me/a.png', 'see <path>'],
    ['//nas/share/a b.png: busy', '<path>: busy'],
    ["open '//服务器/共享/a.png' failed", "open '<path>' failed"],
    ['无法打开：//nas/share/a.png', '无法打开：<path>'],
    ['/root/a.png: busy', '<path>: busy'],
    ['/data/me/a.png: busy', '<path>: busy'],
    ['/media/usb/a.png: busy', '<path>: busy'],
    ['/srv/files/a.png: busy', '<path>: busy'],
    ['/Volumes/disk/a.png: busy', '<path>: busy'],
    ['..\\..\\secret\\a.png: busy', '<path>: busy'],
    ['not found: ../../secret/a.png', 'not found: <path>'],
    ['无法读取/data/x.png', '无法读取<path>'],
    ['失败。/root/a', '失败。<path>'],
    ['原因；/srv/a', '原因；<path>'],
    ['甲、/media/a', '甲、<path>'],
    ['失败！/Volumes/a', '失败！<path>'],
    ['哪个？//nas/share/a', '哪个？<path>'],
    ['the key sk-abcdefgh12345678 was refused', 'the key [REDACTED] was refused']
  ])('has no folder and no key in it: %s', (said, told) => {
    expect(ktCanvasReason(said)).toBe(told)
  })

  it.each([
    'see https://example.com/data/a.png and http://127.0.0.1:8188/media/a',
    'the provider answered 500 at /v1/images',
    'POST /api/prompt was refused',
    'the server said wait... and then nothing',
    '图片和/或视频，第 1/2 步',
    'use ../ to go up, then try again',
    'use ..\\ to go up, then try again',
    'a path that begins with ../../ is refused',
    'the name may not contain ../'
  ])('leaves an address of the web and of an interface: %s', (said) => {
    expect(ktCanvasReason(said)).toBe(said)
  })

  it('keeps what says why, and is not long', () => {
    expect(ktCanvasReason('the provider answered 500 at /v1/images')).toBe(
      'the provider answered 500 at /v1/images'
    )
    expect(ktCanvasReason('x'.repeat(900))).toHaveLength(401)
  })

  it('does not carry a password of an address', () => {
    expect(ktCanvasReason('no answer from https://me:hunter2@host/x')).not.toContain('hunter2')
  })
})

describe('what a failed call tells', () => {
  const coded = (code: string): Error => Object.assign(new Error('why'), { code })

  it.each([
    [coded(TERMINAL_APPROVAL_DENIED), true, 'denied'],
    [coded(TERMINAL_APPROVAL_EXPIRED), true, 'expired'],
    [new Error('why'), false, 'not-submitted'],
    [Object.assign(new Error('why'), { notSubmitted: true }), true, 'not-submitted'],
    [new Error('why'), true, 'maybe-submitted']
  ])('knows what may have been submitted (%#)', (error, invoked, code) => {
    const failure = ktCanvasFailure(error, invoked, 'zh-CN')
    expect(failure.ktFailure).toBe(code)
    expect(failure.message).toContain(code === 'maybe-submitted' ? '可能已经提交' : '这件事没有做')
  })

  it('speaks the language of MagicPot', () => {
    expect(ktCanvasFailure(new Error('why'), true, 'en').message).toMatch(/^why It may already/)
    expect(ktCanvasLockedText('en')).toContain('was not run')
    expect(ktCanvasLockedText(undefined)).toContain('没有执行')
  })
})

describe('what a call that had begun is told when it is stopped', () => {
  it.each([
    ['zh-CN', '可能已经提交并扣费：'],
    ['en', 'It may have been submitted and charged: ']
  ])('says first that money may be spent, the row being narrow (%s)', (language, first) => {
    const stopped = ktCanvasCutOffText(true, true, language)
    const cancelled = ktCanvasCancelledText(true, true, language)
    expect(stopped.startsWith(first)).toBe(true)
    expect(cancelled.startsWith(first)).toBe(true)
    // KohakuTerrarium is known to have heard one of these by its first 60 characters.
    expect(stopped).not.toContain(cancelled.slice(0, 60))
    expect(cancelled).not.toContain(stopped.slice(0, 60))
  })
})
