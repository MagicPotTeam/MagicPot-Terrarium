import { describe, expect, it } from 'vitest'
import comfyProcessSlice, {
  addOutput,
  addOutputBatch,
  clearOutput,
  type ComfyProcessState
} from './comfyProcess'
import { MAX_LOG_CHARACTERS, MAX_LOG_LINES, normalizeLogBatch } from '@renderer/utils/logText'

const reducer = comfyProcessSlice.reducer

// ComfyUIPanel shows reducer output as it is (BottomPanel.tsx). That is only lossless while a
// second normalizeLogBatch pass over the stored rows changes nothing; this test guards it.

// Small deterministic PRNG, so a failure can be reproduced from its seed.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const NEWLINES = ['\n', '\r\n', '\r', ' ', ' ']

function makeMessageFactory(random: () => number) {
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
  const base64 = (length: number) =>
    Array.from({ length }, () => BASE64[Math.floor(random() * BASE64.length)]).join('')
  const kinds: Array<() => string> = [
    () => `got prompt ${Math.floor(random() * 1000)}`,
    () => `\r ${Math.floor(random() * 100)}%|██▎       | 7/30 [00:01<00:04,  5.20it/s]`,
    () => `preview ${pick(['data:image/png', 'DATA:IMAGE/JPEG'])};base64,${base64(400)}`,
    () => {
      // A MIME-wrapped data URI over several rows.
      const newline = pick(NEWLINES)
      const rows = Array.from({ length: 6 }, () => base64(pick([64, 76])))
      return `data:image/png;base64,${newline}${rows.join(newline)}==`
    },
    () => base64(64 + Math.floor(random() * 300)),
    () =>
      [
        'Traceback (most recent call last):',
        ...Array.from({ length: 40 }, (_, index) => `  File "node_${index}.py", line ${index}`),
        'RuntimeError: CUDA out of memory'
      ].join(pick(NEWLINES)),
    () => `long ${'x'.repeat(2048 + Math.floor(random() * 4000))} end`,
    () => `ctrl\u0000\u0007\u001b[31mred\u001b[0m\u007f text`,
    () => `huge ${'Ab+/'.repeat(9000)} tail`,
    () => `emoji 🧪 ${'魔'.repeat(Math.floor(random() * 3000))}`,
    () => ''
  ]
  return () => pick(kinds)()
}

describe('comfyProcess output is already normalised', () => {
  it.each([1, 2, 3, 4, 5, 6])('a second normalisation pass changes nothing (seed %i)', (seed) => {
    const random = mulberry32(seed)
    const nextMessage = makeMessageFactory(random)
    let state: ComfyProcessState = reducer(undefined, { type: 'init' })

    for (let step = 0; step < 120; step += 1) {
      if (random() < 0.5) {
        state = reducer(state, addOutput(nextMessage()))
      } else {
        const batch = Array.from({ length: 1 + Math.floor(random() * 30) }, nextMessage)
        state = reducer(state, addOutputBatch(batch))
      }
      if (step === 60 && seed % 3 === 0) state = reducer(state, clearOutput())
      expect(state.outputStart).toBeDefined()
      expect(normalizeLogBatch(state.output)).toEqual(state.output)
    }
  })

  it('stays normalised at the row and character budgets', () => {
    let state: ComfyProcessState = reducer(undefined, { type: 'init' })
    state = reducer(
      state,
      addOutputBatch(Array.from({ length: 1500 }, (_, index) => `line-${index} ${'y'.repeat(250)}`))
    )
    expect(state.output.length).toBeLessThanOrEqual(MAX_LOG_LINES)
    expect(state.output.join('\n').length).toBeLessThanOrEqual(MAX_LOG_CHARACTERS)
    expect(normalizeLogBatch(state.output)).toEqual(state.output)

    state = reducer(state, addOutput(`final ${'z'.repeat(40_000)}`))
    expect(normalizeLogBatch(state.output)).toEqual(state.output)
  })
})
