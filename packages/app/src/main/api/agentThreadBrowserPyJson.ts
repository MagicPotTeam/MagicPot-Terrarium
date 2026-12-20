/**
 * Python-compatible JSON scanner shared by the browser result and action ports (MagicPot
 * addition; no direct KT file counterpart, based on the Python `json.loads` / `JSONDecoder.
 * raw_decode` behaviour used in KT `browser/actions.py` and `browser/common.py`).
 *
 * Supports NaN, Infinity and -Infinity as value tokens, arbitrary-precision integers (BigInt
 * beyond 15 digits, with Python's 4300-digit int-string limit), Python JSONDecodeError messages
 * with line/column/char (code-point positions), string-level float tokens preserved as
 * PyFloatNumber, trailing-comma errors and Unicode escape validation. Standard library only.
 */

export class PyFloatNumber {
  readonly value: number
  constructor(value: number) {
    this.value = value
  }
}

export class PyJsonError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PyJsonError'
  }
}

const jsonWhitespace = (ch: string): boolean =>
  ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'

const decodePythonJson = (source: string, start: number, requireEnd: boolean): unknown => {
  const cps = Array.from(source)
  let pos = start
  const positionMessage = (message: string, at: number): string => {
    let line = 1
    let lastNewline = -1
    for (let i = 0; i < at && i < cps.length; i += 1) {
      if (cps[i] === '\n') {
        line += 1
        lastNewline = i
      }
    }
    const column = at - lastNewline
    return `${message}: line ${line} column ${column} (char ${at})`
  }
  const fail = (message: string, at = pos): never => {
    throw new PyJsonError(positionMessage(message, at))
  }
  const skipWs = (): void => {
    while (pos < cps.length && jsonWhitespace(cps[pos])) pos += 1
  }
  const parseString = (): string => {
    const startPos = pos
    pos += 1
    let out = ''
    while (pos < cps.length) {
      const ch = cps[pos]
      if (ch === '"') {
        pos += 1
        return out
      }
      if (ch === '\\') {
        const escPos = pos
        pos += 1
        if (pos >= cps.length) fail('Unterminated string starting at', startPos)
        const esc = cps[pos]
        if (esc === '"' || esc === '\\' || esc === '/') {
          out += esc
          pos += 1
        } else if (esc === 'b') {
          out += '\b'
          pos += 1
        } else if (esc === 'f') {
          out += '\f'
          pos += 1
        } else if (esc === 'n') {
          out += '\n'
          pos += 1
        } else if (esc === 'r') {
          out += '\r'
          pos += 1
        } else if (esc === 't') {
          out += '\t'
          pos += 1
        } else if (esc === 'u') {
          const hex = cps.slice(pos + 1, pos + 5).join('')
          if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex))
            fail('Invalid \\uXXXX escape', escPos + 1)
          out += String.fromCharCode(parseInt(hex, 16))
          pos += 5
        } else {
          fail('Invalid \\escape', escPos)
        }
        continue
      }
      const cp = ch.codePointAt(0)!
      if (cp < 0x20) fail('Invalid control character at', pos)
      out += ch
      pos += 1
    }
    return fail('Unterminated string starting at', startPos)
  }
  const parseNumber = (): number | bigint | PyFloatNumber => {
    const startPos = pos
    if (cps[pos] === '-') pos += 1
    if (pos >= cps.length || cps[pos] < '0' || cps[pos] > '9') fail('Expecting value', startPos)
    if (cps[pos] === '0') {
      pos += 1
    } else {
      while (pos < cps.length && cps[pos] >= '0' && cps[pos] <= '9') pos += 1
    }
    let isFloat = false
    if (cps[pos] === '.' && cps[pos + 1] >= '0' && cps[pos + 1] <= '9') {
      isFloat = true
      pos += 1
      while (pos < cps.length && cps[pos] >= '0' && cps[pos] <= '9') pos += 1
    }
    if (cps[pos] === 'e' || cps[pos] === 'E') {
      let look = pos + 1
      if (cps[look] === '+' || cps[look] === '-') look += 1
      if (cps[look] >= '0' && cps[look] <= '9') {
        isFloat = true
        pos = look
        while (pos < cps.length && cps[pos] >= '0' && cps[pos] <= '9') pos += 1
      }
    }
    const token = cps.slice(startPos, pos).join('')
    if (isFloat) return new PyFloatNumber(Number(token))
    const digits = token.startsWith('-') ? token.slice(1) : token
    if (digits.length > 4300) {
      throw new PyJsonError(
        `Exceeds the limit (4300 digits) for integer string conversion: value has ${digits.length} digits; use sys.set_int_max_str_digits() to increase the limit`
      )
    }
    if (digits.length <= 15) {
      const small = Number(token)
      return small === 0 ? 0 : small
    }
    const big = BigInt(token)
    if (big === 0n) return 0
    return big
  }
  const parseConstant = (word: string, value: unknown): unknown => {
    const slice = cps.slice(pos, pos + word.length).join('')
    if (slice !== word) fail('Expecting value', pos)
    pos += word.length
    return value
  }
  const parseValue = (): unknown => {
    skipWs()
    if (pos >= cps.length) fail('Expecting value')
    const ch = cps[pos]
    if (ch === '[') {
      pos += 1
      const out: unknown[] = []
      skipWs()
      if (cps[pos] === ']') {
        pos += 1
        return out
      }
      for (;;) {
        out.push(parseValue())
        skipWs()
        if (pos < cps.length && cps[pos] === ',') {
          const commaPos = pos
          pos += 1
          skipWs()
          if (cps[pos] === ']') fail('Illegal trailing comma before end of array', commaPos)
          continue
        }
        if (pos < cps.length && cps[pos] === ']') {
          pos += 1
          return out
        }
        fail("Expecting ',' delimiter")
      }
    }
    if (ch === '{') {
      pos += 1
      const out: Record<string, unknown> = {}
      skipWs()
      if (cps[pos] === '}') {
        pos += 1
        return out
      }
      for (;;) {
        skipWs()
        if (cps[pos] !== '"') fail('Expecting property name enclosed in double quotes')
        const key = parseString()
        skipWs()
        if (cps[pos] !== ':') fail("Expecting ':' delimiter")
        pos += 1
        const val = parseValue()
        Object.defineProperty(out, key, {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true
        })
        skipWs()
        if (pos < cps.length && cps[pos] === ',') {
          const commaPos = pos
          pos += 1
          skipWs()
          if (cps[pos] === '}') fail('Illegal trailing comma before end of object', commaPos)
          continue
        }
        if (pos < cps.length && cps[pos] === '}') {
          pos += 1
          return out
        }
        fail("Expecting ',' delimiter")
      }
    }
    if (ch === '"') return parseString()
    if (ch === 't') return parseConstant('true', true)
    if (ch === 'f') return parseConstant('false', false)
    if (ch === 'n') return parseConstant('null', null)
    if (ch === 'N') return parseConstant('NaN', new PyFloatNumber(Number.NaN))
    if (ch === 'I') return parseConstant('Infinity', new PyFloatNumber(Infinity))
    if (ch === '-' && cps.slice(pos, pos + 9).join('') === '-Infinity') {
      pos += 9
      return new PyFloatNumber(-Infinity)
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber()
    return fail('Expecting value')
  }
  const value = parseValue()
  if (requireEnd) {
    skipWs()
    if (pos < cps.length) fail('Extra data')
  }
  return value
}

/** Python `json.loads(source)`; throws PyJsonError with Python-style message. */
export function parsePythonJson(source: string): unknown {
  return decodePythonJson(source, 0, true)
}

/** Python `json.JSONDecoder().raw_decode(source, start)`; ignores trailing text. */
export function rawDecodePythonJson(source: string, start: number): unknown {
  return decodePythonJson(source, start, false)
}
