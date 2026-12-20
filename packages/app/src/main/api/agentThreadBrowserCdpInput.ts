/**
 * Keyboard and mouse input for the browser child, translated from Playwright 1.62.1
 * `packages/playwright-core/src/server/input.ts` and `src/server/chromium/crInput.ts`
 * (Apache-2.0, Microsoft Corporation; locatable in node_modules/playwright-core/lib/coreBundle.js:
 * input.ts at ~1140300, usKeyboardLayout.ts at ~1132800, crInput.ts at ~1807300).
 *
 * The complete `USKeyboardLayout` table below is copied verbatim from playwright-core 1.62.1
 * (`usKeyboardLayout.ts`, Apache-2.0) and built with the same `buildLayoutClosure` + alias rules.
 *
 * Only Windows/Chromium is targeted: `commands` on keyDown is always `[]` and `ControlOrMeta`
 * resolves to `Control` (non-darwin branch).
 */
import { BrowserCdpAbortedError } from './agentThreadBrowserCdpSession'
import { DriverError } from './agentThreadBrowserErrors'

export const US_KEYBOARD_LAYOUT_PROVENANCE =
  'playwright-core@1.62.1 node_modules/playwright-core/lib/coreBundle.js usKeyboardLayout.ts (Apache-2.0)'

export type UsKeyboardLayoutEntry = Readonly<{
  keyCode?: number
  keyCodeWithoutLocation?: number
  key: string
  shiftKey?: string
  shiftKeyCode?: number
  text?: string
  location?: number
}>

