import sharp from 'sharp'
import zlib from 'node:zlib'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { KEY_INPUT } from './llmKeySwap'
import { cleanPictureKeys } from './pictureKeyCleaner'

// Never real keys.
const KEY = 'sk-fake-0123456789abcdef'
const TYPED = 'sk-fake-typed-by-hand-zyxw'
const SHORT = 'ab12cd'

/** The reader that the app opens a picture's workflow with. */
const FILE_UTILS = '../../renderer/src/utils/fileUtils'
let readWorkflow: (file: File) => Promise<string | null>
let png: Buffer
let webp: Buffer

beforeAll(async () => {
  vi.stubGlobal(
    'FileReader',
    class {
      onload: ((event: unknown) => void) | null = null
      onerror: (() => void) | null = null
      readAsArrayBuffer(file: File): void {
        void file.arrayBuffer().then((result) => this.onload?.({ target: { result } }))
      }
    }
  )
  readWorkflow = (
    (await import(/* @vite-ignore */ FILE_UTILS)) as { extractWorkflowFromPNG: typeof readWorkflow }
  ).extractWorkflowFromPNG
  const image = sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 120, b: 200 } }
  })
  png = await image.clone().png().toBuffer()
  webp = await image.clone().webp({ lossless: true }).toBuffer()
})

// ------------------------------------------------------------------ making pictures

type Chunk = { type: string; data: Buffer }

const chunksOf = (file: Uint8Array): Chunk[] => {
  const bytes = Buffer.from(file)
  const chunks: Chunk[] = []
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at)
    const data = bytes.subarray(at + 8, at + 8 + length)
    const type = bytes.toString('latin1', at + 4, at + 8)
    expect(bytes.readUInt32BE(at + 8 + length)).toBe(
      zlib.crc32(bytes.subarray(at + 4, at + 8 + length))
    )
    chunks.push({ type, data })
    at += 12 + length
  }
  return chunks
}

const chunk = ({ type, data }: Chunk): Buffer => {
  const content = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(content.length + 8)
  out.writeUInt32BE(data.length, 0)
  content.copy(out, 4)
  out.writeUInt32BE(zlib.crc32(content), out.length - 4)
  return out
}

const join = (...parts: Array<string | number[] | Buffer>): Buffer =>
  Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p) : Buffer.from(p))))

const tEXt = (keyword: string, text: string): Chunk => ({
  type: 'tEXt',
  data: join(keyword, [0], text)
})
const zTXt = (keyword: string, text: string): Chunk => ({
  type: 'zTXt',
  data: join(keyword, [0, 0], zlib.deflateSync(Buffer.from(text)))
})
const iTXt = (keyword: string, text: string, packed: boolean): Chunk => ({
  type: 'iTXt',
  data: join(
    keyword,
    [0, packed ? 1 : 0, 0, 0, 0],
    packed ? zlib.deflateSync(Buffer.from(text)) : Buffer.from(text)
  )
})
const comf = (keyword: string, text: string): Chunk => ({
  type: 'comf',
  data: join(keyword, [0], text)
})

/** The encoded picture with these chunks before its pixels, and these after them. */
const pngWith = (before: Chunk[], after: Chunk[] = []): Buffer => {
  const own = chunksOf(png)
  const all = [own[0]!, ...before, ...own.slice(1, -1), ...after, own.at(-1)!]
  return Buffer.concat([png.subarray(0, 8), ...all.map(chunk)])
}

/** The text of a chunk, unpacked. */
const textIn = ({ type, data }: Chunk): string => {
  const nul = data.indexOf(0)
  if (type === 'zTXt') return zlib.inflateSync(data.subarray(nul + 2)).toString()
  if (type !== 'iTXt') return data.subarray(nul + 1).toString()
  const start = data.indexOf(0, data.indexOf(0, nul + 3) + 1) + 1
  return (data[nul + 1] ? zlib.inflateSync(data.subarray(start)) : data.subarray(start)).toString()
}

const node = (inputs: Record<string, unknown>, class_type = 'LLM_api_loader') => ({
  class_type,
  inputs
})
const prompt = (inputs: Record<string, unknown>, others: Record<string, unknown> = {}) =>
  JSON.stringify({ '3': node(inputs), ...others })
const workflow = (nodes: Array<{ id: number; widgets_values: unknown[] }>) =>
  JSON.stringify({ last_node_id: 9, nodes, links: [] })

