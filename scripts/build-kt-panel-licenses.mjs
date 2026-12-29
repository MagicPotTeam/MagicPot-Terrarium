/**
 * Writes the license texts that have to travel with the KohakuTerrarium panel.
 *
 *   node scripts/build-kt-panel-licenses.mjs <KT source folder> <plugin folder> [--out <folder>]
 *
 * <KT source folder> is the KohakuTerrarium repository with `node_modules` installed for the page
 * and for the extension; <plugin folder> is the built extension (the folder with `dist`). Only
 * files of those two folders and of scripts/licenses/kt-panel are used; nothing is downloaded. To
 * learn which packages are inside, the page is built again into a temporary folder and compared
 * with the plugin, so a plugin that was not built from this source is refused. Run it again
 * whenever the plugin changes.
 *
 * Writes THIRD_PARTY_KT_PANEL.txt and LICENSE.KohakuTerrarium.txt. The same input gives the same
 * bytes.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

export const NOTICES_FILE = 'THIRD_PARTY_KT_PANEL.txt'
export const KT_LICENSE_FILE = 'LICENSE.KohakuTerrarium.txt'
const DEFAULT_OUT = 'packages/runtime-assets/resources/licenses'
const NOT_FOUND = '本机没找到许可原文'
// For packages that are only inside another one's prebuilt file and are not installed: their
// package.json and license files as the npm registry has them, one folder per <name>@<version>.
const KEPT_DIR = fileURLToPath(new URL('./licenses/kt-panel', import.meta.url))

const posix = (value) => value.replaceAll('\\', '/')
// Not localeCompare: the order must not depend on the machine.
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const unique = (values) => [...new Set(values)]
const readText = (file) =>
  fs
    .readFileSync(file, 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
const readJson = (file) => JSON.parse(readText(file))
const frontendOf = (ktDir) => path.join(ktDir, 'src', 'kohakuterrarium-frontend')
const extensionOf = (ktDir) => path.join(ktDir, 'extensions', 'vscode')

function listFiles(root, prefix = '') {
  if (!fs.existsSync(path.join(root, prefix))) return []
  return fs
    .readdirSync(path.join(root, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      return entry.isDirectory() ? listFiles(root, relative) : [relative]
    })
    .sort(byText)
}

// --- notices inside files ---------------------------------------------------------------------

const COPYRIGHT =
  /^(?:Portions\s+(?:are\s+)?)?(?:Copyright\b\s*(?::|\([cC]\)|©|\d{4}|(?!(?:[Nn]otice|[Hh]older|[Oo]wner|[Ll]icense|[Ll]aw|and|or|in|of)\b)[A-Z])|©\s*\d{4}|\([cC]\)\s*\d{4})/
const bare = (line) =>
  line
    .replace(/^[\s*#/!>|-]+/, '')
    .replace(/\s*\*+\/\s*$/, '')
    .trim()

export const copyrightLines = (text) =>
  unique(
    text
      .split('\n')
      .map(bare)
      .filter((line) => COPYRIGHT.test(line))
  )

// In a comment a holder may be named in the middle of a line.
const NAMED =
  /\b[Cc]opyright\b\s*(?:\([cC]\)|©|\d{4}|(?!(?:[Nn]otice|[Hh]older|[Oo]wner|[Ll]icense|[Ll]aw)\b)[A-Z])/

/** Copyright and license statements in the comments of a source file. */
function statementsOf(code) {
  const statements = []
  for (const [comment] of code.matchAll(/\/\*[\s\S]*?\*\//g)) {
    if (!/copyright|@license|SPDX-License|released under|licensed under/i.test(comment)) continue
    for (const line of comment.split('\n').map(bare)) {
      if (
        COPYRIGHT.test(line) ||
        NAMED.test(line) ||
        /(released|licensed) under|SPDX-License|@license/i.test(line)
      )
        statements.push(line)
    }
  }
  // A line comment counts only with a year: code talks about the word too.
  for (const [line] of code.matchAll(/^[ \t]*\/\/.*(?:Copyright|SPDX-License).*\b\d{4}\b.*$/gm))
    statements.push(bare(line))
  return unique(statements.filter(Boolean))
}

const leadingComment = (code) =>
  /^(?:\s*["']use strict["'];?)?((?:\s*(?:\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))+)/
    .exec(code)?.[1]
    .trim() ?? ''

// --- packages ---------------------------------------------------------------------------------

const nameIn = (file) => {
  const parts = posix(file).split('node_modules/').pop().split('/')
  return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
}

function packageDirOf(id, frontend) {
  const clean = posix(id).replace(/^\0/, '').split('?')[0]
  const at = clean.lastIndexOf('node_modules/')
  if (at < 0) return null
  const dir = `${clean.slice(0, at)}node_modules/${nameIn(clean)}`
  return path.resolve(frontend, dir)
}

function addressOf(manifest) {
  const repository =
    typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url
  let url = repository || manifest.homepage || ''
  url = url
    .replace(/^git\+/, '')
    .replace(/^git:\/\//, 'https://')
    .replace(/^ssh:\/\/git@/, 'https://')
    .replace(/^git@github\.com:/, 'https://github.com/')
    .replace(/^github:/, '')
    .replace(/\.git$/, '')
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`
  return url || '包里没写'
}

function licenseName(manifest) {
  const value = manifest.license ?? manifest.licenses
  if (Array.isArray(value)) return value.map((item) => item.type ?? item).join(' / ')
  return value?.type ?? value ?? ''
}

function readPackage(dir) {
  const manifest = readJson(path.join(dir, 'package.json'))
  const named = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => /^(licen[sc]e|copying|notice|third[-_]?party)/i.test(name))
    .filter((name) => !/\.(m?js|cjs|ts|json)$/i.test(name))
    .sort(byText)
  const files = named.map((name) => ({ name, text: readText(path.join(dir, name)).trim() }))
  const isNotice = (file) => /^(notice|third)/i.test(file.name)
  const author = manifest.author?.name ?? manifest.author ?? ''
  let license = licenseName(manifest)
  let texts = files.filter((file) => !isNotice(file))
  if (!license && texts.some((file) => /permission is hereby granted/i.test(file.text)))
    license = 'MIT（package.json 没写，按包里的许可文件）'
  const notes = []
  if (/MPL-2\.0 OR Apache-2\.0/.test(license)) {
    texts = texts.filter((file) => !/mozilla public license/i.test(file.text.slice(0, 400)))
    notes.push('上游给出 MPL-2.0 或 Apache-2.0 二选一，本项目选用 Apache-2.0。')
  }
  return {
    name: manifest.name,
    version: manifest.version,
    license: license || '没查到',
    address: addressOf(manifest),
    author,
    texts,
    notices: files.filter(isNotice),
    // A notice file is printed as it is, so its lines need no second place.
    copyrights: unique(
      files.filter((file) => !isNotice(file)).flatMap((file) => copyrightLines(file.text))
    ),
    statements: [],
    notes
  }
}

/** The installed package of that name, of that version if there is one. */
function installed(modules, name, version) {
  if (!fs.existsSync(modules)) return null
  const candidates = [path.join(modules, name)]
  for (const entry of fs.readdirSync(modules).sort(byText)) {
    const inner = entry.startsWith('@')
      ? fs.readdirSync(path.join(modules, entry)).map((child) => `${entry}/${child}`)
      : [entry]
    for (const owner of inner.sort(byText))
      candidates.push(path.join(modules, owner, 'node_modules', name))
  }
  const found = candidates
    .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
    .map((dir) => ({ dir, version: readJson(path.join(dir, 'package.json')).version }))
  return found.find((item) => item.version === version) ?? found[0] ?? null
}

/** Libraries a prebuilt file carries, as its source map names them. */
function inlinedIn(file) {
  const code = fs.readFileSync(file, 'utf8')
  const named = /sourceMappingURL=([^\s*'"]+)\s*(?:\*\/)?\s*$/.exec(code.slice(-600))?.[1]
  const map = [
    named && !named.startsWith('data:') && path.join(path.dirname(file), named),
    `${file}.map`
  ]
    .filter(Boolean)
    .find((candidate) => fs.existsSync(candidate))
  if (!map) return []
  const { sources = [], sourcesContent = [] } = readJson(map)
  const own = posix(file).includes('node_modules/') ? nameIn(file) : ''
  return sources.flatMap((source, index) => {
    const at = posix(source)
    if (!at.includes('node_modules/') || nameIn(at) === own) return []
    const store = /\.pnpm\/([^/]+)\//.exec(at)?.[1] ?? ''
    const version = /@(\d[^@_]*)(?:_|$)/.exec(store)?.[1] ?? ''
    const header = leadingComment((sourcesContent[index] ?? '').replace(/\r\n?/g, '\n'))
    return [
      {
        name: nameIn(at),
        version,
        header: /licen[cs]e|copyright|permission is hereby/i.test(header) ? header : ''
      }
    ]
  })
}

/** The entry for a library that is known only as part of another one's prebuilt file. */
function inlinedPackage(item, within, modules, keptDir) {
  const note = `打包在 ${within} 的预构建文件里。`
  // Only the very version will do.
  const kept = item.version ? path.join(keptDir, `${item.name}@${item.version}`) : ''
  if (kept && fs.existsSync(path.join(kept, 'package.json'))) {
    const entry = readPackage(kept)
    if (identity(entry) !== identity(item))
      throw new Error(`${posix(path.basename(kept))} holds ${identity(entry)}`)
    const source = '许可文件取自 npm 官网的同一版本，原样保存在 scripts/licenses/kt-panel。'
    return { ...entry, notes: [note, source, ...entry.notes] }
  }
  const local = installed(modules, item.name, item.version)
  if (local) {
    const entry = readPackage(local.dir)
    const same = local.version === item.version || !item.version
    return {
      ...entry,
      version: item.version || entry.version,
      notes: [
        note,
        ...(same ? [] : [`许可文件取自本机的 ${local.version} 版（成品里是 ${item.version}）。`]),
        ...entry.notes
      ]
    }
  }
  const granted = /permission is hereby granted, free of charge/i.test(item.header)
  const saysMit = /MIT License/i.test(item.header)
  return {
    name: item.name,
    version: item.version || '版本没查到',
    license: granted ? 'MIT（文件头的授权文字）' : saysMit ? 'MIT（文件头声明）' : '没查到',
    address: '本机没找到',
    author: '',
    texts: granted ? [{ name: '源码文件头', text: item.header }] : [],
    notices: [],
    copyrights: copyrightLines(item.header),
    statements: [],
    // The words of the header are all there is to show for its license.
    quote: saysMit && !granted ? item.header : '',
    notes: [note]
  }
}

// --- fonts ------------------------------------------------------------------------------------

const WOFF2_TAGS = (
  'cmap,head,hhea,hmtx,maxp,name,OS/2,post,cvt ,fpgm,glyf,loca,prep,CFF ,VORG,EBDT,EBLC,gasp,' +
  'hdmx,kern,LTSH,PCLT,VDMX,vhea,vmtx,BASE,GDEF,GPOS,GSUB,EBSC,JSTF,MATH,CBDT,CBLC,COLR,CPAL,' +
  'SVG ,sbix,acnt,avar,bdat,bloc,bsln,cvar,fdsc,feat,fmtx,fvar,gvar,hsty,just,lcar,mort,morx,' +
  'opbd,prop,trak,Zapf,Silf,Glat,Gloc,Feat,Sill'
).split(',')

function nameTableOf(font) {
  const signature = font.toString('latin1', 0, 4)
  if (signature === 'wOFF') {
    for (let i = 0, at = 44; i < font.readUInt16BE(12); i++, at += 20) {
      if (font.toString('latin1', at, at + 4) !== 'name') continue
      const offset = font.readUInt32BE(at + 4)
      const stored = font.readUInt32BE(at + 8)
      const raw = font.subarray(offset, offset + stored)
      return stored < font.readUInt32BE(at + 12) ? zlib.inflateSync(raw) : raw
    }
    return null
  }
  if (signature === 'wOF2') {
    let at = 48
    const number = () => {
      let value = 0
      for (;;) {
        const byte = font[at++]
        value = value * 128 + (byte & 127)
        if (!(byte & 128)) return value
      }
    }
    const tables = []
    for (let i = 0; i < font.readUInt16BE(12); i++) {
      const flags = font[at++]
      let tag = WOFF2_TAGS[flags & 63]
      if ((flags & 63) === 63) {
        tag = font.toString('latin1', at, at + 4)
        at += 4
      }
      let length = number()
      const version = flags >> 6
      const changed = tag === 'glyf' || tag === 'loca' ? version !== 3 : version !== 0
      if (changed) length = number()
      tables.push([tag, length])
    }
    const data = zlib.brotliDecompressSync(font.subarray(at, at + font.readUInt32BE(20)))
    let offset = 0
    for (const [tag, length] of tables) {
      if (tag === 'name') return data.subarray(offset, offset + length)
      offset += length
    }
    return null
  }
  if (signature !== 'OTTO' && font.readUInt32BE(0) !== 0x00010000) return null
  for (let i = 0, at = 12; i < font.readUInt16BE(4); i++, at += 16) {
    if (font.toString('latin1', at, at + 4) !== 'name') continue
    const offset = font.readUInt32BE(at + 8)
    return font.subarray(offset, offset + font.readUInt32BE(at + 12))
  }
  return null
}

/** The copyright and license a font states about itself. */
export function fontNames(font) {
  const table = nameTableOf(font)
  const found = { copyright: '', license: '' }
  if (!table) return found
  const strings = table.readUInt16BE(4)
  for (let i = 0, at = 6; i < table.readUInt16BE(2); i++, at += 12) {
    const platform = table.readUInt16BE(at)
    const key = { 0: 'copyright', 13: 'license' }[table.readUInt16BE(at + 6)]
    if (!key || found[key]) continue
    const start = strings + table.readUInt16BE(at + 10)
    const raw = Buffer.from(table.subarray(start, start + table.readUInt16BE(at + 8)))
    const wide = platform === 0 || platform === 3
    const text = wide ? raw.swap16().toString('utf16le') : raw.toString('latin1')
    found[key] = text.replace(/\s+/g, ' ').trim()
  }
  return found
}

// --- collecting -------------------------------------------------------------------------------

const identity = (entry) => `${entry.name}@${entry.version}`
const unhashed = (name) => name.replace(/-[\w-]{10}(\.\w+)$/, '$1')

/** Puts together what has to be said about the plugin, from the modules it was built from. */
export function collectNotices({ ktDir, pluginDir, modules, codeInputs, keptDir = KEPT_DIR }) {
  const frontend = frontendOf(ktDir)
  const frontendModules = path.join(frontend, 'node_modules')
  const extension = extensionOf(ktDir)
  const page = path.join(pluginDir, 'dist', 'page')
  const assets = path.join(page, 'assets')

  const byDir = new Map()
  const moduleFiles = []
  const origins = new Map()
  for (const [out, id] of modules) {
    const file = path.resolve(frontend, posix(id).replace(/^\0/, '').split('?')[0])
    if (!origins.has(out)) origins.set(out, [])
    origins.get(out).push(posix(file))
    const dir = packageDirOf(id, frontend)
    if (!dir || !fs.existsSync(path.join(dir, 'package.json'))) continue
    if (!byDir.has(dir)) byDir.set(dir, new Set())
    byDir.get(dir).add(file)
    moduleFiles.push(file)
  }
  for (const input of codeInputs) {
    const dir = packageDirOf(input, extension)
    if (dir && !byDir.has(dir)) byDir.set(dir, new Set())
  }

  const entries = new Map()
  const add = (entry) => {
    const present = entries.get(identity(entry))
    if (!present) return void entries.set(identity(entry), entry)
    present.statements = unique([...present.statements, ...entry.statements])
  }
  for (const [dir, files] of [...byDir].sort(([a], [b]) => byText(posix(a), posix(b)))) {
    const entry = readPackage(dir)
    entry.statements = unique(
      [...files]
        .filter((file) => /\.(m?js|cjs|css)$/.test(file) && fs.existsSync(file))
        .sort(byText)
        .flatMap((file) => statementsOf(readText(file)))
    )
    add(entry)
  }

  const inlined = []
  for (const file of unique(moduleFiles).sort(byText)) {
    if (!/\.(m?js|cjs)$/.test(file) || !fs.existsSync(file)) continue
    for (const item of inlinedIn(file)) inlined.push({ ...item, within: nameIn(file) })
  }
  const elementPlus = path.join(page, 'ext-shared', 'vendor', 'element-plus.mjs')
  if (fs.existsSync(elementPlus)) {
    const source = path.join(frontendModules, 'element-plus', 'dist', 'index.full.min.mjs')
    if (!fs.readFileSync(elementPlus).equals(fs.readFileSync(source)))
      throw new Error('element-plus.mjs of the plugin is not the one of the installed package')
    add(readPackage(path.join(frontendModules, 'element-plus')))
    for (const item of inlinedIn(source)) inlined.push({ ...item, within: 'element-plus' })
  }
  // The first header seen for a library is the one kept.
  inlined.sort((a, b) => byText(identity(a), identity(b)) || Number(!a.header) - Number(!b.header))
  for (const item of inlined) {
    const known = [...entries.values()].some(
      (entry) => entry.name === item.name && (!item.version || entry.version === item.version)
    )
    if (!known) add(inlinedPackage(item, item.within, frontendModules, keptDir))
  }

  const tool = (name, modulesDir) => {
    const local = installed(modulesDir, name)
    if (!local) return
    const entry = readPackage(local.dir)
    entry.notes.push('构建工具，它生成的少量代码或样式在成品里。')
    add(entry)
  }
  for (const name of ['vite', 'rolldown', '@vitejs/plugin-vue', '@unocss/preset-wind'])
    tool(name, frontendModules)
  tool('esbuild', path.join(extension, 'node_modules'))

  const styles = listFiles(assets)
    .filter((name) => name.endsWith('.css'))
    .map((name) => readText(path.join(assets, name)))
    .join('\n')
  const iconSets = path.join(frontendModules, '@iconify-json')
  for (const set of fs.existsSync(iconSets) ? fs.readdirSync(iconSets).sort(byText) : []) {
    if (!styles.includes(`.i-${set}-`)) continue
    const entry = readPackage(path.join(iconSets, set))
    entry.notes.push('页面样式里的图标取自这一套。')
    add(entry)
  }

  const oflFonts = new Map()
  const unknownFonts = []
  for (const name of listFiles(assets).filter((file) => /\.(ttf|otf|woff2?)$/.test(file))) {
    const { copyright, license } = fontNames(fs.readFileSync(path.join(assets, name)))
    const from = (origins.get(`assets/${name}`) ?? []).find((file) =>
      file.includes('node_modules/')
    )
    const owner = from && [...entries.values()].find((entry) => entry.name === nameIn(from))
    const family = unhashed(name).split(/[_.-]/)[0]
    if (/open font license/i.test(license)) {
      if (!oflFonts.has(family))
        oflFonts.set(family, { family, copyrights: [], reserved: [], files: 0 })
      const font = oflFonts.get(family)
      font.copyrights = unique([...font.copyrights, copyright]).sort(byText)
      // The OFL forbids a changed font these names; they belong to the copyright statement.
      const names = [...license.matchAll(/Reserved Font Names? ["']?([\w-]+)/g)].map(([, it]) => it)
      font.reserved = unique([...font.reserved, ...names]).sort(byText)
      font.files += 1
    } else if (!owner || !/OFL/.test(owner.license)) {
      unknownFonts.push({ file: unhashed(name), from: owner ? identity(owner) : '来源没查到' })
    }
  }

  const elk = [...entries.values()].filter((entry) => entry.name === 'elkjs')
  const elkOutputs = [...origins]
    .filter(([, files]) => files.some((file) => file.includes('node_modules/elkjs/')))
    .map(([out]) => path.join(page, out))
    .filter((file) => fs.existsSync(file))
  const elkStripped =
    elkOutputs.length > 0 &&
    elkOutputs.every((file) => !/Copyright|SPDX-License|eclipse\.org\/legal/.test(readText(file)))

  const published = new Set(listFiles(path.join(frontend, 'public')))
  const picture = /\.(webp|png|jpe?g|gif|svg|ico|zip)$/i
  const fromPackage = (name) =>
    (origins.get(name) ?? []).some((file) => file.includes('node_modules/'))
  const pictures = [
    ...listFiles(page).filter((name) => published.has(name) || !fromPackage(name)),
    ...listFiles(path.join(pluginDir, 'media'))
  ].filter((name) => picture.test(name))

  const inter = installed(frontendModules, '@fontsource-variable/inter')
  const oflFile = inter ? readText(path.join(inter.dir, 'LICENSE')) : ''
  const oflStart = oflFile.indexOf('This Font Software is licensed under')
  return {
    plugin: readJson(path.join(pluginDir, 'package.json')).version,
    entries: [...entries.values()].sort((a, b) => byText(identity(a), identity(b))),
    oflFonts: [...oflFonts.values()],
    oflText: oflStart < 0 ? '' : oflFile.slice(oflStart).trim(),
    unknownFonts,
    elk: elk.length
      ? {
          versions: elk.map((entry) => entry.version),
          address: elk[0].address,
          stripped: elkStripped
        }
      : null,
    pictures: pictures.length
  }
}

// --- writing ----------------------------------------------------------------------------------

/** Two license files are the same text when only their copyright lines and titles differ. */
const sameAs = (text) =>
  text
    .split('\n')
    .map(bare)
    .filter((line) => !COPYRIGHT.test(line))
    .filter((line) => !/^(the )?(mit|isc)( license)?( \((mit|isc)\))?:?$/i.test(line))
    .filter((line) => !/^all rights reserved\.?$/i.test(line))
    .join(' ')
    .replace(/[“”"'`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()

const rule = '='.repeat(78)

export function renderNotices(data, check) {
  const groups = []
  const byKey = new Map()
  // A notice is only shared with one that is the same to the letter: its names must stay.
  const reference = (text, user, exact = false) => {
    const key = exact ? `exact:${text}` : sameAs(text)
    if (!byKey.has(key)) {
      byKey.set(key, groups.length)
      groups.push({ text, exact, users: [] })
    }
    groups[byKey.get(key)].users.push(user)
    return `[${byKey.get(key) + 1}]`
  }
  const apache = data.entries
    .flatMap((entry) => entry.texts)
    .find((file) => /apache license/i.test(file.text) && /terms and conditions/i.test(file.text))

  const missing = []
  const components = data.entries.map((entry) => {
    const user = `${entry.name} ${entry.version}`
    const lines = [user, `  许可: ${entry.license}`, `  地址: ${entry.address}`]
    // Some license files name nobody; the holder then stands in the comments of the code.
    const copyrights = entry.copyrights.length
      ? entry.copyrights
      : entry.statements.filter((line) => COPYRIGHT.test(line) || /\(c\)|©/i.test(line))
    if (copyrights.length) lines.push(...copyrights.map((line) => `  版权: ${line}`))
    else {
      const author = entry.author ? `（package.json 的 author：${entry.author}）` : ''
      lines.push(`  版权: 包内没有版权行${author}`)
    }
    lines.push(...entry.notes.map((note) => `  说明: ${note}`))
    lines.push(
      ...entry.statements
        .filter((line) => !copyrights.includes(line))
        .map((line) => `  文件内声明: ${line}`)
    )
    if (entry.quote)
      lines.push('  文件头原话:', ...entry.quote.split('\n').map((line) => `    ${line}`))
    // Code under Apache-2.0 that a package of another license carries needs that text too.
    const carried = entry.statements.some((line) => /apache license/i.test(line))
    if (carried && apache && !/Apache/.test(entry.license))
      lines.push(`  另含 Apache-2.0 授权的代码，条文: ${reference(apache.text, user)}`)
    let texts = entry.texts
    if (!texts.length && entry.license === 'Apache-2.0' && apache) {
      lines.push('  说明: 包里没带许可文件，Apache-2.0 条文取自本机另一个包。')
      texts = [apache]
    }
    if (texts.length)
      lines.push(`  原文: ${texts.map((file) => reference(file.text, user)).join(' ')}`)
    else {
      lines.push(`  原文: ${NOT_FOUND}`)
      missing.push(`${user}：${entry.license === '没查到' ? '许可也没查到' : entry.license}`)
    }
    for (const notice of entry.notices)
      lines.push(`  随附声明: ${notice.name} ${reference(notice.text, user, true)}`)
    return lines.join('\n')
  })

  const fonts = data.oflFonts.map((font) => {
    const user = `${font.family} 字体（${font.files} 个文件）`
    return [
      user,
      '  许可: SIL Open Font License 1.1（字体文件自带的元数据）',
      ...font.copyrights.map((line) => `  版权: ${line}`),
      ...(font.reserved.length ? [`  保留字体名: ${font.reserved.join('、')}`] : []),
      `  原文: ${data.oflText ? reference(data.oflText, user) : NOT_FOUND}`
    ].join('\n')
  })
  for (const font of data.unknownFonts)
    missing.push(`${font.file}（图标或字体文件，来自 ${font.from}）：字体里没写许可`)
  if (data.pictures)
    missing.push(`KohakuTerrarium 仓库自带的图片（${data.pictures} 个文件）：没有单独的许可说明`)

  const special = []
  if (data.elk) {
    const versions = data.elk.versions.join('、')
    special.push(
      [
        `elkjs ${versions}（Eclipse Public License 2.0，原文见组件一览里的编号）`,
        `  源码按 EPL-2.0 提供，可从官方仓库取得：${data.elk.address}（版本 ${versions}）。`,
        ...(data.elk.stripped
          ? [
              '  成品里的 elk 文件没有版权和许可声明，这是 KohakuTerrarium 打包造成的；',
              '  MagicPot 没有修改这些文件。版权和许可见本文件。'
            ]
          : ['  MagicPot 没有修改这些文件。'])
      ].join('\n')
    )
  }
  special.push(
    'DOMPurify（含其他包内嵌的副本）：上游给出 MPL-2.0 或 Apache-2.0 二选一，本项目选用 Apache-2.0。'
  )

  const texts = groups.map((group, index) => {
    // A shared text is printed without the copyright lines, which stand with each component.
    const body =
      group.users.length > 1 && !group.exact
        ? group.text
            .split('\n')
            .filter((line) => !COPYRIGHT.test(bare(line)))
            .join('\n')
        : group.text
    return [`[${index + 1}] 用于：${unique(group.users).join('、')}`, '', body.trim()].join('\n')
  })

  const checked = check
    ? [
        `核对：页面文件 ${check.same}/${check.total} 与源码重建结果逐字节相同` +
          `${check.differs.length ? `（不同的：${check.differs.join('、')}）` : ''}。`
      ]
    : []
  return (
    [
      'KohakuTerrarium 面板：第三方许可原文',
      rule,
      `适用于 KohakuTerrarium VS Code 扩展 ${data.plugin}。`,
      '本文件由 scripts/build-kt-panel-licenses.mjs 根据本机已有的文件生成，请勿手改。',
      `KohakuTerrarium 自己的许可全文在同目录的 ${KT_LICENSE_FILE}。`,
      ...checked,
      '',
      rule,
      '一、需要单独说明的',
      rule,
      special.join('\n\n'),
      '',
      `${NOT_FOUND}的：`,
      ...missing.map((item) => `  - ${item}`),
      '',
      rule,
      '二、组件一览',
      rule,
      [...components, ...fonts].join('\n\n'),
      '',
      rule,
      '三、许可原文和随附声明',
      rule,
      texts.join(`\n\n${'-'.repeat(78)}\n\n`)
    ].join('\n') + '\n'
  )
}

// --- building again ---------------------------------------------------------------------------

/** Refuses a plugin whose scripts, styles, fonts or pictures the source does not give back. */
export function compareBuild({ pluginDir, pageDir, code }) {
  const differs = []
  const wrong = []
  const page = path.join(pluginDir, 'dist', 'page')
  const files = listFiles(page)
  for (const name of files) {
    const built = path.join(pageDir, name)
    const there = fs.existsSync(built)
    if (there && fs.readFileSync(path.join(page, name)).equals(fs.readFileSync(built))) continue
    // Only the layout of a hand-written page may differ between builds.
    if (there && name.endsWith('.html')) differs.push(name)
    else wrong.push(name)
  }
  for (const [name, text] of Object.entries(code)) {
    if (fs.readFileSync(path.join(pluginDir, 'dist', name), 'utf8') !== text) wrong.push(name)
  }
  if (wrong.length)
    throw new Error(
      `The plugin was not built from this source: ${wrong.slice(0, 8).join(', ')} (${wrong.length})`
    )
  return { same: files.length - differs.length, total: files.length, differs }
}

const RECORDER = (config) => `import fs from 'node:fs'
import base from ${JSON.stringify(config)}

const rows = []
const record = () => ({
  name: 'kt-licenses-record',
  generateBundle(_options, bundle) {
    for (const item of Object.values(bundle)) {
      const ids = item.type === 'chunk' ? Object.keys(item.modules) : (item.originalFileNames ?? [])
      for (const id of ids) rows.push([item.fileName, id])
    }
    fs.writeFileSync(process.env.KT_LICENSE_MODULES, JSON.stringify(rows))
  }
})
export default {
  ...base,
  plugins: [...base.plugins, record()],
  worker: { ...base.worker, plugins: () => [record()] }
}
`

function run(args, cwd, env) {
  const result = spawnSync(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  })
  if (result.status !== 0)
    throw new Error(`Build failed: ${`${result.stdout}${result.stderr}`.slice(-2000)}`)
}

/** Builds the plugin again, as its own build script does, and notes what went into it. */
async function buildAgain(ktDir, work) {
  const frontend = frontendOf(ktDir)
  const extension = extensionOf(ktDir)
  const config = path.join(work, 'record.config.mjs')
  const record = path.join(work, 'modules.json')
  const pageDir = path.join(work, 'page')
  fs.writeFileSync(config, RECORDER(pathToFileURL(path.join(frontend, 'vite.config.js')).href))
  const vite = path.join(frontend, 'node_modules', 'vite', 'bin', 'vite.js')
  const options = ['--configLoader', 'native', '--base', './', '--emptyOutDir']
  run([vite, 'build', ...options, '--outDir', pageDir, '--config', config], frontend, {
    KT_LICENSE_MODULES: record
  })
  run([path.join(frontend, 'scripts', 'fix-surrogate-escapes.mjs'), pageDir], frontend)

  const esbuild = createRequire(path.join(extension, 'package.json'))('esbuild')
  const version = /^version = "([^"]+)"/m.exec(readText(path.join(ktDir, 'pyproject.toml')))[1]
  const builds = {
    'extension.cjs': {
      entryPoints: ['src/extension.cjs'],
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      external: ['vscode'],
      define: { KT_MADE: JSON.stringify(version) },
      sourcemap: true
    },
    'bridge.js': { entryPoints: ['src/bridge/index.mjs'], format: 'iife', target: 'chrome120' }
  }
  const code = {}
  const codeInputs = []
  for (const [name, settings] of Object.entries(builds)) {
    const result = await esbuild.build({
      ...settings,
      absWorkingDir: extension,
      outfile: `dist/${name}`,
      bundle: true,
      write: false,
      metafile: true,
      logLevel: 'silent'
    })
    code[name] = result.outputFiles.find((file) => file.path.endsWith(name)).text
    codeInputs.push(...Object.keys(result.metafile.inputs))
  }
  return { modules: readJson(record), codeInputs, code, pageDir }
}

export async function buildKtPanelLicenses({ ktDir, pluginDir, outDir }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-licenses-'))
  try {
    const { modules, codeInputs, code, pageDir } = await buildAgain(ktDir, work)
    const check = compareBuild({ pluginDir, pageDir, code })
    const data = collectNotices({ ktDir, pluginDir, modules, codeInputs })
    const notices = renderNotices(data, check)
    for (const folder of [ktDir, pluginDir, work].map(posix))
      if (posix(notices).includes(folder))
        throw new Error(`The notices name a folder of this machine: ${folder}`)
    fs.mkdirSync(outDir, { recursive: true })
    fs.writeFileSync(path.join(outDir, NOTICES_FILE), notices)
    fs.writeFileSync(path.join(outDir, KT_LICENSE_FILE), readText(path.join(pluginDir, 'LICENSE')))
    return { check, components: data.entries.length, bytes: Buffer.byteLength(notices) }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isEntry) {
  const args = process.argv.slice(2)
  const at = args.indexOf('--out')
  const outDir = at < 0 ? DEFAULT_OUT : args.splice(at, 2)[1]
  const [ktDir, pluginDir] = args
  if (!ktDir || !pluginDir || !outDir) {
    console.error(
      'Usage: node scripts/build-kt-panel-licenses.mjs <KT source> <plugin> [--out <folder>]'
    )
    process.exit(2)
  }
  buildKtPanelLicenses({
    ktDir: path.resolve(ktDir),
    pluginDir: path.resolve(pluginDir),
    outDir: path.resolve(outDir)
  }).then(
    ({ check, components, bytes }) =>
      console.log(
        `${NOTICES_FILE}: ${components} components, ${bytes} bytes; ${check.same}/${check.total} page files identical`
      ),
    (error) => {
      console.error(error.message)
      process.exit(1)
    }
  )
}
