// Records what Node's fs does in the situations the Rust host must reproduce: the error
// fields (`code`, `syscall`, `path`, `dest`) and what is left on disk. The output is
// tests/data/node-fs-probe.json, read by tests/parity.rs, which runs the same steps
// through the host's own file operations and compares every recorded value.
//
//   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./tools/ts-loader.mjs tools/node-fs-probe.mjs
//
// The groups `json`, `source` and `qapp-key` are about the legacy code, not about Node, and run
// the legacy functions themselves: `normalizeQAppManifest` and `buildDefaultQAppManifest` of
// `packages/app/src/shared/qApp/packageBundle.ts` (loaded through tools/ts-loader.mjs, copied
// from packages/magicpot-document-text/tools), and by their text the functions of
// `packages/app/src/main/qApp/fs.ts`, which cannot be loaded without electron. Nothing in the
// output is a formula of this file's own. The probe has to run inside the whole repository;
// the tests only read its output. Only a fresh directory under the system temp folder is touched. The probe ends by
// itself within three minutes whatever is pending (exit code 124), and a program it starts
// is killed after half a minute.

import fs from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, readdirSync, lstatSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  normalizeQAppManifest,
  buildDefaultQAppManifest
} from '../../app/src/shared/qApp/packageBundle.ts'

setTimeout(() => {
  console.error('the probe ran out of time')
  process.exit(124)
}, 180_000).unref()

// A program the probe starts never outlives its limit: it is killed then.
function startLimited(command, args) {
  const child = spawn(command, args, { stdio: 'ignore' })
  setTimeout(() => child.kill(), 30_000).unref()
  return child
}

const root = path.join(os.tmpdir(), `magicpot-host-probe-${process.pid}-${Date.now()}`)

// A function of the legacy `packages/app/src/main/qApp/fs.ts`, run as that file has it. The
// module cannot be loaded without electron, so the text of the one function (or method, bound
// to `self`) is cut out and stripped of its types; what it uses from around it is passed in
// by `names`. A name that is no longer there stops the probe.
const legacyFile = new URL('../../app/src/main/qApp/fs.ts', import.meta.url)
function legacyFunction(name, names = {}, self = {}) {
  const source = readFileSync(legacyFile, 'utf8').replace(/\r\n/g, '\n')
  const asFunction = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, 'm'))
  const asMethod = source.search(new RegExp(`^  (?:private |public )?(?:async )?${name}\\(`, 'm'))
  if (asFunction < 0 && asMethod < 0) throw new Error(`${name} is no longer in qApp/fs.ts`)
  const method = asFunction < 0
  const start = method ? asMethod : asFunction
  const end = method ? source.indexOf('\n  }\n', start) + 4 : source.indexOf('\n}\n', start) + 3
  const cut = source
    .slice(start, end)
    .trim()
    .replace(/^(?:private |public )/, '')
    .replace(/^export /m, '')
  const standalone = method ? cut.replace(/^(async )?(\w+)\(/, '$1function $2(') : cut
  const text = method
    ? `const self = this; return (${stripTypeScriptTypes(standalone)}).bind(self)`
    : `${stripTypeScriptTypes(standalone)}\nreturn ${name}`
  const make = new Function(...Object.keys(names), text)
  return method ? make.call(self, ...Object.values(names)) : make(...Object.values(names))
}

// A constant of the same file, as its line has it.
function legacyConstant(name) {
  const line = readFileSync(legacyFile, 'utf8')
    .replace(/\r\n/g, '\n')
    .match(new RegExp(`^const ${name} = (.+)$`, 'm'))
  if (!line) throw new Error(`${name} is no longer in qApp/fs.ts`)
  return new Function(`return ${line[1]}`)()
}
mkdirSync(root, { recursive: true })
const output = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'tests',
  'data',
  'node-fs-probe.json'
)

function shape(error) {
  if (!error) return null
  const out = { code: error.code ?? null, syscall: error.syscall ?? null }
  if (error.path !== undefined) out.path = relative(error.path)
  if (error.dest !== undefined) out.dest = relative(error.dest)
  if (error.name !== 'Error') out.name = error.name
  if (!error.code) out.message = error.message
  return out
}

function relative(value) {
  if (typeof value !== 'string') return value
  return value.startsWith(root) ? `<root>${value.slice(root.length)}` : value
}

async function attempt(label, action) {
  try {
    const value = await action()
    return { label, ok: true, value: value === undefined ? null : value }
  } catch (error) {
    return { label, ok: false, error: shape(error) }
  }
}

function attributes(file) {
  const stat = existsSync(file) ? lstatSync(file) : null
  if (!stat) return null
  return {
    file: stat.isFile(),
    dir: stat.isDirectory(),
    symlink: stat.isSymbolicLink(),
    readonly: (stat.mode & 0o200) === 0,
    size: stat.size
  }
}

