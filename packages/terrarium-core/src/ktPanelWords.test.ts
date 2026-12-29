import type * as Fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  KT_PANEL_CREATURE_CHANGED,
  KT_PANEL_CREATURE_NOT_RESTORED,
  KT_PANEL_ENV_SECRET,
  KT_PANEL_FORMER_NOTES,
  KT_PANEL_MODELS_ELSEWHERE,
  KT_PANEL_NO_APP_UPDATE,
  KT_PANEL_NO_AUDIT,
  KT_PANEL_NO_COMPUTER,
  KT_PANEL_NO_JOIN_ONE,
  KT_PANEL_NO_SPAWN,
  KT_PANEL_NO_STUDIO,
  KT_PANEL_ONE_AGENT,
  KT_PANEL_ONLY_SHOWN,
  ktPanelBoth,
  ktPanelSaid
} from './ktPanelWords'

// The real files of this folder, whatever the setup of the tests puts in place of `node:fs`.
const { readFileSync } = await vi.importActual<typeof Fs>('node:fs')
const source = (name: string): string => readFileSync(path.join(__dirname, name), 'utf8')

/** The texts that are thrown as they are written: the ones that say their language are not here. */
const thrown = (): string[] => {
  const all = ['ktPanelGateway.ts', 'ktPanelPolicy.ts'].map(source).join('\n')
  const patterns = [
    /new KtPanelRefusal\(\s*\d+,\s*'([^'\n]+)'/g,
    /\brefuse\(\s*'([^'\n]+)'/g,
    /\?\? refuse\(\s*'([^'\n]+)'/g,
    /const (?:NO_MODEL|NO_GATE|FAILED|NOT_OPEN|NOT_OPEN_OLDER|OLDER_NOT_LISTED) =\s*'([^'\n]+)'/g,
    /refusal = '([^'\n]+)'/g
  ]
  return [...new Set(patterns.flatMap((pattern) => [...all.matchAll(pattern)].map((m) => m[1]!)))]
}

describe('what the panel refuses', () => {
  it('is said in Chinese to a Chinese page, every one of them', () => {
    const texts = thrown()
    expect(texts.length).toBeGreaterThan(20)
    expect(texts.filter((text) => ktPanelSaid(text, 'zh-CN') === text)).toEqual([])
    expect(ktPanelSaid(KT_PANEL_ONE_AGENT, 'zh')).toContain('只能有一个 MagicPot 智能体')
    for (const reason of [
      KT_PANEL_MODELS_ELSEWHERE,
      KT_PANEL_ONLY_SHOWN,
      KT_PANEL_NO_STUDIO,
      KT_PANEL_NO_APP_UPDATE,
      KT_PANEL_NO_AUDIT,
      KT_PANEL_NO_COMPUTER,
      KT_PANEL_NO_SPAWN,
      KT_PANEL_NO_JOIN_ONE,
      KT_PANEL_ENV_SECRET,
      KT_PANEL_FORMER_NOTES
    ])
      expect(ktPanelSaid(reason, 'zh-CN')).not.toBe(reason)
  })

  it('keeps one language of a text in both, and both while the language is not known', () => {
    for (const pair of [KT_PANEL_CREATURE_CHANGED, KT_PANEL_CREATURE_NOT_RESTORED]) {
      const both = ktPanelBoth(pair)
      expect(both.indexOf(pair.zh)).toBe(0)
      // What the checks of the running program look for, in either language.
      expect(pair.zh).toContain('重启 MagicPot')
      expect(pair.en).toContain('Restart MagicPot')
      expect(ktPanelSaid(both, 'zh-CN')).toBe(pair.zh)
      expect(ktPanelSaid(both, 'en')).toBe(pair.en)
      expect(ktPanelSaid(both, undefined)).toBe(both)
    }
  })

  it('says in Chinese which field of a request is at fault, and its limit', () => {
    expect(ktPanelSaid('Too long: name may have at most 200 characters.', 'zh-CN')).toBe(
      '太长了：name 最多 200 个字符。'
    )
    expect(ktPanelSaid('This cannot be passed on as it is: viewing.', 'zh')).toBe(
      '这一项写得不对，没法原样传过去：viewing。'
    )
    expect(ktPanelSaid('Too long: name may have at most 200 characters.', 'en')).toContain('Too')
  })

  it('stays as it is for another language, and when it is not in the list', () => {
    expect(ktPanelSaid('The message is empty.', 'en')).toBe('The message is empty.')
    expect(ktPanelSaid('The message is empty.', undefined)).toBe('The message is empty.')
    expect(ktPanelSaid('消息是空的。', 'zh-CN')).toBe('消息是空的。')
  })
})
