/**
 * Tests for `agentThreadBrowserPyJson.ts`, the shared Python-compatible JSON scanner used by
 * Results.filesList and Actions._load_text. (MagicPot addition; expectations verified against
 * the B3b/B3d Python 3.13.12 oracles.)
 */
import { describe, expect, it } from 'vitest'
import {
  PyFloatNumber,
  PyJsonError,
  parsePythonJson,
  rawDecodePythonJson
} from './agentThreadBrowserPyJson'

describe('PyJson', () => {
  it('parses standard JSON and Python NaN/Infinity/-Infinity constants', () => {
    expect(parsePythonJson('{"a": [1, true, null, "x"]}')).toEqual({
      a: [1, true, null, 'x']
    })
    const values = parsePythonJson('[NaN, Infinity, -Infinity, 1e400, -0.0]') as unknown[]
    expect(values).toHaveLength(5)
    expect(values[0]).toBeInstanceOf(PyFloatNumber)
    expect(Number.isNaN((values[0] as PyFloatNumber).value)).toBe(true)
    expect((values[1] as PyFloatNumber).value).toBe(Infinity)
    expect((values[2] as PyFloatNumber).value).toBe(-Infinity)
    expect((values[3] as PyFloatNumber).value).toBe(Infinity)
    expect(Object.is((values[4] as PyFloatNumber).value, -0)).toBe(true)
    expect(parsePythonJson('["NaN", "Infinity"]')).toEqual(['NaN', 'Infinity'])
  })

  it('keeps integer vs float tokens and big integers distinct', () => {
    expect(parsePythonJson('0')).toBe(0)
    expect(parsePythonJson('-0')).toBe(0)
    expect(parsePythonJson('9007199254740993')).toBe(9007199254740993n)
    expect(parsePythonJson('1.0')).toBeInstanceOf(PyFloatNumber)
    expect((parsePythonJson('1.0') as PyFloatNumber).value).toBe(1)
    expect(parsePythonJson('10.5')).toBeInstanceOf(PyFloatNumber)
  })

  it('raw_decode starts at a code-point index and ignores trailing text', () => {
    expect(rawDecodePythonJson('prose [1, 2] trailing', 6)).toEqual([1, 2])
    expect(rawDecodePythonJson('前缀😀 {"a": 1} tail', 4)).toEqual({ a: 1 })
  })

  it('reports Python JSONDecodeError positions (code points) and messages', () => {
    const expectMessage = (source: string, message: string) => {
      let caught: unknown
      try {
        parsePythonJson(source)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(PyJsonError)
      expect((caught as Error).message).toBe(message)
    }
    expectMessage(
      '[{broken',
      'Expecting property name enclosed in double quotes: line 1 column 3 (char 2)'
    )
    expectMessage('[1 NaN]', "Expecting ',' delimiter: line 1 column 4 (char 3)")
    expectMessage('[NaNx]', "Expecting ',' delimiter: line 1 column 5 (char 4)")
    expectMessage('[-NaN]', 'Expecting value: line 1 column 2 (char 1)')
    expectMessage('[1,]', 'Illegal trailing comma before end of array: line 1 column 3 (char 2)')
    expectMessage(
      '{"a":1,}',
      'Illegal trailing comma before end of object: line 1 column 7 (char 6)'
    )
    expectMessage('[01]', "Expecting ',' delimiter: line 1 column 3 (char 2)")
    expectMessage('[1.]', "Expecting ',' delimiter: line 1 column 3 (char 2)")
    expectMessage('[1e]', "Expecting ',' delimiter: line 1 column 3 (char 2)")
    expectMessage('["\\q"]', 'Invalid \\escape: line 1 column 3 (char 2)')
    expectMessage('["\\u12"]', 'Invalid \\uXXXX escape: line 1 column 4 (char 3)')
    expectMessage('["a\x01b"]', 'Invalid control character at: line 1 column 4 (char 3)')
    expectMessage('["unterminated', 'Unterminated string starting at: line 1 column 2 (char 1)')
    expectMessage('["前缀😀", 1 NaN]', "Expecting ',' delimiter: line 1 column 11 (char 10)")
    expectMessage('[1] tail', 'Extra data: line 1 column 5 (char 4)')
  })

  it('enforces the Python 4300-digit integer limit', () => {
    expect(() => parsePythonJson('9'.repeat(4301))).toThrow(
      'Exceeds the limit (4300 digits) for integer string conversion: value has 4301 digits; use sys.set_int_max_str_digits() to increase the limit'
    )
    expect(() => parsePythonJson('9'.repeat(5000))).toThrow('value has 5000 digits')
  })

  it('is linear on 100000-character malformed input', () => {
    const started = performance.now()
    expect(() => parsePythonJson('[' + '1,'.repeat(60000) + '1]')).not.toThrow()
    const bigArray = parsePythonJson('[' + '1,'.repeat(60000) + '1]') as unknown[]
    expect(bigArray).toHaveLength(60001)
    expect(() => parsePythonJson('[' + 'x'.repeat(100000))).toThrow(PyJsonError)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