/** Names and contents of everything under `dir`, relative to it, in readdir order. */
function tree(dir, base = dir) {
  if (!existsSync(dir)) return null
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(base, full)
    if (entry.isDirectory()) {
      out.push(`${rel}/`)
      out.push(...tree(full, base))
    } else {
      out.push(
        `${rel}:${entry.isFile() ? '' : entry.isSymbolicLink() ? 'L' : '?'}${existsSync(full) ? readText(full) : ''}`
      )
    }
  }
  return out
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return '<unreadable>'
  }
}

const results = []
const record = (group, entries) => results.push({ group, entries })
const p = (...parts) => path.join(root, ...parts)
async function fresh(name) {
  const dir = p(name)
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  return dir
}

// ---------------------------------------------------------------- unlink
{
  const dir = await fresh('unlink')
  await fs.writeFile(p('unlink', 'plain.txt'), 'x')
  await fs.writeFile(p('unlink', 'readonly.txt'), 'x')
  await fs.chmod(p('unlink', 'readonly.txt'), 0o444)
  await fs.mkdir(p('unlink', 'adir'))
  const entries = [
    await attempt('plain', () => fs.unlink(p('unlink', 'plain.txt'))),
    await attempt('readonly', () => fs.unlink(p('unlink', 'readonly.txt'))),
    await attempt('directory', () => fs.unlink(p('unlink', 'adir'))),
    await attempt('missing', () => fs.unlink(p('unlink', 'missing.txt')))
  ]
  record('unlink', { entries, after: tree(dir) })
}

// ---------------------------------------------------------------- rename
{
  const dir = await fresh('rename')
  await fs.mkdir(p('rename', 'sub'))
  await fs.writeFile(p('rename', 'sub', 'src.txt'), 'SRC')
  await fs.writeFile(p('rename', 'sub', 'dst.txt'), 'DST')
  await fs.writeFile(p('rename', 'sub', 'ro.txt'), 'RO')
  await fs.chmod(p('rename', 'sub', 'ro.txt'), 0o444)
  await fs.writeFile(p('rename', 'sub', 'rodst.txt'), 'RODST')
  await fs.chmod(p('rename', 'sub', 'rodst.txt'), 0o444)
  await fs.mkdir(p('rename', 'sub', 'emptydir'))
  await fs.mkdir(p('rename', 'sub', 'fulldir'))
  await fs.writeFile(p('rename', 'sub', 'fulldir', 'inside.txt'), 'I')
  const entries = [
    await attempt('over existing file', () =>
      fs.rename(p('rename', 'sub', 'src.txt'), p('rename', 'sub', 'dst.txt'))
    ),
    await attempt('over existing read-only file', () =>
      fs.rename(p('rename', 'sub', 'ro.txt'), p('rename', 'sub', 'rodst.txt'))
    ),
    await attempt('source missing', () =>
      fs.rename(p('rename', 'sub', 'nope.txt'), p('rename', 'sub', 'x.txt'))
    ),
    await attempt('dest is directory', () =>
      fs.rename(p('rename', 'sub', 'dst.txt'), p('rename', 'sub', 'emptydir'))
    ),
    await attempt('dest parent missing', () =>
      fs.rename(p('rename', 'sub', 'dst.txt'), p('rename', 'sub', 'nodir', 'x.txt'))
    ),
    await attempt('dir onto empty dir', () =>
      fs.rename(p('rename', 'sub', 'fulldir'), p('rename', 'sub', 'emptydir'))
    ),
    await attempt('dir onto dir with content', () =>
      fs.rename(p('rename', 'sub', 'emptydir'), p('rename', 'sub', 'fulldir'))
    )
  ]
  record('rename', {
    entries,
    after: tree(dir),
    rodst: attributes(p('rename', 'sub', 'rodst.txt'))
  })
}

