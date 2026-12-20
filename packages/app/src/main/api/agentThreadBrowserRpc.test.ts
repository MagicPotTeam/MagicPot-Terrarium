import { describe, expect, it } from 'vitest'
import {
  ContextDestroyedError,
  DriverDisconnectedError,
  DriverError,
  DriverTimeoutError,
  NotFileInputError,
  PageClosedError
} from './agentThreadBrowserErrors'
import { PIPE_ERROR_MESSAGES } from './agentThreadBrowserPipeCodec'
import {
  BROWSER_RPC_MAX_MESSAGE_BYTES,
  BROWSER_RPC_METHOD,
  BROWSER_RPC_METHOD_LIMITS,
  BROWSER_RPC_METHODS,
  BROWSER_RPC_RESERVED_METHODS,
  backstopTimeoutMs,
  decodeDriverError,
  encodeDriverError,
  isReservedMethod,
  mapPipeError
} from './agentThreadBrowserRpc'

const expectedT2: Record<string, number | null> = {
  'page.title': 17000,
  'page.goto': 17000,
  'page.history': 17000,
  'page.waitForLoad': 17000,
  'page.snapshot': 17000,
  'page.probe': 17000,
  'page.frameViews': 17000,
  'page.evaluate': 17000,
  'page.content': 17000,
  'page.refCount': 17000,
  'page.click': 17000,
  'page.clickAt': 17000,
  'page.fill': 17000,
  'page.typeText': 17000,
  'page.press': 17000,
  'page.select': 17000,
  'page.setChecked': 17000,
  'page.hover': 17000,
  'page.hoverAt': 17000,
  'page.scrollIntoView': 17000,
  'page.wheel': 17000,
  'page.drag': 17000,
  'page.dragBetween': 17000,
  'page.setInputFiles': 17000,
  'page.chooseFiles': 19000,
  'page.waitForText': 17000,
  'page.screenshot': 21000,
  'page.bringToFront': 17000,
  'page.close': 17000,
  'browser.responsive': 17000,
  'browser.processIds': 10000,
  'browser.newPage': 17000,
  'browser.closeContext': 30000,
  'browser.configure': 10000,
  'browser.quit': 30000,
  'dialog.accept': 10000,
  'dialog.dismiss': 10000,
  'download.saveAs': null,
  'download.cancel': 10000,
  'image.downscale': 30000,
  'typeChecked.begin': 17000,
  'typeChecked.commit': 17000,
  'typeChecked.abort': 5000
}
const expectedT0: Record<string, number | null> = {
  ...expectedT2,
  'page.title': 15000,
  'page.goto': null,
  'page.history': null,
  'page.waitForLoad': null,
  'page.snapshot': null,
  'page.probe': 15000,
  'page.frameViews': 15000,
  'page.evaluate': null,
  'page.content': 15000,
  'page.refCount': 15000,
  'page.click': null,
  'page.clickAt': 15000,
  'page.fill': null,
  'page.typeText': null,
  'page.press': null,
  'page.select': null,
  'page.setChecked': null,
  'page.hover': null,
  'page.hoverAt': 15000,
  'page.scrollIntoView': null,
  'page.wheel': 15000,
  'page.drag': null,
  'page.dragBetween': 15000,
  'page.setInputFiles': null,
  'page.chooseFiles': null,
  'page.waitForText': null,
  'page.screenshot': null,
  'page.bringToFront': 15000,
  'page.close': 15000,
  'browser.responsive': 15000,
  'browser.newPage': 15000,
  'typeChecked.begin': 15000,
  'typeChecked.commit': 15000
}

