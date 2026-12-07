import '@renderer/testUtils/globalLocale'
import i18next from 'i18next'
import type { TFunction } from 'i18next'
import { afterEach, describe, expect, it } from 'vitest'
import {
  normalizeQAppErrorMessage,
  QAPP_COMFY_LOGIN_REQUIRED_MESSAGE,
  QAPP_INPUT_IMAGE_REQUIRED_MESSAGE
} from './qAppErrorMessage'

const keyT = ((key: string) => key) as unknown as TFunction

const MISSING_INPUT_ERROR = "[Errno 2] No such file or directory: 'input/example.png'"

describe('normalizeQAppErrorMessage with t', () => {
  it('maps missing image input errors to the input-image key', () => {
    expect(normalizeQAppErrorMessage(MISSING_INPUT_ERROR, keyT)).toBe(
      QAPP_INPUT_IMAGE_REQUIRED_MESSAGE
    )
    expect(QAPP_INPUT_IMAGE_REQUIRED_MESSAGE).toBe('qapp.run.input_image_required')
  })

  it('maps ComfyUI login-required errors to the login key', () => {
    expect(
      normalizeQAppErrorMessage('Unauthorized: Please login first to use this node.', keyT)
    ).toBe(QAPP_COMFY_LOGIN_REQUIRED_MESSAGE)
    expect(QAPP_COMFY_LOGIN_REQUIRED_MESSAGE).toBe('qapp.run.comfy_login_required')
  })

  it('maps generic HTTP auth status errors to the same key', () => {
    expect(normalizeQAppErrorMessage('HTTP 401', keyT)).toBe(QAPP_COMFY_LOGIN_REQUIRED_MESSAGE)
    expect(normalizeQAppErrorMessage('HTTP 403 Forbidden', keyT)).toBe(
      QAPP_COMFY_LOGIN_REQUIRED_MESSAGE
    )
  })

  it('preserves unrelated errors', () => {
    expect(normalizeQAppErrorMessage('network timeout', keyT)).toBe('network timeout')
  })
})

describe('normalizeQAppErrorMessage without t', () => {
  afterEach(async () => {
    await i18next.changeLanguage('zh-CN')
  })

  it('keeps the Chinese messages in zh-CN', () => {
    expect(normalizeQAppErrorMessage(MISSING_INPUT_ERROR)).toBe(
      '\u8bf7\u5148\u52a0\u8f7d\u56fe\u50cf\u540e\u518d\u751f\u6210'
    )
    expect(normalizeQAppErrorMessage('HTTP 401')).toBe(
      '\u5f53\u524d ComfyUI API \u8282\u70b9\u9700\u8981\u767b\u5f55\u6216\u586b\u5199\u6709\u6548\u7684 Comfy API Key\uff0c\u8bf7\u68c0\u67e5\u5feb\u5e94\u7528\u9762\u677f\u91cc\u7684 Comfy API Key \u914d\u7f6e\u540e\u91cd\u8bd5'
    )
  })

  it('follows the UI language in en-US', async () => {
    await i18next.changeLanguage('en-US')

    expect(normalizeQAppErrorMessage(MISSING_INPUT_ERROR)).toBe('Load an image before generating')
    expect(normalizeQAppErrorMessage('Unauthorized')).toBe(
      'This ComfyUI API node needs a sign-in or a valid Comfy API Key. Check the Comfy API Key setting in the quick app panel and try again.'
    )
    expect(normalizeQAppErrorMessage('network timeout')).toBe('network timeout')
  })
})