/** Verbatim copy of Playwright 1.62.1 `USKeyboardLayout` (see provenance above). */
export const US_KEYBOARD_LAYOUT: Readonly<Record<string, UsKeyboardLayoutEntry>> = {
  // Functions row
  Escape: { keyCode: 27, key: 'Escape' },
  F1: { keyCode: 112, key: 'F1' },
  F2: { keyCode: 113, key: 'F2' },
  F3: { keyCode: 114, key: 'F3' },
  F4: { keyCode: 115, key: 'F4' },
  F5: { keyCode: 116, key: 'F5' },
  F6: { keyCode: 117, key: 'F6' },
  F7: { keyCode: 118, key: 'F7' },
  F8: { keyCode: 119, key: 'F8' },
  F9: { keyCode: 120, key: 'F9' },
  F10: { keyCode: 121, key: 'F10' },
  F11: { keyCode: 122, key: 'F11' },
  F12: { keyCode: 123, key: 'F12' },
  // Numbers row
  Backquote: { keyCode: 192, shiftKey: '~', key: '`' },
  Digit1: { keyCode: 49, shiftKey: '!', key: '1' },
  Digit2: { keyCode: 50, shiftKey: '@', key: '2' },
  Digit3: { keyCode: 51, shiftKey: '#', key: '3' },
  Digit4: { keyCode: 52, shiftKey: '$', key: '4' },
  Digit5: { keyCode: 53, shiftKey: '%', key: '5' },
  Digit6: { keyCode: 54, shiftKey: '^', key: '6' },
  Digit7: { keyCode: 55, shiftKey: '&', key: '7' },
  Digit8: { keyCode: 56, shiftKey: '*', key: '8' },
  Digit9: { keyCode: 57, shiftKey: '(', key: '9' },
  Digit0: { keyCode: 48, shiftKey: ')', key: '0' },
  Minus: { keyCode: 189, shiftKey: '_', key: '-' },
  Equal: { keyCode: 187, shiftKey: '+', key: '=' },
  Backslash: { keyCode: 220, shiftKey: '|', key: '\\' },
  Backspace: { keyCode: 8, key: 'Backspace' },
  // First row
  Tab: { keyCode: 9, key: 'Tab' },
  KeyQ: { keyCode: 81, shiftKey: 'Q', key: 'q' },
  KeyW: { keyCode: 87, shiftKey: 'W', key: 'w' },
  KeyE: { keyCode: 69, shiftKey: 'E', key: 'e' },
  KeyR: { keyCode: 82, shiftKey: 'R', key: 'r' },
  KeyT: { keyCode: 84, shiftKey: 'T', key: 't' },
  KeyY: { keyCode: 89, shiftKey: 'Y', key: 'y' },
  KeyU: { keyCode: 85, shiftKey: 'U', key: 'u' },
  KeyI: { keyCode: 73, shiftKey: 'I', key: 'i' },
  KeyO: { keyCode: 79, shiftKey: 'O', key: 'o' },
  KeyP: { keyCode: 80, shiftKey: 'P', key: 'p' },
  BracketLeft: { keyCode: 219, shiftKey: '{', key: '[' },
  BracketRight: { keyCode: 221, shiftKey: '}', key: ']' },
  // Second row
  CapsLock: { keyCode: 20, key: 'CapsLock' },
  KeyA: { keyCode: 65, shiftKey: 'A', key: 'a' },
  KeyS: { keyCode: 83, shiftKey: 'S', key: 's' },
  KeyD: { keyCode: 68, shiftKey: 'D', key: 'd' },
  KeyF: { keyCode: 70, shiftKey: 'F', key: 'f' },
  KeyG: { keyCode: 71, shiftKey: 'G', key: 'g' },
  KeyH: { keyCode: 72, shiftKey: 'H', key: 'h' },
  KeyJ: { keyCode: 74, shiftKey: 'J', key: 'j' },
  KeyK: { keyCode: 75, shiftKey: 'K', key: 'k' },
  KeyL: { keyCode: 76, shiftKey: 'L', key: 'l' },
  Semicolon: { keyCode: 186, shiftKey: ':', key: ';' },
  Quote: { keyCode: 222, shiftKey: '"', key: "'" },
  Enter: { keyCode: 13, key: 'Enter', text: '\r' },
  // Third row
  ShiftLeft: { keyCode: 160, keyCodeWithoutLocation: 16, key: 'Shift', location: 1 },
  KeyZ: { keyCode: 90, shiftKey: 'Z', key: 'z' },
  KeyX: { keyCode: 88, shiftKey: 'X', key: 'x' },
  KeyC: { keyCode: 67, shiftKey: 'C', key: 'c' },
  KeyV: { keyCode: 86, shiftKey: 'V', key: 'v' },
  KeyB: { keyCode: 66, shiftKey: 'B', key: 'b' },
  KeyN: { keyCode: 78, shiftKey: 'N', key: 'n' },
  KeyM: { keyCode: 77, shiftKey: 'M', key: 'm' },
  Comma: { keyCode: 188, shiftKey: '<', key: ',' },
  Period: { keyCode: 190, shiftKey: '>', key: '.' },
  Slash: { keyCode: 191, shiftKey: '?', key: '/' },
  ShiftRight: { keyCode: 161, keyCodeWithoutLocation: 16, key: 'Shift', location: 2 },
  // Last row
  ControlLeft: { keyCode: 162, keyCodeWithoutLocation: 17, key: 'Control', location: 1 },
  MetaLeft: { keyCode: 91, key: 'Meta', location: 1 },
  AltLeft: { keyCode: 164, keyCodeWithoutLocation: 18, key: 'Alt', location: 1 },
  Space: { keyCode: 32, key: ' ' },
  AltRight: { keyCode: 165, keyCodeWithoutLocation: 18, key: 'Alt', location: 2 },
  AltGraph: { keyCode: 225, key: 'AltGraph' },
  MetaRight: { keyCode: 92, key: 'Meta', location: 2 },
  ContextMenu: { keyCode: 93, key: 'ContextMenu' },
  ControlRight: { keyCode: 163, keyCodeWithoutLocation: 17, key: 'Control', location: 2 },
  // Center block
  PrintScreen: { keyCode: 44, key: 'PrintScreen' },
  ScrollLock: { keyCode: 145, key: 'ScrollLock' },
  Pause: { keyCode: 19, key: 'Pause' },
  PageUp: { keyCode: 33, key: 'PageUp' },
  PageDown: { keyCode: 34, key: 'PageDown' },
  Insert: { keyCode: 45, key: 'Insert' },
  Delete: { keyCode: 46, key: 'Delete' },
  Home: { keyCode: 36, key: 'Home' },
  End: { keyCode: 35, key: 'End' },
  ArrowLeft: { keyCode: 37, key: 'ArrowLeft' },
  ArrowUp: { keyCode: 38, key: 'ArrowUp' },
  ArrowRight: { keyCode: 39, key: 'ArrowRight' },
  ArrowDown: { keyCode: 40, key: 'ArrowDown' },
  // Media keys
  AudioVolumeMute: { keyCode: 173, key: 'AudioVolumeMute' },
  AudioVolumeDown: { keyCode: 174, key: 'AudioVolumeDown' },
  AudioVolumeUp: { keyCode: 175, key: 'AudioVolumeUp' },
  MediaTrackNext: { keyCode: 176, key: 'MediaTrackNext' },
  MediaTrackPrevious: { keyCode: 177, key: 'MediaTrackPrevious' },
  MediaPlayPause: { keyCode: 179, key: 'MediaPlayPause' },
  // Numpad
  NumLock: { keyCode: 144, key: 'NumLock' },
  NumpadDivide: { keyCode: 111, key: '/', location: 3 },
  NumpadMultiply: { keyCode: 106, key: '*', location: 3 },
  NumpadSubtract: { keyCode: 109, key: '-', location: 3 },
  Numpad7: { keyCode: 36, shiftKeyCode: 103, key: 'Home', shiftKey: '7', location: 3 },
  Numpad8: { keyCode: 38, shiftKeyCode: 104, key: 'ArrowUp', shiftKey: '8', location: 3 },
  Numpad9: { keyCode: 33, shiftKeyCode: 105, key: 'PageUp', shiftKey: '9', location: 3 },
  Numpad4: { keyCode: 37, shiftKeyCode: 100, key: 'ArrowLeft', shiftKey: '4', location: 3 },
  Numpad5: { keyCode: 12, shiftKeyCode: 101, key: 'Clear', shiftKey: '5', location: 3 },
  Numpad6: { keyCode: 39, shiftKeyCode: 102, key: 'ArrowRight', shiftKey: '6', location: 3 },
  NumpadAdd: { keyCode: 107, key: '+', location: 3 },
  Numpad1: { keyCode: 35, shiftKeyCode: 97, key: 'End', shiftKey: '1', location: 3 },
  Numpad2: { keyCode: 40, shiftKeyCode: 98, key: 'ArrowDown', shiftKey: '2', location: 3 },
  Numpad3: { keyCode: 34, shiftKeyCode: 99, key: 'PageDown', shiftKey: '3', location: 3 },
  Numpad0: { keyCode: 45, shiftKeyCode: 96, key: 'Insert', shiftKey: '0', location: 3 },
  NumpadDecimal: { keyCode: 46, shiftKeyCode: 110, key: '\0', shiftKey: '.', location: 3 },
  NumpadEnter: { keyCode: 13, key: 'Enter', text: '\r', location: 3 }
}