describe('agentThreadBrowserRpc', () => {
  it('method table: all methods, reserved set exact, limits bounded', () => {
    expect(BROWSER_RPC_METHODS).toHaveLength(43)
    expect(Object.keys(expectedT2).sort()).toEqual([...BROWSER_RPC_METHODS].sort())
    expect(new Set(BROWSER_RPC_METHODS).size).toBe(43)
    expect([...BROWSER_RPC_RESERVED_METHODS].sort()).toEqual(
      [
        'page.close',
        'browser.closeContext',
        'browser.quit',
        'browser.responsive',
        'dialog.accept',
        'dialog.dismiss',
        'download.cancel',
        'typeChecked.abort'
      ].sort()
    )
    const reserved: readonly string[] = BROWSER_RPC_RESERVED_METHODS
    for (const method of BROWSER_RPC_METHODS) {
      expect(isReservedMethod(method)).toBe(reserved.includes(method))
    }
    expect(isReservedMethod('page.goto')).toBe(false)
    expect(isReservedMethod('unknown.method')).toBe(false)
    expect(BROWSER_RPC_METHOD.pageScreenshot).toBe('page.screenshot')
    expect(BROWSER_RPC_MAX_MESSAGE_BYTES).toBe(32 * 1024 * 1024)
    for (const method of BROWSER_RPC_METHODS) {
      const limit = BROWSER_RPC_METHOD_LIMITS[method]
      expect(Number.isInteger(limit)).toBe(true)
      expect(limit).toBeGreaterThanOrEqual(1)
      expect(limit).toBeLessThanOrEqual(BROWSER_RPC_MAX_MESSAGE_BYTES)
    }
    expect(BROWSER_RPC_METHOD_LIMITS['page.screenshot']).toBe(32 * 1024 * 1024)
    expect(BROWSER_RPC_METHOD_LIMITS['page.snapshot']).toBe(32 * 1024 * 1024)
    expect(BROWSER_RPC_METHOD_LIMITS['page.evaluate']).toBe(32 * 1024 * 1024)
    expect(BROWSER_RPC_METHOD_LIMITS['image.downscale']).toBe(32 * 1024 * 1024)
  })

  it.each(BROWSER_RPC_METHODS.map((method) => ({ method })))(
    'backstopTimeoutMs $method (t>0 and t=0)',
    ({ method }) => {
      expect(backstopTimeoutMs(method, 2)).toBe(expectedT2[method])
      expect(backstopTimeoutMs(method, 0)).toBe(expectedT0[method])
    }
  )

  it('backstopTimeoutMs rounding and fixed values', () => {
    expect(backstopTimeoutMs('page.title', 0.001)).toBe(15001)
    expect(backstopTimeoutMs('page.title', 1.0001)).toBe(1001 + 15000)
    expect(backstopTimeoutMs('download.saveAs', 99)).toBeNull()
    expect(backstopTimeoutMs('dialog.accept', undefined)).toBe(10000)
  })

  it('driver error envelope: five tags round-trip, others collapse without detail', () => {
    const cases: Array<[DriverError, string]> = [
      [new DriverError('e1', { detail: 'd1' }), 'DriverError'],
      [new DriverTimeoutError('e2', { detail: 'd2' }), 'DriverTimeoutError'],
      [new DriverDisconnectedError('e3', { detail: 'd3' }), 'DriverDisconnectedError'],
      [new PageClosedError('e4', { detail: 'd4' }), 'PageClosedError'],
      [new ContextDestroyedError('e5', { detail: 'd5' }), 'ContextDestroyedError']
    ]
    for (const [error, tag] of cases) {
      const encoded = encodeDriverError(error)
      expect(encoded).toEqual({ tag, message: error.message, detail: error.detail })
      const decoded = decodeDriverError(encoded)
      expect(Object.getPrototypeOf(decoded).constructor).toBe(
        Object.getPrototypeOf(error).constructor
      )
      expect(decoded.message).toBe(error.message)
      expect(decoded.detail).toBe(error.detail)
      expect(decodeDriverError({ ok: false, error: encoded }).message).toBe(error.message)
    }
    const other = encodeDriverError(new NotFileInputError('nope', { detail: 'secret-detail' }))
    expect(other).toEqual({ tag: 'DriverError', message: 'the call failed' })
    expect('detail' in other).toBe(false)
    expect(encodeDriverError(new Error('raw', { cause: 'x' }))).toEqual({
      tag: 'DriverError',
      message: 'the call failed'
    })
    const forged = decodeDriverError({
      tag: 'BrowserClosedError',
      message: 'closed',
      detail: 'keep-out'
    })
    expect(forged.constructor).toBe(DriverError)
    expect(forged.message).toBe('the call failed')
    expect(forged.detail).toBe('')
    for (const tag of [
      'NavigationBlockedError',
      'ActionFailedError',
      'DialogOpenedError',
      'Nope'
    ]) {
      const err = decodeDriverError({ tag, message: 'm', detail: 'd' })
      expect(err.constructor).toBe(DriverError)
      expect(err.message).toBe('the call failed')
      expect(err.detail).toBe('')
    }
  })

  it('driver error decode: 20000/20001 UTF-16 code units, surrogate pairs, malformed inputs', () => {
    const max = 'a'.repeat(20000)
    expect(decodeDriverError({ tag: 'DriverError', message: max }).message).toBe(max)
    expect(decodeDriverError({ tag: 'DriverError', message: max + 'a' }).message).toBe(
      'the call failed'
    )
    expect(decodeDriverError({ tag: 'DriverError', message: 'm', detail: max }).detail).toBe(max)
    expect(decodeDriverError({ tag: 'DriverError', message: 'm', detail: max + 'a' }).message).toBe(
      'the call failed'
    )
    const surrogate20k = '😀'.repeat(10000)
    expect(surrogate20k.length).toBe(20000)
    expect(decodeDriverError({ tag: 'DriverError', message: surrogate20k }).message).toBe(
      surrogate20k
    )
    expect(decodeDriverError({ tag: 'DriverError', message: surrogate20k + 'a' }).message).toBe(
      'the call failed'
    )
    const parsed = JSON.parse(
      '{"__proto__":{"tag":"DriverError","message":"polluted"},"tag":"PageClosedError","message":"closed"}'
    )
    expectRpcError(() => decodeDriverError(parsed), 'invalid browser RPC result')
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'tag')).toBe(false)
    const protoOnly = JSON.parse('{"__proto__":{"tag":"DriverError","message":"x"}}')
    expectRpcError(() => decodeDriverError(protoOnly), 'invalid browser RPC result')
    expectRpcError(
      () => decodeDriverError({ tag: 'DriverError', message: 'm', extra: 1 }),
      'invalid browser RPC result'
    )
    for (const bad of [
      null,
      undefined,
      123,
      'DriverError',
      [],
      ['DriverError', 'm'],
      {},
      { tag: 1, message: 'm' },
      { tag: 'DriverError', message: 2 },
      { tag: 'DriverError', message: 'm', detail: null },
      { tag: 'DriverError', message: 'm', detail: 5 },
      { tag: 'DriverError' }
    ]) {
      const err = decodeDriverError(bad)
      expect(err.constructor).toBe(DriverError)
      expect(err.message).toBe('the call failed')
      expect(err.detail).toBe('')
    }
  })

  const disconnectedCodes = new Set([
    'protocol-error',
    'frame-too-large',
    'handshake-failed',
    'not-connected',
    'session-dead',
    'connection-closed',
    'request-timeout',
    'cancel-timeout',
    'pipe-unavailable'
  ])
  it.each(Object.keys(PIPE_ERROR_MESSAGES))('mapPipeError %s', (code) => {
    const mapped = mapPipeError(code)
    expect(mapped).toBeInstanceOf(DriverError)
    if (disconnectedCodes.has(code)) {
      expect(mapped).toBeInstanceOf(DriverDisconnectedError)
      expect(mapped.message).toBe('the browser closed unexpectedly')
    } else if (code === 'cancelled') {
      expect(mapped.constructor).toBe(DriverError)
      expect(mapped.message).toBe('the call was cancelled')
    } else if (code === 'message-too-large') {
      expect(mapped.constructor).toBe(DriverError)
      expect(mapped.message).toBe('the call failed')
      expect(mapped.detail).toBe('message too large')
    } else if (code === 'in-flight-limit') {
      expect(mapped.constructor).toBe(DriverError)
      expect(mapped.message).toBe('the call failed')
      expect(mapped.detail).toBe('too many in-flight requests')
    } else if (code === 'outbound-backpressure') {
      expect(mapped.constructor).toBe(DriverError)
      expect(mapped.message).toBe('the call failed')
      expect(mapped.detail).toBe('outbound queue limit exceeded')
    } else {
      expect(mapped.constructor).toBe(DriverError)
      expect(mapped.message).toBe('the call failed')
      expect(mapped.detail).toBe('')
    }
  })

  it('mapPipeError unknown and removed codes fall back to the call failed', () => {
    for (const unknown of [
      'unknown-code',
      'dead',
      'notification-overflow',
      'pipe-notification-overflow',
      '',
      null,
      5,
      {}
    ]) {
      const mapped = mapPipeError(unknown)
      expect(mapped.constructor).toBe(DriverError)
      expect(mapped.message).toBe('the call failed')
    }
  })
})

