import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
vi.unmock('node:fs')
import { MagicAgentEventStore } from '../persistence/eventStore'
import { PersistentRuntimeChannelForwardingStore } from './persistentRuntimeChannelForwardingStore'
import { ProductionRuntimeChannelLifecycle } from './productionRuntimeChannelLifecycle'

it('discovers a second connection commit while idle without a local wake', () => {
  const root = mkdtempSync(join(tmpdir(), 'channel-wake-'))
  const path = join(root, 'events.sqlite')
  const first = new MagicAgentEventStore(path)
  const second = new MagicAgentEventStore(path)
  const lifecycle = new ProductionRuntimeChannelLifecycle({
    eventStore: first,
    authorization: {} as never,
    now: () => 100,
    pollIntervalMs: 50
  })
  vi.useFakeTimers()
  try {
    lifecycle.start()
    const pending = vi.spyOn(lifecycle.forwarding, 'listPending')
    vi.advanceTimersByTime(100)
    expect(pending).not.toHaveBeenCalled()
    new PersistentRuntimeChannelForwardingStore(second).ensure({
      state: {
        id: 'external',
        wireId: 'missing',
        sourceMessageId: 'missing',
        targetMessageId: 'target',
        status: 'pending',
        attemptCount: 0,
        nextAttemptAt: 1
      },
      createdAt: 1,
      idempotencyKey: 'external'
    })
    vi.advanceTimersByTime(50)
    expect(pending).toHaveBeenCalledOnce()
    expect(pending.mock.results[0].value.map((row) => row.id)).toEqual(['external'])
  } finally {
    lifecycle.close()
    vi.useRealTimers()
    first.close()
    second.close()
    rmSync(root, { recursive: true, force: true })
  }
})