// ---------------------------------------------------------------- copyFile
{
  const dir = await fresh('copyfile')
  await fs.mkdir(p('copyfile', 'sub'))
  await fs.writeFile(p('copyfile', 'sub', 'src.txt'), 'SRC')
  await fs.writeFile(p('copyfile', 'sub', 'ro.txt'), 'RO')
  await fs.chmod(p('copyfile', 'sub', 'ro.txt'), 0o444)
  await fs.writeFile(p('copyfile', 'sub', 'dst.txt'), 'DST')
  await fs.writeFile(p('copyfile', 'sub', 'rodst.txt'), 'RODST')
  await fs.chmod(p('copyfile', 'sub', 'rodst.txt'), 0o444)
  await fs.mkdir(p('copyfile', 'sub', 'adir'))
  const entries = [
    await attempt('over existing file', () =>
      fs.copyFile(p('copyfile', 'sub', 'src.txt'), p('copyfile', 'sub', 'dst.txt'))
    ),
    await attempt('read-only source to new name', () =>
      fs.copyFile(p('copyfile', 'sub', 'ro.txt'), p('copyfile', 'sub', 'rocopy.txt'))
    ),
    await attempt('over existing read-only file', () =>
      fs.copyFile(p('copyfile', 'sub', 'src.txt'), p('copyfile', 'sub', 'rodst.txt'))
    ),
    await attempt('source missing', () =>
      fs.copyFile(p('copyfile', 'sub', 'nope.txt'), p('copyfile', 'sub', 'x.txt'))
    ),
    await attempt('dest is directory', () =>
      fs.copyFile(p('copyfile', 'sub', 'src.txt'), p('copyfile', 'sub', 'adir'))
    ),
    await attempt('source is directory', () =>
      fs.copyFile(p('copyfile', 'sub', 'adir'), p('copyfile', 'sub', 'x.txt'))
    ),
    await attempt('dest parent missing', () =>
      fs.copyFile(p('copyfile', 'sub', 'src.txt'), p('copyfile', 'sub', 'nodir', 'x.txt'))
    )
  ]
  record('copyfile', {
    entries,
    after: tree(dir),
    dst: attributes(p('copyfile', 'sub', 'dst.txt')),
    rocopy: attributes(p('copyfile', 'sub', 'rocopy.txt')),
    rodst: attributes(p('copyfile', 'sub', 'rodst.txt'))
  })
}

// ---------------------------------------------------------------- mkdir recursive
{
  const dir = await fresh('mkdir')
  await fs.writeFile(p('mkdir', 'afile'), 'x')
  await fs.mkdir(p('mkdir', 'adir'))
  const entries = [
    await attempt('existing directory', () => fs.mkdir(p('mkdir', 'adir'), { recursive: true })),
    await attempt('existing file', () => fs.mkdir(p('mkdir', 'afile'), { recursive: true })),
    await attempt('file in the middle', () =>
      fs.mkdir(p('mkdir', 'afile', 'sub', 'deeper'), { recursive: true })
    ),
    await attempt('missing parents', () =>
      fs.mkdir(p('mkdir', 'new', 'deeper', 'still'), { recursive: true })
    ),
    await attempt('drive root', () => fs.mkdir(path.parse(root).root, { recursive: true })),
    await attempt('trailing separator', () =>
      fs.mkdir(p('mkdir', 'slash') + path.sep, { recursive: true })
    ),
    await attempt('missing drive', () => fs.mkdir('ZZ:\\nope\\nope', { recursive: true })),
    await attempt('non recursive existing', () =>
      fs.mkdir(p('mkdir', 'adir'), { recursive: false })
    )
  ]
  record('mkdir', { entries, after: tree(dir) })
}

// ---------------------------------------------------------------- readdir
{
  const dir = await fresh('readdir')
  await fs.writeFile(p('readdir', 'afile'), 'x')
  await fs.mkdir(p('readdir', 'order'))
  for (const name of ['b.json', 'A.json', 'c', 'a', 'Z.txt', '_x', '1', 'ünï', '😀', '中文']) {
    await fs.writeFile(p('readdir', 'order', name), '')
  }
  const entries = [
    await attempt('missing', () => fs.readdir(p('readdir', 'missing'), { withFileTypes: true })),
    await attempt('file', () => fs.readdir(p('readdir', 'afile'), { withFileTypes: true })),
    await attempt('order', async () =>
      (await fs.readdir(p('readdir', 'order'), { withFileTypes: true })).map((d) =>
        [d.name, d.isFile() ? 'f' : d.isDirectory() ? 'd' : d.isSymbolicLink() ? 'l' : '?'].join(
          '='
        )
      )
    )
  ]
  record('readdir', { entries, after: tree(dir) })
}

// ---------------------------------------------------------------- readFile
{
  await fresh('readfile')
  await fs.writeFile(p('readfile', 'ok.txt'), 'hello')
  await fs.writeFile(p('readfile', 'ro.txt'), 'ro')
  await fs.chmod(p('readfile', 'ro.txt'), 0o444)
  await fs.mkdir(p('readfile', 'adir'))
  await fs.mkdir(p('readfile', 'emptydir'))
  const entries = [
    await attempt('plain', () => fs.readFile(p('readfile', 'ok.txt'), 'utf8')),
    await attempt('read-only', () => fs.readFile(p('readfile', 'ro.txt'), 'utf8')),
    await attempt('directory', () => fs.readFile(p('readfile', 'adir'), 'utf8')),
    await attempt('empty directory', () => fs.readFile(p('readfile', 'emptydir'), 'utf8')),
    await attempt('missing', () => fs.readFile(p('readfile', 'missing.txt'), 'utf8'))
  ]
  record('readfile', { entries })
}