import { isBrowserRpcMethod, parseRpcParams, RpcProtocolError } from './agentThreadBrowserRpc'

const normalParams: Record<string, Record<string, unknown>> = {
  'page.title': { pageId: 'p1', timeout: 1 },
  'page.goto': { pageId: 'p1', url: 'https://x.test/', timeout: 1 },
  'page.history': { pageId: 'p1', step: 'back', timeout: 1 },
  'page.waitForLoad': { pageId: 'p1', timeout: 1 },
  'page.snapshot': { pageId: 'p1', boxes: true, timeout: 1 },
  'page.probe': { pageId: 'p1', script: '() => 1', timeout: 1 },
  'page.frameViews': { pageId: 'p1', refs: ['e1'], timeout: 1 },
  'page.evaluate': { pageId: 'p1', expression: '() => 1', arg: { a: 1 }, ref: null, timeout: 0 },
  'page.content': { pageId: 'p1', maxChars: 100, timeout: 1 },
  'page.refCount': { pageId: 'p1', ref: 'e1', timeout: 1 },
  'page.click': {
    pageId: 'p1',
    ref: 'e1',
    button: 'left',
    clickCount: 1,
    modifiers: ['Alt'],
    timeout: 1
  },
  'page.clickAt': {
    pageId: 'p1',
    x: 1,
    y: 2,
    button: 'left',
    clickCount: 1,
    modifiers: [],
    timeout: 1
  },
  'page.fill': { pageId: 'p1', ref: 'e1', text: 'hello', timeout: 1 },
  'page.typeText': { pageId: 'p1', ref: 'e1', text: 'hello', timeout: 1 },
  'page.press': { pageId: 'p1', ref: null, key: 'Enter', timeout: 1 },
  'page.select': { pageId: 'p1', ref: 'e1', labels: ['A'], timeout: 1 },
  'page.setChecked': { pageId: 'p1', ref: 'e1', checked: true, timeout: 1 },
  'page.hover': { pageId: 'p1', ref: 'e1', timeout: 1 },
  'page.hoverAt': { pageId: 'p1', x: 1, y: 2, timeout: 1 },
  'page.scrollIntoView': { pageId: 'p1', ref: 'e1', timeout: 1 },
  'page.wheel': { pageId: 'p1', dx: 1, dy: 2, timeout: 1 },
  'page.drag': { pageId: 'p1', ref: 'e1', toRef: 'e2', timeout: 1 },
  'page.dragBetween': { pageId: 'p1', start: 'e1', end: [1, 2], timeout: 1 },
  'page.setInputFiles': { pageId: 'p1', ref: 'e1', files: ['/tmp/a'], timeout: 1 },
  'page.chooseFiles': { pageId: 'p1', ref: 'e1', files: ['/tmp/a'], timeout: 1 },
  'page.waitForText': { pageId: 'p1', text: 'hello', gone: false, timeout: 1 },
  'page.screenshot': {
    pageId: 'p1',
    ref: null,
    fullPage: false,
    maxHeight: 1000,
    imageType: 'png',
    quality: null,
    timeout: 1
  },
  'page.bringToFront': { pageId: 'p1', timeout: 1 },
  'page.close': { pageId: 'p1', timeout: 1 },
  'browser.responsive': { timeout: 1 },
  'browser.processIds': {},
  'browser.newPage': { timeout: 1 },
  'browser.closeContext': {},
  'browser.configure': { proxyPort: 8080, viewport: { width: 800, height: 600 } },
  'browser.quit': {},
  'dialog.accept': { dialogId: 'd1', text: 'ok' },
  'dialog.dismiss': { dialogId: 'd1' },
  'download.saveAs': { downloadId: 'dl1', path: 'C:/tmp/a' },
  'download.cancel': { downloadId: 'dl1' },
  'image.downscale': { maxBytes: 1024 },
  'typeChecked.begin': { pageId: 'p1', ref: 'e1', timeout: 1 },
  'typeChecked.commit': { pageId: 'p1', token: 'tc-1', text: 'secret' },
  'typeChecked.abort': { pageId: 'p1', token: 'tc-1' }
}

