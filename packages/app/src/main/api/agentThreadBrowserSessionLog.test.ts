/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/browser/session/lifecycle.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the expected log texts.
 * Modified for MagicPot.
 */
import { describe, expect, it, vi } from 'vitest'
import { createBrowserSessionLogger } from './agentThreadBrowserSessionLog'

const makeBase = () => {
  const debug: string[] = []
  const warn: string[] = []
  return {
    debug,
    warn,
    base: {
      debug: (msg: string) => {
        debug.push(msg)
      },
      warn: (msg: string) => {
        warn.push(msg)
      }
    }
  }
}

describe('browser session logger adapter', () => {
  it('prefixes scope and routes debug and warning to the matching base method', () => {
    const { debug, warn, base } = makeBase()
    const logger = createBrowserSessionLogger(base, 's1')
    logger.debug('Background browser call failed')
    logger.warning('Killing the browser failed')
    expect(debug).toEqual(['[browser:s1] Background browser call failed'])
    expect(warn).toEqual(['[browser:s1] Killing the browser failed'])
  })

  it('keeps only the Error name and drops URL-bearing messages', () => {
    const { debug, base } = makeBase()
    const logger = createBrowserSessionLogger(base, 'scope')
    const error = new TypeError('failed at https://example.test/secret?q=1')
    logger.debug('Operation failed', error)
    expect(debug).toEqual(['[browser:scope] Operation failed TypeError'])
    expect(debug[0]).not.toContain('https://')
    expect(debug[0]).not.toContain('secret')
  })

  it('redacts unsafe strings and non-primitive values while keeping codes, numbers and booleans', () => {
    const { warn, base } = makeBase()
    const logger = createBrowserSessionLogger(base, 's2')
    logger.warning(
      'Stages',
      'EBUSY',
      'TypeError',
      'stage.one-2',
      'C:\\Users\\alice\\browser',
      'Users\\alice',
      'https://example.test/a b',
      '中文',
      'has space',
      '',
      7,
      false,
      null,
      undefined,
      { url: 'https://example.test' },
      ['EBUSY']
    )
    expect(warn).toEqual([
      '[browser:s2] Stages EBUSY TypeError stage.one-2 [redacted] [redacted] [redacted] [redacted] [redacted] [redacted] 7 false [redacted] [redacted] [redacted] [redacted]'
    ])
  })

  it('swallows exceptions thrown by the base logger', () => {
    let debugCalls = 0
    let warnCalls = 0
    const logger = createBrowserSessionLogger(
      {
        debug: () => {
          debugCalls += 1
          throw new Error('debug broke')
        },
        warn: () => {
          warnCalls += 1
          throw new Error('warn broke')
        }
      },
      's3'
    )
    expect(() => logger.debug('hello')).not.toThrow()
    expect(() => logger.warning('hello', new Error('boom'))).not.toThrow()
    expect(debugCalls).toBe(1)
    expect(warnCalls).toBe(1)
  })

  it('handles errors from another realm-like object with a custom name only when it is an Error', () => {
    const { debug, base } = makeBase()
    const logger = createBrowserSessionLogger(base, 's4')
    logger.debug('m', new RangeError('bad'))
    logger.debug('m', { name: 'TypeError', message: 'https://example.test' })
    expect(debug).toEqual(['[browser:s4] m RangeError', '[browser:s4] m [redacted]'])
  })

  it('redacts an Error whose name was overwritten with unsafe text', () => {
    const { debug, base } = makeBase()
    const logger = createBrowserSessionLogger(base, 's6')
    const error = new Error('x')
    error.name = 'https://example.test/secret'
    logger.debug('m', error)
    expect(debug).toEqual(['[browser:s6] m [redacted]'])
  })

  it('does not call the base logger through a spy wrapper after a throw', () => {
    const warn = vi.fn(() => {
      throw new Error('nope')
    })
    const logger = createBrowserSessionLogger({ debug: () => undefined, warn }, 's5')
    expect(() => logger.warning('x', 1)).not.toThrow()
    expect(warn).toHaveBeenCalledWith('[browser:s5] x 1')
  })
})
