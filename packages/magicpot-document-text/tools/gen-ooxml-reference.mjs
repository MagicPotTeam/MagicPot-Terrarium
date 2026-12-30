// Generates tests/data/ooxml-reference.json: what the LEGACY wire answers for a broad set of
// Office packages (the legacy `extractOoxmlText`, serialized by `serializeDocumentTextResult`).
//   node --no-warnings --import ./tools/ts-loader.mjs tools/gen-ooxml-reference.mjs
import { writeFileSync } from 'node:fs'
import { extractOoxmlText } from '../../app/src/main/agentLocalFiles/documents/ooxmlTextExtractor.ts'
import { serializeDocumentTextResult } from '../../app/src/main/agentLocalFiles/documents/documentWorkerWire.ts'
import { DOCUMENT_TEXT_PROTOCOL } from '../../app/src/main/agentLocalFiles/documents/documentSchema.ts'
import { makeZip } from '../../app/src/main/agentLocalFiles/documents/__fixtures__/documentFixtures.ts'
import { officeFixtures } from '../../app/src/main/agentLocalFiles/documents/__fixtures__/officeFixtures.ts'
import { packBytes, packString } from './compress.mjs'
import { build } from './zip-builder.mjs'

const JOB_ID = '0123456789abcdef0123456789abcdef'
const types = 'http://schemas.openxmlformats.org/package/2006/content-types'
const opc = 'http://schemas.openxmlformats.org/package/2006/relationships'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const sheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const presentation = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const wordDrawing = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const picture = 'http://schemas.openxmlformats.org/drawingml/2006/picture'
const MIME = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
  worksheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
  sharedStrings: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml',
  slide: 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml',
  relationships: 'application/vnd.openxmlformats-package.relationships+xml'
}
const MAIN = { docx: 'word/document.xml', xlsx: 'xl/workbook.xml', pptx: 'ppt/presentation.xml' }
const relationships = (content) => `<Relationships xmlns="${opc}">${content}</Relationships>`
const relation = (id, type, target, extra = '') =>
  `<Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"${extra}/>`
const contentTypes = (overrides, defaults = [['rels', MIME.relationships], ['xml', 'application/xml']]) =>
  `<Types xmlns="${types}">${defaults.map(([ext, type]) => `<Default Extension="${ext}" ContentType="${type}"/>`).join('')}${overrides
    .map(([part, type]) => `<Override PartName="/${part}" ContentType="${type}"/>`)
    .join('')}</Types>`

