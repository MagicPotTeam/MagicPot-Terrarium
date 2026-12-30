// Writes tests/data/scale-reference.json: what the LEGACY extractor answers for packages whose
// size makes a linear lookup or a copy per element matter (tens of thousands of cells,
// overrides, defaults, attributes or namespace declarations). The packages are built again by
// tests/scale.rs, so only the answers are stored, as summaries (code or segment count,
// truncated, first and last segment).
//   node --no-warnings --import ./tools/ts-loader.mjs tools/gen-scale-reference.mjs
import { writeFileSync } from 'node:fs'
import { serializeDocumentTextResult } from '../../app/src/main/agentLocalFiles/documents/documentWorkerWire.ts'
import { extractOoxmlText } from '../../app/src/main/agentLocalFiles/documents/ooxmlTextExtractor.ts'
import { makeZip } from '../../app/src/main/agentLocalFiles/documents/__fixtures__/documentFixtures.ts'

const JOB_ID = '0123456789abcdef0123456789abcdef'
const types = 'http://schemas.openxmlformats.org/package/2006/content-types'
const opc = 'http://schemas.openxmlformats.org/package/2006/relationships'
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const sheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const MIME = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  worksheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
  relationships: 'application/vnd.openxmlformats-package.relationships+xml'
}
const defaults = `<Default Extension="rels" ContentType="${MIME.relationships}"/><Default Extension="xml" ContentType="application/xml"/>`
const contentTypes = (overrides, more = '') =>
  `<Types xmlns="${types}">${defaults}${overrides.map(([part, type]) => `<Override PartName="/${part}" ContentType="${type}"/>`).join('')}${more}</Types>`
const relationships = (content) => `<Relationships xmlns="${opc}">${content}</Relationships>`
const mainRel = (target) => `<Relationship Id="main" Type="${rel}/officeDocument" Target="${target}"/>`
const zip = (entries) => makeZip(entries.map((entry) => ({ compression: 'deflate', ...entry })))

const docx = ({ document, moreTypes = '' }) =>
  zip([
    { name: '[Content_Types].xml', data: contentTypes([['word/document.xml', MIME.docx]], moreTypes) },
    { name: '_rels/.rels', data: relationships(mainRel('word/document.xml')) },
    { name: 'word/document.xml', data: document }
  ])
const body = (content, rootAttributes = '', bodyAttributes = '') =>
  `<w:document xmlns:w="${word}"${rootAttributes}><w:body${bodyAttributes}>${content}</w:body></w:document>`
