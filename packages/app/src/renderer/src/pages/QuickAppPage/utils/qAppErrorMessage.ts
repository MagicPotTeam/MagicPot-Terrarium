import i18next from 'i18next'
import type { TFunction } from 'i18next'

const COMFY_LOGIN_REQUIRED = 'Please login first to use this node'
const COMFY_LOGIN_HTTP_STATUS = /\bHTTP\s*(401|403)\b/i
const COMFY_UNAUTHORIZED = /\bunauthorized\b/i

/** Locale key of the message shown when a workflow input image is missing. */
export const QAPP_INPUT_IMAGE_REQUIRED_MESSAGE = 'qapp.run.input_image_required'

/** Locale key of the message shown when a Comfy API node needs a sign-in or a valid API key. */
export const QAPP_COMFY_LOGIN_REQUIRED_MESSAGE = 'qapp.run.comfy_login_required'

type QAppErrorMessageKey =
  typeof QAPP_INPUT_IMAGE_REQUIRED_MESSAGE | typeof QAPP_COMFY_LOGIN_REQUIRED_MESSAGE

// Without a t the shared i18next instance resolves the text at call time, so callers that pass no
// t still get the friendly message in the current UI language.
const translateQAppErrorMessage = (
  key: QAppErrorMessageKey,
  raw: string,
  t?: TFunction
): string => {
  const text = t ? t(key) : i18next.t(key)
  return text || raw
}

export const normalizeQAppErrorMessage = (raw: string, t?: TFunction): string => {
  if (raw.includes('[Errno 2]') && raw.includes('input')) {
    return translateQAppErrorMessage(QAPP_INPUT_IMAGE_REQUIRED_MESSAGE, raw, t)
  }

  if (
    raw.includes(COMFY_LOGIN_REQUIRED) ||
    COMFY_LOGIN_HTTP_STATUS.test(raw) ||
    COMFY_UNAUTHORIZED.test(raw)
  ) {
    return translateQAppErrorMessage(QAPP_COMFY_LOGIN_REQUIRED_MESSAGE, raw, t)
  }

  return raw
}
