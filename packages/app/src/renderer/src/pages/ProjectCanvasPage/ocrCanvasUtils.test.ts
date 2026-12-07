import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  buildBboxToCellIdsMap,
  buildCanvasPreviewSheetsFromOcrResult,
  buildOcrResultHtml,
  isNormalizedOcrBox,
  OCR_RESULT_CSS
} from './ocrCanvasUtils'

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex')

const sampleOcrResult = {
  kind: 'table' as const,
  text: 'Alpha',
  sourceImageUrl: 'file:///C:/demo/source.png',
  boxes: [
    { id: 'box-1', x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
    { id: 'box-2', x: 120, y: 240, width: 80, height: 32 }
  ],
  sheets: [
    {
      id: 'sheet-1',
      name: 'Sheet 1',
      rows: 1,
      cols: 2,
      cells: [
        { id: 'cell-1', row: 0, col: 0, text: 'Alpha', bboxIds: ['box-1'], confidence: 0.92 },
        { id: 'cell-2', row: 0, col: 1, text: 'Beta', bboxIds: ['box-1', 'box-2'] }
      ]
    }
  ]
}

describe('ocrCanvasUtils', () => {
  it('builds OCR HTML with cell and bbox mapping attributes', () => {
    const html = buildOcrResultHtml(sampleOcrResult, 'result.xlsx')

    expect(html).toContain('data-ocr-cell-id="cell-1"')
    expect(html).toContain('data-ocr-bbox-ids="box-1"')
    expect(html).toContain('data-ocr-bbox-ids="box-1,box-2"')
    expect(html).toContain('result.xlsx')
  })

  it('keeps the OCR HTML output byte-identical, with its stylesheet still embedded', () => {
    // Length and SHA-256 of each output, taken before the CSS moved into OCR_RESULT_CSS. The PNG and
    // overview export render this raw HTML, so it must keep its embedded <style> unchanged.
    const outputs = [
      buildOcrResultHtml(sampleOcrResult, 'result.xlsx'),
      buildOcrResultHtml({ kind: 'document', text: 'Plain <b>text</b> & more', boxes: [] }),
      buildOcrResultHtml({ kind: 'table', boxes: [] })
    ]

    expect(outputs.map((html) => [html.length, sha256(html)])).toEqual([
      [3593, 'b2980de98f1600a83907523dfc50bdd4fab50d728217e1c58086371858604c3e'],
      [2966, '11bf86c314f0d53b3aeeecf27bd4d6e746a6b943f1c0d41b6634231188fa8bc2'],
      [2942, '538fcde10ffaefbd085faaedb52a4d6ecc2bdbed3da7ef86313a06f92770c7cb']
    ])
    for (const html of outputs) {
      expect(html.startsWith(`\n    <style>${OCR_RESULT_CSS}    </style>\n`)).toBe(true)
    }
  })

  it('exports the OCR stylesheet with the rule order the hover cascade relies on', () => {
    const selectors = Array.from(OCR_RESULT_CSS.matchAll(/^\s*([^{}\n]+?)\s*[{,]\s*$/gm), (match) =>
      match[1].trim()
    )

    expect(selectors).toEqual([
      '.mp-ocr-root',
      '.mp-ocr-header',
      '.mp-ocr-title',
      '.mp-ocr-subtitle',
      '.mp-ocr-badge',
      '.mp-ocr-sheet + .mp-ocr-sheet',
      '.mp-ocr-sheet-title',
      '.mp-ocr-sheet-meta',
      '.mp-ocr-table-wrap',
      '.mp-ocr-table',
      '.mp-ocr-cell',
      '.mp-ocr-cell:hover',
      '.mp-ocr-cell.is-active',
      '.mp-ocr-cell.is-active',
      '.mp-ocr-cell-text',
      '.mp-ocr-cell-meta',
      '.mp-ocr-empty'
    ])
    expect(OCR_RESULT_CSS).not.toMatch(/<\/?style/i)
  })

  it('builds inverse bbox-to-cell mappings for hover linking', () => {
    expect(buildBboxToCellIdsMap(sampleOcrResult)).toEqual({
      'box-1': ['cell-1', 'cell-2'],
      'box-2': ['cell-2']
    })
  })

  it('converts OCR sheets into linked canvas spreadsheet previews', () => {
    expect(buildCanvasPreviewSheetsFromOcrResult(sampleOcrResult)).toEqual([
      {
        id: 'sheet-1',
        name: 'Sheet 1',
        rows: 1,
        cols: 2,
        cells: [
          {
            row: 1,
            col: 1,
            text: 'Alpha',
            ocrCellId: 'cell-1',
            ocrBboxIds: ['box-1']
          },
          {
            row: 1,
            col: 2,
            text: 'Beta',
            ocrCellId: 'cell-2',
            ocrBboxIds: ['box-1', 'box-2']
          }
        ]
      }
    ])
  })

  it('detects normalized OCR boxes', () => {
    expect(isNormalizedOcrBox(sampleOcrResult.boxes[0])).toBe(true)
    expect(isNormalizedOcrBox(sampleOcrResult.boxes[1])).toBe(false)
  })
})