describe('parseRpcParams (3a)', () => {
  it('has normal params for every method', () => {
    expect(Object.keys(normalParams).sort()).toEqual([...BROWSER_RPC_METHODS].sort())
  })

  it.each(BROWSER_RPC_METHODS.map((method) => ({ method })))(
    'accepts normal params for $method',
    ({ method }) => {
      const params = normalParams[method]
      const parsed = parseRpcParams(method, { ...params, aborted: true })
      expect(parsed.aborted).toBe(true)
      expect(parseRpcParams(method, params)).toMatchObject(params)
    }
  )

  const rejects = (method: (typeof BROWSER_RPC_METHODS)[number], value: unknown): void => {
    let error: unknown
    try {
      parseRpcParams(method, value)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(RpcProtocolError)
    if (error instanceof RpcProtocolError) {
      expect(error.message).toBe('invalid browser RPC params')
    }
  }

  it('rejects malformed types, numbers, lengths, extra fields and prototype keys', () => {
    const base = normalParams['page.fill']
    for (const bad of [null, undefined, 1, 'x', [], true]) rejects('page.fill', bad)
    rejects('page.fill', { ...base, ref: 1 })
    rejects('page.fill', { ...base, text: 2 })
    rejects('page.fill', { ...base, timeout: '1' })
    rejects('page.fill', { ...base, timeout: Number.NaN })
    rejects('page.fill', { ...base, timeout: Number.POSITIVE_INFINITY })
    rejects('page.fill', { ...base, timeout: -1 })
    rejects('page.fill', { ...base, timeout: Number.NEGATIVE_INFINITY })
    rejects('page.fill', { ...base, timeout: 3600.1 })
    rejects('page.fill', { ...base, extra: 1 })
    rejects('page.fill', { ...base, aborted: 'yes' })
    rejects('page.fill', { ...base, ref: 'a'.repeat(65) })
    rejects('page.fill', { ...base, text: 'a'.repeat(10001) })
    rejects('page.goto', { ...base, url: 'a'.repeat(2_097_153), timeout: 1 })
    rejects('page.click', { ...normalParams['page.click'], clickCount: 1.5 })
    rejects('page.click', { ...normalParams['page.click'], clickCount: 0 })
    rejects('page.click', { ...normalParams['page.click'], x: 1 })
    rejects('page.frameViews', { refs: Array.from({ length: 257 }, () => 'e1'), timeout: 1 })
    rejects('page.setInputFiles', {
      ref: 'e1',
      files: Array.from({ length: 21 }, () => '/tmp/a'),
      timeout: 1
    })
    rejects('page.select', {
      ref: 'e1',
      labels: Array.from({ length: 21 }, () => 'A'),
      timeout: 1
    })
    rejects('page.evaluate', {
      expression: '() => 1',
      arg: JSON.parse('{"__proto__":{"polluted":1}}'),
      timeout: 1
    })
    rejects('page.fill', JSON.parse('{"__proto__":{"x":1},"ref":"e1","text":"a","timeout":1}'))
    rejects('page.fill', JSON.parse('{"constructor":{"x":1},"ref":"e1","text":"a","timeout":1}'))
    rejects('page.fill', JSON.parse('{"prototype":{"x":1},"ref":"e1","text":"a","timeout":1}'))
    const inherited = Object.create({ ref: 'e1' })
    inherited.text = 'a'
    inherited.timeout = 1
    rejects('page.fill', inherited)
    expect(isBrowserRpcMethod('unknown.method')).toBe(false)
    expectRpcError(
      () => Reflect.apply(parseRpcParams, undefined, ['unknown.method', {}]),
      'invalid browser RPC params'
    )
  })
})

import { parseRpcEvent, parseRpcResult } from './agentThreadBrowserRpc'

const normalResults: Record<string, unknown> = {
  'page.title': { title: 't' },
  'page.goto': { url: 'https://x.test/', status: 200, blocked: null, download: false },
  'page.history': { url: 'https://x.test/', status: 200, blocked: null, download: false },
  'page.waitForLoad': {},
  'page.snapshot': { snapshot: 'text' },
  'page.probe': { results: [1, 'a'], failed: 0 },
  'page.frameViews': { e1: { url: 'https://x.test/', doc: 1 } },
  'page.evaluate': { a: [1, null] },
  'page.content': { html: '<p>x</p>', text: 'x', htmlChars: 8, textChars: 1, passwords: [] },
  'page.refCount': { count: 2 },
  'page.click': {},
  'page.clickAt': {},
  'page.fill': {},
  'page.typeText': {},
  'page.press': {},
  'page.select': { selected: ['A'] },
  'page.setChecked': {},
  'page.hover': {},
  'page.hoverAt': {},
  'page.scrollIntoView': {},
  'page.wheel': {},
  'page.drag': {},
  'page.dragBetween': {},
  'page.setInputFiles': {},
  'page.chooseFiles': {},
  'page.waitForText': {},
  'page.screenshot': { bytes: 3, mimeType: 'image/png', width: 1, height: 1 },
  'page.bringToFront': {},
  'page.close': {},
  'browser.responsive': { responsive: true },
  'browser.processIds': { pids: [10, 20] },
  'browser.newPage': { pageId: 'p1', url: 'https://x.test/' },
  'browser.closeContext': {},
  'browser.configure': { ok: true },
  'browser.quit': {},
  'dialog.accept': {},
  'dialog.dismiss': {},
  'download.saveAs': {},
  'download.cancel': {},
  'image.downscale': { bytes: 2 },
  'typeChecked.begin': { token: 't1', frameUrl: 'https://x.test/', remainingMs: 100 },
  'typeChecked.commit': { url: 'https://x.test/' },
  'typeChecked.abort': { url: 'https://x.test/' }
}

const normalEvents: Record<string, Record<string, unknown>> = {
  'page.opened': { pageId: 'p1', openerId: 'p0', url: 'https://x.test/' },
  'page.closed': { pageId: 'p1' },
  'page.url': { pageId: 'p1', url: 'https://x.test/' },
  'dialog.opened': {
    pageId: 'p1',
    dialogId: 'd1',
    kind: 'alert',
    message: 'hi',
    defaultValue: ''
  },
  'download.started': {
    pageId: 'p1',
    downloadId: 'dl1',
    suggestedFilename: 'a.txt',
    url: 'https://x.test/a'
  },
  'download.progress': { downloadId: 'dl1', receivedBytes: 1, totalBytes: 10 },
  'download.finished': { downloadId: 'dl1', state: 'completed', receivedBytes: 10 },
  'navigation.started': { pageId: 'p1', url: 'https://x.test/' },
  'window.opening': { pageId: 'p1' },
  'browser.disconnected': { reason: 'closed' }
}

const expectRpcError = (fn: () => unknown, message: string): void => {
  let error: unknown
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(RpcProtocolError)
  if (error instanceof RpcProtocolError) expect(error.message).toBe(message)
}

describe('parseRpcResult / parseRpcEvent (3b)', () => {
  it('normal tables cover every method and event', () => {
    expect(Object.keys(normalResults).sort()).toEqual([...BROWSER_RPC_METHODS].sort())
    expect(Object.keys(normalEvents)).toHaveLength(10)
  })

  it.each(BROWSER_RPC_METHODS.map((method) => ({ method })))(
    'accepts normal result for $method',
    ({ method }) => {
      const bodyLength = method === 'page.screenshot' ? 3 : method === 'image.downscale' ? 2 : 0
      expect(
        parseRpcResult(method, { ok: true, value: normalResults[method] }, bodyLength)
      ).toEqual({ ok: true, value: normalResults[method] })
    }
  )

  it.each(Object.keys(normalEvents).map((event) => ({ event })))(
    'accepts normal event $event',
    ({ event }) => {
      expect(parseRpcEvent(event, normalEvents[event])).toMatchObject({
        event,
        params: normalEvents[event]
      })
    }
  )

  it('error envelopes decode five tags and forged tags without throwing', () => {
    const cases: Array<[DriverError, string]> = [
      [new DriverError('e1', { detail: 'd1' }), 'DriverError'],
      [new DriverTimeoutError('e2', { detail: 'd2' }), 'DriverTimeoutError'],
      [new DriverDisconnectedError('e3', { detail: 'd3' }), 'DriverDisconnectedError'],
      [new PageClosedError('e4', { detail: 'd4' }), 'PageClosedError'],
      [new ContextDestroyedError('e5', { detail: 'd5' }), 'ContextDestroyedError']
    ]
    for (const [error, tag] of cases) {
      const out = parseRpcResult(
        'page.title',
        {
          ok: false,
          error: encodeDriverError(error)
        },
        0
      )
      expect(out.ok).toBe(false)
      if (!out.ok) {
        expect(out.error).toBeInstanceOf(DriverError)
        expect(Object.getPrototypeOf(out.error).constructor).toBe(
          Object.getPrototypeOf(error).constructor
        )
        expect(out.error.message).toBe(error.message)
        expect(out.error.detail).toBe(error.detail)
      }
      expect(tag).toBeTruthy()
    }
    const forged = parseRpcResult(
      'page.title',
      {
        ok: false,
        error: { tag: 'BrowserClosedError', message: 'closed', detail: 'drop' }
      },
      0
    )
    expect(forged.ok).toBe(false)
    if (!forged.ok) {
      expect(forged.error).toBeInstanceOf(DriverError)
      expect(forged.error.message).toBe('the call failed')
      expect(forged.error.detail).toBe('')
    }
  })

  it('rejects malformed result envelopes and values with fixed error text', () => {
    const msg = 'invalid browser RPC result'
    const rejects = (
      method: (typeof BROWSER_RPC_METHODS)[number],
      value: unknown,
      body = 0
    ): void => expectRpcError(() => parseRpcResult(method, value, body), msg)
    for (const bad of [null, undefined, 1, 'x', [], { ok: 1 }, { ok: true }, { ok: false }])
      rejects('page.title', bad)
    expectRpcError(
      () =>
        Reflect.apply(parseRpcResult, undefined, ['unknown.method', { ok: true, value: {} }, 0]),
      msg
    )
    rejects('page.title', { ok: true, value: { title: 't' }, extra: 1 })
    rejects('page.title', { ok: false, error: 'bad' })
    rejects('page.title', { ok: false, error: {}, extra: 1 })
    rejects('page.title', JSON.parse('{"ok":true,"value":{"title":"t"},"__proto__":{"x":1}}'))
    rejects('page.title', { ok: true, value: { title: 1 } })
    rejects('page.title', { ok: true, value: { title: 'a'.repeat(16_777_217) } })
    rejects('page.goto', { ok: true, value: { url: 'u' } })
    rejects('page.goto', { ok: true, value: { url: 'u', status: Number.NaN } })
    rejects('page.goto', { ok: true, value: { url: 'u', status: 1, extra: 1 } })
    rejects('page.goto', { ok: true, value: { url: 'a'.repeat(2_097_153), status: 1 } })
    rejects('page.content', {
      ok: true,
      value: { html: 'a', text: 'b', htmlChars: -1 }
    })
    rejects('page.probe', { ok: true, value: { results: [], failed: -1 } })
    rejects('page.evaluate', {
      ok: true,
      value: JSON.parse('{"__proto__":{"x":1}}')
    })
    rejects('browser.processIds', { ok: true, value: { pids: [1.5] } })
    rejects('browser.newPage', {
      ok: true,
      value: { pageId: 'p'.repeat(129), url: 'u' }
    })
    rejects('page.screenshot', { ok: true, value: { bytes: 2 } }, 3)
    rejects('page.screenshot', { ok: true, value: { bytes: -1 } }, 0)
    rejects('image.downscale', { ok: true, value: { bytes: null } }, 1)
    rejects('image.downscale', { ok: true, value: { bytes: 1 } }, 2)
    rejects('typeChecked.begin', {
      ok: true,
      value: { token: 't', frameUrl: 'u', remainingMs: -1 }
    })
    rejects('page.frameViews', JSON.parse('{"__proto__":{"url":"u","doc":null}}'))
    rejects('page.frameViews', { e1: { url: 'u', doc: null, extra: 1 } })
  })

  it('events: malformed, unknown, missing/extra, oversized rules', () => {
    const msg = 'invalid browser RPC event'
    const rejects = (event: string, params: unknown): void =>
      expectRpcError(() => parseRpcEvent(event, params), msg)
    for (const bad of [null, undefined, 1, 'x', []]) rejects('page.closed', bad)
    rejects('popup.opened', { pageId: 'p1' })
    rejects('unknown.event', {})
    expectRpcError(() => Reflect.apply(parseRpcEvent, undefined, ['unknown.event', {}]), msg)
    rejects('page.opened', { pageId: 'p1' })
    rejects('page.opened', { pageId: 'p1', url: 'u', extra: 1 })
    rejects('page.closed', {})
    rejects('page.closed', { pageId: 'p1', extra: 1 })
    rejects('page.url', JSON.parse('{"__proto__":{"x":1},"pageId":"p1","url":"u"}'))
    rejects('page.url', { pageId: 'p1', url: 'a'.repeat(2_097_153) })
    rejects('page.url', { pageId: 'p1', url: null })
    rejects('page.url', { pageId: 'p1', url: 'u', oversized: true })
    rejects('page.url', { pageId: 'p1', url: 'u', oversized: false })
    rejects('dialog.opened', {
      pageId: 'p1',
      dialogId: 'd1',
      kind: 'alert',
      message: 'm',
      defaultValue: 'd',
      oversized: true
    })
    rejects('dialog.opened', {
      pageId: 'p1',
      dialogId: 'd1',
      kind: 'alert',
      message: null,
      defaultValue: 'd'
    })
    rejects('dialog.opened', {
      pageId: 'p1',
      dialogId: 'd1',
      kind: 'alert',
      message: 'a'.repeat(1_000_001),
      defaultValue: ''
    })
    expect(
      parseRpcEvent('dialog.opened', {
        pageId: 'p1',
        dialogId: 'd1',
        kind: 'alert',
        message: null,
        defaultValue: 'd',
        oversized: true
      })
    ).toMatchObject({ event: 'dialog.opened', params: { message: null, oversized: true } })
    rejects('download.progress', { downloadId: 'dl1', receivedBytes: -1, totalBytes: 1 })
    rejects('download.progress', {
      downloadId: 'dl1',
      receivedBytes: 1.5,
      totalBytes: 1
    })
    rejects('download.finished', {
      downloadId: 'dl1',
      state: 'bogus',
      receivedBytes: 1
    })
    rejects('download.started', {
      pageId: 'p1',
      downloadId: 'dl1',
      suggestedFilename: null,
      url: 'u'
    })
    expect(
      parseRpcEvent('download.started', {
        pageId: 'p1',
        downloadId: 'dl1',
        suggestedFilename: null,
        url: 'u',
        oversized: true
      })
    ).toMatchObject({
      event: 'download.started',
      params: { suggestedFilename: null, oversized: true }
    })
    rejects('navigation.started', {})
    rejects('window.opening', { pageId: 'p'.repeat(129) })
    rejects('browser.disconnected', { reason: 'r'.repeat(65) })
  })
  it('B6b-1 R1: remainingMs upper bound 3600000 accepted', () => {
    expect(
      parseRpcResult(
        'typeChecked.begin',
        { ok: true, value: { token: 't', frameUrl: 'https://x.test/', remainingMs: 3_600_000 } },
        0
      )
    ).toEqual({
      ok: true,
      value: { token: 't', frameUrl: 'https://x.test/', remainingMs: 3_600_000 }
    })
  })

  it.each([
    [
      'over max remainingMs',
      () =>
        parseRpcResult(
          'typeChecked.begin',
          { ok: true, value: { token: 't', frameUrl: 'https://x.test/', remainingMs: 3_600_001 } },
          0
        )
    ],
    [
      'shared jsonArray budget',
      () =>
        parseRpcResult(
          'page.probe',
          {
            ok: true,
            value: { results: [Array(2_000_001).fill(1), Array(2_000_001).fill(1)], failed: 0 }
          },
          0
        )
    ],
    [
      'non-binary bodyLength',
      () => parseRpcResult('page.title', { ok: true, value: { title: 'x' } }, 1)
    ],
    [
      'error envelope bodyLength',
      () =>
        parseRpcResult('page.title', { ok: false, error: { tag: 'DriverError', message: 'x' } }, 1)
    ],
    [
      'passwords > 20000',
      () =>
        parseRpcResult(
          'page.content',
          { ok: true, value: { html: '', text: '', passwords: Array(20001).fill('x') } },
          0
        )
    ]
  ])('B6b-1 R1 result rejects %s', (_name, run) => {
    expectRpcError(run, 'invalid browser RPC result')
  })

  it.each([
    [
      'non-finite json',
      () =>
        parseRpcParams('page.evaluate', { expression: '1', arg: JSON.parse('1e400'), timeout: 1 })
    ],
    ['int rejects -0', () => parseRpcParams('page.content', { maxChars: -0, timeout: 1 })]
  ])('B6b-1 R1 params reject %s', (_name, run) => {
    expectRpcError(run, 'invalid browser RPC params')
  })

  it('B6b-1 R1: content passwords accepts 20000 entries', () => {
    const parsed = parseRpcResult(
      'page.content',
      { ok: true, value: { html: '', text: '', passwords: Array(20000).fill('x') } },
      0
    )
    expect(parsed.ok).toBe(true)
  })

  const pageIdMethods = BROWSER_RPC_METHODS.filter(
    (method) => method.startsWith('page.') || method.startsWith('typeChecked.')
  )
  const nonPageIdMethods = BROWSER_RPC_METHODS.filter(
    (method) => !method.startsWith('page.') && !method.startsWith('typeChecked.')
  )

  it.each(pageIdMethods)('B6b-3c-0: %s requires a valid pageId', (method) => {
    const base = normalParams[method] ?? {}
    const { pageId: _omit, ...withoutPageId } = base
    expectRpcError(() => parseRpcParams(method, withoutPageId), 'invalid browser RPC params')
    expectRpcError(
      () => parseRpcParams(method, { ...base, pageId: 123 }),
      'invalid browser RPC params'
    )
    expectRpcError(
      () => parseRpcParams(method, { ...base, pageId: 'a'.repeat(129) }),
      'invalid browser RPC params'
    )
  })

  it.each(nonPageIdMethods)('B6b-3c-0: %s rejects an extra pageId', (method) => {
    expectRpcError(
      () => parseRpcParams(method, { ...(normalParams[method] ?? {}), pageId: 'p1' }),
      'invalid browser RPC params'
    )
  })

  it.each([
    [
      'page.title accepts 16_777_216',
      () => parseRpcResult('page.title', { ok: true, value: { title: 'a'.repeat(16_777_216) } }, 0),
      true
    ],
    [
      'page.title rejects 16_777_217',
      () => parseRpcResult('page.title', { ok: true, value: { title: 'a'.repeat(16_777_217) } }, 0),
      false
    ],
    [
      'page.select accepts 16_777_216 string',
      () =>
        parseRpcResult(
          'page.select',
          { ok: true, value: { selected: ['a'.repeat(16_777_216)] } },
          0
        ),
      true
    ],
    [
      'page.select rejects 16_777_217 string',
      () =>
        parseRpcResult(
          'page.select',
          { ok: true, value: { selected: ['a'.repeat(16_777_217)] } },
          0
        ),
      false
    ],
    [
      'page.probe accepts 4096 results',
      () =>
        parseRpcResult(
          'page.probe',
          { ok: true, value: { results: Array(4096).fill(0), failed: 0 } },
          0
        ),
      true
    ],
    [
      'page.probe rejects 4097 results',
      () =>
        parseRpcResult(
          'page.probe',
          { ok: true, value: { results: Array(4097).fill(0), failed: 0 } },
          0
        ),
      false
    ],
    [
      'browser.processIds accepts 4096 pids',
      () =>
        parseRpcResult('browser.processIds', { ok: true, value: { pids: Array(4096).fill(1) } }, 0),
      true
    ],
    [
      'browser.processIds rejects 4097 pids',
      () =>
        parseRpcResult('browser.processIds', { ok: true, value: { pids: Array(4097).fill(1) } }, 0),
      false
    ]
  ] as const)('B6b-3c-R %s', (_name, run, accepted) => {
    if (accepted) expect(run().ok).toBe(true)
    else expectRpcError(run, 'invalid browser RPC result')
  })

  it('B6b-3c-R result JSON depth 1024 accepted, 1025 rejected; params depth 65 rejected', () => {
    const nested = (depth: number): unknown => {
      let value: unknown = 1
      for (let i = 0; i < depth; i += 1) value = [value]
      return value
    }
    expect(parseRpcResult('page.evaluate', { ok: true, value: nested(1024) }, 0).ok).toBe(true)
    expectRpcError(
      () => parseRpcResult('page.evaluate', { ok: true, value: nested(1025) }, 0),
      'invalid browser RPC result'
    )
    expectRpcError(
      () =>
        parseRpcParams('page.evaluate', {
          pageId: 'p1',
          expression: '1',
          arg: nested(65),
          timeout: 1
        }),
      'invalid browser RPC params'
    )
  })

  it('B6b-3c-R result JSON nodes 4_000_000 accepted, +1 rejected; params nodes 20001 rejected', () => {
    const accepted = Array(3_999_999).fill(0)
    expect(parseRpcResult('page.evaluate', { ok: true, value: accepted }, 0).ok).toBe(true)
    accepted.push(0)
    expectRpcError(
      () => parseRpcResult('page.evaluate', { ok: true, value: accepted }, 0),
      'invalid browser RPC result'
    )
    expectRpcError(
      () =>
        parseRpcParams('page.evaluate', {
          pageId: 'p1',
          expression: '1',
          arg: Array(20000).fill(0),
          timeout: 1
        }),
      'invalid browser RPC params'
    )
  })

  it('B6b-3c-R page.title method limit is M tier', () => {
    expect(BROWSER_RPC_METHOD_LIMITS['page.title']).toBe(32 * 1024 * 1024)
  })
})
