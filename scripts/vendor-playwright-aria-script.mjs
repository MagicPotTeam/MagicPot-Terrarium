#!/usr/bin/env node
/**
 * Vendor the Playwright injected-script source that contains `ariaSnapshot` from the locally
 * installed playwright-core (`lib/coreBundle.js`), and write a deterministic TypeScript module
 * plus a NOTICE file with Playwright's LICENSE and NOTICE texts.
 *
 * Source literal: single-quoted `source4 = '...'` inside `init_injectedScriptSource` in
 * `node_modules/playwright-core/lib/coreBundle.js`. The literal is decoded with JavaScript string
 * semantics by a small scanner/decoder below (no eval / no vm in this script).
 *
 * Generated files (byte-identical on every run for the same playwright-core version):
 * - packages/app/src/main/api/agentThreadBrowserAriaScript.generated.ts
 * - packages/app/src/main/api/agentThreadBrowserAriaScript.NOTICE.md
 *
 * Usage: node scripts/vendor-playwright-aria-script.mjs
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
const SOURCE_FILE_REL = 'node_modules/playwright-core/lib/coreBundle.js'
const PACKAGE_JSON_REL = 'node_modules/playwright-core/package.json'
const OUTPUT_TS_REL = 'packages/app/src/main/api/agentThreadBrowserAriaScript.generated.ts'
const OUTPUT_NOTICE_REL = 'packages/app/src/main/api/agentThreadBrowserAriaScript.NOTICE.md'

class AriaScriptVendorError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AriaScriptVendorError'
  }
}

const SIMPLE_ESCAPES = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  0: '\0',
  "'": "'",
  '"': '"',
  '\\': '\\'
}

/**
 * Decode a single-quoted JavaScript string literal starting at `quoteIndex` in `source`.
 * Handles the escapes JavaScript accepts in a string literal (\\, \', \", \n, \r, \t, \b, \f,
 * \v, \0, \xHH, \uHHHH, \u{H...}, line continuations). Returns the decoded value and the index
 * just past the closing quote.
 */
export function decodeSingleQuotedJsLiteral(source, quoteIndex) {
  if (source[quoteIndex] !== "'")
    throw new AriaScriptVendorError('literal does not start with quote')
  let out = ''
  let i = quoteIndex + 1
  while (i < source.length) {
    const ch = source[i]
    if (ch === "'") return { value: out, end: i + 1 }
    if (ch !== '\\') {
      out += ch
      i += 1
      continue
    }
    const next = source[i + 1]
    if (next === undefined) throw new AriaScriptVendorError('unterminated escape at end of file')
    if (next === '\n') {
      i += 2
      continue
    }
    if (next === '\r') {
      i += source[i + 2] === '\n' ? 3 : 2
      continue
    }
    if (next === 'x') {
      const hex = source.slice(i + 2, i + 4)
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new AriaScriptVendorError('bad \\x escape')
      out += String.fromCharCode(Number.parseInt(hex, 16))
      i += 4
      continue
    }
    if (next === 'u') {
      if (source[i + 2] === '{') {
        const close = source.indexOf('}', i + 3)
        if (close < 0) throw new AriaScriptVendorError('unterminated \\u{} escape')
        const hex = source.slice(i + 3, close)
        if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) throw new AriaScriptVendorError('bad \\u{} escape')
        const codePoint = Number.parseInt(hex, 16)
        if (codePoint > 0x10ffff) throw new AriaScriptVendorError('\\u{} escape out of range')
        out += String.fromCodePoint(codePoint)
        i = close + 1
        continue
      }
      const hex = source.slice(i + 2, i + 6)
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new AriaScriptVendorError('bad \\u escape')
      out += String.fromCharCode(Number.parseInt(hex, 16))
      i += 6
      continue
    }
    if (next === '8' || next === '9') {
      // Not a valid escape in strict mode; keep literal char like a JS string literal would.
      out += next
      i += 2
      continue
    }
    if (Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, next)) {
      out += SIMPLE_ESCAPES[next]
      i += 2
      continue
    }
    // JS non-escape character (e.g. \q): the backslash is dropped and the char is kept.
    out += next
    i += 2
  }
  throw new AriaScriptVendorError('unterminated single-quoted literal')
}