export const KEYPAD_LOCATION = 3
export const KEYBOARD_MODIFIERS = ['Alt', 'Control', 'Meta', 'Shift'] as const

const KEYBOARD_LAYOUT_ALIASES = new Map<string, string[]>([
  ['ShiftLeft', ['Shift']],
  ['ControlLeft', ['Control']],
  ['AltLeft', ['Alt']],
  ['MetaLeft', ['Meta']],
  ['Enter', ['\n', '\r']]
])

export type KeyboardKeyDescription = Readonly<{
  key: string
  keyCode: number
  keyCodeWithoutLocation: number
  code: string
  text: string
  location: number
  shifted?: KeyboardKeyDescription
}>

/** Playwright input.ts `buildLayoutClosure`. */
export const buildUsKeyboardLayout = (
  layout: Readonly<Record<string, UsKeyboardLayoutEntry>> = US_KEYBOARD_LAYOUT
): Map<string, KeyboardKeyDescription> => {
  const result = new Map<string, KeyboardKeyDescription>()
  for (const code of Object.keys(layout)) {
    const definition = layout[code]
    const description: KeyboardKeyDescription = {
      key: definition.key || '',
      keyCode: definition.keyCode || 0,
      keyCodeWithoutLocation: definition.keyCodeWithoutLocation || definition.keyCode || 0,
      code,
      text: definition.text || '',
      location: definition.location || 0
    }
    if (description.key.length === 1) {
      ;(description as { text: string }).text = description.key
    }
    let shiftedDescription: KeyboardKeyDescription | undefined
    if (definition.shiftKey) {
      if (definition.shiftKey.length !== 1) throw new Error('Invalid shiftKey in keyboard layout')
      shiftedDescription = { ...description, key: definition.shiftKey, text: definition.shiftKey }
      if (definition.shiftKeyCode) {
        ;(shiftedDescription as { keyCode: number }).keyCode = definition.shiftKeyCode
      }
    }
    result.set(code, { ...description, shifted: shiftedDescription })
    const aliases = KEYBOARD_LAYOUT_ALIASES.get(code)
    if (aliases !== undefined) {
      for (const alias of aliases) result.set(alias, description)
    }
    if (definition.location) continue
    if (description.key.length === 1) result.set(description.key, description)
    if (shiftedDescription !== undefined) {
      result.set(shiftedDescription.key, { ...shiftedDescription, shifted: undefined })
    }
  }
  return result
}