const p = (text, attributes = '') => `<w:p${attributes}><w:r><w:t>${text}</w:t></w:r></w:p>`
const xlsx = (sheetXml) =>
  zip([
    { name: '[Content_Types].xml', data: contentTypes([['xl/workbook.xml', MIME.xlsx], ['xl/worksheets/sheet1.xml', MIME.worksheet]]) },
    { name: '_rels/.rels', data: relationships(mainRel('xl/workbook.xml')) },
    { name: 'xl/workbook.xml', data: `<workbook xmlns="${sheetNs}" xmlns:r="${rel}"><sheets><sheet name="Sheet1" sheetId="1" r:id="sheet1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(`<Relationship Id="sheet1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/>`) },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml }
  ])
const repeat = (count, make) => Array.from({ length: count }, (_, index) => make(index)).join('')
const emptyCells = (count) =>
  `<worksheet xmlns="${sheetNs}"><sheetData><row r="1">${repeat(count, (index) => `<c r="A${index + 1}"/>`)}<c r="B1" t="inlineStr"><is><t>hello</t></is></c></row></sheetData></worksheet>`
const valueCells = (count) =>
  `<worksheet xmlns="${sheetNs}"><sheetData>${repeat(count, (index) => `<row r="${index + 1}"><c r="A${index + 1}"><v>${index}</v></c></row>`)}</sheetData></worksheet>`
// A workbook with shared strings, and free choice of the workbook XML.
const SHARED = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml'
// A workbook with several sheets, all with the same XML.
const xlsxSheets = (count, sheetXml) =>
  zip([
    { name: '[Content_Types].xml', data: contentTypes([['xl/workbook.xml', MIME.xlsx], ...Array.from({ length: count }, (_, index) => [`xl/worksheets/sheet${index + 1}.xml`, MIME.worksheet])]) },
    { name: '_rels/.rels', data: relationships(mainRel('xl/workbook.xml')) },
    { name: 'xl/workbook.xml', data: `<workbook xmlns="${sheetNs}" xmlns:r="${rel}"><sheets>${repeat(count, (index) => `<sheet name="Sheet${index + 1}" sheetId="${index + 1}" r:id="sheet${index + 1}"/>`)}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(repeat(count, (index) => `<Relationship Id="sheet${index + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`)) },
    ...Array.from({ length: count }, (_, index) => ({ name: `xl/worksheets/sheet${index + 1}.xml`, data: sheetXml }))
  ])
const nestedDeclarations = (levels, declarations, tags, attributes, tagName = 'x') => {
  let declared = ''
  for (let index = 0; index < declarations; index += 1) declared += ` xmlns:p${String(index).padStart(3, '0')}="u"`
  let attributeText = ''
  for (let index = 0; index < attributes; index += 1) {
    attributeText += ` q:${String.fromCharCode(97 + Math.floor(index / 26), 97 + (index % 26))}=""`
  }
  return `<worksheet xmlns="${sheetNs}" xmlns:q="u">${`<a${declared}>`.repeat(levels)}${`<${tagName}${attributeText}/>`.repeat(tags)}${'</a>'.repeat(levels)}</worksheet>`
}
const threeLetterAttributes = (count) => {
  let out = ''
  for (let index = 0; index < count; index += 1) {
    out += ` x:${String.fromCharCode(97 + (Math.floor(index / 676) % 26), 97 + (Math.floor(index / 26) % 26), 97 + (index % 26))}=""`
  }
  return out
}
// A sheet whose name is `nameDigits` long, with `relationshipCount`
// relationships in its relationships part.
const longNamedSheet = (nameDigits, relationshipCount, relationship = '<Relationship Target="a"/>') => {
  const sheet = `sheet1${'7'.repeat(nameDigits)}.xml`
  return zip([
    { name: '[Content_Types].xml', data: contentTypes([['xl/workbook.xml', MIME.xlsx], [`xl/worksheets/${sheet}`, MIME.worksheet]]) },
    { name: '_rels/.rels', data: relationships(mainRel('xl/workbook.xml')) },
    { name: 'xl/workbook.xml', data: workbookXml() },
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(`<Relationship Id="sheet1" Type="${rel}/worksheet" Target="worksheets/${sheet}"/>`) },
    { name: `xl/worksheets/${sheet}`, data: `<worksheet xmlns="${sheetNs}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>hello</t></is></c></row></sheetData></worksheet>` },
    { name: `xl/worksheets/_rels/${sheet}.rels`, data: relationships(relationship.repeat(relationshipCount)) }
  ])
}
const workbookXml = (extra = '') =>
  `<workbook xmlns="${sheetNs}" xmlns:r="${rel}"><sheets><sheet name="Sheet1" sheetId="1" r:id="sheet1"/></sheets>${extra}</workbook>`
const xlsxShared = (sheetXml, sharedXml, workbook = workbookXml()) =>
  zip([
    { name: '[Content_Types].xml', data: contentTypes([['xl/workbook.xml', MIME.xlsx], ['xl/worksheets/sheet1.xml', MIME.worksheet], ['xl/sharedStrings.xml', SHARED]]) },
    { name: '_rels/.rels', data: relationships(mainRel('xl/workbook.xml')) },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: relationships(`<Relationship Id="sheet1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="shared" Type="${rel}/sharedStrings" Target="sharedStrings.xml"/>`) },
    { name: 'xl/sharedStrings.xml', data: sharedXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml }
  ])
const sharedCells = (count) =>
  `<worksheet xmlns="${sheetNs}"><sheetData>${repeat(count, (row) => `<row r="${row + 1}"><c r="A${row + 1}" t="s"><v>0</v></c></row>`)}</sheetData></worksheet>`
const oneShared = (length) => `<sst xmlns="${sheetNs}"><si><t>${'s'.repeat(length)}</t></si></sst>`
const heavyName = (length) => `H${'e'.repeat(length - 1)}`
const sheetWithHeavyElement = (nameLength, children) => {
  const name = heavyName(nameLength)
  return `<worksheet xmlns="${sheetNs}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>hello</t></is></c></row></sheetData><${name}>${'<x/>'.repeat(children)}</${name}></worksheet>`
}
const workbookWithHeavyElement = (nameLength, children) => {
  const name = heavyName(nameLength)
  return workbookXml(`<${name}>${'<x/>'.repeat(children)}</${name}>`)
}

