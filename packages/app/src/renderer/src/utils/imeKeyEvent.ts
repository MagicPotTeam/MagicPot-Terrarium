import type React from 'react'

type ImeKeyState = Pick<KeyboardEvent, 'isComposing' | 'keyCode'>

/**
 * Whether a key event belongs to an IME (input method) composition, such as the Enter or Escape
 * that confirms or cancels Chinese pinyin candidates. Enter/Escape handlers that commit or
 * cancel an inline edit return early on these so a half-typed name is not committed or lost.
 * macOS and some IMEs report these keys as 'Enter'/'Escape' with isComposing set or keyCode 229;
 * Chromium on Windows usually reports 'Process' instead.
 */
export function isImeComposing(event: React.KeyboardEvent | KeyboardEvent): boolean {
  const source: ImeKeyState = 'nativeEvent' in event ? event.nativeEvent : event
  return source.isComposing === true || source.keyCode === 229
}
