// Loading engine.ts must not need the main-process configuration, which needs the real electron:
// a test without a stand-in for electron imports it and runs the TypeScript implementation.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Only Windows has a host to choose; elsewhere the answer is `ts` before anything here is asked.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeAll(() => {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'win32' })
})
afterAll(() => {
  Object.defineProperty(process, 'platform', realPlatform)
})

describe('engine.ts where no electron stands in', () => {
  it('loads without the configuration, and a call runs the TypeScript implementation', async () => {
    vi.resetModules()
    delete process.env['MAGICPOT_RUST_HOST_ENGINE']
    const warnings: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((line: string) => {
      warnings.push(String(line))
    })
    vi.spyOn(console, 'error').mockImplementation((line: string) => {
      warnings.push(String(line))
    })
    const engine = await import('./engine')
    // Nothing configured can be read here: that is `ts`, not a fault of anything.
    expect(engine.resolveRustHostEngine('qapp')).toBe('ts')
    const legacy = vi.fn(async () => 'legacy')
    const rust = vi.fn(async () => 'rust')
    await expect(
      engine.runRustHostService({
        service: 'qapp',
        method: 'verify',
        readOnly: true,
        legacy,
        rust
      })
    ).resolves.toBe('legacy')
    expect(legacy).toHaveBeenCalledTimes(1)
    expect(rust).not.toHaveBeenCalled()
    await vi.dynamicImportSettled()
    expect(engine.resolveRustHostEngine('qapp')).toBe('ts')
    // The environment variable needs no configuration.
    process.env[engine.RUST_HOST_ENGINE_ENV] = 'rust'
    expect(engine.resolveRustHostEngine('qapp')).toBe('rust')
    delete process.env[engine.RUST_HOST_ENGINE_ENV]
    expect(warnings.join('\n')).not.toMatch(/RustHost|fault/i)
  })
})
