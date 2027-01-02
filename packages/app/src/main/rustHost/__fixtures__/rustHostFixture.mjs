// Stand-in for the resident Rust process (packages/magicpot-host). It speaks the frame protocol of
// _spec/protocol.md on stdin/stdout: 4 little-endian bytes of length, then UTF-8 JSON. The fault to
// simulate is the only argument. It reads no file, takes no environment variable and, unless the
// mode says so, never writes to stderr.

import fs from 'node:fs'

const MODE = process.argv[2] || 'ok'
const PROTOCOL = 'magicpot-host/v1'
const FRAME_LIMIT = 64 * 1024 * 1024

const write = (bytes) => {
  let written = 0
  while (written < bytes.length) written += fs.writeSync(1, bytes, written)
}
const frame = (value) => {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const bytes = Buffer.alloc(4 + body.length)
  bytes.writeUInt32LE(body.length, 0)
  body.copy(bytes, 4)
  return bytes
}
const send = (value) => write(frame(value))
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const turn = () => new Promise((resolve) => setImmediate(resolve))
const stayAlive = () => setInterval(() => {}, 1000)

// Bytes read from stdin that do not yet form a whole frame; a chunk may hold more than one frame.
let buffered = Buffer.alloc(0)
let requestsSeen = 0

const takeFrame = () => {
  if (buffered.length < 4) return undefined
  const length = buffered.readUInt32LE(0)
  if (length > FRAME_LIMIT) process.exit(2)
  if (buffered.length < 4 + length) return undefined
  const body = buffered.subarray(4, 4 + length)
  buffered = buffered.subarray(4 + length)
  return JSON.parse(body.toString('utf8'))
}

/** Resolves with the next JSON frame, or with undefined when stdin ends first. */
const readFrame = () =>
  new Promise((resolve) => {
    const ready = takeFrame()
    if (ready !== undefined) return resolve(ready)
    const finish = (value) => {
      process.stdin.removeListener('data', onData)
      process.stdin.removeListener('end', onEnd)
      resolve(value)
    }
    const onData = (chunk) => {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk])
      const next = takeFrame()
      if (next !== undefined) finish(next)
    }
    const onEnd = () => finish(undefined)
    process.stdin.on('data', onData)
    process.stdin.once('end', onEnd)
  })

const hello = () => ({
  t: 'hello',
  protocol: PROTOCOL,
  version: '0.0.0-fixture',
  methods: ['customSkill.batchSave', 'qapp.list', 'targetScheme.list']
})

/** A request's answer, unless the mode changes it. */
const answer = async (request) => {
  const parts = Number(request.params?.parts ?? 0)
  for (let index = 0; index < parts; index += 1) {
    send({ t: 'part', id: request.id, value: { index } })
    await turn()
  }
  if (MODE.startsWith('error-')) {
    const kind = MODE.slice(6)
    const error =
      kind === 'io'
        ? { kind, code: 'ENOENT', syscall: 'rename', path: 'C:\\old', dest: 'C:\\new' }
        : { kind, message: `fixture ${kind}` }
    send({ t: 'error', id: request.id, error })
    return
  }
  const value = { method: request.method, params: request.params }
  if (MODE === 'huge') {
    // A valid answer of about 3 MiB, in 64 KiB pieces with a pause between them.
    const bytes = frame({
      t: 'done',
      id: request.id,
      value: { ...value, text: 'x'.repeat(3 * 1024 * 1024) }
    })
    write(bytes.subarray(0, 4))
    for (let offset = 4; offset < bytes.length; offset += 64 * 1024) {
      write(bytes.subarray(offset, Math.min(offset + 64 * 1024, bytes.length)))
      await turn()
    }
    return
  }
  if (MODE === 'oversized') {
    const header = Buffer.alloc(4)
    header.writeUInt32LE(FRAME_LIMIT + 1, 0)
    write(header)
    return
  }
  if (MODE === 'chunked') {
    const bytes = frame({ t: 'done', id: request.id, value })
    const size = Math.ceil(bytes.length / 9)
    for (let offset = 0; offset < bytes.length; offset += size) {
      write(bytes.subarray(offset, Math.min(offset + size, bytes.length)))
      await delay(5)
    }
    return
  }
  send({ t: 'done', id: request.id, value })
  if (MODE === 'two-done') send({ t: 'done', id: request.id, value })
}