// ---------------------------------------------------------------- writeFile
{
  const dir = await fresh('writefile')
  await fs.writeFile(p('writefile', 'ro.txt'), 'RO')
  await fs.chmod(p('writefile', 'ro.txt'), 0o444)
  await fs.mkdir(p('writefile', 'adir'))
  await fs.writeFile(p('writefile', 'hidden.txt'), 'H')
  const entries = [
    await attempt('plain', () => fs.writeFile(p('writefile', 'new.txt'), 'NEW', 'utf8')),
    await attempt('directory', () => fs.writeFile(p('writefile', 'adir'), 'NEW', 'utf8')),
    await attempt('parent missing', () =>
      fs.writeFile(p('writefile', 'nodir', 'new.txt'), 'NEW', 'utf8')
    ),
    await attempt('read-only file', () => fs.writeFile(p('writefile', 'ro.txt'), 'NEW', 'utf8')),
    await attempt('wx existing', () =>
      fs.writeFile(p('writefile', 'new.txt'), 'NEW', { flag: 'wx' })
    ),
    await attempt('wx in missing dir', () =>
      fs.writeFile(p('writefile', 'nodir', 'n.txt'), 'NEW', { flag: 'wx' })
    )
  ]
  record('writefile', { entries, after: tree(dir), ro: attributes(p('writefile', 'ro.txt')) })
}

// ---------------------------------------------------------------- rmdir / rm
{
  const dir = await fresh('rm')
  await fs.mkdir(p('rm', 'full'))
  await fs.writeFile(p('rm', 'full', 'x'), '')
  const entries = [await attempt('rmdir non-empty', () => fs.rmdir(p('rm', 'full')))]
  record('rmdir', { entries, after: tree(dir) })
}
{
  const dir = await fresh('rm-readonly')
  await fs.mkdir(p('rm-readonly', 'd'))
  await fs.writeFile(p('rm-readonly', 'd', 'a.txt'), 'a')
  await fs.writeFile(p('rm-readonly', 'd', 'b.txt'), 'b')
  await fs.chmod(p('rm-readonly', 'd', 'b.txt'), 0o444)
  await fs.writeFile(p('rm-readonly', 'd', 'c.txt'), 'c')
  const entries = [
    await attempt('dir with a read-only file', () =>
      fs.rm(p('rm-readonly', 'd'), { recursive: true, force: true })
    )
  ]
  record('rm-readonly', {
    entries,
    after: tree(dir),
    b: attributes(p('rm-readonly', 'd', 'b.txt'))
  })
}
{
  const dir = await fresh('rm-readonly-dir')
  await fs.mkdir(p('rm-readonly-dir', 'd', 'inner'), { recursive: true })
  await fs.chmod(p('rm-readonly-dir', 'd', 'inner'), 0o444)
  const entries = [
    await attempt('dir with a read-only empty directory', () =>
      fs.rm(p('rm-readonly-dir', 'd'), { recursive: true, force: true })
    )
  ]
  record('rm-readonly-dir', { entries, after: tree(dir) })
}
{
  const dir = await fresh('rm-order')
  await fs.mkdir(p('rm-order', 'd', 'sub'), { recursive: true })
  await fs.writeFile(p('rm-order', 'd', 'a.txt'), 'a')
  await fs.writeFile(p('rm-order', 'd', 'sub', 's.txt'), 's')
  await fs.writeFile(p('rm-order', 'd', 'z.txt'), 'z')
  await fs.chmod(p('rm-order', 'd', 'sub', 's.txt'), 0o444)
  // Whether `a.txt` went before the failing entry and `z.txt` after it shows the walk order.
  const entry = await attempt('plain', () =>
    fs.rm(p('rm-order', 'd'), { recursive: true, force: true })
  )
  record('rm-order', { entries: [entry], after: tree(dir) })
}
{
  const dir = await fresh('rm-readonly-top')
  await fs.mkdir(p('rm-readonly-top', 'd', 'inner'), { recursive: true })
  await fs.writeFile(p('rm-readonly-top', 'd', 'a.txt'), 'a')
  await fs.chmod(p('rm-readonly-top', 'd'), 0o444)
  const entries = [
    await attempt('rmdir read-only empty dir', () => fs.rmdir(p('rm-readonly-top', 'd', 'inner'))),
    await attempt('rm read-only top dir', () =>
      fs.rm(p('rm-readonly-top', 'd'), { recursive: true, force: true })
    )
  ]
  record('rm-readonly-top', { entries, after: tree(dir) })
}
{
  const dir = await fresh('rm-fail-order')
  await fs.mkdir(p('rm-fail-order', 'd', 'sub'), { recursive: true })
  await fs.writeFile(p('rm-fail-order', 'd', 'a.txt'), 'a')
  await fs.writeFile(p('rm-fail-order', 'd', 'sub', 'b.txt'), 'b')
  // A directory entry that cannot be removed: a sub directory held open by another process
  // cannot be deleted on Windows. PowerShell holds `sub` open without sharing delete.
  await fs.writeFile(p('rm-fail-order', 'd', 'z.txt'), 'z')
  const ps = startLimited(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Start-Sleep -Milliseconds 800; $f = [System.IO.File]::Open('${p('rm-fail-order', 'd', 'sub', 'b.txt').replace(/'/g, "''")}', 'Open', 'Read', 'None'); Start-Sleep -Seconds 5; $f.Close()`
    ],
    { stdio: 'ignore' }
  )
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const entries = [
    await attempt('rm with a locked file in a sub directory', () =>
      fs.rm(p('rm-fail-order', 'd'), { recursive: true, force: true })
    )
  ]
  record('rm-fail-order', { entries, after: tree(dir) })
  await new Promise((resolve) => ps.once('exit', resolve))
}
{
  const dir = await fresh('rm-misc')
  await fs.writeFile(p('rm-misc', 'file.txt'), 'f')
  await fs.mkdir(p('rm-misc', 'd'))
  await fs.writeFile(p('rm-misc', 'd', 'x'), 'x')
  const entries = [
    await attempt('missing with force', () =>
      fs.rm(p('rm-misc', 'missing'), { recursive: true, force: true })
    ),
    await attempt('file with recursive', () =>
      fs.rm(p('rm-misc', 'file.txt'), { recursive: true, force: true })
    ),
    await attempt('file without force', () => fs.rm(p('rm-misc', 'missing'), { recursive: true }))
  ]
  record('rm-misc', { entries, after: tree(dir) })
}

