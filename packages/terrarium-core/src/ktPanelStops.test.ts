import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKtPanelStops, type KtPanelStop } from './ktPanelStops'

vi.unmock('node:fs')
vi.unmock('node:fs/promises')

const stop = (eventId: number, conversationId = 'general_1'): KtPanelStop => ({
  conversationId,
  eventId,
  ts: 1000 + eventId / 7,
  code: 'denied'
})

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-stops-'))
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('the notes of what MagicPot stopped', () => {
  const file = () => path.join(dir, 'kt', 'stops.json')

  it('are there again after a restart', async () => {
    const first = createKtPanelStops(dir)
    await Promise.all([first.add(stop(1)), first.add(stop(2))])
    expect(await createKtPanelStops(dir).all()).toEqual([stop(1), stop(2)])
  })

  it('go when their conversation is deleted', async () => {
    const stops = createKtPanelStops(dir)
    await stops.add(stop(1))
    await stops.add(stop(2, 'general_2'))
    await stops.forget('general_1')
    expect(await createKtPanelStops(dir).all()).toEqual([stop(2, 'general_2')])
  })

  it('say nothing where the file is broken, and are written again', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), '{not json')
    const stops = createKtPanelStops(dir)
    expect(await stops.all()).toEqual([])
    await stops.add(stop(3))
    expect(await createKtPanelStops(dir).all()).toEqual([stop(3)])
  })

  it('leave out what is not such a note', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(
      file(),
      JSON.stringify([stop(1), { ...stop(2), code: 'whatever' }, null, 'x', { eventId: 3 }])
    )
    expect(await createKtPanelStops(dir).all()).toEqual([stop(1)])
  })

  it('keep a limited number of them', async () => {
    const stops = createKtPanelStops()
    for (let n = 0; n < 520; n++) await stops.add(stop(n))
    const all = await stops.all()
    expect(all).toHaveLength(500)
    expect(all[0]?.eventId).toBe(20)
  })
})
