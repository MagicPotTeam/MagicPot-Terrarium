import {
  TERMINAL_APPROVAL_DENIED,
  TERMINAL_APPROVAL_EXPIRED
} from '../magicAgentPlatform2/terminalApprovalCoordinator'
import { redactSecretCredentialText } from '../magicAgentPlatform2/policy/redaction'

/** How a canvas call that acts has failed: whether anything may have been submitted. */
export type KtCanvasFailureCode = 'denied' | 'expired' | 'not-submitted' | 'maybe-submitted'

export type KtCanvasFailure = Error & { ktFailure: KtCanvasFailureCode }

const WHY_LIMIT = 400

const FOLDER =
  /(^|[\s"'`(=[,：，（“「。；、！？\u3400-\u9fff])(?:\/(?:Users|home|var|tmp|private|opt|mnt|root|data|media|srv|Volumes)\/|\/\/[^\s/\\]+\/|(?:\.\.[\\/])+(?!\s|$|\.\.[\\/]))[^\r\n"'<>|*?:]*/g

/**
 * What stands in the reason of a failure goes into the history of KohakuTerrarium, and from there
 * to the maker of the model: no key, and no folder of this machine.
 */
export function ktCanvasReason(text: string): string {
  const safe = redactSecretCredentialText(text)
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\bfile:\/\/[^\s"'<>]+/gi, '<path>')
    // A folder of this machine or of another, up to what cannot be part of one.
    .replace(/(\b[A-Za-z]:|\\\\[^\\\s]+)[\\/][^\r\n"'<>|*?:]*/g, '<path>')
    // The same machine's folders as other systems write them, a share written with forward
    // slashes, and a way up and out of a folder. An address of the web has `:` before its slashes.
    .replace(FOLDER, '$1<path>')
    .replace(/\s+/g, ' ')
    .trim()
  return safe.length > WHY_LIMIT ? `${safe.slice(0, WHY_LIMIT)}…` : safe
}

/**
 * The failure of a call that acts, as KohakuTerrarium and the model are to be told of it.
 *
 * `invoked` says whether the call had begun. After that, only a refused or unanswered confirmation
 * is known to have submitted nothing.
 */
export function ktCanvasFailure(
  error: Error,
  invoked: boolean,
  language: unknown
): KtCanvasFailure {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  const { code, notSubmitted } = error as { code?: unknown; notSubmitted?: unknown }
  const failure: KtCanvasFailureCode =
    code === TERMINAL_APPROVAL_DENIED
      ? 'denied'
      : code === TERMINAL_APPROVAL_EXPIRED
        ? 'expired'
        : !invoked || notSubmitted === true
          ? 'not-submitted'
          : 'maybe-submitted'
  const why = ktCanvasReason(error.message)
  const advice =
    failure === 'maybe-submitted'
      ? zh
        ? '任务可能已经提交并扣费，请先查看结果，不要直接重做。'
        : 'It may already have been submitted and charged: check the result first, do not simply run it again.'
      : zh
        ? '这件事没有做，不要自行重试。'
        : 'It was not done. Do not try again on your own.'
  return Object.assign(new Error(`${why} ${advice}`), { ktFailure: failure })
}

/**
 * What a call is told when the turn ends under it. One that had begun may have submitted
 * something: that stands first, for the row of a narrow panel shows only the beginning.
 */
export function ktCanvasCutOffText(acts: boolean, begun: boolean, language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  if (!acts)
    return zh ? '这一轮已停下，本项没有完成。' : 'The turn was stopped; this was not finished.'
  if (!begun) return zh ? '这一轮已停下，本项没有执行。' : 'The turn was stopped; this was not run.'
  return zh
    ? '可能已经提交并扣费：这一轮已停下，本项已经开始执行。请先查看结果，不要直接重做。'
    : 'It may have been submitted and charged: the turn was stopped after this had begun. Check the result first, do not simply run it again.'
}

/** What a call is told that the user cancels on its own. The turn goes on. */
export function ktCanvasCancelledText(acts: boolean, begun: boolean, language: unknown): string {
  const zh = typeof language !== 'string' || /^zh/i.test(language)
  if (!acts) return zh ? '你取消了本项，它没有完成。' : 'You cancelled this; it was not finished.'
  if (!begun) return zh ? '你取消了本项，它没有执行。' : 'You cancelled this; it was not run.'
  return zh
    ? '可能已经提交并扣费：你取消了本项，但它已经开始执行。请先查看结果，用户没有要求就不要重做。'
    : 'It may have been submitted and charged: you cancelled this, but it had already begun. Check the result first. Do not run it again unless the user asks for it.'
}

/** What a call that acts is told while an earlier failure waits for the user. */
export const ktCanvasLockedText = (language: unknown): string =>
  typeof language !== 'string' || /^zh/i.test(language)
    ? '上一项操作失败，本项没有执行，等用户决定后再做。'
    : 'An earlier operation failed. This one was not run: it waits for the user to decide.'
