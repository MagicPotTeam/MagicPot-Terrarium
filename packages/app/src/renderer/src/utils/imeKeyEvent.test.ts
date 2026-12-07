import type React from 'react'
import { describe, expect, it } from 'vitest'

import { isImeComposing } from './imeKeyEvent'

function nativeKey(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init)
}

function reactKey(init: KeyboardEventInit): React.KeyboardEvent {
  // A React synthetic event carries the browser event as nativeEvent; its own fields stay plain.
  return {
    key: init.key,
    keyCode: 0,
    nativeEvent: nativeKey(init)
  } as unknown as React.KeyboardEvent
}

describe('isImeComposing', () => {
  it.each(['Enter', 'Escape'])('detects %s while composing on a native KeyboardEvent', (key) => {
    expect(isImeComposing(nativeKey({ key, isComposing: true }))).toBe(true)
    expect(isImeComposing(nativeKey({ key, keyCode: 229 }))).toBe(true)
  })

  it.each(['Enter', 'Escape'])('detects %s while composing on a React keyboard event', (key) => {
    expect(isImeComposing(reactKey({ key, isComposing: true }))).toBe(true)
    expect(isImeComposing(reactKey({ key, keyCode: 229 }))).toBe(true)
  })

  it('reads the composition state from nativeEvent, not from the synthetic event', () => {
    const event = {
      key: 'Enter',
      keyCode: 229,
      isComposing: true,
      nativeEvent: nativeKey({ key: 'Enter' })
    } as unknown as React.KeyboardEvent

    expect(isImeComposing(event)).toBe(false)
  })

  it.each(['Enter', 'Escape'])('treats a plain %s as not composing', (key) => {
    expect(isImeComposing(nativeKey({ key }))).toBe(false)
    expect(isImeComposing(nativeKey({ key, keyCode: key === 'Enter' ? 13 : 27 }))).toBe(false)
    expect(isImeComposing(reactKey({ key }))).toBe(false)
  })
})