export function extractPlaywrightAriaScript(options = {}) {
  const rootDir = options.rootDir ?? REPO_ROOT
  const bundlePath = options.bundlePath ?? path.join(rootDir, SOURCE_FILE_REL)
  const packageJsonPath = options.packageJsonPath ?? path.join(rootDir, PACKAGE_JSON_REL)
  const source = fs.readFileSync(bundlePath, 'utf8')
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
  const version = typeof packageJson.version === 'string' ? packageJson.version : null
  if (!version) throw new AriaScriptVendorError('playwright-core package.json has no version')
  const initPos = source.indexOf('init_injectedScriptSource')
  if (initPos < 0)
    throw new AriaScriptVendorError('init_injectedScriptSource not found in coreBundle.js')
  const assignPos = source.indexOf('source4 = ', initPos)
  if (assignPos < 0)
    throw new AriaScriptVendorError('source4 assignment not found after init_injectedScriptSource')
  const quoteIndex = source.indexOf("'", assignPos)
  if (quoteIndex < 0) throw new AriaScriptVendorError('single-quoted source4 literal not found')
  const decoded = decodeSingleQuotedJsLiteral(source, quoteIndex)
  const script = decoded.value
  for (const marker of [
    'module.exports = __toCommonJS(injectedScript_exports)',
    'ariaSnapshotWithRefs(node, options) {',
    'function renderAriaTree',
    'refPrefix: this._frameSeq && options.mode === "ai" ? "f" + this._frameSeq : ""'
  ]) {
    if (!script.includes(marker)) {
      throw new AriaScriptVendorError(`decoded source is missing expected marker: ${marker}`)
    }
  }
  const scriptBytes = Buffer.from(script, 'utf8')
  let sourceLine = 1
  for (let index = 0; index < quoteIndex; index += 1) if (source[index] === '\n') sourceLine += 1
  return {
    playwrightCoreVersion: version,
    sourceFile: SOURCE_FILE_REL,
    sourceOffset: Buffer.byteLength(source.slice(0, quoteIndex), 'utf8'),
    sourceOffsetChar: quoteIndex,
    sourceLine,
    literalEndByte: Buffer.byteLength(source.slice(0, decoded.end), 'utf8'),
    sha256: createHash('sha256').update(scriptBytes).digest('hex'),
    bytes: scriptBytes.length,
    script,
    bundlePath,
    packageJsonPath
  }
}

const encodeSingleQuotedLiteral = (text) =>
  `'${text
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')}'`

const renderGeneratedTs = (info) => {
  const header = [
    '/**',
    ' * Generated by scripts/vendor-playwright-aria-script.mjs — DO NOT EDIT BY HAND.',
    ' *',
    ` * Playwright injected script source (aria snapshot generator), vendored verbatim from`,
    ` * playwright-core@${info.playwrightCoreVersion} \`${info.sourceFile}\` — the single-quoted`,
    ` * \`source4 = '...'\` literal at byte offset ${info.sourceOffset} (inside`,
    ' * `init_injectedScriptSource`). Decoded with JavaScript string-literal semantics; the',
    ' * generated string is the decoded source, never evaluated in MAIN.',
    ' *',
    ' * Copyright (c) Microsoft Corporation.',
    ` * Licensed under the Apache License, Version 2.0. See ${path.basename(OUTPUT_NOTICE_REL)}`,
    ' * in this directory for the upstream NOTICE and LICENSE texts.',
    ' */',
    'export const PLAYWRIGHT_ARIA_SCRIPT_METADATA = {',
    `  playwrightCoreVersion: '${info.playwrightCoreVersion}',`,
    `  sourceFile: '${info.sourceFile}',`,
    `  sourceOffset: ${info.sourceOffset},`,
    `  sha256: '${info.sha256}',`,
    `  bytes: ${info.bytes}`,
    '} as const',
    '',
    'export const PLAYWRIGHT_ARIA_SCRIPT =',
    `  ${encodeSingleQuotedLiteral(info.script)}`,
    ''
  ]
  return header.join('\n')
}

