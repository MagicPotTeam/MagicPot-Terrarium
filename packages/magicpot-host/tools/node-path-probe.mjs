// Records what Node's path.win32 answers for the inputs the Rust host's own path helpers
// must reproduce (`tests/parity.rs` compares every recorded value).
//
//   node tools/node-path-probe.mjs

import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const output = fileURLToPath(new URL('../tests/data/node-path-probe.json', import.meta.url))

// `resolve` of a bare drive letter is the working folder: it is written as `<cwd>`.
const plain = (value) => value.split(process.cwd()).join('<cwd>')

const inputs = [
  'C:\\a\\b',
  'C:\\a',
  'C:\\',
  'C:',
  '\\\\srv\\share\\a',
  '\\\\srv\\share\\',
  '\\\\srv\\share',
  '\\\\?\\C:\\a\\b',
  '\\\\?\\C:\\',
  'C:\\a\\..\\b',
  'C:\\a\\.\\b',
  'C:\\a\\\\b\\',
  'C:\\a\\b\\',
  'C:\\..\\b',
  'C:/a/b',
  'C:\\a\\b\\..',
  'C:\\a\\...\\b',
  'C:\\a\\b\\.\\..\\c\\',
  '\\\\srv\\share\\a\\..\\b\\',
  'C:\\ünï\\😀.json',
  'C:\\a b\\c.',
  'C:\\a\\b\\\\',
  'C:\\..\\..\\x',
  'C:\\.\\x'
]

const joins = [
  ['C:\\a\\b\\', ''],
  ['C:\\a', '', '..', 'x'],
  ['C:\\a', '.'],
  ['C:\\', '..', 'x'],
  ['C:\\a', 'b', 'c.skill.json'],
  ['C:\\a\\skills', '..', 'x.skill.json'],
  ['C:\\a', 'Cat:', 'x.skill.json'],
  ['C:\\data\\customSkills', 'C:', 'x'],
  ['C:\\a', '...x.json'],
  ['C:\\a\\', '\\x'],
  ['C:\\a', 'b\\'],
  ['C:\\a\\b', 'c\\..\\d'],
  ['C:\\ünï', '😀.skill.json'],
  ['C:\\a', 'x', '']
]

const results = {
  single: inputs.map((input) => ({
    input,
    dirname: path.win32.dirname(input),
    basename: path.win32.basename(input),
    normalize: path.win32.normalize(input),
    resolve: plain(path.win32.resolve(input)),
    namespaced: plain(path.win32.toNamespacedPath(input)),
    isAbsolute: path.win32.isAbsolute(input),
    posixDirname: path.posix.dirname(input.replace(/\\/g, '/'))
  })),
  joins: joins.map((parts) => ({
    parts,
    join: path.win32.join(...parts),
    namespaced: path.win32.toNamespacedPath(path.win32.join(...parts))
  }))
}

mkdirSync(path.dirname(output), { recursive: true })
writeFileSync(output, JSON.stringify({ node: process.version, results }, null, 2) + '\n', 'utf8')
console.log(`wrote ${output}`)