// ---------------------------------------------------------------- junctions and symlinks
{
  const dir = await fresh('links')
  await fs.mkdir(p('links', 'target'))
  await fs.writeFile(p('links', 'target', 't.txt'), 'T')
  await fs.symlink(p('links', 'target'), p('links', 'junction'), 'junction')
  let fileSymlink = true
  try {
    await fs.symlink(p('links', 'target', 't.txt'), p('links', 'flink'), 'file')
  } catch {
    fileSymlink = false
  }
  let dirSymlink = true
  try {
    await fs.symlink(p('links', 'target'), p('links', 'dlink'), 'dir')
  } catch {
    dirSymlink = false
  }
  const dirents = (await fs.readdir(p('links'), { withFileTypes: true })).map((d) => ({
    name: d.name,
    file: d.isFile(),
    dir: d.isDirectory(),
    link: d.isSymbolicLink()
  }))
  const entries = [
    await attempt('stat junction', async () => {
      const s = await fs.stat(p('links', 'junction'))
      return { dir: s.isDirectory(), link: s.isSymbolicLink() }
    }),
    await attempt('lstat junction', async () => {
      const s = await fs.lstat(p('links', 'junction'))
      return { dir: s.isDirectory(), link: s.isSymbolicLink(), file: s.isFile() }
    }),
    await attempt('readFile junction dir', () => fs.readFile(p('links', 'junction'), 'utf8')),
    await attempt('realpath case', async () => {
      const a = await fs.realpath(p('links', 'TARGET'))
      const b = await fs.realpath(p('links', 'target'))
      return a === b ? 'same' : `different: ${relative(a)} | ${relative(b)}`
    }),
    await attempt('realpath missing', () => fs.realpath(p('links', 'missing'))),
    await attempt('realpath junction', async () =>
      relative(await fs.realpath(p('links', 'junction')))
    ),
    await attempt('unlink junction', () => fs.unlink(p('links', 'junction'))),
    await attempt('rmdir junction', () => fs.rmdir(p('links', 'junction')))
  ]
  record('links', { entries, dirents, fileSymlink, dirSymlink, after: tree(dir) })
}
{
  const dir = await fresh('rm-links')
  await fs.mkdir(p('rm-links', 'outside'))
  await fs.writeFile(p('rm-links', 'outside', 'keep.txt'), 'KEEP')
  await fs.mkdir(p('rm-links', 'd'))
  await fs.writeFile(p('rm-links', 'd', 'a.txt'), 'a')
  await fs.symlink(p('rm-links', 'outside'), p('rm-links', 'd', 'junction'), 'junction')
  let fileSymlink = false
  try {
    await fs.symlink(p('rm-links', 'outside', 'keep.txt'), p('rm-links', 'd', 'flink'), 'file')
    fileSymlink = true
  } catch {
    // Not allowed on this machine: recorded as false.
  }
  const entries = [
    await attempt('rm dir with junction', () =>
      fs.rm(p('rm-links', 'd'), { recursive: true, force: true })
    )
  ]
  record('rm-links', { entries, fileSymlink, after: tree(dir) })
}

