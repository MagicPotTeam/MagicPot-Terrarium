import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../QuickAppPage/QAppExecutePanel/qAppExecuteInputs/api/LLM'
import type { LLMImageHistoryPolicy } from '@shared/llm'
import { selectMessagesForImageHistoryPolicy } from '@shared/llm/imageHistory'
import {
  buildChatContextCompressionPlan,
  estimateChatMessageTokenCount,
  estimateChatMessagesTokenBreakdown,
  estimateChatMessagesTokenCount,
  estimateTextTokenCount,
  resolveChatContextCompactWindow,
  type ChatContextCompressionSummary,
  type ChatContextTokenCalibration
} from './chatContextCompression'

// The estimators as they were before the per-message cache and the code-point counter; every
// cached result must stay identical to these.
const referenceTextTokens = (text: string | undefined | null): number => {
  const normalized = String(text || '')
  if (!normalized.trim()) return 0
  const glyphs = [...normalized]
  let wide = 0
  for (const glyph of glyphs) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(glyph)) {
      wide += 1
    }
  }
  return Math.max(1, Math.ceil(wide * 1.05 + Math.max(0, glyphs.length - wide) / 4))
}
const referenceImageTokens = (message: ChatMessage): number =>
  (message.attachments || []).reduce((total, attachment) => {
    if (attachment.type !== 'image') return total
    const width = attachment.sourceWidth || attachment.media?.width
    const height = attachment.sourceHeight || attachment.media?.height
    if (width && height) return total + 85 + Math.ceil(width / 512) * Math.ceil(height / 512) * 170
    const bytes = attachment.sizeBytes || attachment.media?.sizeBytes
    return total + (bytes ? Math.max(85, Math.ceil(bytes / 1024) * 8) : 1024)
  }, 0)
const referenceRawText = (message: ChatMessage): number =>
  10 +
  referenceTextTokens(message.content) +
  referenceTextTokens(message.hiddenContext) +
  (message.attachments || [])
    .filter((a) => a.type !== 'image')
    .reduce(
      (n, a) =>
        n +
        referenceTextTokens(
          [a.type, a.fileName, a.mimeType, a.ocrResult?.text].filter(Boolean).join(' ')
        ),
      0
    )
const multiplier = (values?: readonly number[]): number =>
  values?.length ? Math.max(...values) : 1
const referenceBreakdown = (
  messages: readonly ChatMessage[],
  calibration?: ChatContextTokenCalibration
) => {
  const rawImage = messages.reduce((sum, message) => sum + referenceImageTokens(message), 0)
  const rawText = messages.reduce((sum, message) => sum + referenceRawText(message), 0)
  const textTokens = Math.ceil(rawText * multiplier(calibration?.textRatios))
  const imageTokens = Math.ceil(rawImage * multiplier(calibration?.imageRatios))
  return {
    textTokens,
    imageTokens,
    totalTokens: Math.max(
      textTokens + imageTokens,
      Math.ceil((rawText + rawImage) * multiplier(calibration?.aggregateRatios))
    )
  }
}

// Deterministic pseudo-random source so a failure can be reproduced.
const createRandom = (seed: number) => () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return seed / 0x1_0000_0000
}
const SAMPLE_CODE_POINTS = [
  0x41, 0x7a, 0x20, 0x0a, 0x2e, 0x31, 0xe9, 0x4e2d, 0x6587, 0x3042, 0x30ab, 0xac00, 0xd55c, 0x20000,
  0x2a6d6, 0x1f600, 0x1f468, 0x200d, 0x0301, 0x3000, 0xff21, 0x0410, 0x05d0, 0x0e01
]
const randomText = (random: () => number, maxLength: number): string => {
  const length = Math.floor(random() * maxLength)
  let text = ''
  for (let index = 0; index < length; index += 1) {
    const roll = random()
    if (roll < 0.04) text += String.fromCharCode(0xd800 + Math.floor(random() * 0x400))
    else if (roll < 0.08) text += String.fromCharCode(0xdc00 + Math.floor(random() * 0x400))
    else if (roll < 0.15) text += String.fromCodePoint(Math.floor(random() * 0x30000))
    else {
      text += String.fromCodePoint(
        SAMPLE_CODE_POINTS[Math.floor(random() * SAMPLE_CODE_POINTS.length)]
      )
    }
  }
  return text
}

