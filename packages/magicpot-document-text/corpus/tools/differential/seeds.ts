// Seeds for the generator: every docx/xlsx/pptx request of the corpus (the frames are decoded
// back to bytes) plus three small hand-made packages, so that cheap inputs exist too.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeEntry, pack, parseZip } from './zip'
import type { Format } from './types'

export type Seed = {
  id: string
  format: Format
  bytes: Buffer
  /** The container parses into the ZIP model (needed for part-level mutations). */
  zipOk: boolean
  /** Outcome the corpus recorded for the unmutated bytes; the hand-made packages are 'ok'. */
  outcome?: 'ok' | 'NO_TEXT' | 'failure' | 'exit-2'
  weight: number
}

const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types'

function differentialDir(start: string): string {
  let dir = start
  for (;;) {
    if (fs.existsSync(path.join(dir, 'fuzz.ts')) && fs.existsSync(path.join(dir, 'run.mjs')))
      return dir
    const parent = path.dirname(dir)
    if (parent === dir) throw new Error('differential tools folder not found')
    dir = parent
  }
}

const here = differentialDir(path.dirname(fileURLToPath(import.meta.url)))
const corpusDir = path.resolve(here, '..', '..')

function minimalDocx(): Buffer {
  return pack([
    makeEntry(
      '[Content_Types].xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`
      )
    ),
    makeEntry(
      '_rels/.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="word/document.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'word/_rels/document.xml.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/styles" Target="styles.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'word/document.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
          '<w:p><w:r><w:t>First paragraph</w:t></w:r><w:r><w:t xml:space="preserve"> and more</w:t></w:r></w:p>' +
          '<w:p><w:r><w:t>tab</w:t><w:tab/><w:br/><w:t>after break</w:t></w:r></w:p>' +
          '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>cell A1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>cell B1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
          '<w:p><w:r><w:t>日本語 🙂 مرحبا e\u0301</w:t></w:r></w:p>' +
          '<w:p/>' +
          '<w:sectPr/></w:body></w:document>'
      )
    ),
    makeEntry(
      'word/styles.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr/></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>'
      )
    )
  ])
}

function minimalXlsx(): Buffer {
  return pack([
    makeEntry(
      '[Content_Types].xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`
      )
    ),
    makeEntry(
      '_rels/.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'xl/workbook.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
          '<sheet name="Sheet1" sheetId="1" r:id="rId1"/><sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/>' +
          '</sheets></workbook>'
      )
    ),
    makeEntry(
      'xl/_rels/workbook.xml.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${OFFICE}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${OFFICE}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId4" Type="${OFFICE}/styles" Target="styles.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'xl/sharedStrings.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">' +
          '<si><t>shared text</t></si><si><t xml:space="preserve">  padded  </t></si><si><r><rPr><b/></rPr><t>bold </t></r><r><t>plain</t></r></si><si><t>日本語 🙂</t></si></sst>'
      )
    ),
    makeEntry(
      'xl/worksheets/sheet1.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
          '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c><c r="C1" t="b"><v>1</v></c><c r="D1" t="e"><v>#N/A</v></c></row>' +
          '<row r="2"><c r="A2" t="str"><f>A1&amp;B1</f><v>result</v></c><c r="B2" t="inlineStr"><is><t>inline</t></is></c><c r="C2" t="s"><v>2</v></c></row>' +
          '<row r="3"><c r="A3"><v>1.10</v></c><c r="B3" s="1"><v>44941</v></c><c r="C3" t="s"><v>3</v></c></row>' +
          '</sheetData><mergeCells count="1"><mergeCell ref="A5:B6"/></mergeCells></worksheet>'
      )
    ),
    makeEntry(
      'xl/worksheets/sheet2.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c></row></sheetData></worksheet>'
      )
    ),
    makeEntry(
      'xl/styles.xml',
      Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/></cellXfs></styleSheet>'
      )
    )
  ])
}