// ---------------------------------------------------------------- long paths and odd names
{
  const dir = await fresh('long')
  const deep = p('long', ...Array.from({ length: 40 }, (_, i) => `level-${i}-padding-padding`))
  const longFile = path.join(deep, 'leaf.txt')
  const entries = [
    await attempt('path length', async () => longFile.length),
    await attempt('mkdir recursive long', () => fs.mkdir(deep, { recursive: true })),
    await attempt('writeFile long', () => fs.writeFile(longFile, 'LONG', 'utf8')),
    await attempt('readFile long', () => fs.readFile(longFile, 'utf8')),
    await attempt('stat long', async () => (await fs.stat(longFile)).size),
    await attempt('unlink long', () => fs.unlink(longFile)),
    await attempt('rmdir deep chain', async () => {
      let current = deep
      for (let i = 0; i < 40; i++) {
        await fs.rmdir(current)
        current = path.dirname(current)
      }
      return 'ok'
    })
  ]
  record('long', { entries, after: tree(dir) })
}
{
  const dir = await fresh('names')
  const entries = [
    await attempt('trailing dot', async () => {
      await fs.writeFile(p('names', 'dot.'), 'D', 'utf8')
      return readdirSync(p('names'))
    }),
    await attempt('trailing space', async () => {
      await fs.writeFile(p('names', 'space '), 'S', 'utf8')
      return readdirSync(p('names'))
    }),
    await attempt('stat with trailing dot', async () => {
      await fs.writeFile(p('names', 'plain'), 'P', 'utf8')
      return existsSync(p('names', 'plain.'))
    }),
    await attempt('emoji and chinese', async () => {
      await fs.writeFile(p('names', '😀 中文.txt'), 'U', 'utf8')
      return readdirSync(p('names'))
    }),
    await attempt('rename onto trailing dot', async () => {
      await fs.rename(p('names', '😀 中文.txt'), p('names', 'renamed.'))
      return readdirSync(p('names'))
    })
  ]
  record('names', { entries, after: tree(dir) })
}

// ---------------------------------------------------------------- invalid UTF-8
{
  await fresh('utf8')
  const sequences = [
    [0xff],
    [0x80],
    [0xc0, 0x80],
    [0xc1, 0xbf],
    [0xe0, 0x80, 0x80],
    [0xed, 0xa0, 0x80],
    [0xed, 0xbf, 0xbf],
    [0xf4, 0x90, 0x80, 0x80],
    [0xf0, 0x9f, 0x92],
    [0xf0, 0x9f],
    [0xe2, 0x82],
    [0xe2, 0x28, 0xa1],
    [0xf0, 0x9f, 0x92, 0xa9],
    [0xc2],
    [0xa0, 0xa1],
    [0xf5, 0x80, 0x80, 0x80],
    [0xf8, 0x88, 0x80, 0x80, 0x80],
    [0xfe, 0xfe, 0xff, 0xff],
    [0xef, 0xbf, 0xbe],
    [0xef, 0xb7, 0x90],
    [0xf0, 0x80, 0x80, 0x80],
    [0xf0, 0x9f, 0x92, 0xa9, 0xff, 0xf0],
    [0x41, 0xf0, 0x9f],
    [0xf0, 0x9f, 0x41]
  ]
  const entries = []
  for (const seq of sequences) {
    const file = p('utf8', `s-${entries.length}.bin`)
    await fs.writeFile(file, Buffer.from(seq))
    const text = await fs.readFile(file, 'utf8')
    entries.push({
      seq,
      text,
      units: Array.from(text).map((c) => c.codePointAt(0).toString(16)),
      length: text.length
    })
  }
  record('utf8', { entries })
}

// ---------------------------------------------------------------- exclusively open file
{
  const dir = await fresh('locked')
  const locked = p('locked', 'locked.txt')
  await fs.writeFile(locked, 'LOCKED')
  const unlocked = p('locked', 'copy.txt')
  const ps = startLimited(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$f = [System.IO.File]::Open('${locked.replace(/'/g, "''")}', 'Open', 'ReadWrite', 'None'); ` +
        `Start-Sleep -Seconds 6; $f.Close()`
    ],
    { stdio: 'ignore' }
  )
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const entries = [
    await attempt('readFile', () => fs.readFile(locked, 'utf8')),
    await attempt('writeFile', () => fs.writeFile(locked, 'NEW', 'utf8')),
    await attempt('unlink', () => fs.unlink(locked)),
    await attempt('rename away', () => fs.rename(locked, p('locked', 'moved.txt'))),
    await attempt('copyFile from locked', () => fs.copyFile(locked, unlocked)),
    await attempt('stat locked', async () => (await fs.stat(locked)).size),
    await attempt('rm dir', () => fs.rm(p('locked'), { recursive: true, force: true }))
  ]
  record('locked', { entries, after: tree(dir) })
  await new Promise((resolve) => ps.once('exit', resolve))
}