function docxPackage(body, { mainPart = MAIN.docx, overrides = [], rels = relation('main', 'officeDocument', mainPart), extra = [], compression = 'store' } = {}) {
  const entries = [
    { name: '[Content_Types].xml', data: contentTypes([[mainPart, MIME.docx], ...overrides]) },
    { name: '_rels/.rels', data: relationships(rels) },
    { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${body}</w:body></w:document>` },
    ...extra
  ]
  return makeZip(entries.map((entry) => ({ compression, ...entry })))
}
const p = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
const cell = (text) => `<w:tc>${p(text)}</w:tc>`
const run = (text) => `<w:r><w:t>${text}</w:t></w:r>`
const table = (...rows) => `<w:tbl>${rows.map((cells) => `<w:tr>${(Array.isArray(cells) ? cells : [cells]).join('')}</w:tr>`).join('')}</w:tbl>`

function xlsxPackage({ sheets = [['sheet1', worksheet('B3', 'MAGICPOT-XLSX-UNIQUE-SHEET-ONE')]], sharedStrings = null, workbook = null, overrides = [], compression = 'store', extra = [] } = {}) {
  const relsContent = sheets.map(([id], index) => relation(id, 'worksheet', `worksheets/sheet${index + 1}.xml`)).join('')
    + (sharedStrings ? relation('shared', 'sharedStrings', 'sharedStrings.xml') : '')
  const entries = [
    { name: '[Content_Types].xml', data: contentTypes([[MAIN.xlsx, MIME.xlsx], ...sheets.map((_, index) => [`xl/worksheets/sheet${index + 1}.xml`, MIME.worksheet]), ...(sharedStrings ? [['xl/sharedStrings.xml', MIME.sharedStrings]] : []), ...overrides]) },
    { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.xlsx)) },
    {
      name: MAIN.xlsx,
      data:
        workbook ??
        `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets>${sheets
          .map(([id], index) => `<sheet name="Sheet${index + 1}" sheetId="${index + 1}" r:id="${id}"/>`)
          .join('')}</sheets></workbook>`
    },
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(relsContent) },
    ...sheets.map(([id, data], index) => ({ name: `xl/worksheets/sheet${index + 1}.xml`, data })),
    ...(sharedStrings ? [{ name: 'xl/sharedStrings.xml', data: sharedStrings }] : []),
    ...extra
  ]
  return makeZip(entries.map((entry) => ({ compression, ...entry })))
}
function worksheet(...rows) {
  return `<worksheet xmlns="${sheet}"><sheetData>${rows
    .map((cells, index) => `<row r="${index + 1}">${cells}</row>`)
    .join('')}</sheetData></worksheet>`
}
const c = (ref, body, type = '') => `<c r="${ref}"${type ? ` t="${type}"` : ''}>${body}</c>`
const inline = (text) => `<is><t>${text}</t></is>`
const v = (text) => `<v>${text}</v>`
const sst = (...items) => `<sst xmlns="${sheet}" count="${items.length}" uniqueCount="${items.length}">${items
  .map((text) => `<si><t>${text}</t></si>`)
  .join('')}</sst>`

function pptxPackage({ slides = [slide('MAGICPOT-PPTX-UNIQUE-SLIDE-ONE')], presentation = null, overrides = [], compression = 'store', extra = [] } = {}) {
  const ids = slides.map((_, index) => 256 + index * 13)
  const relsContent = slides.map((_, index) => relation(`slide${index + 1}`, 'slide', `slides/slide${index + 1}.xml`)).join('')
  const entries = [
    { name: '[Content_Types].xml', data: contentTypes([[MAIN.pptx, MIME.pptx], ...slides.map((_, index) => [`ppt/slides/slide${index + 1}.xml`, MIME.slide]), ...overrides]) },
    { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.pptx)) },
    {
      name: MAIN.pptx,
      data:
        presentation ??
        `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst>${slides
          .map((_, index) => `<p:sldId id="${ids[index]}" r:id="slide${index + 1}"/>`)
          .join('')}</p:sldIdLst></p:presentation>`
    },
    { name: 'ppt/_rels/presentation.xml.rels', data: relationships(relsContent) },
    ...slides.map((data, index) => ({ name: `ppt/slides/slide${index + 1}.xml`, data })),
    ...extra
  ]
  return makeZip(entries.map((entry) => ({ compression, ...entry })))
}
function slide(...shapes) {
  return `<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:cSld><p:spTree>${shapes
    .map((paragraphs) => `<p:sp><p:txBody>${paragraphs}</p:txBody></p:sp>`)
    .join('')}</p:spTree></p:cSld></p:sld>`
}
const ap = (text) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`
const ar = (text) => `<a:r><a:t>${text}</a:t></a:r>`

const cases = []
const add = (name, format, zip) => cases.push({ name, format, zip })

// --- baseline -------------------------------------------------------------------------------
const fixtures = officeFixtures()
add('fixture docx', 'docx', fixtures.docx)
add('fixture xlsx', 'xlsx', fixtures.xlsx)
add('fixture pptx', 'pptx', fixtures.pptx)

// --- docx text -------------------------------------------------------------------------------
add('docx empty body', 'docx', docxPackage(''))
add('docx one paragraph', 'docx', docxPackage(p('Hello')))
add('docx whitespace paragraph', 'docx', docxPackage(p('   ')))
add('docx empty paragraph', 'docx', docxPackage(p('')))
add('docx paragraphs', 'docx', docxPackage(p('First') + p('Second') + p('Third')))
add('docx entities and cdata', 'docx', docxPackage(p('&amp;&lt;&gt;&quot;&apos;&#65;&#x42;') + p('<w:r><w:t><![CDATA[a<b>&c]]></w:t></w:r>')))
add('docx runs concatenate', 'docx', docxPackage(`<w:p>${run('a')}${run('b')}${run('c')}</w:p>`))
add('docx run properties ignored', 'docx', docxPackage('<w:p><w:r><w:rPr><w:b/><w:vanish/></w:rPr><w:t>Hidden but extracted</w:t></w:r></w:p>'))
add('docx tab br cr', 'docx', docxPackage(`<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:cr/><w:t>c</w:t></w:r></w:p>`))
add('docx only a tab', 'docx', docxPackage('<w:p><w:r><w:tab/></w:r></w:p>'))
add('docx text outside paragraph', 'docx', docxPackage('<w:r><w:t>ignored</w:t></w:r><w:p><w:r><w:t>kept</w:t></w:r></w:p>'))
add('docx tab outside paragraph', 'docx', docxPackage('<w:r><w:tab/><w:t>ignored</w:t></w:r>'))
add('docx nested runs', 'docx', docxPackage('<w:p><w:r><w:r><w:t>deep</w:t></w:r></w:r></w:p>'))
add('docx table', 'docx', docxPackage(table([cell('a'), cell('b')], [cell('c'), cell('d')])))
add('docx table with empty cells', 'docx', docxPackage(table([cell(''), cell('x')]) + table([cell('y')])))
add('docx nested table', 'docx', docxPackage(table([`<w:tc>${table([cell('inner')])}</w:tc>`])))
add('docx table with paragraph before and after', 'docx', docxPackage(p('before') + table([cell('in')]) + p('after')))
add('docx several paragraphs in a cell', 'docx', docxPackage(table([`<w:tc>${p('one')}${p('two')}</w:tc>`])))
add('docx empty table', 'docx', docxPackage('<w:tbl/>'))
add('docx table row without cells', 'docx', docxPackage(table([])))
add('docx paragraph in paragraph unsupported', 'docx', docxPackage('<w:p><w:p><w:r><w:t>x</w:t></w:r></w:p></w:p>'))
add('docx table inside paragraph invalid', 'docx', docxPackage('<w:p><w:tbl/></w:p>'))
add('docx row outside table invalid', 'docx', docxPackage('<w:tr/>'))
add('docx cell outside row invalid', 'docx', docxPackage(table(cell('')) + '<w:tc/>'))
add('docx cell inside cell invalid', 'docx', docxPackage(table([`<w:tc>${cell('x')}</w:tc>`])))
add('docx row inside row invalid', 'docx', docxPackage(table([`<w:tr>${cell('x')}</w:tr>`].flat())))
add('docx paragraph directly in table invalid', 'docx', docxPackage(`<w:tbl>${p('x')}</w:tbl>`))
add('docx paragraph in row without cell invalid', 'docx', docxPackage('<w:tbl><w:tr/><w:p/></w:tbl>'))
add('docx altChunk unsupported', 'docx', docxPackage('<w:altChunk/>'))
add('docx oleObject unsupported', 'docx', docxPackage(p('<w:object><w:oleObject/></w:object>')))
add('docx control unsupported', 'docx', docxPackage('<w:sdt><w:control/></w:sdt>'))
add('docx drawing inside paragraph', 'docx', docxPackage(`<w:p><w:r><w:drawing><wp:inline xmlns:wp="${wordDrawing}"><a:graphic xmlns:a="${drawing}"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="${picture}"><pic:nvPicPr><pic:cNvPr id="1" name="x.png"/><pic:cNvPicPr/><pic:nvPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId5"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`))
add('docx drawing with text around', 'docx', docxPackage(`<w:p><w:r><w:t>before</w:t></w:r><w:r><w:drawing><wp:inline xmlns:wp="${wordDrawing}"/></w:drawing></w:r><w:r><w:t>after</w:t></w:r></w:p>`))
add('docx drawing in table cell', 'docx', docxPackage(table([`<w:tc><w:p><w:r><w:drawing><wp:inline xmlns:wp="${wordDrawing}"/></w:drawing></w:r></w:tc>`])))
add('docx drawing outside paragraph invalid', 'docx', docxPackage(`<w:r><w:drawing><wp:inline xmlns:wp="${wordDrawing}"/></w:drawing></w:r>`))
add('docx drawing inside text invalid', 'docx', docxPackage(`<w:p><w:r><w:t>x<w:drawing/></w:t></w:r></w:p>`))
add('docx drawing in paragraph in paragraph', 'docx', docxPackage(`<w:p><w:r><w:t>a</w:t></w:r><w:p/></w:p>`))
add('docx drawing namespace outside drawing unsupported', 'docx', docxPackage(`<wp:inline xmlns:wp="${wordDrawing}"/>`))
add('docx drawing namespace in cell unsupported', 'docx', docxPackage(table([`<w:tc><a:graphic xmlns:a="${drawing}"/></w:tc>`])))
add('docx altChunk inside drawing', 'docx', docxPackage(`<w:p><w:r><w:drawing><wp:inline xmlns:wp="${wordDrawing}"><w:altChunk/></wp:inline></w:drawing></w:r></w:p>`))
add('docx unknown word element ignored', 'docx', docxPackage('<w:p><w:r><w:unknown><w:t>x</w:t></w:unknown></w:r></w:p>'))
add('docx sectPr ignored', 'docx', docxPackage(p('x') + '<w:sectPr><w:pgSz w:w="1"/></w:sectPr>'))
add('docx sdt block', 'docx', docxPackage('<w:sdt><w:sdtContent>' + p('in sdt') + '</w:sdtContent></w:sdt>'))
add('docx text with astral', 'docx', docxPackage(p('a😀b' + String.fromCodePoint(0x10ffff))))
add('docx text with nbsp and line breaks', 'docx', docxPackage(p('a\u00a0b\r\nc&#13;d&#10;e&#9;f')))
add('docx text split by chunk', 'docx', docxPackage(p('x'.repeat(65535) + 'y')))
add('docx xml space', 'docx', docxPackage('<w:p><w:r><w:t xml:space="preserve">  kept  </w:t></w:r></w:p><w:p><w:r><w:t xml:space="default">  also kept  </w:t></w:r></w:p>'))
add('docx prefixed attributes', 'docx', docxPackage(p('<w:t x:space="preserve" xmlns:x="http://www.w3.org/XML/1998/namespace"> z </w:t>')))
add('docx default namespace instead of prefix', 'docx', docxPackage('<w:p><w:r><w:t>x</w:t></w:r></w:p>', { extra: [] }))
add('docx many paragraphs truncated by segments', 'docx', docxPackage(Array.from({ length: 1100 }, (_, index) => p(`p${index}`)).join('')))
add('docx paragraphs exactly at limit', 'docx', docxPackage(Array.from({ length: 1024 }, (_, index) => p(`p${index}`)).join('')))
add('docx byte budget cut', 'docx', docxPackage(Array.from({ length: 300 }, () => p('z'.repeat(200))).join('')))
add('docx byte budget cut inside astral', 'docx', docxPackage(p('a'.repeat(48 * 1024 - 4)) + p('😀😀😀')))
add('docx byte budget exact', 'docx', docxPackage(p('a'.repeat(48 * 1024)) + p('never')))
add('docx text byte budget plus astral', 'docx', docxPackage(p('😀'.repeat(12288) + 'x')))
add('docx text table cells until budget', 'docx', docxPackage(table(Array.from({ length: 100 }, (_, index) => cell(`cell${index}`.repeat(5))))))
add('docx text over 4 MiB entry', 'docx', docxPackage(p('x'.repeat(4 * 1024 * 1024))))
add('docx text many elements', 'docx', docxPackage('<w:p>'.repeat(33333) + '</w:p>'.repeat(33333)))
add('docx text deep nesting limit', 'docx', docxPackage('<w:p>'.repeat(64) + '</w:p>'.repeat(64)))
add('docx text in deep but allowed', 'docx', docxPackage('<w:r>'.repeat(60) + '<w:t>deep</w:t>' + '</w:r>'.repeat(60)))
add('docx invalid xml', 'docx', docxPackage('<w:p><w:r><w:t>x</w:t></w:r>'))
// Attributes with two prefixes (the duplicate check keys by the URI's content).
const docxRaw = (documentXml) => makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: documentXml }
])
const twoPrefixes = (declarations, attributes) => `<w:document xmlns:w="${word}" ${declarations}><w:body><w:p ${attributes}>${run('hello')}</w:p></w:body></w:document>`
add('docx two prefixes same length different uri not duplicate', 'docx', docxRaw(twoPrefixes('xmlns:x="urn:a" xmlns:y="urn:b"', 'x:k="1" y:k="2"')))
add('docx two prefixes different length uri not duplicate', 'docx', docxRaw(twoPrefixes('xmlns:x="urn:a" xmlns:y="urn:bb"', 'x:k="1" y:k="2"')))
add('docx two prefixes same uri same local duplicate invalid', 'docx', docxRaw(twoPrefixes('xmlns:x="urn:a" xmlns:y="urn:a"', 'x:k="1" y:k="2"')))
add('docx two prefixes same uri other local', 'docx', docxRaw(twoPrefixes('xmlns:x="urn:a" xmlns:y="urn:a"', 'x:k="1" y:j="2"')))
add('docx two unbound prefixes invalid', 'docx', docxRaw(twoPrefixes('', 'q:k="1" r:k="2"')))
add('docx unbound prefix and a prefix bound to its name invalid', 'docx', docxRaw(twoPrefixes('xmlns:p="q"', 'q:k="1" p:k="2"')))
add('docx empty prefixed declaration invalid', 'docx', docxRaw(twoPrefixes('xmlns:x=""', 'x:k="1"')))
add('docx undeclared entity', 'docx', docxPackage(p('&nbsp;')))
add('docx text with CR literal', 'docx', docxPackage(p('a\r\nb')))
add('docx doctype unsupported', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/other.xml', data: '<!DOCTYPE a><a/>' }] }))

// --- docx package validation --------------------------------------------------------------------
add('docx main override missing', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx main override wrong type', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, 'application/xml']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx main part missing', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) }
]))
add('docx content types root wrong', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="urn:x"/>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types nested element invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="xml" ContentType="application/xml"><X/></Default></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types no rels default', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]], [['xml', 'application/xml']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types rels default wrong type', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]], [['rels', 'text/xml'], ['xml', 'application/xml']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types macro unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx], ['word/vbaProject.bin', 'application/vnd.ms-office.vbaProject']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types embedding unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx], ['word/embeddings/oleObject1.bin', 'application/vnd.openxmlformats-officedocument.oleObject']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types Macro case insensitive', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx], ['x.bin', 'application/X-Macro-Enabled']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types ActiveX with turkish dotted I', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx], ['x.bin', 'application/Activex-With-İ']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types contentType without slash invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="xml" ContentType="application"/><Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types contentType with space invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="xml" ContentType="application/xml xml"/><Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types contentType two slashes invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="xml" ContentType="a/b/c"/><Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types contentType nbsp', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="xml" ContentType="application/xml&#160;x"/><Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types contentType missing invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="xml"/><Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types default extension uppercase', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="RELS" ContentType="${MIME.relationships}"/><Default Extension="XML" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types default extension turkish', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="RELİ" ContentType="${MIME.relationships}"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types default bin unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]], [['rels', MIME.relationships], ['xml', 'application/xml'], ['bin', 'application/octet-stream']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types default extension invalid chars', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]], [['rels', MIME.relationships], ['xml', 'application/xml'], ['x-', 'application/x']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types default extension empty', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]], [['rels', MIME.relationships], ['xml', 'application/xml'], ['', 'application/x']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types duplicate default', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]], [['rels', MIME.relationships], ['xml', 'application/xml'], ['XML', 'application/xml']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types override relative invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="rels" ContentType="${MIME.relationships}"/><Override PartName="${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types override with dot segments invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[`a/../${MAIN.docx}`, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types override duplicate', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx], [MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types override with percent unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([['a%20b.xml', 'application/xml'], [MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types override unsorted', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([['z.xml', 'application/xml'], [MAIN.docx, MIME.docx], ['a.xml', 'application/xml']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types override root slash only', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([['', 'application/xml'], [MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types with xml declaration', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8"?>${contentTypes([[MAIN.docx, MIME.docx]])}` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types utf16 declaration unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-16"?>${contentTypes([[MAIN.docx, MIME.docx]])}` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types with bom', 'docx', makeZip([
  { name: '[Content_Types].xml', data: new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(contentTypes([[MAIN.docx, MIME.docx]]))]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types with doctype unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<!DOCTYPE Types>${contentTypes([[MAIN.docx, MIME.docx]])}` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types empty invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: '' },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types invalid utf8', 'docx', makeZip([
  { name: '[Content_Types].xml', data: new Uint8Array([0x3c, 0xff, 0x3e]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types missing', 'docx', makeZip([
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types with prefix', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<ct:Types xmlns:ct="${types}"><ct:Default Extension="rels" ContentType="${MIME.relationships}"/><ct:Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></ct:Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx content types unknown element ignored', 'docx', makeZip([
  { name: '[Content_Types].xml', data: `<Types xmlns="${types}"><Default Extension="rels" ContentType="${MIME.relationships}"/><Unknown/><Override PartName="/${MAIN.docx}" ContentType="${MIME.docx}"/></Types>` },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' }
]))

// --- docx relationships -------------------------------------------------------------------------
add('docx root rel target wrong unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', 'word/other.xml'), extra: [{ name: 'word/other.xml', data: '<w:document/>' }] }))
add('docx root rel two officeDocument unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + relation('second', 'officeDocument', 'word/other.xml'), extra: [{ name: 'word/other.xml', data: '<w:document/>' }] }))
add('docx root rel no officeDocument unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'metadata/core-properties', 'docProps/core.xml'), extra: [{ name: 'docProps/core.xml', data: '<core/>' }] }))
add('docx root rel unknown type unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + relation('link', 'hyperlink', 'http://example.com/') }))
add('docx root rel external mode unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + relation('thumb', 'metadata/thumbnail', 'docProps/thumbnail.jpeg', ' TargetMode="External"'), extra: [{ name: 'docProps/thumbnail.jpeg', data: 'x' }] }))
add('docx root rel external case', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + relation('thumb', 'metadata/thumbnail', 'docProps/thumbnail.jpeg', ' TargetMode="external"'), extra: [{ name: 'docProps/thumbnail.jpeg', data: 'x' }] }))
add('docx root rel internal mode', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx, ' TargetMode="Internal"') }))
add('docx root rel target missing invalid', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + relation('thumb', 'metadata/thumbnail', 'docProps/thumbnail.jpeg') }))
add('docx root rel duplicate target invalid', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + relation('core', 'metadata/core-properties', 'word/document.xml'), extra: [{ name: 'word/_rels/document.xml.rels', data: relationships('') }] }))
add('docx root rel duplicate id invalid', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + relation('main', 'metadata/core-properties', 'docProps/core.xml'), extra: [{ name: 'docProps/core.xml', data: '<core/>' }] }))
add('docx root rel id invalid', 'docx', docxPackage(p('x'), { rels: relation('1main', 'officeDocument', MAIN.docx) }))
add('docx root rel id with colon invalid', 'docx', docxPackage(p('x'), { rels: relation('r:id', 'officeDocument', MAIN.docx) }))
add('docx root rel id underscore ok', 'docx', docxPackage(p('x'), { rels: relation('_main.1-a', 'officeDocument', MAIN.docx) }))
add('docx root rel id missing invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship Type="${rel}/officeDocument" Target="${MAIN.docx}"/>` }))
add('docx root rel type missing invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="main" Target="${MAIN.docx}"/>` }))
add('docx root rel target missing invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="main" Type="${rel}/officeDocument"/>` }))
add('docx root rel nested relationship invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="a" Type="${rel}/officeDocument" Target="${MAIN.docx}"><Relationship Id="b" Type="${rel}/officeDocument" Target="${MAIN.docx}"/></Relationship>` }))
add('docx root rel unknown element invalid', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx) + '<Other/>' }))
add('docx root rel with whitespace', 'docx', docxPackage(p('x'), { rels: `\n  ${relation('main', 'officeDocument', MAIN.docx)}  \n` }))
add('docx root rel absolute target unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', `/${MAIN.docx}`) }))
add('docx root rel target with backslash unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', 'word\\document.xml') }))
add('docx root rel target with percent unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', 'word/%64ocument.xml') }))
add('docx root rel target with dot segments', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', './word/./document.xml') }))
add('docx root rel target trailing slash unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', 'word/') }))
add('docx root rel part missing', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx root rel part empty invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: '' },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx root rel part wrong root unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: '<Relationships/>' },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx root rel part with prefix', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: `<r:Relationships xmlns:r="${opc}">${relation('main', 'officeDocument', MAIN.docx)}</r:Relationships>` },
  { name: MAIN.docx, data: '<w:document/>' }
]))
add('docx root rel part unknown attribute ok', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="main" Type="${rel}/officeDocument" Target="${MAIN.docx}" Foo="bar"/>` }))
add('docx root rel part attribute with namespace not found', 'docx', docxPackage(p('x'), { rels: `<Relationship x:Id="main" xmlns:x="urn:x" Type="${rel}/officeDocument" Target="${MAIN.docx}"/>` }))
add('docx root rel part id twice first wins', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="a" Id="main" Type="${rel}/officeDocument" Target="${MAIN.docx}"/>` }))
add('docx document rels hyperlink unsupported', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx) + relation('h', 'hyperlink', 'http://x')) }] }))
add('docx document rels image ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('img', 'image', 'media/image1.png')) },
  { name: 'word/media/image1.png', data: 'png' }
] }))
add('docx document rels image target missing invalid', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships(relation('img', 'image', 'media/image1.png')) }] }))
add('docx document rels styles ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('styles', 'styles', 'styles.xml')) },
  { name: 'word/styles.xml', data: '<w:styles/>' }
] }))
add('docx document rels fontTable ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('fonts', 'fontTable', 'fontTable.xml')) },
  { name: 'word/fontTable.xml', data: '<w:fonts/>' }
] }))
add('docx document rels numbering ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('num', 'numbering', 'numbering.xml')) },
  { name: 'word/numbering.xml', data: '<w:numbering/>' }
] }))
add('docx document rels header ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('hdr', 'header', 'header1.xml')) },
  { name: 'word/header1.xml', data: '<w:hdr/>' }
] }))
add('docx document rels settings ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('st', 'settings', 'settings.xml')) },
  { name: 'word/settings.xml', data: '<w:settings/>' }
] }))
add('docx document rels comments ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('cm', 'comments', 'comments.xml')) },
  { name: 'word/comments.xml', data: '<w:comments/>' }
] }))
add('docx document rels footnotes ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('fn', 'footnotes', 'footnotes.xml')) },
  { name: 'word/footnotes.xml', data: '<w:footnotes/>' }
] }))
add('docx document rels endnotes ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('en', 'endnotes', 'endnotes.xml')) },
  { name: 'word/endnotes.xml', data: '<w:endnotes/>' }
] }))
add('docx document rels webSettings ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('ws', 'webSettings', 'webSettings.xml')) },
  { name: 'word/webSettings.xml', data: '<w:webSettings/>' }
] }))
add('docx document rels theme ok', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('th', 'theme', 'theme/theme1.xml')) },
  { name: 'word/theme/theme1.xml', data: '<a:theme/>' }
] }))
add('docx document rels customXml unsupported', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships(relation('cx', 'customXml', 'customXml/item1.xml')) }] }))
add('docx document rels attachedTemplate unsupported', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships(relation('tpl', 'attachedTemplate', 'dotm')) }] }))
add('docx document rels oleObject unsupported', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships(relation('ole', 'oleObject', 'embeddings/oleObject1.bin')) }] }))
add('docx document rels package unsupported', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships(relation('pk', 'package', 'embeddings/package1.bin')) }] }))
add('docx document rels target traversal', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('st', 'styles', '../word/styles.xml')) },
  { name: 'word/styles.xml', data: '<w:styles/>' }
] }))
add('docx document rels target traversal to root', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('st', 'styles', '../[Content_Types].xml')) }
] }))
add('docx document rels target traversal above root invalid', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('st', 'styles', '../../word/document.xml')) }
] }))
add('docx document rels target traversal to media invalid', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('st', 'styles', './media/image1.png')) },
  { name: 'word/media/image1.png', data: 'x' }
] }))
add('docx document rels target case mismatch invalid', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('st', 'styles', 'STYLES.XML')) },
  { name: 'word/styles.xml', data: '<w:styles/>' }
] }))
add('docx document rels with no rels content type unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]], [['xml', 'application/xml']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: '<w:document/>' },
  { name: 'word/_rels/document.xml.rels', data: relationships('') }
]))
add('docx document rels empty ok', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships('') }] }))
add('docx document rels rels type override', 'docx', docxPackage(p('x'), { overrides: [['word/_rels/document.xml.rels', 'application/xml']], extra: [{ name: 'word/_rels/document.xml.rels', data: relationships('') }] }))
add('docx document rels document type wrong unsupported', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/_rels/document.xml.rels', data: relationships(relation('x', 'worksheet', 'word/document.xml')) }] }))
add('docx document rels same target twice invalid', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('a', 'styles', 'styles.xml') + relation('b', 'settings', 'styles.xml')) },
  { name: 'word/styles.xml', data: '<w:styles/>' }
] }))
add('docx document rels passive not read', 'docx', docxPackage(p('x'), { extra: [
  { name: 'word/_rels/document.xml.rels', data: relationships(relation('st', 'styles', 'styles.xml')) },
  { name: 'word/styles.xml', data: 'not xml at all' }
]}))

