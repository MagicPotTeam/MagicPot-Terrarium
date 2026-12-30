import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('fs')
vi.unmock('node:fs/promises')
vi.unmock('fs/promises')

import { runDocumentWorker, type DocumentWorkerPort } from './documentWorkerRuntime'
import type { DocumentTextFailureCode } from './documentSchema'

/**
 * Byte-for-byte check of the document text corpus (packages/magicpot-document-text/corpus): every
 * stored request frame goes through the old worker runtime, and the frame it answers must equal
 * the stored response frame. With MAGICPOT_DOCUMENT_TEXT_CORPUS=write the answers are written back
 * instead; that is the only situation in which this file touches the disk.
 */
type CorpusCase = {
  id: string
  format: string | null
  origin: string
  expect: 'answer' | 'exit-2'
  ok?: boolean
  code?: DocumentTextFailureCode
  requestSha256: string
  responseSha256?: string
}
type Manifest = {
  protocol: 'magicpot-document-text-corpus/v1'
  cases: CorpusCase[]
  omitted: Array<{ from: string; what: string; why: string; count?: number }>
}

const corpusDir = fileURLToPath(
  new URL('../../../../../magicpot-document-text/corpus/', import.meta.url)
)
const casesDir = path.join(corpusDir, 'cases')
const manifestPath = path.join(corpusDir, 'manifest.json')
const writing = process.env.MAGICPOT_DOCUMENT_TEXT_CORPUS === 'write'
const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Manifest
const settled = { interval: 1, timeout: 10_000 }

/** Runs one frame through the old worker with a fake port; the receipt protocol is kept exact. */
async function ask(frame: string): Promise<{ posted: string[]; exits: number[] }> {
  const port = new EventEmitter() as EventEmitter & DocumentWorkerPort
  const posted: string[] = []
  const exits: number[] = []
  port.postMessage = (message) => {
    posted.push(message)
  }
  runDocumentWorker(
    port,
    (code) => exits.push(code),
    async () => {
      throw new Error('the pdf runtime is not part of the corpus')
    }
  )
  port.emit('message', { data: frame })
  await vi.waitFor(() => expect(posted.length + exits.length).toBeGreaterThan(0), settled)
  if (posted.length > 0) {
    port.emit('message', { data: 'ACK' })
    await vi.waitFor(() => expect(exits).toEqual([0]), settled)
  }
  return { posted, exits }
}

describe('document text corpus', () => {
  it('is the protocol this file knows, with unique ids in a fixed order', () => {
    expect(manifest.protocol).toBe('magicpot-document-text-corpus/v1')
    expect(manifest.omitted.length).toBeGreaterThan(0)
    const ids = manifest.cases.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual([...ids].sort((left, right) => left.localeCompare(right, 'en')))
  })

  it.each(manifest.cases)('$id', async (entry) => {
    const frame = await readFile(path.join(casesDir, `${entry.id}.request.frame`), 'utf8')
    expect(sha256(frame)).toBe(entry.requestSha256)
    const responsePath = path.join(casesDir, `${entry.id}.response.frame`)
    const { posted, exits } = await ask(frame)
    if (entry.expect === 'exit-2') {
      // A broken frame ends the worker with exit code 2 and nothing is ever answered.
      expect(posted).toEqual([])
      expect(exits).toEqual([2])
      await expect(readFile(responsePath)).rejects.toThrow()
      return
    }
    expect(exits).toEqual([0])
    expect(posted).toHaveLength(1)
    const response = Buffer.from(posted[0], 'utf8')
    const answer = JSON.parse(posted[0]) as { ok: boolean; code?: DocumentTextFailureCode }
    expect(answer.ok).toBe(entry.ok)
    if (!answer.ok) expect(answer.code).toBe(entry.code)
    if (writing) {
      await writeFile(responsePath, response)
      entry.responseSha256 = sha256(response)
      return
    }
    const stored = await readFile(responsePath)
    expect(sha256(stored)).toBe(entry.responseSha256)
    expect(response.equals(stored)).toBe(true)
  })
})

if (writing) {
  afterAll(async () => {
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  })
}