const image = (width: number, height: number, url = `local-media:///${width}x${height}.png`) => ({
  type: 'image' as const,
  url,
  sourceWidth: width,
  sourceHeight: height
})
const ocrFile = (text: string) => ({
  type: 'file' as const,
  url: 'local-media:///scan.pdf',
  fileName: 'scan.pdf',
  mimeType: 'application/pdf',
  ocrResult: { kind: 'document' as const, text }
})

const createConversation = (): ChatMessage[] => {
  const random = createRandom(7)
  const messages: ChatMessage[] = []
  for (let turn = 0; turn < 16; turn += 1) {
    messages.push({
      role: 'user',
      content: `请求 ${turn}: ${randomText(random, 120)} please check src/file${turn}.ts`,
      ...(turn % 3 === 0 ? { hiddenContext: `隐藏上下文 ${randomText(random, 60)}` } : {}),
      ...(turn % 4 === 1
        ? { attachments: [image(1024 + turn * 64, 768), ocrFile(`OCR ${turn} 表格内容`)] }
        : turn % 4 === 2
          ? { attachments: [{ ...image(0, 0), sizeBytes: 20_000 + turn }] }
          : {})
    })
    messages.push({
      role: 'assistant',
      content: `回答 ${turn}: ${randomText(random, 400)}`,
      ...(turn % 5 === 3 ? { attachments: [image(2048, 2048)] } : {})
    })
  }
  return messages
}

const calibrations: (ChatContextTokenCalibration | undefined)[] = [
  undefined,
  { textRatios: [1.2, 1.5], imageRatios: [1.1] },
  { textRatios: [], imageRatios: [], aggregateRatios: [1.7] }
]
const policies: LLMImageHistoryPolicy[] = ['latest-user-turn', 'all']
const profiles = [
  undefined,
  { context_budget_tokens: 2_000, context_window_tokens: 4_000 },
  { context_budget_tokens: 1_000_000 }
]
const cachedSummary: ChatContextCompressionSummary = {
  summary: '### Current Goal\n继续之前的工作。',
  coveredMessageCount: 2,
  sourceHash: 'earlier',
  estimatedSourceTokens: 300,
  estimatedSummaryTokens: 12,
  updatedAt: 1,
  compactRound: 1,
  replayImageMessages: [
    { role: 'user', content: 'Historical image replay.', attachments: [image(4096, 4096)] }
  ]
}

type PlanInput = Parameters<typeof buildChatContextCompressionPlan>[0]
const planInputs = (history: ChatMessage[], request: ChatMessage): PlanInput[] => {
  const inputs: PlanInput[] = []
  for (const imageHistoryPolicy of policies) {
    for (const calibration of calibrations) {
      for (const profile of profiles) {
        for (const [enabled, force] of [
          [false, false],
          [true, false],
          [true, true]
        ]) {
          for (const summary of [undefined, cachedSummary]) {
            inputs.push({
              historyMessages: history,
              requestMessage: request,
              profile,
              enabled,
              force,
              calibration,
              imageHistoryPolicy,
              cachedSummary: summary
            })
          }
        }
      }
    }
  }
  return inputs
}