// --- docx main part XML ------------------------------------------------------------------------
add('docx main with declaration', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<?xml version="1.0" encoding="utf-8" standalone="yes"?><w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` }
]))
add('docx main root wrong unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:body xmlns:w="${word}"/>` }
]))
add('docx main root namespace wrong unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<document xmlns="urn:x"><body/></document>` }
]))
add('docx main with prefix w', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` }
]))
add('docx main with prefix other', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<x:document xmlns:x="${word}"><x:body><x:p><x:r><x:t>y</x:t></x:r></x:p></x:body></x:document>` }
]))
add('docx main default namespace', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<document xmlns="${word}"><body><p><r><t>z</t></r></p></body></document>` }
]))
add('docx main with mc namespaces', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="w14 w15" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml"><w:body>${p('x')}</w:body></w:document>` }
]))
add('docx main w14 element unsupported', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p><w14:cosmetic/></w:p></w:body></w:document>` }
]))
add('docx main unbound prefix invalid', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body><w:p><y:r><w:t>x</w:t></y:r></w:p></w:body></w:document>` }
]))
add('docx main compressed', 'docx', docxPackage(p('compressed text'), { compression: 'deflate' }))
add('docx main astral in text', 'docx', docxPackage(p('😀')))
add('docx main with text at chunk boundary', 'docx', docxPackage(p('x'.repeat(65534) + '😀y')))
add('docx main with xml space newline', 'docx', docxPackage('<w:p><w:r><w:t>a&#13;&#10;b</w:t></w:r></w:p>'))
add('docx main w t empty', 'docx', docxPackage('<w:p><w:r><w:t/></w:r></w:p>'))
add('docx main w t with comment inside', 'docx', docxPackage('<w:p><w:r><w:t>a<!-- c -->b</w:t></w:r></w:p>'))
add('docx main w t with pi inside', 'docx', docxPackage('<w:p><w:r><w:t>a<?pi x?>b</w:t></w:r></w:p>'))
add('docx main w t with two texts', 'docx', docxPackage('<w:p><w:r><w:t>a</w:t><w:t>b</w:t></w:r></w:p>'))
add('docx main w t nested', 'docx', docxPackage('<w:p><w:r><w:t>a<w:t>b</w:t></w:t></w:r></w:p>'))
add('docx main body missing', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"/>` }
]))
add('docx main text directly in body', 'docx', docxPackage('loose text'))
add('docx main text directly in document', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}">loose</w:document>` }
]))
add('docx main text directly in paragraph', 'docx', docxPackage('<w:p>loose</w:p>'))
add('docx main text in cell outside paragraph', 'docx', docxPackage(table(['<w:tc>loose</w:tc>'])))
add('docx main br in cell', 'docx', docxPackage(table([`<w:tc><w:p><w:r><w:t>a</w:t><w:br/><w:t>b</w:t></w:r></w:p></w:tc>`])))
add('docx main many cells', 'docx', docxPackage(table(Array.from({ length: 5 }, (_, index) => cell(`r0c${index}`)), Array.from({ length: 5 }, (_, index) => cell(`r1c${index}`)))))
add('docx main table index', 'docx', docxPackage(table([cell('t0')]) + table([cell('t1')]) + p('between') + table([`<w:tc>${p('a')}${p('b')}</w:tc>`, cell('c')])))