const renderNotice = (info, licenseText, noticeText) => {
  return [
    '# NOTICE — vendored Playwright aria snapshot script',
    '',
    `This directory contains generated code derived from Playwright:`,
    '',
    `- Package: playwright-core@${info.playwrightCoreVersion}`,
    `- Source file: \`${info.sourceFile}\``,
    `- Source literal: \`source4 = '...'\` at UTF-8 byte offset ${info.sourceOffset} (line ${info.sourceLine}), inside \`init_injectedScriptSource\``,
    `- Decoded script size: ${info.bytes} bytes (${info.bytes} characters, ASCII)`,
    `- Decoded script SHA-256: \`${info.sha256}\``,
    `- Generated files: \`${path.basename(OUTPUT_TS_REL)}\` and this NOTICE`,
    '',
    'The decoded source is vendored verbatim as a TypeScript string constant; it is not modified.',
    'Playwright is Copyright (c) Microsoft Corporation and licensed under the Apache License,',
    'Version 2.0. The upstream NOTICE and LICENSE texts follow verbatim.',
    '',
    '---',
    '',
    '## Upstream NOTICE',
    '',
    noticeText.replace(/\s+$/, ''),
    '',
    '---',
    '',
    '## Upstream LICENSE (Apache License 2.0)',
    '',
    licenseText.replace(/\s+$/, ''),
    ''
  ].join('\n')
}

export function vendorPlaywrightAriaScript(options = {}) {
  const rootDir = options.rootDir ?? REPO_ROOT
  const info = extractPlaywrightAriaScript(options)
  const playwrightDir = path.join(rootDir, 'node_modules/playwright-core')
  const licensePath = options.licensePath ?? path.join(playwrightDir, 'LICENSE')
  const noticePath = options.noticePath ?? path.join(playwrightDir, 'NOTICE')
  const licenseText = fs.readFileSync(licensePath, 'utf8')
  const noticeText = fs.readFileSync(noticePath, 'utf8')
  const tsPath = options.outputTsPath ?? path.join(rootDir, OUTPUT_TS_REL)
  const noticeOutPath = options.outputNoticePath ?? path.join(rootDir, OUTPUT_NOTICE_REL)
  const tsContent = renderGeneratedTs(info)
  const noticeContent = renderNotice(info, licenseText, noticeText)
  if (options.write !== false) {
    fs.mkdirSync(path.dirname(tsPath), { recursive: true })
    fs.writeFileSync(tsPath, tsContent, 'utf8')
    fs.writeFileSync(noticeOutPath, noticeContent, 'utf8')
  }
  return {
    metadata: {
      playwrightCoreVersion: info.playwrightCoreVersion,
      sourceOffset: info.sourceOffset,
      sourceOffsetChar: info.sourceOffsetChar,
      literalEndByte: info.literalEndByte,
      sha256: info.sha256,
      bytes: info.bytes
    },
    tsPath,
    noticeOutPath,
    tsContent,
    noticeContent,
    tsBytes: Buffer.byteLength(tsContent, 'utf8')
  }
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  try {
    const check = process.argv.includes('--check')
    const result = vendorPlaywrightAriaScript({ write: !check })
    const tsSha256 = createHash('sha256').update(result.tsContent, 'utf8').digest('hex')
    const noticeSha256 = createHash('sha256').update(result.noticeContent, 'utf8').digest('hex')
    let checkResult = null
    if (check) {
      const tsMatches =
        fs.existsSync(result.tsPath) && fs.readFileSync(result.tsPath, 'utf8') === result.tsContent
      const noticeMatches =
        fs.existsSync(result.noticeOutPath) &&
        fs.readFileSync(result.noticeOutPath, 'utf8') === result.noticeContent
      checkResult = { matchesExisting: tsMatches && noticeMatches, tsMatches, noticeMatches }
      if (!checkResult.matchesExisting) process.exitCode = 1
    }
    process.stdout.write(
      JSON.stringify(
        {
          metadata: result.metadata,
          generatedTs: path.relative(REPO_ROOT, result.tsPath).replaceAll('\\', '/'),
          generatedTsBytes: result.tsBytes,
          generatedTsSha256: tsSha256,
          notice: path.relative(REPO_ROOT, result.noticeOutPath).replaceAll('\\', '/'),
          noticeBytes: Buffer.byteLength(result.noticeContent, 'utf8'),
          noticeSha256,
          ...(checkResult === null ? {} : { check: checkResult })
        },
        null,
        2
      ) + '\n'
    )
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.stack || error.message : String(error)}\n`
    )
    process.exitCode = 1
  }
}