// The plan's token figures recomputed with the reference estimators.
const expectReferenceTokens = (
  input: PlanInput,
  plan: ReturnType<typeof buildChatContextCompressionPlan>
) => {
  const selected = selectMessagesForImageHistoryPolicy(
    [...input.historyMessages, input.requestMessage],
    input.imageHistoryPolicy
  )
  const history = selected.slice(0, input.historyMessages.length)
  const request = selected[input.historyMessages.length] || input.requestMessage
  const requestTokens = referenceBreakdown([request], input.calibration).totalTokens
  const summary = input.cachedSummary?.summary.trim() ? input.cachedSummary : undefined
  const summaryTokens = summary ? referenceTextTokens(summary.summary) : 0
  const replayTokens = referenceBreakdown(
    input.imageHistoryPolicy === 'all' ? summary?.replayImageMessages || [] : [],
    input.calibration
  ).totalTokens
  const historyTokens = referenceBreakdown(history, input.calibration).totalTokens
  expect(plan.estimatedInputTokens).toBe(
    summaryTokens + replayTokens + historyTokens + requestTokens
  )
  const budget = plan.contextBudgetTokens
  const compacts =
    (input.force || (input.enabled && budget)) &&
    (input.force || requestTokens + summaryTokens + replayTokens + historyTokens >= budget!)
      ? resolveChatContextCompactWindow(history).compactCount
      : 0
  expect(input.historyMessages.length - plan.requestHistoryMessages.length).toBe(compacts)
  if (!plan.shouldCompress) {
    expect(plan.estimatedCompressedInputTokens).toBe(plan.estimatedInputTokens)
    return
  }
  const live = selectMessagesForImageHistoryPolicy(
    [...plan.requestHistoryMessages, input.requestMessage],
    input.imageHistoryPolicy
  ).slice(0, plan.requestHistoryMessages.length)
  expect(plan.estimatedCompressedInputTokens).toBe(
    referenceTextTokens(plan.compressionSummary!.summary) +
      referenceBreakdown(plan.requestReplayImageMessages, input.calibration).totalTokens +
      referenceBreakdown(live, input.calibration).totalTokens +
      requestTokens
  )
  if (plan.compressionSummary!.sourceHash !== input.cachedSummary?.sourceHash) {
    expect(plan.compressionSummary!.estimatedSourceTokens).toBe(
      (summary?.estimatedSourceTokens || 0) +
        input.historyMessages
          .slice(0, compacts)
          .reduce(
            (sum, message) => sum + referenceRawText(message) + referenceImageTokens(message),
            0
          )
    )
  }
}

// estimateTextTokenCount trims every text it estimates, twice per plain message (content and
// hidden context); the rest of a plan trims a fixed number of strings.
const countTrims = (run: () => void): number => {
  const trim = vi.spyOn(String.prototype, 'trim')
  try {
    run()
    return trim.mock.calls.length
  } finally {
    trim.mockRestore()
  }
}