function minimalPptx(): Buffer {
  const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
  const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
  return pack([
    makeEntry(
      '[Content_Types].xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/></Types>`
      )
    ),
    makeEntry(
      '_rels/.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'ppt/presentation.xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${OFFICE}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`
      )
    ),
    makeEntry(
      'ppt/_rels/presentation.xml.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${OFFICE}/slide" Target="slides/slide1.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'ppt/slides/_rels/slide1.xml.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'ppt/slides/slide1.xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${OFFICE}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
          '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Slide title</a:t></a:r></a:p><a:p><a:r><a:t>second </a:t></a:r><a:r><a:t>paragraph</a:t></a:r><a:br/><a:r><a:t>after break</a:t></a:r></a:p><a:p><a:fld id="{1}" type="slidenum"><a:t>1</a:t></a:fld></a:p></p:txBody></p:sp>' +
          '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="3" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="4" name="Inner"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>日本語 🙂 مرحبا</a:t></a:r></a:p></p:txBody></p:sp></p:grpSp>' +
          '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="1" cy="1"/></p:xfrm><a:graphic><a:graphicData uri="table"><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>cell</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>' +
          '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>'
      )
    ),
    makeEntry(
      'ppt/slideMasters/slideMaster1.xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${OFFICE}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title Placeholder"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>Click to edit Master title style</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`
      )
    ),
    makeEntry(
      'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`
      )
    ),
    makeEntry(
      'ppt/slideLayouts/slideLayout1.xml',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="${A}" xmlns:p="${P}" xmlns:r="${OFFICE}" type="blank"><p:cSld name="Blank"><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>Layout text</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>`
      )
    ),
    makeEntry(
      'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${OFFICE}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`
      )
    )
  ])
}

export function loadSeeds(only: Format | undefined): Seed[] {
  const seeds: Seed[] = []
  const manifest = JSON.parse(fs.readFileSync(path.join(corpusDir, 'manifest.json'), 'utf8')) as {
    cases: Array<{ id: string; format: string | null; ok?: boolean; expect: string }>
  }
  for (const entry of manifest.cases) {
    if (entry.format !== 'docx' && entry.format !== 'xlsx' && entry.format !== 'pptx') continue
    if (only && entry.format !== only) continue
    let bytes: Buffer
    try {
      const frame = JSON.parse(
        fs.readFileSync(path.join(corpusDir, 'cases', `${entry.id}.request.frame`), 'utf8')
      ) as { bytes: string }
      bytes = Buffer.from(frame.bytes, 'base64')
    } catch {
      continue
    }
    const outcome = entry.expect === 'exit-2' ? 'exit-2' : entry.ok ? 'ok' : 'failure'
    seeds.push(makeSeed(entry.id, entry.format, bytes, outcome))
  }
  for (const [format, bytes] of [
    ['docx', minimalDocx()],
    ['xlsx', minimalXlsx()],
    ['pptx', minimalPptx()]
  ] as Array<[Format, Buffer]>) {
    if (!only || only === format) seeds.push(makeSeed(`minimal-${format}`, format, bytes, 'ok'))
  }
  return seeds
}

function makeSeed(
  id: string,
  format: Format,
  bytes: Buffer,
  outcome: 'ok' | 'NO_TEXT' | 'failure' | 'exit-2'
): Seed {
  const zipOk = parseZip(bytes) !== null
  // Small packages are favoured (they are cheap to run). Packages whose text the old implementation
  // extracts are favoured too, so that part-level mutations mostly start from a working document;
  // refused containers stay available at a lower weight.
  const byOutcome = outcome === 'ok' ? 1 : outcome === 'NO_TEXT' ? 0.3 : 0.03
  const weight = (1 / Math.sqrt(Math.max(bytes.length, 1))) * byOutcome * (zipOk ? 1 : 0.2)
  return { id, format, bytes, zipOk, outcome, weight }
}