export const usKeyboardLayout = buildUsKeyboardLayout()

export const resolveSmartModifierString = (key: string): string =>
  key === 'ControlOrMeta' ? (process.platform === 'darwin' ? 'Meta' : 'Control') : key

export const resolveSmartModifier = (modifier: string): string =>
  modifier === 'ControlOrMeta' ? resolveSmartModifierString(modifier) : modifier

export const toModifiersMask = (modifiers: ReadonlySet<string>): number => {
  let mask = 0
  if (modifiers.has('Alt')) mask |= 1
  if (modifiers.has('Control')) mask |= 2
  if (modifiers.has('Meta')) mask |= 4
  if (modifiers.has('Shift')) mask |= 8
  return mask
}

export const toButtonsMask = (buttons: ReadonlySet<string>): number => {
  let mask = 0
  if (buttons.has('left')) mask |= 1
  if (buttons.has('right')) mask |= 2
  if (buttons.has('middle')) mask |= 4
  return mask
}

export type InputDispatch = {
  (method: string, params: Record<string, unknown>, sessionId?: string): Promise<unknown>
  deadlineMs?: number | null
  signal?: AbortSignal
}

export type MouseDragManager = {
  isDragging(): boolean
  interceptDragCausedByMove(
    dispatch: InputDispatch,
    x: number,
    y: number,
    button: string,
    buttons: ReadonlySet<string>,
    modifiers: ReadonlySet<string>,
    moveCallback: () => Promise<void>
  ): Promise<void>
  drop(dispatch: InputDispatch, x: number, y: number, modifiers: ReadonlySet<string>): Promise<void>
}

export type KeyPressOptions = Readonly<{
  delay?: number
  wait?: (ms: number) => Promise<void>
}>

export class UnknownKeyboardKeyError extends Error {
  constructor(key: string) {
    super(`Unknown key: "${key}"`)
    this.name = 'UnknownKeyboardKeyError'
  }
}

export class UnknownModifierError extends Error {
  constructor(modifier: string) {
    super(`Unknown modifier ${modifier}`)
    this.name = 'UnknownModifierError'
  }
}

/** Playwright input.ts Keyboard (Windows/crInput behavior). */
export class BrowserKeyboard {
  private readonly pressedModifiers = new Set<string>()
  private readonly pressedKeys = new Set<string>()
  private readonly layout: Map<string, KeyboardKeyDescription>

  constructor(layout: Map<string, KeyboardKeyDescription> = usKeyboardLayout) {
    this.layout = layout
  }

  private keyDescriptionForString(str: string): KeyboardKeyDescription {
    const keyString = resolveSmartModifierString(str)
    let description = this.layout.get(keyString)
    if (description === undefined) throw new UnknownKeyboardKeyError(keyString)
    const shift = this.pressedModifiers.has('Shift')
    description = shift && description.shifted ? description.shifted : description
    if (
      this.pressedModifiers.size > 1 ||
      (!this.pressedModifiers.has('Shift') && this.pressedModifiers.size === 1)
    ) {
      return { ...description, text: '' }
    }
    return description
  }

  async down(key: string, dispatch: InputDispatch): Promise<void> {
    const description = this.keyDescriptionForString(key)
    const autoRepeat = this.pressedKeys.has(description.code)
    this.pressedKeys.add(description.code)
    if ((KEYBOARD_MODIFIERS as readonly string[]).includes(description.key)) {
      this.pressedModifiers.add(description.key)
    }
    await dispatch('Input.dispatchKeyEvent', {
      type: description.text ? 'keyDown' : 'rawKeyDown',
      modifiers: toModifiersMask(this.pressedModifiers),
      windowsVirtualKeyCode: description.keyCodeWithoutLocation,
      code: description.code,
      commands: [],
      key: description.key,
      text: description.text,
      unmodifiedText: description.text,
      autoRepeat,
      location: description.location,
      isKeypad: description.location === KEYPAD_LOCATION
    })
  }