describe('cached chat token estimates', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('counts text tokens exactly like spreading the string into glyphs', () => {
    const random = createRandom(42)
    const samples = [
      '',
      ' ',
      '\n\t',
      'abc',
      '中文',
      'かなカナ한국어',
      '\ud83d',
      '\ude00',
      '\ude00\ud83d',
      'a😀b',
      '𠀀𪛖',
      'x\ud800',
      undefined,
      null
    ]
    for (let index = 0; index < 5_000; index += 1) samples.push(randomText(random, 80))
    for (const sample of samples) {
      expect(estimateTextTokenCount(sample)).toBe(referenceTextTokens(sample))
    }
  })

  it('returns the uncached breakdown for a conversation that keeps changing', () => {
    let messages = createConversation()
    const check = () => {
      for (const calibration of calibrations) {
        expect(estimateChatMessagesTokenBreakdown(messages, calibration)).toEqual(
          referenceBreakdown(messages, calibration)
        )
      }
      expect(estimateChatMessagesTokenCount(messages)).toBe(
        messages.reduce((sum, m) => sum + referenceRawText(m) + referenceImageTokens(m), 0)
      )
      messages.forEach((message) =>
        expect(estimateChatMessageTokenCount(message)).toBe(
          referenceRawText(message) + referenceImageTokens(message)
        )
      )
    }
    check()
    check()
    // Streaming: the last message is replaced by a longer copy.
    const last = messages.length - 1
    messages = messages.map((m, i) => (i === last ? { ...m, content: `${m.content} 更多` } : m))
    check()
    // An edited earlier message, a new OCR attachment and a changed hidden context.
    messages = messages.map((m, i) =>
      i === 4
        ? { ...m, content: 'edited request' }
        : i === 6
          ? { ...m, attachments: [...(m.attachments || []), ocrFile('新的 OCR 文本')] }
          : i === 8
            ? { ...m, hiddenContext: 'changed hidden context' }
            : m
    )
    check()
    // In-place writes on stored objects are seen too.
    messages[10].attachments!.push(ocrFile('pushed in place'))
    check()
    const ocr = messages[2].attachments!.find((a) => a.type === 'file')!
    ocr.ocrResult = { kind: 'text', text: `${ocr.ocrResult?.text} appended in place` }
    check()
    const picture = messages[2].attachments!.find((a) => a.type === 'image')!
    picture.sourceWidth = 8_000
    picture.sourceHeight = 6_000
    check()
    messages[5].hiddenContext = 'assigned in place'
    messages[7].content = `${messages[7].content} 变了`
    check()
    ocr.type = 'image'
    check()
  })

  it('builds the same plans with a cold and a warm cache, under both image policies', () => {
    let history = createConversation()
    let request: ChatMessage = { role: 'user', content: '继续', attachments: [image(512, 512)] }
    const steps: (() => void)[] = [
      () => undefined,
      () => {
        const last = history.length - 1
        history = history.map((m, i) =>
          i === last ? { ...m, content: `${m.content} streamed text` } : m
        )
      },
      () => {
        request = { ...request, content: '继续，并检查 README.md' }
      },
      () => {
        history = history.map((m, i) =>
          i === 9 ? { ...m, attachments: [...(m.attachments || []), ocrFile('OCR 加入')] } : m
        )
      },
      () => {
        history = history.map((m, i) => (i === 3 ? { ...m, hiddenContext: 'edited' } : m))
      },
      () => {
        history = [...history.slice(0, 20), { ...history[20], content: 'rewritten reply' }]
      }
    ]
    for (const step of steps) {
      step()
      for (const input of planInputs(history, request)) {
        const warm = buildChatContextCompressionPlan(input)
        expectReferenceTokens(input, warm)
        // Fresh copies of every message share nothing with the cache.
        const cold = buildChatContextCompressionPlan(structuredClone(input))
        expect(warm).toEqual(cold)
        expect(buildChatContextCompressionPlan(input)).toEqual(warm)
      }
    }
  }, 60_000)

  it('re-estimates only messages that changed since the previous plan', () => {
    const history = createConversation().map((m) => ({ ...m, attachments: undefined }))
    const input = {
      historyMessages: history,
      requestMessage: { role: 'user' as const, content: 'next' },
      enabled: false
    }
    const baseline = countTrims(() =>
      buildChatContextCompressionPlan({
        ...input,
        historyMessages: [],
        requestMessage: { role: 'user', content: 'baseline' }
      })
    )
    expect(countTrims(() => buildChatContextCompressionPlan(input))).toBe(
      baseline + 2 * history.length
    )
    const streamed = [...history.slice(0, -1), { ...history.at(-1)!, content: 'streaming…' }]
    expect(
      countTrims(() =>
        buildChatContextCompressionPlan({
          ...input,
          historyMessages: streamed,
          requestMessage: { role: 'user', content: 'next!' }
        })
      )
    ).toBe(baseline + 2)
  })

  it('reuses the text estimates of image-bearing messages that the latest-user-turn policy copies', () => {
    const history = createConversation()
    const input = {
      historyMessages: history,
      requestMessage: { role: 'user' as const, content: 'next' },
      enabled: false,
      imageHistoryPolicy: 'latest-user-turn' as const
    }
    buildChatContextCompressionPlan(input)
    const baseline = countTrims(() =>
      buildChatContextCompressionPlan({
        ...input,
        historyMessages: [],
        requestMessage: { role: 'user', content: 'baseline' }
      })
    )
    const streamed = [...history.slice(0, -1), { ...history.at(-1)!, content: 'streaming…' }]
    expect(
      countTrims(() =>
        buildChatContextCompressionPlan({
          ...input,
          historyMessages: streamed,
          requestMessage: { role: 'user', content: 'next!' }
        })
      )
    ).toBe(baseline + 2)
  })

  it('still estimates a primitive entry as an empty message', () => {
    const messages = ['not a message' as unknown as ChatMessage]
    expect(estimateChatMessagesTokenBreakdown(messages)).toEqual(referenceBreakdown(messages))
    expect(estimateChatMessageTokenCount(messages[0])).toBe(10)
  })
})
