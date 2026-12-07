import { describe, expect, it } from 'vitest'
import { localeTranslator } from '@renderer/testUtils/localeTranslator'

// English counts need their _one/_other forms ("1 step", not "1 steps"); Chinese has one form.
// The parity check compares the two locale files with each other, so a form deleted from both
// would only show here.
const PLURAL_KEYS: Array<[key: string, one: string, two: string]> = [
  ['canvas.history_panel_count', '1 step', '2 steps'],
  ['canvas.status_total_items', '1 Item', '2 Items'],
  ['canvas.model3d_viewer_textures_loaded', 'Loaded 1 texture file', 'Loaded 2 texture files'],
  ['chat.canvas_selection.count', '1 canvas item selected', '2 canvas items selected'],
  ['chat.queue_count', '1 queued message', '2 queued messages'],
  ['chat.team_graph.members_count', '1 member', '2 members'],
  ['chat.team_graph.channel_count', '1 channel message', '2 channel messages'],
  ['chat.context_summary_message_count', '1 message', '2 messages']
]

describe('plural locale keys', () => {
  const en = localeTranslator('en-US')
  const zh = localeTranslator('zh-CN')

  it.each(PLURAL_KEYS)('%s reads naturally in English for one and many', (key, one, two) => {
    expect(en(key, { count: 1 })).toBe(one)
    expect(en(key, { count: 2 })).toBe(two)
  })

  it.each(PLURAL_KEYS)('%s resolves in Chinese for any count', (key) => {
    const text = zh(key, { count: 1 })
    expect(text).not.toBe(key)
    expect(text).toContain('1')
    expect(zh(key, { count: 2 })).toContain('2')
  })
})
