import { describe, expect, it } from 'vitest'
import {
  isAgentConfigurationCommand,
  parseAgentConfigurationCommand
} from './agentConfigurationCommand'

describe('user configuration handoff grammar', () => {
  it('accepts exact module or configure and rejects mutation arguments without model fallback', () => {
    for (const text of ['/module', '/Module CONFIGURE'])
      expect(parseAgentConfigurationCommand(text)).toBe('module')
    // The plugin package center is gone, and with it /plugin.
    for (const text of ['/plugin', ' /PLUGIN configure ', '/modulex', 'quote /module']) {
      expect(isAgentConfigurationCommand(text)).toBe(false)
      expect(parseAgentConfigurationCommand(text)).toBeUndefined()
    }
    for (const text of ['/module enable x', '/module disable bash', '/module set token secret']) {
      expect(isAgentConfigurationCommand(text)).toBe(true)
      expect(() => parseAgentConfigurationCommand(text)).toThrow(
        'Change switches and parameters in the existing editor.'
      )
    }
  })
})
