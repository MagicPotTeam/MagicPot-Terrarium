/** Pure secret redaction shared by SecretStore and the CPU worker (single implementation). */
export const MIN_REDACT_LENGTH = 4
export const REDACTED = '[redacted]'
export type RedactEntry = Readonly<{ value: string; label: string }>

const cpArray = (text: string): string[] => Array.from(text)
const cpLen = (text: string): number => cpArray(text).length
const PY_QUOTE_SAFE = /^[A-Za-z0-9_.~-]$/

const assertUtf8Encodable = (value: string): void => {
  for (const ch of value) {
    const cp = ch.codePointAt(0)!
    if (cp >= 0xd800 && cp <= 0xdfff) throw new Error('secret redaction failed')
  }
}

const pyQuote = (value: string, plus: boolean): string => {
  assertUtf8Encodable(value)
  const bytes = Buffer.from(value, 'utf8')
  let out = ''
  for (const byte of bytes) {
    if (byte < 0x80) {
      const ch = String.fromCharCode(byte)
      if (PY_QUOTE_SAFE.test(ch)) {
        out += ch
        continue
      }
      if (plus && byte === 0x20) {
        out += '+'
        continue
      }
    }
    out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

const pyJsonEscape = (value: string, ensureAscii: boolean): string => {
  let out = ''
  for (const ch of cpArray(value)) {
    const cp = ch.codePointAt(0)!
    if (ch === '"') out += '\\"'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '\b') out += '\\b'
    else if (ch === '\f') out += '\\f'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (cp < 0x20) out += `\\u${cp.toString(16).padStart(4, '0')}`
    else if (ensureAscii && cp > 0x7e) {
      if (cp <= 0xffff) out += `\\u${cp.toString(16).padStart(4, '0')}`
      else {
        const offset = cp - 0x10000
        const high = 0xd800 + (offset >> 10)
        const low = 0xdc00 + (offset & 0x3ff)
        out += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`
      }
    } else out += ch
  }
  return out
}

/** The raw value plus its distinct encoded spellings (URL path/form, JSON/YAML). */
export function valueForms(value: string): readonly string[] {
  const spellings = [
    value,
    pyQuote(value, false),
    pyQuote(value, true),
    pyJsonEscape(value, false),
    pyJsonEscape(value, true),
    value.split("'").join("''")
  ]
  const forms: string[] = []
  for (const form of spellings) if (!forms.includes(form)) forms.push(form)
  return Object.freeze(forms)
}
export function redactWithEntries(text: string, entries: readonly RedactEntry[]): string {
  const labels = new Map<string, string>()
  for (const { value, label } of entries) {
    if (!value || cpLen(value) < MIN_REDACT_LENGTH) continue
    for (const form of valueForms(value)) if (!labels.has(form)) labels.set(form, label)
  }
  if (labels.size === 0 || !text) return text
  const ordered = [...labels.keys()].sort((a, b) => cpLen(b) - cpLen(a))
  const formChars = new Map<string, string[]>()
  const byFirst = new Map<string, string[]>()
  for (const form of ordered) {
    const chars = cpArray(form)
    formChars.set(form, chars)
    const list = byFirst.get(chars[0]) ?? []
    list.push(form)
    byFirst.set(chars[0], list)
  }
  const chars = cpArray(text)
  let out = ''
  let index = 0
  while (index < chars.length) {
    const candidates = byFirst.get(chars[index]) ?? []
    let matched: string | undefined
    for (const form of candidates) {
      const target = formChars.get(form)!
      let equal = true
      for (let offset = 0; offset < target.length; offset += 1) {
        if (chars[index + offset] !== target[offset]) {
          equal = false
          break
        }
      }
      if (equal) {
        matched = form
        break
      }
    }
    if (matched !== undefined) {
      out += labels.get(matched)!
      index += formChars.get(matched)!.length
    } else {
      out += chars[index]
      index += 1
    }
  }
  return out
}