  async up(key: string, dispatch: InputDispatch): Promise<void> {
    const description = this.keyDescriptionForString(key)
    if ((KEYBOARD_MODIFIERS as readonly string[]).includes(description.key)) {
      this.pressedModifiers.delete(description.key)
    }
    this.pressedKeys.delete(description.code)
    await dispatch('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: toModifiersMask(this.pressedModifiers),
      key: description.key,
      windowsVirtualKeyCode: description.keyCodeWithoutLocation,
      code: description.code,
      location: description.location
    })
  }

  async insertText(text: string, dispatch: InputDispatch): Promise<void> {
    await dispatch('Input.insertText', { text })
  }

  async press(key: string, dispatch: InputDispatch, options: KeyPressOptions = {}): Promise<void> {
    const tokens: string[] = []
    let building = ''
    for (const char of key) {
      if (char === '+' && building) {
        tokens.push(building)
        building = ''
      } else {
        building += char
      }
    }
    tokens.push(building)
    const mainKey = tokens[tokens.length - 1]
    for (let index = 0; index < tokens.length - 1; index += 1) {
      await this.down(tokens[index], dispatch)
    }
    await this.down(mainKey, dispatch)
    if (options.delay) await (options.wait ?? ((ms) => delay(ms)))(options.delay)
    await this.up(mainKey, dispatch)
    for (let index = tokens.length - 2; index >= 0; index -= 1) {
      await this.up(tokens[index], dispatch)
    }
  }

  async type(text: string, dispatch: InputDispatch, options: KeyPressOptions = {}): Promise<void> {
    const delayMs = options.delay || undefined
    for (const char of text) {
      if (this.layout.has(char)) {
        await this.press(char, dispatch, {
          ...(delayMs === undefined ? {} : { delay: delayMs }),
          ...(options.wait === undefined ? {} : { wait: options.wait })
        })
      } else {
        if (delayMs) await (options.wait ?? ((ms) => delay(ms)))(delayMs)
        await this.insertText(char, dispatch)
      }
    }
  }

  /** Playwright Keyboard.ensureModifiers; returns the modifiers to restore afterwards. */
  async ensureModifiers(modifiers: readonly string[], dispatch: InputDispatch): Promise<string[]> {
    const resolved = modifiers.map(resolveSmartModifier)
    for (const modifier of resolved) {
      if (!(KEYBOARD_MODIFIERS as readonly string[]).includes(modifier)) {
        throw new UnknownModifierError(modifier)
      }
    }
    const restore = Array.from(this.pressedModifiers)
    for (const key of KEYBOARD_MODIFIERS) {
      const needDown = resolved.includes(key)
      const isDown = this.pressedModifiers.has(key)
      if (needDown && !isDown) await this.down(key, dispatch)
      else if (!needDown && isDown) await this.up(key, dispatch)
    }
    return restore
  }

  modifiers(): ReadonlySet<string> {
    return this.pressedModifiers
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export type MouseButtonOptions = Readonly<{ button?: string; clickCount?: number }>

export type MouseClickOptions = MouseButtonOptions &
  Readonly<{
    delay?: number | null
    steps?: number
    wait?: (ms: number) => Promise<void>
  }>

/** Playwright input.ts Mouse (Windows/crInput behavior). */
export class BrowserMouse {
  private x = 0
  private y = 0
  private lastButton = 'none'
  private readonly buttons = new Set<string>()
  private readonly keyboard: BrowserKeyboard
  private dragManager: MouseDragManager | undefined

  constructor(keyboard: BrowserKeyboard) {
    this.keyboard = keyboard
  }

  setDragManager(dragManager: MouseDragManager | undefined): void {
    this.dragManager = dragManager
  }

  currentPoint(): { x: number; y: number } {
    return { x: this.x, y: this.y }
  }

  async move(
    x: number,
    y: number,
    dispatch: InputDispatch,
    options: { steps?: number; forClick?: boolean } = {}
  ): Promise<void> {
    const { steps = 1 } = options
    const fromX = this.x
    const fromY = this.y
    this.x = x
    this.y = y
    for (let index = 1; index <= steps; index += 1) {
      const middleX = fromX + (x - fromX) * (index / steps)
      const middleY = fromY + (y - fromY) * (index / steps)
      const button = this.lastButton
      const buttons = toButtonsMask(this.buttons)
      const modifiers = toModifiersMask(this.keyboard.modifiers())
      const force = this.buttons.size > 0 ? 0.5 : 0
      const actualMove = async (): Promise<void> => {
        await dispatch('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          button,
          buttons,
          x: middleX,
          y: middleY,
          modifiers,
          force
        })
      }
      if (options.forClick || this.dragManager === undefined) await actualMove()
      else {
        await this.dragManager.interceptDragCausedByMove(
          dispatch,
          middleX,
          middleY,
          button,
          new Set(this.buttons),
          new Set(this.keyboard.modifiers()),
          actualMove
        )
      }
    }
  }

  async down(dispatch: InputDispatch, options: MouseButtonOptions = {}): Promise<void> {
    const { button = 'left', clickCount = 1 } = options
    this.lastButton = button
    this.buttons.add(button)
    if (this.dragManager?.isDragging()) return
    await dispatch('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      button,
      buttons: toButtonsMask(this.buttons),
      x: this.x,
      y: this.y,
      modifiers: toModifiersMask(this.keyboard.modifiers()),
      clickCount,
      force: this.buttons.size > 0 ? 0.5 : 0
    })
  }

  async up(dispatch: InputDispatch, options: MouseButtonOptions = {}): Promise<void> {
    const { button = 'left', clickCount = 1 } = options
    this.lastButton = 'none'
    this.buttons.delete(button)
    if (this.dragManager?.isDragging()) {
      await this.dragManager.drop(dispatch, this.x, this.y, new Set(this.keyboard.modifiers()))
      return
    }
    await dispatch('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      button,
      buttons: toButtonsMask(this.buttons),
      x: this.x,
      y: this.y,
      modifiers: toModifiersMask(this.keyboard.modifiers()),
      clickCount
    })
  }

  async click(
    x: number,
    y: number,
    dispatch: InputDispatch,
    options: MouseClickOptions = {}
  ): Promise<void> {
    const { delay: delayMs = null, clickCount = 1, steps } = options
    if (delayMs) {
      await this.move(x, y, dispatch, { forClick: true, ...(steps === undefined ? {} : { steps }) })
      for (let count = 1; count <= clickCount; count += 1) {
        await this.down(dispatch, { ...options, clickCount: count })
        await (options.wait ?? ((ms) => delay(ms)))(delayMs)
        await this.up(dispatch, { ...options, clickCount: count })
        if (count < clickCount) await (options.wait ?? ((ms) => delay(ms)))(delayMs)
      }
      return
    }
    const promises: Array<Promise<void>> = []
    const movePromise = this.move(x, y, dispatch, {
      forClick: true,
      ...(steps === undefined ? {} : { steps })
    })
    if (steps !== undefined && steps > 1) await movePromise
    else promises.push(movePromise)
    for (let count = 1; count <= clickCount; count += 1) {
      promises.push(this.down(dispatch, { ...options, clickCount: count }))
      promises.push(this.up(dispatch, { ...options, clickCount: count }))
    }
    await Promise.all(promises)
  }

  async wheel(deltaX: number, deltaY: number, dispatch: InputDispatch): Promise<void> {
    await dispatch('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: this.x,
      y: this.y,
      modifiers: toModifiersMask(this.keyboard.modifiers()),
      deltaX,
      deltaY
    })
  }
}

/** Convert Any keyboard/input error into the KT DriverError shape. */
export const translateInputError = (error: unknown): DriverError => {
  if (error instanceof DriverError) return error
  if (error instanceof UnknownModifierError || error instanceof UnknownKeyboardKeyError) {
    return new DriverError('the call failed', { detail: error.message })
  }
  if (error instanceof BrowserCdpAbortedError) {
    return new DriverError('the call was cancelled')
  }
  if (error instanceof Error) {
    return new DriverError('the call failed', { detail: error.message.split('\n', 1)[0] ?? '' })
  }
  return new DriverError('the call failed')
}