// --- xlsx text --------------------------------------------------------------------------------
add('xlsx inline string', 'xlsx', xlsxPackage())
add('xlsx shared strings', 'xlsx', xlsxPackage({
  sharedStrings: sst('Shared one', 'Shared two'),
  sheets: [['sheet1', worksheet(c('A1', v('0'), 's'), c('B2', v('1'), 's'))]]
}))
add('xlsx shared strings rich text', 'xlsx', xlsxPackage({
  sharedStrings: `<sst xmlns="${sheet}"><si><r><t>Rich </t></r><r><rPr><b/></rPr><t>text</t></r></si><si><r><t>a</t></r><t>b</t></si></sst>`,
  sheets: [['sheet1', worksheet(c('A1', v('0'), 's'), c('A2', v('1'), 's'))]]
}))
add('xlsx shared strings with phonetic', 'xlsx', xlsxPackage({
  sharedStrings: `<sst xmlns="${sheet}"><si><t>Kanji</t><rPh sb="0" eb="5"><t>kanji</t></rPh></si></sst>`,
  sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]]
}))
add('xlsx shared string index zero', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string index leading zero invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', v('00'), 's'))]] }))
add('xlsx shared string index out of range invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', v('1'), 's'))]] }))
add('xlsx shared string index empty invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', v(''), 's'))]] }))
add('xlsx shared string index negative invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', v('-1'), 's'))]] }))
add('xlsx shared string index space invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', v(' 1'), 's'))]] }))
add('xlsx shared string index huge invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', v('99999999999999999999'), 's'))]] }))
add('xlsx shared string index with is invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('zero'), sheets: [['sheet1', worksheet(c('A1', inline('x'), 's'))]] }))
add('xlsx shared string empty text', 'xlsx', xlsxPackage({ sharedStrings: sst(''), sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string whitespace', 'xlsx', xlsxPackage({ sharedStrings: sst('  '), sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string with cdata', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}"><si><t><![CDATA[a<b]]></t></si></sst>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string nested t', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}"><si><t><t>x</t></t></si></sst>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string text outside t ignored', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}"><si>loose<t>x</t></si></sst>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string nested si invalid', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}"><si><si><t>x</t></si></si></sst>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string unknown element', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}"><si><x><t>x</t></x></si></sst>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string element outside si ignored', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}"><t>loose</t><si><t>x</t></si></sst>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string root wrong unsupported', 'xlsx', xlsxPackage({ sharedStrings: `<x xmlns="${sheet}"/>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared string namespace wrong unsupported', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="urn:x"/>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared strings many limit', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}">${'<si><t>x</t></si>'.repeat(100001)}</sst>`, sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared strings exactly at limit', 'xlsx', xlsxPackage({ sharedStrings: `<sst xmlns="${sheet}">${'<si><t>x</t></si>'.repeat(100000)}</sst>`, sheets: [['sheet1', worksheet(c('A1', v('99999'), 's'))]] }))
add('xlsx shared strings with sst attributes', 'xlsx', xlsxPackage({ sharedStrings: sst('x'), sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))
add('xlsx shared strings not referenced', 'xlsx', xlsxPackage({ sharedStrings: sst('x'), sheets: [['sheet1', worksheet(c('A1', inline('y')))]] }))
add('xlsx shared strings wrong content type unsupported', 'xlsx', xlsxPackage({ sharedStrings: sst('x'), sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]], overrides: [['xl/sharedStrings.xml', 'application/xml']] }))
add('xlsx shared strings two relationships invalid', 'xlsx', xlsxPackage({
  sharedStrings: sst('x'),
  sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]],
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml') + relation('shared', 'sharedStrings', 'sharedStrings.xml') + relation('shared2', 'sharedStrings', 'sharedStrings2.xml')) }]
}))
add('xlsx shared strings wrong relationship type', 'xlsx', xlsxPackage({
  sharedStrings: sst('x'),
  sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]],
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml') + relation('shared', 'worksheet', 'sharedStrings.xml')) }]
}))
add('xlsx numbers', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1')), c('B1', v('-2.5')), c('C1', v('1e3')), c('D1', v('00123')), c('E1', v('0')), c('F1', v(' 7 ')), c('G1', v('NaN')), c('H1', v('Infinity')))]] }))
add('xlsx boolean', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1'), 'b'), c('B1', v('0'), 'b'))]] }))
add('xlsx string formula result', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('result'), 'str'))]] }))
add('xlsx error', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('#DIV/0!'), 'e'))]] }))
add('xlsx unknown type', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('x'), 'q'))]] }))
add('xlsx type empty', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('x'), ''))]] }))
add('xlsx formula ignored', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<f>A2+1</f>' + v('3')))]] }))
add('xlsx formula without value', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<f>A2+1</f>'))]] }))
add('xlsx empty cell', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet('<c r="A1"/>')]] }))
add('xlsx empty value', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<v/>'))]] }))
add('xlsx whitespace value', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('  ')))]] }))
add('xlsx value with entities', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('&amp;&lt;&#13;&#10;')))]] }))
add('xlsx value with astral', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', inline('😀')))]] }))
add('xlsx value split by chunk', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('x'.repeat(65535) + 'y')))]] }))
add('xlsx rich inline string', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<is><r><rPr><b/></rPr><t>Rich</t></r><r><t> text</t></r></is>', 'inlineStr'))]] }))
add('xlsx inline string with r directly in cell', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<r><t>quirk</t></r>', 'inlineStr'))]] }))
add('xlsx inline string text directly in is', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<is>loose</is>', 'inlineStr'))]] }))
add('xlsx inline string nested is invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<is><is><t>x</t></is></is>', 'inlineStr'))]] }))
add('xlsx inline string with v invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', inline('x') + v('1'), 'inlineStr'))]] }))
add('xlsx inline string two t', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<is><t>a</t><t>b</t></is>', 'inlineStr'))]] }))
add('xlsx inline string nested t', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<is><t>a<t>b</t></t></is>', 'inlineStr'))]] }))
add('xlsx inline string t outside is invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<t>x</t>', 'inlineStr'))]] }))
add('xlsx inline string with element in t invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<is><t><x/></t></is>', 'inlineStr'))]] }))
add('xlsx inline string r in r', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<is><r><r><t>x</t></r></r></is>', 'inlineStr'))]] }))
add('xlsx two values invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1') + v('2')))]] }))
add('xlsx value and inline string invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1') + inline('x')))]] }))
add('xlsx value with element inside invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<v><x/></v>'))]] }))
add('xlsx value twice with element between', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1') + '<x/>' + v('2')))]] }))
add('xlsx unknown element in cell ignored', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<x/><v>1</v>'))]] }))
add('xlsx unknown element in row ignored', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1')) + '<x/>')]] }))
add('xlsx unknown element in sheet ignored', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="${sheet}"><x/><sheetData>${c('A1', v('1'))}</sheetData><y/></worksheet>`]] }))
add('xlsx sheet with other namespace elements', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="${sheet}" xmlns:r="urn:x"><r:x/><sheetData>${c('A1', v('1'))}</sheetData></worksheet>`]] }))
add('xlsx cell without reference invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet('<c><v>1</v></c>')]] }))
add('xlsx cell reference lower case invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('a1', v('1')))]] }))
add('xlsx cell reference zero row invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A0', v('1')))]] }))
add('xlsx cell reference leading zero invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A01', v('1')))]] }))
add('xlsx cell reference four letters invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('AAAA1', v('1')))]] }))
add('xlsx cell reference beyond column limit invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('XFE1', v('1')))]] }))
add('xlsx cell reference last column ok', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('XFD1', v('1')))]] }))
add('xlsx cell reference beyond row limit invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1048577', v('1')))]] }))
add('xlsx cell reference last row ok', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1048576', v('1')))]] }))
add('xlsx cell reference eight digits invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A12345678', v('1')))]] }))
add('xlsx cell reference with dollar invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('$A$1', v('1')))]] }))
add('xlsx cell reference with space invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1 ', v('1')))]] }))
add('xlsx duplicate cell reference invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1')), c('A1', v('2')))]] }))
add('xlsx same cell reference other sheet ok', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', v('1')))], ['sheet2', worksheet(c('A1', v('2')))]] }))
add('xlsx cell nested in cell invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('A1', '<c r="B2"><v>1</v></c>'))]] }))
add('xlsx cell outside row invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="${sheet}"><sheetData>${c('A1', v('1'))}</sheetData></worksheet>`]] }))
add('xlsx row outside sheetData', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="${sheet}"><x><row>${c('A1', v('1'))}</row></x><sheetData/></worksheet>`]] }))
add('xlsx cell two levels under row invalid', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="${sheet}"><sheetData><row><x>${c('A1', v('1'))}</x></row></sheetData></worksheet>`]] }))
add('xlsx sheet root wrong unsupported', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<x:worksheet xmlns:x="${sheet}"/>`]] }))
add('xlsx sheet with prefix', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<x:worksheet xmlns:x="${sheet}"><x:sheetData><x:row><x:c r="A1"><x:v>1</x:v></x:c></x:row></x:sheetData></x:worksheet>`]] }))
add('xlsx sheet root namespace wrong unsupported', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="urn:x"/>`]] }))
add('xlsx sheet empty', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="${sheet}"/>`]] }))
add('xlsx sheets two', 'xlsx', xlsxPackage({ sheets: [['s1', worksheet(c('A1', inline('one')))], ['s2', worksheet(c('B2', inline('two')))]] }))
add('xlsx sheets three out of order', 'xlsx', xlsxPackage({ sheets: [['s3', worksheet(c('A1', inline('third')))], ['s1', worksheet(c('A1', inline('first')))], ['s2', worksheet(c('A1', inline('second')))]] }))
add('xlsx cell order in sheet', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet(c('B2', inline('b')), c('A1', inline('a'))), '<row>' + c('C3', inline('c')) + '</row>']] }))
add('xlsx sheet with cols and mergeCells', 'xlsx', xlsxPackage({ sheets: [['sheet1', `<worksheet xmlns="${sheet}"><cols><col min="1" max="1"/></cols><sheetData>${c('A1', inline('x'))}</sheetData><mergeCells count="1"><mergeCell ref="A1:B2"/></mergeCells></worksheet>`]] }))
add('xlsx sheet rels drawing unsupported', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(relation('d', 'drawing', '../drawings/drawing1.xml')) }] }))
add('xlsx sheet rels table ok', 'xlsx', xlsxPackage({ extra: [
  { name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(relation('t', 'table', '../tables/table1.xml')) },
  { name: 'xl/tables/table1.xml', data: '<table/>' }
] }))
add('xlsx sheet rels hyperlink unsupported', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(relation('h', 'hyperlink', 'http://x')) }] }))
add('xlsx sheet rels printerSettings unsupported', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(relation('ps', 'printerSettings', '../printerSettings/printerSettings1.bin')) }] }))
add('xlsx sheet rels legacyDrawing unsupported', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(relation('ld', 'vmlDrawing', '../drawings/vmlDrawing1.vml')) }] }))
add('xlsx sheet rels comments ok', 'xlsx', xlsxPackage({ extra: [
  { name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(relation('cm', 'comments', '../comments1.xml')) },
  { name: 'xl/comments1.xml', data: '<comments/>' }
] }))
add('xlsx sheet rels empty ok', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships('') }] }))
add('xlsx sheet rels missing target invalid', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: relationships(relation('cm', 'comments', '../comments1.xml')) }] }))
add('xlsx second sheet rels validated before truncation', 'xlsx', xlsxPackage({
  sheets: [['s1', worksheet(Array.from({ length: 1100 }, (_, index) => c(`A${index + 1}`, inline('x'))))], ['s2', worksheet(c('A1', inline('never')))]],
  extra: [{ name: 'xl/worksheets/_rels/sheet2.xml.rels', data: relationships(relation('h', 'hyperlink', 'http://x')) }]
}))
add('xlsx second sheet rels passive not read', 'xlsx', xlsxPackage({
  sheets: [['s1', worksheet(Array.from({ length: 1100 }, (_, index) => c(`A${index + 1}`, inline('x'))))], ['s2', worksheet(c('A1', inline('never')))]],
  extra: [{ name: 'xl/worksheets/_rels/sheet2.xml.rels', data: relationships(relation('cm', 'comments', '../comments1.xml')) }, { name: 'xl/comments1.xml', data: 'not xml' }]
}))
add('xlsx second sheet invalid after truncation not read', 'xlsx', xlsxPackage({
  sheets: [['s1', worksheet(Array.from({ length: 1100 }, (_, index) => c(`A${index + 1}`, inline('x'))))], ['s2', '<broken']]
}))
add('xlsx second sheet invalid read', 'xlsx', xlsxPackage({ sheets: [['s1', worksheet(c('A1', inline('x')))], ['s2', '<broken']] }))
add('xlsx byte budget cut', 'xlsx', xlsxPackage({ sheets: [['s1', worksheet(Array.from({ length: 300 }, (_, index) => c(`A${index + 1}`, inline('z'.repeat(200)))))]] }))
add('xlsx cell text cut', 'xlsx', xlsxPackage({ sheets: [['s1', worksheet(c('A1', inline('a'.repeat(48 * 1024))), c('A2', inline('never')))]] }))
add('xlsx many cells limit by segments', 'xlsx', xlsxPackage({ sheets: [['s1', worksheet(Array.from({ length: 1024 }, (_, index) => c(`A${index + 1}`, inline('x'))))]] }))
add('xlsx worksheet with declaration and whitespace', 'xlsx', xlsxPackage({ sheets: [['s1', `<?xml version="1.0"?>\n<worksheet xmlns="${sheet}">\n  <sheetData>\n    <row r="1">${c('A1', inline('x'))}</row>\n  </sheetData>\n</worksheet>\n`]] }))
add('xlsx worksheet with comments', 'xlsx', xlsxPackage({ sheets: [['s1', `<worksheet xmlns="${sheet}"><!-- c --><sheetData><!-- d --><row>${c('A1', inline('x'))}</row></sheetData></worksheet>`]] }))
add('xlsx worksheet with doctype unsupported', 'xlsx', xlsxPackage({ sheets: [['s1', `<!DOCTYPE worksheet><worksheet xmlns="${sheet}"/>`]] }))
add('xlsx worksheet altChunk unsupported', 'xlsx', xlsxPackage({ sheets: [['s1', `<worksheet xmlns="${sheet}"><altChunk/></worksheet>`]] }))
add('xlsx cell with prefixed attribute', 'xlsx', xlsxPackage({ sheets: [['s1', `<worksheet xmlns="${sheet}" xmlns:x="urn:x"><sheetData><row><c x:r="A1"><v>1</v></c></row></sheetData></worksheet>`]] }))
add('xlsx cell with duplicate r first wins', 'xlsx', xlsxPackage({ sheets: [['s1', `<worksheet xmlns="${sheet}"><sheetData><row><c r="A1" r="B2"><v>1</v></c></row></sheetData></worksheet>`]] }))
add('xlsx cell t attribute namespace', 'xlsx', xlsxPackage({ sheets: [['s1', `<worksheet xmlns="${sheet}" xmlns:x="urn:x"><sheetData><row><c r="A1" x:t="s"><v>0</v></c></row></sheetData></worksheet>`]] }))
add('xlsx compressed', 'xlsx', xlsxPackage({ compression: 'deflate' }))
add('xlsx shared strings compressed', 'xlsx', xlsxPackage({ compression: 'deflate', sharedStrings: sst('Shared'), sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]] }))