const afterRequest = async (request) => {
  switch (MODE) {
    case 'die-on-request':
      return process.exit(3)
    case 'die-on-second-request':
      if (++requestsSeen === 2) return process.exit(3)
      return answer(request)
    case 'die-after-part':
      send({ t: 'part', id: request.id, value: { index: 0 } })
      await delay(20)
      return process.exit(1)
    case 'die-half-frame':
      write(frame({ t: 'done', id: request.id, value: null }).subarray(0, 2))
      await delay(20)
      return process.exit(1)
    case 'unknown-id':
      send({ t: 'done', id: request.id + 1000, value: null })
      return
    case 'garbage':
      // A complete frame whose text is not UTF-8.
      write(Buffer.from([0x03, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x0a]))
      return
    case 'slow-answer':
      await delay(400)
      send({ t: 'done', id: request.id, value: { method: request.method } })
      return
    case 'bad-part':
      // A part of a shape the application does not take, then the done: the bridge hands every
      // part to onPart, keeps the first exception thrown there, and rejects the request with it
      // once the done came, or the process ended.
      send({ t: 'part', id: request.id, value: { charged: 1 } })
      return send({ t: 'done', id: request.id, value: { truncated: false, stopped: null } })
    default:
      return answer(request)
  }
}

const main = async () => {
  if (MODE === 'silent') return stayAlive()
  if (MODE === 'crash-before-hello') return process.exit(2)
  // Ends without a hello, late enough for a test to have been answered `starting` first.
  if (MODE === 'exit-late') {
    await delay(300)
    return process.exit(2)
  }
  if (MODE === 'hello-garbage') {
    write(Buffer.from('not a frame at all [}{]'))
    return stayAlive()
  }
  if (MODE === 'hello-wrong-protocol') {
    send({ ...hello(), protocol: 'magicpot-host/v0' })
    return stayAlive()
  }
  if (MODE === 'hello-not-object') {
    send([1, 2, 3])
    return stayAlive()
  }
  if (MODE === 'exit-after-hello') {
    sendHello()
    return process.exit(7)
  }
  if (MODE === 'hello-late') {
    await delay(300)
    sendHello()
  } else if (MODE === 'chunked-hello') {
    const bytes = frame(hello())
    write(bytes.subarray(0, 1))
    await delay(10)
    write(bytes.subarray(1, 3))
    await delay(10)
    write(bytes.subarray(3))
  } else sendHello()
  if (MODE === 'stderr') fs.writeSync(2, 'synthetic panic message that must stay out of the log')

  // Like the real host: one request is worked on at a time, while a ping is answered at once
  // even then, and the end of stdin waits until what was accepted is answered.
  const queue = []
  let wake = null
  const push = (request) => {
    queue.push(request)
    if (wake) {
      const resume = wake
      wake = null
      resume()
    }
  }
  const next = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift())
      : new Promise((resolve) => {
          wake = () => resolve(queue.shift())
        })
  void (async () => {
    for (;;) {
      const request = await readFrame()
      if (request === undefined) return push(undefined)
      // A ping never waits behind the request being worked on.
      if (request.t === 'ping') {
        // `hang` answers nothing at all, like a process wedged on a disk that is gone.
        if (MODE === 'hang' || MODE === 'no-pong') continue
        send({ t: 'pong', id: MODE === 'wrong-pong' ? request.id + 1 : request.id })
        continue
      }
      push(request)
    }
  })()

  for (;;) {
    const request = await next()
    if (request === undefined) {
      // stdin ended: everything accepted is answered, so leave with 0. `ignore-eof` refuses to.
      if (MODE === 'ignore-eof' || MODE === 'hang') return stayAlive()
      if (MODE === 'slow-exit') await delay(300)
      return process.exit(0)
    }
    if (request.t !== 'req') return process.exit(2)
    if (MODE !== 'hang') await afterRequest(request)
  }
}

const sendHello = () => send(hello())

main().catch(() => process.exit(2))