const cases = [
  ['xlsx empty cells 99990', 'xlsx', () => xlsx(emptyCells(99990))],
  ['xlsx value cells 30000', 'xlsx', () => xlsx(valueCells(30000))],
  ['docx content types 87000 overrides', 'docx', () => docx({ document: body(p('hello')), moreTypes: repeat(87000, (index) => `<Override PartName="/a${index}" ContentType="a/b"/>`) })],
  ['docx content types 50000 defaults', 'docx', () => docx({ document: body(p('hello')), moreTypes: repeat(50000, (index) => `<Default Extension="e${index}" ContentType="a/b"/>`) })],
  ['docx 100000 attributes on one tag', 'docx', () => docx({ document: body(p('hello', repeat(100000, (index) => ` a${index}=""`))) })],
  ['docx 50000 namespace declarations', 'docx', () => docx({ document: body(repeat(2000, () => p('hello')), repeat(50000, (index) => ` xmlns:p${index}="u"`)) })],
  ['docx heavy parent 3 MB attribute 50000 children', 'docx', () => docx({ document: body(p('hello') + repeat(50000, () => '<w:p/>'), '', ` a="${'x'.repeat(3 * 1024 * 1024)}"`) })],
  ['docx 20000 paragraphs', 'docx', () => docx({ document: body(repeat(20000, (index) => p(`paragraph ${index}`))) })],
  ['xlsx shared string 2 MB 49998 cells', 'xlsx', () => xlsxShared(sharedCells(49998), oneShared(2 * 1024 * 1024))],
  ['xlsx shared string 200 KB 20000 cells', 'xlsx', () => xlsxShared(sharedCells(20000), oneShared(200 * 1024))],
  ['xlsx sheet heavy element name 1500 KB 50000 children', 'xlsx', () => xlsxShared(sheetWithHeavyElement(1500 * 1024, 50000), oneShared(4))],
  ['xlsx workbook heavy element name 1500 KB 50000 children', 'xlsx', () => xlsxShared(sharedCells(2), oneShared(4), workbookWithHeavyElement(1500 * 1024, 50000))],
  ['docx waka bang 65530 a at start', 'docx', () => docx({ document: `<!${'a'.repeat(65530)}` })],
  ['docx waka bang 600000 a in body', 'docx', () => docx({ document: body(`${p('hello')}<!${'a'.repeat(600000)}`) })],
  // The duplicate check of attributes and the XML declaration.
  ['docx huge namespace URI 1500 KB 50000 prefixed attributes', 'docx', () => docx({ document: body(p('hello') + '<w:p x:k="1"/>'.repeat(50000), ` xmlns:x="urn:${'u'.repeat(1500 * 1024)}"`) })],
  ['docx huge namespace URI 1500 KB 50000 tags two prefixed attributes', 'docx', () => docx({ document: body(p('hello') + '<w:p x:a="1" x:bb="1"/>'.repeat(50000), ` xmlns:x="urn:${'u'.repeat(1500 * 1024)}"`) })],
  ['docx xml declaration 3.8 MB version then 9362 declarations', 'docx', () => docx({ document: `<?xml version="1.${'0'.repeat(59 * 65536 - 20)}"?>${'<?xml?>'.repeat(9362)}  ` })],
  // Resolving a prefix used to look through the declarations of every
  // open tag; 62 levels of 600 declarations, and 11000 inner tags with 40 prefixed attributes.
  ['xlsx nested declarations 62 levels 600 each 11000 tags 40 prefixed attributes two sheets', 'xlsx', () => xlsxSheets(2, nestedDeclarations(62, 600, 11000, 40))],
  // 10000 keys of one length under one URI on each of 12 tags, so that a
  // comparison which reads the URI's content does so for every key.
  ['docx 12 tags 10000 equal length attributes under a 16370 unit URI', 'docx', () => docx({ document: body(p('hello') + `<w:p${threeLetterAttributes(10000)}/>`.repeat(12), ` xmlns:x="urn:${'u'.repeat(16366)}"`) })],
  // The source part's name used to be scanned for every relationship.
  ['xlsx sheet name 65000 characters 99990 relationships without id', 'xlsx', () => longNamedSheet(65000, 99990)]
]

// A segment as the reference keeps it: a text longer than 64 characters by its length and
// its ends, so that the reference file stays small (tests/scale.rs does the same).
const shorten = (segment) => {
  const out = {}
  for (const [key, value] of Object.entries(segment)) {
    if (key === 'text' && [...value].length > 64) {
      const chars = [...value]
      out.text = { chars: chars.length, head: chars.slice(0, 16).join(''), tail: chars.slice(-8).join('') }
    } else out[key] = value
  }
  return out
}
const results = []
for (const [name, format, make] of cases) {
  const bytes = make()
  const started = performance.now()
  const outcome = await extractOoxmlText(bytes, JOB_ID, format)
  const ms = Math.round(performance.now() - started)
  const frame = JSON.parse(serializeDocumentTextResult(outcome, JOB_ID, format))
  const result = { name, format, bytes: bytes.length, legacyMs: ms }
  if (!frame.ok) result.code = frame.code
  else {
    result.segments = frame.segments.length
    result.truncated = frame.truncated
    result.first = shorten(frame.segments[0])
    result.last = shorten(frame.segments[frame.segments.length - 1])
  }
  results.push(result)
}
// The legacy stops at a deadline of its own and then answers CANCELLED. On a busy machine that
// happens to the slowest cases here, and such an answer must not become the reference.
const cancelled = results.filter((result) => result.code === 'CANCELLED')
if (cancelled.length > 0) {
  throw new Error(
    `The legacy ran out of time, nothing was written; run this again on an idle machine: ${cancelled.map((result) => result.name).join('; ')}`
  )
}
// The legacy's time is reported on the terminal only: the data file must come out the same on
// every run.
writeFileSync(
  new URL('../tests/data/scale-reference.json', import.meta.url),
  JSON.stringify(
    results.map(({ legacyMs, ...result }) => result),
    null,
    1
  )
)
console.log(results.map((result) => `${result.name}: ${result.code ?? `ok ${result.segments} segments truncated=${result.truncated}`} (legacy ${result.legacyMs} ms)`).join('\n'))