// ---------------------------------------------------------------- timestamps kept by copyFile
{
  await fresh('copy-time')
  const src = p('copy-time', 'src.txt')
  const dst = p('copy-time', 'dst.txt')
  await fs.writeFile(src, 'X')
  const past = new Date(Date.now() - 3 * 24 * 3600 * 1000)
  await fs.utimes(src, past, past)
  await fs.copyFile(src, dst)
  const s = await fs.stat(src)
  const d = await fs.stat(dst)
  record('copy-time', {
    entries: [
      { label: 'mtime copied', ok: true, value: s.mtimeMs === d.mtimeMs ? 'same' : 'different' }
    ]
  })
}

// ---------------------------------------------------------------- string trim and JSON edges (for the scanner)
{
  const chars = [
    0xfeff, 0x85, 0xa0, 0x1680, 0x2000, 0x200a, 0x200b, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
    0x180e, 0x9, 0xb, 0xc, 0x20, 0x1c, 0x7f, 0x2060
  ]
  const trimmed = chars.map((cp) => ({
    cp: cp.toString(16),
    trimmed: String.fromCharCode(cp).trim().length === 0
  }))
  record('trim', { entries: trimmed })

  const stripBom = legacyFunction('stripBom')
  const resolveQAppStoragePath = legacyFunction('resolveQAppStoragePath', { path })
  const markerName = legacyConstant('BUNDLED_QAPP_MATERIALIZATION_MARKER')
  const markerPathOf = legacyFunction('getBundledQAppMaterializationMarkerPath', {
    path,
    BUNDLED_QAPP_MATERIALIZATION_MARKER: markerName
  })
  const readKeys = legacyFunction(
    'readBundledQAppMaterializationKeys',
    { fs, stripBom },
    { getBundledQAppMaterializationMarkerPath: markerPathOf }
  )

  // `readBundledQAppMaterializationKeys(writableDir)` on a marker file with the text `text`
  // (`null`: there is no such file).
  const legacyKeys = async (text) => {
    await fs.rm(p('marker'), { recursive: true, force: true })
    const writableDir = p('marker', 'writable')
    await fs.mkdir(writableDir, { recursive: true })
    if (text !== null) await fs.writeFile(p('marker', markerName), text, 'utf8')
    return Array.from(await readKeys(writableDir))
  }
  const samples = [
    '{"a":1}',
    '{"a":1,}',
    '{a:1}',
    "{'a':1}",
    '[1,2]',
    '[1,2,]',
    '01',
    '1.',
    '.5',
    '+1',
    '-0',
    '1e999',
    '-1e-999',
    '0x10',
    'NaN',
    'Infinity',
    '"\\x41"',
    '"\\u0041"',
    '"\\uD83D\\uDE00"',
    '"\\uD800"',
    '"\\uD800x"',
    '"\\uD800\\u0041"',
    '"\\uDC00"',
    '"raw \u2028 \u2029"',
    '"tab\there"',
    '"\u0001"',
    '  {"b":1}  ',
    '\n{"b":1}\n',
    '',
    '   ',
    '{"a":1}{"b":2}',
    'true',
    'null',
    '"str"',
    '1e5',
    '1E+2',
    '{"keys":["a","b"]}',
    '{"keys":"a"}',
    '{"keys":[1,"a",null,{"x":1},["y"]]}',
    '{"keys":["a"],"keys":["c"]}',
    '[{"keys":["a"]}]',
    'null',
    '{"keys":[]}',
    null,
    '\uFEFF{"keys":["a"]}',
    '\0\0{"keys":["a"]}',
    '\uFEFF',
    '\0',
    '{"keys":["a","a"]}',
    '{"keys":["a","b","a"]}',
    '{"keys":["a😀","ünï"]}',
    '{"Keys":["a"]}',
    '{"keys":[["a"]]}',
    '{"keys":["\u0000"]}',
    'x{"keys":["a"]}'
  ]
  const entries = []
  for (const text of samples) {
    let ok = true
    try {
      JSON.parse(text ?? '')
    } catch {
      ok = false
    }
    entries.push({ text, ok, keys: await legacyKeys(text) })
  }
  record('json', { entries })

  // `readManifest(baseDir, key, { source: 'builtin' })` of the legacy class on a file with
  // the text `text` (`null`: there is no such file): the two functions it calls.
  const legacySource = (text) => {
    if (text !== null) {
      try {
        const raw = JSON.parse(stripBom(text))
        return normalizeQAppManifest(raw, { name: 'k', appVersion: '1.0.0', source: 'local' })
          .source
      } catch (error) {
        void error
      }
    }
    return buildDefaultQAppManifest('k', '1.0.0', { source: 'builtin' }).source
  }
  const texts = [
    null,
    '{}',
    'null',
    '[]',
    '5',
    '"builtin"',
    'true',
    '{bad',
    '',
    '{"source":"builtin"}',
    '{"source":" builtin "}',
    '{"source":""}',
    '{"source":"  "}',
    '{"source":null}',
    '{"source":5}',
    '{"source":true}',
    '{"source":{}}',
    '{"source":[]}',
    '{"source":[null]}',
    '{"source":["builtin"]}',
    '{"source":[["builtin"]]}',
    '{"source":[null,null]}',
    '{"source":"Builtin"}',
    '{"source":1e999}',
    '{"source":"local","source":"builtin"}',
    '{"source":"builtin","source":"local"}',
    '{"other":1}',
    '\uFEFF{"source":"local"}',
    '\0\0{"source":"local"}',
    ' {"source":"builtin"} '
  ]
  record('source', { entries: texts.map((text) => ({ text, source: legacySource(text) })) })

  // `resolveQAppStoragePath(baseDir, value)` for a key: the key and the base path it answers,
  // or the `Invalid QApp key` it throws.
  const roots = [
    'C:\\qApps',
    'C:\\qApps\\',
    'C:/qApps',
    'C:\\',
    'C:/',
    'c:\\qApps',
    'C:\\ünï\\😀',
    'C:\\a b',
    '\\\\srv\\share\\qApps'
  ]
  const values = [
    '',
    ' ',
    ' a',
    'a ',
    'a',
    'a/b',
    'a\\b',
    'a//b',
    './a',
    'a/.',
    'a/..',
    'a.',
    'a. ',
    'a/.b',
    'a/b.',
    'a /b',
    'C:\\a',
    'C:a',
    '/a',
    '\\a',
    'a:b',
    'a?b',
    'a*b',
    'a"b',
    'a<b',
    'a>b',
    'a|b',
    'a\u0001b',
    'ünï',
    '😀',
    'a😀b',
    '~builtin',
    'a.b',
    '.a',
    '..a',
    '...a',
    'a..',
    'a.b.c',
    'CON',
    'nul.txt',
    'a/b/c',
    'a\\b\\c',
    'a\\/b',
    'Ａ',
    'a\u007fb',
    'a\u0085b',
    'a\u00a0b',
    'a\u2028b',
    '\u2028a',
    'a\u3000',
    'a\ufeffb',
    'a/b c',
    'x.',
    'a\\',
    '\\a',
    'a/\\b',
    '\u001f',
    'a\tb'
  ]
  record('qapp-key', {
    entries: roots.flatMap((baseDir) =>
      values.map((value) => {
        try {
          const { key, basePath } = resolveQAppStoragePath(baseDir, value)
          return { baseDir, value, ok: true, key, basePath }
        } catch (error) {
          if (error.message !== 'Invalid QApp key') throw error
          return { baseDir, value, ok: false }
        }
      })
    )
  })
}

