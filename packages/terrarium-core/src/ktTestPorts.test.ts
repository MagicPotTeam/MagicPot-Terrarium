import { describe, expect, it } from 'vitest'
import { FETCH_BAD_PORTS, isFetchBadPort, startOnGoodPort } from './ktTestPorts'

type Candidate = { id: number; port: number }

describe('ktTestPorts', () => {
  it('lists the WHATWG bad ports used by fetch', () => {
    expect(FETCH_BAD_PORTS.size).toBe(82)
    expect(isFetchBadPort(1720)).toBe(true)
    expect(isFetchBadPort(4190)).toBe(true)
    expect(isFetchBadPort(6679)).toBe(true)
    expect(isFetchBadPort(6697)).toBe(true)
    expect(isFetchBadPort(10080)).toBe(true)
    expect(isFetchBadPort(30000)).toBe(false)
  })

  it('starts again for a blocked port, closes the old one only after the replacement opens, and returns the second', async () => {
    const candidates: Candidate[] = [
      { id: 1, port: 1720 },
      { id: 2, port: 30000 }
    ]
    const closed: number[] = []
    let starts = 0
    let closedWhenSecondStarted: number[] = []
    const result = await startOnGoodPort(
      async () => {
        starts += 1
        if (starts === 2) closedWhenSecondStarted = [...closed]
        const candidate = candidates[starts - 1]
        if (candidate === undefined) throw new Error('unexpected extra start')
        return candidate
      },
      (candidate) => candidate.port,
      async (candidate) => {
        closed.push(candidate.id)
      }
    )
    expect(result).toEqual({ id: 2, port: 30000 })
    expect(closedWhenSecondStarted).toEqual([])
    expect(closed).toEqual([1])
    expect(starts).toBe(2)
  })
})
