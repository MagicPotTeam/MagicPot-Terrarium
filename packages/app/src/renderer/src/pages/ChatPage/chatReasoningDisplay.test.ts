import { describe, expect, it } from 'vitest'
import { resolveMessageReasoning } from './chatReasoningDisplay'

describe('resolveMessageReasoning', () => {
  describe('closed <think> blocks', () => {
    it('extracts the block as reasoning and strips it and the whitespace after it from the answer', () => {
      expect(
        resolveMessageReasoning({ content: '<think>Plan the answer</think>\n\nFinal answer' })
      ).toEqual({
        visibleContent: 'Final answer',
        reasoningText: 'Plan the answer',
        isThinkingInProgress: false
      })
    })

    it('accepts leading whitespace before <think>', () => {
      const result = resolveMessageReasoning({
        content: '  \n<think>Plan</think>Final answer'
      })
      // The spec strips `<think>...</think>\s*`; whitespace before the tag may survive.
      expect(result.visibleContent.trim()).toBe('Final answer')
      expect(result.visibleContent).not.toMatch(/<\/?think>|Plan/)
      expect(result.reasoningText).toBe('Plan')
      expect(result.isThinkingInProgress).toBe(false)
    })

    it('keeps multi-line reasoning and never leaves tags in the visible answer', () => {
      const result = resolveMessageReasoning({
        content: '<think>\nstep one\nstep two\n</think>\n# Heading\n\nbody'
      })
      expect(result.reasoningText.trim()).toBe('step one\nstep two')
      expect(result.visibleContent).toBe('# Heading\n\nbody')
      expect(result.visibleContent).not.toMatch(/<\/?think>/)
    })

    it('is not "thinking" once the block is closed, even while the stream is still running', () => {
      const result = resolveMessageReasoning({
        content: '<think>Plan</think>Partial ans',
        isStreaming: true
      })
      expect(result.isThinkingInProgress).toBe(false)
      expect(result.visibleContent).toBe('Partial ans')
      expect(result.reasoningText).toBe('Plan')
    })

    it('leaves an empty answer when the reply is only a closed block', () => {
      const result = resolveMessageReasoning({ content: '<think>Only reasoning</think>' })
      expect(result.visibleContent).toBe('')
      expect(result.reasoningText).toBe('Only reasoning')
      expect(result.isThinkingInProgress).toBe(false)
    })
  })

  describe('an unclosed <think> while streaming', () => {
    it('shows nothing as the answer, the text so far as reasoning, and marks thinking in progress', () => {
      expect(
        resolveMessageReasoning({ content: '<think>partial plan', isStreaming: true })
      ).toEqual({
        visibleContent: '',
        reasoningText: 'partial plan',
        isThinkingInProgress: true
      })
    })

    it('marks thinking in progress for a bare opening tag', () => {
      const result = resolveMessageReasoning({ content: '<think>', isStreaming: true })
      expect(result.visibleContent).toBe('')
      expect(result.reasoningText).toBe('')
      expect(result.isThinkingInProgress).toBe(true)
    })

    it('never reports thinking in progress once the stream has ended', () => {
      // Undefined by the spec beyond this: a stopped stream is never "thinking".
      expect(
        resolveMessageReasoning({ content: '<think>cut off', isStreaming: false })
          .isThinkingInProgress
      ).toBe(false)
      expect(resolveMessageReasoning({ content: '<think>cut off' }).isThinkingInProgress).toBe(
        false
      )
    })
  })

  describe('structured reasoningContent', () => {
    it('uses reasoningContent as the reasoning of a plain answer', () => {
      expect(
        resolveMessageReasoning({ content: 'Final answer', reasoningContent: 'Model summary' })
      ).toEqual({
        visibleContent: 'Final answer',
        reasoningText: 'Model summary',
        isThinkingInProgress: false
      })
    })

    it('is thinking while reasoning streams in and no answer has arrived yet', () => {
      for (const content of ['', '   ', '\n']) {
        const result = resolveMessageReasoning({
          content,
          reasoningContent: 'Working it out',
          isStreaming: true
        })
        expect(result.isThinkingInProgress).toBe(true)
        expect(result.reasoningText).toBe('Working it out')
        expect(result.visibleContent.trim()).toBe('')
      }
    })

    it('stops thinking as soon as the visible answer starts', () => {
      const result = resolveMessageReasoning({
        content: 'First words',
        reasoningContent: 'Working it out',
        isStreaming: true
      })
      expect(result.isThinkingInProgress).toBe(false)
      expect(result.visibleContent).toBe('First words')
    })

    it('is not thinking for a finished reply without an answer', () => {
      const result = resolveMessageReasoning({ content: '', reasoningContent: 'Done thinking' })
      expect(result.isThinkingInProgress).toBe(false)
      expect(result.reasoningText).toBe('Done thinking')
    })

    it('is not thinking while streaming without any reasoning', () => {
      const result = resolveMessageReasoning({ content: '', isStreaming: true })
      expect(result).toEqual({ visibleContent: '', reasoningText: '', isThinkingInProgress: false })
    })
  })

  describe('combining reasoningContent and a <think> block', () => {
    it('deduplicates identical reasoning', () => {
      const result = resolveMessageReasoning({
        content: '<think>Same plan</think>Final answer',
        reasoningContent: 'Same plan'
      })
      expect(result.reasoningText).toBe('Same plan')
      expect(result.visibleContent).toBe('Final answer')
    })

    it('joins different reasoning with a blank line, reasoningContent first', () => {
      const result = resolveMessageReasoning({
        content: '<think>Tag plan</think>Final answer',
        reasoningContent: 'Structured plan'
      })
      expect(result.reasoningText).toBe('Structured plan\n\nTag plan')
      expect(result.visibleContent).toBe('Final answer')
    })

    it('combines while an unclosed block streams', () => {
      const result = resolveMessageReasoning({
        content: '<think>Tag so far',
        reasoningContent: 'Structured so far',
        isStreaming: true
      })
      expect(result.reasoningText).toBe('Structured so far\n\nTag so far')
      expect(result.visibleContent).toBe('')
      expect(result.isThinkingInProgress).toBe(true)
    })
  })

  describe('content without a leading <think>', () => {
    it.each([
      'Plain answer',
      'Use the <think> tag to wrap reasoning.',
      'Text first <think>not a block</think> then more',
      '```html\n<think>code sample</think>\n```',
      ''
    ])('leaves %j untouched', (content) => {
      expect(resolveMessageReasoning({ content })).toEqual({
        visibleContent: content,
        reasoningText: '',
        isThinkingInProgress: false
      })
      expect(resolveMessageReasoning({ content, isStreaming: true })).toEqual({
        visibleContent: content,
        reasoningText: '',
        isThinkingInProgress: false
      })
    })

    it('is a pure function: the same input gives the same output and nothing is mutated', () => {
      const options = Object.freeze({
        content: '<think>Plan</think>Answer',
        reasoningContent: 'Summary',
        isStreaming: false
      })
      const first = resolveMessageReasoning(options)
      const second = resolveMessageReasoning(options)
      expect(second).toEqual(first)
      expect(options.content).toBe('<think>Plan</think>Answer')
    })
  })
})