// --- xlsx workbook -----------------------------------------------------------------------------
add('xlsx workbook root wrong unsupported', 'xlsx', xlsxPackage({ workbook: `<x xmlns="${sheet}"/>` }))
add('xlsx workbook root namespace wrong unsupported', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="urn:x"><sheets/></workbook>` }))
add('xlsx workbook no sheets unsupported', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"/>` }))
add('xlsx workbook empty sheets unsupported', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets/></workbook>` }))
add('xlsx workbook sheet outside sheets invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheet name="a" sheetId="1" r:id="sheet1"/></workbook>` }))
add('xlsx workbook two sheets containers invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="sheet1"/></sheets><sheets/></workbook>` }))
add('xlsx workbook nested container invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><x><sheets><sheet name="a" sheetId="1" r:id="sheet1"/></sheets></x></workbook>` }))
add('xlsx workbook sheet nested invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><x><sheet name="a" sheetId="1" r:id="sheet1"/></x></sheets></workbook>` }))
add('xlsx workbook sheet with bookViews', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><bookViews><workbookView/></bookViews><sheets><sheet name="a" sheetId="1" r:id="sheet1"/></sheets><definedNames/></workbook>` }))
add('xlsx workbook sheet without id invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1"/></sheets></workbook>` }))
add('xlsx workbook sheet without sheetId invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet without name invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet sheetId="1" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet empty name invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="" sheetId="1" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet name whitespace ok', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name=" " sheetId="1" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet id zero invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="0" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet id leading zero invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="01" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet id max ok', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="4294967295" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet id too large invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="4294967296" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet id huge invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="99999999999999999999" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet id negative invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="-1" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet id with space invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1 " r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook duplicate sheet id invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="sheet1"/><sheet name="b" sheetId="1" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook duplicate r id invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="sheet1"/><sheet name="b" sheetId="2" r:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook unknown r id invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="nope"/></sheets></workbook>` }))
add('xlsx workbook r id wrong relationship type invalid', 'xlsx', xlsxPackage({
  workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="styles"/></sheets></workbook>`,
  extra: [
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('styles', 'styles', 'styles.xml')) },
    { name: 'xl/styles.xml', data: '<x/>' }
  ]
}))
add('xlsx workbook r id in wrong namespace invalid', 'xlsx', xlsxPackage({ workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}" xmlns:x="urn:x"><sheets><sheet name="a" sheetId="1" x:id="sheet1"/></sheets></workbook>` }))
add('xlsx workbook sheet rel target duplicate invalid', 'xlsx', xlsxPackage({
  workbook: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="sheet1"/><sheet name="b" sheetId="2" r:id="sheet2"/></sheets></workbook>`,
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml') + relation('sheet2', 'worksheet', 'worksheets/sheet1.xml')) }]
}))
add('xlsx workbook sheet rel target case mismatch invalid', 'xlsx', xlsxPackage({
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'WORKSHEETS/sheet1.xml')) }]
}))
add('xlsx workbook sheet rel target with dot segments ok', 'xlsx', xlsxPackage({
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', './worksheets/../worksheets/sheet1.xml')) }]
}))
add('xlsx workbook sheet rel target absolute unsupported', 'xlsx', xlsxPackage({
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', '/xl/worksheets/sheet1.xml')) }]
}))
add('xlsx workbook sheet rel target traversal to root unsupported', 'xlsx', xlsxPackage({
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', '../[Content_Types].xml')) }]
}))
add('xlsx workbook sheet rel target media unsupported', 'xlsx', xlsxPackage({
  extra: [
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'media/image1.png')) },
    { name: 'xl/media/image1.png', data: 'x' }
  ]
}))
add('xlsx workbook sheet rel external unsupported', 'xlsx', xlsxPackage({
  extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml', ' TargetMode="External"')) }]
}))
add('xlsx workbook relationship part missing invalid', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/_rels/workbook.xml.rels', data: '' }] }))
add('xlsx workbook relationship part missing', 'xlsx', makeZip([
    { name: '[Content_Types].xml', data: contentTypes([[MAIN.xlsx, MIME.xlsx], ['xl/worksheets/sheet1.xml', MIME.worksheet]]) },
    { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.xlsx)) },
    { name: MAIN.xlsx, data: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="sheet1"/></sheets></workbook>` },
    { name: 'xl/worksheets/sheet1.xml', data: worksheet(c('A1', inline('x'))) }
  ]))
add('xlsx workbook rels part wrong content type unsupported', 'xlsx', xlsxPackage({ overrides: [['xl/_rels/workbook.xml.rels', 'application/xml']] }))
add('xlsx workbook rels part with relationship to self', 'xlsx', xlsxPackage({ extra: [{ name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'workbook.xml')) }] }))
add('xlsx workbook rels image ok', 'xlsx', xlsxPackage({ extra: [
  { name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml') + relation('img', 'image', 'media/image1.png')) },
  { name: 'xl/media/image1.png', data: 'x' }
] }))
add('xlsx workbook rels sharedStrings with styles ok', 'xlsx', xlsxPackage({
  sharedStrings: sst('x'),
  sheets: [['sheet1', worksheet(c('A1', v('0'), 's'))]],
  extra: [
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml') + relation('shared', 'sharedStrings', 'sharedStrings.xml') + relation('st', 'styles', 'styles.xml')) },
    { name: 'xl/styles.xml', data: '<x/>' }
  ]
}))
add('xlsx 257 sheets limit', 'xlsx', xlsxPackage({ sheets: Array.from({ length: 257 }, (_, index) => [`s${index}`, worksheet(c('A1', inline(String(index))))]) }))
add('xlsx 256 sheets ok', 'xlsx', xlsxPackage({ sheets: Array.from({ length: 256 }, (_, index) => [`s${index}`, worksheet(c('A1', inline(String(index))))]) }))
add('xlsx sheet part wrong content type unsupported', 'xlsx', xlsxPackage({ overrides: [['xl/worksheets/sheet1.xml', 'application/xml']] }))
add('xlsx sheet part wrong content type via default', 'xlsx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.xlsx, MIME.xlsx]], [['rels', MIME.relationships], ['xml', 'application/xml']]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.xlsx)) },
  { name: MAIN.xlsx, data: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="sheet1"/></sheets></workbook>` },
  { name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml')) },
  { name: 'xl/worksheets/sheet1.xml', data: worksheet(c('A1', inline('x'))) }
]))
add('xlsx sheet part with uppercase xml default', 'xlsx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.xlsx, MIME.xlsx], ['xl/worksheets/sheet1.xml', MIME.worksheet], ['xl/_rels/workbook.xml.rels', MIME.relationships]], []) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.xlsx)) },
  { name: MAIN.xlsx, data: `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="a" sheetId="1" r:id="sheet1"/></sheets></workbook>` },
  { name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml')) },
  { name: 'xl/worksheets/sheet1.xml', data: worksheet(c('A1', inline('x'))) }
]))
add('xlsx main override missing unsupported', 'xlsx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.xlsx)) },
  { name: MAIN.xlsx, data: '<workbook/>' }
]))
add('xlsx root rel target docx main unsupported', 'xlsx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.xlsx, MIME.xlsx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', 'word/document.xml')) },
  { name: MAIN.xlsx, data: '<workbook/>' }
]))
add('xlsx no text', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet()]] }))
add('xlsx main part missing', 'xlsx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.xlsx, MIME.xlsx], ['xl/worksheets/sheet1.xml', MIME.worksheet]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.xlsx)) },
  { name: 'xl/_rels/workbook.xml.rels', data: relationships(relation('sheet1', 'worksheet', 'worksheets/sheet1.xml')) },
  { name: 'xl/worksheets/sheet1.xml', data: worksheet(c('A1', inline('x'))) }
]))

// --- pptx -------------------------------------------------------------------------------------
add('pptx one slide one shape', 'pptx', pptxPackage())
add('pptx two shapes', 'pptx', pptxPackage({ slides: [slide(ap('first'), ap('second'))] }))
add('pptx two paragraphs in shape', 'pptx', pptxPackage({ slides: [slide(ap('one') + ap('two'))] }))
add('pptx runs concatenate', 'pptx', pptxPackage({ slides: [slide(`<a:p>${ar('a')}${ar('b')}${ar('c')}</a:p>`)] }))
add('pptx line break ignored', 'pptx', pptxPackage({ slides: [slide(`<a:p>${ar('a')}<a:br/>${ar('b')}</a:p>`)] }))
add('pptx field text', 'pptx', pptxPackage({ slides: [slide('<a:p><a:fld id="1" type="slidenum"><a:t>2</a:t></a:fld></a:p>')] }))
add('pptx empty paragraph', 'pptx', pptxPackage({ slides: [slide('<a:p/>', ap('x'))] }))
add('pptx whitespace paragraph', 'pptx', pptxPackage({ slides: [slide(ap('   '))] }))
add('pptx text outside paragraph ignored', 'pptx', pptxPackage({ slides: [slide('<a:t>loose</a:t>' + ap('kept'))] }))
add('pptx text outside shape ignored', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:cSld><p:spTree><a:t>loose</a:t><p:sp><p:txBody>${ap('x')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`] }))
add('pptx nested shapes invalid', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:cSld><p:spTree><p:sp><p:sp/><p:txBody>${ap('x')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`] }))
add('pptx paragraph in paragraph invalid', 'pptx', pptxPackage({ slides: [slide(`<a:p>${ap('x')}</a:p>`)] }))
add('pptx text in text', 'pptx', pptxPackage({ slides: [slide(`<a:p><a:t>a<a:t>b</a:t></a:p>`)] }))
add('pptx shape without paragraphs', 'pptx', pptxPackage({ slides: [slide('<a:p/>')] }))
add('pptx paragraph in second shape', 'pptx', pptxPackage({ slides: [slide('<a:p/>', ap('second shape'))] }))
add('pptx graphic frame ignored', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:cSld><p:spTree><p:graphicFrame><a:graphic><a:t>loose</a:t></a:graphic></p:graphicFrame><p:sp><p:txBody>${ap('x')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`] }))
add('pptx group shape with text inside ignored', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:cSld><p:spTree><p:grpSp><p:sp><p:txBody>${ap('in group')}</p:txBody></p:sp></p:grpSp><p:sp><p:txBody>${ap('outside')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`] }))
add('pptx shape in group shape text counted', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:cSld><p:spTree><p:grpSp><p:sp><p:txBody>${ap('in group')}</p:txBody></p:sp></p:grpSp></p:spTree></p:cSld></p:sld>`] }))
add('pptx presentation shape with p namespace text', 'pptx', pptxPackage({ slides: [slide(`<a:p><p:t>x</p:t></a:p>`)] }))
add('pptx shape with prefix', 'pptx', pptxPackage({ slides: [`<x:sld xmlns:x="${presentation}" xmlns:y="${drawing}"><x:cSld><x:spTree><x:sp><x:txBody><y:p><y:r><y:t>prefixed</y:t></y:r></y:p></x:txBody></x:sp></x:spTree></x:cSld></x:sld>`] }))
add('pptx shape default namespace', 'pptx', pptxPackage({ slides: [`<sld xmlns="${presentation}" xmlns:a="${drawing}"><cSld><spTree><sp><txBody><a:p><a:r><a:t>default</a:t></a:r></a:p></txBody></sp></spTree></cSld></sld>`] }))
add('pptx slide root wrong unsupported', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${drawing}"/>`] }))
add('pptx slide with unknown presentation element', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:transition/><p:cSld><p:spTree><p:sp><p:txBody>${ap('x')}</p:txBody></p:sp></p:spTree></p:cSld><p:timing/></p:sld>`] }))
add('pptx slide with office 2010 namespace element unsupported', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><p:cSld><p:spTree><p:sp><p:txBody>${ap('x')}</p:txBody></p:sp></p:spTree></p:cSld><p14:creationId/></p:sld>`] }))
add('pptx slide with alternate content ignored', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:AlternateContent/></p:sld>`] }))
add('pptx slide altChunk unsupported', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><p:altChunk/></p:sld>`] }))
add('pptx slide with comments and cdata', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"><!-- c --><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t><![CDATA[a<b]]></a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`] }))
add('pptx slide with astral', 'pptx', pptxPackage({ slides: [slide(ap('😀'))] }))
add('pptx slide with entities and newlines', 'pptx', pptxPackage({ slides: [slide(ap('&amp;&lt;&#13;&#10;&#9;&#160;'))] }))
add('pptx slide text split by chunk', 'pptx', pptxPackage({ slides: [slide(ap('x'.repeat(65535) + 'y'))] }))
add('pptx two slides', 'pptx', pptxPackage({ slides: [slide(ap('one')), slide(ap('two'))] }))
add('pptx three slides shapes numbered per slide', 'pptx', pptxPackage({ slides: [slide(ap('s1a'), ap('s1b')), slide(ap('s2a')), slide(ap('s3a'), ap('s3b'))] }))
add('pptx second slide invalid', 'pptx', pptxPackage({ slides: [slide(ap('one')), '<broken'] }))
add('pptx second slide wrong content type', 'pptx', pptxPackage({ slides: [slide(ap('one')), slide(ap('two'))], overrides: [['ppt/slides/slide2.xml', 'application/xml']] }))
add('pptx second slide rels hyperlink unsupported', 'pptx', pptxPackage({ slides: [slide(ap('one')), slide(ap('two'))], extra: [{ name: 'ppt/slides/_rels/slide2.xml.rels', data: relationships(relation('h', 'hyperlink', 'http://x')) }] }))
add('pptx second slide rels after truncation still validated', 'pptx', pptxPackage({
  slides: [slide(Array.from({ length: 1100 }, (_, index) => ap(`p${index}`))), slide(ap('two'))],
  extra: [{ name: 'ppt/slides/_rels/slide2.xml.rels', data: relationships(relation('h', 'hyperlink', 'http://x')) }]
}))
add('pptx second slide invalid after truncation not read', 'pptx', pptxPackage({
  slides: [slide(Array.from({ length: 1100 }, (_, index) => ap(`p${index}`))), '<broken']
}))
add('pptx slide rels layout ok', 'pptx', pptxPackage({ extra: [
  { name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('lay', 'slideLayout', '../slideLayouts/slideLayout1.xml')) },
  { name: 'ppt/slideLayouts/slideLayout1.xml', data: '<p:sldLayout/>' }
] }))
add('pptx slide rels notes ok', 'pptx', pptxPackage({ extra: [
  { name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('n', 'notesSlide', '../notesSlides/notesSlide1.xml')) },
  { name: 'ppt/notesSlides/notesSlide1.xml', data: '<p:notes/>' }
] }))
add('pptx slide rels image ok', 'pptx', pptxPackage({ extra: [
  { name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('i', 'image', '../media/image1.png')) },
  { name: 'ppt/media/image1.png', data: 'x' }
] }))
add('pptx slide rels image target missing invalid', 'pptx', pptxPackage({ extra: [{ name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('i', 'image', '../media/image1.png')) }] }))
add('pptx slide rels empty ok', 'pptx', pptxPackage({ extra: [{ name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships('') }] }))
add('pptx slide rels table ok', 'pptx', pptxPackage({ extra: [
  { name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('t', 'table', '../tables/table1.xml')) },
  { name: 'ppt/tables/table1.xml', data: '<a:tbl/>' }
] }))
add('pptx slide rels chart unsupported', 'pptx', pptxPackage({ extra: [{ name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('c', 'chart', '../charts/chart1.xml')) }] }))
add('pptx slide rels video unsupported', 'pptx', pptxPackage({ extra: [{ name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('v', 'video', '../media/video1.mp4')) }] }))
add('pptx slide rels wrong type for target', 'pptx', pptxPackage({ extra: [{ name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('i', 'image', '../slides/slide2.xml')) }] }))
add('pptx slide rels duplicate id invalid', 'pptx', pptxPackage({ extra: [{ name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships(relation('a', 'image', '../media/image1.png') + relation('a', 'image', '../media/image2.png')) }, { name: 'ppt/media/image1.png', data: 'x' }, { name: 'ppt/media/image2.png', data: 'x' }] }))
add('pptx slide rels without content type unsupported', 'pptx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.pptx, MIME.pptx], ['ppt/slides/slide1.xml', MIME.slide]], [['rels', MIME.relationships], ['xml', 'application/xml']]).replace('<Default Extension="rels"', '<Default Extension="rel"') },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.pptx)) },
  { name: MAIN.pptx, data: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="slide1"/></p:sldIdLst></p:presentation>` },
  { name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/slide1.xml')) },
  { name: 'ppt/slides/slide1.xml', data: slide(ap('x')) },
  { name: 'ppt/slides/_rels/slide1.xml.rels', data: relationships('') }
]))
add('pptx byte budget cut', 'pptx', pptxPackage({ slides: [slide(Array.from({ length: 300 }, (_, index) => ap('z'.repeat(200))))] }))
add('pptx paragraphs limit by segments', 'pptx', pptxPackage({ slides: [slide(Array.from({ length: 1024 }, (_, index) => ap(`p${index}`)))] }))
add('pptx many slides limit by entries', 'pptx', pptxPackage({ slides: Array.from({ length: 300 }, (_, index) => slide(ap(`s${index}`))) }))
add('pptx presentation root wrong unsupported', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${drawing}"/>` }))
add('pptx presentation no sldIdLst unsupported', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"/>` }))
add('pptx presentation empty sldIdLst unsupported', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst/></p:presentation>` }))
add('pptx presentation sldId outside list invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldId id="256" r:id="slide1"/></p:presentation>` }))
add('pptx presentation two lists invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="slide1"/></p:sldIdLst><p:sldIdLst/></p:presentation>` }))
add('pptx presentation list nested invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:x><p:sldIdLst><p:sldId id="256" r:id="slide1"/></p:sldIdLst></p:x></p:presentation>` }))
add('pptx presentation sldId nested invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:x><p:sldId id="256" r:id="slide1"/></p:x></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId without id invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId r:id="slide1"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId id 255 invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="255" r:id="slide1"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId id 256 ok', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="slide1"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId id max ok', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="2147483647" r:id="slide1"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId id too large invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="2147483648" r:id="slide1"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId id leading zero invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="0256" r:id="slide1"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId id zero invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="0" r:id="slide1"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId duplicate id invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="slide1"/><p:sldId id="256" r:id="slide2"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId without r id invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId unknown r id invalid', 'pptx', pptxPackage({ presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="nope"/></p:sldIdLst></p:presentation>` }))
add('pptx presentation sldId wrong relationship type invalid', 'pptx', pptxPackage({
  presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="notesMaster"/></p:sldIdLst></p:presentation>`,
  extra: [
    { name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('notesMaster', 'notesMaster', 'notesMasters/notesMaster1.xml')) },
    { name: 'ppt/notesMasters/notesMaster1.xml', data: '<p:notesMaster/>' }
  ]
}))
add('pptx presentation sldId duplicate target invalid', 'pptx', pptxPackage({
  presentation: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="slide1"/><p:sldId id="257" r:id="slide2"/></p:sldIdLst></p:presentation>`,
  extra: [{ name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/slide1.xml') + relation('slide2', 'slide', 'slides/slide1.xml')) }]
}))
add('pptx presentation rels target missing invalid', 'pptx', pptxPackage({ extra: [{ name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/missing.xml')) }] }))
add('pptx presentation rels part missing', 'pptx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.pptx, MIME.pptx], ['ppt/slides/slide1.xml', MIME.slide]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.pptx)) },
  { name: MAIN.pptx, data: `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst><p:sldId id="256" r:id="slide1"/></p:sldIdLst></p:presentation>` },
  { name: 'ppt/slides/slide1.xml', data: slide(ap('x')) }
]))
add('pptx presentation rels with notesMaster and master ok', 'pptx', pptxPackage({ extra: [
  { name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/slide1.xml') + relation('m', 'slideMaster', 'slideMasters/slideMaster1.xml') + relation('n', 'notesMaster', 'notesMasters/notesMaster1.xml')) },
  { name: 'ppt/slideMasters/slideMaster1.xml', data: '<p:sldMaster/>' },
  { name: 'ppt/notesMasters/notesMaster1.xml', data: '<p:notesMaster/>' }
] }))
add('pptx presentation rels presProps ok', 'pptx', pptxPackage({ extra: [{ name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/slide1.xml') + relation('p', 'presProps', 'presProps.xml')) }, { name: 'ppt/presProps.xml', data: '<p:presProps/>' }] }))
add('pptx presentation rels theme ok', 'pptx', pptxPackage({ extra: [{ name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/slide1.xml') + relation('t', 'theme', 'theme/theme1.xml')) }, { name: 'ppt/theme/theme1.xml', data: '<a:theme/>' }] }))
add('pptx presentation rels viewProps unsupported', 'pptx', pptxPackage({ extra: [{ name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/slide1.xml') + relation('v', 'viewProps', 'viewProps.xml')) }] }))
add('pptx presentation rels tableStyles unsupported', 'pptx', pptxPackage({ extra: [{ name: 'ppt/_rels/presentation.xml.rels', data: relationships(relation('slide1', 'slide', 'slides/slide1.xml') + relation('ts', 'tableStyles', 'tableStyles.xml')) }] }))
add('pptx slide part wrong content type unsupported', 'pptx', pptxPackage({ overrides: [['ppt/slides/slide1.xml', 'application/xml']] }))
add('pptx no text', 'pptx', pptxPackage({ slides: [`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}"/>`] }))
add('pptx compressed', 'pptx', pptxPackage({ compression: 'deflate' }))
add('pptx main override missing unsupported', 'pptx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.pptx)) },
  { name: MAIN.pptx, data: '<p:presentation/>' }
]))

// --- zip level ---------------------------------------------------------------------------------
add('docx zip with directory entries', 'docx', makeZip([
  { name: 'word/', data: '' },
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` }
]))
// Entry names in UTF-8 (the fixture builder only writes ASCII names).
const utf8Package = (extraName) =>
  build(
    [
      { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
      { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
      { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` },
      { name: extraName, data: 'x', flags: 0x800 }
    ],
    {}
  )
add('docx zip entry name nfc with unassigned code point', 'docx', utf8Package('word/x\u0301\u05c8.xml'))
add('docx zip entry name nfc with other unassigned code points', 'docx', utf8Package('word/x\u0301\u1aee\u10ecc.xml'))
add('docx zip entry name nfc with unassigned code point before combining', 'docx', utf8Package('word/x\u05c8\u0301.xml'))
add('docx zip entry name not nfc', 'docx', utf8Package('word/xe\u0301.xml'))
add('docx zip entry name not nfc before unassigned code point', 'docx', utf8Package('word/xe\u0301\u05c8.xml'))
add('docx zip entry name not nfc after unassigned code point', 'docx', utf8Package('word/x\u05c8e\u0301.xml'))
add('docx zip entry name astral nfc', 'docx', utf8Package('word/x\U0001f600.xml'.replace('\\U0001f600', String.fromCodePoint(0x1f600))))
// --- empty strings: the legacy tests `!value`, so "" is "no value" --------------------------------------
add('docx relationship type empty invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="main" Type="" Target="word/document.xml"/>` }))
add('docx relationship target empty unsupported by the reader', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="main" Type="${rel}/officeDocument" Target=""/>` }))
add('docx relationship target empty after prefixed invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship xmlns:x="urn:x" Id="main" Type="${rel}/officeDocument" x:Target="word/document.xml" Target=""/>` }))
add('docx relationship id empty invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship Id="" Type="${rel}/officeDocument" Target="word/document.xml"/>` }))
// `TargetMode=""` is not 'Internal' (strict compare, not truthiness): UNSUPPORTED like any other mode.
add('docx relationship target mode empty unsupported', 'docx', docxPackage(p('x'), { rels: relation('main', 'officeDocument', MAIN.docx, ' TargetMode=""') }))
add('docx relationship type empty after prefixed invalid', 'docx', docxPackage(p('x'), { rels: `<Relationship xmlns:x="urn:x" Id="main" x:Type="${rel}/officeDocument" Type="" Target="word/document.xml"/>` }))
const workbookRaw = (sheets) => `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets>${sheets}</sheets></workbook>`
add('xlsx sheet relationship id empty invalid', 'xlsx', xlsxPackage({ workbook: workbookRaw('<sheet name="Sheet1" sheetId="1" r:id=""/>') }))
add('xlsx sheet name empty invalid', 'xlsx', xlsxPackage({ workbook: workbookRaw('<sheet name="" sheetId="1" r:id="sheet1"/>') }))
add('xlsx sheet id empty invalid', 'xlsx', xlsxPackage({ workbook: workbookRaw('<sheet name="Sheet1" sheetId="" r:id="sheet1"/>') }))
add('xlsx cell type empty is a number', 'xlsx', xlsxPackage({ sheets: [['sheet1', worksheet('<c r="A1" t=""><v>7</v></c>')]] }))
add('xlsx shared string index empty invalid', 'xlsx', xlsxPackage({ sharedStrings: sst('x'), sheets: [['sheet1', worksheet(c('A1', v(''), 's'))]] }))
const presentationRaw = (ids) => `<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}"><p:sldIdLst>${ids}</p:sldIdLst></p:presentation>`
add('pptx slide relationship id empty invalid', 'pptx', pptxPackage({ presentation: presentationRaw('<p:sldId id="256" r:id=""/>') }))
add('pptx slide id empty invalid', 'pptx', pptxPackage({ presentation: presentationRaw('<p:sldId id="" r:id="slide1"/>') }))
const typesPackage = (typesXml) =>
  makeZip([
    { name: '[Content_Types].xml', data: typesXml },
    { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
    { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` }
  ])
const typesWith = (extra, defaults = `<Default Extension="rels" ContentType="${MIME.relationships}"/><Default Extension="xml" ContentType="application/xml"/>`) =>
  `<Types xmlns="${types}">${defaults}${extra}</Types>`
add('docx content types content type empty invalid', 'docx', typesPackage(typesWith(`<Override PartName="/a" ContentType=""/>`)))
add('docx content types default content type empty invalid', 'docx', typesPackage(typesWith('', `<Default Extension="rels" ContentType=""/>`)))
add('docx content types part name empty invalid', 'docx', typesPackage(typesWith(`<Override PartName="" ContentType="a/b"/>`)))
add('docx content types part name slash only invalid', 'docx', typesPackage(typesWith(`<Override PartName="/" ContentType="a/b"/>`)))
add('docx zip with media entry', 'docx', docxPackage(p('x'), { extra: [{ name: 'word/media/image1.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }] }))
add('docx zip with corrupted crc in unused part', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` },
  { name: 'word/unused.xml', data: 'x', corruptCrc: true }
]))
add('docx zip with corrupted crc in main', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>`, corruptCrc: true }
]))
add('docx zip with zip64 extra', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>`, extra: Uint8Array.from([0x01, 0x00, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]) }
]))
add('docx zip with local name mismatch', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>`, localName: 'word/other.xml' }
]))
add('docx zip with comment', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` }
], new TextEncoder().encode('comment')))
add('docx zip main with data descriptor', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>`, descriptor: true }
]))
add('docx zip main with flags bit zero', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>`, flags: 1 }
]))
add('docx zip duplicate entry names', 'docx', makeZip([
  { name: '[Content_Types].xml', data: contentTypes([[MAIN.docx, MIME.docx]]) },
  { name: '_rels/.rels', data: relationships(relation('main', 'officeDocument', MAIN.docx)) },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('x')}</w:body></w:document>` },
  { name: MAIN.docx, data: `<w:document xmlns:w="${word}"><w:body>${p('y')}</w:body></w:document>` }
]))
add('docx zip not a zip', 'docx', new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]))
add('docx zip truncated', 'docx', fixtures.docx.slice(0, 40))

const results = []
const tally = {}
for (const { name, format, zip } of cases) {
  let frame
  try {
    const outcome = await extractOoxmlText(zip, JOB_ID, format)
    frame = serializeDocumentTextResult(outcome, JOB_ID, format)
  } catch (error) {
    frame = `THROWS: ${error && error.message ? error.message : String(error)}`
  }
  results.push({ name, format, zip: packBytes(zip), frame: packString(frame) })
  const code = frame.startsWith('THROWS') ? 'THROWS' : JSON.parse(frame).ok ? 'ok' + (JSON.parse(frame).truncated ? ' truncated' : '') : JSON.parse(frame).code
  tally[code] = (tally[code] || 0) + 1
}
writeFileSync(new URL('../tests/data/ooxml-reference.json', import.meta.url), JSON.stringify(results))
console.log('wrote', results.length, 'cases', JSON.stringify(tally))
