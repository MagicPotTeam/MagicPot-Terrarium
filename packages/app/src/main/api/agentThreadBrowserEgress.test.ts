/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_egress.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port: vitest; tuples use arrays).
 */
import { describe, expect, it } from 'vitest'
import { NetworkPolicy } from './agentThreadBrowserPolicy'
import {
  EgressRecord,
  blockedHops,
  blockedReason,
  endpointOf,
  hopNote,
  unreachable
} from './agentThreadBrowserEgress'

const record = (
  host: string,
  port = 80,
  blocked = true,
  code = 'blocked_host',
  address: string | null = null
): EgressRecord => new EgressRecord(host, port, 'GET', blocked, code, address)

describe('egress', () => {
  it('test_endpoint_of', () => {
    const cases: Array<[string, readonly [string, number]]> = [
      ['http://Example.TEST/a', ['example.test', 80]],
      ['https://example.test/', ['example.test', 443]],
      ['http://example.test:8080/', ['example.test', 8080]],
      ['http://[::1]:9/', ['::1', 9]],
      ['about:blank', ['', 0]],
      ['http://example.test:99999/', ['', 0]],
      ['not a url', ['', 0]]
    ]
    for (const [url, expected] of cases) expect(endpointOf(url), url).toEqual(expected)
  })

  it('test_blocked_hops_keep_only_blocked_records_on_the_chain', () => {
    const records = [
      record('a.test'),
      record('b.test', 80, false, 'ok'),
      record('b.test'),
      record('b.test', 81),
      record('c.test')
    ]
    const hops = blockedHops(records, ['http://a.test/', 'http://b.test/x', 'about:blank'])
    expect(hops).toEqual([records[0], records[2]])
    expect(blockedHops(records, [])).toEqual([])
  })

  it('test_hop_note_names_where_the_load_led', () => {
    expect(hopNote(record('a.test'), 'http://a.test/')).toBe('')
    expect(hopNote(record('a.test', 81), 'http://a.test/')).toBe(' (it led to a.test:81)')
    expect(hopNote(record('b.test'), 'http://a.test/')).toBe(' (it led to b.test)')
  })

  it('test_unreachable_needs_a_matching_record_and_code', () => {
    const records = [record('a.test', 80, false, 'upstream')]
    expect(unreachable(records, 'http://a.test/', 'upstream')).toBe('could not connect to a.test')
    expect(unreachable(records, 'http://a.test/', 'resolve_failed')).toBe('')
    expect(unreachable(records, 'http://b.test/', 'upstream')).toBe('')
    expect(unreachable(records, 'http://a.test/', null)).toBe('')
    const failed = [record('a.test', 80, false, 'resolve_failed')]
    expect(unreachable(failed, 'http://a.test/', 'resolve_failed')).toBe('could not resolve a.test')
    const weird = [record('a.test', 80, false, 'blocked_host')]
    expect(unreachable(weird, 'http://a.test/', 'blocked_host')).toBe('')
  })

  describe('TestBlockedReason', () => {
    it('test_a_host_record_gets_the_host_rule', () => {
      const policy = new NetworkPolicy({ blockHosts: ['a.test'] })
      expect(blockedReason(record('a.test'), policy)).toBe('a.test is in block_hosts')
    })

    it('test_an_address_record_gets_the_address_rule', () => {
      const policy = new NetworkPolicy()
      const reason = blockedReason(record('a.test', 80, true, 'blocked_host', '10.0.0.5'), policy)
      expect(reason).toBe('address 10.0.0.5 is private (set allow_private to permit)')
      const literal = blockedReason(record('127.0.0.1', 8000, true, 'loopback'), policy)
      expect(literal).toContain('is loopback')
    })

    it('test_an_external_refusal_of_an_address_names_the_external_reason', () => {
      const policy = new NetworkPolicy({
        allowLoopback: true,
        externalCheck: (_host, port) => (port === 81 ? 'port closed' : null)
      })
      const reason = blockedReason(record('127.0.0.1', 81, true, 'external'), policy)
      expect(reason).toBe('127.0.0.1 denied: port closed')
      const resolved = record('a.test', 81, true, 'external', '127.0.0.1')
      expect(blockedReason(resolved, policy)).toBe('a.test denied: port closed')
    })

    it('test_an_address_record_is_judged_by_its_address_first', () => {
      const asked: string[] = []
      const policy = new NetworkPolicy({
        blockHosts: ['a.test'],
        externalCheck: (host) => {
          asked.push(host)
          return 'nope'
        }
      })
      const reason = blockedReason(record('a.test', 80, true, 'blocked_host', '10.0.0.5'), policy)
      expect(reason).toBe('address 10.0.0.5 is private (set allow_private to permit)')
      expect(asked).toEqual([])
    })

    it('test_a_decision_that_no_longer_refuses_falls_back_to_the_code', () => {
      expect(blockedReason(record('a.test', 80, true, 'gone'), new NetworkPolicy())).toBe('gone')
    })
  })
})
