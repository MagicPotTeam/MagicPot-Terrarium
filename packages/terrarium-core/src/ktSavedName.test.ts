import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:child_process')

import { ktPanelSaveName, ktSavedName, ktStrip } from './ktPanelPolicy'

// Compared with Python and with KohakuTerrarium's own functions: MAGICPOT_TEST_PYTHON names an
// interpreter, and MAGICPOT_TEST_KT_SOURCE the source of a KohakuTerrarium that it can import.
const python = process.env.MAGICPOT_TEST_PYTHON
const source = process.env.MAGICPOT_TEST_KT_SOURCE

const ask = (code: string, input: unknown, args: string[] = []): unknown =>
  JSON.parse(
    // UTF-8 for what goes in and out, not the code page of this computer.
    execFileSync(python!, ['-I', '-X', 'utf8', '-c', code, ...args], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true
    })
  )

const char = (code: number): string => String.fromCharCode(code)
const BLANKS = [
  9, 10, 11, 12, 13, 28, 29, 30, 31, 32, 133, 160, 5760, 8192, 8193, 8197, 8202, 8232, 8233, 8239,
  8287, 12288
]

describe('the name that a canvas is saved under', () => {
  it.each(BLANKS.map((code) => [code.toString(16), char(code)]))(
    'refuses a file of instructions with U+%s around it',
    (_code, blank) => {
      for (const name of [`${blank}AGENTS.md`, `agents.md${blank}`, `Claude.md${blank}${blank}`])
        expect(() => ktPanelSaveName(name, 'en')).toThrow()
    }
  )

  it.each([
    'AGENTS.md',
    'gemini.MD',
    '\ufeffAGENTS.md',
    'CLAUDE.md\u200b',
    'AGENTS.md\u0085 \u0085',
    'AGENTS.md. \u0085',
    '\u0085.mcp.json',
    '\u0085nul.md'
  ])('refuses %j', (name) => {
    expect(() => ktPanelSaveName(name, 'en')).toThrow()
  })

  it.each([
    'AGENTS-2.md',
    'my AGENTS.md',
    'AGENTS.md.txt',
    'plan.md',
    ' spaced.md',
    '\u3000计划.md',
    'AGENT\u017f.md'
  ])('takes %j', (name) => {
    expect(() => ktPanelSaveName(name, 'en')).not.toThrow()
  })

  it.skipIf(!python)('strips what Python strips, for every character', () => {
    const theirs = ask(
      'import json; print(json.dumps([c for c in range(0x10000) if not chr(c).strip()]))',
      null
    )
    const ours: number[] = []
    for (let code = 0; code < 0x10000; code += 1)
      if (ktStrip(`${char(code)}a${char(code)}`) === 'a') ours.push(code)
    expect(ours).toEqual(theirs)
  })

  it.skipIf(!python || !source)(
    'is the one that KohakuTerrarium itself gives the file',
    () => {
      const codes = [...BLANKS, 0, 1, 34, 42, 46, 47, 58, 60, 62, 63, 92, 124, 127, 128, 159]
      codes.push(0x200b, 0x2060, 0xfeff, 0x61, 0x41, 0x17f)
      const names: string[] = []
      for (const code of codes)
        for (const [head, tail] of [
          ['AGENTS', '.md'],
          ['', '.mcp.json'],
          ['nul', '']
        ] as const) {
          const c = char(code)
          names.push(c + head + tail, head + tail + c, head + c + tail, c + head + tail + c)
        }
      names.push(`${'x'.repeat(130)}.md`, `AGENTS.${'m'.repeat(40)}`, `${'x'.repeat(99)} .md`)
      names.push('a/AGENTS.md', 'a\\AGENTS.md', 'C:AGENTS.md', 'AGENTS.md/', '...', ' . ')
      // The file is made, so that what Windows does with the name is in it.
      const code = [
        'import json, os, shutil, sys, tempfile, types',
        'sys.path.insert(0, sys.argv[1])',
        'from kohakuterrarium.studio.node.files import conversation as c',
        'root = tempfile.mkdtemp()',
        'agent = types.SimpleNamespace(executor=types.SimpleNamespace(_working_dir=root))',
        'creature = types.SimpleNamespace(agent=agent)',
        'out = []',
        'for name in json.load(sys.stdin):',
        '    try:',
        "        with open(c._new_path(creature, name, '.', lambda p: None), 'xb'):",
        '            pass',
        '        made = os.listdir(root)',
        '        out.append(made[0] if len(made) == 1 else None)',
        '        for one in made: os.remove(os.path.join(root, one))',
        '    except Exception:',
        '        out.append(None)',
        'shutil.rmtree(root)',
        'print(json.dumps(out))'
      ].join('\n')
      const theirs = ask(code, names, [path.join(source!, 'src')]) as (string | null)[]
      const differ = names
        .map((name, at) => ({ name, theirs: theirs[at], ours: ktSavedName(name) }))
        // Windows has a device name exist everywhere, so KohakuTerrarium numbers it: refused anyway.
        .filter((one) => !/^nul/i.test(one.ours))
        .filter((one) => one.theirs !== null && one.theirs !== one.ours)
      expect(differ).toEqual([])
      expect(theirs.filter((one) => one === null).length).toBeLessThan(names.length / 4)
      // And none that lands as a file of instructions is let through.
      const through = names.filter((name, at) => {
        if (!/^(agents|claude|gemini)\.md$/i.test(theirs[at] ?? '')) return false
        try {
          ktPanelSaveName(name, 'en')
          return true
        } catch {
          return false
        }
      })
      expect(through).toEqual([])
    },
    120_000
  )
})
