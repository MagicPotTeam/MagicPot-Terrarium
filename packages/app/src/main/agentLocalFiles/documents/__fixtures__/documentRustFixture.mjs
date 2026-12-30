// Stand-in for the magicpot-document-text helper. It speaks the line protocol the main process
// expects (one request line on stdin, one result line on stdout, one ACK line, exit 0) and takes
// the fault to simulate as its only argument. It never writes to stderr and reads no file.

import fs from 'node:fs'

const MODE = process.argv[2] || 'ok'
const PROTOCOL = 'magicpot-document-text/v1'
const REQUEST_FRAME_LIMIT = 11185324
const RESULT_FRAME_LIMIT = 131072
const OTHER_JOB_ID = 'fedcba9876543210fedcba9876543210'

const write = (text) => {
  // Bytes, not a string: for a string the third argument is a file position, which a pipe refuses.
  const bytes = Buffer.from(text)
  let written = 0
  while (written < bytes.length) written += fs.writeSync(1, bytes, written)
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const stayAlive = () => setInterval(() => {}, 1000)

/** Resolves with the next line (without its line feed) or exits 2 when stdin ends first. */
const readLine = () =>
  new Promise((resolve) => {
    let buffer = ''
    const onData = (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) {
        if (buffer.length > REQUEST_FRAME_LIMIT) process.exit(2)
        return
      }
      const line = buffer.slice(0, newline)
      buffer = ''
      process.stdin.removeListener('data', onData)
      resolve(line)
    }
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', onData)
    process.stdin.on('end', () => process.exit(2))
  })

const locator = (format) => {
  if (format === 'xlsx') return { kind: 'xlsx-cell', sheet: 1, cell: 'A1' }
  if (format === 'pptx') return { kind: 'pptx-shape', slide: 1, shape: 0, paragraph: 0 }
  return { kind: 'docx-paragraph', part: 'word/document.xml', paragraph: 0 }
}
const success = (request, text) =>
  JSON.stringify({
    protocol: PROTOCOL,
    jobId: request.jobId,
    ok: true,
    format: request.format,
    segments: [{ text, locator: locator(request.format) }],
    truncated: false,
    warnings: []
  })
const failure = (request, code) =>
  JSON.stringify({
    protocol: PROTOCOL,
    jobId: request.jobId,
    ok: false,
    format: request.format,
    code
  })

const answerFor = (request) => {
  if (MODE.startsWith('fail-')) return failure(request, MODE.slice(5))
  if (request.format === 'pdf') return failure(request, 'EXECUTION_FAILED')
  if (MODE === 'wrong-job')
    return success({ ...request, jobId: OTHER_JOB_ID }, 'fixture-known-result')
  if (MODE === 'non-canonical') {
    return JSON.stringify(JSON.parse(success(request, 'fixture-known-result')), null, 1)
  }
  if (MODE === 'oversized') return success(request, 'a'.repeat(RESULT_FRAME_LIMIT + 4096))
  return success(request, 'fixture-known-result')
}

const afterAnswer = async () => {
  const ack = await readLine()
  if (MODE === 'hang-after-answer') return stayAlive()
  if (ack !== 'ACK') process.exit(2)
  if (MODE === 'exit-2-after-ack') process.exit(2)
  if (MODE === 'slow-exit') await delay(400)
  process.exit(0)
}

const main = async () => {
  if (MODE === 'crash') {
    await readLine()
    process.exit(2)
  }
  const request = JSON.parse(await readLine())
  if (MODE === 'silent') return stayAlive()
  if (MODE === 'flood') {
    write('x'.repeat(RESULT_FRAME_LIMIT + 65536))
    return stayAlive()
  }
  if (MODE === 'bad-frame') {
    write('not-a-frame\n')
    return afterAnswer()
  }
  const answer = answerFor(request)
  if (MODE === 'chunked') {
    const size = Math.ceil(answer.length / 7)
    for (let index = 0; index < answer.length; index += size) {
      write(answer.slice(index, index + size))
      await delay(15)
    }
    write('\n')
  } else if (MODE === 'crlf') {
    write(`${answer}\r\n`)
  } else {
    write(`${answer}\n`)
    if (MODE === 'extra-line') write('{"extra":true}\n')
  }
  if (MODE === 'late-extra-line') {
    // The receipt is read meanwhile, so the second line leaves well after the first was taken.
    const receipt = readLine()
    await delay(80)
    write('{"extra":true}\n')
    if ((await receipt) !== 'ACK') process.exit(2)
    process.exit(0)
  }
  if (MODE === 'crash-after-answer') process.exit(2)
  await afterAnswer()
}

main().catch(() => process.exit(2))
