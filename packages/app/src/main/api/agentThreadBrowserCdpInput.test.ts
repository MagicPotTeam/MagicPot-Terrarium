import { describe, expect, it } from 'vitest'
import {
  BrowserKeyboard,
  BrowserMouse,
  KEYBOARD_MODIFIERS,
  KEYPAD_LOCATION,
  US_KEYBOARD_LAYOUT,
  US_KEYBOARD_LAYOUT_PROVENANCE,
  UnknownKeyboardKeyError,
  UnknownModifierError,
  buildUsKeyboardLayout,
  resolveSmartModifier,
  resolveSmartModifierString,
  toButtonsMask,
  toModifiersMask,
  usKeyboardLayout,
  type InputDispatch
} from './agentThreadBrowserCdpInput'

type Sent = { method: string; params: Record<string, unknown> }

const recorder = () => {
  const sent: Sent[] = []
  const dispatch: InputDispatch = async (method, params) => {
    sent.push({ method, params })
    return {}
  }
  return { sent, dispatch }
}

describe('BrowserCdpInput (Playwright 1.62.1 input.ts/crInput.ts)', () => {
  it('vendors the complete USKeyboardLayout table verbatim with provenance', () => {
    expect(US_KEYBOARD_LAYOUT_PROVENANCE).toContain('playwright-core@1.62.1')
    const codes = Object.keys(US_KEYBOARD_LAYOUT)
    expect(codes.length).toBeGreaterThanOrEqual(100)
    expect(US_KEYBOARD_LAYOUT.KeyA).toEqual({ keyCode: 65, shiftKey: 'A', key: 'a' })
    expect(US_KEYBOARD_LAYOUT.Enter).toEqual({ keyCode: 13, key: 'Enter', text: '\r' })
    expect(US_KEYBOARD_LAYOUT.ShiftLeft).toEqual({
      keyCode: 160,
      keyCodeWithoutLocation: 16,
      key: 'Shift',
      location: 1
    })
    expect(US_KEYBOARD_LAYOUT.NumpadEnter).toEqual({
      keyCode: 13,
      key: 'Enter',
      text: '\r',
      location: KEYPAD_LOCATION
    })
    expect(usKeyboardLayout.get('a')).toMatchObject({
      code: 'KeyA',
      key: 'a',
      keyCode: 65,
      text: 'a'
    })
    expect(usKeyboardLayout.get('A')).toMatchObject({ code: 'KeyA', key: 'A', text: 'A' })
    expect(usKeyboardLayout.get('Control')).toMatchObject({
      code: 'ControlLeft',
      key: 'Control',
      keyCode: 162,
      keyCodeWithoutLocation: 17
    })
    expect(buildUsKeyboardLayout().size).toBe(usKeyboardLayout.size)
  })

  it('samples at least 30 keyboard keys with exact Input.dispatchKeyEvent parameters', async () => {
    const samples = Object.entries(US_KEYBOARD_LAYOUT)
      .filter(([, definition]) => definition.location === undefined && definition.key.length === 1)
      .slice(0, 32)
    expect(samples.length).toBeGreaterThanOrEqual(30)
    for (const [code, definition] of samples) {
      const keyboard = new BrowserKeyboard()
      const { sent, dispatch } = recorder()
      await keyboard.press(definition.key, dispatch)
      expect(sent).toEqual([
        {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: 'keyDown',
            modifiers: 0,
            windowsVirtualKeyCode: definition.keyCode,
            code,
            commands: [],
            key: definition.key,
            text: definition.key,
            unmodifiedText: definition.key,
            autoRepeat: false,
            location: 0,
            isKeypad: false
          }
        },
        {
          method: 'Input.dispatchKeyEvent',
          params: {
            type: 'keyUp',
            modifiers: 0,
            key: definition.key,
            windowsVirtualKeyCode: definition.keyCode,
            code,
            location: 0
          }
        }
      ])
    }
    // Explicit named samples.
    const keyboard = new BrowserKeyboard()
    const { sent, dispatch } = recorder()
    await keyboard.press('Enter', dispatch)
    expect(sent).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyDown',
          modifiers: 0,
          windowsVirtualKeyCode: 13,
          code: 'Enter',
          commands: [],
          key: 'Enter',
          text: '\r',
          unmodifiedText: '\r',
          autoRepeat: false,
          location: 0,
          isKeypad: false
        }
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          modifiers: 0,
          key: 'Enter',
          windowsVirtualKeyCode: 13,
          code: 'Enter',
          location: 0
        }
      }
    ])
  })

  it('implements modifier combinations, keydown/keyup order and masks', async () => {
    expect(KEYBOARD_MODIFIERS).toEqual(['Alt', 'Control', 'Meta', 'Shift'])
    expect(resolveSmartModifierString('ControlOrMeta')).toBe(
      process.platform === 'darwin' ? 'Meta' : 'Control'
    )
    expect(resolveSmartModifier('ControlOrMeta')).toBe(resolveSmartModifierString('ControlOrMeta'))
    expect(toModifiersMask(new Set(['Alt', 'Control', 'Meta', 'Shift']))).toBe(15)
    expect(toButtonsMask(new Set(['left', 'right', 'middle']))).toBe(7)

    const keyboard = new BrowserKeyboard()
    const { sent, dispatch } = recorder()
    await keyboard.press('Control+A', dispatch)
    expect(sent).toEqual([
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'rawKeyDown',
          modifiers: 2,
          windowsVirtualKeyCode: 17,
          code: 'ControlLeft',
          commands: [],
          key: 'Control',
          text: '',
          unmodifiedText: '',
          autoRepeat: false,
          location: 1,
          isKeypad: false
        }
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'rawKeyDown',
          modifiers: 2,
          windowsVirtualKeyCode: 65,
          code: 'KeyA',
          commands: [],
          key: 'A',
          text: '',
          unmodifiedText: '',
          autoRepeat: false,
          location: 0,
          isKeypad: false
        }
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          modifiers: 2,
          key: 'A',
          windowsVirtualKeyCode: 65,
          code: 'KeyA',
          location: 0
        }
      },
      {
        method: 'Input.dispatchKeyEvent',
        params: {
          type: 'keyUp',
          modifiers: 0,
          key: 'Control',
          windowsVirtualKeyCode: 17,
          code: 'ControlLeft',
          location: 1
        }
      }
    ])

    const shifted = new BrowserKeyboard()
    const shiftedRec = recorder()
    await shifted.press('Shift+A', shiftedRec.dispatch)
    expect(shiftedRec.sent[0].params).toMatchObject({
      type: 'rawKeyDown',
      code: 'ShiftLeft',
      key: 'Shift',
      modifiers: 8
    })
    expect(shiftedRec.sent[1].params).toMatchObject({
      type: 'keyDown',
      code: 'KeyA',
      key: 'A',
      text: 'A',
      modifiers: 8
    })
    expect(shiftedRec.sent[2].params).toMatchObject({
      type: 'keyUp',
      code: 'KeyA',
      key: 'A',
      modifiers: 8
    })
    expect(shiftedRec.sent[3].params).toMatchObject({
      type: 'keyUp',
      code: 'ShiftLeft',
      key: 'Shift',
      modifiers: 0
    })

    // ensureModifiers follows Playwright's fixed [Alt, Control, Meta, Shift] order and
    // restores the previous set in the same fixed order.
    const ensured = new BrowserKeyboard()
    const ensuredRec = recorder()
    const restore = await ensured.ensureModifiers(['Shift', 'Control'], ensuredRec.dispatch)
    expect(restore).toEqual([])
    expect(ensuredRec.sent.map((entry) => entry.params.code)).toEqual(['ControlLeft', 'ShiftLeft'])
    ensuredRec.sent.length = 0
    await ensured.ensureModifiers(restore, ensuredRec.dispatch)
    expect(ensuredRec.sent.map((entry) => entry.params)).toMatchObject([
      { type: 'keyUp', code: 'ControlLeft', modifiers: 8 },
      { type: 'keyUp', code: 'ShiftLeft', modifiers: 0 }
    ])
  })

  it('types emoji/CJK through Input.insertText and ASCII through key events', async () => {
    const keyboard = new BrowserKeyboard()
    const { sent, dispatch } = recorder()
    await keyboard.type('a😀中b', dispatch)
    expect(sent.map((entry) => entry.method)).toEqual([
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent',
      'Input.insertText',
      'Input.insertText',
      'Input.dispatchKeyEvent',
      'Input.dispatchKeyEvent'
    ])
    expect(sent[0].params).toMatchObject({ type: 'keyDown', code: 'KeyA', key: 'a', text: 'a' })
    expect(sent[1].params).toMatchObject({ type: 'keyUp', code: 'KeyA', key: 'a' })
    expect(sent[2].params).toEqual({ text: '😀' })
    expect(sent[3].params).toEqual({ text: '中' })
    expect(sent[4].params).toMatchObject({ type: 'keyDown', code: 'KeyB', key: 'b', text: 'b' })
    expect(sent[5].params).toMatchObject({ type: 'keyUp', code: 'KeyB', key: 'b' })
  })

  it('rejects unknown keys and modifiers with Playwright wording', async () => {
    const keyboard = new BrowserKeyboard()
    const { dispatch } = recorder()
    await expect(keyboard.down('DefinitelyNotAKey', dispatch)).rejects.toThrow(
      UnknownKeyboardKeyError
    )
    await expect(keyboard.down('DefinitelyNotAKey', dispatch)).rejects.toThrow(
      'Unknown key: "DefinitelyNotAKey"'
    )
    await expect(keyboard.ensureModifiers(['Hyper'], dispatch)).rejects.toThrow(
      UnknownModifierError
    )
    await expect(keyboard.ensureModifiers(['Hyper'], dispatch)).rejects.toThrow(
      'Unknown modifier Hyper'
    )
  })

  it('translates Mouse move/click/down/up/wheel exactly to crInput dispatchMouseEvent', async () => {
    const keyboard = new BrowserKeyboard()
    const mouse = new BrowserMouse(keyboard)
    const { sent, dispatch } = recorder()
    await mouse.move(10, 20, dispatch, { steps: 2 })
    expect(sent).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          button: 'none',
          buttons: 0,
          x: 5,
          y: 10,
          modifiers: 0,
          force: 0
        }
      },
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseMoved',
          button: 'none',
          buttons: 0,
          x: 10,
          y: 20,
          modifiers: 0,
          force: 0
        }
      }
    ])
    sent.length = 0
    await mouse.click(30, 40, dispatch, { button: 'left', clickCount: 2 })
    expect(sent.map((entry) => entry.params)).toEqual([
      {
        type: 'mouseMoved',
        button: 'none',
        buttons: 0,
        x: 30,
        y: 40,
        modifiers: 0,
        force: 0
      },
      {
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        x: 30,
        y: 40,
        modifiers: 0,
        clickCount: 1,
        force: 0.5
      },
      {
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        x: 30,
        y: 40,
        modifiers: 0,
        clickCount: 1
      },
      {
        type: 'mousePressed',
        button: 'left',
        buttons: 1,
        x: 30,
        y: 40,
        modifiers: 0,
        clickCount: 2,
        force: 0.5
      },
      {
        type: 'mouseReleased',
        button: 'left',
        buttons: 0,
        x: 30,
        y: 40,
        modifiers: 0,
        clickCount: 2
      }
    ])
    sent.length = 0
    await keyboard.down('Shift', dispatch)
    sent.length = 0
    await mouse.wheel(3, -4, dispatch)
    expect(sent).toEqual([
      {
        method: 'Input.dispatchMouseEvent',
        params: {
          type: 'mouseWheel',
          x: 30,
          y: 40,
          modifiers: 8,
          deltaX: 3,
          deltaY: -4
        }
      }
    ])
    sent.length = 0
    await mouse.down(dispatch, { button: 'right', clickCount: 3 })
    await mouse.up(dispatch, { button: 'right', clickCount: 3 })
    expect(sent.map((entry) => entry.params)).toEqual([
      {
        type: 'mousePressed',
        button: 'right',
        buttons: 2,
        x: 30,
        y: 40,
        modifiers: 8,
        clickCount: 3,
        force: 0.5
      },
      {
        type: 'mouseReleased',
        button: 'right',
        buttons: 0,
        x: 30,
        y: 40,
        modifiers: 8,
        clickCount: 3
      }
    ])
  })
})