/** Nothing but the keys may differ: every other value of every prompt and workflow is as it was. */
const sameBesidesKeys = (before: unknown, after: unknown, secrets: string[], name = ''): void => {
  if (before !== null && typeof before === 'object') {
    expect(Object.keys(after as object)).toEqual(Object.keys(before))
    for (const [key, value] of Object.entries(before))
      sameBesidesKeys(value, (after as Record<string, unknown>)[key], secrets, key)
    return
  }
  if (typeof before !== 'string' || before === after) return void expect(after).toBe(before)
  if (after === '') {
    const held = before.replace(/^Bearer /, '')
    return void expect(KEY_INPUT.test(name) || secrets.includes(held)).toBe(true)
  }
  if (/^\s*[{[]/.test(before))
    return sameBesidesKeys(JSON.parse(before), JSON.parse(after as string), secrets)
  const blanked = secrets.reduce((text, key) => text.replaceAll(key, ' '), before)
  expect((after as string).replace(/ +/g, ' ')).toBe(blanked.replace(/ +/g, ' '))
}

const parsedChunks = (file: Uint8Array): unknown[] =>
  chunksOf(file)
    .filter((c) => /^(tEXt|zTXt|iTXt|comf)$/.test(c.type))
    .map((c) => {
      try {
        return JSON.parse(textIn(c)) as unknown
      } catch {
        return undefined
      }
    })

/** Cleans, and holds every prompt and workflow of a PNG against what it was. */
const clean = (bytes: Uint8Array, keys: string[] = [KEY]) => {
  const out = cleanPictureKeys(bytes, { keys })
  if (out.changed && Buffer.from(bytes.subarray(1, 4)).toString() === 'PNG') {
    const after = parsedChunks(out.bytes)
    parsedChunks(bytes).forEach((before, i) => {
      if (before === undefined) return
      expect(after[i]).not.toBeUndefined()
      sameBesidesKeys(before, after[i], [...keys, TYPED, SHORT])
    })
  }
  return out
}
const verdict = ({ changed, stillThere }: { changed: boolean; stillThere: boolean }) => ({
  changed,
  stillThere
})

// ------------------------------------------------------------------ tests

describe('a PNG as ComfyUI writes it', () => {
  const made = (): Buffer =>
    pngWith([
      tEXt('prompt', prompt({ api_key: KEY, model_name: 'gpt-x', max_tokens: 512 })),
      tEXt('workflow', workflow([{ id: 3, widgets_values: ['gpt-x', KEY, 512] }])),
      tEXt('note', 'seed 42')
    ])

  it('loses the key and opens as before', async () => {
    const { bytes, changed, stillThere } = clean(made())

    expect({ changed, stillThere }).toEqual({ changed: true, stillThere: false })
    expect(Buffer.from(bytes).includes(KEY)).toBe(false)
    const read = await readWorkflow(new File([bytes as BlobPart], 'a.png'))
    expect(JSON.parse(read!)['3'].inputs).toEqual({
      api_key: '',
      model_name: 'gpt-x',
      max_tokens: 512
    })
    const texts = chunksOf(bytes).filter((c) => c.type === 'tEXt')
    expect(JSON.parse(textIn(texts[1]!)).nodes[0].widgets_values).toEqual(['gpt-x', '', 512])
  })

  it('changes no pixel and no other chunk', async () => {
    const before = made()
    const { bytes } = clean(before)

    const was = chunksOf(before)
    const is = chunksOf(bytes)
    expect(is.map((c) => c.type)).toEqual(was.map((c) => c.type))
    was.forEach((c, i) => {
      const touched = c.type === 'tEXt' && !c.data.toString().startsWith('note')
      expect(is[i]!.data.equals(c.data)).toBe(!touched)
    })
    expect(await sharp(bytes).raw().toBuffer()).toEqual(await sharp(before).raw().toBuffer())
  })

  it('opens from the workflow alone', async () => {
    const before = pngWith([
      tEXt('workflow', JSON.stringify({ nodes: [], extra: { api_key: KEY } }))
    ])
    const read = await readWorkflow(new File([clean(before).bytes as BlobPart], 'a.png'))
    expect(JSON.parse(read!)).toEqual({ nodes: [], extra: { api_key: '' } })
  })

  it('is cleaned in every kind of text chunk, packed or not', () => {
    const json = prompt({ api_key: KEY })
    const before = pngWith(
      [zTXt('prompt', json), iTXt('workflow', json, false), iTXt('extra', json, true)],
      [comf('prompt', json)]
    )
    const out = clean(before)

    expect(verdict(out)).toEqual({ changed: true, stillThere: false })
    const texts = chunksOf(out.bytes).filter((c) => /^(zTXt|iTXt|comf)$/.test(c.type))
    expect(texts.map((c) => c.type)).toEqual(['zTXt', 'iTXt', 'iTXt', 'comf'])
    for (const c of texts) expect(JSON.parse(textIn(c))['3'].inputs.api_key).toBe('')
  })
})

describe('the ways a key can be written', () => {
  const cleanedPrompt = (json: string, keys?: string[]) => {
    const out = clean(pngWith([tEXt('prompt', json)]), keys)
    expect(out.stillThere).toBe(false)
    const text = textIn(chunksOf(out.bytes).find((c) => c.type === 'tEXt')!)
    return { text, value: JSON.parse(text) }
  }
  const escaped = (value: string): string =>
    [...value].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')

  it('in the middle of a sentence', () => {
    const { value } = cleanedPrompt(prompt({ text: `call it with ${KEY} please` }))
    expect(value['3'].inputs.text).toBe(`call it with ${' '.repeat(KEY.length)} please`)
  })

  it('in JSON inside JSON, two deep', () => {
    const inner = JSON.stringify({ deeper: JSON.stringify({ api_key: KEY, q: 'say "hi"' }) })
    const { text, value } = cleanedPrompt(prompt({ config: inner }))
    expect(text).not.toContain(KEY)
    const nested = JSON.parse(JSON.parse(value['3'].inputs.config).deeper)
    expect(nested).toEqual({ api_key: '', q: 'say "hi"' })
  })

  it('as \\u escapes, in a box and in a sentence', () => {
    const json = `{"3":{"class_type":"X","inputs":{"api_key":"${escaped(KEY)}","text":"a ${escaped(KEY)} b"}}}`
    const { value } = cleanedPrompt(json)
    expect(value['3'].inputs.api_key).toBe('')
    expect(value['3'].inputs.text).toBe(`a ${' '.repeat(KEY.length * 6)} b`)

    // The box written one way and the sentence the other: only reading the escapes finds it.
    const mixed = `{"3":{"class_type":"X","inputs":{"api_key":"${KEY}","text":"a ${escaped(KEY)} b"}}}`
    expect(cleanedPrompt(mixed).value['3'].inputs.text).toBe(`a ${' '.repeat(KEY.length * 6)} b`)
  })

  it('with characters that JSON escapes', () => {
    const odd = 'sk-fake/quote"back\\slash-000'
    const json = prompt({ text: `x ${odd} y` }).replaceAll('/', '\\/')
    const { value } = cleanedPrompt(json, [odd])
    expect(value['3'].inputs.text.trim().split(/ +/)).toEqual(['x', 'y'])
  })

  it('with Bearer before it', () => {
    const { value } = cleanedPrompt(
      prompt({ auth_token: `Bearer ${KEY}`, header: `Bearer ${KEY}` })
    )
    expect(value['3'].inputs).toEqual({
      auth_token: '',
      header: `Bearer ${' '.repeat(KEY.length)}`
    })
  })

  it('typed into a key box and not among the keys: everywhere, as it is long', () => {
    const { value } = cleanedPrompt(
      prompt({ api_key: TYPED }, { '4': node({ text: `used ${TYPED}.` }, 'Note') }),
      []
    )
    expect(value['3'].inputs.api_key).toBe('')
    expect(value['4'].inputs.text).toBe(`used ${' '.repeat(TYPED.length)}.`)
  })
})

describe('a short key', () => {
  const before = (): Buffer =>
    pngWith([
      tEXt(
        'prompt',
        prompt({ api_key: SHORT }, { '4': node({ text: `the part ${SHORT} stays` }, 'Note') })
      ),
      tEXt(
        'workflow',
        workflow([
          { id: 3, widgets_values: ['model', SHORT, `${SHORT}x`] },
          { id: 4, widgets_values: [SHORT, `the part ${SHORT} stays`] }
        ])
      )
    ])
  const texts = (bytes: Uint8Array) =>
    chunksOf(bytes)
      .filter((c) => c.type === 'tEXt')
      .map((c) => JSON.parse(textIn(c)))

  it('goes from the key box and the same node of the workflow only, and is reported elsewhere', () => {
    const out = clean(before(), [SHORT])

    // Node 4 holds it as a whole value: left there, and said.
    expect(verdict(out)).toEqual({ changed: true, stillThere: true })
    const [first, second] = texts(out.bytes)
    expect(first['3'].inputs.api_key).toBe('')
    expect(first['4'].inputs.text).toBe(`the part ${SHORT} stays`)
    expect(second.nodes[0].widgets_values).toEqual(['model', '', `${SHORT}x`])
    expect(second.nodes[1].widgets_values).toEqual([SHORT, `the part ${SHORT} stays`])
  })

  it('is found in the node inside a subgraph', () => {
    const inside = {
      nodes: [{ id: 12, type: 'sub-1', widgets_values: [SHORT] }],
      definitions: { subgraphs: [{ id: 'sub-1', nodes: [{ id: 5, widgets_values: [SHORT] }] }] }
    }
    const out = clean(
      pngWith([
        tEXt('prompt', JSON.stringify({ '12:5': node({ api_key: SHORT }) })),
        tEXt('workflow', JSON.stringify(inside))
      ]),
      []
    )
    const [, read] = texts(out.bytes)
    expect(read.definitions.subgraphs[0].nodes[0].widgets_values).toEqual([''])
    expect(read.nodes[0].widgets_values).toEqual([SHORT])
  })

  const workflowOnly = (values: unknown[]): Buffer =>
    pngWith([tEXt('workflow', workflow([{ id: 3, widgets_values: values }]))])

  it('with a digit is reported in a field that is not named like a key box, with a prompt', () => {
    const file = pngWith([tEXt('prompt', prompt({ weird: SHORT }))])
    expect(clean(file, [SHORT])).toEqual({ bytes: file, changed: false, stillThere: true })
  })

  it.each(['deepseek', 'lm-studio', 'my_local_key', 'abcdefghijklmno'])(
    'of letters alone, as %s, is not reported although it is the value of a provider',
    (word) => {
      const file = pngWith([tEXt('prompt', prompt({ provider: word, weird: word }))])
      expect(clean(file, [word])).toEqual({ bytes: file, changed: false, stillThere: false })
      const video = Buffer.from(`....ftypmp42 {"provider":"${word}"}`)
      expect(cleanPictureKeys(video, { keys: [word] }).stillThere).toBe(false)
    }
  )

  it('is not reported once the key box and its widget are emptied', () => {
    const file = pngWith([
      tEXt('prompt', prompt({ api_key: SHORT, seed: 1234567, text: `the part ${SHORT} stays` })),
      tEXt('workflow', workflow([{ id: 3, widgets_values: [SHORT, 1234567, `x ${SHORT} y`] }]))
    ])
    expect(verdict(clean(file, [SHORT, '1234567']))).toEqual({ changed: true, stillThere: false })
  })

  it('is left but reported in a picture that has a workflow only', () => {
    const only = workflowOnly([SHORT])
    expect(clean(only, [SHORT])).toEqual({ bytes: only, changed: false, stillThere: true })
  })

  it.each(['1234567', '12345678', 'abc1234'])(
    'the key %s is reported when it is a whole string, not when it is a number or part of one',
    (key) => {
      const number = Number(key)
      const other = workflowOnly([Number.isNaN(number) ? `${key}x` : number, `seed ${key}`])
      expect(clean(other, [key]).stillThere).toBe(false)
      expect(clean(workflowOnly([key]), [key]).stillThere).toBe(true)
      expect(clean(workflowOnly([`Bearer ${key}`]), [key]).stillThere).toBe(true)
    }
  )

  it('a placeholder is no key', () => {
    expect(clean(workflowOnly(['ollama', 'none']), ['ollama', 'none', '']).stillThere).toBe(false)
  })

  it('is seen inside JSON inside a string', () => {
    const nested = JSON.stringify({ w: JSON.stringify({ value: SHORT }) })
    expect(clean(pngWith([tEXt('extra', nested)]), [SHORT]).stillThere).toBe(true)
  })

  it('is reported in a workflow node that the prompt does not have', () => {
    const file = pngWith([
      tEXt('prompt', prompt({ api_key: SHORT })),
      tEXt(
        'workflow',
        workflow([
          { id: 3, widgets_values: [SHORT] },
          { id: 7, widgets_values: [SHORT] }
        ])
      )
    ])
    const out = clean(file, [SHORT])
    expect(verdict(out)).toEqual({ changed: true, stillThere: true })
    const read = JSON.parse(textIn(chunksOf(out.bytes).filter((c) => c.type === 'tEXt')[1]!))
    expect(read.nodes.map((n: { widgets_values: unknown }) => n.widgets_values)).toEqual([
      [''],
      [SHORT]
    ])
  })

  it('is reported in a block too large to be read', () => {
    const json = `${' '.repeat(17 * 1024 * 1024)}{"value":"${SHORT}"}`
    const file = pngWith([tEXt('workflow', json)])
    expect(cleanPictureKeys(file, { keys: [SHORT] }).stillThere).toBe(true)
  })
})

describe('a key that is also a number or a word', () => {
  const picture = (key: string, extra: Record<string, unknown>): Buffer =>
    pngWith([
      tEXt('prompt', prompt({ api_key: key }, { '4': node(extra, 'KSampler') })),
      tEXt(
        'workflow',
        workflow([
          { id: 3, widgets_values: [key] },
          { id: 4, widgets_values: Object.values(extra) }
        ])
      )
    ])
  const read = (bytes: Uint8Array) =>
    chunksOf(bytes)
      .filter((c) => c.type === 'tEXt')
      .map((c) => JSON.parse(textIn(c)))

  it('a key of digits leaves the seeds as they are', () => {
    const extra = { seed: 12345678, big: 1234567890, note: 'seed 12345678' }
    const out = clean(picture('12345678', extra), ['12345678'])

    expect(verdict(out)).toEqual({ changed: true, stillThere: false })
    const [first, second] = read(out.bytes)
    expect(first['3'].inputs.api_key).toBe('')
    expect(first['4'].inputs).toEqual(extra)
    expect(second.nodes[0].widgets_values).toEqual([''])
    expect(second.nodes[1].widgets_values).toEqual([12345678, 1234567890, 'seed 12345678'])
  })

  it('a key that is a word leaves the words as they are', () => {
    const extra = { model: 'deepseek-chat', provider: 'deepseek' }
    const out = clean(picture('deepseek', extra), ['deepseek'])

    expect(verdict(out)).toEqual({ changed: true, stillThere: false })
    const [first, second] = read(out.bytes)
    expect(first['3'].inputs.api_key).toBe('')
    expect(first['4'].inputs).toEqual(extra)
    expect(second.nodes[1].widgets_values).toEqual(['deepseek-chat', 'deepseek'])
  })

  it('sixteen characters are a key even without a digit, eight need letters and digits', () => {
    const found = ['abcdefghijklmnop', 'abcd1234', 'abcdefghijklmno', 'abc1234'].map((key) => {
      const out = clean(pngWith([tEXt('prompt', prompt({ text: `use ${key} now` }))]), [key])
      return [out.changed, out.stillThere]
    })
    expect(found).toEqual([
      [true, false],
      [true, false],
      [false, false],
      [false, false]
    ])
  })

  it('digits that are long enough to be a key are still not taken out of a number', () => {
    const digits = '1234567890123456'
    const nested = JSON.stringify(`{"seed":${digits}}`)
    const json = `{"3":{"class_type":"X","inputs":{"seed":${digits},"text":"k ${digits}","n":${nested}}}}`
    const out = cleanPictureKeys(pngWith([tEXt('prompt', json)]), { keys: [digits] })

    const text = textIn(chunksOf(out.bytes).find((c) => c.type === 'tEXt')!)
    expect(text).toBe(json.replace(`k ${digits}`, `k ${' '.repeat(16)}`))
  })
})

describe('large files', () => {
  const box = `{"api_key":"${TYPED}"}`

  it('a key box far into a large file of a format that is not known', () => {
    const file = Buffer.alloc(40 * 1024 * 1024, 0x5c)
    file.write('....ftypmp42', 0)
    file.write(box, 32 * 1024 * 1024 - 10)
    expect(cleanPictureKeys(file, { keys: [] }).stillThere).toBe(true)
  })

  it('a key box with its quotes escaped, in a file that is not taken apart', () => {
    const file = Buffer.from(`....ftypmp42 ${JSON.stringify({ comment: box })}`)
    expect(cleanPictureKeys(file, { keys: [] }).stillThere).toBe(true)
  })

  it('a large file without a key says so', () => {
    const file = Buffer.alloc(40 * 1024 * 1024, 0x5c)
    expect(verdict(cleanPictureKeys(file, { keys: [KEY] }))).toEqual({
      changed: false,
      stillThere: false
    })
  })
})

describe('what a review of the first version found', () => {
  const textOfPrompt = (bytes: Uint8Array): string =>
    textIn(chunksOf(bytes).find((c) => c.type === 'tEXt')!)

  it('a key box whose value ends in a backslash leaves the JSON whole', () => {
    const json = prompt({ api_key: 'abcdefgh\\', text: 'hi' })
    const out = clean(pngWith([tEXt('prompt', json)]), [])
    expect(out.stillThere).toBe(false)
    expect(JSON.parse(textOfPrompt(out.bytes))['3'].inputs).toEqual({ api_key: '', text: 'hi' })
  })

  it('a typed key with a backslash or a quote goes from a sentence too', () => {
    for (const odd of ['abc123\\def\\ghij', 'abc123"def"ghij']) {
      const json = prompt({ api_key: odd }, { '4': node({ text: `used ${odd}.` }, 'Note') })
      // Not through `clean`, whose comparison does not know these two.
      const out = cleanPictureKeys(pngWith([tEXt('prompt', json)]), { keys: [] })
      const inputs = JSON.parse(textOfPrompt(out.bytes))['4'].inputs
      // As many spaces as the key took in the file, where `\` and `"` are two bytes each.
      expect(inputs).toEqual({ text: `used ${' '.repeat(JSON.stringify(odd).length - 2)}.` })
      expect(out.stillThere).toBe(false)
    }
  })

  it('a sentence that only speaks of a key box is not changed', () => {
    const before = pngWith([tEXt('prompt', prompt({ text: 'set "api_key": " in config' }))])
    expect(clean(before)).toEqual({ bytes: before, changed: false, stillThere: false })
  })

  it('a chunk that is one JSON string with JSON in it', () => {
    const json = JSON.stringify(JSON.stringify({ api_key: TYPED }))
    const out = clean(pngWith([tEXt('extra', json)]), [])
    expect(out.stillThere).toBe(false)
    expect(JSON.parse(JSON.parse(textOfPrompt(out.bytes)))).toEqual({ api_key: '' })
  })

  it.each([
    ['many NUL-ended braces', '{\0'.repeat(1_000_000)],
    ['many open brackets', '['.repeat(2_000_000) + ' key'],
    ['many quotes', '{"'.repeat(1_000_000) + ' key']
  ])('ends soon on %s', (_, text) => {
    const started = Date.now()
    cleanPictureKeys(pngWith([tEXt('workflow', text)]), { keys: [KEY] })
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('does not search for thousands of keys, and says so', () => {
    const boxes = Array.from({ length: 50_000 }, (_, i) => ({ text: `sk-fake-${i}-abcdef` }))
    const many = boxes.map(({ text }) => ({ api_key: text }))
    const json = JSON.stringify({ many, boxes })
    const started = Date.now()
    const out = cleanPictureKeys(pngWith([zTXt('workflow', json)]), { keys: [] })
    expect(Date.now() - started).toBeLessThan(5000)
    expect(out.stillThere).toBe(true)
  })
})

describe('what a review of the second version found', () => {
  const textOfPrompt = (bytes: Uint8Array): string =>
    textIn(chunksOf(bytes).find((c) => c.type === 'zTXt')!)
  const soon = (run: () => void): void => {
    const started = Date.now()
    run()
    expect(Date.now() - started).toBeLessThan(5000)
  }

  it('a key with what looks like JSON in it goes from a sentence', () => {
    for (const odd of ['abcdefgh[1]ijklmnop', 'Passw0rd{}2024abcd']) {
      const out = cleanPictureKeys(pngWith([zTXt('prompt', prompt({ text: `use ${odd} now` }))]), {
        keys: [odd]
      })
      expect(verdict(out)).toEqual({ changed: true, stillThere: false })
      expect(JSON.parse(textOfPrompt(out.bytes))['3'].inputs.text).toBe(
        `use ${' '.repeat(odd.length)} now`
      )
    }
  })

  it('a key under more layers of JSON than are followed is reported', () => {
    let json = `use ${KEY}`
    for (let i = 0; i < 11; i++) json = JSON.stringify({ a: json })
    const out = cleanPictureKeys(pngWith([zTXt('prompt', json)]), { keys: [KEY] })
    expect(out.stillThere).toBe(true)
  })

  it('keys that overlap in part are both gone', () => {
    const keys = ['abcdefgh1234', '1234ijklmnop']
    const out = cleanPictureKeys(
      pngWith([zTXt('prompt', prompt({ text: 'x abcdefgh1234ijklmnop y' }))]),
      { keys }
    )
    expect(verdict(out)).toEqual({ changed: true, stillThere: false })
    expect(JSON.parse(textOfPrompt(out.bytes))['3'].inputs.text).toBe(`x ${' '.repeat(20)} y`)
  })

  it('a node id whose outer node is not there is no other node', () => {
    const before = pngWith([
      tEXt('prompt', JSON.stringify({ '99:3': node({ api_key: SHORT }) })),
      tEXt('workflow', workflow([{ id: 3, widgets_values: [SHORT] }]))
    ])
    const out = clean(before, [])
    const read = JSON.parse(textIn(chunksOf(out.bytes).filter((c) => c.type === 'tEXt')[1]!))
    expect(read.nodes[0].widgets_values).toEqual([SHORT])
  })

  it('many ids for one node of a subgraph do not go through it many times', () => {
    const ids = Array.from({ length: 5000 }, (_, i) => i + 1)
    const slots = Object.fromEntries(ids.map((i) => [`${i}:5`, node({ api_key: SHORT })]))
    const inside = {
      nodes: ids.map((id) => ({ id, type: 's' })),
      definitions: {
        subgraphs: [{ id: 's', nodes: [{ id: 5, widgets_values: ids.map(() => SHORT) }] }]
      }
    }
    const file = pngWith([
      zTXt('prompt', JSON.stringify(slots)),
      zTXt('workflow', JSON.stringify(inside))
    ])
    soon(() => expect(cleanPictureKeys(file, { keys: [] }).stillThere).toBe(false))
  })

  it('JSON nested too deep is left as it is and reported', () => {
    // Nothing but the depth keeps this box from being read and emptied.
    const json = `{"x":${'['.repeat(250)}{"api_key":"${TYPED}"}${']'.repeat(250)}}`
    const before = pngWith([tEXt('prompt', json)])
    const out = cleanPictureKeys(before, { keys: [] })
    expect(out.bytes).toBe(before)
    expect(verdict(out)).toEqual({ changed: false, stillThere: true })
  })

  it('a key box with a very long value in bytes that are not taken apart', () => {
    const file = Buffer.from(`....ftypmp42{"api_key":"${'a1'.repeat(5000)}"}`)
    expect(cleanPictureKeys(file, { keys: [] }).stillThere).toBe(true)
  })

  it.each([
    ['millions of values', `{"key":[${'0,'.repeat(6_000_000)}0]}`],
    ['millions of escapes', `{"key":"${'\\n'.repeat(6_000_000)}"}`],
    ['millions of NULs', `key${'\0'.repeat(15_000_000)}`]
  ])('ends soon on a packed chunk with %s', (_, text) => {
    const file = pngWith([zTXt('workflow', text)])
    soon(() => cleanPictureKeys(file, { keys: [KEY] }))
  })

  it('ends soon on a GIF comment of one-byte sub-blocks', () => {
    const header = join('GIF89a', [1, 0, 1, 0, 0, 0, 0], [0x21, 0xfe])
    const file = Buffer.concat([header, Buffer.alloc(14_000_000, join([1], 'A')), join([0, 0x3b])])
    soon(() => expect(cleanPictureKeys(file, { keys: [KEY] }).stillThere).toBe(false))
  })
})

describe('what a review of the third version found', () => {
  const picture = (ids: string[], graph: unknown): Buffer =>
    pngWith([
      tEXt('prompt', JSON.stringify(Object.fromEntries(ids.map((id) => [id, node({ n: 1 })])))),
      tEXt('workflow', JSON.stringify(graph))
    ])

  it.each([
    ['in an object in widgets_values', { widgets_values: [{ value: SHORT }] }],
    ['in a list in widgets_values', { widgets_values: [[SHORT]] }],
    ['in the properties', { properties: { value: SHORT } }]
  ])('a short key %s of a node', (_, holding) => {
    const graph = { nodes: [{ id: 7, ...holding }] }
    expect(clean(picture(['3'], graph), [SHORT]).stillThere).toBe(true)
  })

  it('a short key in bytes that are not taken apart', () => {
    const video = (json: string): Buffer => Buffer.from(`....ftypmp42 ${json}`)
    for (const [json, found] of [
      [`{"v":"${SHORT}"}`, true],
      [`{"v":"Bearer ${SHORT}"}`, true],
      [JSON.stringify({ w: JSON.stringify({ v: SHORT }) }), true],
      [JSON.stringify({ w: JSON.stringify({ v: `Bearer ${SHORT}` }) }), true],
      [`{"v":"the part ${SHORT} stays"}`, false]
    ] as const)
      expect(cleanPictureKeys(video(json), { keys: [SHORT] }).stillThere).toBe(found)
    expect(
      cleanPictureKeys(video('{"seed":1234567,"s":"abc"}'), { keys: ['1234567', 'abc'] })
    ).toHaveProperty('stillThere', false)
  })

  it('a short key after Bearer in a block too large to be read', () => {
    const json = `${' '.repeat(17 * 1024 * 1024)}{"value":"Bearer ${SHORT}"}`
    const file = pngWith([tEXt('workflow', json)])
    expect(cleanPictureKeys(file, { keys: [SHORT] }).stillThere).toBe(true)
  })

  it('many workflows against many key boxes are given up on and reported', () => {
    const ids = Array.from({ length: 2000 }, (_, i) => String(i + 1))
    const prompts = Object.fromEntries(ids.map((id) => [id, node({ api_key: SHORT })]))
    const file = pngWith([
      tEXt('prompt', JSON.stringify(prompts)),
      tEXt('workflow', '{"nodes":[{"id":0,"widgets_values":[]}]}'.repeat(1000))
    ])
    const out = cleanPictureKeys(file, { keys: [] })
    expect(out.bytes === file).toBe(true)
    expect(out.stillThere).toBe(true)
  })
})

describe('unpacking stops at a total', () => {
  /** How often 400 copies of a chunk are unpacked. */
  const unpacked = (chunk: ReturnType<typeof zTXt>) => {
    const file = pngWith(Array.from({ length: 400 }, () => chunk))
    const spy = vi.spyOn(zlib, 'inflateSync')
    try {
      const out = cleanPictureKeys(file, { keys: [KEY] })
      return { calls: spy.mock.calls.length, ...verdict(out) }
    } finally {
      spy.mockRestore()
    }
  }

  it('of chunks that unpack past what a block may take', () => {
    const bomb = zTXt('x', '0'.repeat(17 * 1024 * 1024))
    expect(unpacked(bomb)).toEqual({ calls: 2, changed: false, stillThere: true })
  })

  it('of chunks that break after unpacking far', () => {
    const bad = zTXt('x', '0'.repeat(15 * 1024 * 1024))
    bad.data.writeUInt32BE(0, bad.data.length - 4)
    const out = unpacked(bad)
    expect(out.calls).toBeGreaterThan(0)
    expect(out.calls).toBeLessThanOrEqual(3)
    expect(out.stillThere).toBe(true)
  })

  it('of attempts that give nothing at all', () => {
    const empty = { type: 'zTXt', data: join('x', [0, 0]) }
    const file = pngWith(Array.from({ length: 20_000 }, () => empty))
    const spy = vi.spyOn(zlib, 'inflateSync')
    try {
      expect(cleanPictureKeys(file, { keys: [KEY] }).stillThere).toBe(true)
      expect(spy.mock.calls.length).toBe((32 * 1024 * 1024) / 4096)
    } finally {
      spy.mockRestore()
    }
  })

  it('and not before it: many small chunks are all unpacked', () => {
    const small = zTXt('x', 'nothing here')
    expect(unpacked(small)).toEqual({ calls: 400, changed: false, stillThere: false })
  })
})

describe('what is left alone', () => {
  it('a picture without a key comes back as the very same bytes', () => {
    const before = pngWith([tEXt('prompt', prompt({ api_key: '', text: 'a cat \\u00e9' }))])
    const out = clean(before)
    expect(out.bytes).toBe(before)
    expect(verdict(out)).toEqual({ changed: false, stillThere: false })
  })

  it('placeholders stay, in a box and in a sentence', () => {
    const before = pngWith([
      tEXt(
        'prompt',
        prompt({
          api_key: 'ollama',
          auth_token: 'none',
          access_token: 'Bearer NONE',
          secret_key: 'not-needed',
          text: 'ollama needs none, not-needed'
        })
      )
    ])
    const out = clean(before, ['ollama', 'none', 'not-needed'])
    expect(out.bytes).toBe(before)
    expect(out.stillThere).toBe(false)
  })
})

describe('a WEBP with the prompt in EXIF', () => {
  const made = (): Promise<Buffer> =>
    sharp(webp)
      .webp({ lossless: true })
      .withExif({
        IFD0: {
          Model: `prompt:${prompt({ api_key: KEY })}`,
          Make: `workflow:${workflow([{ id: 3, widgets_values: [KEY] }])}`
        }
      })
      .toBuffer()

  const stored = async (bytes: Uint8Array, name: string): Promise<unknown> => {
    const exif = (await sharp(bytes).metadata()).exif!.toString('latin1')
    const piece = exif.split('\0').find((part) => part.includes(`${name}:{`))!
    return JSON.parse(piece.slice(piece.indexOf('{')))
  }

  it('loses the key; offsets, pixels and the other chunks stay', async () => {
    const before = await made()
    expect(before.includes(KEY)).toBe(true)
    const out = clean(before)

    expect(verdict(out)).toEqual({ changed: true, stillThere: false })
    expect(out.bytes.length).toBe(before.length)
    expect(Buffer.from(out.bytes).includes(KEY)).toBe(false)
    expect(await stored(out.bytes, 'prompt')).toEqual(JSON.parse(prompt({ api_key: '' })))
    expect(await stored(out.bytes, 'workflow')).toEqual(
      JSON.parse(workflow([{ id: 3, widgets_values: [''] }]))
    )
    expect(await sharp(out.bytes).raw().toBuffer()).toEqual(await sharp(before).raw().toBuffer())
    const outside = (file: Uint8Array): Buffer => {
      const copy = Buffer.from(file)
      const at = copy.indexOf('EXIF')
      copy.fill(0, at + 8, at + 8 + copy.readUInt32LE(at + 4))
      return copy
    }
    expect(outside(out.bytes).equals(outside(before))).toBe(true)
  })
})

describe('other formats are only looked at', () => {
  const comment = Buffer.from(`{"api_key":"${TYPED}"}`)

  it('JPEG comment', async () => {
    const jpeg = await sharp(png).jpeg().toBuffer()
    const segment = join([0xff, 0xfe, 0, comment.length + 2], comment)
    const before = Buffer.concat([jpeg.subarray(0, 2), segment, jpeg.subarray(2)])
    expect(clean(before, [])).toEqual({ bytes: before, changed: false, stillThere: true })
    expect(clean(jpeg)).toEqual({ bytes: jpeg, changed: false, stillThere: false })
  })

  it('GIF comment, also cut into sub-blocks', async () => {
    const gif = await sharp(png).gif().toBuffer()
    const cut = 20
    const extension = join(
      [0x21, 0xfe, cut],
      comment.subarray(0, cut),
      [comment.length - cut],
      comment.subarray(cut),
      [0]
    )
    const at = 13 + (gif[10]! & 0x80 ? 3 * 2 ** ((gif[10]! & 7) + 1) : 0)
    const before = Buffer.concat([gif.subarray(0, at), extension, gif.subarray(at)])
    expect(clean(before, [TYPED]).stillThere).toBe(true)
    expect(clean(gif).stillThere).toBe(false)
  })

  it('a format that is not known: the raw bytes are searched', () => {
    const video = join([0, 0, 0, 24], 'ftypmp42', `....${KEY}....`)
    expect(clean(video)).toEqual({ bytes: video, changed: false, stillThere: true })
  })
})

describe('broken pictures', () => {
  const good = (): Buffer => pngWith([tEXt('prompt', prompt({ api_key: KEY }))])

  const untouched = (bytes: Buffer, stillThere: boolean): void => {
    const out = clean(bytes)
    expect(out.bytes).toBe(bytes)
    expect(verdict(out)).toEqual({ changed: false, stillThere })
  }

  it('cut short, with the key in what is left', () => {
    untouched(good().subarray(0, good().length - 20), true)
  })

  it('with a chunk length that leads nowhere', () => {
    const bytes = good()
    bytes.writeUInt32BE(0xfffffff0, 33)
    untouched(bytes, true)
  })

  it('cut inside a packed chunk, which then cannot be checked', () => {
    const made = pngWith([zTXt('prompt', prompt({ api_key: KEY }))])
    untouched(made.subarray(0, made.indexOf('IDAT') - 12), true)
  })

  it('a packed chunk that does not unpack', () => {
    untouched(pngWith([{ type: 'zTXt', data: join('prompt', [0, 0], 'not zlib') }]), true)
  })

  it('a packed chunk that unpacks to far too much', () => {
    untouched(pngWith([zTXt('prompt', '0'.repeat(17 * 1024 * 1024))]), true)
  })

  it('nothing at all, only a signature, and a WEBP with a wrong length', () => {
    untouched(Buffer.alloc(0), false)
    untouched(png.subarray(0, 8), false)
    untouched(join('RIFF', [0xff, 0xff, 0xff, 0x7f], 'WEBPEXIF'), false)
  })

  it('very many open brackets and quotes', () => {
    untouched(pngWith([tEXt('workflow', '{"a":['.repeat(5000) + '"'.repeat(5000))]), false)
  })

  it('does not throw when it is given no bytes at all', () => {
    expect(clean(null as unknown as Uint8Array).stillThere).toBe(true)
  })
})

it('reads bytes that are a view into a longer buffer', () => {
  const made = pngWith([tEXt('prompt', prompt({ api_key: KEY }))])
  const longer = Buffer.concat([Buffer.alloc(7, 1), made, Buffer.alloc(5, 2)])
  const out = clean(new Uint8Array(longer.buffer, longer.byteOffset + 7, made.length))
  expect(verdict(out)).toEqual({ changed: true, stillThere: false })
  expect(out.bytes.length).toBe(made.length)
})
