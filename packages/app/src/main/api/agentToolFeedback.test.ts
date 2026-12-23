/**
 * Parts of this file are adapted from KohakuTerrarium v2.2.7
 * `src/kohakuterrarium/builtins/plugins/repeat_guard/plugin.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0: the expected texts.
 * Modified for MagicPot.
 */
import { describe, expect, it } from 'vitest'
import { AssistantToolResultError } from '../assistantRuntime/toolFailure'
import { REPEATED_FAILURE_LIMIT, ToolRepeatGuard, toolFailureOutput } from './agentToolFeedback'

describe('what the model reads for a failed call', () => {
  it('a plain error: its message and code', () => {
    expect(JSON.parse(toolFailureOutput(new Error('no such file')))).toEqual({
      error: { message: 'no such file' }
    })
    expect(
      JSON.parse(toolFailureOutput(Object.assign(new Error('no such file'), { code: 'ENOENT' })))
    ).toEqual({ error: { message: 'no such file', code: 'ENOENT' } })
    expect(JSON.parse(toolFailureOutput('text'))).toEqual({ error: { message: 'text' } })
    expect(JSON.parse(toolFailureOutput(new Error('')))).toEqual({
      error: { message: 'The tool failed.' }
    })
  })

  it('the tool report as it is when it says why, else next to the reason', () => {
    const report = (content: string) =>
      toolFailureOutput(
        new AssistantToolResultError({ message: 'it "failed"', code: 'E' }, { content })
      )
    const own = JSON.stringify({ error: { message: 'it "failed"' }, report: { failed: 1 } })
    expect(report(own)).toBe(own)
    expect(JSON.parse(report('exit code 2'))).toEqual({
      error: { message: 'it "failed"', code: 'E' },
      result: 'exit code 2'
    })
    expect(JSON.parse(report(''))).toEqual({ error: { message: 'it "failed"', code: 'E' } })
  })

  it('cuts a long report but keeps the reason', () => {
    const output = toolFailureOutput(
      new AssistantToolResultError({ message: 'failed' }, { content: '长'.repeat(40_000) })
    )
    expect(Buffer.byteLength(output)).toBeLessThanOrEqual(32 * 1024)
    expect(JSON.parse(output)).toMatchObject({ error: { message: 'failed' }, truncated: true })
    expect(output).not.toContain('\uFFFD')
  })

  it('bounds a long reason as well and never cuts a character in half', () => {
    const output = toolFailureOutput(
      Object.assign(new Error('失败'.repeat(20_000)), { code: 'EHUGE' })
    )
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(32 * 1024)
    const parsed = JSON.parse(output)
    expect(parsed).toMatchObject({ error: { code: 'EHUGE' }, truncated: true })
    expect(parsed.error.message.startsWith('失败')).toBe(true)
    // Each character is whole: the cut is a prefix of the original text.
    expect('失败'.repeat(20_000).startsWith(parsed.error.message)).toBe(true)
    expect(parsed.error.message.length).toBeGreaterThan(1000)
    expect(output).not.toContain('\uFFFD')
    // Escaping may grow the text again: the cap still holds.
    const escaped = toolFailureOutput(new Error('"'.repeat(40_000)))
    expect(Buffer.byteLength(escaped, 'utf8')).toBeLessThanOrEqual(32 * 1024)
  })

  it('adds the note the model reads and keeps it through the 32 KB cut', () => {
    const note = 'The user refused this action. Do not repeat it.'
    expect(JSON.parse(toolFailureOutput(new Error('denied'), note))).toEqual({
      error: { message: 'denied' },
      note
    })
    const output = toolFailureOutput(
      new AssistantToolResultError({ message: 'failed' }, { content: '长'.repeat(40_000) }),
      note
    )
    expect(Buffer.byteLength(output, 'utf8')).toBeLessThanOrEqual(32 * 1024)
    expect(JSON.parse(output)).toMatchObject({ error: { message: 'failed' }, note, truncated: true })
    expect(output).not.toContain('\uFFFD')
    // A report that already states the reason keeps the note too instead of standing alone.
    const own = JSON.stringify({ error: { message: 'failed' }, report: { failed: 1 } })
    expect(
      JSON.parse(
        toolFailureOutput(new AssistantToolResultError({ message: 'failed' }, { content: own }), note)
      )
    ).toEqual({ error: { message: 'failed' }, result: own, note })
  })
})

describe('repeat guard', () => {
  const boom = new Error('ENOENT: no such file a.txt.\nstack')
  const fail = (guard: ToolRepeatGuard, times: number, args = { path: 'a.txt' }, error = boom) => {
    for (let i = 0; i < times; i++) guard.failed('files.read', args, error)
  }

  it('refuses the same call after the same failure three times in a row', () => {
    const guard = new ToolRepeatGuard()
    fail(guard, REPEATED_FAILURE_LIMIT - 1)
    expect(guard.refusal('files.read', { path: 'a.txt' })).toBeUndefined()
    fail(guard, 1)
    expect(guard.refusal('files.read', { path: 'a.txt' })).toBe(
      'This exact call to files.read failed 3 times in a row with the same arguments: ENOENT: no such file a.txt. Change the arguments or take another approach; repeating it will fail the same way.'
    )
  })

  it('looks at tool and arguments only: key order and background mode do not matter', () => {
    const guard = new ToolRepeatGuard()
    for (const args of [
      { command: 'x', env: { a: 1, b: [1, 2] } },
      { env: { b: [1, 2], a: 1 }, command: 'x' },
      { command: 'x', env: { a: 1, b: [1, 2] }, run_in_background: true }
    ])
      guard.failed('shell', args, boom)
    expect(guard.refusal('shell', { command: 'x', env: { a: 1, b: [1, 2] } })).toBeDefined()
    expect(guard.refusal('shell', { command: 'x', env: { a: 1, b: [2, 1] } })).toBeUndefined()
    expect(guard.refusal('python', { command: 'x', env: { a: 1, b: [1, 2] } })).toBeUndefined()
  })

  it('a success or another failure starts the count again', () => {
    const guard = new ToolRepeatGuard()
    fail(guard, 2)
    guard.succeeded('files.read', { path: 'a.txt' })
    fail(guard, 2)
    expect(guard.refusal('files.read', { path: 'a.txt' })).toBeUndefined()
    guard.failed('files.read', { path: 'a.txt' }, new Error('EACCES'))
    fail(guard, 2)
    expect(guard.refusal('files.read', { path: 'a.txt' })).toBeUndefined()
    fail(guard, 1)
    expect(guard.refusal('files.read', { path: 'a.txt' })).toBeDefined()
  })

  it('refuses a call outright for the rest of the turn once told to', () => {
    const guard = new ToolRepeatGuard()
    const text = 'The user refused this exact call in this turn. Do not send it again; ask the user.'
    guard.refuse('files.edit', { path: 'a.txt' }, text)
    expect(guard.refusal('files.edit', { path: 'a.txt' })).toBe(text)
    expect(guard.refusal('files.edit', { path: 'b.txt' })).toBeUndefined()
    guard.succeeded('files.edit', { path: 'a.txt' })
    guard.failed('files.edit', { path: 'a.txt' }, new Error('again'))
    expect(guard.refusal('files.edit', { path: 'a.txt' })).toBe(text)
  })
})
