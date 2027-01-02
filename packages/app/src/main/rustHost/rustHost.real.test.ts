// Runs against the real host program when the checkout has it built
// (packages/runtime-assets/resources/bin/magicpot-host/, made by `npm run build:magicpot-host`),
// and is skipped otherwise: the Rust program is written separately and may not exist yet.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { manualTimers } from './__fixtures__/rustHostTestClock'
import { RustHostProcess, type RustHostProcessEvent } from './hostProcess'
import { RustHostMethodError } from './types'

vi.unmock('node:fs')

const program = path.resolve(
  process.cwd(),
  'packages',
  'runtime-assets',
  'resources',
  'bin',
  'magicpot-host',
  'magicpot-host.exe'
)
const built = fs.existsSync(program) && fs.existsSync(`${program}.sha256`)

describe.skipIf(!built)('the real host program', () => {
  it('has the manifest the build wrote for it', () => {
    const digest = createHash('sha256').update(fs.readFileSync(program)).digest('hex')
    expect(fs.readFileSync(`${program}.sha256`, 'ascii')).toBe(`${digest}\n`)
  })

  it('says hello, answers a request, and exits 0 when asked to', async () => {
    const clock = manualTimers()
    const events: RustHostProcessEvent[] = []
    const host = new RustHostProcess({
      candidates: () => [program],
      isPackaged: () => false,
      timers: clock.timers,
      report: (event) => events.push(event)
    })
    await host.start()
    expect(host.helloInfo?.methods.length ?? 0).toBeGreaterThan(0)
    expect(events).toEqual([
      {
        type: 'started',
        version: host.helloInfo!.version,
        methodCount: host.helloInfo!.methods.length
      }
    ])
    expect(host.helloInfo!.version).not.toBe('')
    // Any method it lists with empty parameters: an answer or a proper error frame is fine,
    // a lost process or a protocol failure is not.
    const outcome = await host.call(host.helloInfo!.methods[0], {}).then(
      () => 'answered',
      (error: unknown) => error
    )
    expect(outcome === 'answered' || outcome instanceof RustHostMethodError).toBe(true)
    expect(events.filter((event) => event.type === 'lost')).toEqual([])
    await host.close()
    expect(events.filter((event) => event.type === 'lost')).toEqual([])
    expect(host.isRunning).toBe(false)
  }, 30_000)
})