// ---------------------------------------------------------------- sort order of keys
{
  const keys = [
    'b',
    'a',
    'B',
    'A',
    'ä',
    'Z',
    'é',
    '😀',
    '\uE000',
    '中',
    'z',
    '_',
    '~',
    '\uFFFD',
    '\u{10000}',
    '\uFFFF'
  ]
  keys.sort()
  record('sort', {
    entries: keys.map((k) =>
      Array.from(k)
        .map((c) => c.codePointAt(0).toString(16))
        .join(' ')
    )
  })
  record('stringify', {
    entries: [
      JSON.stringify(
        {
          keys: [
            'a"b',
            'c\\d',
            'e\nf',
            '\u0001',
            '\u007f',
            '\u2028',
            '\uD83D\uDE00',
            'ünï',
            'a\tb',
            '\u0000',
            '\u001f',
            '\b\f\r'
          ]
        },
        null,
        2
      ),
      JSON.stringify({ keys: [] }, null, 2)
    ]
  })
}

// The temp root is part of no answer: wherever it shows up it is written as `<root>`, so
// that two runs of the probe leave the same file.
function anonymize(value) {
  if (typeof value === 'string')
    return value.split(root).join('<root>').split(process.cwd()).join('<cwd>')
  if (Array.isArray(value)) return value.map(anonymize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, anonymize(item)]))
  }
  return value
}

await fs.rm(root, { recursive: true, force: true })
await fs.mkdir(path.dirname(output), { recursive: true })
await fs.writeFile(
  output,
  JSON.stringify(
    { node: process.version, platform: process.platform, results: anonymize(results) },
    null,
    2
    // The check of text files takes the replacement character for a damaged file.
  ).replaceAll('\ufffd', '\\ufffd') + '\n',
  'utf8'
)
console.log(`wrote ${output} (${results.length} groups, node ${process.version})`)
