// A tolerant XML tag scanner (no parsing, no validation): enough structure for the mutations to
// find elements, matching close tags, attributes and text slots without caring about well-formedness.

export type Tag = {
  kind: 'open' | 'close' | 'self' | 'other'
  name: string
  start: number
  end: number
  /** Open tags on the stack when this tag starts. */
  depth: number
  /** Index of the matching close (for open) or open (for close) tag, when the names nest. */
  pair: number
}

export type TextSlot = { start: number; end: number; container: string }

const NAME = /^<\/?([^\s/>]+)/
const TEXT_CONTAINERS = new Set(['t', 'v', 'delText', 'instrText'])

export function scanTags(text: string): Tag[] {
  const tags: Tag[] = []
  const stack: number[] = []
  let position = text.indexOf('<')
  while (position >= 0) {
    let end = -1
    let kind: Tag['kind'] = 'open'
    if (text.startsWith('<?', position)) {
      kind = 'other'
      end = text.indexOf('?>', position + 2)
      end = end < 0 ? text.length : end + 2
    } else if (text.startsWith('<!--', position)) {
      kind = 'other'
      end = text.indexOf('-->', position + 4)
      end = end < 0 ? text.length : end + 3
    } else if (text.startsWith('<![CDATA[', position)) {
      kind = 'other'
      end = text.indexOf(']]>', position + 9)
      end = end < 0 ? text.length : end + 3
    } else if (text.startsWith('<!', position)) {
      kind = 'other'
      end = text.indexOf('>', position + 2)
      end = end < 0 ? text.length : end + 1
    } else if (text.startsWith('</', position)) {
      kind = 'close'
      end = text.indexOf('>', position + 2)
      end = end < 0 ? text.length : end + 1
    } else {
      end = text.indexOf('>', position + 1)
      end = end < 0 ? text.length : end + 1
      kind = text[end - 2] === '/' ? 'self' : 'open'
    }
    const body = text.slice(position, end)
    const name = kind === 'other' ? '' : (NAME.exec(body)?.[1] ?? '')
    const tag: Tag = { kind, name, start: position, end, depth: stack.length, pair: -1 }
    if (kind === 'open') {
      stack.push(tags.length)
    } else if (kind === 'close') {
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        if (tags[stack[index]].name === name) {
          tag.pair = stack[index]
          tags[stack[index]].pair = tags.length
          stack.length = index
          break
        }
      }
    }
    tags.push(tag)
    position = text.indexOf('<', end)
  }
  return tags
}

/** Text runs between tags, with the name of the element they sit in when that is a text container. */
export function textSlots(text: string, tags: Tag[]): TextSlot[] {
  const slots: TextSlot[] = []
  const stack: string[] = []
  let previous = 0
  const flush = (until: number): void => {
    if (until > previous && text.slice(previous, until).trim().length > 0) {
      slots.push({ start: previous, end: until, container: stack[stack.length - 1] ?? '' })
    }
  }
  for (const tag of tags) {
    flush(tag.start)
    if (tag.kind === 'open') stack.push(localName(tag.name))
    else if (tag.kind === 'close') {
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        if (stack[index] === localName(tag.name)) {
          stack.length = index
          break
        }
      }
    }
    if (tag.end > previous) previous = tag.end
  }
  flush(text.length)
  return slots
}

export function localName(name: string): string {
  const index = name.indexOf(':')
  return index < 0 ? name : name.slice(index + 1)
}

/** Text slots that sit in a text container (w:t, a:t, t, v, ...), falling back to all slots. */
export function preferredSlots(text: string, tags: Tag[]): TextSlot[] {
  const all = textSlots(text, tags)
  const inner = all.filter((slot) => TEXT_CONTAINERS.has(slot.container))
  return inner.length ? inner : all
}

export type Attribute = { start: number; end: number; name: string; value: string; quote: string }

/** Attributes of one tag body (the text between '<' and '>'), with their positions in the text. */
export function attributesOf(text: string, tag: Tag): Attribute[] {
  if (tag.kind !== 'open' && tag.kind !== 'self') return []
  const body = text.slice(tag.start + 1, tag.end - (tag.kind === 'self' ? 2 : 1))
  const pattern = /([^\s=/>]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|[^\s>]*))?/g
  const found: Attribute[] = []
  let match: RegExpExecArray | null
  pattern.lastIndex = /^[^\s/>]+/.exec(body)?.[0].length ?? 0
  while ((match = pattern.exec(body)) !== null) {
    if (!match[1]) continue
    // Quoted only when a closing quote was found: an earlier mutation can leave `a="b` behind,
    // which the third alternative takes as an unquoted value that begins with a quote.
    const quoted: string | undefined = match[3] ?? match[4]
    const quote = quoted === undefined ? '' : match[2][0]
    const value = quoted ?? match[2] ?? ''
    const start = tag.start + 1 + match.index
    found.push({
      start,
      end: tag.start + 1 + match.index + match[0].length,
      name: match[1],
      value,
      quote
    })
  }
  return found
}
